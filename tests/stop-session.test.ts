import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { stopSessionFlow, type StopSessionDeps } from "../electron/stop-session"
import type { QueuedMessageRef } from "../electron/send-queued-now"
import {
  claimSessionMessages,
  deleteQueueMessage as deleteFileQueueMessage,
  getDistinctSessions,
  getQueueLength,
  getQueueMessages as getFileQueueMessages,
  initFileQueue,
  pushToFileQueue,
} from "../src/file-queue"

/**
 * 「发了 /x 停止，几秒后 Agent 自己又起来，把刚停掉的活重做一遍」。
 *
 * 队列对「已投递给 Agent、还没确认处理完」的消息（processing）是至少一次投递：Agent 掉线后调度器看到它们还在，
 * 就拉起新 Agent 重投。叫停不是掉线，却把 Agent 正在做的那条留在了 processing 里。
 * 这里锁住：叫停把已投递给旧 Agent 的消息丢掉（先于停止），没投递的照留（带 clearQueue 才一起清），别的会话不碰。
 */

const KEY = "ch_a|oc_111::D:\\ws\\a"
const msg = (fileId: string, status: "pending" | "processing", sessionKey: string = KEY): QueuedMessageRef => ({ fileId, status, sessionKey })

function setup(opts: {
  queue?: QueuedMessageRef[]
  getQueueError?: Error
  deleteResult?: (fileId: string) => boolean | Error
} = {}) {
  const events: string[] = []
  const queue = opts.queue ?? [msg("p1", "pending"), msg("c1", "processing")]
  const deps: StopSessionDeps = {
    getQueue: vi.fn(async () => {
      if (opts.getQueueError) throw opts.getQueueError
      return queue
    }),
    deleteMessage: vi.fn(async (id: string) => {
      const r = opts.deleteResult?.(id) ?? true
      if (r instanceof Error) throw r
      if (r) events.push(`delete:${id}`)
      return r
    }),
    normalizeKey: (k) => (k ?? "").toLowerCase(),
    stopAgent: vi.fn(async () => { events.push("stop") }),
    endTurn: vi.fn(async () => true),
    log: vi.fn(),
  }
  return { deps, events }
}

describe("stopSessionFlow：默认只丢已投递的，先丢再停", () => {
  it("顺序：丢掉已投递的消息 → 停 Agent（旧 Agent 一退出调度器就会看队列，停完再丢来不及）", async () => {
    const { deps, events } = setup()
    expect(await stopSessionFlow(KEY, deps)).toEqual({ dropped: 1 })
    expect(events).toEqual(["delete:c1", "stop"])
    expect(deps.stopAgent).toHaveBeenCalledWith(KEY)
  })

  it("还在排队（pending）的不丢：停止之后由调度器拉起新 Agent 处理", async () => {
    const { deps } = setup({ queue: [msg("p1", "pending"), msg("p2", "pending"), msg("c1", "processing"), msg("c2", "processing")] })
    expect((await stopSessionFlow(KEY, deps)).dropped).toBe(2)
    expect(deps.deleteMessage).toHaveBeenCalledTimes(2)
    expect(deps.deleteMessage).not.toHaveBeenCalledWith("p1")
    expect(deps.deleteMessage).not.toHaveBeenCalledWith("p2")
  })

  it("别的会话的消息不碰", async () => {
    const other = "ch_a|oc_222::D:\\ws\\b"
    const { deps, events } = setup({ queue: [msg("c1", "processing"), msg("o1", "processing", other), msg("o2", "pending", other)] })
    expect((await stopSessionFlow(KEY, deps)).dropped).toBe(1)
    expect(events).toEqual(["delete:c1", "stop"])
  })

  it("会话键写法不同（大小写）也认得是同一个会话", async () => {
    const { deps } = setup({ queue: [msg("c1", "processing", KEY.toUpperCase())] })
    expect((await stopSessionFlow(KEY, deps)).dropped).toBe(1)
  })

  it("没有已投递的消息：不丢任何东西，停照做，也不记日志", async () => {
    const { deps, events } = setup({ queue: [msg("p1", "pending")] })
    expect(await stopSessionFlow(KEY, deps)).toEqual({ dropped: 0 })
    expect(events).toEqual(["stop"])
    expect(deps.log).not.toHaveBeenCalled()
  })

  it("读不到队列（daemon 不可达）：不挡住停止，并留一条警告", async () => {
    const { deps, events } = setup({ getQueueError: new Error("ECONNREFUSED") })
    expect(await stopSessionFlow(KEY, deps)).toEqual({ dropped: 0 })
    expect(events).toEqual(["stop"])
    expect(deps.log).toHaveBeenCalledWith("WARN", expect.stringContaining("ECONNREFUSED"))
  })

  it("某一条删不掉（抛错或返回 false）：不挡住别的，只统计删掉的", async () => {
    const { deps, events } = setup({
      queue: [msg("c1", "processing"), msg("c2", "processing"), msg("c3", "processing")],
      deleteResult: (id) => (id === "c1" ? new Error("EBUSY") : id === "c2" ? false : true),
    })
    expect(await stopSessionFlow(KEY, deps)).toEqual({ dropped: 1 })
    expect(events).toEqual(["delete:c3", "stop"])
  })

  it("丢掉了消息才记日志，说明丢了几条", async () => {
    const { deps } = setup({ queue: [msg("c1", "processing"), msg("c2", "processing")] })
    await stopSessionFlow(KEY, deps)
    expect(deps.log).toHaveBeenCalledWith("INFO", expect.stringContaining("2 条"))
  })
})

describe("stopSessionFlow：clearQueue 连排队中的一起清", () => {
  it("排队的和已投递的都丢，先丢再停，返回丢掉的总数", async () => {
    const { deps, events } = setup({ queue: [msg("p1", "pending"), msg("c1", "processing"), msg("p2", "pending")] })
    expect(await stopSessionFlow(KEY, deps, { clearQueue: true })).toEqual({ dropped: 3 })
    expect(events).toEqual(["delete:p1", "delete:c1", "delete:p2", "stop"])
  })

  it("别的会话的消息仍然不碰", async () => {
    const other = "ch_a|oc_222::D:\\ws\\b"
    const { deps, events } = setup({ queue: [msg("p1", "pending"), msg("o1", "pending", other), msg("o2", "processing", other)] })
    expect((await stopSessionFlow(KEY, deps, { clearQueue: true })).dropped).toBe(1)
    expect(events).toEqual(["delete:p1", "stop"])
  })
})

describe("stopSessionFlow：停完再结束这一轮（卡上没答的题才交得出答案）", () => {
  it("顺序：丢已投递的 → 停 Agent → 结束这一轮，结束的是被叫停的那个会话", async () => {
    const { deps, events } = setup()
    deps.endTurn = vi.fn(async () => { events.push("end-turn"); return true })
    await stopSessionFlow(KEY, deps)
    expect(events).toEqual(["delete:c1", "stop", "end-turn"])
    expect(deps.endTurn).toHaveBeenCalledWith(KEY)
  })

  it("没有已投递的消息、带 clearQueue：也要结束这一轮", async () => {
    const plain = setup({ queue: [msg("p1", "pending")] })
    await stopSessionFlow(KEY, plain.deps)
    expect(plain.deps.endTurn).toHaveBeenCalledTimes(1)

    const cleared = setup()
    await stopSessionFlow(KEY, cleared.deps, { clearQueue: true })
    expect(cleared.deps.endTurn).toHaveBeenCalledTimes(1)
  })

  it("通知不到 daemon：不挡住停止，返回值照常，并留一条警告", async () => {
    const { deps, events } = setup()
    deps.endTurn = vi.fn(async () => false)
    expect(await stopSessionFlow(KEY, deps)).toEqual({ dropped: 1 })
    expect(events).toEqual(["delete:c1", "stop"])
    expect(deps.log).toHaveBeenCalledWith("WARN", expect.stringContaining("结束这一轮"))
  })
})

// ── 和真实队列一起：把用户看到的「停了又重做」在数据层复现出来 ─────────────────────

describe("真实文件队列：叫停后不再重投", () => {
  let dataDir: string

  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-stop-session-"))
    process.env.APP_DATA_DIR = dataDir
    initFileQueue()
  })
  afterEach(() => {
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  /** 生产里的接线：队列读写走真实文件队列，停 Agent 只记一笔 */
  function realDeps(events: string[]): StopSessionDeps {
    return {
      getQueue: async () => getFileQueueMessages(),
      deleteMessage: async (fileId) => deleteFileQueueMessage(fileId),
      normalizeKey: (k) => k ?? "",
      stopAgent: async () => { events.push("stop") },
      endTurn: async () => true,
      log: () => undefined,
    }
  }

  /** Agent 领走了一条长任务，正在做（还没挂 poll，所以没确认）：这是用户发 /x 的现场 */
  function agentIsWorkingOnLongTask(): void {
    expect(pushToFileQueue("把整个仓库重构一遍", "om_long_task", "feishu", KEY)).toBe(true)
    expect(claimSessionMessages(KEY).map((m) => m.messageId)).toEqual(["om_long_task"])
  }

  it("问题本身：不处理的话，调度器看它还在会重新拉起，下一次领到的还是那条长任务", () => {
    agentIsWorkingOnLongTask()
    expect(getDistinctSessions().map((s) => s.sessionKey)).toEqual([KEY])
    expect(claimSessionMessages(KEY).map((m) => m.messageId)).toEqual(["om_long_task"])
  })

  it("叫停后：队列里没有它了，调度器不会白拉起，之后发的消息才是新 Agent 领到的", async () => {
    agentIsWorkingOnLongTask()
    const events: string[] = []
    expect(await stopSessionFlow(KEY, realDeps(events))).toEqual({ dropped: 1 })

    expect(events).toEqual(["stop"])
    expect(getQueueLength(KEY)).toBe(0)
    expect(getDistinctSessions()).toEqual([])

    expect(pushToFileQueue("算了，帮我看下日志", "om_next", "feishu", KEY)).toBe(true)
    expect(claimSessionMessages(KEY).map((m) => m.messageId)).toEqual(["om_next"])
  })

  it("叫停时还在排队、没投递的消息：默认留着，调度器照常拉起、新 Agent 领到它", async () => {
    agentIsWorkingOnLongTask()
    expect(pushToFileQueue("顺便看下日志", "om_queued", "feishu", KEY)).toBe(true)

    expect((await stopSessionFlow(KEY, realDeps([]))).dropped).toBe(1)

    const sessions = getDistinctSessions()
    expect(sessions.map((s) => s.sessionKey)).toEqual([KEY])
    expect(sessions[0].hasPending).toBe(true)
    expect(claimSessionMessages(KEY).map((m) => m.messageId)).toEqual(["om_queued"])
  })

  it("带 clearQueue：排队的也一起清，队列空了", async () => {
    agentIsWorkingOnLongTask()
    expect(pushToFileQueue("顺便看下日志", "om_queued", "feishu", KEY)).toBe(true)

    expect((await stopSessionFlow(KEY, realDeps([]), { clearQueue: true })).dropped).toBe(2)

    expect(getQueueLength(KEY)).toBe(0)
    expect(getDistinctSessions()).toEqual([])
  })

  it("飞书对已停掉的那条重推同一个 id：认得出是处理过的，不会又排进来", async () => {
    agentIsWorkingOnLongTask()
    await stopSessionFlow(KEY, realDeps([]))
    expect(pushToFileQueue("把整个仓库重构一遍", "om_long_task", "feishu", KEY)).toBe(false)
    expect(getQueueLength(KEY)).toBe(0)
  })

  it("别的会话正在处理的消息不受影响", async () => {
    const other = "ch_a|oc_222::D:\\ws\\b"
    agentIsWorkingOnLongTask()
    expect(pushToFileQueue("别人的活", "om_other", "feishu", other)).toBe(true)
    expect(claimSessionMessages(other).map((m) => m.messageId)).toEqual(["om_other"])

    await stopSessionFlow(KEY, realDeps([]), { clearQueue: true })

    expect(getQueueLength(other)).toBe(1)
    expect(getDistinctSessions().map((s) => s.sessionKey)).toEqual([other])
  })
})
