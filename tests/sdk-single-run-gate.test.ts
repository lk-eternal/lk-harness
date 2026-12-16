import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 单次请求连续对话的开关怎么一路传到 worker：
 * - 通道配置：主用户 / 其他人各一个，默认关
 * - launchSdkAgent：要长连接；任务会话、访客档（工具受限，不一定有 Shell）都不开，其余按开关
 */
const h = vi.hoisted(() => ({
  dir: "",
  create: vi.fn(),
  resume: vi.fn(),
  startWorker: vi.fn(),
}))

vi.mock("electron", async () => {
  const fs = await import("node:fs")
  const os = await import("node:os")
  const path = await import("node:path")
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-sdk-single-"))
  return {
    app: { getPath: () => h.dir, isPackaged: false, getAppPath: () => h.dir, getVersion: () => "0.0.0" },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
  }
})
vi.mock("@cursor/sdk", () => ({
  Agent: { resume: h.resume, create: h.create, listRuns: vi.fn(), getRun: vi.fn(), cancelRun: vi.fn() },
  Cursor: { models: { list: vi.fn(async () => []) } },
  JsonlLocalAgentStore: class {},
}))
vi.mock("../electron/ui-logger", () => ({
  pushUiLog: vi.fn(),
  broadcastLog: vi.fn(),
  broadcastSessionStatus: vi.fn(),
}))
vi.mock("../electron/config-store", () => ({
  getAgentResource: vi.fn(() => ({})),
  resolveChannelForSession: vi.fn(() => ({ type: "app", showThinking: true, showThinkingOthers: true })),
}))
vi.mock("../electron/daemon-client", () => ({
  readLockFile: vi.fn(() => ({ port: 4321 })),
  httpPost: vi.fn(async () => ({ ok: true })),
  notifySessionLaunched: vi.fn(async () => undefined),
}))
vi.mock("../electron/prompt-assembler", () => ({
  resolveDaemonPortForPrompt: vi.fn(() => undefined),
}))
vi.mock("../electron/sdk-session-worker", () => ({
  startSdkWorkerLoop: h.startWorker,
  isSdkWorkerActive: vi.fn(() => false),
  stopSdkWorker: vi.fn(async () => undefined),
}))

import { launchSdkAgent } from "../electron/agent-sdk"
import { normalizeSingleRunIdleMin, resolveChannelSessionFlags, SINGLE_RUN_IDLE_MIN_DEFAULT, SINGLE_RUN_IDLE_MIN_MAX } from "../src/shared/channel-types"
import { resolveVisitorLimits } from "../src/shared/visitor-limits"
import { initSessionModelStore } from "../src/shared/session-model-store"

describe("通道配置：resolveChannelSessionFlags 的 singleRun", () => {
  it("没配（含没有通道）：主用户和其他人都是关", () => {
    expect(resolveChannelSessionFlags(undefined, "main").singleRun).toBe(false)
    expect(resolveChannelSessionFlags(undefined, "others").singleRun).toBe(false)
    expect(resolveChannelSessionFlags({}, "main").singleRun).toBe(false)
    expect(resolveChannelSessionFlags({}, "others").singleRun).toBe(false)
  })

  it("主用户和其他人各管各的，互不影响", () => {
    expect(resolveChannelSessionFlags({ singleRunMain: true }, "main").singleRun).toBe(true)
    expect(resolveChannelSessionFlags({ singleRunMain: true }, "others").singleRun).toBe(false)
    expect(resolveChannelSessionFlags({ singleRunOthers: true }, "others").singleRun).toBe(true)
    expect(resolveChannelSessionFlags({ singleRunOthers: true }, "main").singleRun).toBe(false)
  })

  it("不影响别的开关", () => {
    const f = resolveChannelSessionFlags({ singleRunMain: true }, "main")
    expect(f).toMatchObject({ keepSession: true, persistentPoll: true, showThinking: true, singleRun: true })
  })
})

describe("连续对话的空闲收尾（singleRunIdleMin）", () => {
  it("规整：没填 / 不是数 / 负数 = 默认 30；0 = 不限；小数取整；超过一天按一天", () => {
    expect(SINGLE_RUN_IDLE_MIN_DEFAULT).toBe(30)
    for (const bad of [undefined, null, "", "abc", Number.NaN, Number.POSITIVE_INFINITY, -1, "30"]) {
      expect(normalizeSingleRunIdleMin(bad)).toBe(30)
    }
    expect(normalizeSingleRunIdleMin(0)).toBe(0)
    expect(normalizeSingleRunIdleMin(45)).toBe(45)
    expect(normalizeSingleRunIdleMin(12.6)).toBe(13)
    expect(normalizeSingleRunIdleMin(999_999)).toBe(SINGLE_RUN_IDLE_MIN_MAX)
  })

  it("通道配置：没配默认 30 分钟；主用户和其他人各管各的；0 保持 0", () => {
    expect(resolveChannelSessionFlags(undefined, "main").singleRunIdleMin).toBe(30)
    expect(resolveChannelSessionFlags({}, "others").singleRunIdleMin).toBe(30)
    expect(resolveChannelSessionFlags({ singleRunIdleMinMain: 10 }, "main").singleRunIdleMin).toBe(10)
    expect(resolveChannelSessionFlags({ singleRunIdleMinMain: 10 }, "others").singleRunIdleMin).toBe(30)
    expect(resolveChannelSessionFlags({ singleRunIdleMinOthers: 90 }, "others").singleRunIdleMin).toBe(90)
    expect(resolveChannelSessionFlags({ singleRunIdleMinOthers: 90 }, "main").singleRunIdleMin).toBe(30)
    expect(resolveChannelSessionFlags({ singleRunIdleMinMain: 0 }, "main").singleRunIdleMin).toBe(0)
  })
})

describe("launchSdkAgent：singleRun 交给 worker 之前的兜底", () => {
  let seq = 0
  beforeEach(() => {
    process.env.CURSOR_RIPGREP_PATH = "stub"
    initSessionModelStore(h.dir)
    h.create.mockReset()
    h.resume.mockReset()
    h.startWorker.mockReset()
    h.startWorker.mockImplementation(() => new Promise<void>(() => {}))
    h.create.mockResolvedValue({ agentId: "agent-t", close: vi.fn(), send: vi.fn() })
  })

  async function launchedWith(extra: Record<string, unknown>): Promise<boolean | undefined> {
    seq += 1
    const r = await launchSdkAgent({
      sessionKey: `app_g${seq}|chat${seq}::${h.dir}`,
      chatType: "p2p",
      workspaceDir: h.dir,
      apiKey: "key",
      model: "grok-4.7",
      senderOpenId: "ou_x",
      ...extra,
    } as never)
    expect(r.ok).toBe(true)
    return (h.startWorker.mock.calls[0][1] as { singleRun?: boolean }).singleRun
  }

  it("开了且长连接：交给 worker 的是开", async () => {
    expect(await launchedWith({ persistentPoll: true, singleRun: true })).toBe(true)
  })

  it("没开 / 没传：关", async () => {
    expect(await launchedWith({ persistentPoll: true, singleRun: false })).toBe(false)
    h.startWorker.mockClear()
    expect(await launchedWith({ persistentPoll: true })).toBe(false)
  })

  it("长连接没开（回答完就收回合）：不可能连续对话，关", async () => {
    expect(await launchedWith({ persistentPoll: false, singleRun: true })).toBe(false)
  })

  it("不保留会话（每条消息全新会话）：长连接随之关，连续对话也关", async () => {
    expect(await launchedWith({ keepSession: false, persistentPoll: true, singleRun: true })).toBe(false)
  })

  it("任务会话：关", async () => {
    expect(await launchedWith({ chatType: "task", persistentPoll: true, singleRun: true })).toBe(false)
  })

  it("空闲收尾分钟数一并交给 worker：没传按 30，传 0 保持 0（不限），传多少给多少", async () => {
    await launchedWith({ persistentPoll: true, singleRun: true })
    expect((h.startWorker.mock.calls[0][1] as { singleRunIdleMin?: number }).singleRunIdleMin).toBe(30)
    h.startWorker.mockClear()
    await launchedWith({ persistentPoll: true, singleRun: true, singleRunIdleMin: 0 })
    expect((h.startWorker.mock.calls[0][1] as { singleRunIdleMin?: number }).singleRunIdleMin).toBe(0)
    h.startWorker.mockClear()
    await launchedWith({ persistentPoll: true, singleRun: true, singleRunIdleMin: 45 })
    expect((h.startWorker.mock.calls[0][1] as { singleRunIdleMin?: number }).singleRunIdleMin).toBe(45)
  })

  it("访客档（工具受限，不一定有 Shell）：关；同我档（不受限）不受影响", async () => {
    const visitor = resolveVisitorLimits({ visitorTier: "visitor" }, "others")!
    expect(await launchedWith({ persistentPoll: true, singleRun: true, visitor })).toBe(false)
    h.startWorker.mockClear()
    expect(await launchedWith({ persistentPoll: true, singleRun: true })).toBe(true)
  })
})
