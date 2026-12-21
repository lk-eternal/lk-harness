import { afterAll, beforeAll, describe, expect, it } from "vitest"
import http from "node:http"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerAdminTools } from "../src/server-admin"
import { runWithMcpInvokerSessionKey } from "../src/shared/mcp-invoker-context"

/**
 * manage_agent reset 只能重置调用者自己的会话。
 *
 * 以前 reset 不带调用者，daemon 兜底拼主用户飞书会话入队 /reset：在应用内让 AI
 * 「清空当前聊天」实际清了飞书主会话，工具还误报已清空。这里用假 daemon 锁住：
 * reset 必须带上调用者 sessionKey、认不出调用者直接拒绝且不发任何请求。
 */

const APP_SK = `ch_app|app_main::${path.resolve("/work")}`

const bodies: any[] = []
let server: http.Server
let prevPort: string | undefined

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => { raw += c })
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {}
      bodies.push(body)
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(JSON.stringify({ ok: true, sessionKey: body.invokerSessionKey }))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const addr = server.address()
  if (!addr || typeof addr === "string") throw new Error("假 daemon 没起来")
  prevPort = process.env.LARK_DAEMON_PORT
  process.env.LARK_DAEMON_PORT = String(addr.port)
})

afterAll(async () => {
  if (prevPort === undefined) delete process.env.LARK_DAEMON_PORT
  else process.env.LARK_DAEMON_PORT = prevPort
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

function manageAgentTool() {
  const s = new McpServer({ name: "t", version: "0" })
  registerAdminTools(s, { hostRpc: { request: async () => ({ ok: false, error: "x" }), settle: () => false, pendingCount: () => 0 } })
  return (s as any)._registeredTools.manage_agent as {
    description: string
    inputSchema: { safeParse: (v: unknown) => { success: boolean; data?: any } }
    handler: (args: any, extra: unknown) => Promise<{ content: { text: string }[] }>
  }
}

async function call(args: Record<string, unknown>, sessionKey?: string): Promise<string> {
  const tool = manageAgentTool()
  const parsed = tool.inputSchema.safeParse(args)
  if (!parsed.success) throw new Error("参数没过校验")
  const res = await runWithMcpInvokerSessionKey(sessionKey, () => tool.handler(parsed.data, {}))
  return res.content[0].text
}

describe("manage_agent reset", () => {
  it("带调用者 sessionKey 发给 daemon，结果里写明重置的是哪个会话", async () => {
    bodies.length = 0
    const text = await call({ action: "reset" }, APP_SK)
    expect(bodies).toEqual([{ action: "reset", invokerSessionKey: APP_SK }])
    expect(text).toContain(APP_SK)
    expect(text).not.toContain("已执行")
  })

  it("认不出调用者：直接拒绝，不发请求（绝不兜底到别的会话）", async () => {
    bodies.length = 0
    const text = await call({ action: "reset" })
    expect(text).toContain("无法确定你所在的会话")
    expect(text).toContain("没有重置任何会话")
    expect(bodies).toEqual([])
  })

  it("stop 仍是全局操作：不带调用者会话，原样发给 daemon", async () => {
    bodies.length = 0
    const text = await call({ action: "stop" }, APP_SK)
    expect(bodies).toEqual([{ action: "stop" }])
    expect(text).toContain("已执行")
  })
})
