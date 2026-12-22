import * as path from "node:path"
import * as fs from "node:fs"
import { app } from "electron"
import {
  getConfig, getChannel, getChannels, getAgentResource, resolveChannelForSession,
  resolveChannelModel, effectiveWorkspaceDir, saveConfig, updateChannel,
  getChannelFavoriteWorkspaces, setChannelFavoriteWorkspaces, removeWorkspaceFromChannelFavorites,
  type MessageChannel,
} from "./config-store"
import { parseChatKey, channelIdFromSessionKey, workspaceDirFromSessionKey, normalizeSessionKey, makeChatKey, resolveChannelResourceId, resolveChannelAudience, resolveChannelScene, normalizeSingleRunIdleMin, type ChannelAudience } from "../src/shared/channel-types"
import { resolveVisitorLimits, sameVisitorLimits } from "../src/shared/visitor-limits"
import { admitChat, denyReasonText, sameChannelAccess, type AdmitDenyReason } from "../src/shared/channel-access"
import { createTempChatSession } from "../src/shared/temp-chat-session.js"
import { broadcastLog } from "./ui-logger"
import { readLockFile, httpGet, httpPost, syncActiveSession, getCurrentActiveSession, resolveMainChatId, enqueueToSession, purgeSessionRouting, triggerScheduledTaskViaDaemon } from "./daemon-client"
import { reportCommandResult } from "./command-handler"
import { resolveEffectiveModel, resolveEffectiveSessionKey } from "./session-key-resolver"
import type { ChatType, LaunchMeta } from "./agent-session-types"
import { setChatNameResolver, setChatNameStored, setChatNameFallback, resolveSessionChatName, lookupChatName } from "./session-chat-name"
import { fallbackName } from "../src/shared/managed-sessions"
import { createChatNameBook, createChatNameFetcher, type ChatNameBook } from "../src/shared/chat-names.js"
import {
  getAgentEngine,
  getAllAgentEngines,
  isSupportedAgentResource,
  listAllAgentSessions,
  hasResumableAgentSession,
  agentFailCooldownRemaining,
  resetAllSessionContext,
  resetTruncateSessionContext,
  clearAllAgentFailStreaks,
  clearAgentFailStreaks,
  setAllAgentIdleHandlers,
  warmupAgentModels,
} from "./agent-engine"
import type { InterruptTurnResult, TranscriptTurn } from "./agent-engine/types"
import { interruptRunningEngine } from "./send-queued-now"
import { isSessionInTurn } from "./session-turn"
import { sessionThinkingLevelFor } from "./agent-llm"
import { resetSessionFlow, dropSessionMessages, type ResetSessionResult } from "./reset-session"
import { stopSessionFlow, type StopSessionResult } from "./stop-session"
import { cleanupWorkspaceDir } from "./workspace-injector"
import { pushChannelRuntimeToDaemon } from "./workspace-switch"
import { shouldIncludeAdminMcp } from "../src/shared/harness-mcp-store.js"
import { buildSessionCardTitle, readGitBranch, readGitBranchCached, dirBaseName } from "../src/shared/session-label.js"
import { disambiguatePathLabel } from "../src/shared/path-label.js"
import { getProject, findProjectByGroupChat, initProjectStore, isProjectArchived, listProjects, listProjectsForChat, getCurrentProjectId, setCurrentProjectId } from "../src/shared/project-store.js"
import { projectIdFromSessionKey, projectSessionKeyFor, projectSessionsForChannel, canEnterProjectFromChat, projectGroupChatMatches, type Project, type ProjectBinding } from "../src/shared/project-types.js"
import { globalChatNamesPath, purgeSessionEntry, readRoutingFileView } from "../src/shared/session-entry-paths.js"
import { resolveSessionWorkspaceDir } from "../src/shared/session-workspace.js"
import { ensureProjectDir } from "./project-workspace"
import { buildProjectSessionPrompt } from "./project-prompts"
import { getSessionOverride } from "../src/shared/session-model-store.js"
import { findStoredSessionKey, getSessionRecord, initSessionOverridesStore, readOverridesSnapshot, withOverridesSnapshot } from "../src/shared/session-overrides-store.js"
import { resolveLaunchModel, resolveSessionResourceId, taskExplicitModel } from "../src/shared/launch-model.js"
import { taskTabModel } from "../src/shared/task-tab-model.js"
import { appendTasksNote, type BoundTaskBrief, type SessionScheduleContext, type SessionTaskTarget } from "../src/shared/session-schedule.js"
import { listBoundTasks, removeBoundTasks } from "./session-tasks"
import { projectScheduleContexts } from "./project-bind"
import { resolveManageChatId, type ManageChatResolution } from "../src/shared/session-owner.js"
import { resolveModelLabel } from "../src/shared/model-utils.js"
import { readTasksFromFile } from "./cron-scheduler"
import { findScheduledTaskBySessionKey, isOrphanTaskSessionKey, formatScheduledTaskLabel, resolveTaskChannelId, resolveTaskOutboundChatKey, taskNotifyChannelId, type ScheduledTask } from "../src/shared/scheduled-task"
import {
  clearLaunchFailStreak,
  clearAllLaunchFailStreaks,
  launchFailCooldownRemaining,
  markNotifiedIfDue,
  recordLaunchFailure,
} from "./launch-fail-tracker"

// ── readLockFile 短 TTL 缓存 ─────────────────────────────
let _lockCache: { value: ReturnType<typeof readLockFile>; ts: number } | null = null
function cachedLock() {
  const now = Date.now()
  if (_lockCache && now - _lockCache.ts < 2000) return _lockCache.value
  const v = readLockFile()
  _lockCache = { value: v, ts: now }
  return v
}

// ── 生命周期通知 ──────────────────────────────────────────

async function notifyChat(sessionKey: string, text: string): Promise<void> {
  const lock = cachedLock()
  if (!lock?.port) return
  const chatId = extractChatId(sessionKey)
  try {
    await httpPost(`http://127.0.0.1:${lock.port}/api/send-text`, { text, session_key: sessionKey }, 5000)
  } catch (e: unknown) {
    broadcastLog(`[Notify] 发送通知失败 (${chatId}): ${e instanceof Error ? e.message : String(e)}`, "WARN")
  }
}

// ── 内部工具 ─────────────────────────────────────────────

const launchReserved = new Set<string>()

function tryReserveLaunch(sessionKey: string): boolean {
  if (isSessionAgentRunningInner(sessionKey)) return false
  launchReserved.add(sessionKey)
  return true
}

function releaseLaunch(sessionKey: string): void {
  launchReserved.delete(sessionKey)
}

function wrapLaunch(sessionKey: string, fn: () => Promise<void>): Promise<void> {
  return fn().finally(() => releaseLaunch(sessionKey))
}

function isSessionAgentRunningInner(key: string): boolean {
  return launchReserved.has(key)
    || getAllAgentEngines().some((e) => e.isRunning(key))
}

export function isSessionAgentRunning(key: string): boolean {
  return isSessionAgentRunningInner(key)
}

/** 有没有会话正在被调度拉起（已预留名额、引擎还没登记）。空闲自动重启判断「有没有在忙」用 */
export function hasLaunchesInFlight(): boolean {
  return launchReserved.size > 0
}

export async function stopSessionAgent(key: string): Promise<void> {
  releaseLaunch(key)
  await Promise.all(getAllAgentEngines().map((e) => e.stop(key)))
}

/**
 * 软打断该会话当前的回合（「立即发送」用）：Agent 不退出，只取消这一轮。
 * 在跑这个会话的引擎不支持软打断时返回 unsupported，由调用方退回「停止 + 重新拉起」。
 */
export function interruptSessionTurn(key: string): Promise<InterruptTurnResult> {
  // 调度器已预留名额、引擎还没登记：属于正在拉起
  return interruptRunningEngine(key, getAllAgentEngines(), launchReserved.has(key))
}

/** 「结束保活」钮（应用内页脚、飞书卡）：只结束 SDK 单次连续对话的等待，不停 worker、也不丢消息。
 *  worker 模块懒加载（和 agent-sdk 的 worker 拉起同理，避开静态环）。 */
export async function endSessionStandby(key: string): Promise<boolean> {
  const { endSdkStandby } = await import("./sdk-session-worker.js")
  return endSdkStandby(key)
}

export async function stopAllSessionAgents(): Promise<void> {
  await Promise.all(getAllAgentEngines().map((e) => e.stopAll()))
  launchReserved.clear()
}

// ── Session 状态 ──────────────────────────────────────────

export const chatNameCache = new Map<string, string>()
export const previousActiveSessionMap = new Map<string, string>()

/** feature 被占用提醒节流：sessionKey → 上次提醒时间（调度器每轮都会撞到占用，避免刷屏） */
const projectDirNotifyAt = new Map<string, number>()

async function reportLaunchOutcome(
  sessionKey: string,
  result: { ok: boolean; error?: string },
): Promise<void> {
  if (result.ok) {
    clearLaunchFailStreak(sessionKey)
    return
  }
  const err = result.error ?? "未知错误"
  recordLaunchFailure(sessionKey, err)
  broadcastLog(`[Agent] ${sessionKey} 启动跳过: ${err}`, "WARN")
  if (markNotifiedIfDue(sessionKey)) {
    await notifyChat(sessionKey, `⚠️ Agent 启动失败，消息仍在队列，修复后自动重试。\n原因: ${err}`)
  }
}

// ── Session 工具 ──────────────────────────────────────────

/** chatId 为 chatKey（`channelId|rawChatId`）；按所属通道的主用户绑定判断 */
export function isMainUser(chatId?: string, chatType?: string): boolean {
  if (chatType !== "p2p" || !chatId) return false
  const { channelId, chatId: raw } = parseChatKey(chatId)
  const channel = getChannel(channelId)
  if (!channel?.mainUserEnabled || !channel.mainUserChatId?.trim()) return false
  return raw === channel.mainUserChatId.trim()
}

export function extractChatId(sessionKey: string): string {
  const idx = sessionKey.indexOf("::")
  return idx > 0 ? sessionKey.slice(0, idx) : sessionKey
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m${s % 60}s`
  return `${Math.floor(m / 60)}h${m % 60}m`
}

// ── 名称解析 ──────────────────────────────────────────────

/**
 * 聊天键 → 名字，落盘：重启后别人的群 / 私聊在重新问到名字之前也能认出来。
 * 私聊对方的 open_id 没存在任何地方，只有查到名字的当下记下来，之后才认得出。
 */
let _chatNameBook: ChatNameBook | null = null
function chatNameBookInstance(): ChatNameBook {
  if (!_chatNameBook) _chatNameBook = createChatNameBook(globalChatNamesPath(app.getPath("userData")))
  return _chatNameBook
}
export const chatNameBook: ChatNameBook = {
  get: (chatKey) => chatNameBookInstance().get(chatKey),
  setMany: (entries) => chatNameBookInstance().setMany(entries),
}

/**
 * 记下私聊对方叫什么：名字缓存按 open_id 存，会话清单按聊天键找，两边靠这里接上并落盘。
 * 只记私聊——群的名字走 fetchChatNames，本来就是按聊天键存的。
 */
export function rememberP2pNames(sessions: readonly { sessionKey: string; chatType?: string; senderOpenId?: string }[]): void {
  const names: Record<string, string> = {}
  for (const s of sessions) {
    const name = s.chatType === "p2p" && s.senderOpenId ? chatNameCache.get(s.senderOpenId) : undefined
    if (name) names[extractChatId(s.sessionKey)] = name
  }
  chatNameBook.setMany(names)
}

/** 群名：分批问、查不到的冷却一会儿再问、同一个群不重复问（会话清单会在后台为每个群补名字） */
const groupNameFetcher = createChatNameFetcher({
  cache: chatNameCache,
  book: chatNameBook,
  request: async (chatKeys) => {
    const lock = cachedLock()
    if (!lock?.port) return null
    const res = (await httpPost(`http://127.0.0.1:${lock.port}/api/chat-names`, { chatIds: chatKeys }, 15_000)) as { names?: Record<string, string> }
    return res?.names ?? {}
  },
})

export function fetchChatNames(chatIds: string[]): Promise<void> {
  return groupNameFetcher.fetch(chatIds)
}

/** 解析失败冷却：避免对无权限/无法解析的 openId 每轮轮询都打 API */
const nameFetchFailedAt = new Map<string, number>()
const NAME_FETCH_RETRY_MS = 10 * 60_000

export async function fetchUserNames(openIds: string[], channelId?: string): Promise<void> {
  const now = Date.now()
  // 无 channelId 时不查、不进冷却（否则权限已开也要干等 10 分钟）
  if (!channelId) return
  const missing = openIds.filter((id) =>
    id && !chatNameCache.has(id) && now - (nameFetchFailedAt.get(id) ?? 0) > NAME_FETCH_RETRY_MS)
  if (missing.length === 0) return
  const lock = cachedLock()
  if (!lock?.port) return
  try {
    const res = (await httpPost(`http://127.0.0.1:${lock.port}/api/user-names`, { openIds: missing, channelId }, 15_000)) as { names?: Record<string, string> }
    for (const id of missing) {
      const name = res?.names?.[id]
      if (name) {
        chatNameCache.set(id, name)
        nameFetchFailedAt.delete(id)
      } else {
        nameFetchFailedAt.set(id, now)
      }
    }
  } catch { /* ignore */ }
}

// ── 消息队列 ──────────────────────────────────────────────

interface DequeuedMessage { text: string; messageId: string; sessionKey?: string; meta?: { chatType?: string; senderOpenId?: string } }
interface MergedMessages { text: string; count: number; chatType?: string; messageIds: string[]; chatId?: string; senderOpenId?: string }

export async function pullMergedMessagesFromQueue(chatId?: string): Promise<MergedMessages | null> {
  const lock = cachedLock()
  if (!lock?.port) return null
  try {
    const body = chatId ? { chatId } : {}
    const res = (await httpPost(`http://127.0.0.1:${lock.port}/dequeue-all`, body, 10_000)) as {
      messages?: (DequeuedMessage | string)[]
    } | null
    const msgs = res?.messages ?? []
    if (msgs.length === 0) return null

    const parsed: DequeuedMessage[] = msgs
      .map((m) => (typeof m === "string" ? { text: m, messageId: "" } : m))
      .filter((m) => m.text?.trim())

    if (parsed.length === 0) return null

    const chatType = parsed[0].meta?.chatType || undefined
    const messageIds = parsed.map((m) => m.messageId).filter(Boolean)

    const text = parsed.length === 1
      ? parsed[0].text.trim()
      : parsed.map((m, i) => `【消息 ${i + 1}】\n${m.text.trim()}`).join("\n\n")

    return { text, count: parsed.length, chatType, messageIds, chatId, senderOpenId: parsed[0].meta?.senderOpenId || undefined }
  } catch {
    return null
  }
}

interface QueueSession { sessionKey: string; chatType: string; senderOpenId?: string; hasPending?: boolean }

async function getQueueSessions(): Promise<QueueSession[]> {
  const lock = cachedLock()
  if (!lock?.port) return []
  try {
    const res = (await httpGet(`http://127.0.0.1:${lock.port}/queue-chat-ids`)) as { chats?: QueueSession[] } | null
    return res?.chats ?? []
  } catch {
    return []
  }
}

export async function clearMessageQueue(): Promise<number> {
  const lock = cachedLock()
  if (!lock?.port) return 0
  try {
    const res = await httpPost(`http://127.0.0.1:${lock.port}/clear-queue`, {}) as { cleared?: number }
    clearAllAgentFailStreaks()
    clearAllLaunchFailStreaks()
    return res?.cleared ?? 0
  } catch { return 0 }
}

export interface QueueMessageItem {
  index: number
  fileId: string
  preview: string
  /** pending = 排队待投递；processing = 已投递给 Agent 待回复确认 */
  status?: "pending" | "processing"
  sessionKey?: string
  messageId?: string
  chatType?: string
  timestamp?: number
  senderOpenId?: string
  /** UI 展示用：别人的会话是对方的名字；主用户自己的是「私聊/群聊 + 项目名或目录名」（避免裸 project_xxx） */
  sessionLabel?: string
  /** 会话所属通道的名字：队列行上的通道徽标。不跟会话树走（树里没有空闲的别人的会话） */
  channelName?: string
  /**
   * others = 别人的会话（私聊他人、群）；main = 主用户自己的、项目、任务、临时和应用内通道。
   * 别人的会话的名字以 sessionLabel 为准：会话树里只有运行中的别人的会话，跟着树走，会话一空闲一运行这一行就换一种写法。
   */
  audience?: "main" | "others"
}

function queueSessionLabel(sessionKey: string, chatType?: string): string {
  const chatLabel = chatType === "group" ? "群聊" : chatType === "task" ? "定时" : "私聊"
  const name = tabLabelForSession(sessionKey)
  const kind = sessionTabKind(sessionKey)
  const icon = kind === "project" ? "📦" : kind === "temp" ? "⏱" : "📁"
  return `${chatLabel} ${icon}${name}`
}

/**
 * 排队消息属于别人的会话吗（私聊他人、群）。判法和会话清单同一个：resolveChannelAudience。
 * 应用内通道没有「别人」；项目、任务、临时会话是主用户这边的。
 * 注意不能看会话键里的目录：daemon 把所有私聊都路由到「聊天键::通道主目录」，别人的私聊键里也带着主目录。
 */
function isOthersQueueSession(sessionKey: string, chatType?: string): boolean {
  const channel = resolveChannelForSession(sessionKey)
  if (!channel || channel.type === "app") return false
  return resolveChannelAudience({
    mainUserEnabled: channel.mainUserEnabled,
    mainUserChatId: channel.mainUserChatId,
    sessionKey,
    chatType,
  }) === "others"
}

/**
 * 别人的会话在队列里叫什么：和会话清单同一个名字（查到的聊天名 / 用户名，否则「群 / 私聊 + 尾号」）。
 * 私聊靠发送人的 open_id 才查得到用户名；群里的 open_id 是发言人，不能当群名。
 */
function othersQueueLabel(sessionKey: string, chatType?: string, senderOpenId?: string): string {
  const name = lookupChatName(sessionKey, chatType === "p2p" ? senderOpenId : undefined)
  if (name) return name
  return fallbackName(extractChatId(sessionKey), chatType === "p2p" || chatType === "group" ? chatType : "unknown")
}

/** 一条排队消息在界面上的标签三件套；每次轮询算出来的结果只取决于消息本身，不取决于会话此刻是否在运行 */
function queueRowInfo(m: QueueMessageItem): Pick<QueueMessageItem, "sessionLabel" | "channelName" | "audience"> {
  if (!m.sessionKey) return {}
  const channelName = resolveChannelForSession(m.sessionKey)?.name
  if (isOthersQueueSession(m.sessionKey, m.chatType)) {
    return { sessionLabel: othersQueueLabel(m.sessionKey, m.chatType, m.senderOpenId), channelName, audience: "others" }
  }
  return { sessionLabel: queueSessionLabel(m.sessionKey, m.chatType), channelName, audience: "main" }
}

export async function getQueueMessages(): Promise<QueueMessageItem[]> {
  const lock = cachedLock()
  if (!lock?.port) return []
  try {
    const res = await httpGet(`http://127.0.0.1:${lock.port}/queue`) as { messages?: QueueMessageItem[] }
    return (res.messages ?? []).map((m) => ({ ...m, ...queueRowInfo(m) }))
  } catch {
    return []
  }
}

/** /s 与 /c 共用的单会话状态块 */
export function formatSessionStatusBlock(
  s: {
    sessionKey: string
    chatType?: string
    workspaceDir?: string
    chatName?: string
    pid?: number
    model?: string
    modelParams?: string
    startedAt?: number
  },
  opts?: {
    index?: number
    current?: boolean
    queueMessages?: QueueMessageItem[]
    now?: number
    showType?: boolean
    /** 缺省 true；Agent 未匹配到运行实例时传 false */
    agentRunning?: boolean
    /** 群聊/非主用户：不暴露目录名、分支、路径 */
    hideWorkspace?: boolean
  },
): string {
  const now = opts?.now ?? Date.now()
  const hideWs = !!opts?.hideWorkspace
  const projId = projectIdFromSessionKey(s.sessionKey)
  const project = !hideWs && projId ? getProject(projId) : undefined
  const ws = hideWs ? undefined : (project?.worktreePath || s.workspaceDir)
  const card = hideWs ? undefined : buildSessionCardTitle({
    sessionKey: s.sessionKey,
    project,
    workspaceDir: ws,
  })
  const name = hideWs ? undefined : (card?.title || (ws ? `📂 ${dirBaseName(ws)}` : s.chatName || undefined))
  const branch = hideWs ? undefined : (
    card?.subtitle
    || (ws ? (() => { const b = readGitBranch(ws); return b ? `🌿 ${b}` : undefined })() : undefined)
  )
  const agentRunning = opts?.agentRunning !== false
  const agentLine = agentRunning
    ? "🤖 对话: ✅ 进行中"
    : "🤖 对话: ❌ 空闲"
  const ov = getSessionOverride(s.sessionKey)
  const modelId = (s.model || ov?.model || "").trim() || "auto"
  const modelParams = (s.modelParams ?? ov?.modelParams ?? "").trim()
  const favLabel = (getConfig().favoriteModels ?? []).find(
    (f) => f.model === modelId && (f.modelParams ?? "") === modelParams,
  )?.label
  const model = resolveModelLabel(modelId, modelParams, favLabel) || modelId
  const qList = (opts?.queueMessages ?? []).filter((m) => m.sessionKey === s.sessionKey)
  const qProcessing = qList.filter((m) => m.status === "processing").length
  const qPending = qList.length - qProcessing
  const started = s.startedAt ? new Date(s.startedAt).toLocaleTimeString("zh-CN", { hour12: false }) : undefined
  const dur = s.startedAt ? formatDuration(now - s.startedAt) : undefined
  const timeLine = started && dur ? `⏱ 启动 ${started} · 时长 ${dur}` : undefined
  const type = s.chatType === "p2p" ? "私聊" : s.chatType === "group" ? "群聊" : s.chatType === "task" ? "定时" : s.chatType === "temp" ? "临时" : s.chatType === "project" ? "项目" : (s.chatType || "")
  let head: string
  if (opts?.index != null) {
    head = `#${opts.index}${opts.current ? " · 当前" : ""}${opts.showType !== false && type ? ` [${type}]` : ""}`
  } else {
    head = opts?.current === false ? "📍 对话" : "📍 当前对话"
  }
  return [
    head,
    name,
    branch,
    ws ? `📁 \`${ws}\`` : undefined,
    agentLine,
    `🧠 模型: ${model}`,
    `📭 消息: 等待 ${qPending} · 处理中 ${qProcessing}`,
    timeLine,
  ].filter(Boolean).join("\n")
}

export async function deleteQueueMessage(fileId: string): Promise<boolean> {
  const lock = cachedLock()
  if (!lock?.port) return false
  try {
    const res = await httpPost(`http://127.0.0.1:${lock.port}/queue-delete`, { fileId }, 5000) as { ok?: boolean }
    return res?.ok ?? false
  } catch {
    return false
  }
}

/** 通知 daemon 这个会话的这一轮被叫停了（结束问题轮次，选完的答案此时交出） */
async function endTurnAfterStop(sessionKey: string): Promise<boolean> {
  const lock = cachedLock()
  if (!lock?.port) return false
  try {
    const res = await httpPost(`http://127.0.0.1:${lock.port}/turn-stopped`, { sessionKey }, 5000) as { ok?: boolean }
    return res?.ok ?? false
  } catch {
    return false
  }
}

/**
 * 重置会话：丢掉已投递给旧 Agent 的消息 → 停 Agent → 清上下文 → 收口旧会话残留（未交付问题、任务清单）。
 * 顺序和为什么，见 reset-session.ts。
 * 所有「重置」入口（/reset 指令、AI 的 manage_agent reset、会话管理页）都走这一个，别各自拼停止 + 清上下文。
 */
export function resetSessionConversation(sessionKey: string): Promise<ResetSessionResult> {
  return resetSessionFlow(sessionKey, {
    getQueue: getQueueMessages,
    deleteMessage: deleteQueueMessage,
    normalizeKey: normalizeSessionKey,
    isRunning: isSessionAgentRunning,
    stopAgent: stopSessionAgent,
    resetContext: resetAllSessionContext,
    // 应用内的问题记录、任务清单、飞书卡上的问题页和轮次都在 daemon 里：重置停完 Agent 后让它统一收口
    closeOutOnReset: async (sk) => {
      const lock = readLockFile()
      if (!lock?.port) return { questions: 0, todos: 0 }
      const r = await httpPost(`http://127.0.0.1:${lock.port}/api/app-chat/session-closeout`, { sessionKey: sk }, 5000) as { ok?: boolean; closed?: number; todosClosed?: number } | null
      return r?.ok ? { questions: r.closed ?? 0, todos: r.todosClosed ?? 0 } : { questions: 0, todos: 0 }
    },
    log: (level, msg) => broadcastLog(`[Reset] ${msg}`, level),
  })
}

interface TruncateDaemonResult {
  ok?: boolean
  error?: string
  removedCount?: number
  primingCount?: number
  retainedTurns?: TranscriptTurn[]
  primingTurns?: TranscriptTurn[]
  trigger?: { text: string; images?: string[] }
}

async function postAppChatDaemon(action: string, body: object): Promise<TruncateDaemonResult | null> {
  const lock = readLockFile()
  if (!lock?.port) return null
  try {
    return await httpPost(`http://127.0.0.1:${lock.port}/api/app-chat/${action}`, body, 10_000) as TruncateDaemonResult
  } catch {
    return null
  }
}

/**
 * 删除 / 重新回答（真截断）：计划与界面截断在 daemon 里，中间的上下文重置在这里做。
 * 顺序：出计划 → 正在拉起或回合进行中就拒绝（不动任何东西）→ 丢已投递消息 → 停掉挂着等下一条的
 * Agent（它手里的上下文还有要删的内容）→ 清上下文并种待搬运块、按保留轮次重建镜像 →
 * daemon 截界面记录 → 重新回答把原用户消息走正常发送链发出去，
 * 新会话首轮自动带上搬运块里的历史。重置上下文可重复执行，中途失败直接重试即可。
 */
export async function truncateAppChatConversation(
  sessionKey: string,
  anchorId: string,
  mode: "delete" | "regen",
): Promise<{ ok: boolean; error?: string; removedCount?: number }> {
  const plan = await postAppChatDaemon("truncate-plan", { sessionKey, anchorId, mode })
  if (!plan?.ok) return { ok: false, error: plan?.error ?? "Daemon 未运行，无法读取会话" }
  if (await isSessionInTurn(sessionKey) || launchReserved.has(sessionKey)) {
    return { ok: false, error: "会话正在处理，等这轮结束再操作" }
  }

  const dropped = await dropSessionMessages(sessionKey, {
    getQueue: getQueueMessages,
    deleteMessage: deleteQueueMessage,
    normalizeKey: normalizeSessionKey,
    log: (level, msg) => broadcastLog(`[Truncate] ${msg}`, level),
  }, "delivered")
  if (dropped > 0) broadcastLog(`[Truncate] ${sessionKey} 截断前丢弃 ${dropped} 条已投递给旧 Agent 的消息`, "INFO")

  if (isSessionAgentRunning(sessionKey)) await stopSessionAgent(sessionKey)
  resetTruncateSessionContext(sessionKey, plan.retainedTurns ?? [], plan.primingTurns ?? [])

  const applied = await postAppChatDaemon("truncate-apply", { sessionKey, anchorId, mode })
  if (!applied?.ok) return { ok: false, error: applied?.error ?? "已重置 Agent 上下文，但界面记录截断失败，请重试" }

  if (mode === "regen" && applied.trigger) {
    const sent = await postAppChatDaemon("send", {
      sessionKey,
      text: applied.trigger.text,
      ...(applied.trigger.images?.length ? { images: applied.trigger.images } : {}),
    })
    if (!sent?.ok) return { ok: false, error: sent?.error ?? "已截断，但原消息重新发送失败，请手动重发" }
  }
  return { ok: true, removedCount: applied.removedCount }
}

/**
 * 用户主动叫停（/x、/c stop、会话列表的停止）：丢掉已投递给旧 Agent 的消息 → 停 Agent。顺序和为什么要丢，见 stop-session.ts。
 * 所有「叫停」入口都走这一个，别各自调 stopSessionAgent；切模型这类停了要接着做的不走这里。
 */
export function stopSessionByUser(sessionKey: string, opts?: { clearQueue?: boolean }): Promise<StopSessionResult> {
  return stopSessionFlow(sessionKey, {
    getQueue: getQueueMessages,
    deleteMessage: deleteQueueMessage,
    normalizeKey: normalizeSessionKey,
    stopAgent: stopSessionAgent,
    endTurn: endTurnAfterStop,
    log: (level, msg) => broadcastLog(`[Stop] ${msg}`, level),
  }, opts)
}

// ── 准入：别人的会话还能不能进来 ─────────────────────────────
// 第一道闸在 daemon 入口（被拒的消息根本不入队）；这里是第二道：
// 升级前就在队列里的、设置后来才关掉的，到调度这一步再拦一次，积压直接丢弃、不通知对方。

export type SessionAdmission = { ok: true } | { ok: false; reason: AdmitDenyReason }

/**
 * 这个会话按通道的准入配置放不放行。只管飞书里「别人」的私聊和群：
 * 主用户、定时任务、临时会话、项目会话（含项目专属群）、应用内通道一律放行；
 * 找不到通道的不拦（启动时会按「通道不存在」报错，不在这里悄悄吞消息）。
 */
export function checkSessionAdmission(sessionKey: string, chatType: string | undefined): SessionAdmission {
  const other = resolveOthersSession(sessionKey, chatType)
  if (!other) return { ok: true }
  return admitChat(other.channel, other.scene, parseChatKey(other.chatKey).chatId, { ownedGroup: other.ownedGroup })
}

/**
 * 这个会话是不是「别人」的（其他人私聊 / 群聊）。主用户、定时任务、临时会话、项目会话（含项目专属群）、
 * 应用内通道、找不到通道的都不算，返回 undefined。准入和访客限制都认这一个判断。
 */
function resolveOthersSession(
  sessionKey: string,
  chatType: string | undefined,
): { channel: MessageChannel; scene: "dm" | "group"; chatKey: string; ownedGroup: boolean } | undefined {
  if (chatType !== "p2p" && chatType !== "group") return undefined
  if (projectIdFromSessionKey(sessionKey)) return undefined
  const channel = resolveChannelForSession(sessionKey)
  if (!channel || channel.type === "app") return undefined
  const scene = resolveChannelScene({
    mainUserEnabled: channel.mainUserEnabled,
    mainUserChatId: channel.mainUserChatId,
    sessionKey,
    chatType,
  })
  if (!scene || scene === "main") return undefined
  const chatKey = extractChatId(sessionKey)
  return { channel, scene, chatKey, ownedGroup: chatType === "group" && !!findProjectByGroupChat(chatKey) }
}

/**
 * 通道的访客限制变了（档位 / 额外开放的 MCP、Skill）：正在跑的别人的会话还带着旧的工具和 MCP，停掉。
 * 新消息进来时按新限制重新拉起（Resume 续上下文）。项目专属群、主用户、任务不动。
 */
export async function restartVisitorSessions(channelId: string): Promise<number> {
  let stopped = 0
  for (const s of getSessionAgentList()) {
    if (channelIdFromSessionKey(s.sessionKey) !== channelId || !isSessionAgentRunning(s.sessionKey)) continue
    const other = resolveOthersSession(s.sessionKey, s.chatType)
    if (!other || other.ownedGroup) continue
    broadcastLog(`[准入] 访客限制已变更，停止正在运行的会话以便按新限制重启: ${s.sessionKey}`, "WARN")
    await stopSessionAgent(s.sessionKey)
    stopped++
  }
  return stopped
}

/** 丢掉一个被拒会话在队列里的全部消息（不通知）。返回丢了几条 */
async function dropDeniedBacklog(sessionKey: string, queued: QueueMessageItem[], reason: AdmitDenyReason): Promise<number> {
  let n = 0
  for (const m of queued) {
    if (m.sessionKey !== sessionKey) continue
    if (await deleteQueueMessage(m.fileId)) n++
  }
  if (n > 0) broadcastLog(`[准入] 已丢弃 ${n} 条被拒会话的积压消息: ${sessionKey}（${denyReasonText(reason)}）`, "WARN")
  return n
}

/**
 * 通道的准入配置变了（设置页保存、/group deny）：把已经不被允许的别人的会话停掉，积压消息清掉。
 * 只动这个通道里的私聊 / 群会话，不碰主用户、任务和项目。
 */
export async function enforceChannelAccess(channelId: string): Promise<{ stopped: number; dropped: number }> {
  let stopped = 0
  let dropped = 0
  for (const s of getSessionAgentList()) {
    if (channelIdFromSessionKey(s.sessionKey) !== channelId) continue
    const adm = checkSessionAdmission(s.sessionKey, s.chatType)
    if (adm.ok || !isSessionAgentRunning(s.sessionKey)) continue
    broadcastLog(`[准入] 停止不再放行的会话: ${s.sessionKey}（${denyReasonText(adm.reason)}）`, "WARN")
    await stopSessionAgent(s.sessionKey)
    stopped++
  }
  const queued = await getQueueMessages()
  const bySession = new Map<string, AdmitDenyReason>()
  for (const m of queued) {
    if (!m.sessionKey || bySession.has(m.sessionKey) || channelIdFromSessionKey(m.sessionKey) !== channelId) continue
    const adm = checkSessionAdmission(m.sessionKey, m.chatType)
    if (!adm.ok) bySession.set(m.sessionKey, adm.reason)
  }
  for (const [sessionKey, reason] of bySession) dropped += await dropDeniedBacklog(sessionKey, queued, reason)
  return { stopped, dropped }
}

/**
 * 设置保存后，对比保存前后的通道配置（都要是套过默认值的）：
 * - 准入变了：别人不再被允许的会话停掉、积压消息丢掉；
 * - 访客限制变了（档位 / 额外开放的 MCP、Skill）：别人正在跑的会话停掉，下一条消息按新限制重启；
 * - 单次请求连续对话变了：把新值同步给在跑的 SDK 会话（空闲立即退、回合中在回合边界退），下一条消息按新设置拉起。
 * 新增的通道没有「变」可言，跳过。
 */
export async function applyChannelPolicyChanges(
  prev: readonly MessageChannel[],
  next: readonly MessageChannel[],
): Promise<void> {
  for (const n of next) {
    const p = prev.find((c) => c.id === n.id)
    if (!p) continue
    const label = n.name || n.id
    if (!sameChannelAccess(p, n)) {
      const r = await enforceChannelAccess(n.id)
      if (r.stopped > 0 || r.dropped > 0) broadcastLog(`[Channels] 「${label}」准入变更：已停止 ${r.stopped} 个会话，丢弃 ${r.dropped} 条积压消息`)
    }
    if (!sameVisitorLimits(p, n)) {
      const stopped = await restartVisitorSessions(n.id)
      if (stopped > 0) broadcastLog(`[Channels] 「${label}」访客限制变更：已停止 ${stopped} 个会话，下一条消息按新限制重启`)
    }
    // 单次请求连续对话变了：把新值同步给这个通道在跑的 SDK 会话（空闲立即退、回合中在边界退，下一条消息按新设置拉起）
    const singleRunChanged =
      (p.singleRunMain ?? false) !== (n.singleRunMain ?? false)
      || (p.singleRunOthers ?? false) !== (n.singleRunOthers ?? false)
      || normalizeSingleRunIdleMin(p.singleRunIdleMinMain) !== normalizeSingleRunIdleMin(n.singleRunIdleMinMain)
      || normalizeSingleRunIdleMin(p.singleRunIdleMinOthers) !== normalizeSingleRunIdleMin(n.singleRunIdleMinOthers)
    if (singleRunChanged) {
      const { listSdkWorkerSessionKeys, updateSdkWorkerSingleRun } = await import("./sdk-session-worker.js")
      const { resolveChannelSessionFlags } = await import("../src/shared/channel-types.js")
      let synced = 0
      for (const k of listSdkWorkerSessionKeys()) {
        if (resolveChannelForSession(k)?.id !== n.id) continue
        const audience: ChannelAudience = isOthersQueueSession(k) ? "others" : "main"
        if (updateSdkWorkerSingleRun(k, resolveChannelSessionFlags(n, audience))) synced++
      }
      if (synced > 0) broadcastLog(`[Channels] 「${label}」单次请求连续对话设置变更：已同步 ${synced} 个在跑会话，下一条消息生效`)
    }
  }
}

// ── Agent 启动 ─────────────────────────────────────────────

interface LaunchAgentParams {
  sessionKey: string
  chatType: ChatType
  meta?: LaunchMeta
  useMainWorkspace?: boolean
  senderOpenId?: string
  chatName?: string
  taskMessage?: string
  /** 显式指定通道（定时任务/工作流）；缺省从 sessionKey 的 chatKey 前缀解析 */
  channelId?: string
  workingDirectory?: string
  /** 调度时已知的队列 messageId（SDK bootstrap poll 预登记，防误换卡） */
  pendingMessageIds?: string[]
  /** 定时任务 outbound 投递目标 */
  notifySessionKey?: string
}

/** 解析项目绑定：sessionKey 带 project_，或 chatId 命中独立群 groupChatId */
function findBoundProject(sessionKey: string, chatId?: string) {
  const projId = projectIdFromSessionKey(sessionKey)
  if (projId) {
    const p = getProject(projId)
    if (p && !p.archivedAt) return p
  }
  const key = chatId || extractChatId(sessionKey)
  return key ? findProjectByGroupChat(key) : undefined
}

async function launchAgent(p: LaunchAgentParams): Promise<{ ok: boolean; error?: string }> {
  const { sessionKey, chatType, meta, senderOpenId, taskMessage } = p
  const scheduledTask = chatType === "task" ? scheduledTaskForSessionKey(sessionKey) : undefined
  const chatName = p.chatName || scheduledTask?.name
  const useMain = p.useMainWorkspace ?? (chatType === "p2p")
  // 任务的 meta.chatId 是结果的出站群，不代表会话归属：任务属不属于项目只看它自己的 sessionKey
  const chatRef = chatType === "task" ? extractChatId(sessionKey) : (meta?.chatId || extractChatId(sessionKey))
  const boundProject = findBoundProject(sessionKey, chatRef)
  // 项目会话 / 独立群：不算「其他人使用」，不注入数字身份，用主模型
  const projectOwned = chatType === "project" || !!boundProject || (chatType === "group" && !!findProjectByGroupChat(chatRef))

  // 会话人群：主用户私聊 + task/project/temp 系统会话归主，其余归其他人
  const audience: ChannelAudience = (useMain || chatType === "task" || chatType === "temp" || chatType === "project" || projectOwned) ? "main" : "others"
  // 通道与 Agent 资源解析（temp/task 的 sessionKey 无 ch_ 前缀时，从 meta.chatId 兜底）
  const channel: MessageChannel | undefined = getChannel(p.channelId)
    ?? resolveChannelForSession(sessionKey)
    ?? (meta?.chatId ? getChannel(parseChatKey(meta.chatId).channelId) : undefined)
  // 任务结果的出站通道：通知通道（旧任务可能单独存了 notifyChannelId），没有就是任务的通道
  const taskTarget = scheduledTask ? { ...scheduledTask, channelId: scheduledTask.channelId || channel?.id } : undefined
  const outboundChannel = taskTarget ? getChannel(taskNotifyChannelId(taskTarget)) : undefined
  const notifySessionKey = p.notifySessionKey?.trim()
    || (taskTarget ? resolveTaskOutboundChatKey(taskTarget, (outboundChannel ?? channel)?.mainUserChatId) : undefined)
  // 供应商与模型的解析规则在 resolveLaunchModel（会话管理页显示的有效模型和这里共用同一份）：
  // 供应商：会话级覆盖（/m p set）> 通道默认；模型：显式覆盖 > 会话存的 > 通道场景模型
  try {
    initSessionOverridesStore(app.getPath("userData"))
  } catch { /* store 未就绪时沿用通道配置 */ }
  const effModel = resolveLaunchModel({
    sessionKey,
    channel,
    audience,
    explicit: scheduledTask ? taskExplicitModel({ task: scheduledTask, channel, resolveResource: getAgentResource }) : undefined,
    resolveResource: getAgentResource,
  })
  const resourceId = effModel.resourceId
  const resource = getAgentResource(resourceId)
  if (resourceId && resource.id !== resourceId) {
    return { ok: false, error: `Agent 资源「${resourceId}」未找到，请在设置 → Agent 中确认并已保存通道配置` }
  }

  const isOwnTask = chatType === "task" || chatType === "temp" || chatType === "project" || projectOwned
  if (!useMain && !isOwnTask) {
    // 其他人私聊 / 群聊：按通道的准入配置放行（daemon 入口已拦过一道，这里是第二道，防配置刚改完的竞态与旧积压）
    const adm = admitChat(channel, chatType === "group" ? "group" : "dm", parseChatKey(chatRef).chatId)
    if (!adm.ok) {
      return { ok: false, error: `通道「${channel?.name ?? "未知"}」未向其他人开放（${denyReasonText(adm.reason)}）` }
    }
  }

  const skipIdentity = useMain || projectOwned || chatType === "task" || chatType === "temp"

  let workDir: string
  // 用户给会话选的目录（应用内临时会话）：目录没了不能悄悄建一个空的顶上，也不能退回临时文件夹让 Agent 在错的地方干活
  const boundDir = (p.workingDirectory || boundProject?.worktreePath) ? undefined : getSessionRecord(sessionKey)?.boundDir
  if (boundDir && !(fs.existsSync(boundDir) && fs.statSync(boundDir).isDirectory())) {
    return { ok: false, error: `会话选的目录不存在或不是目录：${boundDir}` }
  }
  if (p.workingDirectory) {
    workDir = p.workingDirectory
    if (!fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true })
  } else if (boundProject?.worktreePath) {
    workDir = boundProject.worktreePath
    if (!fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true })
  } else {
    const mainWs = (useMain || isOwnTask) ? effectiveWorkspaceDir(channel) : undefined
    workDir = resolveSessionWorkspaceDir({
      userDataDir: app.getPath("userData"),
      sessionKey,
      mainWorkspaceDir: mainWs,
      boundDir,
    }) ?? ""
    if (workDir && !fs.existsSync(workDir)) fs.mkdirSync(workDir, { recursive: true })
  }
  if (!workDir) return { ok: false, error: "工作目录未配置" }

  // 清理残留 workspace 注入
  cleanupWorkspaceDir(workDir)

  const model = effModel.model
  const modelParams = effModel.modelParams

  // 异源（其他人资源与主不同）且最终模型为空：跟随无意义，直接失败防串供应商
  // （放模型解析后：显式覆盖/会话 override 可补救通道空模型）
  if (audience === "others" && channel
    && resolveChannelResourceId(channel, "others") !== (channel.agentResourceId || "")
    && !model?.trim()) {
    return { ok: false, error: `通道「${channel.name}」其他人资源与主用户不同，请先为其他人选择模型` }
  }

  // 会话模式：保留会话、保持长连接对所有人群固定开（没有设置项）；task 执行完即结束，长连接强制关
  const { resolveChannelSessionFlags } = await import("../src/shared/channel-types.js")
  const sessionFlags = resolveChannelSessionFlags(channel, audience)
  const keepSession = true
  const persistentPoll = chatType !== "task"
  // 独立群即使入站 chatType=group，出站/提示词也按 project 语义（禁数字身份）
  const launchChatType: ChatType = projectOwned ? "project" : chatType
  const launchMeta = { ...meta, chatType: launchChatType }
  const includeAdmin = shouldIncludeAdminMcp(launchMeta, sessionKey, useMain)

  if (!isSupportedAgentResource(resource)) {
    return { ok: false, error: "请在设置 → Agent 中配置 Cursor SDK 或大模型资源，并绑定到通道" }
  }
  if (resource.type === "sdk" && !resource.apiKey?.trim()) {
    return { ok: false, error: "Cursor SDK API Key 未配置" }
  }

  const ownerChatId = meta?.chatId?.trim()
  if ((chatType === "temp" || chatType === "task") && ownerChatId?.includes("|")) {
    try {
      const { patchSessionRecord } = await import("../src/shared/session-overrides-store.js")
      initSessionOverridesStore(app.getPath("userData"))
      patchSessionRecord(sessionKey, {
        chatId: ownerChatId,
        workspaceDir: workDir,
        model,
        modelParams,
        resourceId: resource.id,
        updatedAt: Date.now(),
      })
    } catch { /* 落盘失败不阻断拉起 */ }
  }

  // 切供应商搬运：历史走 messages 前缀，task 只留真任务；launch 成功后才 consume，失败保留
  let launchHistoryTurns: import("./agent-engine/types.js").TranscriptTurn[] | undefined
  let newSession: boolean | undefined
  try {
    const { peekCarryover, pendingHistoryTurns, initCarryoverStore } = await import("./carryover.js")
    initCarryoverStore(app.getPath("userData"))
    const pending = peekCarryover(sessionKey)
    if (pending) {
      newSession = true
      launchHistoryTurns = pendingHistoryTurns(pending)
    }
  } catch { /* 无搬运则正常拉起 */ }

  const launched = await getAgentEngine(resource).launch({
    sessionKey,
    chatType: launchChatType,
    meta: launchMeta,
    workspaceDir: workDir,
    useMainWorkspace: skipIdentity,
    // 对外身份已由自定义规则替代，此处显式传空（阻断通道旧值与全局遗留值回退）
    digitalIdentityOverride: "",
    senderOpenId,
    chatName,
    taskMessage,
    historyTurns: launchHistoryTurns,
    notifySessionKey,
    model,
    modelParams,
    keepSession,
    persistentPoll,
    // 单次请求连续对话只在常驻会话里有意义：任务会话（persistentPoll 已强制关）和访客档由 launchSdkAgent 再兜一道
    singleRun: persistentPoll && sessionFlags.singleRun,
    singleRunIdleMin: sessionFlags.singleRunIdleMin,
    newSession,
    pendingMessageIds: p.pendingMessageIds,
    resource,
    channelId: channel?.id,
    includeAdmin,
    // 其他人的会话按通道的「访客 / 同我」档位限制能力；主人自己的会话不受限
    visitor: resolveVisitorLimits(channel, audience),
  })
  if (launched.ok && newSession) {
    try {
      const { consumeCarryover, initCarryoverStore } = await import("./carryover.js")
      initCarryoverStore(app.getPath("userData"))
      consumeCarryover(sessionKey)
    } catch { /* 幂等清理失败不影响 */ }
  }
  return launched
}

export async function launchSessionAgent(
  sessionKey: string, chatType: ChatType,
  meta?: LaunchMeta,
  useMainWorkspace?: boolean, senderOpenId?: string,
  pendingMessageIds?: string[],
): Promise<{ ok: boolean; error?: string }> {
  return launchAgent({ sessionKey, chatType, meta, useMainWorkspace, senderOpenId, pendingMessageIds })
}

/**
 * 手动触发定时任务（设置页「立即执行」/ IM 的 /t run）：投递规则（独立 / 绑定的 Agent 会话 / 通知方式）都在 daemon，
 * 和 cron 触发是同一套；这里只负责入队后立刻唤醒调度，不等下一次轮询。
 */
export async function triggerScheduledTaskNow(task: Pick<ScheduledTask, "id">): Promise<{ ok: boolean; error?: string }> {
  const lock = cachedLock()
  if (!lock?.port) return { ok: false, error: "daemon 未就绪" }
  const r = await triggerScheduledTaskViaDaemon(lock.port, task.id)
  if (!r.ok) return r
  await dispatchSessionAgents()
  return { ok: true }
}

export async function notifyChatFallback(chatId: string, text: string): Promise<void> {
  const lock = cachedLock()
  if (!lock?.port) return
  try {
    await httpPost(`http://127.0.0.1:${lock.port}/api/send-text`, { text, session_key: chatId }, 5000)
  } catch (e: unknown) {
    broadcastLog(`[WF Notify] 发送通知失败: ${e instanceof Error ? e.message : String(e)}`, "WARN")
  }
}

// ── Session 列表 ──────────────────────────────────────────

export function getSessionAgentList() {
  return listAllAgentSessions()
}

/** 未运行但可一键切换的会话：主会话 + 项目 + 常用目录（切换=只改路由，消息到达时自动拉起） */
function buildSwitchableSessions(
  chatId: string | undefined,
  running: { sessionKey: string }[],
  activeKey?: string,
): string[] {
  if (!chatId) return []
  const skip = new Set(running.map((r) => r.sessionKey))
  if (activeKey) skip.add(activeKey)
  const seen = new Set<string>()
  const out: string[] = []
  const push = (key: string) => {
    if (!key || skip.has(key) || seen.has(key)) return
    seen.add(key)
    out.push(key)
  }
  const channel = resolveChannelForSession(chatId)
  const mainDir = effectiveWorkspaceDir(channel)
  const bound = findProjectByGroupChat(chatId)
  // 专属群：只协作本群项目，目录会话/其它项目一律不列（切了也会被强制路由拉回）
  if (bound) {
    push(projectSessionKeyFor(bound, chatId) ?? "")
    return out.slice(0, 8)
  }
  if (mainDir) {
    const key = normalizeSessionKey(`${chatId}::${mainDir}`) || `${chatId}::${mainDir}`
    push(key)
  }
  // 只列接入了这个通道主聊天的项目：别的通道的项目、只接了专属群的项目，在这里看不到也切不过去
  // （这份清单是 /c 和「切会话」用的，必须是切得过去的；工作台会话树要看全部项目会话，另在 buildTabsSync 里按入口补全）
  for (const p of listProjectsForChat(chatId)) {
    push(projectSessionKeyFor(p, chatId) ?? "")
  }
  for (const dir of getChannelFavoriteWorkspaces(channel)) {
    const key = normalizeSessionKey(`${chatId}::${dir}`) || `${chatId}::${dir}`
    push(key)
  }
  return out.slice(0, 8)
}

type SessionListEntry = {
  sessionKey: string
  running?: ReturnType<typeof getSessionAgentList>[number]
  current: boolean
}

/**
 * 「项目还在不在」的查询函数（同一次列会话内共用，已查过的不再读盘）。
 * 项目库没就绪（初始化抛错）时一律当还在：宁可多列一条，也不能因为读不到项目就把所有项目会话藏起来。
 */
function projectExistsReader(): (projectId: string) => boolean {
  const known = new Map<string, boolean>()
  // 第一次问到项目时才初始化项目库：绝大多数会话列表里根本没有项目会话，不用每次都碰它
  let ready: boolean | undefined
  return (projectId) => {
    if (ready === undefined) {
      try {
        initProjectStore(app.getPath("userData"))
        ready = true
      } catch {
        ready = false
      }
    }
    if (!ready) return true
    let hit = known.get(projectId)
    if (hit === undefined) {
      hit = !!getProject(projectId)
      known.set(projectId, hit)
    }
    return hit
  }
}

/** Daemon routing.json 中登记过、属于该 chat 的 sessionKey（/c w set、/c new、launch 等） */
function listRoutedSessionKeysForChat(chatId: string): string[] {
  const ck = normalizeSessionKey(chatId) || chatId
  const keys = new Set<string>()
  // 无路由文件 → undefined，当作没有登记
  const routed = readRoutingFileView(app.getPath("userData"))?.sessionToChat ?? {}
  const projectExists = projectExistsReader()
  for (const [sk, bound] of Object.entries(routed)) {
    const norm = normalizeSessionKey(sk) || sk
    const boundNorm = bound ? (normalizeSessionKey(bound) || bound) : ""
    if (boundNorm === ck || bound === chatId || sessionBelongsToChat(norm, chatId)) {
      // 项目已经删了、路由里还留着它的登记（删项目时没清干净的存量）：会话由项目派生，项目没了就不是会话，
      // 列出来只会是一个只剩项目 id 当名字、点哪个删除都删不掉的空会话
      const pid = projectIdFromSessionKey(norm)
      if (pid && !projectExists(pid)) continue
      keys.add(norm)
    }
  }
  return [...keys].sort((a, b) => a.localeCompare(b))
}

/** /c ls 与首页 Tab 共用的扁平会话列表：当前 + 运行中 + 可切换 + 路由登记，去重 */
function buildSessionListForChat(
  chatId: string | undefined,
  activeKey?: string,
): SessionListEntry[] {
  const runningAll = getSessionAgentList()
  const running = chatId
    ? runningAll.filter((s) => sessionBelongsToChat(s.sessionKey, chatId) || (!!activeKey && s.sessionKey === activeKey))
    : runningAll
  const runningByKey = new Map(running.map((s) => [s.sessionKey, s]))
  const switchable = buildSwitchableSessions(chatId, running, activeKey)
  const seen = new Set<string>()
  const out: SessionListEntry[] = []
  const tasks = readTasksFromFile()
  const push = (sessionKey: string) => {
    const norm = normalizeSessionKey(sessionKey) || sessionKey
    if (!norm || seen.has(norm)) return
    // 任务跑完 / 被删后，daemon 里它的路由登记还在，但任务表里已经没有它：不是对话，列出来只会是一个删不掉的空会话
    if (isOrphanTaskSessionKey(norm, tasks)) return
    seen.add(norm)
    out.push({
      sessionKey: norm,
      running: runningByKey.get(norm) ?? runningByKey.get(sessionKey),
      current: !!activeKey && (norm === activeKey || sessionKey === activeKey),
    })
  }
  if (activeKey) push(activeKey)
  for (const s of running.sort((a, b) => a.sessionKey.localeCompare(b.sessionKey))) push(s.sessionKey)
  for (const key of switchable) push(key)
  if (chatId) {
    for (const sk of listRoutedSessionKeysForChat(chatId)) push(sk)
  }
  return out
}

/**
 * 用户给会话选的工作目录（应用内临时会话）：读一遍盘，返回按会话键查的函数，列会话时每个会话不用各读一遍。
 * 只用于展示，读不出来就当都没选。
 */
function boundDirReader(): (sessionKey: string) => string | undefined {
  try {
    initSessionOverridesStore(app.getPath("userData"))
    const sessions = readOverridesSnapshot().sessions
    return (sessionKey) => {
      const key = findStoredSessionKey(sessions, sessionKey)
      return key ? sessions[key]?.boundDir : undefined
    }
  } catch {
    return () => undefined
  }
}

function sessionListEntryToStatus(
  entry: SessionListEntry,
  index: number,
  qAll: QueueMessageItem[],
  now: number,
) {
  const channel = resolveChannelForSession(entry.sessionKey)
  const channelModel = resolveChannelModel(channel, "primary")
  const override = getSessionOverride(entry.sessionKey)
  const modelFields = tabModelFor(entry.sessionKey, entry.running)
  const s = entry.running ?? {
    sessionKey: entry.sessionKey,
    workspaceDir: boundDirReader()(entry.sessionKey) ?? workspaceDirFromSessionKey(entry.sessionKey),
    model: modelFields.model || override?.model || channelModel.model,
    modelParams: modelFields.modelParams ?? override?.modelParams ?? channelModel.modelParams,
  }
  return formatSessionStatusBlock(s, {
    index,
    current: entry.current,
    queueMessages: qAll,
    now,
    agentRunning: isSessionAgentRunning(entry.sessionKey),
    showType: false,
  })
}

function sameDirPath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/g, "").toLowerCase() === b.replace(/[\\/]+$/g, "").toLowerCase()
}

function boundChatIdForSession(sessionKey: string): string | undefined {
  const routed = readRoutingFileView(app.getPath("userData"))?.sessionToChat
  const norm = normalizeSessionKey(sessionKey) || sessionKey
  return routed?.[sessionKey] ?? routed?.[norm]
}

function sessionBelongsToChat(sessionKey: string, chatId: string): boolean {
  const sk = normalizeSessionKey(sessionKey) || sessionKey
  const ck = normalizeSessionKey(chatId) || chatId
  if (sk === ck) return true
  return sk.startsWith(`${ck}::`)
}

function scheduledTaskForSessionKey(sessionKey: string) {
  return findScheduledTaskBySessionKey(sessionKey, readTasksFromFile())
}

/**
 * 会话当前用的供应商 id（会话自己存的 > 所属通道按人群取的默认）。
 * 切换会话模型 / 供应商时拿它判断「是不是换了供应商」；定时任务的会话键凭键认不出，这里按任务表补上。
 */
export function currentResourceIdForSession(sessionKey: string): string {
  return resolveSessionResourceId({
    sessionKey,
    channel: resolveChannelForSession(sessionKey),
    chatType: scheduledTaskForSessionKey(sessionKey) ? "task" : undefined,
  })
}

function tabLabelForSession(
  sessionKey: string,
  running?: { workspaceDir?: string; chatName?: string },
  boundDir?: string,
): string {
  const task = scheduledTaskForSessionKey(sessionKey)
  if (task) return formatScheduledTaskLabel(task.name)
  const pid = projectIdFromSessionKey(sessionKey)
  if (pid) {
    const p = getProject(pid)
    // 项目会话就叫项目名：分支不拼进名字
    if (p) return p.name
    return pid
  }
  if (sessionKey.startsWith("temp_")) {
    return `临时 ${sessionKey.slice(5, 13)}`
  }
  const ws = boundDir || workspaceDirFromSessionKey(sessionKey) || running?.workspaceDir
  if (ws) {
    const channel = resolveChannelForSession(sessionKey)
    const mainDir = effectiveWorkspaceDir(channel)
    const base = dirBaseName(ws)
    const branch = readGitBranchCached(ws)
    const mainTag = mainDir && sameDirPath(mainDir, ws) ? "（主）" : ""
    return `${base}${mainTag}${branch ? ` · ${branch}` : ""}`
  }
  return running?.chatName || sessionKey.slice(0, 28)
}

function sessionTabKind(sessionKey: string): SessionTabItem["kind"] {
  if (scheduledTaskForSessionKey(sessionKey)) return "task"
  if (projectIdFromSessionKey(sessionKey)) return "project"
  if (sessionKey.startsWith("temp_")) return "temp"
  const ws = workspaceDirFromSessionKey(sessionKey)
  if (!ws) return "other"
  const channel = resolveChannelForSession(sessionKey)
  const mainDir = effectiveWorkspaceDir(channel)
  if (mainDir && sameDirPath(mainDir, ws)) return "main"
  return "dir"
}

/**
 * 对话页「这个会话的定时」要知道当前会话是谁：项目会话取项目 id，主会话取它所属的通道。
 * 判「主会话」和会话列表的 tab 同一口径（sessionTabKind），所以界面上标成主会话的那个才会匹配到用户任务。
 */
export function scheduleContextForSession(sessionKey: string): SessionScheduleContext {
  const key = normalizeSessionKey(sessionKey) || sessionKey
  const projectId = projectIdFromSessionKey(key)
  const mainOfChannelId = !projectId && sessionTabKind(key) === "main" ? resolveChannelForSession(key)?.id : undefined
  return { sessionKey: key, ...(projectId ? { projectId } : {}), ...(mainOfChannelId ? { mainOfChannelId } : {}) }
}

function isMainSessionKey(sessionKey: string, chatId: string): boolean {
  const ws = workspaceDirFromSessionKey(sessionKey)
  if (!ws) return false
  const channel = resolveChannelForSession(chatId)
  const mainDir = effectiveWorkspaceDir(channel)
  return !!mainDir && sameDirPath(mainDir, ws)
}

/** 飞书/微信的主会话是私聊的固定落点，不可删；应用内对话没有这层路由语义，主目录会话与其它会话一样可删（删除即清除通道的主目录配置） */
function isProtectedMainSession(sessionKey: string, chatId: string): boolean {
  if (resolveChannelForSession(chatId)?.type === "app") return false
  return isMainSessionKey(sessionKey, chatId)
}

export function isDeletableSession(sessionKey: string, chatId: string): boolean {
  if (!sessionKey?.trim() || !chatId) return false
  if (projectIdFromSessionKey(sessionKey)) return false
  if (isProtectedMainSession(sessionKey, chatId)) return false
  return true
}

function resolveMainSessionKey(chatId: string): string | undefined {
  const channel = resolveChannelForSession(chatId)
  const mainDir = effectiveWorkspaceDir(channel)
  if (!mainDir) return chatId
  return normalizeSessionKey(`${chatId}::${mainDir}`) || `${chatId}::${mainDir}`
}

/** 退出项目会话：清当前项目指针，活跃路由回主工作目录会话；返回回到的会话信息供回复展示 */
export async function leaveProjectSession(
  port: number,
  chatId: string,
): Promise<{ sessionKey?: string; workspaceDir?: string; branch?: string }> {
  setCurrentProjectId(null, chatId)
  const mainKey = resolveMainSessionKey(chatId)
  if (mainKey) await syncActiveSession(port, chatId, mainKey)
  const ws = mainKey ? workspaceDirFromSessionKey(mainKey) : undefined
  return {
    sessionKey: mainKey,
    workspaceDir: ws,
    branch: ws ? readGitBranch(ws) : undefined,
  }
}

/**
 * 项目归档后，把停在它上面的飞书 / 微信聊天挪回各自通道的主会话。
 * 归档只改项目上的标记，聊天的「当前会话」指针不动：飞书私聊停在这个项目上，
 * 之后发给私聊的普通消息还会进它的会话（入站路由对 ::project_ 后缀的活跃会话原样尊重，不看归档），
 * 在已归档项目的工作目录里干活；定时任务结果等出站卡片也会被标成它发的。
 * 不动的：
 *  - 应用内通道：它的指针每次发消息都会重设，界面上选哪个会话也不靠它；
 *  - 项目自己的专属群：归档后仍可以 /p use 回去继续，群里的对话不该被悄悄换走。
 * 返回被挪走的聊天键。daemon 没起来 / 读不到活跃会话表时什么都不做。
 */
export async function releaseProjectRoutes(
  port: number,
  project: { id: string; bindings?: ProjectBinding[] },
): Promise<string[]> {
  let sessions: Record<string, string> | undefined
  try {
    const res = (await httpGet(`http://127.0.0.1:${port}/api/active-sessions`)) as { sessions?: Record<string, string> } | null
    sessions = res?.sessions
  } catch {
    return []
  }
  const moved: string[] = []
  for (const [chatKey, sessionKey] of Object.entries(sessions ?? {})) {
    if (projectIdFromSessionKey(sessionKey) !== project.id) continue
    if (projectGroupChatMatches(project, chatKey)) continue
    const channel = resolveChannelForSession(chatKey)
    if (!channel || channel.type === "app") continue
    const mainKey = resolveMainSessionKey(chatKey)
    if (!mainKey) continue
    if (await syncActiveSession(port, chatKey, mainKey)) moved.push(chatKey)
  }
  return moved
}

/** 生成某会话的完整状态块（同 /s 当前对话段），供 /p leave 等场景复用 */
export async function formatCurrentSessionBlock(
  sessionKey: string,
  workspaceDir?: string,
  blockOpts?: { hideWorkspace?: boolean },
): Promise<string> {
  const matched = getSessionAgentList().find((s) => s.sessionKey === sessionKey)
  const qMsgs = await getQueueMessages()
  const channel = resolveChannelForSession(sessionKey)
  const eff = resolveEffectiveModel(sessionKey, channel, "primary", matched)
  const rec = getSessionRecord(sessionKey)
  const ws = matched?.workspaceDir
    || workspaceDir
    || rec?.workspaceDir
    || resolveSessionWorkspaceDir({
      userDataDir: app.getPath("userData"),
      sessionKey,
      mainWorkspaceDir: effectiveWorkspaceDir(channel),
      boundDir: rec?.boundDir,
    })
  const chatType = matched?.chatType
    ?? (sessionKey.startsWith("temp_") ? "temp" : scheduledTaskForSessionKey(sessionKey) ? "task" : undefined)
  return formatSessionStatusBlock({
    sessionKey,
    chatType,
    workspaceDir: ws,
    chatName: matched?.chatName,
    pid: matched?.pid,
    model: eff.model,
    modelParams: eff.modelParams,
    startedAt: matched?.startedAt,
  }, {
    current: true,
    queueMessages: qMsgs.filter((m) => m.sessionKey === sessionKey),
    agentRunning: !!matched,
    showType: false,
    hideWorkspace: blockOpts?.hideWorkspace,
  })
}

/** 界面按会话键管理（激活 / 删除）时，会话所属通道的主用户聊天；口径见 resolveManageChatId */
function manageChatIdFor(sessionKey: string): ManageChatResolution {
  return resolveManageChatId(
    sessionKey,
    getChannels().filter((c) => c.enabled !== false),
    getSessionRecord(sessionKey)?.chatId,
  )
}

/** 删会话 / 删项目前，确认框要列出会一并删掉的任务：和 deleteUserSession、executeProjectDelete 删的是同一批 */
export function listTasksBoundToDelete(target: SessionTaskTarget): BoundTaskBrief[] {
  if ("projectId" in target) {
    initProjectStore(app.getPath("userData"))
    const project = getProject(target.projectId)
    return project ? listBoundTasks(projectScheduleContexts(project)) : []
  }
  return listBoundTasks([scheduleContextForSession(target.sessionKey)])
}

/** 删除会话：停止 Agent、清 Resume、移出常用目录、一并删掉挂在它上面的定时任务；若当前活跃则回主会话。项目会话请用 /p del。 */
export async function deleteUserSession(
  sessionKey: string,
  chatId?: string,
): Promise<{ ok: boolean; error?: string; label?: string; removedTasks?: BoundTaskBrief[] }> {
  const key = sessionKey?.trim()
  if (!key) return { ok: false, error: "sessionKey 不能为空" }

  const lock = cachedLock()
  if (!lock?.port) return { ok: false, error: "服务未运行" }

  // 没指定聊天时（界面直接发来会话键）按会话自己所属的通道解析，不能取「第一个绑了主用户的通道」
  let resolvedChatId = chatId
  if (!resolvedChatId) {
    const owner = manageChatIdFor(key)
    if (!owner.ok) return { ok: false, error: owner.error }
    resolvedChatId = owner.chatId
  }

  // 项目会话由项目表派生，只清上下文的话列表项不会消失，反而像是没生效
  if (projectIdFromSessionKey(key)) {
    return { ok: false, error: "项目会话请用 /p del 删除" }
  }
  if (isProtectedMainSession(key, resolvedChatId)) {
    return { ok: false, error: "主会话不可删除" }
  }
  const wasMainSession = isMainSessionKey(key, resolvedChatId)

  const label = tabLabelForSession(key)
  // 先于 purgeSessionEntry 解析：会话记录被清掉后，无通道前缀的 key 就查不到所属通道了
  const ownerChannel = resolveChannelForSession(key)
  // 同理：是不是某个通道的主会话，也要靠会话记录里的通道判断
  const taskContext = scheduleContextForSession(key)

  if (isSessionAgentRunning(key)) await stopSessionAgent(key)
  resetAllSessionContext(key)
  purgeSessionEntry(app.getPath("userData"), key)
  clearAgentFailStreaks(key)
  previousActiveSessionMap.delete(key)

  const ws = workspaceDirFromSessionKey(key)
  if (ws && ownerChannel) removeWorkspaceFromChannelFavorites(ownerChannel.id, ws)

  const activeKey = await getCurrentActiveSession(lock.port, resolvedChatId)
  if (activeKey === key) {
    const mainKey = resolveMainSessionKey(resolvedChatId)
    // 没配主目录时 resolveMainSessionKey 回的是裸 chatId，不是真实会话，不能当活跃会话；活跃指向由下面的 purgeSessionRouting 清掉
    if (mainKey && mainKey !== resolvedChatId) {
      await syncActiveSession(lock.port, resolvedChatId, mainKey)
      setCurrentProjectId(null, resolvedChatId)
    }
  }
  await purgeSessionRouting(lock.port, key)

  // 主目录会话由通道的主目录配置派生，只清运行态的话下次刷新又会冒出来，所以连配置一起清（须在上面的活跃会话回落之后）
  if (wasMainSession && ownerChannel) {
    updateChannel(ownerChannel.id, { workspaceDir: "" })
    await pushChannelRuntimeToDaemon()
  }

  return { ok: true, label, removedTasks: await removeBoundTasks([taskContext]) }
}

export type SessionTabItem = {
  sessionKey: string
  label: string
  kind: "main" | "project" | "dir" | "temp" | "task" | "other"
  running: boolean
  current: boolean
  removable?: boolean
  /** 项目会话：项目已归档（对话页和手机端把它收进最下面的「已归档」分组）；其它会话没有这个字段 */
  archived?: boolean
  /** 工作目录所在 git 仓库的当前分支；非目录会话或不是仓库时缺省 */
  branch?: string
  /** 用户给这个会话选的工作目录（应用内临时会话）；没选过缺省，此时目录要看会话键 */
  boundDir?: string
  model?: string
  modelParams?: string
  resourceId?: string
  /** LLM 会话当前有效的推理档（off 不推理）；非 LLM 会话缺省 */
  thinkingLevel?: string
  /**
   * 能不能在工作台里「激活」（把主聊天的当前会话切过去）。缺省可以；
   * false = 切不过去：项目专属群里的项目会话，它的入口是那个群，主聊天里进不去，列出来只为看状态、换模型、停止。
   */
  activatable?: boolean
}

/**
 * 这批会话里，哪些项目已归档（项目 id 集合）。没有项目会话时不碰盘；
 * 项目记录读不到（已删除、store 还没就绪）按没归档算，别因为读不到就把会话藏进归档分组。
 */
function archivedProjectIds(sessionKeys: readonly string[]): Set<string> {
  const ids = new Set<string>()
  for (const key of sessionKeys) {
    const id = projectIdFromSessionKey(key)
    if (id) ids.add(id)
  }
  const archived = new Set<string>()
  if (ids.size === 0) return archived
  try { initProjectStore(app.getPath("userData")) } catch { return archived }
  // 只问「归没归档」：按文件 mtime 缓存，不是每次刷新都把全部项目文件读一遍
  for (const id of ids) {
    if (isProjectArchived(id)) archived.add(id)
  }
  return archived
}

function tabBranchFor(sessionKey: string, running?: { workspaceDir?: string }, boundDir?: string): string | undefined {
  const ws = boundDir || workspaceDirFromSessionKey(sessionKey) || running?.workspaceDir
  return ws ? readGitBranchCached(ws) : undefined
}

/** 未运行会话也要能显示模型：跑着的用实时值，否则回落到 override，最后是通道默认 */
function tabModelFor(
  sessionKey: string,
  running?: { model?: string; modelParams?: string; resourceId?: string },
): { model?: string; modelParams?: string; resourceId?: string } {
  if (running?.model) return { model: running.model, modelParams: running.modelParams, ...(running.resourceId ? { resourceId: running.resourceId } : {}) }
  // 定时任务的会话键是裸任务 id，凭键认不出所属通道，下面「按会话键找通道」的回落对它不成立（任务没配模型时就整行空着）：
  // 按任务绑定的通道、任务自己配的模型解析，和真实拉起（launchAgent）走同一套规则
  const task = scheduledTaskForSessionKey(sessionKey)
  if (task) {
    try { initSessionOverridesStore(app.getPath("userData")) } catch { /* store 未就绪时沿用通道配置 */ }
    return taskTabModel({ sessionKey, task, channels: getChannels(), resolveResource: getAgentResource })
  }
  const ov = getSessionOverride(sessionKey)
  if (ov) return { model: ov.model, modelParams: ov.modelParams, ...(ov.resourceId ? { resourceId: ov.resourceId } : {}) }
  const fallback = resolveChannelModel(resolveChannelForSession(sessionKey), "primary")
  return fallback.model ? { model: fallback.model, modelParams: fallback.modelParams } : {}
}

/** 会话当前有效的推理档：供应商按 tabModelFor 同口径解析（通道默认模型没带供应商时补通道主供应商），档位裁决复用 LLM 引擎那一套 */
function tabThinkingFor(sessionKey: string, modelInfo: ReturnType<typeof tabModelFor>): string | undefined {
  if (!modelInfo.model) return undefined
  const resId = modelInfo.resourceId ?? currentResourceIdForSession(sessionKey)
  return sessionThinkingLevelFor(resId ? getAgentResource(resId) : undefined, modelInfo.model, sessionKey)
}

/**
 * 草稿会话还没进会话树，按会话键读它的有效模型和当前分支，口径与会话树里的 tab 一致。
 * 分支只认用户选的工作目录（boundDir）：草稿会话键里的是临时文件夹，用它读分支永远读不到，
 * 选了 git 目录的草稿会话要先在这里把分支带回去，界面才显示得出分支选择、也才知道当前分支。
 */
export function resolveSessionModels(
  sessionKeys: string[],
): Record<string, ReturnType<typeof tabModelFor> & { branch?: string; thinkingLevel?: string }> {
  const boundDirOf = boundDirReader()
  return Object.fromEntries(sessionKeys.map((sessionKey) => {
    const branch = tabBranchFor(sessionKey, undefined, boundDirOf(sessionKey))
    const info = tabModelFor(sessionKey)
    const thinkingLevel = tabThinkingFor(sessionKey, info)
    return [sessionKey, { ...info, ...(branch ? { branch } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) }]
  }))
}

/**
 * 一个聊天的 tab 列表。整段只读、同步：每个 tab 要查好几次会话记录（模型、所属通道、目录），
 * 不共用一份快照的话，每查一次就要重新读盘（几百个会话就是 N×N 次读文件，会卡住主进程）。
 * 对话页和手机端每隔几秒就刷新一次会话树，这里慢了整个界面都跟着慢。
 * 调用方可以把多个聊天放进同一个 withOverridesSnapshot 里，让它们共用一份快照。
 */
function buildTabsSync(chatId: string | undefined, activeKey: string | undefined, extraProjectTabs: readonly ExtraProjectTab[] = []): SessionTabItem[] {
  const tabs: SessionTabItem[] = withOverridesSnapshot(() => {
    const list = chatId ? buildSessionListForChat(chatId, activeKey) : []
    const extraByKey = appendExtraProjectEntries(list, extraProjectTabs)
    const boundDirOf = boundDirReader()
    const archivedIds = archivedProjectIds(list.map((e) => e.sessionKey))
    return list.map((entry) => {
      const boundDir = boundDirOf(entry.sessionKey)
      const projectId = projectIdFromSessionKey(entry.sessionKey)
      const extra = extraByKey.get(entry.sessionKey)
      const modelInfo = tabModelFor(entry.sessionKey, entry.running)
      const thinkingLevel = tabThinkingFor(entry.sessionKey, modelInfo)
      return {
        sessionKey: entry.sessionKey,
        label: tabLabelForSession(entry.sessionKey, entry.running, boundDir) + (extra?.labelSuffix ?? ""),
        kind: sessionTabKind(entry.sessionKey),
        running: isSessionAgentRunning(entry.sessionKey),
        current: entry.current,
        removable: (!!chatId && isDeletableSession(entry.sessionKey, chatId)) || sessionTabKind(entry.sessionKey) === "project",
        ...(projectId && archivedIds.has(projectId) ? { archived: true } : {}),
        branch: tabBranchFor(entry.sessionKey, entry.running, boundDir),
        ...(boundDir ? { boundDir } : {}),
        ...modelInfo,
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(extra?.kind === "group" ? { activatable: false } : {}),
      }
    })
  })
  return disambiguateTabLabels(tabs)
}

/**
 * 工作台会话树里，项目接入的每个入口各有一条项目会话，要列在入口所属的通道下面，空闲的也列（要在界面上换模型）。
 * 主聊天的会话清单（buildSessionListForChat）只会有接入了「主聊天」的项目，而且排在前 8 条之内；
 * 只接了专属群的项目、被 8 条截掉的，都靠这里补进 tab 清单。
 */
type ExtraProjectTab = {
  sessionKey: string
  /** 来自项目的哪种入口；group 的会话入口是那个群，主聊天里激活不了 */
  kind: ProjectBinding["kind"]
  /** 同一个项目在这个通道下有好几条会话时，专属群的那条带上这个后缀，不然几行一个名字分不清 */
  labelSuffix?: string
}

/** 这个通道下，项目接入的所有会话（见 ExtraProjectTab）；projects 由调用方一次读好，整棵树共用 */
function projectTabsForChannel(projects: readonly Project[], channelId: string, mainChatKey?: string): ExtraProjectTab[] {
  const out: ExtraProjectTab[] = []
  for (const p of projects) {
    const sessions = projectSessionsForChannel(p, channelId, mainChatKey)
    for (const s of sessions) {
      out.push({
        sessionKey: s.sessionKey,
        kind: s.kind,
        ...(sessions.length > 1 && s.kind === "group" ? { labelSuffix: "（专属群）" } : {}),
      })
    }
  }
  return out
}

/** 把清单里还没有的项目会话补到 list 末尾（就地改）；返回补进去的（按规范化后的会话键） */
function appendExtraProjectEntries(list: SessionListEntry[], extras: readonly ExtraProjectTab[]): Map<string, ExtraProjectTab> {
  const added = new Map<string, ExtraProjectTab>()
  if (extras.length === 0) return added
  const seen = new Set(list.map((e) => e.sessionKey))
  const runningByKey = new Map(getSessionAgentList().map((s) => [normalizeSessionKey(s.sessionKey) || s.sessionKey, s]))
  for (const x of extras) {
    const key = normalizeSessionKey(x.sessionKey) || x.sessionKey
    if (seen.has(key)) continue
    seen.add(key)
    list.push({ sessionKey: key, running: runningByKey.get(key), current: false })
    added.set(key, x)
  }
  return added
}

/** 读全部项目（供会话树按通道摆项目会话）；项目库还没就绪时当没有 */
function readAllProjects(): Project[] {
  try {
    initProjectStore(app.getPath("userData"))
    return listProjects()
  } catch {
    return []
  }
}

async function buildTabsForChat(chatId: string, port: number): Promise<{ activeKey?: string; tabs: SessionTabItem[] }> {
  const activeKey = (await getCurrentActiveSession(port, chatId)) ?? undefined
  return { activeKey, tabs: buildTabsSync(chatId, activeKey) }
}

/**
 * 目录 tab 的 label 只取末段目录名，D:\workspace\cp-scheduling 与 D:\bugfix\cp-scheduling
 * 会渲染成两行一模一样的文字。同名的补上父目录再区分。
 */
function disambiguateTabLabels(tabs: SessionTabItem[]): SessionTabItem[] {
  const dirOf = new Map<string, string>()
  for (const t of tabs) {
    const ws = t.boundDir || workspaceDirFromSessionKey(t.sessionKey)
    if (ws) dirOf.set(t.sessionKey, ws)
  }
  const dupLabels = new Set(
    tabs.map((t) => t.label).filter((l, i, all) => all.indexOf(l) !== i),
  )
  if (dupLabels.size === 0) return tabs
  const peers = [...dirOf.values()]
  return tabs.map((t) => {
    const ws = dirOf.get(t.sessionKey)
    if (!ws || !dupLabels.has(t.label)) return t
    const suffix = t.label.slice(dirBaseName(ws).length)
    return { ...t, label: `${disambiguatePathLabel(ws, peers)}${suffix}` }
  })
}

/** 首页常用会话：对齐 /c（主用户 chat 下活跃 + 可切换） */
export async function listMainSessionTabs(): Promise<{
  ok: boolean
  chatId?: string
  activeKey?: string
  tabs: SessionTabItem[]
  error?: string
}> {
  const lock = cachedLock()
  if (!lock?.port) return { ok: false, error: "服务未运行", tabs: [] }
  const chatId = await resolveMainChatId(lock.port)
  if (!chatId) return { ok: false, error: "未绑定主用户", tabs: [] }
  const { activeKey, tabs } = await buildTabsForChat(chatId, lock.port)
  return { ok: true, chatId, activeKey, tabs }
}

/** 首页通道树：按配置通道聚合主用户 tabs + 全量运行会话 */
export async function listDashboardTree(): Promise<{
  ok: boolean
  channels: {
    channelId: string
    name: string
    mainUserChatId?: string
    mainTabs: SessionTabItem[]
    activeKey?: string
  }[]
  running: ReturnType<typeof getSessionAgentList>
  error?: string
}> {
  const lock = cachedLock()
  const channels = getChannels().filter((c) => c.enabled !== false)
  const port = lock?.port
  const plan = channels.map((c) => {
    const rawMain = c.mainUserEnabled ? (c.mainUserChatId?.trim() || undefined) : undefined
    // 配置里是裸 chatId；会话/路由用 ch_xxx|chatId
    return { c, mainUserChatId: rawMain ? makeChatKey(c.id, rawMain) : undefined }
  })
  // 先并行问各通道的当前会话（要等 daemon 的 HTTP），再把所有通道的 tab 放进同一份快照里一次算完：
  // 以前每个通道各等一次、各读一遍盘，通道越多越慢
  const actives = await Promise.all(plan.map(async ({ mainUserChatId }): Promise<{ ok: true; activeKey?: string } | { ok: false }> => {
    if (!mainUserChatId || !port) return { ok: false }
    try {
      return { ok: true, activeKey: (await getCurrentActiveSession(port, mainUserChatId)) ?? undefined }
    } catch {
      return { ok: false }
    }
  }))
  // 项目会话按它接入的入口摆在各自通道下：接了几个通道 / 群，就在每个通道下各有一条，空闲的也列（要在界面上换模型）。
  // 项目只读一遍，所有通道共用
  const projects = readAllProjects()
  const out = withOverridesSnapshot(() => plan.map(({ c, mainUserChatId }, i) => {
    const active = actives[i]
    try {
      const projectTabs = projectTabsForChannel(projects, c.id, mainUserChatId)
      if (!mainUserChatId || !active.ok) {
        // 没有主聊天 / 问不到当前会话：主聊天的会话列不出来，但项目会话来自项目库，照样列
        const mainTabs = projectTabs.length > 0 ? buildTabsSync(undefined, undefined, projectTabs) : []
        return { channelId: c.id, name: c.name, mainUserChatId, mainTabs, activeKey: undefined as string | undefined }
      }
      return { channelId: c.id, name: c.name, mainUserChatId, mainTabs: buildTabsSync(mainUserChatId, active.activeKey, projectTabs), activeKey: active.activeKey }
    } catch {
      return { channelId: c.id, name: c.name, mainUserChatId, mainTabs: [] as SessionTabItem[], activeKey: undefined as string | undefined }
    }
  }))
  return {
    ok: true,
    channels: out,
    running: lock?.port
      ? getSessionAgentList().map((s) => {
          const task = scheduledTaskForSessionKey(s.sessionKey)
          if (!task) return s
          return {
            ...s,
            chatName: s.chatName || task.name,
            channelId: task.channelId,
          }
        })
      : [],
    error: lock?.port ? undefined : "服务未运行",
  }
}

/** 与 /c <序号> 相同：只改路由指针，不强制拉起 */
export async function switchMainSession(sessionKey: string): Promise<{ ok: boolean; error?: string }> {
  const key = sessionKey?.trim()
  if (!key) return { ok: false, error: "sessionKey 不能为空" }
  const lock = cachedLock()
  if (!lock?.port) return { ok: false, error: "服务未运行" }
  // 按会话自己所属的通道找主用户聊天：多个通道时，不能把第一个通道的当前会话指针指到别的通道的会话上
  const owner = manageChatIdFor(key)
  if (!owner.ok) return { ok: false, error: owner.error }
  const chatId = owner.chatId
  const pid = projectIdFromSessionKey(key)
  if (pid) {
    const proj = getProject(pid)
    const bound = findProjectByGroupChat(chatId)
    if (bound && bound.id !== pid) {
      return { ok: false, error: "当前为项目专属群，不能切换其它项目" }
    }
    // 项目没接入这个聊天：不能把它的会话切到这个聊天上（会话属于项目接入的那个入口，不能被别的通道拿走）
    if (proj && !canEnterProjectFromChat(proj, chatId)) {
      return { ok: false, error: "这个项目没有接入当前通道，请到它接入的聊天里操作，或先在设置的项目管理里绑定" }
    }
  }
  await syncActiveSession(lock.port, chatId, key)
  // 当前项目只记在通道的主聊天上（专属群里的项目由群自己认，store 里不会记）
  if (pid) setCurrentProjectId(pid, chatId)
  return { ok: true }
}

// ── /chat 命令处理 ────────────────────────────────────────

async function handleChatWorkspaceSubcommand(
  tokens: string[],
  port: number,
  messageId: string,
  chatId?: string,
  patchMessageId?: string,
): Promise<void> {
  const reply = (ok: boolean, msg: string, buttons?: { label: string; cmd: string }[]) =>
    reportCommandResult(port, messageId, ok, msg, chatId, buttons, patchMessageId ? { patchMessageId } : undefined)
  const wsChannel = chatId ? getChannel(parseChatKey(chatId).channelId) : undefined
  const wsArgs = tokens.slice(2)

  if (wsArgs.length === 0 || wsArgs[0] === "info" || wsArgs[0] === "ls") {
    const d = effectiveWorkspaceDir(wsChannel) || "(未配置)"
    const b = d !== "(未配置)" ? readGitBranch(d) : undefined
    const info = b ? `📁 当前工作目录: ${d}\n🌿 分支: ${b}` : `📁 当前工作目录: ${d}`
    const favDirs = getChannelFavoriteWorkspaces(wsChannel)
    const lastSeg = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p
    const wsBtns = favDirs.map((dir) => {
      const parts = dir.split(/[\\/]/).filter(Boolean)
      const name = parts.pop() ?? dir
      const dup = favDirs.some((o) => o !== dir && lastSeg(o) === name)
      const parent = parts.pop()
      const branch = readGitBranch(dir)
      const short = branch
        ? `${name} · ${branch}`
        : (dup && parent ? `${name}·${parent}` : name)
      return { label: `📂 ${short}`.slice(0, 40), cmd: `/c w set ${dir}` }
    })
    const body = wsBtns.length
      ? `${info}\n\n💡 /c w set <路径> 切换目录；也可点下方常用目录`
      : `${info}\n\n💡 /c w — 查看当前 · /c w set <路径> — 切换目录`
    await reply(true, body, wsBtns.length ? wsBtns : undefined)
    return
  }

  let newDir = ""
  if (wsArgs[0] === "set" && wsArgs.length >= 2) {
    newDir = wsArgs.slice(1).join(" ").trim()
  } else if (/[\\/]/.test(wsArgs.join(" "))) {
    newDir = wsArgs.join(" ").trim()
  } else {
    await reply(false, "💡 /c w 工作目录\n🔹 /c w — 查看当前\n🔹 /c w set <路径> — 切换目录")
    return
  }

  if (!chatId) {
    await reply(false, "❌ 无法识别当前通道")
    return
  }
  const w = path.normalize(newDir.trim()).replace(/[\\/]+$/, "")
  if (!/[\\/]/.test(w) || !fs.existsSync(w) || !fs.statSync(w).isDirectory()) {
    await reply(false, `❌ 目录不存在或不是有效路径: ${w}`)
    return
  }
  const sessionKey = normalizeSessionKey(`${chatId}::${w}`) || `${chatId}::${w}`
  const activeKey = await getCurrentActiveSession(port, chatId)
  const curSk = await resolveEffectiveSessionKey(chatId, "p2p", port)
  const inProject = !!(curSk && projectIdFromSessionKey(curSk))
  if (activeKey === sessionKey && !inProject) {
    await reply(true, `📂 当前已在该目录会话: ${w}`)
    return
  }
  if (inProject) setCurrentProjectId(null, chatId)
  const synced = await syncActiveSession(port, chatId, sessionKey)
  if (!synced) {
    await reply(false, "❌ 会话路由绑定失败（请重试 /c w）")
    return
  }
  const running = isSessionAgentRunning(sessionKey)
  broadcastLog(`[指令 /c w] 已切换到 ${w}${inProject ? "（已退出项目会话）" : ""}`, "INFO")
  const block = await formatCurrentSessionBlock(sessionKey, w)
  const hint = running
    ? "💡 后续消息将路由到此会话（Agent 已在运行）"
    : "💡 已切换到此目录；下一条消息到达时自动拉起（有历史则恢复上下文）"
  const head = inProject
    ? "🔀 已切换目录会话（已退出项目会话）"
    : "🔀 已切换目录会话"
  await reply(true, [head, "", block, "", hint].join("\n"))
}

export async function handleChatCommand(
  tokens: string[],
  port: number,
  messageId: string,
  chatId?: string,
  patchMessageId?: string,
  senderOpenId?: string,
): Promise<void> {
  const reply = (ok: boolean, msg: string, buttons?: { label: string; cmd: string }[]) => reportCommandResult(port, messageId, ok, msg, chatId, buttons, patchMessageId ? { patchMessageId } : undefined)
  const sub = tokens[1]?.toLowerCase()

  const activeKey = chatId ? await getCurrentActiveSession(port, chatId) : undefined
  const list = buildSessionListForChat(chatId, activeKey)

  if (!sub || sub === "ls" || sub === "list") {
    if (list.length === 0) { await reply(true, "📭 当前没有会话"); return }
    const channel = chatId ? resolveChannelForSession(chatId) : undefined
      if (channel) {
        const resource = getAgentResource(channel.agentResourceId)
        if (resource) void warmupAgentModels(resource, channel, channel.model, channel.modelParams)
      }
    const qAll = await getQueueMessages()
    const now = Date.now()
    // 每个会话都要查记录（模型、通道、目录）：共用一份快照，不各读一遍盘
    const blocks = withOverridesSnapshot(() => list.map((entry, i) => sessionListEntryToStatus(entry, i + 1, qAll, now)))
    const chatBtns: { label: string; cmd: string }[] = [{ label: "🔄 刷新", cmd: "/c ls" }]
    if (chatId) {
      const mainKey = resolveMainSessionKey(chatId)
      if (mainKey && mainKey !== chatId && mainKey !== activeKey) chatBtns.push({ label: "🏠 主会话", cmd: "/c main" })
    }
    list.slice(0, 10).forEach((_e, i) => {
      chatBtns.push({ label: `#${i + 1}`, cmd: `/c ${i + 1}` })
    })
    const usage = "💡 点序号切换 · /c w 切目录 · /c main 回主会话 · /c stop/del/new …"
    const parts = [`📋 会话列表 (${list.length})`, "", blocks.join("\n\n"), "", usage]
    await reply(true, parts.filter((x, i, a) => !(x === "" && a[i - 1] === "")).join("\n"), chatBtns)
    return
  }

  // 一键切回主会话：只改路由指针，项目/其他会话留在后台不动（区别于 /p leave 的清项目指针）
  if (sub === "main" || sub === "home" || sub === "0") {
    if (!chatId) { await reply(false, "❌ 无法定位会话来源"); return }
    const mainKey = resolveMainSessionKey(chatId)
    if (!mainKey || mainKey === chatId) { await reply(false, "❌ 未配置主工作目录，无法定位主会话"); return }
    if (activeKey === mainKey) {
      const ws = workspaceDirFromSessionKey(mainKey)
      const stalePid = getCurrentProjectId(chatId)
      if (stalePid) setCurrentProjectId(null, chatId)
      const lines = ["🏠 当前已在主会话"]
      if (stalePid) lines.push(`已清除残留的项目指针（${stalePid}）`)
      if (ws) lines.push(`主工作目录: ${ws}`)
      await reply(true, lines.join("\n"))
      return
    }
    setCurrentProjectId(null, chatId)
    const fromProject = activeKey ? projectIdFromSessionKey(activeKey) : null
    await syncActiveSession(port, chatId, mainKey)
    const ws = workspaceDirFromSessionKey(mainKey)
    const block = await formatCurrentSessionBlock(mainKey, ws)
    const head = fromProject
      ? "🏠 已切回主会话（项目留在后台，随时 /p use 或点项目按钮回去）"
      : "🏠 已切回主会话"
    const btns: { label: string; cmd: string }[] = [{ label: "切换会话 /c", cmd: "/c" }]
    if (fromProject) btns.push({ label: "退出项目 /p leave", cmd: "/p leave" })
    await reportCommandResult(port, messageId, true, [head, "", block].join("\n"), chatId, btns, {
      cardTitle: buildSessionCardTitle({ workspaceDir: ws }),
      sessionKey: mainKey,
      ...(patchMessageId ? { patchMessageId } : {}),
    })
    return
  }

  if (sub === "w" || sub === "workspace") {
    await handleChatWorkspaceSubcommand(tokens, port, messageId, chatId, patchMessageId)
    return
  }

  if (sub === "new") {
    const taskMsg = tokens.slice(2).join(" ").trim()
    if (!taskMsg) { await reply(false, "💡 用法：/c new <任务描述>\n例如：/c new 帮我检查一下服务器状态"); return }
    if (!chatId) {
      await reply(false, "❌ 无法识别当前通道")
      return
    }
    const lock = cachedLock()
    if (!lock?.port) {
      await reply(false, "❌ 服务未运行")
      return
    }
    const curSk = await resolveEffectiveSessionKey(chatId, "p2p", port)
    const inProject = !!(curSk && projectIdFromSessionKey(curSk))
    if (inProject) setCurrentProjectId(null, chatId)

    const { sessionKey, workspaceDir: w } = createTempChatSession(app.getPath("userData"), chatId)

    const synced = await syncActiveSession(port, chatId, sessionKey)
    if (!synced) {
      await reply(false, "❌ 会话路由绑定失败（请重试 /c new）")
      return
    }

    const channelId = parseChatKey(chatId).channelId
    const enq = await enqueueToSession(lock.port, sessionKey, taskMsg, "p2p", {
      channelId,
      chatId,
      messageId,
      senderOpenId,
      senderType: "user",
    })
    if (!enq.ok) {
      await reply(false, `❌ 入队失败: ${enq.error ?? "未知错误"}`)
      return
    }
    await dispatchSessionAgents()

    const running = isSessionAgentRunning(sessionKey)
    const block = await formatCurrentSessionBlock(sessionKey, w)
    const head = inProject ? "🔀 已切换目录会话（已退出项目会话）" : "🔀 已切换目录会话"
    const hint = running
      ? "💡 后续消息将路由到此会话（Agent 已在运行）"
      : "💡 已切换到此目录；下一条消息到达时自动拉起（有历史则恢复上下文）"
    await reportCommandResult(port, messageId, true, [head, "", block, "", hint].join("\n"), chatId, undefined, {
      sessionKey,
      cardTitle: buildSessionCardTitle({ sessionKey, workspaceDir: w }),
      ...(patchMessageId ? { patchMessageId } : {}),
    })
    return
  }

  if (sub === "stop") {
    const idx = parseInt(tokens[2], 10)
    if (isNaN(idx) || idx < 1 || idx > list.length) {
      await reply(false, `❌ 无效序号，范围 1-${list.length}`)
      return
    }
    const entry = list[idx - 1]
    if (!isSessionAgentRunning(entry.sessionKey)) {
      await reply(false, `❌ #${idx} 未在运行`)
      return
    }
    await stopSessionByUser(entry.sessionKey)
    if (patchMessageId) {
      await handleChatCommand(["/c", "ls"], port, messageId, chatId, patchMessageId)
      return
    }
    await reply(true, `✅ 已停止会话 #${idx}: ${entry.running?.chatName || tabLabelForSession(entry.sessionKey, entry.running)}`)
    return
  }

  if (sub === "del" || sub === "delete" || sub === "rm") {
    const idx = parseInt(tokens[2], 10)
    if (isNaN(idx) || idx < 1 || idx > list.length) {
      await reply(false, `❌ 无效序号，范围 1-${list.length}`)
      return
    }
    const result = await deleteUserSession(list[idx - 1].sessionKey, chatId)
    if (!result.ok) {
      await reply(false, `❌ ${result.error ?? "删除失败"}`)
      return
    }
    if (patchMessageId) {
      await handleChatCommand(["/c", "ls"], port, messageId, chatId, patchMessageId)
      return
    }
    await reply(true, appendTasksNote(`🗑 已删除会话 #${idx}${result.label ? `: ${result.label}` : ""}`, result.removedTasks ?? []))
    return
  }

  const idx = parseInt(sub, 10)
  if (!isNaN(idx)) {
    if (idx < 1 || idx > list.length) {
      await reply(false, `❌ 无效序号，范围 1-${list.length}`)
      return
    }
    const entry = list[idx - 1]
    if (chatId) {
      await syncActiveSession(port, chatId, entry.sessionKey)
      const pid = projectIdFromSessionKey(entry.sessionKey)
      if (pid) setCurrentProjectId(pid, chatId)
    }
    if (patchMessageId) {
      await handleChatCommand(["/c", "ls"], port, messageId, chatId, patchMessageId)
      return
    }
    const qAll = await getQueueMessages()
    const block = sessionListEntryToStatus(entry, idx, qAll, Date.now())
    const hint = isSessionAgentRunning(entry.sessionKey)
      ? "💡 后续消息将路由到此会话"
      : "💡 该会话未运行，下一条消息会自动拉起（有历史则恢复上下文）"
    await reply(true, `🔀 已切换到会话 #${idx}\n\n${block}\n\n${hint}`)
    return
  }

  await reply(false, ["💡 /c 子命令（全称 /chat）","🔹 /c ls — 列出会话","🔹 /c w — 工作目录（/c w set <路径>）","🔹 /c <序号> — 切换到指定会话","🔹 /c main — 一键切回主会话","🔹 /c stop <序号> — 停止指定会话","🔹 /c del <序号> — 删除指定会话","🔹 /c new <描述> — 创建新临时会话"].join("\n"))
}

// ── 僵尸 Agent 检测 ──────────────────────────────────────

const ZOMBIE_REPLY_SILENCE_MS = 20 * 60 * 1000

async function isZombieAgent(sessionKey: string): Promise<boolean> {
  const lock = cachedLock()
  if (!lock?.port) return false
  try {
    const sk = encodeURIComponent(sessionKey)
    const [replyRes, msgRes] = await Promise.all([
      httpGet(`http://127.0.0.1:${lock.port}/api/session-last-reply?sessionKey=${sk}`) as Promise<{ lastReplyAt?: number | null }>,
      httpGet(`http://127.0.0.1:${lock.port}/api/session-earliest-msg?sessionKey=${sk}`) as Promise<{ earliestMsgTime?: number | null }>,
    ])
    const earliestMsgTime = msgRes?.earliestMsgTime ?? null
    if (earliestMsgTime === null) return false
    // Agent 有运行时活动（SDK/LLM 流事件）就不算僵尸——正在干长活未回消息是正常状态
    const agentActivityAt = getSessionAgentList().find((s) => s.sessionKey === sessionKey)?.lastActivityAt ?? 0
    const startedAt = getSessionAgentList().find((s) => s.sessionKey === sessionKey)?.startedAt ?? 0
    const lastActiveTime = Math.max(replyRes?.lastReplyAt ?? 0, startedAt, agentActivityAt)
    const startTime = Math.max(earliestMsgTime, lastActiveTime)
    return Date.now() - startTime > ZOMBIE_REPLY_SILENCE_MS
  } catch {
    return false
  }
}

// ── 会话调度主循环 ────────────────────────────────────────

let dispatching = false

function enqueueSessionLaunch(sessionKey: string, launches: Promise<void>[], fn: () => Promise<void>): boolean {
  if (!tryReserveLaunch(sessionKey)) return false
  // 拉起抛异常必须上报：否则 Promise.allSettled 静默吞掉，只剩"正在启动"刷屏
  launches.push(wrapLaunch(sessionKey, async () => {
    try {
      await fn()
    } catch (e: unknown) {
      await reportLaunchOutcome(sessionKey, { ok: false, error: e instanceof Error ? e.message : String(e) })
    }
  }))
  return true
}

function sessionLaunchBusy(sessionKey: string): boolean {
  return isSessionAgentRunning(sessionKey)
}

/** 拉起前重读队列：从读快照到拉起之间这批消息可能已被确认，按过期快照拉起的 Agent 无活可干 */
async function sessionStillQueued(sessionKey: string): Promise<boolean> {
  const sessions = await getQueueSessions()
  return sessions.some((s) => s.sessionKey === sessionKey)
}

/** 规划 + launch 全程互斥，避免 tick 重叠重复拉起 */
export async function dispatchSessionAgents(): Promise<void> {
  if (dispatching) return
  dispatching = true
  try {
    const launches = await _planSessionLaunches()
    if (launches.length > 0) await Promise.allSettled(launches)
  } finally {
    dispatching = false
  }
}

async function _planSessionLaunches(): Promise<Promise<void>[]> {
  const config = getConfig()
  const sessions = await getQueueSessions()
  const queueMsgs = await getQueueMessages()
  const pendingIdsBySession = new Map<string, string[]>()
  for (const m of queueMsgs) {
    if (!m.sessionKey || !m.messageId) continue
    const ids = pendingIdsBySession.get(m.sessionKey) ?? []
    ids.push(m.messageId)
    pendingIdsBySession.set(m.sessionKey, ids)
  }
  const pendingFor = (sessionKey: string) => pendingIdsBySession.get(sessionKey)
  const launches: Promise<void>[] = []

  const feishuOn = (config.channels ?? []).some((c) => c.enabled && c.type === "feishu")
  const groupKeys = sessions.filter((s) => s.chatType === "group").map((s) => extractChatId(s.sessionKey))
  if (groupKeys.length > 0 && feishuOn) await fetchChatNames(groupKeys)

  for (const { sessionKey, chatType, senderOpenId, hasPending } of sessions) {
    // 有新 .qmsg 时无视各类失败冷却，立即重试；仅 .claimed 重投遵守退避
    if (!hasPending && agentFailCooldownRemaining(sessionKey) > 0) continue
    if (!hasPending && launchFailCooldownRemaining(sessionKey) > 0) continue
    if (sessionLaunchBusy(sessionKey)) {
      if (await isZombieAgent(sessionKey)) {
        broadcastLog(`[Agent] ${sessionKey} 疑似僵尸(队列有消息且 ${ZOMBIE_REPLY_SILENCE_MS / 60_000}min 无回复消息)，强制终止并重启`, "WARN")
        await stopSessionAgent(sessionKey)
        await new Promise((r) => setTimeout(r, 1000))
      } else {
        continue
      }
    }

    if (!(await sessionStillQueued(sessionKey))) {
      broadcastLog(`[Agent] ${sessionKey} 拉起前重读队列已空，放弃本次拉起（调度快照已过期）`)
      continue
    }

    const chatId = extractChatId(sessionKey)
    const mainUser = isMainUser(chatId, chatType)

    // 裸 id 会话（临时/定时任务）：按队列 chatType 拉起；cwd 在 AppData/workspaces/
    if (!sessionKey.includes("|") && !sessionKey.includes("::")) {
      const launchType: ChatType = chatType === "task" ? "task" : "temp"
      const resumableT = hasResumableAgentSession(sessionKey)
      // 队列唤醒必须带回任务绑定的通道，否则 getAgentResource(undefined) 会回落默认 SDK
      const task = readTasksFromFile().find((t) => t.id === sessionKey)
      const channelId = resolveTaskChannelId(task, getChannels())
      const ownerChat = boundChatIdForSession(sessionKey)
      if (enqueueSessionLaunch(sessionKey, launches, async () => {
        const r = await launchAgent({
          sessionKey,
          chatType: launchType,
          meta: { chatId: ownerChat?.includes("|") ? ownerChat : sessionKey, chatType: launchType },
          channelId,
          pendingMessageIds: pendingFor(sessionKey),
        })
        if (!r.ok) await reportLaunchOutcome(sessionKey, r)
      })) {
        broadcastLog(`[Agent] 任务会话 ${sessionKey} 有新消息，正在启动Agent（${resumableT ? "Resume 恢复上下文" : "全新会话"}/${launchType}${channelId ? `/${channelId}` : ""}）`)
      }
      continue
    }

    // 项目专属会话：必须按项目语义拉起（worktree 目录 + project 类型 + Resume），
    // 否则会被当成 p2p 在主工作目录新建会话——工作目录、提示词、上下文全错
    const projId = projectIdFromSessionKey(sessionKey)
    const proj = projId ? getProject(projId) : undefined
    if (proj) {
      // 拉起前确认项目目录还在；不在就拦下并节流提醒（Agent 在不存在的目录里起不来）
      const co = await ensureProjectDir(proj)
      if (!co.ok) {
        broadcastLog(`[Agent] 项目「${proj.name}」目录不可用，暂缓拉起: ${co.error}`, "WARN")
        const lastAt = projectDirNotifyAt.get(sessionKey) ?? 0
        if (Date.now() - lastAt > 10 * 60_000) {
          projectDirNotifyAt.set(sessionKey, Date.now())
          await notifyChat(sessionKey, [
            `⚠️ 项目「${proj.name}」的目录不可用，消息暂无法处理：`,
            co.error,
            "",
            "把目录恢复后重发消息即可",
          ].join("\n"))
        }
        continue
      }
      const resumableP = hasResumableAgentSession(sessionKey)
      if (enqueueSessionLaunch(sessionKey, launches, async () => {
        const r = await launchAgent({
          sessionKey,
          chatType: "project",
          chatName: `📦 ${proj.name}`,
          workingDirectory: proj.worktreePath,
          meta: { chatId, chatType: "project" },
          channelId: parseChatKey(chatId).channelId,
          taskMessage: resumableP ? undefined : buildProjectSessionPrompt(proj, { gitPrinciples: getConfig().gitPrinciples }),
          pendingMessageIds: pendingFor(sessionKey),
        })
        if (!r.ok) await reportLaunchOutcome(sessionKey, r)
      })) {
        broadcastLog(`[Agent] 项目「${proj.name}」有新消息，正在启动Agent（${resumableP ? "Resume 恢复上下文" : "全新会话"}）`)
      }
      continue
    }

    // 准入第二道闸：升级前入队的、或设置后来关掉的，积压消息直接丢弃，不起 Agent、不通知对方
    if (!mainUser) {
      const adm = checkSessionAdmission(sessionKey, chatType)
      if (!adm.ok) {
        await dropDeniedBacklog(sessionKey, queueMsgs, adm.reason)
        continue
      }
    }

    if (feishuOn && chatType === "p2p" && senderOpenId?.startsWith("ou_") && !chatNameCache.has(senderOpenId)) {
      await fetchUserNames([senderOpenId], parseChatKey(chatId).channelId)
    }

    const userName = senderOpenId ? chatNameCache.get(senderOpenId) : undefined
    // 私聊对方的名字按聊天键记下来：会话清单里这个会话空闲后，凭它还认得出是谁
    rememberP2pNames([{ sessionKey, chatType, senderOpenId }])
    const chatName = chatNameCache.get(chatId) || userName
    const resumable = hasResumableAgentSession(sessionKey)
    const p2pName = userName || resolveSessionChatName(sessionKey, undefined, senderOpenId) || chatId
    const label = chatType === "group"
      ? `群聊 ${chatName ? `「${chatName}」` : chatId}`
      : (mainUser ? `主用户私聊${userName ? ` (${userName})` : ""}` : `私聊 ${p2pName}`)
    const meta: LaunchMeta = { chatId, chatType: chatType as "p2p" | "group" }
    if (enqueueSessionLaunch(sessionKey, launches, async () => {
      const result = await launchSessionAgent(sessionKey, chatType as "p2p" | "group", meta, mainUser, senderOpenId, pendingFor(sessionKey))
      if (result.ok && chatId !== sessionKey) {
        const lock = cachedLock()
        if (lock?.port) {
          const cur = await getCurrentActiveSession(lock.port, chatId)
          if (!cur || cur === chatId) await syncActiveSession(lock.port, chatId, sessionKey)
        }
      }
      if (!result.ok) await reportLaunchOutcome(sessionKey, result)
    })) {
      broadcastLog(`[Agent] ${label} 有新消息，正在启动Agent（${resumable ? "Resume 恢复上下文" : "全新会话"}）${mainUser ? "(主工作目录)" : ""}`)
    }
  }
  return launches
}

// ── 初始化 ────────────────────────────────────────────────

export function initSessionDispatcher(): void {
  setChatNameResolver((chatId) => chatNameCache.get(chatId))
  setChatNameStored((chatId) => chatNameBook.get(chatId))
  // 名字查不到（如 bot 缺通讯录权限）时，用「通道名·访客」代替裸 sessionKey
  setChatNameFallback((chatId) => {
    const channel = getChannel(parseChatKey(chatId).channelId)
    return channel?.name ? `${channel.name}·访客` : undefined
  })
  const redispatchOnIdle = () => { void dispatchSessionAgents().catch(() => {}) }
  setAllAgentIdleHandlers(redispatchOnIdle)
}

