import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 群信息只在新账本的第一轮给（时机和会话记忆一样，看 withMemory）：
 * 第一轮问 group-context 要、放进这一轮的提示词；之后的轮次不再要；取不到不挡这一轮。
 * 真实的两个 worker 循环 + 替身的引擎、poll-host、prompt-assembler、group-context。
 */
const m = vi.hoisted(() => ({
  assembleTurn: vi.fn(),
  assembleSdk: vi.fn(),
  groupForFirstTurn: vi.fn(),
  executeLlmPiTurn: vi.fn(),
  executeSdkTurn: vi.fn(),
  hostNonBlockingPoll: vi.fn(),
  hostBlockingPoll: vi.fn(),
  markMessagesProcessed: vi.fn(),
}))

vi.mock("../electron/agent-activity", () => ({ noteAgentActivity: vi.fn() }))
vi.mock("../electron/agent-llm", () => ({
  executeLlmPiTurn: m.executeLlmPiTurn,
  onLlmWorkerFinished: vi.fn(),
  registerLlmSession: vi.fn(),
  unregisterLlmSession: vi.fn(async () => undefined),
}))
vi.mock("../electron/agent-sdk", () => ({
  executeSdkTurn: m.executeSdkTurn,
  finishInterruptedTurn: vi.fn(async () => undefined),
  onSdkWorkerFinished: vi.fn(),
  unregisterSdkSessionForWorker: vi.fn(async () => undefined),
}))
vi.mock("../electron/poll-host", () => ({
  hostBlockingPoll: m.hostBlockingPoll,
  hostNonBlockingPoll: m.hostNonBlockingPoll,
  hostConfirmClaimed: vi.fn(async () => undefined),
  hostTouchSessionReply: vi.fn(async () => undefined),
  hostSendText: vi.fn(async () => undefined),
  markMessagesProcessed: m.markMessagesProcessed,
}))
vi.mock("../electron/agent-failure-notice", () => ({ reportAgentFailure: vi.fn(async () => undefined) }))
vi.mock("../electron/prompt-assembler", () => ({
  assembleTurnPrompt: m.assembleTurn,
  assembleSdkWorkerTurnPrompt: m.assembleSdk,
  planHostPrompt: vi.fn(() => undefined),
}))
vi.mock("../electron/group-context", () => ({ groupForFirstTurn: m.groupForFirstTurn }))
vi.mock("../electron/carryover", () => ({ appendMirrorTurns: vi.fn(), replyTexts: vi.fn(() => []) }))
vi.mock("../electron/ui-logger", () => ({ pushUiLog: vi.fn() }))
vi.mock("../electron/stream-card", () => ({ rebaseUnensuredQueue: vi.fn() }))
vi.mock("../electron/session-retention", () => ({ rolloverSessionLedgerIfNeeded: async () => false }))

import { startLlmWorkerLoop, stopLlmWorker } from "../electron/llm-session-worker"
import { startSdkWorkerLoop, stopSdkWorker } from "../electron/sdk-session-worker"

const CTX = { sessionKey: "ch_f|oc_g1::project_p1", meta: { chatId: "ch_f|oc_g1", chatType: "project" } }
const GROUP = { id: "oc_g1", name: "测试群", at: 1, members: [{ id: "ou_a", name: "甲" }] }

const batch = (id: string) => ({ messages: [{ text: `消息 ${id}`, messageId: id }] })

interface Harness {
  assemble: ReturnType<typeof vi.fn>
  executeTurn: ReturnType<typeof vi.fn>
  start(key: string, withMemory: boolean): void
  stop(key: string): Promise<void>
}

const llm: Harness = {
  assemble: m.assembleTurn,
  executeTurn: m.executeLlmPiTurn,
  start: (key, withMemory) =>
    void startLlmWorkerLoop(
      { sessionKey: key, abort: new AbortController(), lastActivityAt: 0, seenMessageIds: new Set<string>(), processedMessageIds: new Set<string>() } as never,
      { persistentPoll: true, promptCtx: CTX as never, hostPrompt: { launched: "v", current: () => "v" }, firstTurn: true, withMemory },
    ),
  stop: stopLlmWorker,
}

const sdk: Harness = {
  assemble: m.assembleSdk,
  executeTurn: m.executeSdkTurn,
  start: (key, withMemory) =>
    void startSdkWorkerLoop(
      {
        sessionKey: key,
        run: null,
        abortController: new AbortController(),
        seenMessageIds: new Set<string>(),
        processedMessageIds: new Set<string>(),
        streamAgg: null,
      } as never,
      { persistentPoll: true, promptCtx: CTX as never, firstTurn: true, withMemory },
    ),
  stop: stopSdkWorker,
}

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset()
  m.assembleTurn.mockReturnValue("prompt")
  m.assembleSdk.mockReturnValue("prompt")
  m.executeLlmPiTurn.mockResolvedValue({ ok: true, replyText: "好" })
  m.executeSdkTurn.mockResolvedValue({ ok: true })
  m.markMessagesProcessed.mockResolvedValue(undefined)
  // 第一轮从启动时的即时 poll 领到，第二轮从阻塞 poll 领到，之后一直挂着直到 worker 被停止
  m.hostNonBlockingPoll.mockResolvedValueOnce(batch("m1"))
  m.hostBlockingPoll
    .mockImplementationOnce(async () => batch("m2"))
    .mockImplementation((_key: string, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    }))
})

describe.each([["LLM", llm], ["SDK", sdk]] as const)("%s worker：第一轮的群信息", (name, h) => {
  const key = (n: number) => `${name}-group-${n}`
  const groupOfCall = (n: number) => (h.assemble.mock.calls[n][2] as { group?: unknown }).group

  it("新账本的第一轮要群信息、放进这一轮；第二轮不再要", async () => {
    m.groupForFirstTurn.mockResolvedValue(GROUP)
    h.start(key(1), true)
    await vi.waitFor(() => expect(h.executeTurn).toHaveBeenCalledTimes(2))

    expect(m.groupForFirstTurn).toHaveBeenCalledTimes(1)
    expect(m.groupForFirstTurn).toHaveBeenCalledWith(CTX)
    expect(groupOfCall(0)).toBe(GROUP)
    expect(groupOfCall(1)).toBeUndefined()
    await h.stop(key(1))
  })

  it("账本是续上的（不带记忆的拉起）：不要群信息", async () => {
    m.groupForFirstTurn.mockResolvedValue(GROUP)
    h.start(key(2), false)
    await vi.waitFor(() => expect(h.executeTurn).toHaveBeenCalledTimes(2))

    expect(m.groupForFirstTurn).not.toHaveBeenCalled()
    expect(groupOfCall(0)).toBeUndefined()
    await h.stop(key(2))
  })

  it("这个会话没有群信息（不是项目群会话）：这一轮照常，不带", async () => {
    m.groupForFirstTurn.mockResolvedValue(undefined)
    h.start(key(3), true)
    await vi.waitFor(() => expect(h.executeTurn).toHaveBeenCalledTimes(2))

    expect(groupOfCall(0)).toBeUndefined()
    await h.stop(key(3))
  })

  it("取群信息出了错：不挡这一轮，照常交给 AI", async () => {
    m.groupForFirstTurn.mockRejectedValue(new Error("boom"))
    h.start(key(4), true)
    await vi.waitFor(() => expect(h.executeTurn).toHaveBeenCalledTimes(2))

    expect(groupOfCall(0)).toBeUndefined()
    await h.stop(key(4))
  })
})
