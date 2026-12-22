import { afterEach, describe, expect, it } from "vitest"
import http2 from "node:http2"
import * as http2Ns from "node:http2"
import type { AddressInfo, Socket } from "node:net"
import { installHttp2Diag, CURSOR_HOST_RE, type NetDiagLevel } from "../electron/net-diag"

type Line = { level: NetDiagLevel; message: string }

const originalConnect = http2.connect
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
  http2.connect = originalConnect
})

function startServer(handler: (server: http2.Http2Server) => void): Promise<{ url: string; server: http2.Http2Server; sockets: Socket[] }> {
  return new Promise((resolve) => {
    const server = http2.createServer()
    const sockets: Socket[] = []
    server.on("connection", (s: Socket) => { sockets.push(s) })
    handler(server)
    server.listen(0, "127.0.0.1", () => {
      cleanups.push(() => new Promise<void>((r) => { server.close(() => r()); for (const s of sockets) s.destroy() }))
      resolve({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, sockets })
    })
  })
}

function install(lines: Line[], extra: Partial<Parameters<typeof installHttp2Diag>[0]> = {}) {
  const restore = installHttp2Diag({ log: (level, message) => lines.push({ level, message }), hostFilter: (h) => h === "127.0.0.1", ...extra })
  cleanups.push(restore)
  return restore
}

const closed = (s: http2.ClientHttp2Session) => new Promise<void>((r) => s.once("close", () => r()))
const text = (lines: Line[]) => lines.map((l) => `${l.level} ${l.message}`).join("\n")

describe("HTTP/2 连接诊断", () => {
  it("不改行为：请求照常收发，正常关闭只记 INFO，没有 WARN", async () => {
    const { url } = await startServer((s) => s.on("stream", (stream) => { stream.respond({ ":status": 200 }); stream.end("ok") }))
    const lines: Line[] = []
    install(lines)

    const client = http2.connect(url)
    const req = client.request({ ":path": "/ping" })
    let body = ""
    req.setEncoding("utf8")
    req.on("data", (c) => { body += c })
    await new Promise<void>((r) => req.on("end", () => r()))
    expect(body).toBe("ok")
    const gone = closed(client)
    client.close()
    await gone

    expect(lines.some((l) => l.message.includes("连接已建立") && l.message.includes("remote=127.0.0.1"))).toBe(true)
    const close = lines.find((l) => l.message.includes("连接关闭"))
    expect(close?.level).toBe("INFO")
    expect(close?.message).toContain("共开过 1 个流")
    expect(lines.some((l) => l.level === "WARN")).toBe(false)
    // 短流正常结束不记
    expect(lines.some((l) => l.message.includes("流 #1 关闭"))).toBe(false)
  })

  it("对端直接掐断连接：记 WARN，带在途流数量和寿命", async () => {
    let kill: () => void = () => undefined
    const { url } = await startServer((s) => s.on("stream", (stream) => {
      stream.respond({ ":status": 200 })
      stream.write("partial")
      setTimeout(kill, 30)
    })).then((r) => { kill = () => { for (const s of r.sockets) s.destroy() }; return r })
    const lines: Line[] = []
    install(lines)

    const client = http2.connect(url)
    client.on("error", () => undefined)
    const req = client.request({ ":path": "/agent.v1.AgentService/Run" })
    req.on("error", () => undefined)
    req.resume()
    await closed(client)

    const all = text(lines)
    const close = lines.find((l) => l.message.includes("连接关闭"))
    expect(close?.level).toBe("WARN")
    expect(close?.message).toMatch(/在途 1 个|异常关闭 1 个/)
    expect(all).toContain("/agent.v1.AgentService/Run")
  })

  it("收到 GOAWAY 单独记一行，并带上错误码", async () => {
    const { url } = await startServer((s) => s.on("session", (session) => {
      setTimeout(() => session.goaway(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM), 30)
    }))
    const lines: Line[] = []
    install(lines)

    const client = http2.connect(url)
    client.on("error", () => undefined)
    await new Promise<void>((r) => client.once("goaway", () => r()))
    await closed(client)

    const g = lines.find((l) => l.message.includes("GOAWAY"))
    expect(g?.level).toBe("WARN")
    expect(g?.message).toContain("ENHANCE_YOUR_CALM(11)")
    expect(lines.find((l) => l.message.includes("连接关闭"))?.message).toContain("GOAWAY")
  })

  it("双向流由服务端正常结束（NO_ERROR + aborted）：只记 INFO，连接关闭也不算异常", async () => {
    const { url } = await startServer((s) => s.on("stream", (stream) => {
      stream.respond({ ":status": 200 })
      stream.close(http2.constants.NGHTTP2_NO_ERROR)
    }))
    const lines: Line[] = []
    install(lines)

    const client = http2.connect(url)
    const req = client.request({ ":path": "/run", ":method": "POST" }, { endStream: false })
    req.on("error", () => undefined)
    req.resume()
    await new Promise<void>((r) => req.once("close", () => r()))
    expect(req.aborted).toBe(true)
    const gone = closed(client)
    client.close()
    await gone

    expect(lines.find((l) => l.message.includes("/run"))?.message).toContain("rst=NO_ERROR(0) aborted")
    expect(lines.find((l) => l.message.includes("连接关闭"))?.message).toContain("异常关闭 0 个")
    expect(lines.some((l) => l.level === "WARN")).toBe(false)
  })

  it("长流正常结束也记一行（超过阈值）；取消的流记 WARN", async () => {
    const { url } = await startServer((s) => s.on("stream", (stream, headers) => {
      stream.respond({ ":status": 200 })
      if (headers[":path"] === "/short") stream.end("x")
    }))
    const lines: Line[] = []
    let t = 0
    install(lines, { now: () => t, minStreamLogMs: 1000 })

    const client = http2.connect(url)
    const long = client.request({ ":path": "/long" })
    long.on("error", () => undefined)
    long.resume()
    await new Promise<void>((r) => long.once("response", () => r()))
    t += 5000
    long.close(http2.constants.NGHTTP2_NO_ERROR)
    await new Promise<void>((r) => long.once("close", () => r()))

    const cancelled = client.request({ ":path": "/cancel" })
    cancelled.on("error", () => undefined)
    cancelled.resume()
    await new Promise<void>((r) => cancelled.once("response", () => r()))
    cancelled.close(http2.constants.NGHTTP2_CANCEL)
    await new Promise<void>((r) => cancelled.once("close", () => r()))

    const gone = closed(client)
    client.close()
    await gone

    const longLine = lines.find((l) => l.message.includes("/long"))
    expect(longLine?.level).toBe("INFO")
    expect(longLine?.message).toContain("时长 5s")
    const cancelLine = lines.find((l) => l.message.includes("/cancel"))
    expect(cancelLine?.level).toBe("WARN")
    expect(cancelLine?.message).toContain("CANCEL(8)")
  })

  it("只盯命中的主机：别的主机的连接不记", async () => {
    const { url } = await startServer((s) => s.on("stream", (stream) => { stream.respond({ ":status": 200 }); stream.end() }))
    const lines: Line[] = []
    install(lines, { hostFilter: (h) => h === "api2.cursor.sh" })
    const client = http2.connect(url)
    const gone = closed(client)
    client.close()
    await gone
    expect(lines).toEqual([])
  })

  it("还原后 http2.connect 回到原样；重复安装是空操作", () => {
    const lines: Line[] = []
    const restore = installHttp2Diag({ log: () => undefined })
    const patched = http2.connect
    expect(patched).not.toBe(originalConnect)
    const again = installHttp2Diag({ log: () => undefined })
    expect(http2.connect).toBe(patched)
    again()
    expect(http2.connect).toBe(patched)
    restore()
    expect(http2.connect).toBe(originalConnect)
    expect(lines).toEqual([])
  })

  it("SDK 的 ESM 构建读的是 import * as http2：安装后命名空间里的 connect 也是包装过的", () => {
    const restore = installHttp2Diag({ log: () => undefined })
    expect(http2Ns.connect).toBe(http2.connect)
    expect(http2Ns.connect).not.toBe(originalConnect)
    restore()
    expect(http2Ns.connect).toBe(originalConnect)
  })

  it("默认只盯 Cursor 的域名", () => {
    expect(CURSOR_HOST_RE.test("api2.cursor.sh")).toBe(true)
    expect(CURSOR_HOST_RE.test("agent.cursor.com")).toBe(true)
    expect(CURSOR_HOST_RE.test("open.feishu.cn")).toBe(false)
    expect(CURSOR_HOST_RE.test("evilcursor.sh")).toBe(false)
  })
})
