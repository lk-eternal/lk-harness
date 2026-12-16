import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import {
  AcpClient, AcpProcessError, AcpRpcError, pickPermissionOption,
  type AcpClientOptions, type AcpPermissionVerdict, type AcpUpdate,
} from "../electron/acp-client"

const FAKE_AGY = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy.mjs")

let tmp: string
const clients: AcpClient[] = []

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-client-"))
})

afterEach(() => {
  for (const c of clients.splice(0)) c.kill()
  fs.rmSync(tmp, { recursive: true, force: true })
})

function start(
  handlers: Partial<AcpClientOptions> = {},
  env: Record<string, string> = {},
): { client: AcpClient; calls: () => { method: string; params: Record<string, unknown> }[] } {
  const logPath = path.join(tmp, "calls.jsonl")
  const client = new AcpClient({
    command: process.execPath,
    args: [FAKE_AGY],
    env: { ...process.env, FAKE_AGY_LOG: logPath, FAKE_AGY_STATE: path.join(tmp, "state.json"), ...env },
    ...handlers,
  })
  clients.push(client)
  const calls = (): { method: string; params: Record<string, unknown> }[] =>
    fs.existsSync(logPath)
      ? fs.readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
      : []
  return { client, calls }
}

const sessionParams = { cwd: "/work", mcpServers: [] }

describe("AcpClient：协议往返", () => {
  it("initialize + session/new：返回会话 id 和模型清单，systemPrompt 走 _meta", async () => {
    const { client, calls } = start()
    const init = await client.initialize()
    expect(init.agentInfo?.version).toBe("1.5.32")

    const mcp = [{ type: "http" as const, name: "lk-harness", url: "http://127.0.0.1:1/mcp", headers: [{ name: "X-Harness-Session-Key", value: "k" }] }]
    const s = await client.newSession({ cwd: "/work", mcpServers: mcp, systemPromptAppend: "你是助手" })
    expect(s.sessionId).toMatch(/^fake-/)
    expect(s.models?.availableModels?.map((m) => m.modelId)).toContain("gemini-4-hydrogen-high")

    const created = calls().find((c) => c.method === "session/new")!
    expect(created.params.cwd).toBe("/work")
    expect(created.params.mcpServers).toEqual(mcp)
    expect(created.params._meta).toEqual({ antigravity: { systemPrompt: { append: "你是助手" } } })
  })

  it("session/prompt：按序推送 update，最后返回 stopReason 与 usage", async () => {
    const updates: AcpUpdate[] = []
    const { client } = start({ onUpdate: (_sid, u) => { updates.push(u) } })
    await client.initialize()
    const s = await client.newSession(sessionParams)

    const r = await client.prompt(s.sessionId, "你好")
    expect(r.stopReason).toBe("end_turn")
    expect(r.usage?.inputTokens).toBe(15000)

    const text = updates
      .filter((u) => u.sessionUpdate === "agent_message_chunk")
      .map((u) => (u.content as { text: string }).text)
      .join("")
    expect(text).toBe("reply:你好")
    expect(updates.some((u) => u.sessionUpdate === "agent_thought_chunk")).toBe(true)
  })

  it("session/resume：认识的会话成功并带 _meta；不认识的抛 AcpRpcError", async () => {
    const { client, calls } = start()
    await client.initialize()
    const s = await client.newSession(sessionParams)

    const resumed = await client.resumeSession({ sessionId: s.sessionId, ...sessionParams, systemPromptAppend: "新提示词" })
    expect(resumed.sessionId).toBe(s.sessionId)
    expect(resumed.models?.currentModelId).toBe("gemini-4-hydrogen-high")
    const rc = calls().find((c) => c.method === "session/resume")!
    expect(rc.params._meta).toEqual({ antigravity: { systemPrompt: { append: "新提示词" } } })

    await expect(client.resumeSession({ sessionId: "nope", ...sessionParams })).rejects.toBeInstanceOf(AcpRpcError)
  })

  it("setModel / setConfigOption：参数原样转给服务端", async () => {
    const { client, calls } = start()
    await client.initialize()
    const s = await client.newSession(sessionParams)
    await client.setModel(s.sessionId, "gemini-4-hydrogen-low")
    await client.setConfigOption(s.sessionId, "thought_level", "low")
    const log = calls()
    expect(log.find((c) => c.method === "session/set_model")?.params).toEqual({ sessionId: s.sessionId, modelId: "gemini-4-hydrogen-low" })
    expect(log.find((c) => c.method === "session/set_config_option")?.params).toEqual({ sessionId: s.sessionId, configId: "thought_level", value: "low" })
  })

  it("拉不到模型清单时 models 缺失（调用方要自己校验）", async () => {
    const { client } = start({}, { FAKE_AGY_NO_MODELS: "1" })
    await client.initialize()
    const first = await client.newSession(sessionParams)
    expect(first.models).toBeUndefined()
    const second = await client.newSession(sessionParams)
    expect(second.models?.availableModels?.length).toBeGreaterThan(0)
  })
})

describe("AcpClient：权限请求", () => {
  async function runPerm(prompt: string, verdict: AcpPermissionVerdict | "throw") {
    const asked: { name?: string; args?: unknown; options: string[] }[] = []
    const updates: AcpUpdate[] = []
    const { client } = start({
      onUpdate: (_s, u) => { updates.push(u) },
      onPermission: (req) => {
        asked.push({ name: req.toolCall.name, args: req.toolCall.args, options: req.options.map((o) => o.optionId) })
        if (verdict === "throw") throw new Error("boom")
        return verdict
      },
    })
    await client.initialize()
    const s = await client.newSession(sessionParams)
    const r = await client.prompt(s.sessionId, prompt)
    const text = updates
      .filter((u) => u.sessionUpdate === "agent_message_chunk")
      .map((u) => (u.content as { text: string }).text)
      .join("")
    return { asked, text, stopReason: r.stopReason }
  }

  it("允许：服务端收到 allow，工具继续执行", async () => {
    const r = await runPerm("[cmd] 跑个命令", "allow")
    expect(r.asked).toEqual([{ name: "run_command", args: { CommandLine: "echo hi" }, options: ["allow", "deny"] }])
    expect(r.text).toBe("tool ran")
  })

  it("拒绝：回合无声结束，没有任何文字", async () => {
    const r = await runPerm("[cmd] 跑个命令", "deny")
    expect(r.text).toBe("")
    expect(r.stopReason).toBe("end_turn")
  })

  it("处理函数抛错按拒绝算", async () => {
    const r = await runPerm("[cmd] 跑个命令", "throw")
    expect(r.text).toBe("")
  })

  it("没提供处理函数也按拒绝算", async () => {
    const updates: AcpUpdate[] = []
    const { client } = start({ onUpdate: (_s, u) => { updates.push(u) } })
    await client.initialize()
    const s = await client.newSession(sessionParams)
    await client.prompt(s.sessionId, "[cmd]")
    expect(updates.some((u) => u.sessionUpdate === "agent_message_chunk")).toBe(false)
  })

  it("MCP 工具请求带出 ServerName / ToolName", async () => {
    const r = await runPerm("[mcp:lk-harness/send_question]", "allow")
    expect(r.asked[0].name).toBe("call_mcp_tool")
    expect(r.asked[0].args).toMatchObject({ ServerName: "lk-harness", ToolName: "send_question" })
  })
})

describe("AcpClient：authenticate", () => {
  it("methodId 和 _meta 原样发给服务端；没有 meta 就不带 _meta", async () => {
    const { client, calls } = start()
    const init = await client.initialize()
    expect((init.authMethods as { id: string }[]).map((m) => m.id)).toEqual(["oauth-personal", "gemini-api-key", "agent-platform"])
    await client.authenticate("gemini-api-key", { apiKey: "AIza-x" })
    await client.authenticate("agent-platform")
    const auths = calls().filter((c) => c.method === "authenticate")
    expect(auths[0].params).toMatchObject({ methodId: "gemini-api-key", _meta: { apiKey: "AIza-x" } })
    expect(auths[1].params.methodId).toBe("agent-platform")
    expect(auths[1].params._meta).toBeUndefined()
  })

  it("服务端拒绝：抛 AcpRpcError，带错误码和原话", async () => {
    const { client } = start({}, { FAKE_AGY_AUTH_FAIL: "GEMINI_API_KEY is not set" })
    await client.initialize()
    const err = await client.authenticate("gemini-api-key").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AcpRpcError)
    expect((err as AcpRpcError).code).toBe(-32602)
    expect((err as AcpRpcError).message).toContain("GEMINI_API_KEY is not set")
  })
})

describe("AcpClient：回合中再发 prompt（插话）", () => {
  const updatesText = (updates: AcpUpdate[]): string =>
    updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => (u.content as { text: string }).text).join("")

  it("第一个 prompt 立刻以 end_turn 返回，回合由最后一个 prompt 收尾", async () => {
    const updates: AcpUpdate[] = []
    const { client } = start({ onUpdate: (_sid, u) => { updates.push(u) } })
    await client.initialize()
    const s = await client.newSession(sessionParams)

    const first = client.prompt(s.sessionId, "[slow] 先做这个")
    await new Promise((r) => setTimeout(r, 150))
    const second = client.prompt(s.sessionId, "改成这样 [finish]")

    expect((await first).stopReason).toBe("end_turn")
    expect((await second).stopReason).toBe("end_turn")
    expect(updatesText(updates)).toContain("steered:改成这样")
  })

  it("插话之后取消：cancelled 落在最后一个 prompt 上", async () => {
    const { client } = start()
    await client.initialize()
    const s = await client.newSession(sessionParams)
    const first = client.prompt(s.sessionId, "[slow] 慢任务")
    await new Promise((r) => setTimeout(r, 150))
    const second = client.prompt(s.sessionId, "补一条")
    expect((await first).stopReason).toBe("end_turn")
    client.cancel(s.sessionId)
    expect((await second).stopReason).toBe("cancelled")
  })
})

describe("AcpClient：取消与进程异常", () => {
  it("session/cancel：回合以 cancelled 结束", async () => {
    const { client } = start()
    await client.initialize()
    const s = await client.newSession(sessionParams)
    const turn = client.prompt(s.sessionId, "[slow] 慢任务")
    await new Promise((r) => setTimeout(r, 150))
    client.cancel(s.sessionId)
    const r = await turn
    expect(r.stopReason).toBe("cancelled")
  })

  it("回合中进程崩溃：在途请求以 AcpProcessError 失败，exited 给出退出码", async () => {
    const { client } = start()
    await client.initialize()
    const s = await client.newSession(sessionParams)
    const turn = client.prompt(s.sessionId, "[crash]")
    await expect(turn).rejects.toBeInstanceOf(AcpProcessError)
    await expect(turn).rejects.toThrow(/退出码 3/)
    expect((await client.exited).code).toBe(3)
    expect(client.isClosed).toBe(true)
  })

  it("进程已退出后再发请求：直接失败，不挂起", async () => {
    const { client } = start()
    await client.initialize()
    client.kill()
    await client.exited
    await expect(client.initialize()).rejects.toBeInstanceOf(AcpProcessError)
  })

  it("请求超时：reject 且清掉挂起项", async () => {
    const { client } = start()
    await client.initialize()
    const s = await client.newSession(sessionParams)
    // [slow] 不会自己结束；用 request 直接带 100ms 超时
    await expect(client.request("session/prompt", { sessionId: s.sessionId, prompt: [{ type: "text", text: "[slow]" }] }, 100))
      .rejects.toThrow(/超时/)
    client.cancel(s.sessionId)
  })

  it("可执行文件不存在：exited 正常 resolve，请求以进程错误失败", async () => {
    const client = new AcpClient({ command: path.join(tmp, "no-such-agy"), args: ["acp"] })
    clients.push(client)
    await client.exited
    await expect(client.initialize()).rejects.toBeInstanceOf(AcpProcessError)
  })
})

describe("pickPermissionOption", () => {
  const opts = [
    { optionId: "allow", kind: "allow_once" },
    { optionId: "deny", kind: "reject_once" },
  ]
  it("按 kind 选", () => {
    expect(pickPermissionOption(opts, "allow")).toBe("allow")
    expect(pickPermissionOption(opts, "deny")).toBe("deny")
  })
  it("优先一次性选项，没有才用 always", () => {
    expect(pickPermissionOption([{ optionId: "a", kind: "allow_always" }, { optionId: "b", kind: "allow_once" }], "allow")).toBe("b")
    expect(pickPermissionOption([{ optionId: "a", kind: "allow_always" }], "allow")).toBe("a")
  })
  it("kind 缺失时退回按 optionId 约定", () => {
    expect(pickPermissionOption([{ optionId: "allow" }, { optionId: "deny" }], "deny")).toBe("deny")
  })
  it("没有可选项：undefined（调用方回 cancelled）", () => {
    expect(pickPermissionOption([], "allow")).toBeUndefined()
  })
})
