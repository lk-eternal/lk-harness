import type { HostPollResult, PollMessage } from "./poll-host"
import { LOOP_WAIT_CAP_MS, type LoopWaitResult } from "../src/shared/loop-protocol.js"
/**
 * 单次请求连续对话的回合控制器：一个 Cursor run 里，模型每回复完一条消息就执行一次等待命令，
 * 命令走到本控制器的 wait()——收口刚结束的这一轮、替模型去 daemon 领下一批消息、开新一轮，
 * 把「新消息的提示词」当命令输出还给模型。宿主始终掌握回合边界，所以流式卡、镜像、消息确认都和原来一样按轮做。
 *
 * 这里不碰任何 Electron / SDK 细节：领消息、收口、开轮都由调用方注入，方便单测。
 */

export type LoopExitReason = "daemon-end" | "poll-failed" | "begin-failed" | "idle" | "user-end" | "setting-off"

/** 一轮：这一批消息，以及随这一轮交给模型的宿主提示词（收口时用来记指纹） */
export interface LoopTurn<D = unknown> {
  messages: PollMessage[]
  delivery: D | undefined
  /** 这一轮是等待命令领来的（不是 run 的第一轮）：它的提示词是靠命令输出交给模型的 */
  fromWait?: boolean
}

export interface LoopRunDeps<D = unknown> {
  /** 阻塞 poll；signal 中止时应抛错（宿主的 hostBlockingPoll 本来就是这样） */
  poll(signal: AbortSignal): Promise<HostPollResult>
  /** 过滤掉不可投递的和已处理过的（重投）；全是旧消息时负责认领掉，返回空数组 */
  freshOf(messages: PollMessage[]): Promise<PollMessage[]>
  /** 模型回来等下一条了：收口还开着的这一轮（封卡、镜像、确认消息）。run 还活着，它用的账本不能在这里动 */
  endTurn(turn: LoopTurn<D>): Promise<void>
  /** 领到新消息：开卡、拼这一轮的提示词（命令输出正文） */
  beginTurn(fresh: PollMessage[]): Promise<{ text: string; delivery: D | undefined }>
  /** 这一轮有没有用发回复工具把回复发给用户：没有（回复写进了正文、思考，或根本没回复），用户就什么都没收到 */
  turnEndsWithReply(): boolean
  now?: () => number
  waitCapMs?: number
  /**
   * 空闲收尾：上一轮收口之后这么久没有新消息，就让模型收尾（返回 end）。不设或 0 = 不限。
   * 不收尾的话，run 一直挂着，Cursor 服务端隔几十分钟掐一次长连接，SDK 每次自动重连都多算一次请求（整夜十几次）；
   * 收尾之后下一条消息 Resume 新开一个 run，只算一次。检查在每段 poll 返回之后，所以实际会比设定的多等不到一段 poll 的时间
   */
  idleEndMs?: number
  /**
   * 等命令的 running 事件落地的上限（毫秒）。命令请求到达时，模型这一轮的正文、思考可能还有几个事件在事件流里没处理完；
   * 先等等命令的 running 事件（它排在这一轮所有输出之后），再收口，不然尾巴会被丢掉。
   * 认不出命令的 running 事件（参数里没有 command）时只能等到点，所以别设太大。默认 2000
   */
  eventDrainMs?: number
  log?: (level: "INFO" | "WARN", message: string) => void
}

export interface LoopRun<D = unknown> {
  /** 登记第一轮：它的消息已经放在 run 的第一条提示词里，不经过 wait */
  begin(turn: LoopTurn<D>): void
  /** 等待接口的处理函数：模型每执行一次等待命令进来一次 */
  wait(signal: AbortSignal): Promise<LoopWaitResult>
  /** 模型正在等下一条消息：这段时间它的输出（对命令结果的复述之类）不进卡 */
  readonly waiting: boolean
  /** 有一轮在进行中（软打断据此判断有没有回合可打断） */
  readonly inTurn: boolean
  /** 当前这一轮的消息：失败提示要回复其中最后一条 */
  currentMessages(): PollMessage[]
  readonly exitReason: LoopExitReason | undefined
  /** 已经收口的轮数（含还开着的），日志用 */
  readonly turns: number
  /** 最近一次有动静（一轮收口）的时刻；worker 在 run 结束后据此起算自己的空闲退出 */
  readonly lastActiveAt: number
  /** 事件流认出了等待命令的调用：记下调用 id（它的 running / completed 事件都不进卡），同时告诉控制器这一轮的输出已经到齐 */
  hideCall(callId: string): void
  isCallHidden(callId: string): boolean
  /** 事件流看到模型对这一轮有任何输出（正文、思考、工具调用）：说明命令输出确实交到了模型手里 */
  noteOutput(): void
  /**
   * 还开着的这一轮是等待命令领来的，模型却一个字都没输出就让 run 结束了：命令输出多半没有交到模型手里
   * （比如命令被 Shell 工具转到后台、没人读它的输出）。这批消息不能当成已处理——否则用户的消息就被悄悄吞了
   */
  undelivered(): boolean
  /** run 结束：掐掉挂着的等待，返回还开着的那一轮（交给调用方按原来的回合收尾逻辑处理） */
  close(): LoopTurn<D> | null
  /** 用户点了「结束保活」：让正在挂着的等待以 end 返回（模型收尾结束这个 run），返回是否生效。
   *  run 已结束、或正有一轮在进行中（保活钮本不该出现）时不生效，返回 false */
  endByUser(): boolean
  /** 设置里关了连续对话：让这个 run 收尾（正在挂着的等待以 end 返回；正有一轮在进行中则下一次等待入口直接 end），
   *  不打断进行中的那一轮。run 已结束时不生效，返回 false */
  endBySetting(): boolean
}

/** 事件流（agent-sdk 的 handleSdkEvent）需要看到的那一小块：要不要丢事件、要不要藏等待命令的调用 */
export type LoopEventView = Pick<LoopRun, "waiting" | "inTurn" | "hideCall" | "isCallHidden" | "noteOutput" | "undelivered">

/** 两次「重跑立即返回」之间至少隔这么久：连接来回抖的时候别让模型空转 */
const RESUME_MIN_GAP_MS = 10_000

const END_TEXT: Record<LoopExitReason, string> = {
  "daemon-end": "后台通知本会话无需继续等待",
  "poll-failed": "",
  "begin-failed": "",
  idle: "已经很久没有新消息，先收尾（用户下一条消息会自动接上这段对话）",
  "user-end": "用户已结束本次连续对话（保活）",
  "setting-off": "用户已在设置中关闭连续对话，本轮收尾后下一条消息按普通方式处理",
}

export function createLoopRun<D = unknown>(deps: LoopRunDeps<D>): LoopRun<D> {
  const now = deps.now ?? Date.now
  const waitCapMs = deps.waitCapMs ?? LOOP_WAIT_CAP_MS
  const eventDrainMs = deps.eventDrainMs ?? 2000
  const idleEndMs = deps.idleEndMs !== undefined && Number.isFinite(deps.idleEndMs) && deps.idleEndMs > 0 ? deps.idleEndMs : 0
  const log = deps.log ?? (() => undefined)

  /** 这一轮模型已经有过输出；新一轮开始时复位 */
  let produced = false
  /** 本轮的等待命令的 running 事件已经到过；新一轮开始时复位 */
  let callSeen = false
  /** 这一轮已经提醒过模型补发回复：每轮只提醒一次，提醒后它再来等就照常收口 */
  let nudged = false
  const callSeenWaiters = new Set<() => void>()

  /** 等命令的 running 事件到（或到点、或被中止） */
  function waitForCallEvent(sig: AbortSignal): Promise<void> {
    if (callSeen || eventDrainMs <= 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        callSeenWaiters.delete(done)
        sig.removeEventListener("abort", done)
        resolve()
      }
      const timer = setTimeout(done, eventDrainMs)
      callSeenWaiters.add(done)
      sig.addEventListener("abort", done, { once: true })
    })
  }

  let open: LoopTurn<D> | null = null
  let waiting = false
  let closed = false
  let exitReason: LoopExitReason | undefined
  let lastActiveAt = now()
  /** 自 lastActiveAt（上一轮收口）以来，已经返回过几次 timeout */
  let timeouts = 0
  let turns = 0
  let activeWait: AbortController | null = null
  /**
   * 上一次等待是被打断的（连接断了，或被新来的顶掉），模型还没拿到它的结果。
   * SDK 在断线重连后会把没返回的等待命令重跑一遍：这时模型那边没有新的输出、也就没有新的检查点，
   * 连续两次这样重连 SDK 就会判「重复恢复、没有进展」把整个 run 终止。所以重跑的这一次立即返回一次，
   * 让模型这一步有输出、写下检查点（代价是多一步推理）
   */
  let interrupted = false
  let resumes = 0
  let lastResumedAt = Number.NEGATIVE_INFINITY
  const life = new AbortController()
  const hidden = new Set<string>()

  function leave(reason: LoopExitReason, errorDetail?: string): LoopWaitResult {
    exitReason = reason
    if (errorDetail !== undefined) return { kind: "error", reason: errorDetail }
    return { kind: "end", reason: END_TEXT[reason] }
  }

  /** 有人请求结束这个 run（点结束保活钮、或设置里关了开关）：等待被 aborted 时不是出错，是干净的 end（模型收尾即可） */
  let endRequested: LoopExitReason | undefined
  function abortResult(): LoopWaitResult {
    return endRequested
      ? { kind: "end", reason: END_TEXT[endRequested] }
      : { kind: "error", reason: "等待被中止" }
  }

  async function waitInner(sig: AbortSignal, rerun: boolean): Promise<LoopWaitResult> {
    if (open) {
      await waitForCallEvent(sig)
      if (sig.aborted) return abortResult()
      const concluded = deps.turnEndsWithReply()
      if (!concluded && !nudged) {
        // 这一轮还没收口：模型补发的回复要进同一张卡
        nudged = true
        callSeen = false
        log("WARN", "这一轮没有调用发回复工具，先不收口，提醒模型补发回复")
        return { kind: "no-reply" }
      }
      if (!concluded) log("WARN", "提醒后这一轮仍然没有发回复，照常收口")
      const finished = open
      open = null
      try {
        await deps.endTurn(finished)
      } catch (e: unknown) {
        // 收口是尽力而为：出错不能让模型等不到下一条
        log("WARN", `一轮收口出错（继续等下一条）: ${e instanceof Error ? e.message : String(e)}`)
      }
      lastActiveAt = now()
      timeouts = 0
    }

    waiting = true
    if (rerun && now() - lastResumedAt >= RESUME_MIN_GAP_MS) {
      resumes++
      lastResumedAt = now()
      log("INFO", `上一次等待被打断（多半是 SDK 断线重连后把等待命令重跑了），立即返回一次让模型写新的检查点（本次连续对话第 ${resumes} 次）`)
      return { kind: "resumed", count: resumes, waitedMs: now() - lastActiveAt }
    }
    const deadline = now() + waitCapMs
    for (;;) {
      if (sig.aborted) return abortResult()
      let polled: HostPollResult
      try {
        polled = await deps.poll(sig)
      } catch (e: unknown) {
        if (sig.aborted) return abortResult()
        const msg = e instanceof Error ? e.message : String(e)
        log("WARN", `等待下一条消息时读取失败: ${msg}`)
        return leave("poll-failed", `读取消息失败：${msg}`)
      }
      if (sig.aborted) return abortResult()
      if (polled.reason === "end") return leave("daemon-end")

      const fresh = polled.messages.length > 0 ? await deps.freshOf(polled.messages) : []
      if (fresh.length === 0) {
        // 没人说话够久（idleEndMs）：收尾。不能一直挂着——Cursor 服务端隔几十分钟就掐一次长连接，
        // SDK 每次自动重连都算一次新请求，整夜能多出十几次；收尾后下一条消息用 resume 重开一个 run，只算一次
        if (idleEndMs > 0 && now() - lastActiveAt >= idleEndMs) {
          log("INFO", `已经 ${Math.round((now() - lastActiveAt) / 60_000)} 分钟没有新消息（上限 ${Math.round(idleEndMs / 60_000)} 分钟），让模型收尾，不再保活`)
          return leave("idle")
        }
        // 否则只在单次等待到点时让模型再来一次，等于它这边的心跳
        if (now() >= deadline) {
          timeouts++
          return { kind: "timeout", count: timeouts, waitedMs: now() - lastActiveAt }
        }
        continue
      }

      let begun: { text: string; delivery: D | undefined }
      try {
        begun = await deps.beginTurn(fresh)
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        log("WARN", `开新一轮失败: ${msg}`)
        // 消息没交到模型手里也没确认，run 收尾后由 worker 的常规 poll 重投
        return leave("begin-failed", `处理新消息失败：${msg}`)
      }
      if (sig.aborted || closed) {
        // 命令的读者已经没了：这批消息模型没看到，保持未确认，之后会被重投。这里没有可开的轮
        return abortResult()
      }
      open = { messages: fresh, delivery: begun.delivery, fromWait: true }
      nudged = false
      callSeen = false
      produced = false
      waiting = false
      turns++
      return { kind: "messages", text: begun.text }
    }
  }

  async function wait(signal: AbortSignal): Promise<LoopWaitResult> {
    if (closed) return { kind: "error", reason: "本次连续对话已结束" }
    if (exitReason) return { kind: "end", reason: END_TEXT[exitReason] }
    // 上一次等待没有正常返回（还挂着就被顶掉，或连接断了被掐掉）：这一次多半是 SDK 断线重连后把等待命令重跑了一遍
    const rerun = interrupted || activeWait !== null
    interrupted = false
    // 同一时刻只留一个有效等待：新来的顶掉旧的（旧连接多半已经断了，没断也只是让它读到 error）
    activeWait?.abort()
    const mine = new AbortController()
    activeWait = mine
    const abortMine = () => mine.abort()
    signal.addEventListener("abort", abortMine, { once: true })
    life.signal.addEventListener("abort", abortMine, { once: true })
    if (signal.aborted || life.signal.aborted) mine.abort()
    try {
      return await waitInner(mine.signal, rerun)
    } finally {
      signal.removeEventListener("abort", abortMine)
      life.signal.removeEventListener("abort", abortMine)
      if (activeWait === mine) {
        activeWait = null
        // 被顶掉的不算：顶掉它的那一次已经按重跑处理过了，不能再让下一次重复处理
        if (mine.signal.aborted && !closed) interrupted = true
      }
    }
  }

  return {
    begin(turn) {
      open = turn
      nudged = false
      callSeen = false
      produced = false
      waiting = false
      turns++
    },
    wait,
    get waiting() { return waiting },
    get inTurn() { return open !== null },
    currentMessages() { return open?.messages ?? [] },
    get exitReason() { return exitReason },
    get turns() { return turns },
    get lastActiveAt() { return lastActiveAt },
    hideCall(callId) {
      hidden.add(callId)
      callSeen = true
      for (const wake of [...callSeenWaiters]) wake()
    },
    isCallHidden(callId) { return hidden.has(callId) },
    noteOutput() { produced = true },
    undelivered() { return open !== null && open.fromWait === true && !produced },
    endByUser() {
      if (closed || exitReason || open) return false
      endRequested = "user-end"
      exitReason = "user-end"
      activeWait?.abort()
      return true
    },
    endBySetting() {
      if (closed || exitReason) return false
      endRequested = "setting-off"
      exitReason = "setting-off"
      activeWait?.abort()
      return true
    },
    close() {
      closed = true
      life.abort()
      const leftover = open
      open = null
      if (leftover) lastActiveAt = now()
      return leftover
    },
  }
}
