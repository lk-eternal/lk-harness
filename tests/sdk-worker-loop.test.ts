import { afterAll, beforeEach, describe, expect, it, vi } from "vitest"
import { stopLoopWaitServer } from "../electron/loop-wait-server"
import { LOOP_END_MARK, LOOP_MESSAGES_MARK, LOOP_NO_REPLY_MARK, LOOP_TIMEOUT_MARK } from "../src/shared/loop-protocol"

/**
 * 单次请求连续对话在 worker 里的整条链路：真实的 worker 循环 + 真实的回合控制器 + 真实的本机等待接口，
 * 替身的 agent-sdk / poll-host / prompt-assembler。「模型」是 executeSdkTurn 的替身：它从提示词里读出等待命令的地址，
 * 像 curl 一样去 GET，拿到的响应正文就是模型会看到的东西。
 * 要验证的是：一个 run 里按轮收口（封卡、镜像、确认消息的顺序和一轮一个 run 时一样）、新一轮的提示词怎么来、各种收尾路径。
 */
const mocks = vi.hoisted(() => ({
  order: [] as string[],
  assemble: vi.fn(),
  plan: vi.fn(),
  executeSdkTurn: vi.fn(),
  openStream: vi.fn(),
  endsWithReply: vi.fn(),
  settle: vi.fn(),
  hostNonBlockingPoll: vi.fn(),
  hostBlockingPoll: vi.fn(),
  hostTouchSessionReply: vi.fn(),
  markMessagesProcessed: vi.fn(),
  finishInterruptedTurn: vi.fn(),
  onSdkWorkerFinished: vi.fn(),
  appendMirrorTurns: vi.fn(),
  replyTexts: vi.fn(),
  rollover: vi.fn(),
  standbyOff: vi.fn(),
  log: vi.fn(),
}))

vi.mock("../electron/agent-sdk", () => ({
  executeSdkTurn: mocks.executeSdkTurn,
  openStreamForSdkTurn: mocks.openStream,
  sdkLoopTurnEndsWithReply: mocks.endsWithReply,
  settleSdkLoopTurn: mocks.settle,
  finishInterruptedTurn: mocks.finishInterruptedTurn,
  onSdkWorkerFinished: mocks.onSdkWorkerFinished,
  unregisterSdkSessionForWorker: vi.fn(async () => undefined),
}))
vi.mock("../electron/poll-host", () => ({
  hostBlockingPoll: mocks.hostBlockingPoll,
  hostNonBlockingPoll: mocks.hostNonBlockingPoll,
  hostConfirmClaimed: vi.fn(async () => undefined),
  hostTouchSessionReply: mocks.hostTouchSessionReply,
  markMessagesProcessed: mocks.markMessagesProcessed,
}))
vi.mock("../electron/prompt-assembler", () => ({
  assembleSdkWorkerTurnPrompt: mocks.assemble,
  planHostPrompt: mocks.plan,
}))
vi.mock("../electron/carryover", () => ({ appendMirrorTurns: mocks.appendMirrorTurns, replyTexts: mocks.replyTexts }))
vi.mock("../electron/ui-logger", () => ({ pushUiLog: mocks.log }))
vi.mock("../electron/stream-card", () => ({ rebaseUnensuredQueue: vi.fn(), postStandbyOff: mocks.standbyOff }))
vi.mock("../electron/session-retention", () => ({
  rolloverSessionLedgerIfNeeded: mocks.rollover,
}))

import { endSdkStandby, interruptSdkWorkerTurn, isSdkWorkerActive, startSdkWorkerLoop, stopSdkWorker, updateSdkWorkerSingleRun } from "../electron/sdk-session-worker"

afterAll(async () => { await stopLoopWaitServer() })

interface FakeSession {
  sessionKey: string
  run: { cancel: ReturnType<typeof vi.fn> } | null
  abortController: AbortController
  processedMessageIds: Set<string>
  streamAgg: { segments: unknown[] } | null
  interruptRequested?: boolean
  protocolHash?: string
  ledgerRollover?: boolean
  loop?: { hideCall(id: string): void; noteOutput(): void; waiting: boolean; inTurn: boolean }
  turnReplies?: Map<string, string>
}

function fakeSession(sessionKey: string, cancel?: () => void): FakeSession {
  return {
    sessionKey,
    run: { cancel: vi.fn(async () => { mocks.order.push("cancel"); cancel?.() }) },
    abortController: new AbortController(),
    processedMessageIds: new Set<string>(),
    streamAgg: { segments: [] },
  }
}

function start(session: FakeSession, opts: { singleRun?: boolean; singleRunIdleMin?: number; singleRunEligible?: boolean } = {}): void {
  void startSdkWorkerLoop(session as never, {
    persistentPoll: true,
    singleRun: opts.singleRun ?? true,
    singleRunEligible: opts.singleRunEligible,
    singleRunIdleMin: opts.singleRunIdleMin,
    promptCtx: {} as never,
    firstTurn: true,
    withMemory: false,
  })
}

const V1 = { text: "宿主提示词-v1", hash: "hash-v1", reason: "new-ledger" as const }

const waitUrlOf = (prompt: string): string => {
  const m = prompt.match(/http:\/\/127\.0\.0\.1:\d+\/lk-loop\/wait\?token=[0-9a-f]+/)
  if (!m) throw new Error(`提示词里没有等待命令:\n${prompt}`)
  return m[0]
}
/** 像 curl 一样等：返回命令输出 */
const curl = async (url: string, signal?: AbortSignal): Promise<string> => (await fetch(url, { signal })).text()

/** hostBlockingPoll 脚本：按顺序给结果，用完就挂着直到被中止 */
function blockingPollScript(script: Array<{ messages: Array<{ text: string; messageId: string }>; reason?: string }>): void {
  const queue = [...script]
  mocks.hostBlockingPoll.mockImplementation((_key: string, signal: AbortSignal) => {
    mocks.order.push("poll")
    const next = queue.shift()
    if (next) return Promise.resolve(next)
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    })
  })
}

const firstMessage = (id = "m1", text = "第一条") =>
  mocks.hostNonBlockingPoll.mockResolvedValue({ messages: [{ text, messageId: id }] })

beforeEach(() => {
  for (const m of Object.values(mocks)) if (typeof m === "function") (m as ReturnType<typeof vi.fn>).mockReset()
  mocks.order.length = 0
  mocks.assemble.mockImplementation((messages: Array<{ messageId?: string }>, _ctx: unknown, opts?: { hostPrompt?: string; loopProtocol?: string }) =>
    [opts?.hostPrompt, opts?.loopProtocol, `turn:${messages.map((m) => m.messageId).join(",")}`].filter(Boolean).join("\n\n"))
  mocks.plan.mockImplementation((_ctx: unknown, delivered: string | undefined) => (delivered === V1.hash ? undefined : V1))
  mocks.openStream.mockImplementation(() => { mocks.order.push("open") })
  mocks.endsWithReply.mockReturnValue(true)
  mocks.settle.mockImplementation(async () => { mocks.order.push("settle"); return [{ type: "reply", text: "回复" }] })
  mocks.hostTouchSessionReply.mockImplementation(async () => { mocks.order.push("touch") })
  mocks.markMessagesProcessed.mockImplementation(async () => { mocks.order.push("confirm") })
  mocks.appendMirrorTurns.mockImplementation(() => { mocks.order.push("mirror") })
  mocks.finishInterruptedTurn.mockResolvedValue(undefined)
  mocks.replyTexts.mockReturnValue(["回复"])
  mocks.rollover.mockResolvedValue(false)
})

describe("一个 run 里连续处理多条消息", () => {
  it("第一轮带协议块和等待命令；模型执行命令领到第二条，提示词是第二轮的信封，不再带宿主提示词；每轮按顺序收口", async () => {
    firstMessage()
    blockingPollScript([
      { messages: [{ text: "第二条", messageId: "m2" }] },
      { messages: [], reason: "end" },
    ])
    const outputs: string[] = []
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      const url = waitUrlOf(prompt)
      session.loop!.hideCall("c1") // 事件流认出了等待命令的 running 事件
      outputs.push(await curl(url))
      session.loop!.hideCall("c2")
      outputs.push(await curl(url))
      return { ok: true }
    })
    const session = fakeSession("s-loop-1")

    start(session)
    await vi.waitFor(() => expect(outputs).toHaveLength(2))
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(3)) // 两次是等待命令领的，第三次是 run 结束后 worker 自己的

    // 只有一个 run
    expect(mocks.executeSdkTurn).toHaveBeenCalledTimes(1)

    // 第一轮提示词：宿主提示词 → 协议块 → 信封
    const first = mocks.assemble.mock.calls[0][2] as { hostPrompt?: string; loopProtocol?: string }
    expect(first.hostPrompt).toBe(V1.text)
    expect(first.loopProtocol).toContain("lk-loop/wait")
    expect(first.loopProtocol).toContain(LOOP_MESSAGES_MARK)

    // 命令输出：第一行是标记，后面是第二轮的信封；宿主提示词指纹已在第一轮收口时记下，所以第二轮不再带
    expect(outputs[0].split("\n")[0]).toBe(LOOP_MESSAGES_MARK)
    expect(outputs[0]).toContain("turn:m2")
    expect(outputs[0]).not.toContain(V1.text)
    expect(mocks.assemble.mock.calls[1][2]).toEqual({ hostPrompt: undefined })
    expect(outputs[1].split("\n")[0]).toBe(LOOP_END_MARK)

    // 每一轮的收口顺序和一轮一个 run 时一致：封卡 → 镜像 → 回复已出站 → 确认消息 → 才去领下一批
    expect(mocks.order.slice(0, 12)).toEqual([
      "settle", "mirror", "touch", "confirm", "poll", "open",
      "settle", "mirror", "touch", "confirm", "poll", "poll",
    ])
    expect(mocks.markMessagesProcessed.mock.calls.map((c) => (c[2] as Array<{ messageId: string }>).map((m) => m.messageId))).toEqual([["m1"], ["m2"]])
    expect(mocks.appendMirrorTurns.mock.calls.map((c) => c[1])).toEqual([
      [{ role: "user", text: "第一条" }, { role: "assistant", text: "回复" }],
      [{ role: "user", text: "第二条" }, { role: "assistant", text: "回复" }],
    ])
    expect(session.protocolHash).toBe(V1.hash)

    // run 结束后：连续模式的痕迹清干净，worker 还活着，回去自己监听
    expect(session.loop).toBeUndefined()
    expect(isSdkWorkerActive("s-loop-1")).toBe(true)

    await stopSdkWorker("s-loop-1")
  })

  it("模型回复完没有执行等待命令就结束了：按一轮一个 run 的老办法收尾，记一条 WARN，worker 继续监听", async () => {
    firstMessage()
    blockingPollScript([])
    mocks.executeSdkTurn.mockImplementationOnce(async () => ({ ok: true }))
    const session = fakeSession("s-loop-early")

    start(session)
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1)) // worker 自己的监听

    expect(mocks.settle).not.toHaveBeenCalled() // 没走过等待命令，没有按轮收口
    expect(mocks.markMessagesProcessed).toHaveBeenCalledTimes(1)
    expect(mocks.markMessagesProcessed.mock.calls[0][2]).toEqual([expect.objectContaining({ messageId: "m1" })])
    expect(mocks.appendMirrorTurns).toHaveBeenCalledTimes(1)
    expect(session.protocolHash).toBe(V1.hash)
    expect(mocks.log).toHaveBeenCalledWith("SDK", "WARN", expect.stringContaining("没有执行等待命令"))
    expect(isSdkWorkerActive("s-loop-early")).toBe(true)
    await stopSdkWorker("s-loop-early")
  })

  it("命令领来的新一轮，模型一个字没输出就结束了（命令输出没交到它手里）：不确认、不记镜像，留给重投，记 WARN", async () => {
    firstMessage()
    blockingPollScript([{ messages: [{ text: "第二条", messageId: "m2" }] }])
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      session.loop!.hideCall("c1")
      await curl(waitUrlOf(prompt)) // 领到 m2，开了第二轮，然后 run 就结束了：模型没有任何输出
      return { ok: true }
    })
    const session = fakeSession("s-loop-unseen")

    start(session)
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(2)) // 等待命令一次 + run 结束后 worker 自己一次

    // 只有第一轮在等待命令里收过口；m2 没确认、没进镜像
    expect(mocks.markMessagesProcessed.mock.calls.map((c) => (c[2] as Array<{ messageId: string }>).map((m) => m.messageId))).toEqual([["m1"]])
    expect(mocks.appendMirrorTurns).toHaveBeenCalledTimes(1)
    expect(mocks.log).toHaveBeenCalledWith("SDK", "WARN", expect.stringContaining("没有交到模型手里"))
    expect(isSdkWorkerActive("s-loop-unseen")).toBe(true)
    await stopSdkWorker("s-loop-unseen")
  })

  it("对照：新一轮模型有输出再结束（没来得及执行等待命令）：消息照常确认，记「没有执行等待命令」", async () => {
    firstMessage()
    blockingPollScript([{ messages: [{ text: "第二条", messageId: "m2" }] }])
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      session.loop!.hideCall("c1")
      await curl(waitUrlOf(prompt))
      session.loop!.noteOutput() // 模型读到了第二条，回复了
      return { ok: true }
    })
    const session = fakeSession("s-loop-seen")

    start(session)
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(2))

    expect(mocks.markMessagesProcessed.mock.calls.map((c) => (c[2] as Array<{ messageId: string }>).map((m) => m.messageId))).toEqual([["m1"], ["m2"]])
    expect(mocks.appendMirrorTurns).toHaveBeenCalledTimes(2)
    expect(mocks.log).toHaveBeenCalledWith("SDK", "WARN", expect.stringContaining("没有执行等待命令"))
    expect(mocks.log).not.toHaveBeenCalledWith("SDK", "WARN", expect.stringContaining("没有交到模型手里"))
    await stopSdkWorker("s-loop-seen")
  })

  it("账本超限也不在 run 里滚动：每一轮收口都不碰账本、照常领下一条，run 结束后才检查，滚动后 worker 退出", async () => {
    firstMessage()
    blockingPollScript([
      { messages: [{ text: "第二条", messageId: "m2" }] },
      { messages: [], reason: "end" },
    ])
    mocks.rollover.mockResolvedValue(true)
    const outputs: string[] = []
    let rolloverCallsInRun = -1
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      const url = waitUrlOf(prompt)
      session.loop!.hideCall("c1")
      outputs.push(await curl(url))
      session.loop!.hideCall("c2")
      outputs.push(await curl(url))
      rolloverCallsInRun = mocks.rollover.mock.calls.length
      return { ok: true }
    })
    const session = fakeSession("s-loop-rollover")

    start(session)
    await vi.waitFor(() => expect(mocks.onSdkWorkerFinished).toHaveBeenCalledTimes(1))

    expect(outputs[0].split("\n")[0]).toBe(LOOP_MESSAGES_MARK) // 第一轮收口后账本超限，run 照样往下走
    expect(outputs[0]).toContain("turn:m2")
    expect(outputs[1].split("\n")[0]).toBe(LOOP_END_MARK) // 这次结束是 daemon 说的，不是因为滚动
    expect(rolloverCallsInRun).toBe(0) // run 还活着的时候一次都没检查
    expect(mocks.rollover).toHaveBeenCalledTimes(1) // run 结束后检查一次
    expect(session.ledgerRollover).toBe(true)
    expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(2) // 只有两次等待命令领消息，run 结束后不再监听
    expect(mocks.onSdkWorkerFinished.mock.calls[0][1]).toBe(false) // 不算异常
    expect(isSdkWorkerActive("s-loop-rollover")).toBe(false)
  })

  it("这一轮发过回复：镜像记发回复工具发出去的内容（用户看到的），不记卡里的正文", async () => {
    firstMessage()
    blockingPollScript([{ messages: [], reason: "end" }])
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      session.loop!.hideCall("c1")
      await curl(waitUrlOf(prompt))
      return { ok: true }
    })
    const session = fakeSession("s-loop-sent")
    session.turnReplies = new Map([["r1", "先说结论"], ["r2", "再补一句"]])

    start(session)
    await vi.waitFor(() => expect(mocks.appendMirrorTurns).toHaveBeenCalledTimes(1))

    expect(mocks.appendMirrorTurns.mock.calls[0][1]).toEqual([
      { role: "user", text: "第一条" },
      { role: "assistant", text: "先说结论\n\n再补一句" },
    ])
    expect(mocks.replyTexts).not.toHaveBeenCalled()
    await stopSdkWorker("s-loop-sent")
  })

  it("没发过回复（提醒后仍然没发）：镜像退回卡里的正文，不丢内容", async () => {
    firstMessage()
    blockingPollScript([{ messages: [], reason: "end" }])
    mocks.endsWithReply.mockReturnValue(false)
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      const url = waitUrlOf(prompt)
      session.loop!.hideCall("c1")
      await curl(url) // no-reply
      session.loop!.hideCall("c2")
      await curl(url) // 提醒过一次，照常收口
      return { ok: true }
    })
    const session = fakeSession("s-loop-unsent")

    start(session)
    await vi.waitFor(() => expect(mocks.appendMirrorTurns).toHaveBeenCalledTimes(1))

    expect(mocks.appendMirrorTurns.mock.calls[0][1]).toEqual([
      { role: "user", text: "第一条" },
      { role: "assistant", text: "回复" },
    ])
    await stopSdkWorker("s-loop-unsent")
  })

  it("没有发回复：第一次执行等待命令拿到 no-reply，这一轮没收口（不封卡、不确认）；补发了回复再等才收口", async () => {
    firstMessage()
    blockingPollScript([{ messages: [], reason: "end" }])
    mocks.endsWithReply.mockReturnValueOnce(false).mockReturnValue(true)
    const outputs: string[] = []
    let closedAfterFirst = -1
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      const url = waitUrlOf(prompt)
      session.loop!.hideCall("c1")
      outputs.push(await curl(url))
      closedAfterFirst = mocks.settle.mock.calls.length + mocks.markMessagesProcessed.mock.calls.length
      session.loop!.hideCall("c2") // 模型补发了回复，又来等
      outputs.push(await curl(url))
      return { ok: true }
    })
    const session = fakeSession("s-loop-no-reply")

    start(session)
    await vi.waitFor(() => expect(outputs).toHaveLength(2))

    expect(closedAfterFirst).toBe(0)
    expect(outputs[0].split("\n")[0]).toBe(LOOP_NO_REPLY_MARK)
    expect(outputs[1].split("\n")[0]).toBe(LOOP_END_MARK)
    expect(mocks.settle).toHaveBeenCalledTimes(1)
    expect(mocks.log).toHaveBeenCalledWith("SDK", "WARN", expect.stringContaining("先不收口"))
    await stopSdkWorker("s-loop-no-reply")
  })

  it("没开单次请求：提示词没有协议块，不建控制器，和原来完全一样", async () => {
    firstMessage()
    blockingPollScript([])
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession) => {
      expect(session.loop).toBeUndefined()
      return { ok: true }
    })
    const session = fakeSession("s-loop-off")

    start(session, { singleRun: false })
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1))

    expect((mocks.assemble.mock.calls[0][2] as { loopProtocol?: string }).loopProtocol).toBeUndefined()
    expect(mocks.settle).not.toHaveBeenCalled()
    expect(mocks.log).not.toHaveBeenCalledWith("SDK", "WARN", expect.stringContaining("没有执行等待命令"))
    await stopSdkWorker("s-loop-off")
  })

  /** 把系统时间当时钟拨：每段 poll 过 4 分钟、空返回（只假装 Date，真的网络请求和 waitFor 照常） */
  function quietNightPoll(): void {
    mocks.hostBlockingPoll.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 4 * 60_000)
      return { messages: [], reason: "timeout" }
    })
  }

  it("空闲收尾：够久没人说话，等待命令返回 end，run 干净结束，worker 接着按空闲退出（整夜不再保活）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      firstMessage()
      quietNightPoll()
      const outputs: string[] = []
      mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
        const url = waitUrlOf(prompt)
        session.loop!.hideCall("c1")
        outputs.push(await curl(url)) // 24 分钟到点，还没到 30 分钟：心跳
        session.loop!.hideCall("c2")
        outputs.push(await curl(url)) // 32 分钟：收尾
        return { ok: true }
      })
      const session = fakeSession("s-loop-idle")

      start(session, { singleRunIdleMin: 30 })
      await vi.waitFor(() => expect(outputs).toHaveLength(2))

      expect(outputs[0].split("\n")[0]).toBe(LOOP_TIMEOUT_MARK)
      expect(outputs[1].split("\n")[0]).toBe(LOOP_END_MARK)
      expect(outputs[1]).toContain("收尾")
      // 只有一个 run，收尾后 worker 自己按空闲退出（不是出错）：下一条消息 Resume 新开一个 run，只算一次
      await vi.waitFor(() => expect(isSdkWorkerActive("s-loop-idle")).toBe(false))
      expect(mocks.executeSdkTurn).toHaveBeenCalledTimes(1)
      expect(mocks.onSdkWorkerFinished).toHaveBeenCalledWith("s-loop-idle", false, expect.anything())
      expect(mocks.log).toHaveBeenCalledWith("SDK", "INFO", expect.stringContaining("收尾原因=idle"))
      expect(mocks.log).toHaveBeenCalledWith("SDK", "INFO", expect.stringContaining("空闲超过 30 分钟，worker 退出"))
    } finally {
      vi.useRealTimers()
    }
  })

  it("空闲收尾设成 0（不限）：同样安静一整天也只是心跳，run 一直挂着", async () => {
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      firstMessage()
      quietNightPoll()
      const outputs: string[] = []
      mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
        const url = waitUrlOf(prompt)
        for (let i = 0; i < 4; i++) {
          session.loop!.hideCall(`c${i}`)
          outputs.push(await curl(url)) // 每次 24 分钟：4 次近 100 分钟，远超 30 分钟
        }
        return { ok: true }
      })
      const session = fakeSession("s-loop-idle-off")

      start(session, { singleRunIdleMin: 0 })
      await vi.waitFor(() => expect(outputs).toHaveLength(4))

      expect(outputs.map((o) => o.split("\n")[0])).toEqual(Array(4).fill(LOOP_TIMEOUT_MARK))
      expect(mocks.log).not.toHaveBeenCalledWith("SDK", "INFO", expect.stringContaining("收尾原因=idle"))
      await stopSdkWorker("s-loop-idle-off")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("连续模式下的软打断", () => {
  it("模型正在等下一条：没有回合可打断（no-turn），不 cancel；新消息本来就会被等待命令领走", async () => {
    firstMessage()
    blockingPollScript([]) // 等待命令的 poll 一直挂着
    const ac = new AbortController()
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      session.loop!.hideCall("c1")
      try { await curl(waitUrlOf(prompt), ac.signal) } catch { /* run 被取消，curl 被杀 */ }
      return { ok: false, errorDetail: "aborted" }
    })
    const session = fakeSession("s-loop-int-wait", () => ac.abort())

    start(session)
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1))
    expect(session.loop?.waiting).toBe(true)

    expect(await interruptSdkWorkerTurn("s-loop-int-wait")).toBe("no-turn")
    expect(session.run!.cancel).not.toHaveBeenCalled()
    expect(session.interruptRequested).toBeFalsy()

    await stopSdkWorker("s-loop-int-wait")
    expect(isSdkWorkerActive("s-loop-int-wait")).toBe(false)
  })

  it("这一轮还在回复（没到等待命令）：照常软打断，取消 run，被打断的这一轮封卡、记镜像、确认消息，worker 回去监听", async () => {
    firstMessage()
    blockingPollScript([])
    let finishRun!: (r: { ok: boolean }) => void
    mocks.executeSdkTurn.mockImplementationOnce(() => new Promise((resolve) => { finishRun = resolve }))
    const session = fakeSession("s-loop-int-turn", () => finishRun({ ok: true }))

    start(session)
    await vi.waitFor(() => expect(mocks.executeSdkTurn).toHaveBeenCalledTimes(1))

    expect(await interruptSdkWorkerTurn("s-loop-int-turn")).toBe("interrupted")
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1))

    expect(mocks.finishInterruptedTurn).toHaveBeenCalledTimes(1)
    expect(mocks.markMessagesProcessed.mock.calls[0][2]).toEqual([expect.objectContaining({ messageId: "m1" })])
    expect(mocks.appendMirrorTurns).toHaveBeenCalledTimes(1)
    expect(mocks.log).not.toHaveBeenCalledWith("SDK", "WARN", expect.stringContaining("没有执行等待命令"))
    expect(isSdkWorkerActive("s-loop-int-turn")).toBe(true)
    await stopSdkWorker("s-loop-int-turn")
  })
})

describe("收尾", () => {
  it("run 在等待中被停止：挂着的等待被掐掉，口令注销，旧命令再来只得到 error", async () => {
    firstMessage()
    blockingPollScript([])
    const ac = new AbortController()
    let url = ""
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      url = waitUrlOf(prompt)
      session.loop!.hideCall("c1")
      try { await curl(url, ac.signal) } catch { /* 被杀 */ }
      return { ok: false, errorDetail: "aborted" }
    })
    const session = fakeSession("s-loop-stop", () => ac.abort())

    start(session)
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1))
    await stopSdkWorker("s-loop-stop")

    const stale = await curl(url)
    expect(stale.split("\n")[0]).toBe("[lk-wait:error]")
    expect(session.loop).toBeUndefined()
  })

  it("run 出错：按失败处理，失败提示回复的是出错时还开着的那一轮的最后一条消息", async () => {
    firstMessage()
    blockingPollScript([{ messages: [{ text: "第二条", messageId: "m2" }] }])
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      session.loop!.hideCall("c1")
      await curl(waitUrlOf(prompt)) // 第二轮开始
      return { ok: false, errorDetail: "boom" } // 第二轮里出错
    })
    const session = fakeSession("s-loop-err")

    start(session)
    await vi.waitFor(() => expect(mocks.onSdkWorkerFinished).toHaveBeenCalledTimes(1))

    expect(mocks.onSdkWorkerFinished.mock.calls[0][1]).toBe(true)
    expect(mocks.onSdkWorkerFinished.mock.calls[0][2]).toMatchObject({ replyToMessageId: "m2" })
    // 第一轮已经收过口，第二轮没有：m2 不确认，留给重投
    expect(mocks.markMessagesProcessed.mock.calls.map((c) => (c[2] as Array<{ messageId: string }>).map((m) => m.messageId))).toEqual([["m1"]])
  })
})

describe("回复页脚的「保活中」", () => {
  it("连续模式：第二轮开始（开卡之前）撤一次，run 结束再撤一次，都带会话号", async () => {
    firstMessage()
    blockingPollScript([
      { messages: [{ text: "第二条", messageId: "m2" }] },
      { messages: [], reason: "end" },
    ])
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      const url = waitUrlOf(prompt)
      session.loop!.hideCall("c1")
      await curl(url)
      session.loop!.hideCall("c2")
      await curl(url)
      return { ok: true }
    })
    const session = fakeSession("s-loop-standby")

    start(session)
    await vi.waitFor(() => expect(mocks.standbyOff).toHaveBeenCalledTimes(2))

    expect(mocks.standbyOff.mock.calls.map((c) => c[0])).toEqual(["s-loop-standby", "s-loop-standby"])
    // 第二轮：先撤上一张卡的「保活中」，再给新一轮开卡
    expect(mocks.standbyOff.mock.invocationCallOrder[0]).toBeLessThan(mocks.openStream.mock.invocationCallOrder[0])
    await stopSdkWorker("s-loop-standby")
  })

  it("用户点结束：等待中当场撤标记，不等模型收尾；这一轮还开着时不生效也不撤", async () => {
    firstMessage()
    blockingPollScript([]) // 没消息就一直挂着
    let goWait!: () => void
    const waitGate = new Promise<void>((r) => { goWait = r })
    let finishRun!: () => void
    const runGate = new Promise<void>((r) => { finishRun = r })
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      await waitGate
      session.loop!.hideCall("c1")
      await curl(waitUrlOf(prompt))
      await runGate // 模型收尾迟迟不结束
      return { ok: true }
    })
    const session = fakeSession("s-user-end")

    start(session)
    await vi.waitFor(() => expect(mocks.executeSdkTurn).toHaveBeenCalledTimes(1))
    expect(endSdkStandby("s-user-end")).toBe(false)
    expect(mocks.standbyOff).not.toHaveBeenCalled()

    goWait()
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1))
    expect(endSdkStandby("s-user-end")).toBe(true)
    expect(mocks.standbyOff.mock.calls).toEqual([["s-user-end"]])

    finishRun()
    await stopSdkWorker("s-user-end")
  })

  it("用户点结束时会话已经不在等：返回 false，残留的标记也撤掉", () => {
    expect(endSdkStandby("s-gone")).toBe(false)
    expect(mocks.standbyOff.mock.calls).toEqual([["s-gone"]])
  })

  it("不是连续模式的 run：回合本来就是一轮一个 run，没有「保活中」，不通知", async () => {
    firstMessage()
    blockingPollScript([])
    mocks.executeSdkTurn.mockImplementationOnce(async () => ({ ok: true }))
    const session = fakeSession("s-plain-standby")

    start(session, { singleRun: false })
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1))

    expect(mocks.standbyOff).not.toHaveBeenCalled()
    await stopSdkWorker("s-plain-standby")
  })
})

describe("设置里改单次请求连续对话：同步给在跑的 worker", () => {
  it("worker 空闲时打开开关：立刻干净退出（下一条消息按新设置拉起），没变化时不动作", async () => {
    mocks.hostNonBlockingPoll.mockResolvedValue({ messages: [] })
    blockingPollScript([]) // 没消息就一直挂着
    const session = fakeSession("s-toggle-idle-on")

    start(session, { singleRun: false, singleRunEligible: true })
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1))
    // 值没变（还是关）：不动作
    expect(updateSdkWorkerSingleRun("s-toggle-idle-on", { singleRun: false, singleRunIdleMin: 30 })).toBe(false)
    expect(isSdkWorkerActive("s-toggle-idle-on")).toBe(true)

    expect(updateSdkWorkerSingleRun("s-toggle-idle-on", { singleRun: true, singleRunIdleMin: 30 })).toBe(true)
    await vi.waitFor(() => expect(isSdkWorkerActive("s-toggle-idle-on")).toBe(false))
    expect(mocks.executeSdkTurn).not.toHaveBeenCalled()
  })

  it("正跑回合时打开开关：不打断当前回合，回合结束在边界退出，不再领下一条", async () => {
    firstMessage()
    blockingPollScript([])
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    mocks.executeSdkTurn.mockImplementationOnce(async () => { await gate; return { ok: true } })
    const session = fakeSession("s-toggle-busy-on")

    start(session, { singleRun: false, singleRunEligible: true })
    await vi.waitFor(() => expect(mocks.executeSdkTurn).toHaveBeenCalledTimes(1))
    expect(updateSdkWorkerSingleRun("s-toggle-busy-on", { singleRun: true, singleRunIdleMin: 30 })).toBe(true)
    expect(isSdkWorkerActive("s-toggle-busy-on")).toBe(true) // 回合还没完，不打断

    release()
    await vi.waitFor(() => expect(isSdkWorkerActive("s-toggle-busy-on")).toBe(false))
    // 退出前没有再去挂监听领下一条
    expect(mocks.hostBlockingPoll).not.toHaveBeenCalled()
  })

  it("关闭开关：挂着的等待立即以结束返回（文案说明已在设置中关闭），模型收尾后 worker 在边界退出", async () => {
    firstMessage()
    blockingPollScript([])
    const outputs: string[] = []
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      const url = waitUrlOf(prompt)
      session.loop!.hideCall("c1")
      outputs.push(await curl(url))
      return { ok: true }
    })
    const session = fakeSession("s-toggle-off")

    start(session)
    await vi.waitFor(() => expect(session.loop!.waiting).toBe(true))
    expect(updateSdkWorkerSingleRun("s-toggle-off", { singleRun: false, singleRunIdleMin: 30 })).toBe(true)

    await vi.waitFor(() => expect(outputs).toHaveLength(1))
    expect(outputs[0].split("\n")[0]).toBe(LOOP_END_MARK)
    expect(outputs[0]).toContain("用户已在设置中关闭连续对话")
    await vi.waitFor(() => expect(isSdkWorkerActive("s-toggle-off")).toBe(false))
  })

  it("只改空闲分钟数：worker 不退出、不打断等待，相同值再推一次不动作", async () => {
    firstMessage()
    blockingPollScript([])
    mocks.executeSdkTurn.mockImplementationOnce(async (session: FakeSession, prompt: string) => {
      const url = waitUrlOf(prompt)
      session.loop!.hideCall("c1")
      await curl(url)
      return { ok: true }
    })
    const session = fakeSession("s-toggle-idle-min")

    start(session, { singleRunIdleMin: 30 })
    await vi.waitFor(() => expect(session.loop!.waiting).toBe(true))
    expect(updateSdkWorkerSingleRun("s-toggle-idle-min", { singleRun: true, singleRunIdleMin: 45 })).toBe(true)
    expect(isSdkWorkerActive("s-toggle-idle-min")).toBe(true)
    expect(updateSdkWorkerSingleRun("s-toggle-idle-min", { singleRun: true, singleRunIdleMin: 45 })).toBe(false)
    await stopSdkWorker("s-toggle-idle-min")
  })

  it("没有连续对话资格的会话（访客/任务档）：打开开关也不生效，worker 不退出", async () => {
    mocks.hostNonBlockingPoll.mockResolvedValue({ messages: [] })
    blockingPollScript([])
    const session = fakeSession("s-toggle-ineligible")

    start(session, { singleRun: false }) // 没传 eligible：按 singleRun 回退为无资格
    await vi.waitFor(() => expect(mocks.hostBlockingPoll).toHaveBeenCalledTimes(1))
    expect(updateSdkWorkerSingleRun("s-toggle-ineligible", { singleRun: true, singleRunIdleMin: 30 })).toBe(false)
    expect(isSdkWorkerActive("s-toggle-ineligible")).toBe(true)
    await stopSdkWorker("s-toggle-ineligible")
  })
})
