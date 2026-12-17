/**
 * Antigravity 引擎核心：用假 agy（tests/fixtures/fake-agy.mjs）真跑 ACP，覆盖拉起 / 回合 / 权限闸 / 软打断 / 失败处理。
 * 只把 Electron、daemon、配置这些外部依赖替掉；agy 进程、ACP 客户端、权限闸、回合逻辑都是真的。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"

const FAKE_AGY = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy.mjs")

const h = vi.hoisted(() => ({
  userData: "",
  binary: "fake-agy" as string | undefined,
  workerStarts: [] as { session: unknown; opts: unknown }[],
  report: vi.fn(async () => undefined),
  notifyLaunched: vi.fn(async () => undefined),
  /** 设了就按这个通道走流式卡（默认无通道，不建卡） */
  channel: undefined as Record<string, unknown> | undefined,
  streamPosts: [] as Record<string, unknown>[],
  checkAgyResource: vi.fn(async (..._a: unknown[]) => ({ ok: true, info: "agy 1.5.32" })),
  probeAgyAuth: vi.fn(async (..._a: unknown[]) => ({ ok: true, models: [{ id: "gemini-3.1-pro-low", label: "Gemini 3.1 Pro (Low)" }] })),
}))

vi.mock("electron", () => ({
  app: { getPath: () => h.userData, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock("../electron/ui-logger", () => ({
  pushUiLog: () => {},
  broadcastLog: () => {},
  broadcastSessionStatus: () => {},
}))
vi.mock("../electron/daemon-client", () => ({
  readLockFile: () => (h.channel ? { port: 1 } : null),
  httpPost: async (_url: string, body: Record<string, unknown>) => {
    if (!h.channel) return {}
    h.streamPosts.push(body)
    return { ok: true, cardId: (body.card_id as string | undefined) ?? `card-${h.streamPosts.length}` }
  },
  notifySessionLaunched: h.notifyLaunched,
}))
vi.mock("../electron/agent-env", () => ({ syncMainProcessProxyEnv: () => {} }))
vi.mock("../electron/config-store", async (orig) => ({
  ...(await orig<typeof import("../electron/config-store")>()),
  getChannel: () => undefined,
  resolveChannelForSession: () => h.channel,
  resolveChannelModel: () => ({ model: "", modelParams: "" }),
  getConfig: () => ({ agentResources: [] }),
}))
vi.mock("../electron/prompt-assembler", () => ({
  buildHostPrompt: () => ({ text: "宿主提示词", hash: "hash-1" }),
  resolveDaemonPortForPrompt: () => 51100,
}))
vi.mock("../electron/agent-failure-notice", () => ({
  reportAgentFailure: h.report,
  clearFailureNotices: () => {},
  clearAllFailureNotices: () => {},
}))
vi.mock("../electron/agy-cli", () => ({
  findAgyBinary: () => h.binary,
  checkAgy: async () => ({ ok: true, info: "agy 1.5.32" }),
  checkAgyResource: h.checkAgyResource,
  agyModels: async () => ({ ok: true, models: [] }),
  probeAgyAuth: h.probeAgyAuth,
}))
vi.mock("../electron/llm-proxy", () => ({ createProxyFetch: () => undefined }))
// 真 openAgySession，只把要启动的程序换成「node 跑假 agy」
vi.mock("../electron/agy-acp-session", async (orig) => {
  const real = await orig<typeof import("../electron/agy-acp-session")>()
  return {
    ...real,
    openAgySession: (p: Parameters<typeof real.openAgySession>[0]) =>
      real.openAgySession({ ...p, command: process.execPath, args: [FAKE_AGY], retryDelaysMs: [0, 0] }),
  }
})
vi.mock("../electron/antigravity-session-worker.js", () => ({
  startAgyWorkerLoop: (session: unknown, opts: unknown) => {
    h.workerStarts.push({ session, opts })
    return Promise.resolve()
  },
}))

import {
  canSteerAgyTurn, clearAllAgyFailStreaks, executeAgyTurn, getAgySessionCount, hasPersistedAgySession, interruptAgyTurn, launchAgyAgent,
  listAgyModels, onAgyWorkerFinished, resetAgySessionContext, steerAgyTurn, stopAgySession, verifyAgyResource,
  type AgyLaunchOptions, type AgyWorkerSession,
} from "../electron/agent-antigravity"
import { registerAgyWorker, unregisterAgyWorker, type AgyWorkerHandle } from "../electron/agy-worker-registry"
import { CLAW_MCP_KEY } from "../src/shared/harness-mcp-store"
import type { VisitorLimits } from "../src/shared/visitor-limits"
import { AGY_INSTALL_DOC_URL, type AgentResource } from "../src/shared/channel-types"

const RESOURCE: AgentResource = { id: "agy_test", type: "antigravity", name: "Antigravity" }
const OWNER_KEY = "ch_t|oc_owner::D:/ws"
const VISITOR_KEY = "ch_t|oc_visitor::D:/ws"

let tmp: string
let workspace: string
let logFile: string
let stateFile: string

const VISITOR: VisitorLimits = { sdkTools: [], piExcludeTools: [], mcpAllow: ["wk-knowledge"], skillAllow: [], canRead: false }

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-engine-"))
  h.userData = path.join(tmp, "userData")
  fs.mkdirSync(h.userData, { recursive: true })
  workspace = path.join(tmp, "ws")
  fs.mkdirSync(workspace, { recursive: true })
})

beforeEach(() => {
  h.binary = "fake-agy"
  h.workerStarts.length = 0
  h.report.mockClear()
  h.checkAgyResource.mockClear()
  h.probeAgyAuth.mockClear()
  logFile = path.join(tmp, `calls-${Math.random().toString(36).slice(2)}.jsonl`)
  stateFile = path.join(tmp, `state-${Math.random().toString(36).slice(2)}.json`)
  process.env.FAKE_AGY_LOG = logFile
  process.env.FAKE_AGY_STATE = stateFile
  // 登记的 agy 会话 id 落在 userData 里，跨用例会串：每个用例从干净状态开始
  resetAgySessionContext(OWNER_KEY)
  resetAgySessionContext(VISITOR_KEY)
})

afterEach(async () => {
  await stopAgySession(OWNER_KEY)
  await stopAgySession(VISITOR_KEY)
  delete process.env.FAKE_AGY_LOG
  delete process.env.FAKE_AGY_STATE
})

function calls(): { method: string; params: Record<string, any> }[] {
  return fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
}

function launchOpts(over: Partial<AgyLaunchOptions> = {}): AgyLaunchOptions {
  return { sessionKey: OWNER_KEY, chatType: "private", workspaceDir: workspace, resource: RESOURCE, ...over }
}

async function launch(over: Partial<AgyLaunchOptions> = {}): Promise<AgyWorkerSession> {
  const before = h.workerStarts.length
  const r = await launchAgyAgent(launchOpts(over))
  expect(r).toEqual({ ok: true })
  expect(h.workerStarts.length).toBe(before + 1)
  return h.workerStarts[h.workerStarts.length - 1].session as AgyWorkerSession
}

describe("拉起", () => {
  it("主人会话：在工作目录里起 agy，带宿主提示词和 MCP，登记 agy 会话 id 并通知 daemon", async () => {
    const s = await launch()
    expect(s.cwd).toBe(workspace)
    expect(s.policy).toEqual({ audience: "owner" })
    expect(getAgySessionCount()).toBe(1)
    expect(hasPersistedAgySession(OWNER_KEY)).toBe(true)

    const created = calls().find((c) => c.method === "session/new")!
    expect(created.params.cwd).toBe(workspace)
    expect(created.params._meta).toEqual({ antigravity: { systemPrompt: { append: "宿主提示词" } } })
    const names = (created.params.mcpServers as { name: string }[]).map((m) => m.name)
    expect(names).toContain(CLAW_MCP_KEY)
    // daemon 侧运行时标签沿用 llm
    expect(h.notifyLaunched).toHaveBeenCalledWith(OWNER_KEY, expect.objectContaining({ resumed: false, runtime: "llm" }))
  })

  it("访客会话：落在空沙箱目录，不在工作目录里", async () => {
    const s = await launch({ sessionKey: VISITOR_KEY, visitor: VISITOR })
    expect(s.cwd).not.toBe(workspace)
    expect(s.cwd.startsWith(path.join(h.userData, "agy-sandbox"))).toBe(true)
    expect(fs.existsSync(s.cwd)).toBe(true)
    expect(s.policy).toEqual({ audience: "visitor", allowedMcpServers: [CLAW_MCP_KEY, "wk-knowledge"], canRead: false })
  })

  it("找不到 agy：给出安装指引，不起进程", async () => {
    h.binary = undefined
    const r = await launchAgyAgent(launchOpts())
    expect(r.ok).toBe(false)
    expect(r.error).toContain(AGY_INSTALL_DOC_URL)
    expect(getAgySessionCount()).toBe(0)
  })

  it("停掉后再拉起：用同一个 agy 会话 id 恢复，不丢上下文", async () => {
    const first = await launch()
    await stopAgySession(OWNER_KEY)
    expect(getAgySessionCount()).toBe(0)
    const second = await launch()
    expect(second.resumed).toBe(true)
    expect(second.agySessionId).toBe(first.agySessionId)
    const resume = calls().find((c) => c.method === "session/resume")!
    expect(resume.params.sessionId).toBe(first.agySessionId)
    // 恢复后显式 set_model
    expect(calls().some((c) => c.method === "session/set_model")).toBe(true)
  })

  it("想恢复但 agy 里已经没有这个会话：退回新建，登记新的 id，不报错", async () => {
    const first = await launch()
    await stopAgySession(OWNER_KEY)
    fs.rmSync(stateFile, { force: true }) // 假 agy 忘掉所有会话
    const second = await launch()
    expect(second.resumed).toBe(false)
    expect(second.agySessionId).not.toBe(first.agySessionId)
    expect(calls().filter((c) => c.method === "session/resume")).toHaveLength(1)
    // 之后再恢复，用的是新 id
    await stopAgySession(OWNER_KEY)
    const third = await launch()
    expect(third.resumed).toBe(true)
    expect(third.agySessionId).toBe(second.agySessionId)
  })

  it("切供应商搬运（newSession）：忘掉旧 agy 会话，全新起", async () => {
    const first = await launch()
    await stopAgySession(OWNER_KEY)
    const second = await launch({ newSession: true })
    expect(second.resumed).toBe(false)
    expect(second.agySessionId).not.toBe(first.agySessionId)
  })
})

describe("回合", () => {
  it("普通回合：正文作为回复返回（非流式通道）", async () => {
    const s = await launch()
    const r = await executeAgyTurn(s, "你好")
    expect(r.ok).toBe(true)
    expect(r.replyText).toBe("reply:你好")
    expect(r.assistantText).toBe("reply:你好")
  })

  it("主人会话：命令类权限请求放行", async () => {
    const s = await launch()
    const r = await executeAgyTurn(s, "跑一下 [cmd]")
    expect(r).toMatchObject({ ok: true, replyText: "tool ran" })
  })

  it("AI 一个字没回：标记为空回复，由 worker 决定怎么处理", async () => {
    const s = await launch()
    const r = await executeAgyTurn(s, "[silent]")
    expect(r).toMatchObject({ ok: true, empty: true })
  })

  it("访客会话：命令被权限闸拒绝，AI 又没回话 → 替它说明白", async () => {
    const s = await launch({ sessionKey: VISITOR_KEY, visitor: VISITOR })
    const r = await executeAgyTurn(s, "跑一下 [cmd]")
    expect(r.ok).toBe(true)
    expect(r.replyText).toContain("这个机器人暂时做不了这件事")
    expect(r.replyText).toContain("命令")
  })

  it("访客会话：自家 MCP 和白名单里的 MCP 放行，别的拒绝", async () => {
    const s = await launch({ sessionKey: VISITOR_KEY, visitor: VISITOR })
    expect((await executeAgyTurn(s, "[mcp:lk-harness/send_image]")).replyText).toBe("tool ran")
    expect((await executeAgyTurn(s, "[mcp:wk-knowledge/kb.search]")).replyText).toBe("tool ran")
    const denied = await executeAgyTurn(s, "[mcp:lk-harness-admin/manage_agent]")
    expect(denied.replyText).toContain("这个机器人暂时做不了这件事")
    expect(denied.replyText).toContain("lk-harness-admin")
  })

  it("访客会话：不问权限的联网搜索照常完成，不被误拒", async () => {
    const s = await launch({ sessionKey: VISITOR_KEY, visitor: VISITOR })
    const r = await executeAgyTurn(s, "查一下 [web]")
    expect(r).toMatchObject({ ok: true, replyText: "reply:查一下 [web]" })
  })

  it("回合里 agy 进程崩了：回合失败，告诉调用方会话已不可续", async () => {
    const s = await launch()
    const r = await executeAgyTurn(s, "[crash]")
    expect(r.ok).toBe(false)
    expect(r.resumable).toBe(false)
    expect(r.error).toBeTruthy()
  })

  it("带内失败（账号 / 模型文案）：不当正文，按失败返回，带上模型名；网络类先悄悄重试一次", async () => {
    const s = await launch()
    const r = await executeAgyTurn(s, "[fail-inband]")
    expect(r.ok).toBe(false)
    expect(r.error).toContain("failed to construct executor")
    expect(r.error).toContain(s.modelId)
    expect(r.resumable).toBe(true)
    expect(calls().filter((c) => c.method === "session/prompt")).toHaveLength(2)
  }, 15_000)

  it("瞬时带内失败：重试一次就好，用户看不到失败", async () => {
    const s = await launch()
    const r = await executeAgyTurn(s, "[flake-inband] 你好")
    expect(r.ok).toBe(true)
    expect(r.replyText).toContain("reply:")
    expect(r.replyText).not.toContain("failed to construct")
    expect(calls().filter((c) => c.method === "session/prompt")).toHaveLength(2)
  }, 15_000)
})

describe("软打断", () => {
  function fakeWorker(sessionKey: string): AgyWorkerHandle {
    const handle: AgyWorkerHandle = { phase: "processing", abort: new AbortController(), loopPromise: Promise.resolve() }
    registerAgyWorker(sessionKey, handle)
    return handle
  }

  it("回合在跑时打断：发 session/cancel，回合按「已打断」收尾，不算失败，agy 会话还能接着用", async () => {
    const s = await launch()
    const worker = fakeWorker(OWNER_KEY)
    try {
      const turn = executeAgyTurn(s, "[slow] 慢活")
      await vi.waitFor(() => expect(s.turn).not.toBeNull())
      // 等 agy 真的开始这回合再打断
      await vi.waitFor(() => expect(calls().some((c) => c.method === "session/prompt")).toBe(true))
      const interrupt = interruptAgyTurn(OWNER_KEY)
      const result = await turn
      worker.phase = "listening" // worker 回到领消息
      expect(await interrupt).toBe("interrupted")
      expect(result).toMatchObject({ ok: true, cancelled: true })
      expect(result.replyText).toBeUndefined()

      const next = await executeAgyTurn(s, "接着聊")
      expect(next).toMatchObject({ ok: true, replyText: "reply:接着聊" })
    } finally {
      unregisterAgyWorker(OWNER_KEY, worker)
    }
  })

  it("没有回合在跑 / 会话不在线：给出明确状态，不乱发 cancel", async () => {
    expect(await interruptAgyTurn("ch_t|oc_nobody::D:/ws")).toBe("not-running")
    const s = await launch()
    const worker = fakeWorker(OWNER_KEY)
    try {
      worker.phase = "listening"
      expect(await interruptAgyTurn(OWNER_KEY)).toBe("no-turn")
      expect(s.turn).toBeNull()
    } finally {
      unregisterAgyWorker(OWNER_KEY, worker)
    }
  })
})

describe("认证方式", () => {
  const apiKeyResource: AgentResource = { ...RESOURCE, authMode: "api-key", apiKey: "AIza-test-key", baseUrl: "http://gateway.local" }

  it("座席登录（默认）：不调 authenticate，沿用本机登录", async () => {
    await launch()
    expect(calls().some((c) => c.method === "authenticate")).toBe(false)
  })

  it("Gemini API Key：建会话之前先 authenticate，key 走 _meta 不进环境变量；网关地址走环境变量", async () => {
    const savedKey = process.env.GEMINI_API_KEY
    delete process.env.GEMINI_API_KEY // 开发机上可能自己配了，会干扰「key 不进环境变量」的断言
    try {
      await launch({ resource: apiKeyResource })
    } finally {
      if (savedKey !== undefined) process.env.GEMINI_API_KEY = savedKey
    }
    const all = calls()
    const auth = all.find((c) => c.method === "authenticate")!
    expect(auth.params.methodId).toBe("gemini-api-key")
    expect(auth.params._meta).toEqual({ apiKey: "AIza-test-key" })
    expect(auth.params.env.GEMINI_API_KEY).toBeUndefined()
    expect(auth.params.env.GOOGLE_GEMINI_BASE_URL).toBe("http://gateway.local")
    expect(all.findIndex((c) => c.method === "authenticate")).toBeLessThan(all.findIndex((c) => c.method === "session/new"))
  })

  it("Google Cloud：走 agent-platform，项目和区域放进环境变量", async () => {
    await launch({ resource: { ...RESOURCE, authMode: "gcp", gcpProject: "my-proj", gcpLocation: "europe-west4" } })
    const auth = calls().find((c) => c.method === "authenticate")!
    expect(auth.params.methodId).toBe("agent-platform")
    expect(auth.params.env).toMatchObject({ GOOGLE_CLOUD_PROJECT: "my-proj", GOOGLE_CLOUD_LOCATION: "europe-west4" })
  })

  it("API Key 模式没填 key：直接说清楚，不起进程（否则 agy 会悄悄退回座席登录）", async () => {
    const r = await launchAgyAgent(launchOpts({ resource: { ...RESOURCE, authMode: "api-key" } }))
    expect(r.ok).toBe(false)
    expect(r.error).toContain("API Key")
    expect(getAgySessionCount()).toBe(0)
    expect(calls()).toHaveLength(0)
  })

  it("agy 拒绝认证：配置问题，不重试、不退回座席，带上认证方式和原因", async () => {
    process.env.FAKE_AGY_AUTH_FAIL = "GEMINI_API_KEY is not set"
    try {
      const r = await launchAgyAgent(launchOpts({ resource: apiKeyResource }))
      expect(r.ok).toBe(false)
      expect(r.error).toContain("Gemini API Key")
      expect(r.error).toContain("认证失败")
      expect(r.error).toContain("GEMINI_API_KEY is not set")
      expect(calls().filter((c) => c.method === "initialize")).toHaveLength(1)
      expect(getAgySessionCount()).toBe(0)
    } finally {
      delete process.env.FAKE_AGY_AUTH_FAIL
    }
  })

  it("Key 无效在第一个回合才暴露（带内的 agent executor error）：按失败返回，归为认证问题，不当网络瞬时失败重试", async () => {
    const s = await launch({ resource: apiKeyResource })
    const r = await executeAgyTurn(s, "[fail-exec]")
    expect(r.ok).toBe(false)
    expect(r.error).toContain("API key not valid")
    expect(calls().filter((c) => c.method === "session/prompt")).toHaveLength(1)
  })

  it("设置页验证 / 取模型清单：按资源的认证方式走", async () => {
    expect(await verifyAgyResource(apiKeyResource)).toEqual({ ok: true, email: "agy 1.5.32" })
    expect(h.checkAgyResource).toHaveBeenCalledWith(apiKeyResource, expect.anything(), expect.anything())

    // 座席登录：沿用 agy models；其它认证方式只能起 acp 问
    const login = await listAgyModels(RESOURCE, "x")
    expect(login).toEqual({ ok: true, models: [] })
    expect(h.probeAgyAuth).not.toHaveBeenCalled()
    const keyed = await listAgyModels(apiKeyResource, "gemini-3.1-pro-low")
    expect(h.probeAgyAuth).toHaveBeenCalledTimes(1)
    expect(keyed.models).toEqual([{ id: "gemini-3.1-pro-low", label: "Gemini 3.1 Pro (Low)", current: true }])
    // 没填 key：不去探测
    const missing = await listAgyModels({ ...RESOURCE, authMode: "api-key" })
    expect(missing.ok).toBe(false)
    expect(h.probeAgyAuth).toHaveBeenCalledTimes(1)
  })
})

describe("回合中插话", () => {
  function fakeWorker(sessionKey: string): AgyWorkerHandle {
    const handle: AgyWorkerHandle = { phase: "processing", abort: new AbortController(), loopPromise: Promise.resolve() }
    registerAgyWorker(sessionKey, handle)
    return handle
  }

  /** 起一个挂着的回合（假 agy 的 [slow]），等 agy 真的开始这回合 */
  async function startSlowTurn(s: AgyWorkerSession): Promise<{ turn: ReturnType<typeof executeAgyTurn> }> {
    const turn = executeAgyTurn(s, "[slow] 先做这个")
    await vi.waitFor(() => expect(s.turn).not.toBeNull())
    await vi.waitFor(() => expect(calls().some((c) => c.method === "session/prompt")).toBe(true))
    return { turn }
  }

  it("回合进行中插话：并入当前回合，agy 的第一个 prompt 提前返回也不算回合结束，等最后一个 prompt 收尾", async () => {
    const s = await launch()
    const { turn } = await startSlowTurn(s)
    expect(canSteerAgyTurn(s)).toBe(true)
    expect(steerAgyTurn(s, "改成这样 [finish]")).toBe(true)
    const r = await turn
    expect(r.ok).toBe(true)
    // 一个回合里的正文：插话前后的都在
    expect(r.assistantText).toContain("working")
    expect(r.assistantText).toContain("steered:改成这样")
    const prompts = calls().filter((c) => c.method === "session/prompt")
    expect(prompts).toHaveLength(2)
    expect(prompts[1].params.prompt[0].text).toBe("改成这样 [finish]")
    expect(s.turn).toBeNull()
    // 回合已经结束：不能再插
    expect(canSteerAgyTurn(s)).toBe(false)
    expect(steerAgyTurn(s, "晚了")).toBe(false)
    expect(calls().filter((c) => c.method === "session/prompt")).toHaveLength(2)
  })

  it("连着插两次：最后一个 prompt 收尾", async () => {
    const s = await launch()
    const { turn } = await startSlowTurn(s)
    expect(steerAgyTurn(s, "补一条")).toBe(true)
    expect(steerAgyTurn(s, "再补一条 [finish]")).toBe(true)
    const r = await turn
    expect(r.ok).toBe(true)
    expect(r.assistantText).toContain("steered:补一条")
    expect(r.assistantText).toContain("steered:再补一条")
    expect(calls().filter((c) => c.method === "session/prompt")).toHaveLength(3)
  })

  it("插话之后被打断：cancelled 落在最后一个 prompt 上，整个回合按「已打断」收尾；打断之后不再接受插话", async () => {
    const s = await launch()
    const worker = fakeWorker(OWNER_KEY)
    try {
      const { turn } = await startSlowTurn(s)
      expect(steerAgyTurn(s, "补一条")).toBe(true)
      const interrupt = interruptAgyTurn(OWNER_KEY)
      expect(canSteerAgyTurn(s)).toBe(false)
      expect(steerAgyTurn(s, "打断之后来的")).toBe(false)
      const r = await turn
      worker.phase = "listening"
      expect(await interrupt).toBe("interrupted")
      expect(r).toMatchObject({ ok: true, cancelled: true })
      expect(r.replyText).toBeUndefined()
      expect(calls().filter((c) => c.method === "session/prompt")).toHaveLength(2)
      // agy 会话还能接着用
      expect(await executeAgyTurn(s, "接着聊")).toMatchObject({ ok: true, replyText: "reply:接着聊" })
    } finally {
      unregisterAgyWorker(OWNER_KEY, worker)
    }
  })

  describe("流式卡随插话换卡", () => {
    beforeEach(() => {
      h.channel = { id: "ch_t", type: "app", mainUserEnabled: false, showThinkingOthers: true }
      h.streamPosts = []
    })
    afterEach(() => {
      h.channel = undefined
    })

    it("插话前的卡收口，插话后的输出开新卡；回合不算空，正文不 plain 重发", async () => {
      const s = await launch()
      const { turn } = await startSlowTurn(s)
      await vi.waitFor(() => expect(s.streamAgg?.cardId).toBeTruthy())
      const firstCard = s.streamAgg!.cardId

      expect(steerAgyTurn(s, "改成这样 [finish]")).toBe(true)
      const r = await turn
      expect(r).toMatchObject({ ok: true })
      expect(r.empty).toBeUndefined()
      expect(r.replyText).toBeUndefined()

      const replyOf = (p: Record<string, unknown>): string =>
        (p.segments as { type: string; text?: string }[]).filter((x) => x.type === "reply").map((x) => x.text).join("")
      const finishes = h.streamPosts.filter((p) => p.action === "finish")
      expect(finishes).toHaveLength(2)
      expect(finishes[0].card_id).toBe(firstCard)
      expect(replyOf(finishes[0])).toContain("working")
      expect(replyOf(finishes[0])).not.toContain("steered")
      expect(finishes[1].card_id).not.toBe(firstCard)
      expect(replyOf(finishes[1])).toContain("steered:改成这样")
      // 先收口旧卡，新卡才建
      const order = h.streamPosts.map((p) => `${p.action}:${p.card_id ?? ""}`)
      const secondEnsure = h.streamPosts.findIndex((p, i) => p.action === "ensure" && i > h.streamPosts.indexOf(finishes[0]))
      expect(h.streamPosts.indexOf(finishes[0]), order.join(" ")).toBeLessThan(secondEnsure)
    })

    it("插话之后 agy 没再出声：新队列是空的，但插话前那张卡已经出过站，回合不算空", async () => {
      const s = await launch()
      const { turn } = await startSlowTurn(s)
      await vi.waitFor(() => expect(s.streamAgg?.cardId).toBeTruthy())

      expect(steerAgyTurn(s, "[quiet] [finish]")).toBe(true)
      const r = await turn
      expect(r).toMatchObject({ ok: true })
      expect(r.empty).toBeUndefined()
      expect(h.streamPosts.filter((p) => p.action === "finish")).toHaveLength(1)
    })

    it("思考关闭（卡不带过程）：插话前的卡已承载正文，不再 plain 重发", async () => {
      h.channel = { id: "ch_t", type: "app", mainUserEnabled: false, showThinkingOthers: false }
      const s = await launch()
      const { turn } = await startSlowTurn(s)
      await vi.waitFor(() => expect(s.streamAgg?.cardId).toBeTruthy())

      expect(steerAgyTurn(s, "[quiet] [finish]")).toBe(true)
      const r = await turn
      expect(r).toMatchObject({ ok: true, assistantText: "working" })
      expect(r.replyText).toBeUndefined()
    })
  })

  it("没有回合在跑：不能插", async () => {
    const s = await launch()
    expect(canSteerAgyTurn(s)).toBe(false)
    expect(steerAgyTurn(s, "没人听")).toBe(false)
    expect(calls().some((c) => c.method === "session/prompt")).toBe(false)
  })

  it("插话期间 agy 进程崩了：回合失败，会话不可续", async () => {
    const s = await launch()
    const { turn } = await startSlowTurn(s)
    expect(steerAgyTurn(s, "补一条 [crash]")).toBe(true)
    const r = await turn
    expect(r.ok).toBe(false)
    expect(r.resumable).toBe(false)
  })
})

describe("worker 出错退出", () => {
  it("带上失败类别、原始报错和出事的那条消息，并标明是 Antigravity 引擎；连续失败按类别退避", () => {
    clearAllAgyFailStreaks()
    onAgyWorkerFinished(OWNER_KEY, true, { kind: "quota", errorDetail: "RESOURCE_EXHAUSTED", replyToMessageId: "om_1" })
    expect(h.report).toHaveBeenCalledWith(OWNER_KEY, {
      kind: "quota",
      detail: "RESOURCE_EXHAUSTED",
      retry: "auto",
      replyToMessageId: "om_1",
      engine: "antigravity",
    })
    h.report.mockClear()
    onAgyWorkerFinished(OWNER_KEY, false)
    expect(h.report).not.toHaveBeenCalled()
  })
})
