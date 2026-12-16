/**
 * Antigravity 宿主 worker：和 LLM 引擎的 worker 同一套 poll 协议——
 * 宿主自己阻塞轮询队列、领消息、拼 prompt、交给 agy 跑一个回合、投递结果、确认已处理。
 * 与 LLM worker 的差别只在回合本身（ACP）：支持软打断（回合以 cancelled 结束，不算失败），
 * 没有账本滚动（会话在 agy 手里，上下文怎么管它自己说了算）。
 */

import {
  canSteerAgyTurn,
  executeAgyTurn,
  onAgyWorkerFinished,
  steerAgyTurn,
  unregisterAgySession,
  type AgyTurnResult,
  type AgyWorkerSession,
} from "./agent-antigravity"
import {
  registerAgyWorker,
  unregisterAgyWorker,
  type AgyWorkerHandle,
} from "./agy-worker-registry"
import {
  hostBlockingPoll,
  hostConfirmClaimed,
  hostNonBlockingPoll,
  hostSendText,
  hostTouchSessionReply,
  markMessagesProcessed,
  type HostPollResult,
  type PollMessage,
} from "./poll-host"
import { type AgentFailureKind } from "./agent-failure"
import { classifyAgyFailure } from "./agy-acp-map"
import { reportAgentFailure } from "./agent-failure-notice"
import { appendMirrorTurns, replyTexts } from "./carryover"
import { mirrorUserTurns } from "./mirror-turns"
import { assembleSdkWorkerTurnPrompt, type HistoryTurn, type PromptAssemblyContext } from "./prompt-assembler"
import { pushUiLog } from "./ui-logger"
import { noteAgentActivity } from "./agent-activity"
import { WORKER_IDLE_EXIT_MS } from "../src/shared/poll-protocol.js"

export type { AgyWorkerPhase } from "./agy-worker-registry"

/** 宿主提示词（规则、Skill 名单）的指纹：launched 是拉起时放进系统提示词的那一版，current 现算当前这一版 */
export interface HostPromptProbe {
  launched: string
  current: () => string
}

interface WorkerState extends AgyWorkerHandle {
  session: AgyWorkerSession
  persistentPoll: boolean
  promptCtx: PromptAssemblyContext
  hostPrompt: HostPromptProbe
  taskMessage?: string
  historyTurns?: HistoryTurn[]
  firstTurn: boolean
  /** 记忆只随新会话的第一轮给：恢复的会话不再重发 */
  withMemory: boolean
  /**
   * 回合进行中领到、但没能并入当前回合的消息（回合恰好在收尾 / 不是用户输入）：已经是 .claimed，
   * 下一轮直接处理，不再经 poll。worker 退出时它们保持未确认，由 daemon 重投。
   */
  carry: PollMessage[]
}

/** 空闲兜底：没有 queue-update 事件（SSE 断了）时，回合中隔这么久也去领一次 */
const STEER_SAFETY_POLL_MS = 10_000

const STEER_NOTICE = [
  "【回合进行中收到的新消息】",
  "下面是用户在你处理上一条消息期间又发来的内容。结合你已经做的和正在做的来处理：",
  "是修正或追加要求，就按新要求调整后继续；是不相干的新事情，做完手头这一步，在这一轮里一并回应。",
].join("\n")

/** 可以并入进行中回合的消息：用户的话和点选答案。定时任务触发、任务结果等内部消息要自成一轮，不并 */
function isSteerable(m: PollMessage): boolean {
  const id = m.messageId ?? ""
  return !id.startsWith("internal_") || /^internal_(app|card)_/.test(id)
}

interface SteerPump {
  stop(): Promise<void>
}

/**
 * 回合进行中领新消息并入当前回合（插话）。收到 daemon 的 queue-update 立刻领，另有低频兜底。
 * 非阻塞 poll 会把正在处理的那批 .claimed 一并返回，所以按 id 去重：batch（本轮已并入的）、carry（已领未并的）都不再理。
 * batch 就地增长：回合结束后调用方用它标记已处理、写镜像、回复最后一条。
 */
function startSteerPump(state: WorkerState, batch: PollMessage[]): SteerPump {
  const { session } = state
  const { sessionKey } = session
  let stopped = false
  let running: Promise<void> | null = null
  let again = false

  const knownIds = (): Set<string> => {
    const ids = new Set<string>()
    for (const m of batch) if (m.messageId) ids.add(m.messageId)
    for (const m of state.carry) if (m.messageId) ids.add(m.messageId)
    return ids
  }

  const tick = async (): Promise<void> => {
    // 不能插话时不领：消息留在队列里，回合结束后的阻塞 poll 自然会拿到，比领了没处放强
    if (stopped || !canSteerAgyTurn(session)) return
    let polled: HostPollResult
    try {
      polled = await hostNonBlockingPoll(sessionKey)
    } catch {
      return
    }
    // 领到时回合可能已经收尾：下面 canSteerAgyTurn / steerAgyTurn 再各查一次，插不进去的进 carry
    const known = knownIds()
    const incoming = filterDeliverable(polled.messages)
      .filter((m) => m.messageId && !known.has(m.messageId) && !session.processedMessageIds.has(m.messageId))
    if (incoming.length === 0) return

    const steerable = incoming.filter(isSteerable)
    const rest = incoming.filter((m) => !isSteerable(m))
    if (rest.length > 0) state.carry.push(...rest)
    if (steerable.length === 0) return

    if (!canSteerAgyTurn(session)) {
      state.carry.push(...steerable)
      return
    }
    const prompt = `${STEER_NOTICE}\n\n${assembleSdkWorkerTurnPrompt(steerable, state.promptCtx, { withMemory: false })}`
    if (steerAgyTurn(session, prompt)) {
      for (const m of steerable) {
        batch.push(m)
        if (m.messageId) session.seenMessageIds.add(m.messageId)
      }
      noteAgentActivity()
      pushUiLog("AGY", "INFO", `[${sessionKey}] 回合进行中并入 ${steerable.length} 条新消息（插话）`)
    } else {
      state.carry.push(...steerable)
    }
  }

  /** 同一时刻只跑一个 tick；跑的时候又来通知就补一次，不会漏 */
  const run = (): Promise<void> => {
    if (running) {
      again = true
      return running
    }
    running = (async () => {
      try {
        do {
          again = false
          await tick()
        } while (again && !stopped)
      } finally {
        running = null
      }
    })()
    return running
  }

  const timer = setInterval(() => { void run() }, STEER_SAFETY_POLL_MS)
  state.wake = () => { if (!stopped) void run() }

  return {
    async stop() {
      stopped = true
      clearInterval(timer)
      state.wake = undefined
      if (running) await running.catch(() => undefined)
    },
  }
}

/** 无任何 ACP 更新超过此时间才判超时；有活动则一直等 */
const TURN_NO_ACTIVITY_MS = 30 * 60_000
const TURN_IDLE_CHECK_MS = 15_000

function raceAgyTurnWithIdleTimeout(
  session: AgyWorkerSession,
  prompt: string,
  abort: AbortSignal,
): Promise<AgyTurnResult> {
  return new Promise((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setInterval> | undefined

    const finish = (result: AgyTurnResult): void => {
      if (settled) return
      settled = true
      if (timer) clearInterval(timer)
      resolve(result)
    }

    session.lastActivityAt = Date.now()
    timer = setInterval(() => {
      if (abort.aborted) {
        finish({ ok: false, error: "aborted" })
        return
      }
      if (Date.now() - session.lastActivityAt >= TURN_NO_ACTIVITY_MS) {
        const mins = Math.round(TURN_NO_ACTIVITY_MS / 60_000)
        // 回合可能还挂着：先让 agy 取消，再按不可续处理（worker 退出重建）
        try { session.client.cancel(session.agySessionId) } catch { /* ignore */ }
        finish({ ok: false, error: `Antigravity 回合无活动超时（${mins}min）` })
      }
    }, TURN_IDLE_CHECK_MS)

    abort.addEventListener("abort", () => {
      try { session.client.cancel(session.agySessionId) } catch { /* ignore */ }
      finish({ ok: false, error: "aborted" })
    }, { once: true })

    // resumable：executeAgyTurn 自己结算了（含报错），该回合已终止，agy 进程还活着就可以接着用；
    // 超时 / abort 早退的不算，那种情况下可能还有在途回合，只能退出重建
    void executeAgyTurn(session, prompt).then(
      (r) => finish({ ...r, resumable: r.resumable ?? true }),
      (e: unknown) => finish({ ok: false, error: e instanceof Error ? e.message : String(e), resumable: false }),
    )
  })
}

function filterDeliverable(messages: PollMessage[]): PollMessage[] {
  return messages.filter((m) => m.text?.trim() && m.messageId)
}

/** resumed：上一次阻塞 poll 是挂起到点的空返回，这是静默续挂——没有消息被领走，不用再做冷启动检查，也不再写日志 */
async function pollForWorkerTurn(
  state: WorkerState,
  sessionKey: string,
  abort: AbortSignal,
  resumed: boolean,
): Promise<HostPollResult> {
  if (resumed) return hostBlockingPoll(sessionKey, abort)
  if (state.firstTurn) {
    pushUiLog("AGY", "DEBUG", `[${sessionKey}] worker bootstrap (instant poll)`)
    const instant = await hostNonBlockingPoll(sessionKey)
    if (filterDeliverable(instant.messages).length > 0) return instant
  }
  pushUiLog("AGY", "DEBUG", `[${sessionKey}] worker listening (blocking poll)`)
  return hostBlockingPoll(sessionKey, abort)
}

export function startAgyWorkerLoop(
  session: AgyWorkerSession,
  opts: {
    persistentPoll: boolean
    promptCtx: PromptAssemblyContext
    hostPrompt: HostPromptProbe
    taskMessage?: string
    historyTurns?: HistoryTurn[]
    firstTurn: boolean
    withMemory: boolean
  },
): Promise<void> {
  const state: WorkerState = {
    session,
    phase: "listening",
    persistentPoll: opts.persistentPoll,
    promptCtx: opts.promptCtx,
    hostPrompt: opts.hostPrompt,
    taskMessage: opts.taskMessage,
    historyTurns: opts.historyTurns,
    firstTurn: opts.firstTurn,
    withMemory: opts.withMemory,
    carry: [],
    abort: session.abort,
    loopPromise: Promise.resolve(),
  }
  registerAgyWorker(session.sessionKey, state)
  state.loopPromise = runWorkerLoop(state)
  return state.loopPromise
}

async function runWorkerLoop(state: WorkerState): Promise<void> {
  const { session, abort } = state
  const { sessionKey } = session
  let errored = false
  let errorDetail: string | undefined
  let failureKind: AgentFailureKind | undefined
  /** 正在处理的这批消息：worker 出错退出时，失败提示要回复其中的最后一条 */
  let inFlight: PollMessage[] = []
  /** 上一次阻塞 poll 是挂起到点的空返回：这次是静默续挂 */
  let resumed = false
  /** 空闲从这一刻起算：worker 启动，或上一轮回合结束 */
  let idleSince = Date.now()

  try {
    while (!abort.signal.aborted) {
      // 刚收完一个回合才记一笔（poll 挂起到点后的 continue 不算动静，否则长连接会话每次超时都会刷新）
      if (state.phase === "processing") {
        noteAgentActivity()
        idleSince = Date.now()
      }
      state.phase = "listening"
      inFlight = []

      let pollResult: HostPollResult
      if (state.carry.length > 0) {
        // 上一回合进行中领到、没能并进去的消息：已经是 .claimed，直接接着处理
        pollResult = { messages: state.carry }
        state.carry = []
        resumed = false
      } else {
        try {
          pollResult = await pollForWorkerTurn(state, sessionKey, abort.signal, resumed)
        } catch (e: unknown) {
          if (abort.signal.aborted) break
          throw e
        }
      }
      if (abort.signal.aborted) break

      if (pollResult.reason === "end") {
        pushUiLog("AGY", "INFO", `[${sessionKey}] poll 返回 end（按需唤醒，本回合结束），worker 退出`)
        break
      }
      // 挂起到点是 daemon 的心跳：静默续挂，不逐次写日志
      resumed = pollResult.reason === "timeout"
      if (resumed) {
        // 空闲够久：干净退出（不算异常），下一条消息重新拉起并 resume；到点空返回时没有消息被领走，退出不会丢消息
        if (Date.now() - idleSince >= WORKER_IDLE_EXIT_MS) {
          pushUiLog("AGY", "INFO", `[${sessionKey}] 空闲超过 ${WORKER_IDLE_EXIT_MS / 60_000} 分钟，worker 退出释放 agy 进程（下一条消息会重新拉起，上下文保留）`)
          break
        }
        continue
      }

      const deliverable = filterDeliverable(pollResult.messages)
      if (deliverable.length === 0) continue

      const fresh = deliverable.filter((m) => m.messageId && !session.processedMessageIds.has(m.messageId))
      if (fresh.length === 0) {
        pushUiLog("AGY", "INFO", `[${sessionKey}] worker 跳过已处理消息重投 (${deliverable.length}条)`)
        try { await hostConfirmClaimed(sessionKey) } catch { /* best-effort */ }
        continue
      }

      // 规则或 Skill 名单变了：系统提示词在拉起时就定下了。这批消息不确认、不处理，直接退出：
      // daemon 把 .claimed 重投，调度器重新拉起，新 worker 带着新的系统提示词 resume 续上
      if (state.hostPrompt.current() !== state.hostPrompt.launched) {
        pushUiLog("AGY", "INFO", `[${sessionKey}] 规则或 Skill 名单有变化，worker 退出重建（这批消息保持未确认，由调度器重投）`)
        break
      }

      for (const m of fresh) {
        if (m.messageId) session.seenMessageIds.add(m.messageId)
      }
      // 出生对齐：预热队列早于投递收口时首 ensure 会被误杀丢头，未发过卡此刻重定无成本
      try {
        const { rebaseUnensuredQueue } = await import("./stream-card.js")
        rebaseUnensuredQueue(session)
      } catch { /* best-effort */ }

      state.phase = "processing"
      // 回合里并入的插话会就地追加到 batch：之后的标记已处理 / 镜像 / 回复对象都以 batch 为准
      const batch: PollMessage[] = [...fresh]
      inFlight = batch
      noteAgentActivity()
      // 新会话的第一轮，项目群会话带上群信息；取不到不挡这一轮
      const group = state.withMemory
        ? await import("./group-context.js").then((m) => m.groupForFirstTurn(state.promptCtx)).catch(() => undefined)
        : undefined
      const prompt = assembleSdkWorkerTurnPrompt(fresh, state.promptCtx, {
        withMemory: state.withMemory,
        group,
        taskMessage: state.firstTurn ? state.taskMessage : undefined,
        historyTurns: state.firstTurn ? state.historyTurns : undefined,
      })
      state.firstTurn = false
      state.withMemory = false
      state.taskMessage = undefined
      state.historyTurns = undefined

      pushUiLog("AGY", "INFO", `[${sessionKey}] worker 处理 ${fresh.length} 条消息`)

      const pump = state.persistentPoll && session.resource.steerMidTurn !== false ? startSteerPump(state, batch) : null
      let turnResult: AgyTurnResult
      try {
        turnResult = await raceAgyTurnWithIdleTimeout(session, prompt, abort.signal)
      } finally {
        // 等在途的那次领取收口：它领到的要么已并入 batch，要么已进 carry，之后才能据此收尾
        await pump?.stop()
      }

      if (abort.signal.aborted) break
      const replyToId = batch.map((m) => m.messageId).filter(Boolean).pop()
      // 有领到未并入的消息（carry）：.claimed 里混着它们，这批的确认不能删掉，留到处理完它们一起确认
      const confirm = state.carry.length > 0 ? async () => undefined : undefined
      const markBatch = (): Promise<void> => markMessagesProcessed(session, sessionKey, batch, confirm)

      if (!turnResult.ok) {
        const msg = turnResult.error ?? "unknown"
        pushUiLog("AGY", "WARN", `[${sessionKey}] Antigravity 回合失败: ${msg}`)
        if (!turnResult.resumable || turnResult.fatal) {
          // fatal：通道已换 Agent 资源，这批消息不标已处理，退出后由新引擎重新拉起；
          // 那是用户自己的操作，不算故障，不提示
          errored = true
          errorDetail = turnResult.error
          failureKind = classifyAgyFailure(msg)
          if (turnResult.fatal) inFlight = []
          break
        }
        // 回合已结束（模型 / 账号 / 额度报错）：这批消息不能重放，但 worker 也不必陪葬
        // 认领与内存标记一体：否则 daemon 把这批 .claimed 重投，worker 重启后内存里的
        // processedMessageIds 没了就会再跑一次同样的失败回合
        await markBatch()
        // 提示是对用户消息的独立回复，不并进流式卡，所以各通道都发
        await reportAgentFailure(sessionKey, {
          kind: classifyAgyFailure(msg),
          detail: msg,
          retry: "resend",
          replyToMessageId: replyToId,
          engine: "antigravity",
        })
        // 提示算这一轮的出站：不 touch 的话，非流式通道下 Daemon 会把这一轮当成没有回复
        try { await hostTouchSessionReply(sessionKey) } catch { /* best-effort */ }
        continue
      }

      // 被软打断：这批消息已经处理过（只是没做完），不发兜底；已经出的半截正文照常记进镜像
      if (turnResult.cancelled) {
        pushUiLog("AGY", "INFO", `[${sessionKey}] 回合被打断，这批消息记为已处理，接着领排队的消息`)
        try {
          const at = (turnResult.assistantText ?? "").trim()
          appendMirrorTurns(sessionKey, [
            ...mirrorUserTurns(batch),
            ...(at ? [{ role: "assistant" as const, text: at }] : []),
          ])
        } catch { /* ignore */ }
        try { await hostTouchSessionReply(sessionKey) } catch { /* best-effort */ }
        await markBatch()
        continue
      }

      // 空回复显式化：零出站时给可见兜底 + touch，否则 Daemon 判黑洞重投后跳过即吞消息
      if (turnResult.empty) {
        pushUiLog("AGY", "WARN", `[${sessionKey}] Antigravity 回合空回复，已发兜底`)
        try {
          await hostSendText("⚠️ 本回合模型无有效输出，请再发一次（会话仍在线）", sessionKey, replyToId)
        } catch (e: unknown) {
          errored = true
          errorDetail = e instanceof Error ? e.message : String(e)
          pushUiLog("AGY", "ERROR", `[${sessionKey}] 空回复兜底投递失败: ${errorDetail}`)
          break
        }
        // 镜像：用户原文 + 引用（兜底文本不记，避免污染）
        try {
          appendMirrorTurns(sessionKey, mirrorUserTurns(batch))
        } catch { /* ignore */ }
        try { await hostTouchSessionReply(sessionKey) } catch { /* best-effort */ }
        await markBatch()
        continue
      }

      // 微信等非流式通道：卡片跳过时仍走文本投递
      const replyText = turnResult.replyText?.trim()
      if (replyText) {
        try {
          await hostSendText(replyText, sessionKey, replyToId)
        } catch (e: unknown) {
          errored = true
          errorDetail = e instanceof Error ? e.message : String(e)
          pushUiLog("AGY", "ERROR", `[${sessionKey}] 非流式通道投递失败: ${errorDetail}`)
          break
        }
      } else {
        // 流式成功也要 touch：finish 投递失败时同样零出站，避免黑洞误判
        try { await hostTouchSessionReply(sessionKey) } catch { /* best-effort */ }
      }

      // 镜像：用户原文 + 引用 + 助手正文（搬运统一源；失败不阻断）
      try {
        const at = (replyText || turnResult.assistantText || replyTexts(session.streamAgg?.segments ?? []).join("\n\n")).trim()
        appendMirrorTurns(sessionKey, [
          ...mirrorUserTurns(batch),
          ...(at ? [{ role: "assistant" as const, text: at }] : []),
        ])
      } catch { /* ignore */ }

      await markBatch()
    }
  } catch (e: unknown) {
    if (!abort.signal.aborted) {
      errored = true
      errorDetail = e instanceof Error ? e.message : String(e)
      failureKind = classifyAgyFailure(errorDetail)
    }
  } finally {
    noteAgentActivity()
    state.phase = "stopping"
    unregisterAgyWorker(sessionKey, state)
    try {
      await unregisterAgySession(session)
    } catch (e: unknown) {
      pushUiLog("AGY", "WARN", `[${sessionKey}] worker unregister 失败: ${e instanceof Error ? e.message : String(e)}`)
    }
    try {
      onAgyWorkerFinished(sessionKey, errored, {
        kind: failureKind,
        errorDetail,
        replyToMessageId: inFlight.map((m) => m.messageId).filter(Boolean).pop(),
      })
    } catch (e: unknown) {
      pushUiLog("AGY", "WARN", `[${sessionKey}] worker finished 回调失败: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
}
