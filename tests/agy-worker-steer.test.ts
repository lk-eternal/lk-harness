/**
 * Antigravity worker 的回合中插话：回合进行中领新消息并入当前回合。
 * 真实的 worker 循环 + 真实的 worker 登记处（wakeAgyWorkers 就是 daemon queue-update 事件的入口），
 * 替身的回合（executeAgyTurn 由测试手动收尾）/ poll-host / steerAgyTurn。
 * 要验证的是：什么时候领、领到的怎么分流（并入 / 留给下一轮 / 不碰）、收尾时确认和镜像覆盖哪些消息。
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
  appendMirrorTurns: vi.fn(),
  canSteerAgyTurn: vi.fn(() => true),
  steerAgyTurn: vi.fn(() => true),
  assemble: vi.fn((..._args: unknown[]) => "assembled"),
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
vi.mock("../electron/agent-failure-notice", () => ({ reportAgentFailure: vi.fn(async () => undefined) }))
vi.mock("../electron/prompt-assembler", () => ({ assembleSdkWorkerTurnPrompt: m.assemble }))
vi.mock("../electron/carryover", () => ({ appendMirrorTurns: m.appendMirrorTurns, replyTexts: vi.fn(() => []) }))
vi.mock("../electron/ui-logger", () => ({ pushUiLog: vi.fn() }))
vi.mock("../electron/stream-card", () => ({ rebaseUnensuredQueue: vi.fn() }))

import { startAgyWorkerLoop } from "../electron/antigravity-session-worker"
import { wakeAgyWorkers } from "../electron/agy-worker-registry"

type Msg = { text: string; messageId: string }
const msg = (id: string): Msg => ({ text: `消息 ${id}`, messageId: id })
const batch = (...ids: string[]) => ({ messages: ids.map(msg) })

function hangUntilAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
  })
}

let seq = 0
function start(over: { steerMidTurn?: boolean; persistentPoll?: boolean } = {}) {
  const key = `ch_t|oc_steer${++seq}::D:/ws`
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
    persistentPoll: over.persistentPoll ?? true,
    promptCtx: {} as never,
    hostPrompt: { launched: "hash-1", current: () => "hash-1" },
    firstTurn: false,
    withMemory: false,
  })
  return { key, session, done }
}

async function stop(s: ReturnType<typeof start>): Promise<void> {
  s.session.abort.abort()
  await s.done
}

/** 回合由测试手动收尾：返回「结束这个回合」的函数 */
function manualTurns(): { finishNext: (r?: Record<string, unknown>) => void } {
  const finishers: ((r: Record<string, unknown>) => void)[] = []
  m.executeAgyTurn.mockImplementation(() => new Promise((resolve) => { finishers.push(resolve as (r: Record<string, unknown>) => void) }))
  return {
    finishNext: (r = { ok: true, replyText: "好", assistantText: "好" }) => {
      const f = finishers.shift()
      if (!f) throw new Error("没有进行中的回合")
      f(r)
    },
  }
}

/** 先给一批消息，之后的阻塞 poll 一律挂着直到被中止 */
function firstBatch(...ids: string[]): void {
  m.hostBlockingPoll
    .mockResolvedValueOnce(batch(...ids))
    .mockImplementation((_key: string, signal: AbortSignal) => hangUntilAbort(signal))
}

beforeEach(() => {
  for (const fn of [
    m.onAgyWorkerFinished, m.hostSendText, m.hostTouchSessionReply, m.hostConfirmClaimed, m.markMessagesProcessed,
    m.appendMirrorTurns, m.unregisterAgySession, m.assemble,
  ]) fn.mockClear()
  m.executeAgyTurn.mockReset()
  m.hostBlockingPoll.mockReset()
  m.hostNonBlockingPoll.mockReset()
  m.hostNonBlockingPoll.mockResolvedValue({ messages: [] })
  m.canSteerAgyTurn.mockReset()
  m.canSteerAgyTurn.mockReturnValue(true)
  m.steerAgyTurn.mockReset()
  m.steerAgyTurn.mockReturnValue(true)
})

describe("并入当前回合", () => {
  it("收到队列有新消息的通知：领到新的并作为插话送进去（带说明），已在处理的那批不重复；收尾时一起确认、一起进镜像、回复最后一条", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    const s = start()
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))

    // 非阻塞 poll 会把正在处理的 m1 一并返回：必须按 id 去重
    m.hostNonBlockingPoll.mockResolvedValue(batch("m1", "m2"))
    wakeAgyWorkers()
    await vi.waitFor(() => expect(m.steerAgyTurn).toHaveBeenCalledTimes(1))

    const [, steerPrompt] = m.steerAgyTurn.mock.calls[0] as unknown as [unknown, string]
    expect(steerPrompt).toContain("回合进行中收到的新消息")
    expect(steerPrompt).toContain("assembled")
    // 拼给 agy 的只有新的 m2
    const assembled = m.assemble.mock.calls.map((c) => (c[0] as Msg[]).map((x) => x.messageId))
    expect(assembled).toContainEqual(["m2"])
    expect(s.session.seenMessageIds.has("m2")).toBe(true)

    // 同一批再来一次：已并入，不再插第二次
    wakeAgyWorkers()
    await vi.waitFor(() => expect(m.hostNonBlockingPoll.mock.calls.length).toBeGreaterThanOrEqual(2))
    expect(m.steerAgyTurn).toHaveBeenCalledTimes(1)

    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    const marked = m.markMessagesProcessed.mock.calls[0] as unknown[]
    expect((marked[2] as Msg[]).map((x) => x.messageId)).toEqual(["m1", "m2"])
    // 没有留着没并入的消息：确认走默认（删 .claimed）
    expect(marked[3]).toBeUndefined()
    expect(m.hostSendText).toHaveBeenCalledWith("好", s.key, "m2")
    await stop(s)
  })

  it("回合结束后不再领：通知来了也不碰队列", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    const s = start()
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))
    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    m.hostNonBlockingPoll.mockClear()
    wakeAgyWorkers()
    await new Promise((r) => setTimeout(r, 30))
    expect(m.hostNonBlockingPoll).not.toHaveBeenCalled()
    await stop(s)
  })
})

describe("不能插的时候", () => {
  it("回合在收尾 / 已被打断（canSteer=false）：根本不领，消息留在队列里等下一轮的阻塞 poll", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    m.canSteerAgyTurn.mockReturnValue(false)
    const s = start()
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))
    wakeAgyWorkers()
    await new Promise((r) => setTimeout(r, 30))
    expect(m.hostNonBlockingPoll).not.toHaveBeenCalled()
    expect(m.steerAgyTurn).not.toHaveBeenCalled()
    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    await stop(s)
  })

  it("领的当口回合刚好收尾（steer 被拒）：消息不丢，这批的确认不删它们，收尾后直接接着处理，不经 poll", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    m.steerAgyTurn.mockReturnValue(false)
    const s = start()
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))

    m.hostNonBlockingPoll.mockResolvedValue(batch("m1", "m2"))
    wakeAgyWorkers()
    await vi.waitFor(() => expect(m.steerAgyTurn).toHaveBeenCalledTimes(1))

    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    const first = m.markMessagesProcessed.mock.calls[0] as unknown[]
    expect((first[2] as Msg[]).map((x) => x.messageId)).toEqual(["m1"])
    // 确认被换成了空操作：m2 的 .claimed 还要留着
    expect(typeof first[3]).toBe("function")
    expect(m.hostConfirmClaimed).not.toHaveBeenCalled()

    // 第二个回合直接处理 m2（阻塞 poll 只调过一次）
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(2))
    expect(m.hostBlockingPoll).toHaveBeenCalledTimes(1)
    const second = m.assemble.mock.calls.map((c) => (c[0] as Msg[]).map((x) => x.messageId))
    expect(second[second.length - 1]).toEqual(["m2"])
    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(2))
    const secondMark = m.markMessagesProcessed.mock.calls[1] as unknown[]
    expect((secondMark[2] as Msg[]).map((x) => x.messageId)).toEqual(["m2"])
    expect(secondMark[3]).toBeUndefined()
    await stop(s)
  })

  it("定时任务触发这类内部消息不并入用户的回合：留给下一轮单独处理；用户点选的答案照常并入", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    const s = start()
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))

    m.hostNonBlockingPoll.mockResolvedValue(batch("m1", "internal_task_9_123", "internal_app_ans1"))
    wakeAgyWorkers()
    await vi.waitFor(() => expect(m.steerAgyTurn).toHaveBeenCalledTimes(1))
    const steered = m.assemble.mock.calls.map((c) => (c[0] as Msg[]).map((x) => x.messageId))
    expect(steered).toContainEqual(["internal_app_ans1"])

    turns.finishNext()
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(2))
    const last = m.assemble.mock.calls.map((c) => (c[0] as Msg[]).map((x) => x.messageId)).pop()
    expect(last).toEqual(["internal_task_9_123"])
    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(2))
    await stop(s)
  })

  it("资源里关了「回合中并入」：不领，新消息排在后面等下一轮", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    const s = start({ steerMidTurn: false })
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))
    m.hostNonBlockingPoll.mockResolvedValue(batch("m1", "m2"))
    wakeAgyWorkers()
    await new Promise((r) => setTimeout(r, 30))
    expect(m.hostNonBlockingPoll).not.toHaveBeenCalled()
    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    await stop(s)
  })

  it("按需唤醒的 worker（非长连接）：不并入", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    const s = start({ persistentPoll: false })
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))
    wakeAgyWorkers()
    await new Promise((r) => setTimeout(r, 30))
    expect(m.hostNonBlockingPoll).not.toHaveBeenCalled()
    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    await stop(s)
  })

  it("领取本身失败（daemon 抖了一下）：不影响回合，下次通知再试", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    const s = start()
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))
    m.hostNonBlockingPoll.mockRejectedValueOnce(new Error("ECONNREFUSED"))
    wakeAgyWorkers()
    await vi.waitFor(() => expect(m.hostNonBlockingPoll).toHaveBeenCalledTimes(1))
    m.hostNonBlockingPoll.mockResolvedValue(batch("m1", "m2"))
    wakeAgyWorkers()
    await vi.waitFor(() => expect(m.steerAgyTurn).toHaveBeenCalledTimes(1))
    turns.finishNext()
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    expect(m.onAgyWorkerFinished).not.toHaveBeenCalled()
    await stop(s)
  })
})

describe("并入之后的收尾", () => {
  it("并入后被打断：整批（含插话）都记为已处理，镜像带上两条用户消息和半截正文", async () => {
    firstBatch("m1")
    const turns = manualTurns()
    const s = start()
    await vi.waitFor(() => expect(m.executeAgyTurn).toHaveBeenCalledTimes(1))
    m.hostNonBlockingPoll.mockResolvedValue(batch("m1", "m2"))
    wakeAgyWorkers()
    await vi.waitFor(() => expect(m.steerAgyTurn).toHaveBeenCalledTimes(1))
    turns.finishNext({ ok: true, cancelled: true, assistantText: "做到一半" })
    await vi.waitFor(() => expect(m.markMessagesProcessed).toHaveBeenCalledTimes(1))
    expect(((m.markMessagesProcessed.mock.calls[0] as unknown[])[2] as Msg[]).map((x) => x.messageId)).toEqual(["m1", "m2"])
    const mirrored = m.appendMirrorTurns.mock.calls[0][1] as { role: string; text: string }[]
    expect(mirrored.filter((t) => t.role === "user")).toHaveLength(2)
    expect(mirrored).toContainEqual({ role: "assistant", text: "做到一半" })
    await stop(s)
  })
})
