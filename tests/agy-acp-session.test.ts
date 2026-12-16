import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { AgyAuthRejectedError, openAgySession, type OpenAgySessionParams, type OpenedAgySession } from "../electron/agy-acp-session"

const FAKE_AGY = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy.mjs")

let tmp: string
const opened: OpenedAgySession[] = []

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-session-"))
})

afterEach(async () => {
  const all = opened.splice(0)
  for (const o of all) o.client.kill()
  await Promise.all(all.map((o) => o.client.exited))
  // Windows 上进程的 cwd 就是 tmp：重试被丢弃的进程可能还没完全退出，删目录要给点余地
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
})

function params(over: Partial<OpenAgySessionParams> = {}, env: Record<string, string> = {}): OpenAgySessionParams {
  return {
    command: process.execPath,
    args: [FAKE_AGY],
    env: { ...process.env, FAKE_AGY_LOG: path.join(tmp, "calls.jsonl"), FAKE_AGY_STATE: path.join(tmp, "state.json"), ...env },
    cwd: tmp,
    mcpServers: [],
    systemPromptAppend: "宿主提示词",
    handlers: {},
    retryDelaysMs: [0, 0],
    ...over,
  }
}

async function open(p: OpenAgySessionParams): Promise<OpenedAgySession> {
  const o = await openAgySession(p)
  opened.push(o)
  return o
}

function calls(): { method: string; params: Record<string, unknown> }[] {
  const file = path.join(tmp, "calls.jsonl")
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
}

describe("openAgySession", () => {
  it("新建会话：带上宿主提示词，返回模型清单和当前模型", async () => {
    const o = await open(params())
    expect(o.resumed).toBe(false)
    expect(o.sessionId).toMatch(/^fake-/)
    expect(o.models.map((m) => m.modelId)).toEqual(["gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low"])
    expect(o.modelId).toBe("gemini-4-hydrogen-high")
    expect(o.agentVersion).toBe("1.5.32")
    expect(calls().find((c) => c.method === "session/new")?.params._meta).toEqual({ antigravity: { systemPrompt: { append: "宿主提示词" } } })
    // 没点名模型：不多发 set_model
    expect(calls().some((c) => c.method === "session/set_model")).toBe(false)
  })

  it("点名了清单里的模型：新建后 set_model", async () => {
    const o = await open(params({ wantedModel: "gemini-4-hydrogen-low" }))
    expect(o.modelId).toBe("gemini-4-hydrogen-low")
    expect(calls().find((c) => c.method === "session/set_model")?.params).toMatchObject({ modelId: "gemini-4-hydrogen-low" })
  })

  it("点名的模型不在清单里（别的引擎的模型名）或 auto：沿用默认，不发 set_model", async () => {
    for (const wanted of ["deepseek-chat", "auto", ""]) {
      fs.rmSync(path.join(tmp, "calls.jsonl"), { force: true })
      const o = await open(params({ wantedModel: wanted }))
      expect(o.modelId).toBe("gemini-4-hydrogen-high")
      expect(calls().some((c) => c.method === "session/set_model")).toBe(false)
    }
  })

  it("拉不到模型清单：换个进程重试，第二次成功", async () => {
    const logs: string[] = []
    const o = await open(params({ log: (_l, m) => logs.push(m) }, { FAKE_AGY_NO_MODELS: "1" }))
    expect(o.models.length).toBeGreaterThan(0)
    // 两次 session/new：第一次（缺 models）被丢弃
    expect(calls().filter((c) => c.method === "session/new")).toHaveLength(2)
    expect(logs.some((m) => m.includes("没有返回可用模型清单"))).toBe(true)
  })

  it("一直拉不到模型清单：重试用尽后报错，信息里点明原因", async () => {
    await expect(open(params({}, { FAKE_AGY_NO_MODELS: "99" }))).rejects.toThrow(/没有返回可用模型清单/)
    expect(calls().filter((c) => c.method === "session/new")).toHaveLength(3)
  })

  it("恢复已有会话：resumed=true，并显式 set_model", async () => {
    const first = await open(params())
    first.client.kill()
    await first.client.exited

    const again = await open(params({ resumeSessionId: first.sessionId }))
    expect(again.resumed).toBe(true)
    expect(again.sessionId).toBe(first.sessionId)
    expect(again.resumeFailure).toBeUndefined()
    const log = calls()
    const resume = log.find((c) => c.method === "session/resume")!
    expect(resume.params._meta).toEqual({ antigravity: { systemPrompt: { append: "宿主提示词" } } })
    // 恢复出来的会话不信它自带的模型状态：沿用默认也要显式设一次
    expect(log.filter((c) => c.method === "session/set_model").at(-1)?.params).toMatchObject({ sessionId: first.sessionId, modelId: "gemini-4-hydrogen-high" })
  })

  it("恢复失败（agy 里已没有这个会话）：退回新建，并带回失败原因", async () => {
    const o = await open(params({ resumeSessionId: "gone-session" }))
    expect(o.resumed).toBe(false)
    expect(o.resumeFailure).toMatch(/session not found/)
    expect(o.sessionId).not.toBe("gone-session")
  })

  it("恢复时拉不到模型清单：丢弃这个进程，重试后仍是恢复同一个会话", async () => {
    const first = await open(params())
    first.client.kill()
    await first.client.exited
    // 状态文件里 noModelsUsed 已是 0；这次让前 1 次返回缺 models
    const o = await open(params({ resumeSessionId: first.sessionId }, { FAKE_AGY_NO_MODELS: "1" }))
    expect(o.resumed).toBe(true)
    expect(o.sessionId).toBe(first.sessionId)
  })

  it("可执行文件跑不起来：报错，不会无限重试", async () => {
    await expect(open(params({ command: path.join(tmp, "no-such-agy"), args: [] }))).rejects.toThrow(/agy 会话建立失败/)
  })
})

describe("openAgySession：认证", () => {
  const auth = { methodId: "gemini-api-key", meta: { apiKey: "AIza-x" }, label: "Gemini API Key" }

  it("给了认证方式：initialize 之后、建会话之前 authenticate，_meta 原样带过去", async () => {
    await open(params({ auth }))
    const log = calls()
    const methods = log.map((c) => c.method)
    expect(methods.indexOf("initialize")).toBeLessThan(methods.indexOf("authenticate"))
    expect(methods.indexOf("authenticate")).toBeLessThan(methods.indexOf("session/new"))
    expect(log.find((c) => c.method === "authenticate")?.params).toMatchObject({ methodId: "gemini-api-key", _meta: { apiKey: "AIza-x" } })
  })

  it("恢复会话也要先认证", async () => {
    const first = await open(params({ auth }))
    first.client.kill()
    await first.client.exited
    fs.rmSync(path.join(tmp, "calls.jsonl"), { force: true })
    const again = await open(params({ auth, resumeSessionId: first.sessionId }))
    expect(again.resumed).toBe(true)
    const methods = calls().map((c) => c.method)
    expect(methods.indexOf("authenticate")).toBeLessThan(methods.indexOf("session/resume"))
  })

  it("没给认证方式（座席登录）：不调 authenticate", async () => {
    await open(params())
    expect(calls().some((c) => c.method === "authenticate")).toBe(false)
  })

  it("agy 拒绝认证：抛 AgyAuthRejectedError，信息带认证方式和原话；不重试、不建会话", async () => {
    const err = await open(params({ auth }, { FAKE_AGY_AUTH_FAIL: "GEMINI_API_KEY is not set" })).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AgyAuthRejectedError)
    expect((err as Error).message).toBe("Gemini API Key 认证失败：GEMINI_API_KEY is not set")
    expect(calls().filter((c) => c.method === "initialize")).toHaveLength(1)
    expect(calls().some((c) => c.method === "session/new")).toBe(false)
  })
})
