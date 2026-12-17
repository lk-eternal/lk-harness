/**
 * Antigravity 引擎核心：把本机 agy（`agy acp`，ACP over stdio）接成 LK Harness 的一个 Agent 引擎。
 *
 * 形态与 LLM 引擎一致（宿主驱动的 poll worker）：宿主 worker 自己轮询队列、拼好 prompt、
 * 交给 agy 跑一个回合、再把结果投递出去；会话本身（上下文、工具、MCP）在 agy 进程里。
 * 一会话一个 agy 进程（~200MB），回合间进程常驻，空闲久了由 worker 退出释放，下一条消息 session/resume 续上。
 *
 * 纯逻辑（权限闸、工具事件映射、失败分类、命令行解析）在 agy-acp-map.ts，协议在 acp-client.ts，
 * 建会话 / 恢复 / 重试在 agy-acp-session.ts；这里只管会话生命周期、流式卡和宿主集成。
 */

import { app } from "electron"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { notifySessionLaunched as notifyDaemonSessionLaunched } from "./daemon-client"
import { failureBackoffMs, nextFailCount, type AgentFailureKind } from "./agent-failure"
import { clearAllFailureNotices, clearFailureNotices, reportAgentFailure } from "./agent-failure-notice"
import { broadcastLog, pushUiLog, broadcastSessionStatus } from "./ui-logger"
import type { ChatType, LaunchMeta } from "./agent-session-types"
import type { AgentCredentialCheck, AgentResource } from "../src/shared/channel-types"
import { AGY_INSTALL_DOC_URL, workspaceDirFromSessionKey } from "../src/shared/channel-types"
import type { VisitorLimits } from "../src/shared/visitor-limits"
import { CLAW_MCP_KEY, buildSdkMcpServers, type HarnessMcpEndpoint } from "../src/shared/harness-mcp-store.js"
import { getChannel, resolveChannelModel, getConfig } from "./config-store"
import {
  resolveModelForSession,
  initSessionModelStore,
  setSessionOverride,
  recordModelUse,
} from "../src/shared/session-model-store.js"
import { initSessionResourceStore, resolveResourceForSession } from "../src/shared/session-resource-store.js"
import { takeLastTurns, readMirrorTurns } from "./carryover"
import type { TranscriptTurn } from "./agent-engine/types"
import { buildHostPrompt, resolveDaemonPortForPrompt, type HostPrompt } from "./prompt-assembler"
import { syncMainProcessProxyEnv } from "./agent-env"
import { agyModels, checkAgyResource, findAgyBinary, probeAgyAuth } from "./agy-cli"
import { installAgyCli, loginAgyCli, type AgyInstallResult, type AgyLoginResult } from "./agy-installer"
import { createProxyFetch } from "./llm-proxy"
import {
  agyAuthLabel, applyAgyAuthEnv, chunkText, classifyAgyFailure, decideAgyPermission, deniedFallbackText, isAgyInBandError, mapAgyToolUpdate,
  planAgyAuth, toAcpMcpServers, toolRefFromPermission,
  type AgyPermissionPolicy, type AgyToolMemory, type AgyToolRef,
} from "./agy-acp-map"
import { openAgySession } from "./agy-acp-session"
import type { AcpClient, AcpModelInfo, AcpPermissionRequest, AcpPromptResult, AcpUpdate } from "./acp-client"
import {
  forgetAgySession, getAgySessionId, getAgyStreamCardId, patchAgyStreamCard, setAgySessionId,
} from "./agy-resume-store"
import {
  getAgyWorkerPhase, isAgyWorkerActive, stopAgyWorker, stopAllAgyWorkers,
} from "./agy-worker-registry"
import {
  type PollPhaseEventPayload,
  type PollPhaseHost,
  applyTodoUpdate,
  buildStreamPayload,
  isPayloadEmpty,
  enqueueTool,
  enqueueThinking,
  enqueueReply,
  endStreamRound,
  flushStreamCard,
  handleStreamPollPhaseEvent,
  isFeishuStreamEnabled,
  isStreamSilenced,
  isToolStreamSilenced,
  newStreamAgg,
  postStreamCard,
  rotateStreamCard,
  scheduleFlushStreamCard,
  sealAllThinking,
  sealRunningTools,
  shouldUseFeishuStreamAgg,
} from "./stream-card"

const TAG = "AGY"

/** 一个 agy 进程约 200MB：同时在线的会话数封顶，免得一群人同时来把内存吃光 */
export const MAX_AGY_SESSIONS = 8

/** 回合里无任何动静（更新、权限请求）超过它才判超时；有活动则一直等 */
export const AGY_TURN_NO_ACTIVITY_MS = 30 * 60_000

/** 带内网络类失败（还没产生任何可见输出时）自动重试一次前的等待 */
const IN_BAND_RETRY_DELAY_MS = 2_000

export interface AgyLaunchOptions {
  sessionKey: string
  chatType: ChatType
  meta?: LaunchMeta
  workspaceDir: string
  resource: AgentResource
  channelId?: string
  model?: string
  modelParams?: string
  useMainWorkspace?: boolean
  includeAdmin?: boolean
  /** 访客档：权限闸默认拒绝 + 空沙箱目录；缺省 = 主人会话，全部放行 */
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
  /** 切供应商搬运：忘掉旧的 agy 会话，全新起 */
  newSession?: boolean
}

interface AgyTurnState {
  startedAt: number
  /** 本回合助手正文（不含带内失败文案） */
  text: string
  inBandError?: string
  /** 被权限闸拒绝的工具 */
  denied: AgyToolRef[]
  toolCalls: number
  cancelRequested: boolean
  /** 本回合并入的插话数（见 steerAgyTurn） */
  steered: number
  /** 插话时已收口的卡数：回合的输出分在几张卡上，最后一张卡为空不等于回合没有输出 */
  sealedCards: number
  /** 还没返回的插话 prompt。agy 的行为：回合进行中再发 session/prompt = 插话，上一个 prompt 立刻以 end_turn 返回，回合由最后一个 prompt 收尾 */
  steerInflight: Set<Promise<void>>
  steerError?: unknown
  /** 回合在收尾，不再接受插话：新消息要留给下一回合 */
  closing: boolean
  /** 有 prompt 以 cancelled 结束（插话之后被打断，cancelled 落在最后一个 prompt 上） */
  cancelled: boolean
}

export interface AgyTurnResult {
  ok: boolean
  error?: string
  replyText?: string
  /** 本回合助手正文（镜像用） */
  assistantText?: string
  empty?: boolean
  /** 通道已换 Agent 资源：这批消息不算已处理，由新引擎重新拉起 */
  fatal?: boolean
  /** 被软打断：不算失败，不发兜底 */
  cancelled?: boolean
  /** 回合已终结、长连接还能接着用 */
  resumable?: boolean
}

interface AgySession extends PollPhaseHost {
  channelId?: string
  resource: AgentResource
  client: AcpClient
  agySessionId: string
  cwd: string
  models: AcpModelInfo[]
  /** agy 里当前生效的模型 id */
  modelId: string
  startedAt: number
  lastActivityAt: number
  chatType: ChatType
  chatName?: string
  senderOpenId?: string
  persistentPoll: boolean
  keepSession: boolean
  channelModel: string
  channelModelParams: string
  policy: AgyPermissionPolicy
  abort: AbortController
  runPromise: Promise<void>
  processedMessageIds: Set<string>
  toolMemory: AgyToolMemory
  /** 每次工具调用上次记到日志的状态：同状态不重复记 */
  loggedToolStatus: Map<string, string>
  logAgg: { kind: "thinking" | "text" | null; buf: string }
  turn: AgyTurnState | null
  resumed: boolean
}

export type AgyWorkerSession = AgySession

const agySessions = new Map<string, AgySession>()
const pendingLaunches = new Set<string>()
const loggedHostPromptHashes = new Map<string, string>()
let idleHandler: ((sessionKey: string) => void) | null = null

const agyFailStreak = new Map<string, { count: number; lastFailAt: number; kind: AgentFailureKind }>()
const lastFailLogSignature = new Map<string, string>()
const FAIL_LOG_FOLD_EVERY = 10

// ── 小工具 ──────────────────────────────────────────

function userDataRoot(): string {
  return process.env.APP_DATA_DIR?.trim() || app.getPath("userData")
}

function log(level: "DEBUG" | "INFO" | "WARN" | "ERROR", sessionKey: string, message: string): void {
  pushUiLog(TAG, level, `[${sessionKey}] ${message}`)
}

export function setAgyIdleHandler(fn: (sessionKey: string) => void): void {
  idleHandler = fn
}

export function clearAgyFailStreak(sessionKey: string): void {
  agyFailStreak.delete(sessionKey)
  lastFailLogSignature.delete(sessionKey)
  clearFailureNotices(sessionKey)
}

export function clearAllAgyFailStreaks(): void {
  agyFailStreak.clear()
  lastFailLogSignature.clear()
  clearAllFailureNotices()
}

export function agyFailCooldownRemaining(sessionKey: string): number {
  const st = agyFailStreak.get(sessionKey)
  if (!st) return 0
  return Math.max(0, st.lastFailAt + failureBackoffMs(st.kind, st.count) - Date.now())
}

function shouldLogRepeatedFailure(sessionKey: string, errorDetail: string | undefined, count: number): boolean {
  const signature = (errorDetail || "unknown").slice(0, 200)
  const repeated = lastFailLogSignature.get(sessionKey) === signature
  lastFailLogSignature.set(sessionKey, signature)
  return !repeated || count % FAIL_LOG_FOLD_EVERY === 0
}

function scheduleAgyIdle(sessionKey: string, errored: boolean, opts?: { kind?: AgentFailureKind }): void {
  if (errored) {
    const st = agyFailStreak.get(sessionKey) ?? { count: 0, lastFailAt: 0, kind: "other" as AgentFailureKind }
    const now = Date.now()
    st.count = nextFailCount(st.count, st.lastFailAt, now)
    st.lastFailAt = now
    st.kind = opts?.kind ?? "other"
    agyFailStreak.set(sessionKey, st)
  } else {
    const prev = agyFailStreak.get(sessionKey)
    clearAgyFailStreak(sessionKey)
    if (prev && prev.count >= 2) log("INFO", sessionKey, `已恢复（曾连续失败 ${prev.count} 次）`)
  }
  idleHandler?.(sessionKey)
}

function broadcastAgySessionStatus(): void {
  const list = [...agySessions.values()].map((s) => ({
    sessionKey: s.sessionKey,
    pid: s.client.pid ?? 0,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    chatType: s.chatType as string,
    workspaceDir: workspaceDirFromSessionKey(s.sessionKey),
    model: s.modelId,
    modelParams: s.channelModelParams,
    ...(s.resource.id ? { resourceId: s.resource.id } : {}),
  }))
  broadcastSessionStatus(list, "agy")
}

/** 访客会话的空沙箱目录：agy 对工作区内写文件、联网搜索不弹权限，访客只能放在这里 */
export function agySandboxDir(sessionKey: string, root = userDataRoot()): string {
  const id = crypto.createHash("sha1").update(sessionKey).digest("hex").slice(0, 16)
  return path.join(root, "agy-sandbox", id)
}

function ensureSandbox(sessionKey: string): string {
  const dir = agySandboxDir(sessionKey)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function removeSandbox(sessionKey: string): void {
  try { fs.rmSync(agySandboxDir(sessionKey), { recursive: true, force: true }) } catch { /* ignore */ }
}

// ── 模型解析 ─────────────────────────────────────────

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
export function agyChannelResourceSwitched(channelId: string | undefined, resourceId: string, sessionKey?: string): boolean {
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

function resolveLaunchModelRef(opts: AgyLaunchOptions): { modelId: string; modelParams: string } {
  const rid = opts.resource.id
  const ref = opts.model?.trim() && opts.model.trim() !== "auto"
    ? { model: opts.model, modelParams: opts.modelParams }
    : channelModelRef(opts.channelId, rid)
  return resolveModelRef(opts.sessionKey, { ...ref, resourceId: rid })
}

function modelLabelOf(models: readonly AcpModelInfo[], id: string): string {
  return models.find((m) => m.modelId === id)?.name?.trim() || id
}

/** 每回合从配置重取模型：设置 / 通道里改了模型不用重启会话就生效 */
async function refreshAgyModel(session: AgySession): Promise<void> {
  const live = channelModelRef(session.channelId, session.resource.id)
  const { modelId } = resolveModelRef(session.sessionKey, live.model
    ? { ...live, resourceId: session.resource.id }
    : { model: session.channelModel, modelParams: session.channelModelParams, resourceId: session.resource.id })
  const wanted = session.models.find((m) => m.modelId === modelId)?.modelId
  if (!wanted || wanted === session.modelId) return
  try {
    await session.client.setModel(session.agySessionId, wanted)
    session.modelId = wanted
    session.modelLabel = modelLabelOf(session.models, wanted)
    broadcastAgySessionStatus()
  } catch (e: unknown) {
    log("WARN", session.sessionKey, `换模型失败，本回合沿用 ${session.modelId}：${e instanceof Error ? e.message : String(e)}`)
  }
}

// ── 宿主提示词与 MCP ───────────────────────────────────

export function buildAgyHostPrompt(opts: Pick<AgyLaunchOptions,
  "meta" | "sessionKey" | "useMainWorkspace" | "includeAdmin" | "visitor" | "digitalIdentityOverride" | "notifySessionKey" | "taskMessage">): HostPrompt {
  return buildHostPrompt({
    meta: opts.meta,
    sessionKey: opts.sessionKey,
    useMainWorkspace: opts.useMainWorkspace,
    includeAdmin: opts.includeAdmin,
    visitor: opts.visitor,
    digitalIdentityOverride: opts.digitalIdentityOverride,
    notifySessionKey: opts.notifySessionKey,
    taskMessage: opts.taskMessage,
  })
}

function buildAgyMcpServers(opts: AgyLaunchOptions) {
  const daemonPort = resolveDaemonPortForPrompt()
  const includeAdmin = opts.includeAdmin === true
  const includeProject = opts.sessionKey.includes("::project_")
  const endpoint: HarnessMcpEndpoint = opts.chatType === "task" ? "task" : opts.visitor ? "visitor" : "interactive"
  const raw = buildSdkMcpServers(daemonPort, includeAdmin, endpoint, includeProject, opts.sessionKey, opts.visitor?.mcpAllow)
  return toAcpMcpServers(raw)
}

export function buildAgyPolicy(visitor: VisitorLimits | undefined): AgyPermissionPolicy {
  if (!visitor) return { audience: "owner" }
  return { audience: "visitor", allowedMcpServers: [CLAW_MCP_KEY, ...visitor.mcpAllow], canRead: visitor.canRead }
}

function logHostPromptIfChanged(sessionKey: string, host: HostPrompt, newLedger: boolean): void {
  const last = loggedHostPromptHashes.get(sessionKey)
  loggedHostPromptHashes.set(sessionKey, host.hash)
  if (!newLedger && last === host.hash) return
  const why = newLedger ? "启动" : last === undefined ? "恢复" : "变更"
  log("INFO", sessionKey, `${why} System Prompt: hash=${host.hash} · ${host.text.length} chars\n${host.text}`)
}

// ── 流式输出 ─────────────────────────────────────────

const LOG_FLUSH_LEN = 400

function flushAgyLog(session: AgySession): void {
  const agg = session.logAgg
  const text = agg.buf.trim()
  if (agg.kind && text) {
    log(agg.kind === "thinking" ? "DEBUG" : "INFO", session.sessionKey, `[${agg.kind === "thinking" ? "thinking" : "text"}] ${text}`)
  }
  agg.kind = null
  agg.buf = ""
}

function appendAgyLog(session: AgySession, kind: "thinking" | "text", delta: string): void {
  const agg = session.logAgg
  if (agg.kind && agg.kind !== kind) flushAgyLog(session)
  agg.kind = kind
  agg.buf += delta
  if (agg.buf.length >= LOG_FLUSH_LEN) flushAgyLog(session)
}

function handleAgyUpdate(session: AgySession, u: AcpUpdate): void {
  session.lastActivityAt = Date.now()
  const stream = session.streamAgg
  const turn = session.turn

  switch (u.sessionUpdate) {
    case "agent_thought_chunk": {
      const text = chunkText(u)
      if (!text) return
      appendAgyLog(session, "thinking", text)
      if (stream && !stream.finished && !isStreamSilenced(session)) {
        enqueueThinking(stream, text)
        scheduleFlushStreamCard(session, true)
      }
      return
    }
    case "agent_message_chunk": {
      const text = chunkText(u)
      if (!text) return
      // agy 的账号 / 模型 / 额度失败是一段普通文字：不当正文展示，回合结束时按失败处理
      if (turn && isAgyInBandError(text)) {
        turn.inBandError = text.trim()
        log("WARN", session.sessionKey, `agy 带内失败：${turn.inBandError}`)
        return
      }
      appendAgyLog(session, "text", text)
      if (turn) turn.text += text
      if (stream && !stream.finished && !isStreamSilenced(session)) {
        stream.gateOpen = true
        enqueueReply(stream, text)
        scheduleFlushStreamCard(session, true)
      }
      return
    }
    case "tool_call":
    case "tool_call_update": {
      const ev = mapAgyToolUpdate(u, session.toolMemory)
      if (!ev || ev.hidden) return
      flushAgyLog(session)
      if (u.sessionUpdate === "tool_call" && turn) turn.toolCalls += 1
      if (session.loggedToolStatus.get(ev.callId) !== ev.status) {
        session.loggedToolStatus.set(ev.callId, ev.status)
        log("INFO", session.sessionKey, `[tool] ${ev.name}: ${ev.status}${ev.summary ? ` · ${ev.summary}` : ""}`)
      }
      if (!stream || stream.finished || isToolStreamSilenced(session)) return
      stream.gateOpen = true
      if (ev.todos) {
        applyTodoUpdate(session, stream, { todos: ev.todos })
      } else {
        enqueueTool(stream, { call_id: ev.callId, name: ev.name, args: ev.args, status: ev.status }, ev.summary)
      }
      scheduleFlushStreamCard(session, ev.status === "running")
      return
    }
    default:
      return
  }
}

/** 权限闸：agy 每次要许可的工具调用都过这里 */
function handleAgyPermission(session: AgySession, req: AcpPermissionRequest): "allow" | "deny" {
  session.lastActivityAt = Date.now()
  const tool = toolRefFromPermission(req)
  const decision = decideAgyPermission(tool, session.policy)
  if (decision.verdict === "deny") {
    session.turn?.denied.push(tool)
    log("WARN", session.sessionKey, `[perm] 拒绝 ${tool.name ?? "?"}：${decision.reason}`)
  }
  return decision.verdict
}

function openStreamForTurn(session: AgySession): void {
  // Worker 用 fetch poll，SSE poll-phase 可能晚于本回合；先本地开门，避免正文被静默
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

function beginAgyTurn(session: AgySession): void {
  endStreamRound(session)
  if (session.streamAgg) session.streamAgg.gateOpen = true
}

/** interrupted：会话被摘除时卡片仍未收口，说明回合没跑完，页脚标注「已中断」 */
async function sealAgyStream(session: AgySession, opts?: { interrupted?: boolean }): Promise<void> {
  flushAgyLog(session)
  const agg = session.streamAgg
  if (!agg) return
  // 收尾路径必须有界：hang 在此会连带僵死 session 摘除
  await Promise.race([
    (async () => {
      if (!agg.finished) {
        sealAllThinking(agg)
        sealRunningTools(agg)
        await flushStreamCard(session, true, opts)
      }
      await agg.inflight.catch(() => undefined)
    })(),
    new Promise<void>((_, reject) => setTimeout(() => reject(new Error("sealAgyStream 超时")), 15000)),
  ]).catch((e: unknown) => {
    log("WARN", session.sessionKey, `收尾超时跳过: ${e instanceof Error ? e.message : String(e)}`)
  })
}

// ── 回合 ─────────────────────────────────────────────

function formatAgyError(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export async function executeAgyTurn(session: AgySession, prompt: string): Promise<AgyTurnResult> {
  // 不建流、不消耗这批消息：这批任务交回给新引擎重新拉起
  if (agyChannelResourceSwitched(session.channelId, session.resource.id, session.sessionKey)) {
    return { ok: false, error: "通道已换 Agent 资源，本会话改用新引擎重新拉起", fatal: true }
  }
  openStreamForTurn(session)
  return runAgyTurn(session, prompt)
}

/** 一个 prompt 返回了：记用量，cancelled 记到回合上 */
function noteTurnPromptDone(session: AgySession, turn: AgyTurnState, r: AcpPromptResult): void {
  const u = r.usage
  if (u) {
    log("INFO", session.sessionKey, `回合用量 in=${u.inputTokens ?? 0} out=${u.outputTokens ?? 0} cached=${u.cachedReadTokens ?? 0} thought=${u.thoughtTokens ?? 0} · stop=${r.stopReason} · ${Math.round((Date.now() - turn.startedAt) / 100) / 10}s`)
  }
  if (r.stopReason === "cancelled") turn.cancelled = true
}

/**
 * 等所有插话 prompt 返回，然后封口（closing）。没有进行中的插话时同步返回，
 * 所以「检查为空 → 封口」之间不会插进 steerAgyTurn：封口之后的新消息一定走下一回合。
 */
async function settleSteers(turn: AgyTurnState): Promise<void> {
  while (turn.steerInflight.size > 0) await Promise.all([...turn.steerInflight])
  turn.closing = true
  if (turn.steerError !== undefined) throw turn.steerError
}

/**
 * 回合进行中插话：把新消息作为又一个 session/prompt 发给 agy，它会并入当前回合（实测：agy 在下一个推理步骤读到它；
 * 第一个 prompt 立刻以 end_turn 返回，回合由最后一个 prompt 收尾）。
 * 插话前已经流出的卡就此收口，之后的输出开新卡：聊天流里是「回复 → 插话 → 回复」，插话不会排在还没收口的回合卡之后。
 * 返回 false = 此刻不能插（没有回合在跑、回合已在收尾、已被打断、进程没了）：调用方要把这些消息留给下一回合。
 */
export function steerAgyTurn(session: AgySession, text: string): boolean {
  const turn = session.turn
  if (!turn || turn.closing || turn.cancelRequested || session.client.isClosed || session.abort.signal.aborted) return false
  turn.steered += 1
  if (rotateStreamCard(session)) turn.sealedCards += 1
  session.lastActivityAt = Date.now()
  log("INFO", session.sessionKey, `回合进行中收到新消息，作为插话并入当前回合（第 ${turn.steered} 条）:\n${text}`)
  const task: Promise<void> = session.client.prompt(session.agySessionId, text).then(
    (r) => noteTurnPromptDone(session, turn, r),
    (e: unknown) => { turn.steerError ??= e },
  ).then(() => { turn.steerInflight.delete(task) })
  turn.steerInflight.add(task)
  return true
}

/** 此刻能不能接受插话（worker 据此决定要不要去领新消息：不能插就别领，免得领了没处放） */
export function canSteerAgyTurn(session: AgySession): boolean {
  const turn = session.turn
  return !!turn && !turn.closing && !turn.cancelRequested && !session.client.isClosed && !session.abort.signal.aborted
}

async function runAgyTurn(session: AgySession, prompt: string): Promise<AgyTurnResult> {
  beginAgyTurn(session)
  await refreshAgyModel(session)
  session.lastActivityAt = Date.now()
  session.toolMemory.clear()
  session.loggedToolStatus.clear()
  log("INFO", session.sessionKey, `本回合模型: ${session.modelId} · agy 会话 ${session.agySessionId}`)
  log("INFO", session.sessionKey, `worker 回合 Prompt:\n${prompt}`)

  const turn: AgyTurnState = {
    startedAt: Date.now(), text: "", denied: [], toolCalls: 0, cancelRequested: false,
    steered: 0, sealedCards: 0, steerInflight: new Set(), closing: false, cancelled: false,
  }
  session.turn = turn
  let result: AgyTurnResult
  try {
    for (let attempt = 0; ; attempt++) {
      turn.inBandError = undefined
      turn.closing = false
      const r = await session.client.prompt(session.agySessionId, prompt)
      noteTurnPromptDone(session, turn, r)
      // 插话还没返回的，等它们都结束才算回合结束；closing 在同一段同步代码里置位，之后到的新消息留给下一回合
      await settleSteers(turn)
      if (turn.inBandError) {
        // 还没产生任何可见输出的网络类瞬时失败：悄悄重试一次，别让用户重发（并入过插话的不重试：重发只会丢掉插话）
        const canRetry = attempt === 0 && turn.steered === 0 && turn.toolCalls === 0 && !turn.text.trim()
          && classifyAgyFailure(turn.inBandError) === "network" && !session.client.isClosed && !session.abort.signal.aborted
        if (canRetry) {
          log("WARN", session.sessionKey, `瞬时失败，${IN_BAND_RETRY_DELAY_MS / 1000}s 后自动重试一次`)
          await sleep(IN_BAND_RETRY_DELAY_MS)
          continue
        }
        result = { ok: false, error: turn.inBandError, resumable: !session.client.isClosed }
      } else if (turn.cancelled) {
        result = { ok: true, cancelled: true }
      } else {
        if (r.stopReason !== "end_turn") log("WARN", session.sessionKey, `回合以 ${r.stopReason} 结束`)
        result = { ok: true }
      }
      break
    }
  } catch (e: unknown) {
    result = { ok: false, error: formatAgyError(e), resumable: !session.client.isClosed }
  }

  // 访客的工具被拒、AI 又一个字没回（真 agy 拒绝后回合无声结束）：替它把话说明白
  if (result.ok && !result.cancelled && turn.denied.length > 0 && !turn.text.trim()) {
    const note = deniedFallbackText(turn.denied)
    turn.text = note
    const stream = session.streamAgg
    if (stream && !stream.finished) {
      stream.gateOpen = true
      enqueueReply(stream, note)
    }
  }
  session.turn = null
  const interrupted = result.cancelled === true
  // 回合终结就必须收口（失败也算终结），卡片不能挂在「思考中」等 worker 退出才收
  await sealAgyStream(session, interrupted ? { interrupted: true } : undefined)
  const assistantText = turn.text.trim()
  if (!result.ok) return { ...result, error: `${result.error}（${session.modelId}）` }
  if (interrupted) return { ...result, assistantText }

  if (!isFeishuStreamEnabled(session.sessionKey)) {
    // 卡已建：正文随卡片走，不再 plain 重发，否则双发
    if (session.streamAgg?.cardId) return { ok: true, assistantText }
    if (!assistantText) return { ok: true, empty: true }
    return { ok: true, replyText: assistantText, assistantText }
  }
  // 流式通道：未建卡 = 零出站（ensure 要求非空 payload），Daemon 会判黑洞，必须显式标空
  const agg = session.streamAgg
  const emptyOutbound = !agg || (!agg.ensured && !agg.cardId && isPayloadEmpty(buildStreamPayload(agg, session.sessionKey), session.sessionKey))
  if (turn.sealedCards === 0 && emptyOutbound) return { ok: true, empty: true }
  return { ok: true, assistantText }
}

// ── 会话登记与收尾 ────────────────────────────────────

export function registerAgySession(session: AgySession): void {
  agySessions.set(session.sessionKey, session)
  broadcastAgySessionStatus()
}

export async function unregisterAgySession(session: AgySession): Promise<void> {
  await sealAgyStream(session, { interrupted: true })
  if (agySessions.get(session.sessionKey) === session) agySessions.delete(session.sessionKey)
  broadcastAgySessionStatus()
  session.client.kill()
  await Promise.race([session.client.exited, sleep(3000)])
}

export function onAgyWorkerFinished(
  sessionKey: string,
  errored: boolean,
  opts?: { kind?: AgentFailureKind; errorDetail?: string; replyToMessageId?: string },
): void {
  if (errored) {
    const kind = opts?.kind ?? "other"
    scheduleAgyIdle(sessionKey, true, { kind })
    const st = agyFailStreak.get(sessionKey)
    const waitMs = agyFailCooldownRemaining(sessionKey)
    const retryTip = waitMs > 0 ? `→ ${Math.round(waitMs / 1000)}s 后重试` : "→ 立即重试"
    if (shouldLogRepeatedFailure(sessionKey, opts?.errorDetail, st?.count ?? 1)) {
      log((st?.count ?? 0) > 8 ? "ERROR" : "WARN", sessionKey, `worker 异常结束×${st?.count ?? 1} ${retryTip} | ${opts?.errorDetail || "unknown"}`)
    }
    broadcastLog(`[AGY] 会话 ${sessionKey} worker 异常: ${opts?.errorDetail}`, "ERROR")
    void reportAgentFailure(sessionKey, {
      kind,
      detail: opts?.errorDetail,
      retry: "auto",
      replyToMessageId: opts?.replyToMessageId,
      engine: "antigravity",
    })
  } else {
    log("INFO", sessionKey, "worker 已退出")
    scheduleAgyIdle(sessionKey, false)
  }
}

export function isAgySessionRunning(sessionKey: string): boolean {
  return agySessions.has(sessionKey) || pendingLaunches.has(sessionKey) || isAgyWorkerActive(sessionKey)
}

export function hasPersistedAgySession(sessionKey: string): boolean {
  try { return !!getAgySessionId(sessionKey) } catch { return false }
}

export function resetAgySessionContext(sessionKey: string): void {
  try { forgetAgySession(sessionKey) } catch { /* store 未就绪 */ }
  removeSandbox(sessionKey)
}

/** 搬运用导出：agy 的会话在它自己手里，这里只给镜像（双引擎统一源）；取不到返回 [] */
export async function exportAgyTranscript(sessionKey: string): Promise<TranscriptTurn[]> {
  try {
    return takeLastTurns(readMirrorTurns(sessionKey))
  } catch { return [] }
}

export function handleAgyPollPhaseEvent(
  sessionKey: string,
  phase: "start" | "end",
  payload: PollPhaseEventPayload,
): void {
  const session = agySessions.get(sessionKey)
  if (!session) return
  const processing = getAgyWorkerPhase(sessionKey) === "processing"
  if (phase === "end" && payload.messageIds?.length) {
    if (!processing) {
      handleStreamPollPhaseEvent(session, phase, payload)
      return
    }
    session.pollPhase.blocking = false
    session.pollPhase.nonBlocking = false
    if (session.streamAgg && !session.streamAgg.finished) session.streamAgg.gateOpen = true
    return
  }
  // 回合进行中 worker 每隔一会儿会非阻塞地领一次新消息（插话）：这种 poll 的开始 / 空手而归都不该影响卡片，
  // 否则「非阻塞 poll 进行中」期间到的工具更新会被当成静默期丢掉
  if (processing) return
  handleStreamPollPhaseEvent(session, phase, payload)
}

export async function stopAgySession(sessionKey: string): Promise<void> {
  pendingLaunches.delete(sessionKey)
  if (isAgyWorkerActive(sessionKey)) {
    await stopAgyWorker(sessionKey)
    // 连带摘除 session：否则下次 launch 因 agySessions 命中而静默 ok:true，worker 却已死（停止键竞态）
    const left = agySessions.get(sessionKey)
    if (left) {
      agySessions.delete(sessionKey)
      left.client.kill()
    }
    broadcastAgySessionStatus()
    log("INFO", sessionKey, "已停止（含残留会话摘除）")
    return
  }
  const s = agySessions.get(sessionKey)
  if (!s) return
  agySessions.delete(sessionKey)
  broadcastAgySessionStatus()
  s.abort.abort()
  await sealAgyStream(s, { interrupted: true })
  s.client.kill()
  await Promise.race([s.runPromise.catch(() => undefined), sleep(3000)])
}

export async function stopAllAgySessions(): Promise<void> {
  pendingLaunches.clear()
  await stopAllAgyWorkers()
  for (const key of [...agySessions.keys()]) {
    const s = agySessions.get(key)
    if (!s) continue
    agySessions.delete(key)
    s.abort.abort()
    await sealAgyStream(s, { interrupted: true }).catch(() => undefined)
    s.client.kill()
  }
  broadcastAgySessionStatus()
}

export function getAgySessionCount(): number {
  return agySessions.size
}

export function getAgySessionList() {
  return [...agySessions.values()].map((s) => ({
    sessionKey: s.sessionKey,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    chatType: s.chatType,
    chatName: s.chatName,
    senderOpenId: s.senderOpenId,
    workspaceDir: workspaceDirFromSessionKey(s.sessionKey),
    model: s.modelId,
    modelParams: s.channelModelParams,
    resourceId: s.resource.id,
    workerPhase: getAgyWorkerPhase(s.sessionKey) ?? undefined,
  }))
}

/**
 * 软打断：只取消当前回合（session/cancel），agy 进程和会话都留着，worker 随后自己去领排队的消息。
 * 比停止 + 重新拉起快得多（实测 cancel 约 6 毫秒生效）。
 */
export async function interruptAgyTurn(sessionKey: string): Promise<"interrupted" | "launching" | "no-turn" | "timeout" | "exited" | "not-running"> {
  const s = agySessions.get(sessionKey)
  if (!s) return pendingLaunches.has(sessionKey) ? "launching" : "not-running"
  if (getAgyWorkerPhase(sessionKey) !== "processing" || !s.turn) return "no-turn"
  s.turn.cancelRequested = true
  s.client.cancel(s.agySessionId)
  log("INFO", sessionKey, "软打断：已发 session/cancel")
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    await sleep(50)
    if (!agySessions.has(sessionKey) || s.client.isClosed) return "exited"
    if (getAgyWorkerPhase(sessionKey) !== "processing") return "interrupted"
  }
  return "timeout"
}

// ── 切模型 ───────────────────────────────────────────

/** 切模型：写覆盖 + 停掉当前 Agent，下条消息懒拉起（session/resume 续上下文，很快） */
export async function switchAgySessionModel(
  sessionKey: string,
  model: string,
  modelParams?: string,
  resourceId?: string,
): Promise<{ ok: boolean; deferred?: boolean; error?: string }> {
  const mid = model?.trim()
  if (!mid) return { ok: false, error: "model 不能为空" }
  initSessionModelStore(app.getPath("userData"))
  const params = modelParams ?? ""
  const live = agySessions.get(sessionKey)
  const rid = resourceId?.trim() || live?.resource.id
  setSessionOverride(sessionKey, { model: mid, modelParams: params, ...(rid ? { resourceId: rid } : {}) })
  recordModelUse(sessionKey, { model: mid, modelParams: params, ...(rid ? { resourceId: rid } : {}) })
  if (live) {
    log("INFO", sessionKey, `换模 → ${mid}，停止当前 Agent`)
    await stopAgySession(sessionKey)
  } else {
    log("INFO", sessionKey, `已记下模型 ${mid}`)
  }
  return { ok: true, deferred: true }
}

// ── 拉起 ─────────────────────────────────────────────

export async function launchAgyAgent(opts: AgyLaunchOptions): Promise<{ ok: boolean; error?: string }> {
  const { sessionKey, resource } = opts
  if (isAgySessionRunning(sessionKey)) return { ok: true }
  if (agySessions.size + pendingLaunches.size >= MAX_AGY_SESSIONS) {
    return { ok: false, error: `Antigravity 同时在线的会话已达上限（${MAX_AGY_SESSIONS} 个，每个约占 200MB 内存），请稍后再试或先结束一个会话` }
  }

  pendingLaunches.add(sessionKey)
  let session: AgySession | undefined
  let openedClient: AcpClient | undefined
  try {
    syncMainProcessProxyEnv(getConfig())
    const bin = findAgyBinary(resource.cliPath)
    if (!bin) {
      return { ok: false, error: resource.cliPath?.trim()
        ? `找不到 agy：${resource.cliPath.trim()}（设置 → Agent）`
        : `没有找到 agy。请先安装 Antigravity CLI（${AGY_INSTALL_DOC_URL}），或在设置 → Agent 里填它的完整路径` }
    }

    const authPlan = planAgyAuth(resource)
    if (authPlan.error) return { ok: false, error: authPlan.error }

    initSessionModelStore(app.getPath("userData"))
    const { initCarryoverStore } = await import("./carryover.js")
    initCarryoverStore(app.getPath("userData"))
    const { modelId: wantedModel, modelParams } = resolveLaunchModelRef(opts)

    // 切供应商搬运：在新家 launch 时忘掉旧 agy 会话，全新起
    if (opts.newSession) {
      forgetAgySession(sessionKey)
      log("INFO", sessionKey, "新家首次拉起（已忘掉旧 agy 会话）")
    }
    const storedAgyId = opts.newSession ? undefined : getAgySessionId(sessionKey)
    const storedStreamCardId = getAgyStreamCardId(sessionKey)

    const cwd = opts.visitor ? ensureSandbox(sessionKey) : (opts.workspaceDir?.trim() || process.cwd())
    const host = buildAgyHostPrompt(opts)
    const policy = buildAgyPolicy(opts.visitor)
    const mcpServers = buildAgyMcpServers(opts)

    const abort = new AbortController()
    const handlers = {
      onUpdate: (_sid: string | undefined, u: AcpUpdate) => { if (session) handleAgyUpdate(session, u) },
      onPermission: (req: AcpPermissionRequest) => (session ? handleAgyPermission(session, req) : "deny" as const),
    }

    log("INFO", sessionKey, `启动 agy acp（${bin}，${storedAgyId ? `恢复 ${storedAgyId}` : "新会话"}，cwd=${cwd}，认证=${agyAuthLabel(authPlan.mode)}${opts.visitor ? "，访客沙箱" : ""}）`)
    const opened = await openAgySession({
      command: bin,
      args: ["acp"],
      env: applyAgyAuthEnv(process.env, authPlan),
      cwd,
      mcpServers,
      systemPromptAppend: host.text,
      ...(authPlan.methodId ? { auth: { methodId: authPlan.methodId, meta: authPlan.meta, label: agyAuthLabel(authPlan.mode) } } : {}),
      resumeSessionId: storedAgyId,
      wantedModel,
      handlers,
      log: (level, message) => log(level, sessionKey, message),
    })
    openedClient = opened.client
    setAgySessionId(sessionKey, opened.sessionId)

    // 没能续上 agy 会话（或根本没有）但镜像里有这个会话的历史：用镜像冷启动，别让对话断片
    let historyTurns = opts.historyTurns
    if (!opened.resumed && !historyTurns?.length && !opts.newSession) {
      try {
        const mirror = takeLastTurns(readMirrorTurns(sessionKey))
        if (mirror.length > 0) {
          historyTurns = mirror
          log("INFO", sessionKey, `agy 会话未续上，用镜像 ${mirror.length} 轮冷启动`)
        }
      } catch { /* 无镜像则全新开始 */ }
    }

    const persistentPoll = opts.keepSession !== false && (opts.persistentPoll ?? true)
    const modelId = opened.modelId ?? opened.models[0]?.modelId ?? ""
    session = {
      sessionKey,
      channelId: opts.channelId,
      resource,
      client: opened.client,
      agySessionId: opened.sessionId,
      cwd,
      models: opened.models,
      modelId,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      chatType: opts.chatType,
      chatName: opts.chatName,
      senderOpenId: opts.senderOpenId,
      persistentPoll,
      keepSession: opts.keepSession ?? true,
      channelModel: wantedModel,
      channelModelParams: modelParams,
      policy,
      abort,
      runPromise: Promise.resolve(),
      processedMessageIds: new Set<string>(),
      toolMemory: new Map(),
      loggedToolStatus: new Map(),
      logAgg: { kind: null, buf: "" },
      turn: null,
      resumed: opened.resumed,
      modelLabel: modelLabelOf(opened.models, modelId),
      streamAgg: shouldUseFeishuStreamAgg(sessionKey, opts.chatType) ? newStreamAgg() : null,
      todoSnapshot: null,
      pollPhase: { blocking: false, nonBlocking: false },
      seenMessageIds: new Set((opts.pendingMessageIds ?? []).filter(Boolean)),
      patchStreamCardId: (cardId, patchOpts) => patchAgyStreamCard(sessionKey, cardId, patchOpts),
    }
    const live = session

    // pack / 进程重启后 daemon 内存无卡，飞书旧流式卡仍在：恢复前先收口孤儿卡
    if (opened.resumed && storedStreamCardId && live.streamAgg) {
      log("INFO", sessionKey, `Resume 收口孤儿流式卡 card=${storedStreamCardId}`)
      await postStreamCard(sessionKey, "finish", { segments: [] }, { cardId: storedStreamCardId })
      patchAgyStreamCard(sessionKey, undefined, { onlyIf: storedStreamCardId })
    }

    // agy 进程在空闲时自己没了（被杀、崩溃）：让 worker 干净退出，下一条消息重新拉起；回合中途没的由回合报错处理
    void opened.client.exited.then(() => {
      if (!live.abort.signal.aborted && !live.turn) {
        log("WARN", sessionKey, "agy 进程已退出，worker 随之结束")
        live.abort.abort()
      }
    })

    await notifyDaemonSessionLaunched(sessionKey, { resumed: opened.resumed, runtime: "llm", modelLabel: live.modelLabel })

    const { startAgyWorkerLoop } = await import("./antigravity-session-worker.js")

    logHostPromptIfChanged(sessionKey, host, !opened.resumed)
    registerAgySession(live)
    live.runPromise = startAgyWorkerLoop(live, {
      persistentPoll,
      promptCtx: {
        meta: opts.meta,
        sessionKey,
        useMainWorkspace: opts.useMainWorkspace,
        notifySessionKey: opts.notifySessionKey,
        digitalIdentityOverride: opts.digitalIdentityOverride,
        taskMessage: opts.taskMessage,
        historyTurns,
        includeAdmin: opts.includeAdmin,
        visitor: opts.visitor,
      },
      hostPrompt: { launched: host.hash, current: () => buildAgyHostPrompt(opts).hash },
      taskMessage: opts.taskMessage,
      historyTurns,
      firstTurn: !opened.resumed || !!(opts.pendingMessageIds?.length),
      withMemory: !opened.resumed,
    })
    openedClient = undefined // 交给 worker 收尾
    broadcastLog(`[AGY] 会话 ${sessionKey} 已${opened.resumed ? "恢复" : "启动"} worker (${live.modelId}, agy ${opened.agentVersion ?? "?"})`)
    try {
      recordModelUse(sessionKey, { model: live.modelId, modelParams, ...(resource.id ? { resourceId: resource.id } : {}) })
    } catch { /* 最近使用写入失败不阻断 */ }
    return { ok: true }
  } catch (e: unknown) {
    openedClient?.kill()
    return { ok: false, error: formatAgyError(e) }
  } finally {
    pendingLaunches.delete(sessionKey)
  }
}

// ── 设置页：验证 / 模型清单 ─────────────────────────────

export async function verifyAgyResource(resource: AgentResource): Promise<AgentCredentialCheck> {
  syncMainProcessProxyEnv(getConfig())
  const r = await checkAgyResource(resource, process.env, { fetchImpl: createProxyFetch() })
  return r.ok ? { ok: true, email: r.info } : { ok: false, error: r.error, ...(r.fix ? { fix: r.fix } : {}) }
}

/** 设置页 / 首次引导的「一键安装」：下载官方脚本（走应用配置的代理）装 agy */
export async function installAgyCliForSettings(): Promise<AgyInstallResult> {
  syncMainProcessProxyEnv(getConfig())
  return installAgyCli(process.env, { fetchImpl: createProxyFetch() })
}

/** 设置页 / 首次引导的「登录」：跑 agy login，等用户在浏览器里完成授权 */
export async function loginAgyForSettings(resource: AgentResource, onUrl: (url: string) => void): Promise<AgyLoginResult> {
  syncMainProcessProxyEnv(getConfig())
  return loginAgyCli(resource.cliPath, process.env, { onUrl })
}

export async function listAgyModels(
  resource: AgentResource,
  currentModel?: string,
): Promise<{ ok: boolean; models: { id: string; label: string; current?: boolean }[]; error?: string }> {
  syncMainProcessProxyEnv(getConfig())
  const plan = planAgyAuth(resource)
  if (plan.error) return { ok: false, models: [], error: plan.error }
  const bin = findAgyBinary(resource.cliPath)
  if (!bin) return { ok: false, models: [], error: "没有找到 agy，请先安装 Antigravity CLI" }
  // 座席登录：agy models；api-key / gcp：模型清单跟认证方式走（API Key 下是另一份静态清单），只能起 acp 问
  const r = plan.mode === "login" ? await agyModels(bin, process.env) : await probeAgyAuth(bin, plan, process.env)
  if (!r.ok) return { ok: false, models: [], error: r.error }
  return { ok: true, models: r.models.map((m) => ({ ...m, current: m.id === currentModel })) }
}
