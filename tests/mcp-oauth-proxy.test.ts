import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { MCP_OAUTH_KEY_HEADER, McpOAuthError, type McpOAuthTokenProvider } from "../src/shared/mcp-oauth"
import { createMcpOAuthProxy } from "../src/shared/mcp-oauth-proxy"

const KEY = "k".repeat(48)

interface Seen { method: string; headers: http.IncomingHttpHeaders; body: string }

let upstream: http.Server
let proxyServer: http.Server
let upstreamUrl = ""
let proxyBase = ""
let seen: Seen[] = []
/** 每个测试自己决定上游怎么应答 */
let upstreamHandler: (req: http.IncomingMessage, res: http.ServerResponse, seen: Seen) => void = (_req, res) => { res.end("{}") }
let tokens: McpOAuthTokenProvider
let tokenCalls: Array<{ rejectedToken?: string }> = []
let serverConfig: { url: string; headers?: Record<string, string> } | undefined

const listen = (s: http.Server): Promise<number> => new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)))

beforeEach(async () => {
  seen = []
  tokenCalls = []
  upstreamHandler = (_req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end('{"ok":true}') }
  tokens = { getAccessToken: async (_n, opts) => { tokenCalls.push({ rejectedToken: opts?.rejectedToken }); return opts?.rejectedToken ? "fresh" : "stale" } }

  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      const entry: Seen = { method: req.method ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf-8") }
      seen.push(entry)
      upstreamHandler(req, res, entry)
    })
  })
  upstreamUrl = `http://127.0.0.1:${await listen(upstream)}/mcp`
  serverConfig = { url: upstreamUrl }

  const handle = createMcpOAuthProxy({ key: KEY, getServerConfig: (n) => (n === "vercel" ? serverConfig : undefined), tokens })
  proxyServer = http.createServer((req, res) => { void handle(req, res, "vercel").catch(() => res.destroy()) })
  proxyBase = `http://127.0.0.1:${await listen(proxyServer)}/mcp-oauth/vercel`
})

afterEach(async () => {
  proxyServer.closeAllConnections()
  upstream.closeAllConnections()
  await Promise.all([new Promise((r) => proxyServer.close(r)), new Promise((r) => upstream.close(r))])
})

const call = (init: RequestInit = {}, key: string | null = KEY): Promise<Response> =>
  fetch(proxyBase, { ...init, headers: { ...(key ? { [MCP_OAUTH_KEY_HEADER]: key } : {}), ...((init.headers as Record<string, string>) ?? {}) } })

describe("mcp-oauth 本地代理：准入", () => {
  it("没带密钥 / 密钥不对：403，上游一个请求都没收到", async () => {
    expect((await call({ method: "POST", body: "{}" }, null)).status).toBe(403)
    expect((await call({ method: "POST", body: "{}" }, "x".repeat(48))).status).toBe(403)
    expect((await call({ method: "POST", body: "{}" }, "short")).status).toBe(403)
    expect(seen).toHaveLength(0)
  })
  it("不是已配置的 URL MCP：404；不支持的方法：405", async () => {
    serverConfig = undefined
    expect((await call({ method: "POST", body: "{}" })).status).toBe(404)
    serverConfig = { url: upstreamUrl }
    expect((await call({ method: "PUT", body: "{}" })).status).toBe(405)
    expect(seen).toHaveLength(0)
  })
})

describe("mcp-oauth 本地代理：转发", () => {
  it("给请求补上 Bearer，原样转发请求体和 MCP 相关头；会话自己的密钥头不会泄露给上游", async () => {
    const r = await call({
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-session-id": "s-1", "mcp-protocol-version": "2025-03-26" },
      body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    })
    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({ ok: true })
    const s = seen[0]
    expect(s.method).toBe("POST")
    expect(s.body).toBe('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
    expect(s.headers.authorization).toBe("Bearer stale")
    expect(s.headers["mcp-session-id"]).toBe("s-1")
    expect(s.headers["mcp-protocol-version"]).toBe("2025-03-26")
    expect(s.headers[MCP_OAUTH_KEY_HEADER]).toBeUndefined()
  })

  it("配置里的自定义 headers 一并带上，但 Authorization 以 OAuth token 为准", async () => {
    serverConfig = { url: upstreamUrl, headers: { "X-Team": "t1", Authorization: "Bearer old-static" } }
    await call({ method: "POST", body: "{}" })
    expect(seen[0].headers["x-team"]).toBe("t1")
    expect(seen[0].headers.authorization).toBe("Bearer stale")
  })

  it("上游状态码、响应头、响应体原样回给会话（压缩 / 长度头由代理重算）", async () => {
    upstreamHandler = (_req, res) => { res.writeHead(202, { "mcp-session-id": "abc", "x-extra": "1" }); res.end() }
    const r = await call({ method: "POST", body: "{}" })
    expect(r.status).toBe(202)
    expect(r.headers.get("mcp-session-id")).toBe("abc")
    expect(r.headers.get("x-extra")).toBe("1")
  })

  it("GET / DELETE 也转发（SSE 通道、结束会话）", async () => {
    await call({ method: "GET" })
    await call({ method: "DELETE" })
    expect(seen.map((s) => s.method)).toEqual(["GET", "DELETE"])
  })
})

describe("mcp-oauth 本地代理：401 与授权失效", () => {
  it("上游对这个 token 回 401：换一个新鲜 token 重试一次，会话只看到成功的那次", async () => {
    upstreamHandler = (req, res) => {
      if (req.headers.authorization === "Bearer fresh") { res.writeHead(200); res.end("good"); return }
      res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="https://real/.well-known/x"' })
      res.end("denied")
    }
    const r = await call({ method: "POST", body: "{}" })
    expect(r.status).toBe(200)
    expect(await r.text()).toBe("good")
    expect(seen.map((s) => s.headers.authorization)).toEqual(["Bearer stale", "Bearer fresh"])
    expect(tokenCalls).toEqual([{ rejectedToken: undefined }, { rejectedToken: "stale" }])
  })

  it("重试后上游还是 401：把 401 回给会话，但不透出上游的授权挑战（别让会话自己去走一遍 OAuth）", async () => {
    upstreamHandler = (_req, res) => { res.writeHead(401, { "www-authenticate": 'Bearer resource_metadata="https://real/x"' }); res.end("denied") }
    const r = await call({ method: "POST", body: "{}" })
    expect(r.status).toBe(401)
    expect(r.headers.get("www-authenticate")).toBeNull()
    expect(await r.text()).toBe("denied")
    expect(seen).toHaveLength(2)
  })

  it("刷新被拒（授权失效）：401 + 清楚的重新授权提示，不再去打上游", async () => {
    tokens = { getAccessToken: async () => { throw new McpOAuthError("REAUTH", "授权已失效") } }
    const handle = createMcpOAuthProxy({ key: KEY, getServerConfig: () => serverConfig, tokens })
    const s = http.createServer((req, res) => { void handle(req, res, "vercel") })
    const port = await listen(s)
    const r = await fetch(`http://127.0.0.1:${port}/x`, { method: "POST", body: "{}", headers: { [MCP_OAUTH_KEY_HEADER]: KEY } })
    s.close()
    expect(r.status).toBe(401)
    expect(await r.json()).toMatchObject({ error: "mcp_oauth_reauth_required", error_description: expect.stringContaining("重新授权") })
    expect(seen).toHaveLength(0)
  })

  it("刷新遇到暂时性故障：502（不是 401，不让会话误以为要重新授权）", async () => {
    tokens = { getAccessToken: async () => { throw new McpOAuthError("NETWORK", "刷新 token 暂时失败") } }
    const handle = createMcpOAuthProxy({ key: KEY, getServerConfig: () => serverConfig, tokens })
    const s = http.createServer((req, res) => { void handle(req, res, "vercel") })
    const port = await listen(s)
    const r = await fetch(`http://127.0.0.1:${port}/x`, { method: "POST", body: "{}", headers: { [MCP_OAUTH_KEY_HEADER]: KEY } })
    s.close()
    expect(r.status).toBe(502)
    expect(await r.json()).toMatchObject({ error: "mcp_oauth_refresh_failed" })
  })

  it("上游连不上：502", async () => {
    serverConfig = { url: "http://127.0.0.1:1/mcp" }
    const r = await call({ method: "POST", body: "{}" })
    expect(r.status).toBe(502)
    expect(await r.json()).toMatchObject({ error: "upstream_unreachable" })
  })
})

describe("mcp-oauth 本地代理：流式", () => {
  it("SSE 响应边到边转：上游还没结束，会话已经收到第一段", async () => {
    let finishUpstream!: () => void
    upstreamHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: first\n\n")
      finishUpstream = () => { res.write("data: second\n\n"); res.end() }
    }
    const r = await call({ method: "GET", headers: { accept: "text/event-stream" } })
    const reader = r.body!.getReader()
    const dec = new TextDecoder()
    const first = await reader.read()
    expect(dec.decode(first.value)).toBe("data: first\n\n")
    finishUpstream()
    let rest = ""
    for (;;) { const c = await reader.read(); if (c.done) break; rest += dec.decode(c.value) }
    expect(rest).toBe("data: second\n\n")
  })

  it("会话断开：上游的长连接跟着断，不留悬挂连接", async () => {
    let upstreamClosed!: () => void
    const closed = new Promise<void>((r) => { upstreamClosed = r })
    upstreamHandler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: hello\n\n")
      res.on("close", upstreamClosed)
    }
    const ac = new AbortController()
    const r = await call({ method: "GET", signal: ac.signal })
    await r.body!.getReader().read()
    ac.abort()
    await expect(Promise.race([closed, new Promise((_, rej) => setTimeout(() => rej(new Error("上游连接没有被断开")), 5000))])).resolves.toBeUndefined()
  })
})
