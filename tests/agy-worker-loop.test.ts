/**
 * Antigravity 宿主 worker 的一轮怎么收尾：成功投递、空回复兜底、被打断、会话级失败、进程级失败。
 * 真实的 worker 循环 + 真实的 worker 登记处，替身的回合（executeAgyTurn）/ poll-host / prompt-assembler。
 * 要验证的是：每条路径是否「确认消息 → 不重放；该提示的提示；不该提示的不提示」，以及退出时交出什么。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const m = vi.hoisted(() => ({
  executeAgyTurn: vi.fn(),
  onAgyWorkerFinished: vi.fn(),
  unregisterAgySession: vi.fn(async () => undefined),
  hostNonBlockingPoll: vi.fn(),
  hostBlockingPoll: vi.fn(),
  hostSendText: vi.fn(async () => undefined),
  hostTouchSessionReply: vi.fn(async () => undefined),
  hostConfirmClaimed: vi.fn(async () => undefined),
  markMessagesProcessed: vi.fn(async () => undefined),
  reportAgentFailure: vi.fn(async () => undefined),
  appendMirrorTurns: vi.fn(),
  hostPromptCurrent: vi.fn(() => "hash-1"),
  canSteerAgyTurn: vi.fn(() => true),
  steerAgyTurn: vi.fn(() => true),
  assemble: vi.fn((..._args: unknown[]) => "prompt"),
}))

vi.mock("../electron/agent-antigravity", () => ({
  executeAgyTurn: m.executeAgyTurn,
  onAgyWorkerFinished: m.onAgyWorkerFinished,
  unregisterAgySession: m.unregisterAgySession,
  canSteerAgyTurn: m.canSteerAgyTurn,
  steerAgyTurn: m.steerAgyTurn,
}))
vi.mock("../electron/agent-activity", () => ({ noteAgentActivity: vi.fn() }))
vi.mock("../electron/poll-host", () => ({
  hostBlockingPoll: m.hostBlockingPoll,
  hostNonBlockingPoll: m.hostNonBlockingPoll,
  hostConfirmClaimed: m.hostConfirmClaimed,
  hostTouchSessionReply: m.hostTouchSessionReply,
  hostSendText: m.hostSendText,
  markMessagesProcessed: m.markMessagesProcessed,
}))
vi.mock("../electron/agent-failure-notice", () => ({ reportAgentFailure: m.reportAgentFailure }))
vi.mock("../electron/prompt-assembler", () => ({ assembleSdkWorkerTurnPrompt: m.assemble }))
vi.mock("../electron/carryover", () => ({ appendMirrorTurns: m.appendMirrorTurns, replyTexts: vi.fn(() => []) }))
vi.mock("../electron/ui-logger", () => ({ pushUiLog: vi.fn() }))
vi.mock("../electron/stream-card", () => ({ rebaseUnensuredQueue: vi.fn() }))

import { startAgyWorkerLoop } from "../electron/antigravity-session-worker"
import { isAgyWorkerActive, wakeAgyWorkers } from "../electron/agy-worker-registry"

const batch = (...ids: string[]) => ({ messages: ids.map((id) => ({ text: `消息 ${id}`, messageId: id })) })

function hangUntilAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
  })
}

let seq = 0
function start(over: { firstTurn?: boolean; steerMidTurn?: boolean } = {}) {
  const key = `ch_t|oc_agy${++seq}::D:/ws`
  const session = {
    sessionKey: key,
    resource: { id: "agy_test", type: "antigravity", name: "Antigravity", ...(over.steerMidTurn === undefined ? {} : { steerMidTurn: over.steerMidTurn }) },
    abort: new AbortController(),
    seenMessageIds: new Set<string>(),
    processedMessageIds: new Set<string>(),
    streamAgg: null,
    lastActivityAt: Date.now(),
    client: { cancel: vi.fn() },
    agySessionId: "agy-1",
  }
  const done = startAgyWorkerLoop(session as never, {
    persistentPoll: true,
    promptCtx: {} as never,
    hostPrompt: { launched: "hash-1", current: m.hostPromptCurrent },
    firstTurn: over.firstTurn ?? false,
    withMemory: false,
  })
  return { key, session, done }
}

/** 先给一批消息，之后的 poll 一律挂着直到被中止 */
function pollOnce(result: { messages: { text: string; messageId: string }[]; reason?: string }): void {
  m.hostBlockingPoll
    .mockResolvedValueOnce(result)
    .mockImplementation((_key: string, signal: AbortSignal) => hangUntilAbort(signal))
}

beforeEach(() => {
  for (const fn of [
    m.executeAgyTurn, m.onAgyWorkerFinished, m.hostNonBlockingPoll, m.hostBlockingPoll, m.hostSendText,
    m.hostTouchSessionReply, m.markMessagesProcessed, m.reportAgentFailure, m.appendMirrorTurns,
    m.unregisterAgySession, m.hostConfirmClaimed, m.canSteerAgyTurn, m.steerAgyTurn, m.assemble,
  ]) fn.mockClear()
  m.hostBlockingPoll.mockReset()
  m.executeAgyTurn.mockReset()
  m.canSteerAgyTurn.mockReturnValue(true)
  m.steerAgyTurn.mockReturnValue(true)
  m.hostNonBlockingPoll.mockReset()
  m.hostNonBlockingPoll.mockResolvedValue({ messages: [] })
  m.hostPromptCurrent.mockReturnValue("hash-1")
})

async function stop(s: ReturnType<typeof start>): Promise<void> {
  s.session.abort.abort()
  await s.done
}

describe("成功的回合", () => {
  it("非流式通道：正文用文本投递，镜像记下用户原文和回复，最后确认这批消息", async () => {
    pollOnce(batch("m1", "m2"))
    m.executeAgyTurn.mockResolvedValue({ ok: true, replyText: "你好呀", assistantText: "你好呀" })
    const s = start()

    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    expect(m.hostSendText).toHaveBeenCalledWith("你好呀", s.key, "m2")
    expect(m.appendMirrorTurns).toHaveBeenCalledWith(s.key, expect.arrayContaining([{ role: "assistant", text: "你好呀" }]))
    expect(m.markMessagesProcessed.mock.calls[0][2]).toHaveLength(2)
    expect(m.reportAgentFailure).not.toHaveBeenCalled()
    await stop(s)
    expect(m.onAgyWorkerFinished).toHaveBeenCalledWith(s.key, false, expect.anything())
  })

  it("流式通道（卡片已承载正文）：不再文本重发，只 touch 一下告诉 daemon 有出站", async () => {
    pollOnce(batch("m1"))
    m.executeAgyTurn.mockResolvedValue({ ok: true, assistantText: "卡片里的正文" })
    const s = start()

    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    expect(m.hostSendText).not.toHaveBeenCalled()
    expect(m.hostTouchSessionReply).toHaveBeenCalledWith(s.key)
    await stop(s)
  })

  it("已处理过的消息被重投：跳过，不再跑回合", async () => {
    m.hostBlockingPoll
      .mockResolvedValueOnce(batch("m1"))
      .mockResolvedValueOnce(batch("m1"))
      .mockImplementation((_key: string, signal: AbortSignal) => hangUntilAbort(signal))
    m.executeAgyTurn.mockResolvedValue({ ok: true, replyText: "好", assistantText: "好" })
    // 第一批处理完成后，第二批（同 id）到来
    const s = start()
    s.session.processedMessageIds.add("m1")
    await vi.waitFor(() => expect(m.hostConfirmClaimed).toHaveBeenCalled())
    expect(m.executeAgyTurn).not.toHaveBeenCalled()
    await stop(s)
  })
})

describe("空回复", () => {
  it("AI 一个字没回：发可见兜底，镜像只记用户原文，消息照样确认", async () => {
    pollOnce(batch("m1"))
    m.executeAgyTurn.mockResolvedValue({ ok: true, empty: true })
    const s = start()

    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    expect(m.hostSendText).toHaveBeenCalledWith(expect.stringContaining("本回合模型无有效输出"), s.key, "m1")
    const mirrored = m.appendMirrorTurns.mock.calls[0][1] as { role: string }[]
    expect(mirrored.some((t) => t.role === "assistant")).toBe(false)
    await stop(s)
  })
})

describe("被软打断", () => {
  it("不算失败、不发兜底：半截正文进镜像，这批消息记为已处理，worker 接着领消息", async () => {
    pollOnce(batch("m1"))
    m.executeAgyTurn.mockResolvedValue({ ok: true, cancelled: true, assistantText: "做到一半" })
    const s = start()

    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    expect(m.hostSendText).not.toHaveBeenCalled()
    expect(m.reportAgentFailure).not.toHaveBeenCalled()
    expect(m.appendMirrorTurns).toHaveBeenCalledWith(s.key, expect.arrayContaining([{ role: "assistant", text: "做到一半" }]))
    expect(isAgyWorkerActive(s.key)).toBe(true)
    await stop(s)
    expect(m.onAgyWorkerFinished).toHaveBeenCalledWith(s.key, false, expect.anything())
  })
})

describe("失败的回合", () => {
  it("会话还能续（账号 / 模型 / 额度报错）：确认这批消息不重放，提示用户重发，worker 继续在线", async () => {
    pollOnce(batch("m1"))
    m.executeAgyTurn.mockResolvedValue({
      ok: false,
      error: "RESOURCE_EXHAUSTED: you have exhausted your capacity（gemini-4）",
      resumable: true,
    })
    const s = start()

    await vi.waitFor(() => expect(m.reportAgentFailure).toHaveBeenCalledTimes(1))
    expect(m.reportAgentFailure).toHaveBeenCalledWith(s.key, {
      kind: "quota",
      detail: "RESOURCE_EXHAUSTED: you have exhausted your capacity（gemini-4）",
      retry: "resend",
      replyToMessageId: "m1",
      engine: "antigravity",
    })
    expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1)
    expect(m.hostTouchSessionReply).toHaveBeenCalled()
    expect(isAgyWorkerActive(s.key)).toBe(true)
    await stop(s)
    expect(m.onAgyWorkerFinished).toHaveBeenCalledWith(s.key, false, expect.anything())
  })

  it("会话不可续（agy 进程崩了）：这批消息不确认，worker 带着失败类别和出事的消息退出，由调度器重投", async () => {
    pollOnce(batch("m1", "m2"))
    m.executeAgyTurn.mockResolvedValue({ ok: false, error: "agy 进程已退出（code 3）", resumable: false })
    const s = start()

    await vi.waitFor(() => expect(m.onAgyWorkerFinished).toHaveBeenCalledTimes(1))
    await s.done
    expect(m.markMessagesProcessed).not.toHaveBeenCalled()
    expect(m.onAgyWorkerFinished).toHaveBeenCalledWith(s.key, true, {
      kind: "other",
      errorDetail: "agy 进程已退出（code 3）",
      replyToMessageId: "m2",
    })
    expect(isAgyWorkerActive(s.key)).toBe(false)
    expect(m.unregisterAgySession).toHaveBeenCalledTimes(1)
  })

  it("通道已换 Agent 资源（fatal）：不提示、不确认，交给新引擎重新拉起", async () => {
    pollOnce(batch("m1"))
    m.executeAgyTurn.mockResolvedValue({ ok: false, error: "通道已换 Agent 资源", fatal: true })
    const s = start()

    await vi.waitFor(() => expect(m.onAgyWorkerFinished).toHaveBeenCalledTimes(1))
    await s.done
    expect(m.markMessagesProcessed).not.toHaveBeenCalled()
    const [, errored, opts] = m.onAgyWorkerFinished.mock.calls[0]
    expect(errored).toBe(true)
    expect(opts.replyToMessageId).toBeUndefined()
  })

  it("回合里抛异常（网络）：按报错文字归类，带上这条消息", async () => {
    pollOnce(batch("m1"))
    m.executeAgyTurn.mockRejectedValue(new Error("read ECONNRESET"))
    const s = start()

    await vi.waitFor(() => expect(m.onAgyWorkerFinished).toHaveBeenCalledTimes(1))
    await s.done
    expect(m.onAgyWorkerFinished).toHaveBeenCalledWith(s.key, true, {
      kind: "network",
      errorDetail: "read ECONNRESET",
      replyToMessageId: "m1",
    })
  })

  it("poll 自己出错：没有消息在处理，不能带上一轮的旧消息", async () => {
    let polls = 0
    m.hostBlockingPoll.mockImplementation(() => {
      polls++
      return polls === 1 ? Promise.resolve(batch("m1")) : Promise.reject(new Error("poll HTTP 500"))
    })
    m.executeAgyTurn.mockResolvedValue({ ok: true, replyText: "好", assistantText: "好" })
    const s = start()

    await vi.waitFor(() => expect(m.onAgyWorkerFinished).toHaveBeenCalledTimes(1))
    await s.done
    const [, errored, opts] = m.onAgyWorkerFinished.mock.calls[0]
    expect(errored).toBe(true)
    expect(opts.errorDetail).toBe("poll HTTP 500")
    expect(opts.replyToMessageId).toBeUndefined()
  })
})

describe("宿主提示词变了", () => {
  it("规则或 Skill 名单有变化：这批消息不处理也不确认，worker 干净退出等调度器重投", async () => {
    pollOnce(batch("m1"))
    m.hostPromptCurrent.mockReturnValue("hash-2")
    const s = start()

    await s.done
    expect(m.executeAgyTurn).not.toHaveBeenCalled()
    expect(m.markMessagesProcessed).not.toHaveBeenCalled()
    expect(m.onAgyWorkerFinished).toHaveBeenCalledWith(s.key, false, expect.anything())
  })
})

describe("按需唤醒", () => {
  it("poll 返回 end：worker 正常退出，释放 agy 进程", async () => {
    m.hostBlockingPoll.mockResolvedValue({ messages: [], reason: "end" })
    const s = start()
    await s.done
    expect(m.unregisterAgySession).toHaveBeenCalledTimes(1)
    expect(m.onAgyWorkerFinished).toHaveBeenCalledWith(s.key, false, expect.anything())
  })
})
