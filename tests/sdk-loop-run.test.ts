import { describe, expect, it, vi } from "vitest"
import { createLoopRun, type LoopRunDeps, type LoopTurn } from "../electron/sdk-loop-run"
import type { HostPollResult, PollMessage } from "../electron/poll-host"

const msg = (id: string, text = id): PollMessage => ({ messageId: id, text })

/** 可编排的 poll：每次调用按队列给结果；队列空了就一直挂着，直到 signal 中止（抛错，和 hostBlockingPoll 一致） */
function scriptedPoll(script: Array<HostPollResult | Error>) {
  const queue = [...script]
  const poll = vi.fn((signal: AbortSignal): Promise<HostPollResult> => {
    const next = queue.shift()
    if (next instanceof Error) return Promise.reject(next)
    if (next) return Promise.resolve(next)
    return new Promise<HostPollResult>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    })
  })
  return poll
}

function makeDeps(overrides: Partial<LoopRunDeps<string>> & { poll: LoopRunDeps<string>["poll"] }): LoopRunDeps<string> & {
  endTurn: ReturnType<typeof vi.fn>
  beginTurn: ReturnType<typeof vi.fn>
  freshOf: ReturnType<typeof vi.fn>
} {
  return {
    freshOf: vi.fn(async (m: PollMessage[]) => m),
    endTurn: vi.fn(async () => undefined),
    beginTurn: vi.fn(async (fresh: PollMessage[]) => ({ text: `提示词:${fresh.map((m) => m.messageId).join(",")}`, delivery: undefined })),
    turnEndsWithReply: vi.fn(() => true),
    eventDrainMs: 0,
    ...overrides,
  } as never
}

const firstTurn: LoopTurn<string> = { messages: [msg("m1")], delivery: "hash-1" }

describe("回合控制器", () => {
  it("模型回来等：收口当前这一轮，领到新消息就开新一轮，把提示词当命令输出还给它", async () => {
    const deps = makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]) })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    expect(loop.inTurn).toBe(true)

    const result = await loop.wait(new AbortController().signal)

    expect(deps.endTurn).toHaveBeenCalledWith(firstTurn)
    expect(deps.beginTurn).toHaveBeenCalledWith([msg("m2")])
    expect(result).toEqual({ kind: "messages", text: "提示词:m2" })
    expect(loop.inTurn).toBe(true)
    expect(loop.currentMessages()).toEqual([msg("m2")])
    expect(loop.waiting).toBe(false)
    expect(loop.turns).toBe(2)
  })

  it("等待期间 waiting 为真，新一轮开始后复位", async () => {
    let release!: (r: HostPollResult) => void
    const poll = vi.fn(() => new Promise<HostPollResult>((resolve) => { release = resolve }))
    const loop = createLoopRun(makeDeps({ poll }))
    loop.begin(firstTurn)
    const pending = loop.wait(new AbortController().signal)
    await vi.waitFor(() => expect(poll).toHaveBeenCalled())
    expect(loop.waiting).toBe(true)
    expect(loop.inTurn).toBe(false)
    release({ messages: [msg("m2")] })
    await pending
    expect(loop.waiting).toBe(false)
    expect(loop.inTurn).toBe(true)
  })

  it("poll 空返回就静默续挂，到单次等待上限才让模型再来一次（timeout）", async () => {
    let t = 0
    const poll = scriptedPoll([
      { messages: [], reason: "timeout" },
      { messages: [], reason: "timeout" },
      { messages: [], reason: "timeout" },
    ])
    const deps = makeDeps({
      poll: vi.fn(async (s: AbortSignal) => { t += 4 * 60_000; return poll(s) }),
      now: () => t,
      waitCapMs: 10 * 60_000,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const result = await loop.wait(new AbortController().signal)
    expect(result).toEqual({ kind: "timeout", count: 1, waitedMs: 12 * 60_000 })
    expect(deps.poll).toHaveBeenCalledTimes(3) // 4 + 8 分钟没到 10 分钟之前一直续挂，第三次（12 分钟）到点
    expect(deps.beginTurn).not.toHaveBeenCalled()
    expect(loop.waiting).toBe(true)
  })

  it("timeout 之后模型再来等：这一轮已经收过口，不会重复收口", async () => {
    let t = 0
    const deps = makeDeps({
      poll: scriptedPoll([{ messages: [], reason: "timeout" }, { messages: [msg("m2")] }]),
      now: () => (t += 6 * 60_000),
      waitCapMs: 5 * 60_000,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    expect(await loop.wait(new AbortController().signal)).toMatchObject({ kind: "timeout" })
    expect(await loop.wait(new AbortController().signal)).toMatchObject({ kind: "messages" })
    expect(deps.endTurn).toHaveBeenCalledTimes(1)
  })

  it("timeout 带上这一段安静里的第几次、已等多久，每次都不一样；新的一轮收口后重新计", async () => {
    let t = 0
    let polls = 0
    const deps = makeDeps({
      poll: vi.fn(async () => {
        t += 4 * 60_000
        polls++
        return polls === 7 ? { messages: [msg("m2")] } : { messages: [], reason: "timeout" as const }
      }),
      now: () => t,
      waitCapMs: 10 * 60_000,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const signal = new AbortController().signal

    expect(await loop.wait(signal)).toEqual({ kind: "timeout", count: 1, waitedMs: 12 * 60_000 })
    expect(await loop.wait(signal)).toEqual({ kind: "timeout", count: 2, waitedMs: 24 * 60_000 })
    expect(await loop.wait(signal)).toMatchObject({ kind: "messages" })
    // m2 这一轮收口后，新的一段安静从头计
    expect(await loop.wait(signal)).toEqual({ kind: "timeout", count: 1, waitedMs: 12 * 60_000 })
  })

  it("全是已处理过的重投：不开新一轮，继续等", async () => {
    const freshOf = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([msg("m3")])
    const deps = makeDeps({
      poll: scriptedPoll([{ messages: [msg("m1")] }, { messages: [msg("m3")] }]),
      freshOf,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const result = await loop.wait(new AbortController().signal)
    expect(result).toEqual({ kind: "messages", text: "提示词:m3" })
    expect(deps.beginTurn).toHaveBeenCalledTimes(1)
  })

  it("没有空闲上限：一整天没人说话也只是每到单次等待上限让模型再来一次，从不收尾", async () => {
    let t = 0
    const deps = makeDeps({
      poll: vi.fn(async () => { t += 4 * 60_000; return { messages: [], reason: "timeout" as const } }),
      now: () => t,
      waitCapMs: 10 * 60_000,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    // 一天 = 144 次十分钟（每次等待最多 3 次 4 分钟的空返回）；这里连来 150 次，每次都只是 timeout
    for (let i = 0; i < 150; i++) {
      expect(await loop.wait(new AbortController().signal)).toMatchObject({ kind: "timeout", count: i + 1 })
    }
    expect(t).toBeGreaterThan(24 * 60 * 60_000)
    expect(loop.exitReason).toBeUndefined()
    expect(deps.endTurn).toHaveBeenCalledTimes(1) // 只在第一次收了口，之后的 timeout 不重复收口
  })

  it("睡了很久之后来了消息：照常开新一轮", async () => {
    let t = 0
    let polls = 0
    const deps = makeDeps({
      poll: vi.fn(async () => {
        t += 4 * 60_000
        polls++
        return polls < 40 ? { messages: [], reason: "timeout" as const } : { messages: [msg("m9")] }
      }),
      now: () => t,
      waitCapMs: 24 * 60 * 60_000,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const r = await loop.wait(new AbortController().signal)
    expect(r).toEqual({ kind: "messages", text: "提示词:m9" })
    expect(loop.exitReason).toBeUndefined()
    expect(deps.beginTurn).toHaveBeenCalledTimes(1)
  })

  it("收口出错不拦着：照样去等下一条", async () => {
    const log = vi.fn()
    const deps = makeDeps({
      poll: scriptedPoll([{ messages: [msg("m2")] }]),
      endTurn: vi.fn(async () => { throw new Error("card boom") }),
      log,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
    expect(log).toHaveBeenCalledWith("WARN", expect.stringContaining("card boom"))
  })

  it("daemon 说本会话到此为止（end）：让模型收尾", async () => {
    const loop = createLoopRun(makeDeps({ poll: scriptedPoll([{ messages: [], reason: "end" }]) }))
    loop.begin(firstTurn)
    expect((await loop.wait(new AbortController().signal)).kind).toBe("end")
    expect(loop.exitReason).toBe("daemon-end")
  })

  it("读消息失败：返回 error（带原因）而不是抛，run 之后由 worker 的常规流程接手", async () => {
    const loop = createLoopRun(makeDeps({ poll: scriptedPoll([new Error("Daemon 未运行")]) }))
    loop.begin(firstTurn)
    const r = await loop.wait(new AbortController().signal)
    expect(r).toEqual({ kind: "error", reason: expect.stringContaining("Daemon 未运行") })
    expect(loop.exitReason).toBe("poll-failed")
  })

  it("开新一轮失败：返回 error，消息不确认（留给重投）", async () => {
    const deps = makeDeps({
      poll: scriptedPoll([{ messages: [msg("m2")] }]),
      beginTurn: vi.fn(async () => { throw new Error("assemble boom") }),
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const r = await loop.wait(new AbortController().signal)
    expect(r.kind).toBe("error")
    expect(loop.exitReason).toBe("begin-failed")
    expect(loop.inTurn).toBe(false)
  })

  it("curl 被杀（signal 中止）：返回 error，不领消息、不开新一轮", async () => {
    const deps = makeDeps({ poll: scriptedPoll([]) })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const ac = new AbortController()
    const pending = loop.wait(ac.signal)
    await vi.waitFor(() => expect(deps.poll).toHaveBeenCalled())
    ac.abort()
    expect((await pending).kind).toBe("error")
    expect(deps.beginTurn).not.toHaveBeenCalled()
  })

  it("新的等待顶掉旧的：旧的读到 error，新的才领消息", async () => {
    let call = 0
    const deps = makeDeps({
      poll: vi.fn((signal: AbortSignal) => {
        call++
        if (call === 1) {
          return new Promise<HostPollResult>((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }))
        }
        return Promise.resolve({ messages: [msg("m2")] })
      }),
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const first = loop.wait(new AbortController().signal)
    await vi.waitFor(() => expect(call).toBe(1))
    const second = loop.wait(new AbortController().signal)
    expect((await first).kind).toBe("error")
    expect((await second).kind).toBe("messages")
    expect(deps.endTurn).toHaveBeenCalledTimes(1)
  })

  it("run 结束 close：掐掉挂着的等待，交回还开着的那一轮；之后的等待一律 error", async () => {
    const deps = makeDeps({ poll: scriptedPoll([]) })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    // 模型还在第一轮就结束了（没来等）：close 把这一轮交回去
    expect(loop.close()).toEqual(firstTurn)
    expect((await loop.wait(new AbortController().signal)).kind).toBe("error")

    // 另一个 run：正挂在等待里时被 close
    const loop2 = createLoopRun(makeDeps({ poll: scriptedPoll([]) }))
    loop2.begin(firstTurn)
    const pending = loop2.wait(new AbortController().signal)
    await Promise.resolve()
    expect(loop2.close()).toBeNull()
    expect((await pending).kind).toBe("error")
  })

  it("收口前先等命令的 running 事件落地：这一轮的尾巴不会被收口丢掉", async () => {
    const deps = makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]), eventDrainMs: 5_000 })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const pending = loop.wait(new AbortController().signal)
    await new Promise((r) => setTimeout(r, 50))
    expect(deps.endTurn).not.toHaveBeenCalled()
    loop.hideCall("c1")
    expect((await pending).kind).toBe("messages")
    expect(deps.endTurn).toHaveBeenCalledTimes(1)
  })

  it("命令的 running 事件先于请求到：不用等，直接收口", async () => {
    const deps = makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]), eventDrainMs: 60_000 })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    loop.hideCall("c1")
    expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
  })

  it("认不出命令的 running 事件：等到点就收口，不会一直卡着", async () => {
    const deps = makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]), eventDrainMs: 40 })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const started = Date.now()
    expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
    expect(Date.now() - started).toBeGreaterThanOrEqual(30)
  })

  it("上一轮留下的「已到」不算数：新一轮开始就复位", async () => {
    const deps = makeDeps({
      poll: scriptedPoll([{ messages: [msg("m2")] }, { messages: [msg("m3")] }]),
      eventDrainMs: 5_000,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    loop.hideCall("c1")
    expect((await loop.wait(new AbortController().signal)).kind).toBe("messages") // 第二轮开始，复位
    const second = loop.wait(new AbortController().signal)
    await new Promise((r) => setTimeout(r, 50))
    expect(deps.endTurn).toHaveBeenCalledTimes(1) // 第二轮的命令事件还没到，不能收口
    loop.hideCall("c2")
    expect((await second).kind).toBe("messages")
    expect(deps.endTurn).toHaveBeenCalledTimes(2)
  })

  it("等命令事件的时候连接断了：不收口，返回 error", async () => {
    const deps = makeDeps({ poll: scriptedPoll([]), eventDrainMs: 5_000 })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const ac = new AbortController()
    const pending = loop.wait(ac.signal)
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    expect((await pending).kind).toBe("error")
    expect(deps.endTurn).not.toHaveBeenCalled()
    expect(loop.inTurn).toBe(true) // 这一轮还开着，由 run 结束时的常规收尾处理
  })

  describe("这一轮发过回复才收口", () => {
    it("没有发回复：先不收口、不去领消息，返回 no-reply；这一轮仍开着", async () => {
      const deps = makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]), turnEndsWithReply: vi.fn(() => false) })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)

      expect(await loop.wait(new AbortController().signal)).toEqual({ kind: "no-reply" })

      expect(deps.endTurn).not.toHaveBeenCalled()
      expect(deps.poll).not.toHaveBeenCalled()
      expect(loop.inTurn).toBe(true)
      expect(loop.waiting).toBe(false) // 模型补发的回复还要进这一轮的卡
    })

    it("模型补发了回复再来等：照常收口，领新消息", async () => {
      const turnEndsWithReply = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
      const deps = makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]), turnEndsWithReply })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)

      expect((await loop.wait(new AbortController().signal)).kind).toBe("no-reply")
      expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
      expect(deps.endTurn).toHaveBeenCalledTimes(1)
    })

    it("每轮只提醒一次：提醒后还是没发回复，照常收口，并记一条 WARN", async () => {
      const log = vi.fn()
      const deps = makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]), turnEndsWithReply: vi.fn(() => false), log })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)

      expect((await loop.wait(new AbortController().signal)).kind).toBe("no-reply")
      expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
      expect(deps.endTurn).toHaveBeenCalledTimes(1)
      expect(log).toHaveBeenCalledWith("WARN", expect.stringContaining("仍然没有发回复"))
    })

    it("新的一轮重新有一次提醒的机会", async () => {
      const deps = makeDeps({
        poll: scriptedPoll([{ messages: [msg("m2")] }, { messages: [msg("m3")] }]),
        turnEndsWithReply: vi.fn(() => false),
      })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)

      expect((await loop.wait(new AbortController().signal)).kind).toBe("no-reply")
      expect((await loop.wait(new AbortController().signal)).kind).toBe("messages") // 第二轮开始
      expect((await loop.wait(new AbortController().signal)).kind).toBe("no-reply") // 第二轮也提醒一次
      expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
    })

    it("提醒之后再收口，仍然要等新一次命令的 running 事件落地", async () => {
      const turnEndsWithReply = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
      const deps = makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]), turnEndsWithReply, eventDrainMs: 5_000 })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)
      loop.hideCall("c1")
      expect((await loop.wait(new AbortController().signal)).kind).toBe("no-reply")

      const second = loop.wait(new AbortController().signal)
      await new Promise((r) => setTimeout(r, 50))
      expect(deps.endTurn).not.toHaveBeenCalled() // 模型补正文的尾巴还没到齐
      loop.hideCall("c2")
      expect((await second).kind).toBe("messages")
    })

    it("没有开着的轮（timeout 之后再来等）不检查", async () => {
      let t = 0
      const turnEndsWithReply = vi.fn(() => true)
      const deps = makeDeps({
        poll: scriptedPoll([{ messages: [], reason: "timeout" }, { messages: [msg("m2")] }]),
        now: () => (t += 6 * 60_000),
        waitCapMs: 5 * 60_000,
        turnEndsWithReply,
      })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)
      expect((await loop.wait(new AbortController().signal)).kind).toBe("timeout")
      expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
      expect(turnEndsWithReply).toHaveBeenCalledTimes(1)
    })
  })

  describe("命令输出有没有交到模型手里（undelivered）", () => {
    it("run 的第一轮不算：它的消息在第一条提示词里，模型一定看到了", () => {
      const loop = createLoopRun(makeDeps({ poll: scriptedPoll([]) }))
      loop.begin(firstTurn)
      expect(loop.undelivered()).toBe(false)
    })

    it("等待命令领来的新一轮：模型有任何输出之前都算没交到，输出之后就交到了", async () => {
      const loop = createLoopRun(makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]) }))
      loop.begin(firstTurn)
      await loop.wait(new AbortController().signal)
      expect(loop.inTurn).toBe(true)
      expect(loop.undelivered()).toBe(true)
      loop.noteOutput()
      expect(loop.undelivered()).toBe(false)
    })

    it("上一轮的输出不算数：每开一轮都复位", async () => {
      const loop = createLoopRun(makeDeps({
        poll: scriptedPoll([{ messages: [msg("m2")] }, { messages: [msg("m3")] }]),
      }))
      loop.begin(firstTurn)
      loop.noteOutput() // 第一轮有输出
      await loop.wait(new AbortController().signal) // 第二轮开始
      expect(loop.undelivered()).toBe(true)
      loop.noteOutput()
      await loop.wait(new AbortController().signal) // 第三轮开始
      expect(loop.undelivered()).toBe(true)
    })

    it("没有开着的轮（在等、或已 close）：不算没交到", async () => {
      const loop = createLoopRun(makeDeps({ poll: scriptedPoll([]) }))
      loop.begin(firstTurn)
      const pending = loop.wait(new AbortController().signal)
      await vi.waitFor(() => expect(loop.waiting).toBe(true))
      expect(loop.undelivered()).toBe(false)
      loop.close()
      await pending
      expect(loop.undelivered()).toBe(false)
    })

    it("close 交回的这一轮标着是命令领来的", async () => {
      const loop = createLoopRun(makeDeps({ poll: scriptedPoll([{ messages: [msg("m2")] }]) }))
      loop.begin(firstTurn)
      await loop.wait(new AbortController().signal)
      expect(loop.close()).toMatchObject({ messages: [msg("m2")], fromWait: true })
    })
  })

  it("等待命令的调用 id 记下来，事件流据此把它的 completed 事件也藏掉", () => {
    const loop = createLoopRun(makeDeps({ poll: scriptedPoll([]) }))
    expect(loop.isCallHidden("c1")).toBe(false)
    loop.hideCall("c1")
    expect(loop.isCallHidden("c1")).toBe(true)
    expect(loop.isCallHidden("c2")).toBe(false)
  })
})
