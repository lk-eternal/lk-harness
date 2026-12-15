import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 真实的 executeSdkTurn / sendSdkPrompt + 假的 @cursor/sdk：
 * 发送时撞上「残留 active run」→ cancel 它 → 重发又挂住超时（实测会连着撞好几回）。
 * 超时放弃的那次 send 事后若还是建出了 run，没人接手：必须立刻取消，
 * 否则它会白跑（在 Cursor 上记一次请求），还会成为下一次重发撞上的残留 run。
 */
const h = vi.hoisted(() => ({
  dir: "",
  create: vi.fn(),
  resume: vi.fn(),
  listRuns: vi.fn(),
  cancelRun: vi.fn(),
  startWorker: vi.fn(),
}))

vi.mock("electron", async () => {
  const fs = await import("node:fs")
  const os = await import("node:os")
  const path = await import("node:path")
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-sdk-late-"))
  return {
    app: { getPath: () => h.dir, isPackaged: false, getAppPath: () => h.dir, getVersion: () => "0.0.0" },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
  }
})
vi.mock("@cursor/sdk", () => ({
  Agent: { resume: h.resume, create: h.create, listRuns: h.listRuns, getRun: vi.fn(), cancelRun: h.cancelRun },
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
  resolveChannelForSession: vi.fn(() => undefined),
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

import { executeSdkTurn, launchSdkAgent, type SdkSessionAgent } from "../electron/agent-sdk"
import { initSessionModelStore } from "../src/shared/session-model-store"

const ACTIVE_RUN_ERROR = "Agent agent-t already has active run"

function fakeRun(id: string) {
  return {
    id,
    status: "finished" as string,
    durationMs: 12,
    result: "",
    cancel: vi.fn(async () => undefined),
    wait: vi.fn(async () => ({})),
    // 空事件流：回合立刻结束，这里只关心 send 这一步
    stream: async function* () {},
  }
}

let seq = 0
let session: SdkSessionAgent
let agent: { agentId: string; close: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> }

beforeEach(async () => {
  process.env.CURSOR_RIPGREP_PATH = "stub"
  initSessionModelStore(h.dir)
  h.create.mockReset()
  h.resume.mockReset()
  h.listRuns.mockReset()
  h.cancelRun.mockReset()
  h.startWorker.mockReset()
  h.startWorker.mockImplementation(() => new Promise<void>(() => {}))
  h.listRuns.mockResolvedValue({ items: [{ id: "run-old", status: "running" }] })
  h.cancelRun.mockResolvedValue(undefined)
  agent = { agentId: "agent-t", close: vi.fn(), send: vi.fn() }
  h.create.mockResolvedValue(agent)

  seq += 1
  const r = await launchSdkAgent({
    sessionKey: `app_l${seq}|chat${seq}::${h.dir}`,
    chatType: "p2p",
    workspaceDir: h.dir,
    apiKey: "key",
    model: "grok-4.7",
    senderOpenId: "ou_x",
  })
  expect(r.ok).toBe(true)
  session = h.startWorker.mock.calls[0][0] as SdkSessionAgent
})

afterEach(() => {
  vi.useRealTimers()
})

describe("撞上残留 active run 后重发", () => {
  it("cancel 残留 run 后重发成功：用重发的 run，不会多取消任何东西", async () => {
    const fresh = fakeRun("run-new")
    agent.send
      .mockRejectedValueOnce(new Error(ACTIVE_RUN_ERROR))
      .mockResolvedValueOnce(fresh)

    const result = await executeSdkTurn(session, "做点什么")

    expect(result.ok).toBe(true)
    expect(h.cancelRun).toHaveBeenCalledTimes(1)
    expect(agent.send).toHaveBeenCalledTimes(2)
    expect(fresh.cancel).not.toHaveBeenCalled()
  })

  it("重发挂住超时：这一轮按失败处理；它事后才建出的 run 立刻被取消，不留成下一次的残留 run", async () => {
    vi.useFakeTimers()
    let releaseLate!: (run: unknown) => void
    agent.send
      .mockRejectedValueOnce(new Error(ACTIVE_RUN_ERROR))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseLate = resolve }))

    const turn = executeSdkTurn(session, "做点什么").then(
      () => new Error("不应该成功"),
      (e: unknown) => e as Error,
    )
    await vi.advanceTimersByTimeAsync(30_000)
    const err = await turn
    expect(err.message).toBe("send after cancel timed out after 30000ms")

    const late = fakeRun("run-late")
    releaseLate(late)
    await vi.waitFor(() => expect(late.cancel).toHaveBeenCalledTimes(1))
  })

  it("超时之前就返回的 run 不会被取消", async () => {
    vi.useFakeTimers()
    let release!: (run: unknown) => void
    const fr = fakeRun("run-ok")
    agent.send
      .mockRejectedValueOnce(new Error(ACTIVE_RUN_ERROR))
      .mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))

    const turn = executeSdkTurn(session, "做点什么")
    await vi.advanceTimersByTimeAsync(10_000)
    release(fr)
    const result = await turn
    await vi.advanceTimersByTimeAsync(60_000)

    expect(result.ok).toBe(true)
    expect(fr.cancel).not.toHaveBeenCalled()
  })

  it("重发与 cancel 后的重发都撞上 active run、cancel/挂接又没用：force 重发挂住超时，晚到的 run 同样被取消", async () => {
    vi.useFakeTimers()
    let releaseForce!: (run: unknown) => void
    // listRuns 先给一个残留 run（cancelActiveRun 用），之后没有可挂接的 run（tryReattachActiveRun 返回 null）
    h.listRuns
      .mockResolvedValueOnce({ items: [{ id: "run-old", status: "running" }] })
      .mockResolvedValue({ items: [] })
    agent.send
      .mockRejectedValueOnce(new Error(ACTIVE_RUN_ERROR))
      .mockRejectedValueOnce(new Error(ACTIVE_RUN_ERROR))
      .mockImplementationOnce(() => new Promise((resolve) => { releaseForce = resolve }))

    const turn = executeSdkTurn(session, "做点什么").then(
      () => new Error("不应该成功"),
      (e: unknown) => e as Error,
    )
    await vi.advanceTimersByTimeAsync(30_000)
    const err = await turn
    expect(err.message).toBe("force send timed out after 30000ms")

    const late = fakeRun("run-late-force")
    releaseForce(late)
    await vi.waitFor(() => expect(late.cancel).toHaveBeenCalledTimes(1))
  })
})
