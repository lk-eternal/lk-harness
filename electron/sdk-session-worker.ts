import type { SdkSessionAgent } from "./agent-sdk"
import {
  executeSdkTurn,
  finishInterruptedTurn,
  onSdkWorkerFinished,
  openStreamForSdkTurn,
  sdkLoopTurnEndsWithReply,
  settleSdkLoopTurn,
  unregisterSdkSessionForWorker,
} from "./agent-sdk"
import {
  hostBlockingPoll,
  hostConfirmClaimed,
  hostNonBlockingPoll,
  hostTouchSessionReply,
  markMessagesProcessed,
  type HostPollResult,
  type PollMessage,
} from "./poll-host"
import { assembleSdkWorkerTurnPrompt, planHostPrompt, type HistoryTurn, type HostPromptDelivery, type PromptAssemblyContext } from "./prompt-assembler"
import { appendMirrorTurns, replyTexts } from "./carryover"
import { mirrorUserTurns } from "./mirror-turns"
import { pushUiLog } from "./ui-logger"
import { noteAgentActivity } from "./agent-activity"
import { classifyAgentFailure, type AgentFailureKind } from "./agent-failure"
import type { InterruptTurnResult } from "./agent-engine/types"
import { WORKER_IDLE_EXIT_MS } from "../src/shared/poll-protocol.js"
import { createLoopRun, type LoopRun, type LoopTurn } from "./sdk-loop-run"
import { registerLoopWait, type LoopWaitRegistration } from "./loop-wait-server"
import { postStandbyOff } from "./stream-card"
import { buildLoopProtocolBlock, buildLoopWaitCommand } from "../src/shared/loop-protocol.js"
import { normalizeSingleRunIdleMin } from "../src/shared/channel-types.js"

export type SdkWorkerPhase = "listening" | "processing" | "stopping"

interface WorkerState {
  session: SdkSessionAgent
  phase: SdkWorkerPhase
  persistentPoll: boolean
  /** 单次请求连续对话：一个 run 里连续处理多条消息（需要 persistentPoll） */
  singleRun: boolean
  /** 连续对话空闲多少分钟没有新消息就收尾；0 = 不限 */
  singleRunIdleMin: number
  /** 这个会话能不能开连续对话（引擎/任务/访客门槛，创建时定死）；设置变化后在此基础上重算 singleRun */
  singleRunEligible: boolean
  /** 设置里改了单次请求连续对话：在回合边界退出，下一条消息按新设置重新拉起 */
  restartForSingleRun?: boolean
  /** 当前 run 的回合控制器；不在连续模式的 run 为 undefined */
  loop?: LoopRun<HostPromptDelivery>
  promptCtx: PromptAssemblyContext
  taskMessage?: string
  historyTurns?: HistoryTurn[]
  firstTurn: boolean
  /** 记忆只随新账本的第一轮给：账本续上的拉起不再重发 */
  withMemory: boolean
  abort: AbortController
  loopPromise: Promise<void>
  /** 正在 executeSdkTurn 里（从调用到返回，同步置位/复位，供软打断判断有没有回合可打断） */
  inTurn: boolean
  /** 软打断在等：worker 回到监听（或退出）时唤醒 */
  turnEndWaiters: Array<() => void>
}

const workers = new Map<string, WorkerState>()

function sessionKeyEquals(a: string, b: string): boolean {
  if (a === b) return true
  return process.platform === "win32" && a.toLowerCase() === b.toLowerCase()
}

function findWorkerState(sessionKey: string): WorkerState | undefined {
  const exact = workers.get(sessionKey)
  if (exact) return exact
  for (const [k, w] of workers) {
    if (sessionKeyEquals(k, sessionKey)) return w
  }
  return undefined
}

export function isSdkWorkerActive(sessionKey: string): boolean {
  return findWorkerState(sessionKey) !== undefined
}

export function getSdkWorkerPhase(sessionKey: string): SdkWorkerPhase | null {
  return findWorkerState(sessionKey)?.phase ?? null
}

/** 所有 worker 此刻的阶段（空闲自动重启判断「有没有 Agent 在跑回合」用） */
export function listSdkWorkerPhases(): SdkWorkerPhase[] {
  return [...workers.values()].map((w) => w.phase)
}

/** 取消会话当前的 run（best-effort，不等待结果；没有进行中的 run 就什么都不做） */
export function cancelRunQuietly(session: { run: { cancel(): Promise<unknown> } | null }): void {
  const run = session.run
  if (!run) return
  try {
    void Promise.resolve(run.cancel()).catch(() => undefined)
  } catch { /* cancel 同步抛错也不影响停止流程 */ }
}

export async function stopSdkWorker(sessionKey: string): Promise<void> {
  const w = findWorkerState(sessionKey)
  if (!w) return
  w.phase = "stopping"
  w.abort.abort()
  w.session.abortController.abort()
  // 事件流只会在下一个事件到来或 run 结束时才发现 abort：Agent 正卡在长工具调用（等 shell、等网络）时
  // 不会有事件，worker 要一直挂到下面的超时才退出——「停止」「立即发送」都白等 5 秒。
  // 所以这里直接 cancel 当前 run，让事件流立刻收尾
  cancelRunQuietly(w.session)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      w.loopPromise.catch(() => undefined),
      new Promise<void>((r) => { timer = setTimeout(r, 5000) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function stopAllSdkWorkers(): Promise<void> {
  await Promise.all([...workers.keys()].map((k) => stopSdkWorker(k)))
}

/** 软打断等回合收口的时限：取消一般 2~3.5 秒生效，超过说明卡在长工具调用里，交给调用方走硬停止 */
export const SDK_INTERRUPT_TIMEOUT_MS = 6_000

function flushTurnEndWaiters(state: WorkerState): void {
  const waiters = state.turnEndWaiters.splice(0)
  for (const wake of waiters) wake()
}

/**
 * 软打断：只取消当前这一轮，worker 和 Agent 都不退出，回合收口后自己回去监听、领排队的消息。
 * 用于「立即发送」——原来是停掉 Agent 再 Resume 重建，Resume 要走网络，偶发卡 30 秒以上。
 *
 * 返回值告诉调用方还要不要自己兜底：只有 interrupted 表示已经完成；其余都由调用方决定怎么走。
 */
export async function interruptSdkWorkerTurn(
  sessionKey: string,
  timeoutMs: number = SDK_INTERRUPT_TIMEOUT_MS,
): Promise<InterruptTurnResult> {
  const w = findWorkerState(sessionKey)
  if (!w) return "not-running"
  // 按需唤醒的 worker 回合一结束就退出，没有「回去监听」可言
  if (!w.persistentPoll) return "unsupported"
  if (w.abort.signal.aborted || w.session.abortController.signal.aborted) return "exited"
  if (!w.inTurn) return "no-turn"
  // 连续模式：run 一直开着，但模型在等下一条的时候没有回合可打断——新消息会被等待命令领走
  if (w.loop && !w.loop.inTurn) return "no-turn"

  const { session } = w
  // 先登记标记和等待，再 cancel：send 还没返回 run 的短窗口里 cancel 没有对象，executeSdkTurn 拿到 run 后会看标记补一刀
  session.interruptRequested = true
  let wake: () => void = () => undefined
  const settled = new Promise<void>((resolve) => { wake = resolve; w.turnEndWaiters.push(resolve) })
  cancelRunQuietly(session)

  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = await Promise.race([
    settled.then(() => false),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), timeoutMs) }),
  ])
  if (timer) clearTimeout(timer)

  if (timedOut) {
    const i = w.turnEndWaiters.indexOf(wake)
    if (i >= 0) w.turnEndWaiters.splice(i, 1)
    // 撤回标记：调用方接着会走硬停止；万一回合之后自己结束，也别被当成打断
    session.interruptRequested = false
    pushUiLog("SDK", "WARN", `[${sessionKey}] 软打断 ${timeoutMs / 1000}s 内回合没收口，交给调用方走停止+重启`)
    return "timeout"
  }
  const alive = findWorkerState(sessionKey) === w
    && !w.abort.signal.aborted
    && !session.abortController.signal.aborted
  return alive ? "interrupted" : "exited"
}

/** 用户点「结束保活」（应用内页脚钮、飞书卡钮）：让这个会话正在等的 loop run 以 end 收尾。
 *  没有 loop run（非连续模式、或已结束）返回 false；worker 不退出，下一条消息另开 run。
 *  结束生效就当场撤掉页脚标记，不等模型收尾；没有 loop run 时标记是残留的，也撤掉。
 *  正有一轮开着时没生效，标记保留。 */
export function endSdkStandby(sessionKey: string): boolean {
  const loop = findWorkerState(sessionKey)?.loop
  const ended = loop?.endByUser() ?? false
  if (ended || !loop) void postStandbyOff(sessionKey)
  return ended
}

/** 当前全部 SDK worker 的会话键（设置变更时枚举在跑会话用） */
export function listSdkWorkerSessionKeys(): string[] {
  return [...workers.keys()]
}

/**
 * 设置里改了单次请求连续对话：把新值同步给在跑的 worker。
 * 翻转开关时不在回合中途硬切：空闲就立刻干净退出（下一条消息按新设置重新拉起），
 * 正跑着回合就记个标记在回合边界退出；开着的 loop run 先让它收尾（关开关时）。只改空闲分钟数只更新字段。
 * 返回是否生效（开关或分钟数有实际变化、且 worker 找得到）。
 */
export function updateSdkWorkerSingleRun(
  sessionKey: string,
  flags: { singleRun: boolean; singleRunIdleMin: number },
): boolean {
  const w = findWorkerState(sessionKey)
  if (!w) return false
  const nowSingleRun = w.singleRunEligible && flags.singleRun === true
  const nowIdleMin = normalizeSingleRunIdleMin(flags.singleRunIdleMin)
  if (nowSingleRun === w.singleRun && nowIdleMin === w.singleRunIdleMin) return false
  const flipped = nowSingleRun !== w.singleRun
  w.singleRunIdleMin = nowIdleMin
  if (!flipped) return true
  w.singleRun = nowSingleRun
  // 正跑着一个 run（普通回合，或连续模式的一轮/等待中）：不打扰当前回合，边界再退；
  // 关开关时先让 loop 收尾，模型回完这轮就停等，run 结束后正好在边界退出
  const busy = w.inTurn || w.loop?.inTurn === true
  if (!nowSingleRun) w.loop?.endBySetting()
  pushUiLog("SDK", "INFO", `[${sessionKey}] 单次请求连续对话${nowSingleRun ? "已开启" : "已关闭"}（设置变更）：${busy ? "回合结束后退出，下一条消息生效" : "worker 退出，下一条消息生效"}`)
  if (busy) {
    w.restartForSingleRun = true
    return true
  }
  // 空闲（正挂着 poll）：不等 poll 返回，立刻干净退出，走的是空闲退出同款路径
  void stopSdkWorker(sessionKey).catch(() => undefined)
  return true
}

function filterDeliverable(messages: PollMessage[]): PollMessage[] {
  return messages.filter((m) => m.text?.trim() && m.messageId)
}

/**
 * 冷启动先 instant poll（不 confirm），避免阻塞 poll 入口误删 .claimed。
 * resumed：上一次阻塞 poll 是挂起到点的空返回，这是静默续挂——没有消息被领走，不用再做冷启动检查，也不再写日志。
 */
async function pollForWorkerTurn(
  state: WorkerState,
  sessionKey: string,
  abort: AbortSignal,
  resumed: boolean,
): Promise<HostPollResult> {
  if (resumed) return hostBlockingPoll(sessionKey, abort)
  if (state.firstTurn) {
    pushUiLog("SDK", "DEBUG", `[${sessionKey}] worker bootstrap (instant poll)`)
    const instant = await hostNonBlockingPoll(sessionKey)
    if (filterDeliverable(instant.messages).length > 0) return instant
  }
  pushUiLog("SDK", "DEBUG", `[${sessionKey}] worker listening (blocking poll)`)
  return hostBlockingPoll(sessionKey, abort)
}

/** 这一轮用发回复工具发给用户的内容（按发出顺序）；没开连续对话或没发过 = 空 */
function sentRepliesOf(session: SdkSessionAgent): string[] {
  return [...(session.turnReplies?.values() ?? [])]
}

/**
 * 镜像：用户原文 + 引用 + 助手正文（搬运统一源；失败不阻断）。
 * 连续对话里用户看到的是发回复工具发出的内容：发过就记它，没发过才取卡里的正文
 */
function recordMirror(
  sessionKey: string,
  messages: PollMessage[],
  segments: { type?: string; text?: string }[],
  sentReplies: readonly string[] = [],
): void {
  try {
    const at = (sentReplies.length ? sentReplies.join("\n\n") : replyTexts(segments).join("\n\n")).trim()
    appendMirrorTurns(sessionKey, [
      ...mirrorUserTurns(messages),
      ...(at ? [{ role: "assistant" as const, text: at }] : []),
    ])
  } catch { /* ignore */ }
}

/** 账本超限就清 SDK store 并用 mirror 冷启动：置 ledgerRollover 并返回 true，调用方据此收尾 */
async function rolloverLedgerIfNeeded(session: SdkSessionAgent): Promise<boolean> {
  try {
    const { rolloverSessionLedgerIfNeeded } = await import("./session-retention.js")
    if (await rolloverSessionLedgerIfNeeded({
      runtime: "sdk",
      sessionKey: session.sessionKey,
      workspaceDir: session.workspaceDir,
    })) {
      session.ledgerRollover = true
      pushUiLog("SDK", "INFO", `[${session.sessionKey}] 账本超限，已清 SDK store 并用 mirror 冷启动`)
      return true
    }
  } catch { /* ignore */ }
  return false
}

// ── 单次请求连续对话 ───────────────────────────────────
// 一个 Cursor run 里连续处理多条消息：模型回复完不结束回合，执行本机等待命令，命令落到 sdk-loop-run 的回合控制器，
// 控制器收口刚结束的一轮、领下一批消息、开新一轮，把新一轮的提示词当命令输出还给模型。
// 下面三个函数是控制器的注入点：把「一轮」的收口、开轮、过滤接到宿主已有的卡、镜像、确认机制上，每一轮的做法和一轮一个 run 时一致。

/** 阻塞 poll 领到的消息里，真正要处理的：有正文、有 id、没处理过。全是旧的重投就认领掉 */
async function freshMessagesOf(session: SdkSessionAgent, messages: PollMessage[]): Promise<PollMessage[]> {
  const deliverable = filterDeliverable(messages)
  const fresh = deliverable.filter((m) => m.messageId && !session.processedMessageIds.has(m.messageId))
  if (deliverable.length > 0 && fresh.length === 0) {
    pushUiLog("SDK", "INFO", `[${session.sessionKey}] worker 跳过已处理消息重投 (${deliverable.length}条)`)
    try { await hostConfirmClaimed(session.sessionKey) } catch { /* best-effort */ }
  }
  return fresh
}

/** 模型回来等下一条了：这一轮正常收口 */
async function endLoopTurn(state: WorkerState, turn: LoopTurn<HostPromptDelivery>): Promise<void> {
  const { session } = state
  const { sessionKey } = session
  const segments = await settleSdkLoopTurn(session)
  // 宿主提示词已经随这一轮交给了模型
  if (turn.delivery) session.protocolHash = turn.delivery.hash
  recordMirror(sessionKey, turn.messages, segments, sentRepliesOf(session))
  // 回复已经出站：不更新的话，接下来的阻塞 poll 会把这批消息当黑洞重投
  try { await hostTouchSessionReply(sessionKey) } catch { /* best-effort */ }
  await markMessagesProcessed(session, sessionKey, turn.messages)
  state.inTurn = false
  state.phase = "listening"
  noteAgentActivity()
  pushUiLog("SDK", "INFO", `[${sessionKey}] [loop] 一轮收口（${turn.messages.length} 条消息），等下一条`)
}

/** 领到新消息：开卡、拼这一轮的提示词（宿主提示词变了才带，信封照常） */
async function beginLoopTurn(state: WorkerState, fresh: PollMessage[]): Promise<{ text: string; delivery: HostPromptDelivery | undefined }> {
  const { session } = state
  const { sessionKey } = session
  // 上一轮的卡收口时页脚标了「保活中」：新一轮开始了，它不再是等回复的那一张
  void postStandbyOff(sessionKey)
  openStreamForSdkTurn(session)
  state.phase = "processing"
  state.inTurn = true
  noteAgentActivity()
  const delivery = planHostPrompt(state.promptCtx, session.protocolHash)
  if (delivery) {
    pushUiLog("SDK", "INFO", `[${sessionKey}] 本轮带上宿主提示词（${delivery.reason === "changed" ? "内容有变化" : "账本新开"}，${delivery.text.length} 字，hash=${delivery.hash}）`)
  }
  const text = assembleSdkWorkerTurnPrompt(fresh, state.promptCtx, { hostPrompt: delivery?.text })
  pushUiLog("SDK", "INFO", `[${sessionKey}] [loop] 同一个 run 里开新一轮（${fresh.length} 条消息）`)
  pushUiLog("SDK", "INFO", `[${sessionKey}] worker 回合 Prompt:\n${text}`)
  return { text, delivery }
}

/** 为这一个 run 建回合控制器并登记等待接口；失败（比如端口都开不了）返回 undefined，调用方退回一轮一个 run */
async function openLoopRun(state: WorkerState): Promise<{ loop: LoopRun<HostPromptDelivery>; reg: LoopWaitRegistration } | undefined> {
  const { session } = state
  const { sessionKey } = session
  try {
    const loop = createLoopRun<HostPromptDelivery>({
      poll: (signal) => hostBlockingPoll(sessionKey, signal),
      freshOf: (messages) => freshMessagesOf(session, messages),
      endTurn: (turn) => endLoopTurn(state, turn),
      beginTurn: (fresh) => beginLoopTurn(state, fresh),
      turnEndsWithReply: () => sdkLoopTurnEndsWithReply(session),
      // 没人说话够久就收尾：不然整夜挂着，服务端每掐一次长连接 SDK 重连一次、就多算一次请求
      idleEndMs: state.singleRunIdleMin * 60_000,
      log: (level, message) => pushUiLog("SDK", level, `[${sessionKey}] [loop] ${message}`),
    })
    const reg = await registerLoopWait((signal) => loop.wait(signal))
    return { loop, reg }
  } catch (e: unknown) {
    pushUiLog("SDK", "WARN", `[${sessionKey}] 单次请求连续对话没起来，这个 run 退回一轮一个: ${e instanceof Error ? e.message : String(e)}`)
    return undefined
  }
}

export function startSdkWorkerLoop(
  session: SdkSessionAgent,
  opts: {
    persistentPoll: boolean
    /** 单次请求连续对话（默认关；只在 persistentPoll 下有意义） */
    singleRun?: boolean
    /** 能不能开连续对话的资格（引擎/任务/访客门槛已折算好）；没传按 singleRun 回退（老调用方保持原行为） */
    singleRunEligible?: boolean
    /** 连续对话空闲多少分钟没有新消息就收尾（0 = 不限；没传按默认） */
    singleRunIdleMin?: number
    promptCtx: PromptAssemblyContext
    taskMessage?: string
    historyTurns?: HistoryTurn[]
    firstTurn: boolean
    withMemory: boolean
  },
): Promise<void> {
  const abort = new AbortController()
  const state: WorkerState = {
    session,
    phase: "listening",
    persistentPoll: opts.persistentPoll,
    singleRun: opts.persistentPoll && opts.singleRun === true,
    singleRunIdleMin: normalizeSingleRunIdleMin(opts.singleRunIdleMin),
    singleRunEligible: opts.persistentPoll && (opts.singleRunEligible ?? (opts.singleRun === true)),
    promptCtx: opts.promptCtx,
    taskMessage: opts.taskMessage,
    historyTurns: opts.historyTurns,
    firstTurn: opts.firstTurn,
    withMemory: opts.withMemory,
    abort,
    loopPromise: Promise.resolve(),
    inTurn: false,
    turnEndWaiters: [],
  }
  workers.set(session.sessionKey, state)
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
    while (!abort.signal.aborted && !session.abortController.signal.aborted) {
      // 刚收完一个回合才记一笔（poll 挂起到点后的 continue 不算动静，否则长连接会话每次超时都会刷新）
      if (state.phase === "processing") {
        noteAgentActivity()
        idleSince = Date.now()
      }
      state.phase = "listening"
      inFlight = []
      flushTurnEndWaiters(state)

      // 设置里改了单次请求连续对话开关：到回合边界退出，下一条消息按新设置重新拉起（回复工具是否挂载也随之正确）
      if (state.restartForSingleRun) {
        pushUiLog("SDK", "INFO", `[${sessionKey}] 单次请求连续对话设置已变更，worker 在回合边界退出（下一条消息按新设置拉起）`)
        break
      }

      let pollResult
      try {
        pollResult = await pollForWorkerTurn(state, sessionKey, abort.signal, resumed)
      } catch (e: unknown) {
        if (abort.signal.aborted || session.abortController.signal.aborted) break
        throw e
      }
      if (abort.signal.aborted || session.abortController.signal.aborted) break

      if (pollResult.reason === "end") {
        pushUiLog("SDK", "INFO", `[${sessionKey}] poll 返回 end（按需唤醒，本回合结束），worker 退出`)
        break
      }
      // 挂起到点是 daemon 的心跳：静默续挂，不逐次写日志（常驻会话每几分钟一条，会成为新的刷屏）
      resumed = pollResult.reason === "timeout"
      if (resumed) {
        // 空闲够久：干净退出（不算异常，失败计数随之清零），下一条消息走 Resume 冷启动；
        // 到点空返回时没有消息被领走，这里退出不会丢消息，退出前后来的消息由空闲回调重新拉起
        if (Date.now() - idleSince >= WORKER_IDLE_EXIT_MS) {
          pushUiLog("SDK", "INFO", `[${sessionKey}] 空闲超过 ${WORKER_IDLE_EXIT_MS / 60_000} 分钟，worker 退出（下一条消息会重新拉起，上下文保留）`)
          break
        }
        continue
      }

      const deliverable = filterDeliverable(pollResult.messages)
      if (deliverable.length === 0) continue

      const fresh = deliverable.filter((m) => m.messageId && !session.processedMessageIds.has(m.messageId))
      if (fresh.length === 0) {
        pushUiLog("SDK", "INFO", `[${sessionKey}] worker 跳过已处理消息重投 (${deliverable.length}条)`)
        try { await hostConfirmClaimed(sessionKey) } catch { /* best-effort */ }
        continue
      }

      // 出生对齐：预热队列早于投递收口时首 ensure 会被误杀丢头，未发过卡此刻重定无成本
      try {
        const { rebaseUnensuredQueue } = await import("./stream-card.js")
        rebaseUnensuredQueue(session)
      } catch { /* best-effort */ }

      state.phase = "processing"
      inFlight = fresh
      noteAgentActivity()
      // 宿主提示词（协议、规则、Skill 名单）只在账本里 AI 手里那一版和现在的不一样时给：新账本、搬运、规则或名单变了、上次没送达
      const hostDelivery = planHostPrompt(state.promptCtx, session.protocolHash)
      if (hostDelivery) {
        pushUiLog("SDK", "INFO", `[${sessionKey}] 本轮带上宿主提示词（${hostDelivery.reason === "changed" ? "内容有变化" : "账本新开"}，${hostDelivery.text.length} 字，hash=${hostDelivery.hash}）`)
      }
      // 新账本的第一轮，项目群会话带上群信息；取不到不挡这一轮
      const group = state.withMemory
        ? await import("./group-context.js").then((m) => m.groupForFirstTurn(state.promptCtx)).catch(() => undefined)
        : undefined
      // 单次请求连续对话：这个 run 里模型回复完会执行等待命令领下一条，而不是结束回合。
      // 每个 run 一个控制器、一个口令，协议块（含这次的命令）随这个 run 的第一轮给
      const opened = state.singleRun ? await openLoopRun(state) : undefined
      const loop = opened?.loop
      const loopProtocol = opened
        ? buildLoopProtocolBlock(buildLoopWaitCommand(opened.reg.port, opened.reg.token))
        : undefined
      const prompt = assembleSdkWorkerTurnPrompt(fresh, state.promptCtx, {
        withMemory: state.withMemory,
        group,
        taskMessage: state.firstTurn ? state.taskMessage : undefined,
        historyTurns: state.firstTurn ? state.historyTurns : undefined,
        hostPrompt: hostDelivery?.text,
        loopProtocol,
      })
      state.firstTurn = false
      state.withMemory = false
      state.taskMessage = undefined
      state.historyTurns = undefined

      pushUiLog("SDK", "INFO", `[${sessionKey}] worker 处理 ${fresh.length} 条消息${loop ? "（单次请求连续对话）" : ""}`)

      if (loop) {
        loop.begin({ messages: fresh, delivery: hostDelivery })
        state.loop = loop
        session.loop = loop
      }
      state.inTurn = true
      let turnResult: Awaited<ReturnType<typeof executeSdkTurn>>
      /** 连续模式：run 结束时还开着的那一轮（模型没来等就结束了，或被打断、出错）；没开着 = 每一轮都已经在等待命令里收过口 */
      let openTurn: LoopTurn<HostPromptDelivery> | null = null
      /** 连续模式：还开着的这一轮是等待命令领来的，模型却一个字都没输出——命令输出多半没交到它手里 */
      let unseenTurn = false
      try {
        turnResult = await executeSdkTurn(session, prompt)
      } finally {
        state.inTurn = false
        if (loop && opened) {
          unseenTurn = loop.undelivered()
          openTurn = loop.close()
          opened.reg.dispose()
          // run 结束了，没人在等下一条：回复页脚上的「保活中」要撤掉，用户再回复会新开一个 run
          void postStandbyOff(sessionKey)
          state.loop = undefined
          session.loop = undefined
          inFlight = openTurn?.messages ?? []
          idleSince = Math.max(idleSince, loop.lastActiveAt)
          const exit = loop.exitReason ? `，收尾原因=${loop.exitReason}` : ""
          pushUiLog("SDK", "INFO", `[${sessionKey}] [loop] run 结束：共 ${loop.turns} 轮${exit}${openTurn ? "，最后一轮还开着" : ""}`)
        }
      }
      // 这个 run 里要按「一轮」收尾的消息和宿主提示词：连续模式只剩还开着的那一轮，其余轮在等待命令里已经收过口
      // 没交到模型手里的那一轮（unseenTurn）：不确认、不记镜像、提示词指纹也不记，这批消息留给 daemon 重投，由下一个 run 处理
      const turnMessages = loop ? (unseenTurn ? [] : (openTurn?.messages ?? [])) : fresh
      const turnDelivery = loop ? (unseenTurn ? undefined : openTurn?.delivery) : hostDelivery
      if (unseenTurn && openTurn) {
        pushUiLog("SDK", "WARN", `[${sessionKey}] [loop] 等待命令领来的 ${openTurn.messages.length} 条消息没有交到模型手里（它没输出任何内容就结束了），不确认，留给重投`)
      }
      // 只管这一轮：读完立刻清，避免残留到下一轮
      const interrupted = session.interruptRequested === true
      session.interruptRequested = false
      if (abort.signal.aborted || session.abortController.signal.aborted) break

      if (loop && openTurn && turnResult.ok && !interrupted) {
        pushUiLog("SDK", "WARN", `[${sessionKey}] [loop] 模型回复完没有执行等待命令就结束了回合：这个 run 到此为止，下一条消息会新开一个 run（多算一次请求）`)
      }

      // 宿主提示词已经随这一轮交给了模型（被软打断的回合模型也看过了）：记下指纹，之后的轮次和下次 Resume 都不用再带；
      // 回合失败没记，下一轮会再带一次
      if (turnDelivery && (turnResult.ok || interrupted)) session.protocolHash = turnDelivery.hash

      // 被软打断的回合：取消引发的错误状态不算失败，worker 继续监听
      if (!turnResult.ok && !interrupted) {
        errored = true
        errorDetail = turnResult.errorDetail
        failureKind = turnResult.failureKind
        pushUiLog("SDK", "WARN", `[${sessionKey}] SDK 回合失败: ${errorDetail ?? "unknown"}`)
        if (session.streamAgg?.ensured) {
          void hostTouchSessionReply(sessionKey).catch(() => {})
        }
        break
      }

      // 镜像：用户原文 + 引用 + 助手正文（连续模式下，已经在等待命令里收过口的轮不在这里重复记）
      if (turnMessages.length > 0) recordMirror(sessionKey, turnMessages, session.streamAgg?.segments ?? [], sentRepliesOf(session))

      if (interrupted) {
        pushUiLog("SDK", "INFO", `[${sessionKey}] 回合被「立即发送」打断，Agent 不退出，去领排队的消息`)
        // 在确认旧消息、领新消息之前把这一轮的卡封成「已打断」：保证聊天里先是被打断的卡，再是新回合的卡
        try { await finishInterruptedTurn(session) } catch { /* best-effort */ }
      }

      if (turnMessages.length > 0) await markMessagesProcessed(session, sessionKey, turnMessages)

      // 账本只在 run 之间滚动：连续对话的 run 还活着时，它用的账本不能动
      if (await rolloverLedgerIfNeeded(session)) break

      if (!state.persistentPoll) {
        pushUiLog("SDK", "INFO", `[${sessionKey}] 按需唤醒模式，回合结束退出 worker`)
        break
      }
    }
  } catch (e: unknown) {
    if (!abort.signal.aborted && !session.abortController.signal.aborted) {
      errored = true
      errorDetail = e instanceof Error ? e.message : String(e)
      failureKind = classifyAgentFailure(errorDetail)
    }
  } finally {
    noteAgentActivity()
    state.phase = "stopping"
    if (workers.get(sessionKey) === state) workers.delete(sessionKey)
    try {
      await unregisterSdkSessionForWorker(session, abort.signal.aborted || session.abortController.signal.aborted)
    } catch (e: unknown) {
      pushUiLog("SDK", "WARN", `[${sessionKey}] worker unregister 失败: ${e instanceof Error ? e.message : String(e)}`)
    }
    try {
      onSdkWorkerFinished(sessionKey, errored, {
        kind: failureKind,
        errorDetail,
        replyToMessageId: inFlight.map((m) => m.messageId).filter(Boolean).pop(),
      })
    } catch (e: unknown) {
      pushUiLog("SDK", "WARN", `[${sessionKey}] worker finished 回调失败: ${e instanceof Error ? e.message : String(e)}`)
    }
    flushTurnEndWaiters(state)
  }
}
