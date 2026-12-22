import type { AgentMessage } from "@mariozechner/pi-agent-core"
import type { AgentSession, AgentSessionEvent } from "@mariozechner/pi-coding-agent"
import { complete, type Model, type Api } from "@mariozechner/pi-ai/compat"
import { app } from "electron"
import { readLockFile, httpPost, notifySessionLaunched as notifyDaemonSessionLaunched } from "./daemon-client"
import { failureBackoffMs, nextFailCount, type AgentFailureKind } from "./agent-failure"
import { clearAllFailureNotices, clearFailureNotices, reportAgentFailure } from "./agent-failure-notice"
import { broadcastLog, pushUiLog, broadcastSessionStatus } from "./ui-logger"
import type { ChatType, LaunchMeta } from "./agent-session-types"
import type { AgentResource } from "../src/shared/channel-types"
import type { VisitorLimits } from "../src/shared/visitor-limits"
import { workspaceDirFromSessionKey } from "../src/shared/channel-types"
import { resolveLlmModel, llmApiKey, llmProviderId, isLlmResource } from "./llm-config"
import { getChannel, resolveChannelModel, getConfig } from "./config-store"
import {
  resolveModelForSession,
  initSessionModelStore,
  setSessionOverride,
  recordModelUse,
} from "../src/shared/session-model-store.js"
import { initSessionResourceStore, resolveResourceForSession } from "../src/shared/session-resource-store.js"
import { buildPiHostPrompt, createHarnessPiSession, hasPersistedPiSession, clearPiSession, readPiSessionTurns } from "./pi-embedded"
import {
  initSessionThinkingStore,
  resolveThinkingLevel,
  defaultThinkingLevel,
  setSessionThinking,
  mapEffortLevels,
  THINKING_LEVELS,
  type ThinkingLevel,
} from "../src/shared/session-thinking-store.js"
import { recordLlmSessionUsage } from "./session-usage-view"
import { lookupCatalogModel, lookupPiModel } from "./llm-model-catalog"
import { takeLastTurns, turnsFromPiMessages, readMirrorTurns, mergeLegacyTurns } from "./carryover"
import type { TranscriptTurn } from "./agent-engine/types"
import { hashSystemPrompt } from "./prompt-assembler"
import {
  forgetPiResumable,
  getPiStreamCardId,
  patchPiResumableStreamCard,
} from "./pi-resume-store"
import { syncMainProcessProxyEnv } from "./agent-env"
import { llmProxyConfigured, withLlmProxyOptions } from "./llm-proxy"
import {
  type PollPhaseEventPayload,
  type PollPhaseHost,
  type StreamAgg,
  buildStreamPayload,
  isPayloadEmpty,
  enqueueTool,
  enqueueThinking,
  enqueueReply,
  endStreamRound,
  flushStreamCard,
  handleStreamPollPhaseEvent,
  isFeishuChannel,
  shouldUseFeishuStreamAgg,
  isFeishuStreamEnabled,
  isStreamSilenced,
  isToolStreamSilenced,
  newStreamAgg,
  postStreamCard,
  scheduleFlushStreamCard,
  sealAllThinking,
  sealRunningTools,
} from "./stream-card"

export interface LlmLaunchOptions {
  sessionKey: string
  chatType: ChatType
  meta?: LaunchMeta
  workspaceDir: string
  resource: AgentResource
  channelId?: string
  model?: string
  modelParams?: string
  useMainWorkspace?: boolean
  /** 主用户私聊：协议内嵌 admin 段 */
  includeAdmin?: boolean
  /** 其他人的受限会话（访客档）：关掉本机工具、只挂点名的用户 MCP、只列点名的 Skill；缺省 = 不受限 */
  visitor?: VisitorLimits
  digitalIdentityOverride?: string
  senderOpenId?: string
  chatName?: string
  taskMessage?: string
  historyTurns?: TranscriptTurn[]
  notifySessionKey?: string
  keepSession?: boolean
  persistentPoll?: boolean
  pendingMessageIds?: string[]
  /** 切供应商搬运：清本家文件后全新起（旧家在导出时已留档） */
  newSession?: boolean
}

interface LlmSession extends PollPhaseHost {
  channelId?: string
  resource: AgentResource
  model: Model<Api>
  piSession: AgentSession
  startedAt: number
  lastActivityAt: number
  chatType: ChatType
  chatName?: string
  senderOpenId?: string
  persistentPoll: boolean
  keepSession: boolean
  channelModel: string
  channelModelParams: string
  /** 会话有效推理档（覆盖优先，其次模型默认；off=不推理） */
  thinkingLevel: ThinkingLevel
  abort: AbortController
  runPromise: Promise<void>
  /** 已成功跑完 worker 回合的 messageId：黑洞重投时跳过重复处理 */
  processedMessageIds: Set<string>
  piUnsubscribe: (() => void) | null
  /** 流式日志聚合：连续同类型(thinking/text)增量合并成一条打印 */
  logAgg: { kind: "thinking" | "text" | null; buf: string }
}

export type LlmWorkerSession = LlmSession

const llmSessions = new Map<string, LlmSession>()
const pendingLaunches = new Set<string>()
/** 会话键 → 最近一次落日志的 system prompt 哈希；worker 退出后仍保留，重新拉起时才能判断有没有变（见 logSystemPromptIfChanged） */
const loggedSystemPromptHashes = new Map<string, string>()
let idleHandler: ((sessionKey: string) => void) | null = null

const llmFailStreak = new Map<string, {
  count: number
  lastFailAt: number
  /** 最近一次失败的类别：决定要不要退避（见 failureBackoffMs） */
  kind: AgentFailureKind
}>()
const lastFailLogSignature = new Map<string, string>()
const FAIL_LOG_FOLD_EVERY = 10

export function setLlmIdleHandler(fn: (sessionKey: string) => void): void {
  idleHandler = fn
}

export function clearLlmFailStreak(sessionKey: string): void {
  llmFailStreak.delete(sessionKey)
  lastFailLogSignature.delete(sessionKey)
  clearFailureNotices(sessionKey)
}

export function clearAllLlmFailStreaks(): void {
  llmFailStreak.clear()
  lastFailLogSignature.clear()
  clearAllFailureNotices()
}

export function llmFailCooldownRemaining(sessionKey: string): number {
  const st = llmFailStreak.get(sessionKey)
  if (!st) return 0
  return Math.max(0, st.lastFailAt + failureBackoffMs(st.kind, st.count) - Date.now())
}

function shouldLogRepeatedFailure(sessionKey: string, errorDetail: string | undefined, count: number): boolean {
  const signature = (errorDetail || "unknown").slice(0, 200)
  const repeated = lastFailLogSignature.get(sessionKey) === signature
  lastFailLogSignature.set(sessionKey, signature)
  return !repeated || count % FAIL_LOG_FOLD_EVERY === 0
}

function scheduleLlmIdle(
  sessionKey: string,
  errored: boolean,
  opts?: { kind?: AgentFailureKind; silent?: boolean },
): void {
  if (errored) {
    const st = llmFailStreak.get(sessionKey) ?? { count: 0, lastFailAt: 0, kind: "other" }
    const now = Date.now()
    st.count = nextFailCount(st.count, st.lastFailAt, now)
    st.lastFailAt = now
    st.kind = opts?.kind ?? "other"
    llmFailStreak.set(sessionKey, st)
    if (!opts?.silent) {
      const waitMs = llmFailCooldownRemaining(sessionKey)
      pushUiLog("LLM", st.count > 8 ? "ERROR" : "WARN",
        `[${sessionKey}] 异常结束×${st.count}，${waitMs > 0 ? `${Math.round(waitMs / 1000)}s 后重试` : "立即重试"}`)
    }
  } else {
    const prev = llmFailStreak.get(sessionKey)
    clearLlmFailStreak(sessionKey)
    if (prev && prev.count >= 2) {
      pushUiLog("LLM", "INFO", `[${sessionKey}] 已恢复（曾连续失败 ${prev.count} 次）`)
    }
  }
  idleHandler?.(sessionKey)
}

function broadcastLlmSessionStatus(): void {
  const list = [...llmSessions.values()].map((s) => ({
    sessionKey: s.sessionKey,
    pid: 0,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    chatType: s.chatType as string,
    workspaceDir: workspaceDirFromSessionKey(s.sessionKey),
    model: s.model.id,
    modelParams: s.channelModelParams,
    ...(s.resource.id ? { resourceId: s.resource.id } : {}),
  }))
  broadcastSessionStatus(list, "llm")
}

/** 模型解析唯一入口：会话 override/pending 恒优先于传入的 ref */
function resolveModelRef(
  sessionKey: string,
  ref: { model?: string; modelParams?: string; resourceId?: string },
): { modelId: string; modelParams: string } {
  initSessionModelStore(app.getPath("userData"))
  const trimmed = ref.model?.trim() ?? ""
  const usable = trimmed && trimmed !== "auto"
  const rid = ref.resourceId?.trim()
  const resolved = resolveModelForSession(sessionKey, usable
    ? { model: trimmed, modelParams: ref.modelParams ?? "", ...(rid ? { resourceId: rid } : {}) }
    : { model: "", modelParams: "", ...(rid ? { resourceId: rid } : {}) })
  return { modelId: resolved.model, modelParams: resolved.modelParams ?? "" }
}

/** 通道当前配置的主模型（live 读 config，未配置返空） */
function channelModelRef(channelId?: string, resourceId?: string): { model: string; modelParams: string } {
  if (!channelId) return { model: "", modelParams: "" }
  const channel = getChannel(channelId)
  // 通道已换绑其它 Agent：它的模型属于另一个引擎，不能拿过来喂本 worker
  if (resourceId && channel?.agentResourceId && channel.agentResourceId !== resourceId) {
    return { model: "", modelParams: "" }
  }
  const resolved = resolveChannelModel(channel, "primary")
  return { model: resolved.model ?? "", modelParams: resolved.modelParams ?? "" }
}

/** 通道/会话有效资源已不是本会话 worker 所用资源：旧引擎必须让路，新消息由新引擎重新拉起 */
export function channelResourceSwitched(channelId: string | undefined, resourceId: string, sessionKey?: string): boolean {
  if (!channelId) return false
  const bound = getChannel(channelId)?.agentResourceId
  if (!bound) return false
  let expected = bound
  if (sessionKey) {
    try {
      initSessionResourceStore(app.getPath("userData"))
      expected = resolveResourceForSession(sessionKey, bound) ?? bound
    } catch { /* store 未就绪时沿用通道默认 */ }
  }
  return expected !== resourceId
}

function resolveLlmModelRef(opts: LlmLaunchOptions): { modelId: string; modelParams: string } {
  const rid = opts.resource?.id
  const ref = opts.model?.trim() && opts.model.trim() !== "auto"
    ? { model: opts.model, modelParams: opts.modelParams, ...(rid ? { resourceId: rid } : {}) }
    : channelModelRef(opts.channelId, rid)
  return resolveModelRef(opts.sessionKey, { ...ref, ...(rid ? { resourceId: rid } : {}) })
}

async function refreshLlmModel(session: LlmSession): Promise<void> {
  // 资源对象每回合从配置重取：设置里改协议/默认模型不用重启会话就生效
  const resource = getConfig().agentResources?.find((r) => r.id === session.resource.id) ?? session.resource
  session.resource = resource
  const live = channelModelRef(session.channelId, resource.id)
  const { modelId } = resolveModelRef(session.sessionKey, live.model
    ? { ...live, resourceId: resource.id }
    : { model: session.channelModel, modelParams: session.channelModelParams, resourceId: resource.id })
  const llmModel = resolveLlmModel(resource, modelId)
  if (!llmModel || llmModel.id === session.model.id) return
  session.model = llmModel
  await session.piSession.setModel(llmModel)
  // setModel 会按 Pi 的全局默认重设推理档，这里改回会话自己的档；页脚用 Pi 实际生效的档（不支持的档会被降）
  session.piSession.setThinkingLevel(thinkingLevelFor(session.sessionKey, llmModel.reasoning))
  session.thinkingLevel = session.piSession.thinkingLevel
  session.modelLabel = llmModelLabel(llmModel, session.thinkingLevel)
}

function formatLlmError(e: unknown, agentErr?: string): string {
  if (agentErr?.trim()) return agentErr.trim()
  if (e instanceof Error) return e.message
  return String(e)
}

async function notifySessionLaunched(sessionKey: string, resumed: boolean, modelLabel?: string): Promise<void> {
  await notifyDaemonSessionLaunched(sessionKey, { resumed, runtime: "llm", modelLabel })
}

function toolSummaryFromArgs(args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const rec = args as Record<string, unknown>
  for (const key of ["command", "path", "text", "tool", "toolName", "tool_name", "query"]) {
    const v = rec[key]
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 120)
  }
  const nested = rec.args
  if (nested && typeof nested === "object") return toolSummaryFromArgs(nested)
  return ""
}

const STARTUP_NOTIFY_TEXT = "正在启动Agent，请稍等..."
const LOG_FLUSH_LEN = 400

function isStartupNotifyDelta(delta: string): boolean {
  const t = delta.trim()
  return t === STARTUP_NOTIFY_TEXT || t.includes(STARTUP_NOTIFY_TEXT)
}

function flushLlmLog(session: LlmSession): void {
  const agg = session.logAgg
  const text = agg.buf.trim()
  if (agg.kind && text) {
    if (agg.kind === "thinking") {
      pushUiLog("LLM", "DEBUG", `[${session.sessionKey}] [thinking] ${text}`)
    } else {
      pushUiLog("LLM", "INFO", `[${session.sessionKey}] [text] ${text}`)
    }
  }
  agg.kind = null
  agg.buf = ""
}

function appendLlmLog(session: LlmSession, kind: "thinking" | "text", delta: string): void {
  const agg = session.logAgg
  if (agg.kind && agg.kind !== kind) flushLlmLog(session)
  agg.kind = kind
  agg.buf += delta
  if (agg.buf.length >= LOG_FLUSH_LEN) flushLlmLog(session)
}

/** 用户可见阶段结束：assistant 正常收束且不再调用工具；部分网关带 toolCall 时也返回 finish_reason=stop，不能只看 stopReason */
function isAssistantVisibleComplete(message: AgentMessage): boolean {
  return message.role === "assistant"
    && message.stopReason === "stop"
    && !message.content.some((block) => block.type === "toolCall")
}

/**
 * system prompt 全文落日志。Pi 的协议、规则、Skill 名单都在 system prompt 里（SDK 是拼进每轮 prompt，
 * 会被「worker 回合 Prompt」带出来），只打哈希没法核对内容。
 * 哈希按会话键记，不随 worker 退出丢失：新账本（首轮、搬运轮）总打，标「启动」；
 * 其余只在和上次不同时打，标「变更」（扩展 before_agent_start 改写、规则或 Skill 名单变化）；
 * 本进程没打过这个会话（应用刚重启）打一次，标「恢复」。
 * 展示层靠 "System Prompt:" 前缀识别并跳过 sessionKey 缩写（见 shared/log-format.ts）。
 */
function logSystemPromptIfChanged(session: LlmSession, newLedger = false): void {
  const text = session.piSession.systemPrompt ?? ""
  const hash = hashSystemPrompt(text)
  const last = loggedSystemPromptHashes.get(session.sessionKey)
  loggedSystemPromptHashes.set(session.sessionKey, hash)
  if (!newLedger && last === hash) return
  const why = newLedger ? "启动" : last === undefined ? "恢复" : "变更"
  pushUiLog("LLM", "INFO", `[${session.sessionKey}] ${why} System Prompt: hash=${hash} · ${text.length} chars\n${text}`)
}

function handlePiSessionEvent(session: LlmSession, event: AgentSessionEvent): void {
  session.lastActivityAt = Date.now()
  const stream = session.streamAgg

  // 回合开头：此刻 Pi 已把本回合要用的 system prompt 定下来（扩展钩子改写发生在这之前）
  if (event.type === "agent_start") {
    logSystemPromptIfChanged(session)
    return
  }

  if (event.type === "message_update") {
    const ev = event.assistantMessageEvent
    if (ev.type === "thinking_delta" && ev.delta) {
      if (isStartupNotifyDelta(ev.delta)) return
      appendLlmLog(session, "thinking", ev.delta)
      if (stream && !stream.finished && !isStreamSilenced(session)) {
        enqueueThinking(stream, ev.delta)
        scheduleFlushStreamCard(session, true)
      }
    } else if (ev.type === "text_delta" && ev.delta) {
      if (isStartupNotifyDelta(ev.delta)) return
      appendLlmLog(session, "text", ev.delta)
      if (stream && !stream.finished && !isStreamSilenced(session)) {
        stream.gateOpen = true
        enqueueReply(stream, ev.delta)
        scheduleFlushStreamCard(session, true)
      }
    }
    return
  }

  if (event.type === "tool_execution_start") {
    flushLlmLog(session)
    const summary = toolSummaryFromArgs(event.args)
    pushUiLog("LLM", "INFO", `[${session.sessionKey}] [tool] ${event.toolName}: running${summary ? ` · ${summary}` : ""}`)
    if (!stream || stream.finished || isToolStreamSilenced(session)) return
    stream.gateOpen = true
    enqueueTool(stream, {
      call_id: event.toolCallId,
      name: event.toolName,
      args: event.args,
      status: "running",
    }, summary)
    scheduleFlushStreamCard(session, true)
    return
  }

  if (event.type === "tool_execution_end") {
    flushLlmLog(session)
    const summary = typeof event.result === "string" ? event.result.slice(0, 120) : toolSummaryFromArgs(event.result)
    pushUiLog("LLM", "INFO", `[${session.sessionKey}] [tool] ${event.toolName}: ${event.isError ? "error" : "completed"}${summary ? ` · ${summary}` : ""}`)
    if (!stream || stream.finished || isToolStreamSilenced(session)) return
    enqueueTool(stream, {
      call_id: event.toolCallId,
      name: event.toolName,
      status: event.isError ? "error" : "completed",
    }, summary)
    scheduleFlushStreamCard(session)
    return
  }

  if (event.type === "message_end") {
    // 供应商随响应报的用量：累加进会话记录，界面输入框下方展示
    const usage = (event.message as { usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; reasoning?: number } }).usage
    if (usage && (usage.input ?? 0) + (usage.output ?? 0) > 0) {
      recordLlmSessionUsage(session.sessionKey, {
        input: usage.input ?? 0,
        output: usage.output ?? 0,
        cacheRead: usage.cacheRead ?? 0,
        cacheWrite: usage.cacheWrite ?? 0,
        reasoning: usage.reasoning,
      })
    }
    flushLlmLog(session)
    if (isAssistantVisibleComplete(event.message)) {
      void sealLlmStream(session)
    }
    return
  }

  if (event.type === "agent_end") {
    flushLlmLog(session)
    if (!stream || stream.finished) return
    sealAllThinking(stream)
    sealRunningTools(stream)
    stream.dirty = true
    scheduleFlushStreamCard(session, true)
  }
}

function openStreamForTurn(session: LlmSession): void {
  // Worker 用 fetch poll，SSE poll-phase 可能晚于本回合；先本地开门，避免 text_delta 被静默
  session.pollPhase.blocking = false
  session.pollPhase.nonBlocking = false
  if (shouldUseFeishuStreamAgg(session.sessionKey, session.chatType)) {
    if (!session.streamAgg || session.streamAgg.finished) {
      session.streamAgg = newStreamAgg(true)
    } else {
      session.streamAgg.gateOpen = true
    }
  }
}

function beginLlmTurn(session: LlmSession): void {
  endStreamRound(session)
  if (session.streamAgg) session.streamAgg.gateOpen = true
}

/**
 * interrupted：会话被摘除时卡片仍未收口，说明回合没跑完，页脚标注「已中断」（对齐 SDK 的 sealStreamCardForStop）。
 * 正常回合结束时 agg 早已 finished，不会走到 flush，所以不会误标。
 */
async function sealLlmStream(session: LlmSession, opts?: { interrupted?: boolean }): Promise<void> {
  flushLlmLog(session)
  const agg = session.streamAgg
  if (!agg) return
  // 收尾路径（unregister/finally）必须有界：hang 在此会连带僵死 session 摘除
  await Promise.race([
    (async () => {
      if (!agg.finished) {
        sealAllThinking(agg)
        sealRunningTools(agg)
        await flushStreamCard(session, true, opts)
      }
      await agg.inflight.catch(() => undefined)
    })(),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error("sealLlmStream 超时")), 15000)),
  ]).catch((e: unknown) => {
    pushUiLog("LLM", "WARN", `[${session.sessionKey}] 收尾超时跳过: ${e instanceof Error ? e.message : String(e)}`)
  })
}

export async function executeLlmPiTurn(
  session: LlmSession,
  prompt: string,
): Promise<{ ok: boolean; error?: string; replyText?: string; empty?: boolean; fatal?: boolean }> {
  // 不建流、不消耗这批消息：这批任务交回给新引擎重新拉起
  if (channelResourceSwitched(session.channelId, session.resource.id, session.sessionKey)) {
    return { ok: false, error: "通道已换 Agent 资源，本会话改用新引擎重新拉起", fatal: true }
  }
  openStreamForTurn(session)
  return runPiAgentTurn(session, prompt)
}

export function registerLlmSession(session: LlmSession): void {
  llmSessions.set(session.sessionKey, session)
  broadcastLlmSessionStatus()
}

export async function unregisterLlmSession(session: LlmSession): Promise<void> {
  session.piUnsubscribe?.()
  session.piUnsubscribe = null
  await sealLlmStream(session, { interrupted: true })

  llmSessions.delete(session.sessionKey)
  broadcastLlmSessionStatus()
  await session.piSession.abort().catch(() => undefined)
  session.piSession.dispose()
}

export function onLlmWorkerFinished(
  sessionKey: string,
  errored: boolean,
  opts?: { kind?: AgentFailureKind; errorDetail?: string; replyToMessageId?: string },
): void {
  if (errored) {
    const kind = opts?.kind ?? "other"
    scheduleLlmIdle(sessionKey, true, { kind, silent: true })
    const st = llmFailStreak.get(sessionKey)
    const waitMs = llmFailCooldownRemaining(sessionKey)
    const retryTip = waitMs > 0 ? `→ ${Math.round(waitMs / 1000)}s 后重试` : "→ 立即重试"
    if (shouldLogRepeatedFailure(sessionKey, opts?.errorDetail, st?.count ?? 1)) {
      pushUiLog("LLM", (st?.count ?? 0) > 8 ? "ERROR" : "WARN",
        `[${sessionKey}] worker 异常结束×${st?.count ?? 1} ${retryTip} | ${opts?.errorDetail || "unknown"}`)
    }
    broadcastLog(`[LLM] 会话 ${sessionKey} worker 异常: ${opts?.errorDetail}`, "ERROR")
    void reportAgentFailure(sessionKey, {
      kind,
      detail: opts?.errorDetail,
      retry: "auto",
      replyToMessageId: opts?.replyToMessageId,
    })
  } else {
    pushUiLog("LLM", "INFO", `[${sessionKey}] worker 已退出`)
    scheduleLlmIdle(sessionKey, false)
  }
}

function extractAssistantTextSince(piSession: AgentSession, fromIndex: number): string {
  const parts: string[] = []
  for (const msg of piSession.messages.slice(fromIndex)) {
    if (msg.role !== "assistant") continue
    const content = msg.content as unknown
    if (typeof content === "string" && content.trim()) {
      parts.push(content.trim())
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== "object") continue
      const b = block as { type?: string; text?: string }
      if (b.type === "text" && b.text?.trim()) parts.push(b.text.trim())
    }
  }
  return parts.join("\n\n").trim()
}

async function runPiAgentTurn(session: LlmSession, prompt: string): Promise<{ ok: boolean; error?: string; replyText?: string; empty?: boolean }> {
  beginLlmTurn(session)
  await refreshLlmModel(session)
  session.lastActivityAt = Date.now()
  // 网关 4xx/5xx 只看这行：协议与端点以实际交给 Pi 的 Model 为准，不靠配置推猜
  const modelRef = `${session.model.id} · ${session.model.api} · ${session.model.baseUrl ?? "provider 默认"}${session.model.reasoning ? " · reasoning" : ""}`
  pushUiLog("LLM", "INFO", `[${session.sessionKey}] 本回合模型: ${modelRef}`)
  // 与 SDK 引擎同口径：把交给 Pi 的这一轮 prompt 原样打出来（发送前打，网关卡住/报错时也能看到发了什么）
  pushUiLog("LLM", "INFO", `[${session.sessionKey}] worker 回合 Prompt:\n${prompt}`)
  const msgBefore = session.piSession.messages.length
  let result: { ok: boolean; error?: string }
  // 收口日志与下一次挂 poll 之间能差到分钟级：先孨清这三个 await 各占多少

  const turnT0 = Date.now()
  let tIdle = turnT0
  let tSeal = turnT0
  try {
    await session.piSession.prompt(prompt)
    tIdle = Date.now()
    await session.piSession.agent.waitForIdle()
    tSeal = Date.now()
    const agentErr = session.piSession.state.errorMessage?.trim()
    result = agentErr ? { ok: false, error: agentErr } : { ok: true }
  } catch (e: unknown) {
    result = { ok: false, error: formatLlmError(e, session.piSession.state.errorMessage) }
  }
  // 回合终结就必须收口（失败也算终结），卡片不能挂在“思考中”等 worker 退出才收
  await sealLlmStream(session)
  pushUiLog(
    "LLM",
    "INFO",
    `[${session.sessionKey}] 回合耗时 prompt=${Math.round((tIdle - turnT0) / 100) / 10}s waitForIdle=${Math.round((tSeal - tIdle) / 100) / 10}s seal=${Math.round((Date.now() - tSeal) / 100) / 10}s`,
  )
  if (!result.ok) return { ...result, error: `${result.error}（${modelRef}）` }
  if (!isFeishuStreamEnabled(session.sessionKey)) {
    // 卡已建（ensure/update 拿到过 cardId）：正文随卡片走，不再 plain 重发，否则双发
    if (session.streamAgg?.cardId) return { ok: true }
    const replyText = extractAssistantTextSince(session.piSession, msgBefore)
    if (!replyText.trim()) return { ok: true, empty: true }
    return { ok: true, replyText }
  }
  // 流式通道：未建卡 = 零出站（ensure 要求非空 payload），Daemon 会判黑洞，必须显式标空
  const agg = session.streamAgg
  if (!agg || (!agg.ensured && !agg.cardId && isPayloadEmpty(buildStreamPayload(agg, session.sessionKey), session.sessionKey))) {
    return { ok: true, empty: true }
  }
  return { ok: true }
}

export function isLlmSessionRunning(sessionKey: string): boolean {
  if (llmSessions.has(sessionKey) || pendingLaunches.has(sessionKey)) return true
  try {
    const { isLlmWorkerActive } = require("./llm-session-worker.js") as typeof import("./llm-session-worker.js")
    return isLlmWorkerActive(sessionKey)
  } catch {
    return false
  }
}

export function hasPersistedLlmSession(sessionKey: string): boolean {
  return hasPersistedPiSession(sessionKey)
}

export function resetLlmSessionContext(sessionKey: string): void {
  clearPiSession(sessionKey)
  forgetPiResumable(sessionKey)
}

/** 搬运用导出：镜像优先（双引擎统一源），老账本回填；取不到返回 [] */
export async function exportLlmTranscript(sessionKey: string): Promise<TranscriptTurn[]> {
  try {
    const mirror = readMirrorTurns(sessionKey)
    if (mirror.length > 0) {
      let legacy: TranscriptTurn[] = []
      try { legacy = readPiSessionTurns(sessionKey) } catch { /* 仅镜像 */ }
      return takeLastTurns(mergeLegacyTurns(legacy, mirror))
    }
  } catch { /* 旧路径 */ }
  try {
    const live = llmSessions.get(sessionKey)
    if (live) {
      const turns = turnsFromPiMessages((live.piSession.messages ?? []) as unknown as Parameters<typeof turnsFromPiMessages>[0])
      if (turns.length > 0) return takeLastTurns(turns)
    }
  } catch { /* 落盘兜底 */ }
  try {
    return takeLastTurns(readPiSessionTurns(sessionKey))
  } catch { return [] }
}

export function handleLlmPollPhaseEvent(
  sessionKey: string,
  phase: "start" | "end",
  payload: PollPhaseEventPayload,
): void {
  const session = llmSessions.get(sessionKey)
  if (!session) return
  if (phase === "end" && payload.messageIds?.length) {
    void import("./llm-session-worker.js").then(({ getLlmWorkerPhase }) => {
      if (getLlmWorkerPhase(sessionKey) !== "processing") {
        handleStreamPollPhaseEvent(session, phase, payload)
        return
      }
      session.pollPhase.blocking = false
      session.pollPhase.nonBlocking = false
      if (session.streamAgg && !session.streamAgg.finished) session.streamAgg.gateOpen = true
    }).catch(() => handleStreamPollPhaseEvent(session, phase, payload))
    return
  }
  handleStreamPollPhaseEvent(session, phase, payload)
}

export async function stopLlmSession(sessionKey: string): Promise<void> {
  pendingLaunches.delete(sessionKey)
  const { stopLlmWorker, isLlmWorkerActive } = await import("./llm-session-worker.js")
  if (isLlmWorkerActive(sessionKey)) {
    await stopLlmWorker(sessionKey)
    // 连带摘除 session：否则下次 launch 因 llmSessions 命中而静默 ok:true，worker 却已死（停止键竞态）
    llmSessions.delete(sessionKey)
    broadcastLlmSessionStatus()
    pushUiLog("LLM", "INFO", `[${sessionKey}] 已停止（含残留会话摘除）`)
    return
  }
  const s = llmSessions.get(sessionKey)
  if (!s) return
  llmSessions.delete(sessionKey)
  broadcastLlmSessionStatus()
  s.abort.abort()
  s.piUnsubscribe?.()
  s.piUnsubscribe = null
  await sealLlmStream(s, { interrupted: true })
  await s.piSession.abort().catch(() => undefined)
  s.piSession.dispose()
  await Promise.race([
    s.runPromise.catch(() => undefined),
    new Promise<void>((r) => setTimeout(r, 3000)),
  ])
}

export async function stopAllLlmSessions(): Promise<void> {
  pendingLaunches.clear()
  const { stopAllLlmWorkers } = await import("./llm-session-worker.js")
  await stopAllLlmWorkers()
  for (const key of [...llmSessions.keys()]) {
    const s = llmSessions.get(key)
    if (!s) continue
    llmSessions.delete(key)
    s.abort.abort()
    s.piUnsubscribe?.()
    await sealLlmStream(s, { interrupted: true }).catch(() => undefined)
    await s.piSession.abort().catch(() => undefined)
    s.piSession.dispose()
  }
  broadcastLlmSessionStatus()
}

export function getLlmSessionCount(): number {
  return llmSessions.size
}

export function getLlmSessionList() {
  let workerPhase: ((sk: string) => import("./llm-session-worker.js").LlmWorkerPhase | null) | undefined
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    workerPhase = require("./llm-session-worker.js").getLlmWorkerPhase
  } catch { /* worker 未加载 */ }
  return [...llmSessions.values()].map((s) => ({
    sessionKey: s.sessionKey,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    chatType: s.chatType,
    chatName: s.chatName,
    senderOpenId: s.senderOpenId,
    workspaceDir: workspaceDirFromSessionKey(s.sessionKey),
    model: s.model.id,
    modelParams: s.channelModelParams,
    resourceId: s.resource.id,
    workerPhase: workerPhase?.(s.sessionKey) ?? undefined,
  }))
}

/** 会话有效推理档（覆盖优先，其次模型默认；store 未就绪按默认） */
export function thinkingLevelFor(sessionKey: string, modelReasoning?: boolean): ThinkingLevel {
  try {
    initSessionThinkingStore(app.getPath("userData"))
    return resolveThinkingLevel(sessionKey, modelReasoning)
  } catch {
    return defaultThinkingLevel(modelReasoning)
  }
}

/**
 * 某模型在某供应商下可用的推理档：目录有 effort 信息按其裁决（baseUrl 定 provider）；
 * 目录明确说不支持推理（reasoning=false）返回空数组；完全未知回退全量档
 *（自定义网关的生面孔模型本地无目录信息，不能凭空判定它不会推理）。
 */
export function llmThinkingLevelsFor(resource: AgentResource, modelId: string): ThinkingLevel[] {
  const meta = lookupCatalogModel(modelId, resource.baseUrl) ?? lookupCatalogModel(modelId)
  const known = mapEffortLevels(meta?.reasoningLevels)
  if (known) return known
  if (meta?.reasoning === false) return []
  if (!meta && lookupPiModel(modelId)?.reasoning === false) return []
  return [...THINKING_LEVELS]
}

/** 会话在某供应商某模型下的有效推理档（会话覆盖优先，其次模型默认）；非 LLM 供应商没有会话级推理档，返回 undefined */
export function sessionThinkingLevelFor(
  resource: AgentResource | undefined,
  modelId: string | undefined,
  sessionKey: string,
): ThinkingLevel | undefined {
  if (!resource || !modelId?.trim() || !isLlmResource(resource)) return undefined
  return thinkingLevelFor(sessionKey, resolveLlmModel(resource, modelId)?.reasoning)
}

/** /m effort 列表项：目录有 effort 信息按其裁决（baseUrl 定 provider），未知回退全量档 */
export function llmEffortOptions(resource: AgentResource, modelId: string, sessionKey: string): {
  options: { id: string; label: string; params: string; current: boolean }[]
  current: ThinkingLevel
  levels: ThinkingLevel[]
} {
  const model = resolveLlmModel(resource, modelId)
  const current = thinkingLevelFor(sessionKey, model?.reasoning)
  const levels = llmThinkingLevelsFor(resource, modelId)
  // 历史覆盖的档位若不在本轮列表里，补上以免 current 无处可标
  const full = levels.includes(current) ? levels : [current, ...levels]
  const options = full.map((level) => ({
    id: modelId,
    label: level === "off" ? `${modelId}（不推理）` : `${modelId} · ${level}`,
    params: "",
    current: level === current,
  }))
  return { options, current, levels: full }
}

/** 卡片页脚用模型名：开推理时带档位，off 保持原样 */
export function llmModelLabel(model: { id: string; name?: string }, level: ThinkingLevel): string {
  const base = model.name?.trim() || model.id
  return level === "off" ? base : `${base} · ${level}`
}

/** 切推理档：写覆盖 + 停止当前 Agent（如下条懒拉起），与切模型同语义 */
export async function switchLlmSessionReasoning(
  sessionKey: string,
  level: ThinkingLevel,
): Promise<{ ok: boolean; deferred?: boolean; error?: string }> {
  try {
    initSessionThinkingStore(app.getPath("userData"))
  } catch { /* store 未就绪则只记内存 */ }
  setSessionThinking(sessionKey, level)
  const live = llmSessions.get(sessionKey)
  if (live) {
    live.thinkingLevel = level
    live.modelLabel = llmModelLabel(live.model, level)
    pushUiLog("LLM", "INFO", `[${sessionKey}] 换推理档 → ${level}，停止当前 Agent`)
    await stopLlmSession(sessionKey)
  } else {
    pushUiLog("LLM", "INFO", `[${sessionKey}] 已记下推理档 ${level}`)
  }
  return { ok: true, deferred: true }
}

export async function switchLlmSessionModel(
  sessionKey: string,
  model: string,
  modelParams?: string,
  resourceId?: string,
): Promise<{ ok: boolean; deferred?: boolean; error?: string }> {
  const mid = model?.trim()
  if (!mid) return { ok: false, error: "model 不能为空" }
  initSessionModelStore(app.getPath("userData"))
  const params = modelParams ?? ""
  const live0 = llmSessions.get(sessionKey)
  const rid0 = resourceId?.trim() || live0?.resource.id
  setSessionOverride(sessionKey, { model: mid, modelParams: params, ...(rid0 ? { resourceId: rid0 } : {}) })
  recordModelUse(sessionKey, { model: mid, modelParams: params, ...(rid0 ? { resourceId: rid0 } : {}) })

  const live = llmSessions.get(sessionKey)
  if (live) {
    pushUiLog("LLM", "INFO", `[${sessionKey}] 换模 → ${mid}，停止当前 Agent`)
    await stopLlmSession(sessionKey)
  } else {
    pushUiLog("LLM", "INFO", `[${sessionKey}] 已记下模型 ${mid}`)
  }
  return { ok: true, deferred: true }
}

async function disposeOrphanPi(
  pi: AgentSession | undefined,
  unsub?: (() => void) | null,
): Promise<void> {
  try { unsub?.() } catch { /* ignore */ }
  if (!pi) return
  try { await pi.abort().catch(() => undefined) } catch { /* ignore */ }
  try { pi.dispose() } catch { /* ignore */ }
}

export async function launchLlmAgent(opts: LlmLaunchOptions): Promise<{ ok: boolean; error?: string }> {
  const { sessionKey, resource } = opts
  if (isLlmSessionRunning(sessionKey)) return { ok: true }

  pendingLaunches.add(sessionKey)
  let piSession: AgentSession | undefined
  let session: LlmSession | undefined
  try {
    const apiKey = llmApiKey(resource)
    if (!apiKey) return { ok: false, error: "未配置 API Key（设置 → Agent）" }

    syncMainProcessProxyEnv(getConfig())
    if (llmProxyConfigured()) {
      pushUiLog("LLM", "INFO", `[${sessionKey}] LLM 请求走 HTTP 代理`)
    }

    initSessionModelStore(app.getPath("userData"))
    const { initCarryoverStore } = await import("./carryover.js")
    initCarryoverStore(app.getPath("userData"))
    const { modelId, modelParams } = resolveLlmModelRef(opts)
    const model = resolveLlmModel(resource, modelId)
    if (!model) return { ok: false, error: "无法解析模型，请检查 Agent 配置或通道模型设置" }

    // 切供应商搬运：在新家 launch 时清 Pi 账本（LLM↔LLM 同账本不 newSession）
    if (opts.newSession) {
      clearPiSession(sessionKey)
      forgetPiResumable(sessionKey)
      pushUiLog("LLM", "INFO", `[${sessionKey}] 新家首次拉起（已清 Pi 账本）`)
    }

    const created = await createHarnessPiSession(opts, model, apiKey)
    piSession = created.session
    const resumed = created.resumed

    const storedStreamCardId = getPiStreamCardId(sessionKey)
    pushUiLog("LLM", "INFO", `[${sessionKey}] system prompt hash=${hashSystemPrompt(piSession.systemPrompt)} (${piSession.systemPrompt.length} chars)`)

    const promptCtx = {
      meta: opts.meta,
      sessionKey: opts.sessionKey,
      useMainWorkspace: opts.useMainWorkspace,
      notifySessionKey: opts.notifySessionKey,
      digitalIdentityOverride: opts.digitalIdentityOverride,
      taskMessage: opts.taskMessage,
      historyTurns: opts.historyTurns,
    }
    const persistentPoll = opts.keepSession !== false && (opts.persistentPoll ?? true)
    // 用 Pi 实际生效的档，不用设置值：模型不支持的档会被 Pi 降档，页脚要如实显示
    const wantedLevel = thinkingLevelFor(sessionKey, model.reasoning)
    const thinkingLevel: ThinkingLevel = piSession.thinkingLevel ?? wantedLevel
    if (thinkingLevel !== wantedLevel) {
      pushUiLog("LLM", "WARN", `[${sessionKey}] 推理档 ${wantedLevel} 不可用，实际用 ${thinkingLevel}（${model.id}）`)
    }

    pushUiLog("LLM", "INFO", `[${sessionKey}] ${resumed ? "恢复" : "启动"} Session Worker (persistentPoll=${persistentPoll})`)

    const abort = new AbortController()
    session = {
      sessionKey,
      channelId: opts.channelId,
      resource,
      model,
      piSession,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      chatType: opts.chatType,
      chatName: opts.chatName,
      senderOpenId: opts.senderOpenId,
      persistentPoll,
      keepSession: opts.keepSession ?? true,
      channelModel: modelId,
      channelModelParams: modelParams,
      thinkingLevel,
      modelLabel: llmModelLabel(model, thinkingLevel),
      abort,
      runPromise: Promise.resolve(),
      streamAgg: shouldUseFeishuStreamAgg(sessionKey, opts.chatType) ? newStreamAgg() : null,
      pollPhase: { blocking: false, nonBlocking: false },
      seenMessageIds: new Set((opts.pendingMessageIds ?? []).filter(Boolean)),
      processedMessageIds: new Set<string>(),
      piUnsubscribe: null,
      logAgg: { kind: null, buf: "" },
      patchStreamCardId: (cardId, patchOpts) => patchPiResumableStreamCard(sessionKey, cardId, patchOpts),
    }

    // pack/进程重启后 daemon 内存无卡，飞书旧流式卡仍在：Resume 前先收口孤儿卡
    if (resumed && storedStreamCardId && session.streamAgg) {
      pushUiLog("LLM", "INFO", `[${sessionKey}] Resume 收口孤儿流式卡 card=${storedStreamCardId}`)
      await postStreamCard(sessionKey, "finish", { segments: [] }, { cardId: storedStreamCardId })
      patchPiResumableStreamCard(sessionKey, undefined, { onlyIf: storedStreamCardId })
    }

    session.piUnsubscribe = piSession.subscribe((event) => handlePiSessionEvent(session!, event))
    await notifySessionLaunched(sessionKey, resumed, session.modelLabel)

    const { startLlmWorkerLoop, isLlmWorkerActive } = await import("./llm-session-worker.js")
    if (isLlmWorkerActive(sessionKey)) {
      pushUiLog("LLM", "INFO", `[${sessionKey}] worker 仍活跃，复用不重起`)
      await disposeOrphanPi(piSession, session.piUnsubscribe)
      session.piUnsubscribe = null
      return { ok: true }
    }

    logSystemPromptIfChanged(session, !resumed)
    registerLlmSession(session)
    session.runPromise = startLlmWorkerLoop(session, {
      persistentPoll,
      promptCtx,
      hostPrompt: { launched: created.hostPromptHash, current: () => buildPiHostPrompt(opts).hash },
      taskMessage: opts.taskMessage,
      historyTurns: opts.historyTurns,
      firstTurn: !resumed || !!(opts.pendingMessageIds?.length),
      withMemory: !resumed,
    })
    const history = piSession.messages.length
    broadcastLog(`[LLM] 会话 ${sessionKey} 已${resumed ? "恢复" : "启动"} worker (${llmProviderId(resource)} / ${model.id}, history=${history})`)
    try {
      recordModelUse(sessionKey, { model: model.id, modelParams, ...(resource.id ? { resourceId: resource.id } : {}) })
    } catch { /* 最近使用写入失败不阻断 */ }
    return { ok: true }
  } catch (e: unknown) {
    await disposeOrphanPi(piSession, session?.piUnsubscribe)
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: msg }
  } finally {
    pendingLaunches.delete(sessionKey)
  }
}

export async function verifyLlmResource(resource: AgentResource): Promise<{ ok: boolean; email?: string; error?: string }> {
  const apiKey = llmApiKey(resource)
  if (!apiKey) return { ok: false, error: "请填写 API Key" }
  let model = resolveLlmModel(resource)
  if (!model && resource.type === "llm-custom" && resource.baseUrl?.trim()) {
    try {
      const { listCustomGatewayModels } = await import("./llm-config.js")
      const remote = await listCustomGatewayModels(resource)
      const pick = remote[0]?.id
      if (pick) model = resolveLlmModel(resource, pick)
    } catch (e: unknown) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) }
    }
  }
  if (!model) return { ok: false, error: "无法解析模型，请检查 Base URL 与 API Key" }
  try {
    const res = await Promise.race([
      complete(model, {
        messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
      }, withLlmProxyOptions({ apiKey, maxTokens: 16 })),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("验证超时（30s）")), 30_000)),
    ])
    const block = res.content?.find((c: { type?: string }) => c.type === "text")
    const text = block && "text" in block ? String(block.text) : "ok"
    if (resource.type === "llm-custom") {
      const { listCustomGatewayModels } = await import("./llm-config.js")
      const remote = await listCustomGatewayModels(resource).catch(() => [])
      const hint = remote.length > 0 ? `${remote.length} 个模型` : text.slice(0, 40) || "已连接"
      return { ok: true, email: hint }
    }
    return { ok: true, email: text.slice(0, 40) || "已连接" }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

const COMPLETE_TIMEOUT_MS = 30_000
const COMPLETE_MAX_TOKENS = 256

/** 一次性文本补全：直接调模型，不建会话、不带工具；"auto"/空按资源默认模型 */
export async function completeLlmText(
  resource: AgentResource,
  modelId: string,
  prompt: string,
): Promise<{ ok: boolean; text?: string; error?: string }> {
  const apiKey = llmApiKey(resource)
  if (!apiKey) return { ok: false, error: "请填写 API Key" }
  const trimmed = modelId.trim()
  const model = resolveLlmModel(resource, trimmed && trimmed !== "auto" ? trimmed : undefined)
  if (!model) return { ok: false, error: "无法解析模型，请检查 Agent 配置或通道模型设置" }
  try {
    const res = await complete(
      model,
      { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
      withLlmProxyOptions({ apiKey, maxTokens: COMPLETE_MAX_TOKENS, signal: AbortSignal.timeout(COMPLETE_TIMEOUT_MS) }),
    )
    if (res.stopReason === "error") return { ok: false, error: res.errorMessage || "模型调用失败" }
    return { ok: true, text: res.content.map((c) => (c.type === "text" ? c.text : "")).join("") }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function listLlmModels(
  resource: AgentResource,
  currentModel?: string,
  _currentParams?: string,
): Promise<{ ok: boolean; models: { id: string; label: string; current?: boolean; thinkingLevels: ThinkingLevel[] }[]; error?: string }> {
  try {
    const { listLlmModelsForResource, listCustomGatewayModels, isLlmResource } = await import("./llm-config.js")
    if (!isLlmResource(resource)) return { ok: false, models: [], error: "非大模型资源" }
    const models = resource.type === "llm-custom"
      ? await listCustomGatewayModels(resource)
      : listLlmModelsForResource(resource)
    const out = models.map((m) => ({ ...m, current: m.id === currentModel, thinkingLevels: llmThinkingLevelsFor(resource, m.id) }))
    if (out.length === 0) return { ok: false, models: [], error: "暂无可用模型（请检查 Base URL 与 API Key）" }
    return { ok: true, models: out }
  } catch (e: unknown) {
    return { ok: false, models: [], error: e instanceof Error ? e.message : String(e) }
  }
}
