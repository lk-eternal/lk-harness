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

  describe("空闲收尾（idleEndMs）", () => {
    /** 每次 poll 过 4 分钟、空返回；单次等待上限 10 分钟 */
    function quietDeps(over: Partial<LoopRunDeps<string>> = {}) {
      const st = { t: 0 }
      const log = vi.fn()
      const deps = makeDeps({
        poll: vi.fn(async () => { st.t += 4 * 60_000; return { messages: [], reason: "timeout" as const } }),
        now: () => st.t,
        waitCapMs: 10 * 60_000,
        log,
        ...over,
      })
      return { st, deps, log }
    }

    it("上一轮收口后够久没有新消息：先照常 timeout 心跳，到点让模型收尾（end），run 因 idle 结束", async () => {
      const { deps, log } = quietDeps({ idleEndMs: 30 * 60_000 })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)
      const sig = new AbortController().signal

      expect(await loop.wait(sig)).toEqual({ kind: "timeout", count: 1, waitedMs: 12 * 60_000 })
      expect(await loop.wait(sig)).toEqual({ kind: "timeout", count: 2, waitedMs: 24 * 60_000 })
      expect(loop.exitReason).toBeUndefined()
      // 第三次等待：28 分钟还没到上限，32 分钟那次 poll 返回后发现已经够久了
      const r = await loop.wait(sig)
      expect(r).toMatchObject({ kind: "end", reason: expect.stringContaining("收尾") })
      expect(loop.exitReason).toBe("idle")
      expect(deps.poll).toHaveBeenCalledTimes(8) // 12 + 12 + 8 分钟，每 4 分钟一段
      expect(log).toHaveBeenCalledWith("INFO", expect.stringContaining("32 分钟没有新消息"))
      expect(deps.beginTurn).not.toHaveBeenCalled()
    })

    it("收尾之后再来等：照旧返回 end，不会又挂起去 poll", async () => {
      const { deps } = quietDeps({ idleEndMs: 8 * 60_000 })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)
      expect((await loop.wait(new AbortController().signal)).kind).toBe("end")
      const polls = (deps.poll as ReturnType<typeof vi.fn>).mock.calls.length
      expect((await loop.wait(new AbortController().signal)).kind).toBe("end")
      expect((deps.poll as ReturnType<typeof vi.fn>).mock.calls.length).toBe(polls)
    })

    it("没到上限就来了消息：照常开新一轮；这一轮收口后空闲从头计，不是从 run 开始计", async () => {
      const st = { t: 0 }
      let polls = 0
      const deps = makeDeps({
        // 第 5 次 poll（20 分钟）来消息；之后每次 4 分钟空返回
        poll: vi.fn(async () => {
          st.t += 4 * 60_000
          polls++
          return polls === 5 ? { messages: [msg("m2")] } : { messages: [], reason: "timeout" as const }
        }),
        now: () => st.t,
        waitCapMs: 60 * 60_000,
        idleEndMs: 30 * 60_000,
      })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)
      const sig = new AbortController().signal
      expect(await loop.wait(sig)).toMatchObject({ kind: "messages" }) // 20 分钟时来了 m2，没到 30 分钟
      expect(loop.exitReason).toBeUndefined()
      // m2 这一轮在 20 分钟时开始、下一次 wait（还是 20 分钟）收口：从这时起再安静 30 分钟才收尾，而不是 run 开始后的第 30 分钟
      const r = await loop.wait(sig)
      expect(r.kind).toBe("end")
      expect(st.t).toBe(52 * 60_000) // 20 + 32：第 8 段 poll 返回后够 30 分钟
      expect(loop.exitReason).toBe("idle")
    })

    it("不设 / 设成 0 / 不是数：不限，一直只是 timeout 心跳", async () => {
      for (const idleEndMs of [undefined, 0, Number.NaN, -5]) {
        const { deps } = quietDeps({ idleEndMs })
        const loop = createLoopRun(deps)
        loop.begin(firstTurn)
        for (let i = 0; i < 20; i++) {
          expect(await loop.wait(new AbortController().signal)).toMatchObject({ kind: "timeout" })
        }
        expect(loop.exitReason).toBeUndefined()
      }
    })
  })

  it("没配空闲收尾（idleEndMs 不设）：一整天没人说话也只是每到单次等待上限让模型再来一次，不收尾", async () => {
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

  it("用户点结束保活（等待中）：当前等待返回 end 不是 error，再点不生效", async () => {
    const deps = makeDeps({ poll: scriptedPoll([]) })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    const pending = loop.wait(new AbortController().signal)
    await vi.waitFor(() => expect(loop.waiting).toBe(true))
    expect(loop.endByUser()).toBe(true)
    const r = await pending
    expect(r).toEqual({ kind: "end", reason: expect.stringContaining("用户已结束") })
    expect(loop.exitReason).toBe("user-end")
    expect(loop.endByUser()).toBe(false)
  })

  it("用户点结束保活（两次等待之间）：下一次等待直接返回 end，不再 poll", async () => {
    let t = 0
    const deps = makeDeps({
      poll: scriptedPoll([{ messages: [], reason: "timeout" }]),
      now: () => (t += 6 * 60_000),
      waitCapMs: 5 * 60_000,
    })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    expect((await loop.wait(new AbortController().signal)).kind).toBe("timeout")
    expect(loop.endByUser()).toBe(true)
    const polls = vi.mocked(deps.poll).mock.calls.length
    expect((await loop.wait(new AbortController().signal)).kind).toBe("end")
    expect(vi.mocked(deps.poll).mock.calls.length).toBe(polls)
  })

  it("回合进行中点结束保活不生效（钮本不该出现，防误触掐掉正在跑的一轮）", async () => {
    const loop = createLoopRun(makeDeps({ poll: scriptedPoll([]) }))
    loop.begin(firstTurn)
    expect(loop.inTurn).toBe(true)
    expect(loop.endByUser()).toBe(false)
  })

  it("设置里关了连续对话（等待中）：当前等待返回 end 不是 error，再关一次不生效", async () => {
    const loop = createLoopRun(makeDeps({ poll: scriptedPoll([]) }))
    loop.begin(firstTurn)
    const pending = loop.wait(new AbortController().signal)
    await vi.waitFor(() => expect(loop.waiting).toBe(true))
    expect(loop.endBySetting()).toBe(true)
    const r = await pending
    expect(r).toEqual({ kind: "end", reason: expect.stringContaining("已在设置中关闭") })
    expect(loop.exitReason).toBe("setting-off")
    expect(loop.endBySetting()).toBe(false)
  })

  it("设置里关了连续对话（回合进行中）：不打断这一轮，但下一次等待直接返回 end，不再 poll", async () => {
    const deps = makeDeps({ poll: scriptedPoll([]) })
    const loop = createLoopRun(deps)
    loop.begin(firstTurn)
    expect(loop.inTurn).toBe(true)
    expect(loop.endBySetting()).toBe(true)
    expect((await loop.wait(new AbortController().signal))).toEqual({
      kind: "end", reason: expect.stringContaining("已在设置中关闭"),
    })
    expect(vi.mocked(deps.poll)).not.toHaveBeenCalled()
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

  it("新的等待顶掉旧的：旧的读到 error，新的先按重连重跑立即返回一次，之后才领消息", async () => {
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
    expect((await second).kind).toBe("resumed")
    expect(deps.endTurn).toHaveBeenCalledTimes(1)
    expect(call).toBe(1) // 立即返回，没有去领消息
    // 模型拿到结果后照常再来等：这次领到消息。被顶掉的那一次不会让这一次也被当成重跑
    expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
  })

  describe("断线重连后的等待重跑（立即返回一次，让模型写新的检查点）", () => {
    const hang = () => vi.fn((signal: AbortSignal) => new Promise<HostPollResult>((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
    }))

    it("上一次等待被掐断（curl 没了）：下一次来等立即返回 resumed，再下一次才正常挂起", async () => {
      let t = 0
      const poll = hang()
      const logs: string[] = []
      const loop = createLoopRun(makeDeps({ poll, now: () => t, log: (_l, m) => logs.push(m) }))
      loop.begin(firstTurn)
      const ac = new AbortController()
      const first = loop.wait(ac.signal)
      await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(1))
      t += 80_000
      ac.abort()
      expect((await first).kind).toBe("error")

      const second = await loop.wait(new AbortController().signal)
      expect(second).toEqual({ kind: "resumed", count: 1, waitedMs: 80_000 })
      expect(poll).toHaveBeenCalledTimes(1) // 立即返回，不挂起
      expect(loop.waiting).toBe(true) // 模型接下来的输出还是「等待期间」的，不进卡
      expect(logs.some((m) => m.includes("立即返回一次"))).toBe(true)

      // 模型照常再来等：这次正常挂起
      const third = loop.wait(new AbortController().signal)
      await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(2))
      loop.close()
      expect((await third).kind).toBe("error")
    })

    it("第一次等待（没有上一次）不算重跑", async () => {
      const poll = hang()
      const loop = createLoopRun(makeDeps({ poll }))
      loop.begin(firstTurn)
      const first = loop.wait(new AbortController().signal)
      await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(1))
      loop.close()
      expect((await first).kind).toBe("error")
    })

    it("正常返回过的等待（messages / timeout）之后再来等：不算重跑", async () => {
      let t = 0
      const queue: HostPollResult[] = [{ messages: [msg("m2")] }, { messages: [], reason: "timeout" }, { messages: [msg("m3")] }]
      const poll = vi.fn(async (): Promise<HostPollResult> => { t += 5 * 60_000; return queue.shift() ?? { messages: [] } })
      const loop = createLoopRun(makeDeps({ poll, now: () => t, waitCapMs: 4 * 60_000 }))
      loop.begin(firstTurn)
      expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
      expect((await loop.wait(new AbortController().signal)).kind).toBe("timeout")
      expect((await loop.wait(new AbortController().signal)).kind).toBe("messages")
    })

    it("连着多次断线：每次重跑都立即返回，每次的 count 递增", async () => {
      let t = 0
      const loop = createLoopRun(makeDeps({ poll: hang(), now: () => t }))
      loop.begin(firstTurn)
      const counts: number[] = []
      for (let i = 0; i < 3; i++) {
        const ac = new AbortController()
        const p = loop.wait(ac.signal)
        await new Promise((r) => setTimeout(r, 0))
        t += 60_000
        ac.abort()
        await p
        const r = await loop.wait(new AbortController().signal)
        if (r.kind === "resumed") counts.push(r.count)
        t += 60_000
      }
      expect(counts).toEqual([1, 2, 3])
    })

    it("抖得太快（10 秒内又一次重跑）：不再立即返回，免得模型空转", async () => {
      let t = 0
      const poll = hang()
      const loop = createLoopRun(makeDeps({ poll, now: () => t }))
      loop.begin(firstTurn)
      const ac1 = new AbortController()
      const p1 = loop.wait(ac1.signal)
      await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(1))
      ac1.abort()
      await p1
      expect((await loop.wait(new AbortController().signal)).kind).toBe("resumed")

      // 模型来等，马上又被打断；3 秒后再来
      const ac2 = new AbortController()
      const p2 = loop.wait(ac2.signal)
      await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(2))
      t += 3_000
      ac2.abort()
      await p2
      const p3 = loop.wait(new AbortController().signal)
      await vi.waitFor(() => expect(poll).toHaveBeenCalledTimes(3)) // 没有立即返回：直接挂起
      loop.close()
      expect((await p3).kind).toBe("error")
    })

    it("run 已经结束（close）后的等待是 error，不是 resumed", async () => {
      const loop = createLoopRun(makeDeps({ poll: hang() }))
      loop.begin(firstTurn)
      const ac = new AbortController()
      const p = loop.wait(ac.signal)
      await new Promise((r) => setTimeout(r, 0))
      ac.abort()
      await p
      loop.close()
      expect((await loop.wait(new AbortController().signal)).kind).toBe("error")
    })

    it("被打断时这一轮还开着（还没收口）：重跑时仍然先收口，再立即返回", async () => {
      const deps = makeDeps({ poll: hang(), eventDrainMs: 5_000 })
      const loop = createLoopRun(deps)
      loop.begin(firstTurn)
      const ac = new AbortController()
      const first = loop.wait(ac.signal) // 卡在等命令的 running 事件上
      await new Promise((r) => setTimeout(r, 20))
      ac.abort()
      expect((await first).kind).toBe("error")
      expect(deps.endTurn).not.toHaveBeenCalled()

      loop.hideCall("c1") // 事件到了
      const second = await loop.wait(new AbortController().signal)
      expect(second.kind).toBe("resumed")
      expect(deps.endTurn).toHaveBeenCalledTimes(1)
    })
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
