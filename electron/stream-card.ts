import { readLockFile, httpPost } from "./daemon-client"
import { resolveChannelForSession } from "./config-store"
import { pushUiLog } from "./ui-logger"
import {
  chatIdFromSessionKey,
  resolveChannelAudience,
  resolveChannelSessionFlags,
} from "../src/shared/channel-types.js"
import { LarkSender } from "../src/shared/lark-core.js"
import type { PollPhaseReason } from "../src/shared/poll-protocol.js"

export interface StreamToolEntry {
  callId: string
  name: string
  status: "running" | "completed" | "error"
  summary: string
  startedAt?: number
  ms?: number
}

export type StreamSegment =
  | { type: "thinking"; text: string; startedAt?: number; ms?: number }
  | { type: "tools"; tools: StreamToolEntry[] }
  | { type: "reply"; text: string }
  | { type: "todos"; items: StreamTodoItem[] }

export interface StreamTodoItem {
  id?: string
  content: string
  status: string
}

export interface StreamAgg {
  segments: StreamSegment[]
  dirty: boolean
  timer: ReturnType<typeof setTimeout> | null
  ensured: boolean
  cardId?: string
  lastFlushAt: number
  inflight: Promise<void>
  finished: boolean
  gateOpen: boolean
  /** 断线挂起：刷帧但不 finish，下一轮开始时清掉旧段落、同卡重新流式 */
  suspended?: boolean
  bornAt: number
}

export interface StreamCardPayload {
  segments: Array<
    | { type: "thinking"; text: string; ms?: number }
    | { type: "tools"; tools: { name: string; status: string; summary?: string; ms?: number }[] }
    | { type: "reply"; text: string }
    | { type: "todos"; items: { content: string; status: string }[] }
  >
}

export interface StreamPollPhaseState {
  blocking: boolean
  nonBlocking: boolean
}

export interface StreamCardHost {
  sessionKey: string
  streamAgg: StreamAgg | null
  /** poll 静默期（仅 LLM 引擎有，见 PollPhaseHost）：阻塞期间关着流式卡的门 */
  pollPhase?: StreamPollPhaseState
  /** 页脚展示用模型名（finish 时随卡下发） */
  modelLabel?: string
  /** SDK todos 跨换卡快照 */
  todoSnapshot?: StreamTodoItem[] | null
  /** Resume 持久化 cardId（SDK/LLM 各自实现） */
  patchStreamCardId?: (cardId: string | undefined, opts?: { onlyIf?: string }) => void
}

/**
 * 带 poll 静默期的宿主（目前只有 LLM 引擎）：宿主 worker 阻塞 poll 期间（由 SSE poll-phase 同步），
 * 流式卡不收文本，免得上一回合的迟到事件写进已收口 / 将换掉的卡。
 * SDK 引擎的回合边界由 worker 直接控制（openStreamForSdkTurn），不需要静默期。
 */
export interface PollPhaseHost extends StreamCardHost {
  pollPhase: StreamPollPhaseState
  /** poll 已见 messageId：区分新消息 vs 重投 */
  seenMessageIds: Set<string>
}

export interface PollPhaseEventPayload {
  blocking?: boolean
  reason?: PollPhaseReason
  messageIds?: string[]
}

const STREAM_FLUSH_MS = 400
const STREAM_MIN_INTERVAL_MS = 200
const TOOL_ARG_SUMMARY_KEYS = [
  "command", "path", "target_notebook", "pattern", "glob_pattern", "file_path",
  "image_path", "url", "query", "question", "text", "description", "name",
  "toolName", "tool_name", "serverName", "server",
]
const TOOL_SUMMARY_MAX = 120

/** 流式卡承载输出的通道类型：飞书（卡片）与应用内对话（界面分段）；微信没有 */
function carriesStreamCard(ch: { type: string } | undefined): boolean {
  return ch?.type === "feishu" || ch?.type === "app"
}

export function isFeishuStreamEnabled(sessionKey: string): boolean {
  const ch = resolveChannelForSession(sessionKey)
  return !!ch && carriesStreamCard(ch) && resolveChannelSessionFlags(ch, audienceOf(sessionKey, ch)).showThinking
}

/** 仅看通道类型（有流式卡才有 agg）：正文收集与 agg 存活只认它，与思考开关无关；名称沿用「飞书」，实际含应用内对话 */
export function isFeishuChannel(sessionKey: string): boolean {
  return carriesStreamCard(resolveChannelForSession(sessionKey))
}

/** 独立定时任务（chatType=task）不走流式卡，仅 MCP 投递 */
export function shouldUseFeishuStreamAgg(sessionKey: string, chatType?: string): boolean {
  if (chatType === "task") return false
  return isFeishuChannel(sessionKey)
}

function audienceOf(sessionKey: string, ch?: { mainUserEnabled?: boolean; mainUserChatId?: string }) {
  return resolveChannelAudience({
    mainUserEnabled: ch?.mainUserEnabled,
    mainUserChatId: ch?.mainUserChatId,
    chatKey: chatIdFromSessionKey(sessionKey),
    sessionKey,
  })
}

function isShowThinkingEnabled(sessionKey: string): boolean {
  const ch = resolveChannelForSession(sessionKey)
  if (!ch) return true
  return resolveChannelSessionFlags(ch, audienceOf(sessionKey, ch)).showThinking
}

/** 思考关闭且零正文时的收口占位，避免空卡幽灵（与 daemon 侧同文案，共用变量） */
function ensureFinishPlaceholder(agg: StreamAgg, sessionKey: string): void {
  if (isShowThinkingEnabled(sessionKey)) return;
  const hasReply = agg.segments.some((s) => s.type === "reply" && s.text.trim());
  if (hasReply) return;
  agg.segments.push({ type: "reply", text: LarkSender.THINKING_ONLY_PLACEHOLDER });
  agg.dirty = true;
}

export { isShowThinkingEnabled }

export function newStreamAgg(gateOpen = false): StreamAgg {
  return {
    segments: [],
    dirty: false,
    timer: null,
    ensured: false,
    lastFlushAt: 0,
    inflight: Promise.resolve(),
    finished: false,
    gateOpen,
    suspended: false,
    bornAt: Date.now(),
  }
}

function dropEmptyTail(stream: StreamAgg): void {
  while (stream.segments.length) {
    const last = stream.segments[stream.segments.length - 1]
    if (last.type === "thinking" && !last.text.trim()) { stream.segments.pop(); continue }
    if (last.type === "reply" && !last.text.trim()) { stream.segments.pop(); continue }
    if (last.type === "tools" && !last.tools.length) { stream.segments.pop(); continue }
    break
  }
}

export function sealLastThinking(stream: StreamAgg): void {
  const last = stream.segments[stream.segments.length - 1]
  if (last?.type !== "thinking" || last.ms != null) return
  last.ms = last.startedAt != null ? Date.now() - last.startedAt : 0
}

export function sealAllThinking(agg: StreamAgg): void {
  for (const seg of agg.segments) {
    if (seg.type !== "thinking") continue
    if (seg.ms != null || seg.startedAt == null) continue
    seg.ms = Date.now() - seg.startedAt
  }
}

/** 已结束的 thinking 段写入固定 ms，避免后续 flush 继续涨表 */
export function sealClosedThinking(agg: StreamAgg): void {
  const last = agg.segments.length - 1
  for (let i = 0; i < agg.segments.length; i++) {
    const seg = agg.segments[i]
    if (seg.type !== "thinking") continue
    if (seg.ms != null || seg.startedAt == null) continue
    if (i === last) continue
    seg.ms = Date.now() - seg.startedAt
  }
}

export function sealRunningTools(agg: StreamAgg): void {
  for (const seg of agg.segments) {
    if (seg.type !== "tools") continue
    for (const t of seg.tools) {
      if (t.status !== "running") continue
      t.status = "completed"
      if (t.startedAt != null) t.ms = Date.now() - t.startedAt
    }
  }
}

export function enqueueThinking(stream: StreamAgg, text: string): void {
  if (!text) return
  dropEmptyTail(stream)
  const last = stream.segments[stream.segments.length - 1]
  if (last?.type === "thinking" && last.ms == null) {
    last.text += text
    stream.dirty = true
    return
  }
  if (last?.type === "thinking") {
    stream.segments.push({ type: "thinking", text, startedAt: Date.now() })
    stream.dirty = true
    return
  }
  sealLastThinking(stream)
  stream.segments.push({ type: "thinking", text, startedAt: Date.now() })
  stream.dirty = true
}

/** 入队正文：与上一块 reply 合并，否则新开 */
export function enqueueReply(stream: StreamAgg, text: string): void {
  if (!text) return
  dropEmptyTail(stream)
  sealLastThinking(stream)
  const last = stream.segments[stream.segments.length - 1]
  if (last?.type === "reply") {
    last.text += text
    stream.dirty = true
    return
  }
  stream.segments.push({ type: "reply", text })
  stream.dirty = true
}

/** 同卡重试前的清屏：挂起卡的旧段落全部丢掉，后续输出在同一张卡上从零流式；卡号与队列位置不变 */
export function clearStreamSegmentsForRetry(stream: StreamAgg): void {
  const hadSegments = stream.segments.length > 0
  stream.segments = []
  stream.suspended = false
  if (!hadSegments) return
  stream.dirty = true
  if (stream.timer) {
    clearTimeout(stream.timer)
    stream.timer = null
  }
}

export function summarizeToolArgs(args: unknown): string {
  if (!args || typeof args !== "object") return ""
  const rec = args as Record<string, unknown>
  let text = ""
  for (const key of TOOL_ARG_SUMMARY_KEYS) {
    const v = rec[key]
    if (typeof v === "string" && v.trim()) { text = v.trim(); break }
  }
  if (!text) {
    const nested = mcpCallPayload(args).inner
    if (nested) text = summarizeToolArgs(nested)
  }
  if (!text) {
    try { text = JSON.stringify(rec) } catch { return "" }
    if (text === "{}") return ""
  }
  text = text.replace(/\s+/g, " ")
  return text.length > TOOL_SUMMARY_MAX ? `${text.slice(0, TOOL_SUMMARY_MAX)}…` : text
}

function mcpCallPayload(args: unknown): { tool?: string; server?: string; inner?: Record<string, unknown> } {
  if (!args || typeof args !== "object") return {}
  const rec = args as Record<string, unknown>
  let tool: string | undefined
  for (const key of ["tool", "toolName", "tool_name"]) {
    const v = rec[key]
    if (typeof v === "string" && v.trim()) { tool = v.trim(); break }
  }
  const server = (typeof rec.serverName === "string" ? rec.serverName
    : typeof rec.server === "string" ? rec.server : undefined)?.trim()
  const inner = rec.args && typeof rec.args === "object" && !Array.isArray(rec.args)
    ? rec.args as Record<string, unknown>
    : undefined
  return { tool, server, inner }
}

function formatPrefixedMcpToolName(raw: string): string | null {
  const name = raw.trim()
  if (!name || name === "mcp") return null

  if (name.startsWith("mcp__")) {
    const rest = name.slice(5)
    const idx = rest.indexOf("_")
    if (idx > 0) return `${rest.slice(0, idx)} · ${rest.slice(idx + 1)}`
  }

  const knownServers = ["lk-harness-admin", "lk-harness"]
  for (const srv of knownServers.sort((a, b) => b.length - a.length)) {
    const prefix = `${srv}_`
    if (name.startsWith(prefix)) return `${srv} · ${name.slice(prefix.length)}`
  }

  const idx = name.indexOf("_")
  if (idx > 0 && idx < name.length - 1) {
    return `${name.slice(0, idx)} · ${name.slice(idx + 1)}`
  }
  return null
}

function bareToolNameFromDisplay(name: string, args?: unknown): string {
  const fromArgs = mcpToolName(args)
  if (fromArgs) return fromArgs
  const formatted = formatPrefixedMcpToolName(name)
  if (formatted) {
    const sep = formatted.indexOf(" · ")
    if (sep >= 0) return formatted.slice(sep + 3)
  }
  return name.trim()
}

function resolveToolDisplayName(name: string, args: unknown): string {
  const raw = name.trim()
  const isTask = /^task$/i.test(raw) || /^task\b/i.test(raw)
  if (args && typeof args === "object") {
    const rec = args as Record<string, unknown>
    if (isTask) {
      const desc = typeof rec.description === "string" ? rec.description.trim()
        : typeof rec.prompt === "string" ? rec.prompt.trim().slice(0, 80) : ""
      const sub = typeof rec.subagent_type === "string" ? rec.subagent_type.trim() : ""
      return desc ? `🤖 Subagent · ${desc}` : sub ? `🤖 Subagent · ${sub}` : "🤖 Subagent"
    }
    for (const key of ["tool", "toolName", "tool_name", "name"]) {
      const v = rec[key]
      if (typeof v === "string" && v.trim()) {
        const server = typeof rec.serverName === "string" ? rec.serverName
          : typeof rec.server === "string" ? rec.server : ""
        return server ? `${server} · ${v.trim()}` : v.trim()
      }
    }
    if (/^mcp$/i.test(raw)) {
      if (typeof rec.action === "string" && rec.action.trim()) {
        const server = typeof rec.server === "string" ? rec.server.trim() : ""
        return server ? `mcp · ${rec.action.trim()} (${server})` : `mcp · ${rec.action.trim()}`
      }
      if (typeof rec.connect === "string" && rec.connect.trim()) return `mcp · connect (${rec.connect.trim()})`
      if (rec.search !== undefined) return "mcp · search"
    }
  }
  const prefixed = formatPrefixedMcpToolName(raw)
  if (prefixed) return prefixed
  return isTask ? "🤖 Subagent" : raw
}

function mcpToolName(args: unknown): string {
  return mcpCallPayload(args).tool ?? ""
}

function isTodoUpdateInvocation(name: string): boolean {
  const n = name.trim().toLowerCase().replace(/[_-]/g, "")
  return n === "updatetodos" || n === "todowrite" || n === "writetodos"
}

function normalizeTodoStatus(s: unknown): string {
  const n = String(s ?? "").trim().replace(/[-_\s]/g, "").toLowerCase()
  if (n === "inprogress") return "in_progress"
  if (n === "completed" || n === "done") return "completed"
  if (n === "cancelled" || n === "canceled") return "cancelled"
  return "pending"
}

export function applyTodoUpdate(host: StreamCardHost, stream: StreamAgg, args: unknown): void {
  if (typeof args === "string") {
    try { args = JSON.parse(args) } catch { return }
  }
  if (!args || typeof args !== "object") return
  const rec = args as { todos?: unknown }
  if (!Array.isArray(rec.todos)) return
  const incoming: StreamTodoItem[] = []
  for (const t of rec.todos) {
    if (!t || typeof t !== "object") continue
    const item = t as { id?: unknown; content?: unknown; status?: unknown }
    const content = typeof item.content === "string" ? item.content.trim() : ""
    if (!content) continue
    incoming.push({
      id: typeof item.id === "string" ? item.id : undefined,
      content,
      status: normalizeTodoStatus(item.status),
    })
  }
  if (!incoming.length) return

  const snapshot = host.todoSnapshot ?? []
  const sameItem = (a: StreamTodoItem, b: StreamTodoItem): boolean =>
    (!!a.id && a.id === b.id) || a.content === b.content
  const overlap = incoming.filter((inc) => snapshot.some((x) => sameItem(inc, x))).length
  if (snapshot.length && overlap === 0) {
    host.todoSnapshot = incoming
  } else {
    for (const inc of incoming) {
      const hit = snapshot.find((x) => sameItem(inc, x))
      if (hit) {
        hit.status = inc.status
        if (inc.id && !hit.id) hit.id = inc.id
      } else {
        snapshot.push(inc)
      }
    }
    host.todoSnapshot = snapshot
  }

  let seg = stream.segments.find((s): s is Extract<StreamSegment, { type: "todos" }> => s.type === "todos")
  if (!seg) {
    dropEmptyTail(stream)
    sealLastThinking(stream)
    seg = { type: "todos", items: [] }
    stream.segments.push(seg)
  }
  seg.items = (host.todoSnapshot ?? []).map((t) => ({ ...t }))
  stream.dirty = true
}

export { isTodoUpdateInvocation }

export function enqueueTool(
  stream: StreamAgg,
  event: { call_id: string; name: string; args?: unknown; status: StreamToolEntry["status"] },
  summary: string,
): void {
  for (const seg of stream.segments) {
    if (seg.type !== "tools") continue
    const hit = seg.tools.find((x) => x.callId === event.call_id)
    if (!hit) continue
    hit.status = event.status
    if (summary) hit.summary = summary
    if (event.status === "running") {
      hit.startedAt = Date.now()
      hit.ms = undefined
    } else if (hit.startedAt != null && (event.status === "completed" || event.status === "error")) {
      hit.ms = Date.now() - hit.startedAt
    }
    stream.dirty = true
    return
  }
  if (event.status !== "running") return
  dropEmptyTail(stream)
  sealLastThinking(stream)
  let toolsSeg = stream.segments[stream.segments.length - 1]
  if (toolsSeg?.type !== "tools") {
    toolsSeg = { type: "tools", tools: [] }
    stream.segments.push(toolsSeg)
  }
  toolsSeg.tools.push({
    callId: event.call_id,
    name: resolveToolDisplayName(event.name, event.args),
    status: event.status,
    summary,
    startedAt: Date.now(),
  })
  stream.dirty = true
}

/** 最后一段有内容的回复（最后一次思考/工具之后的那段话）的下标；没有返回 -1 */
function lastReplyIndex(segments: StreamSegment[]): number {
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]
    if (seg.type === "reply" && seg.text.trim()) return i
  }
  return -1
}

/**
 * 飞书卡由 daemon 渲染：思考关闭时的隐藏过程、回合收口后只留结论都在 daemon 做。
 * 卡上内联的问题、图片按「挂进来时已有几段」定位，这里送出的时间线必须从头到尾只追加不改动，位置才不会漂；
 * 应用内对话没有那一层渲染，仍在这里裁。
 */
function rendersAtDaemon(sessionKey: string): boolean {
  return resolveChannelForSession(sessionKey)?.type === "feishu"
}

/**
 * 载荷里有没有东西值得发给 daemon：思考关闭时过程不上卡，只有工具、任务清单的载荷等于空，
 * 没建卡时不能为它建卡（也不能当成已有输出）。
 */
function isPayloadEmpty(payload: StreamCardPayload, sessionKey: string): boolean {
  if (isShowThinkingEnabled(sessionKey)) return payload.segments.length === 0
  return !payload.segments.some((s) => s.type === "reply")
}

/**
 * settled：回合正常收口后的最终帧。思考关闭时，最终帧只留最后一段回复（结论），中间的说明不再保留；
 * 进行中的帧和被中断的回合不传，正文照常全部展示。飞书卡不在这里裁，见 rendersAtDaemon。
 */
function buildStreamPayload(agg: StreamAgg, sessionKey: string, opts?: { settled?: boolean }): StreamCardPayload {
  const atDaemon = rendersAtDaemon(sessionKey)
  const showThinking = atDaemon || isShowThinkingEnabled(sessionKey)
  sealClosedThinking(agg)
  const segments: StreamCardPayload["segments"] = []
  const lastIdx = agg.segments.length - 1
  const conclusionOnly = !atDaemon && opts?.settled === true && !showThinking
  const conclusionAt = conclusionOnly ? lastReplyIndex(agg.segments) : -1
  for (let i = 0; i < agg.segments.length; i++) {
    const seg = agg.segments[i]
    if (seg.type === "thinking") {
      const text = seg.text.trim()
      if (!text || !showThinking) continue
      const ms = seg.ms ?? (i === lastIdx && seg.startedAt != null ? Date.now() - seg.startedAt : undefined)
      segments.push({ type: "thinking", text, ms })
    } else if (seg.type === "tools") {
      // 应用内对话、思考关闭时工具面板不展示：此处直接丢弃（而非仅渲染时 strip），
      // 否则两侧正文段被隔开无法合并，strip 后卡片里出现双胞胎正文
      if (!showThinking) continue
      if (!seg.tools.length) continue
      const prev = segments[segments.length - 1]
      if (prev?.type === "tools") {
        prev.tools.push(...seg.tools.map((t) => ({
          name: t.name,
          status: t.status,
          summary: t.summary || undefined,
          ms: t.ms,
        })))
      } else {
        segments.push({
          type: "tools",
          tools: seg.tools.map((t) => ({
            name: t.name,
            status: t.status,
            summary: t.summary || undefined,
            ms: t.ms,
          })),
        })
      }
    } else if (seg.type === "todos") {
      if (!showThinking) continue
      if (!seg.items.length) continue
      segments.push({ type: "todos", items: seg.items.map((t) => ({ content: t.content, status: t.status })) })
    } else if (seg.type === "reply") {
      if (conclusionOnly && i !== conclusionAt) continue
      const text = seg.text.trim()
      if (!text) continue
      const prev = segments[segments.length - 1]
      if (prev?.type === "reply") {
        prev.text = prev.text.trim() ? `${prev.text}\n\n${text}` : text
      } else {
        segments.push({ type: "reply", text })
      }
    }
  }
  return { segments }
}

export { buildStreamPayload, isPayloadEmpty }

export async function postStreamCard(
  sessionKey: string,
  action: "ensure" | "update" | "finish",
  payload: StreamCardPayload,
  opts?: { cardId?: string; queueBornAt?: number; modelLabel?: string; interrupted?: boolean; standby?: boolean },
): Promise<{ cardId?: string; gone?: boolean } | undefined> {
  const lock = readLockFile()
  if (!lock?.port) return undefined
  try {
    const r = await httpPost(
      `http://127.0.0.1:${lock.port}/api/agent-stream-card`,
      {
        session_key: sessionKey,
        action,
        segments: payload.segments,
        ...(opts?.cardId ? { card_id: opts.cardId } : {}),
        ...(opts?.queueBornAt ? { queue_born_at: opts.queueBornAt } : {}),
        ...(opts?.modelLabel ? { model_label: opts.modelLabel } : {}),
        ...(opts?.interrupted ? { interrupted: true } : {}),
        ...(opts?.standby ? { standby: true } : {}),
      },
      15_000,
    ) as { ok?: boolean; skipped?: boolean; error?: string; cardId?: string; gone?: boolean } | null
    if (r?.gone) return { gone: true }
    return r?.cardId ? { cardId: r.cardId } : undefined
  } catch { return undefined }
}

/**
 * 单次请求连续对话里，这个会话的 run 不再等下一条了（下一轮开始、run 结束）：
 * 告诉 daemon 撤掉最近一张回复上的「保活中」。尽力而为，失败了页脚就停在「保活中」，不影响对话。
 */
export async function postStandbyOff(sessionKey: string): Promise<void> {
  const lock = readLockFile()
  if (!lock?.port) return
  try {
    await httpPost(`http://127.0.0.1:${lock.port}/api/stream-card-standby-off`, { session_key: sessionKey }, 15_000)
  } catch { /* best-effort */ }
}

function rotateStaleStreamQueue(host: StreamCardHost, agg: StreamAgg): void {
  agg.finished = true
  if (host.streamAgg !== agg) return
  host.streamAgg = isFeishuChannel(host.sessionKey) ? newStreamAgg(true) : null
}

/**
 * 回合开干前重定出生：队列建在投递收口之前（预热/bootstrap 复用）时 bornAt 老于 sealAt，
 * 首个 ensure 会被当旧队列误杀致丢头。尚未 ensure（什么都没发过）时把 bornAt 拨到此刻，
 * 与 blocking 路“新回合 bornAt 晚于 sealAt”同语义；已建卡的一律不动（回合中真到货仍走拒单）。
 */
export function rebaseUnensuredQueue(host: StreamCardHost): void {
  const agg = host.streamAgg
  if (!agg || agg.finished || agg.ensured || agg.cardId) return
  agg.bornAt = Date.now()
}

export function scheduleFlushStreamCard(host: StreamCardHost, immediate = false): void {
  const agg = host.streamAgg
  if (!agg || agg.finished) return
  agg.dirty = true
  if (immediate) {
    if (agg.timer) {
      clearTimeout(agg.timer)
      agg.timer = null
    }
    void flushStreamCard(host, false)
    return
  }
  if (agg.timer) return
  const elapsed = Date.now() - agg.lastFlushAt
  const delay = Math.max(STREAM_FLUSH_MS, STREAM_MIN_INTERVAL_MS - elapsed)
  agg.timer = setTimeout(() => {
    agg.timer = null
    void flushStreamCard(host, false)
  }, Math.max(0, delay))
}

export async function flushStreamCard(host: StreamCardHost, finish: boolean, opts?: { interrupted?: boolean; standby?: boolean }): Promise<void> {
  const agg = host.streamAgg
  if (!agg || agg.finished) return
  if (agg.timer) {
    clearTimeout(agg.timer)
    agg.timer = null
  }
  if (!finish && !agg.dirty) return
  if (!finish && (!agg.gateOpen || host.pollPhase?.blocking)) return

  const patchCard = (cardId: string | undefined, onlyIf?: string) => {
    host.patchStreamCardId?.(cardId, onlyIf ? { onlyIf } : undefined)
  }

  const pushFrame = async (opts?: { ignoreGate?: boolean }): Promise<boolean> => {
    if (agg.finished) return false
    if (!opts?.ignoreGate && (!agg.gateOpen || host.pollPhase?.blocking)) return false
    const payload = buildStreamPayload(agg, host.sessionKey)
    if (!agg.ensured && isPayloadEmpty(payload, host.sessionKey)) return false

    agg.dirty = false
    agg.lastFlushAt = Date.now()

    if (!agg.ensured) {
      const ensured = await postStreamCard(host.sessionKey, "ensure", payload, { queueBornAt: agg.bornAt })
      if (ensured?.gone) {
        rotateStaleStreamQueue(host, agg)
        return false
      }
      agg.ensured = true
      if (ensured?.cardId) {
        agg.cardId = ensured.cardId
        patchCard(ensured.cardId)
      }
      const updated = await postStreamCard(host.sessionKey, "update", payload, { cardId: agg.cardId, queueBornAt: agg.bornAt })
      if (updated?.gone) {
        rotateStaleStreamQueue(host, agg)
        return false
      }
      if (!agg.cardId && updated?.cardId) {
        agg.cardId = updated.cardId
        patchCard(updated.cardId)
      }
      return true
    }

    const updated = await postStreamCard(host.sessionKey, "update", payload, { cardId: agg.cardId, queueBornAt: agg.bornAt })
    if (updated?.gone) {
      rotateStaleStreamQueue(host, agg)
      return false
    }
    if (!agg.cardId && updated?.cardId) {
      agg.cardId = updated.cardId
      patchCard(updated.cardId)
    }
    return true
  }

  const run = async (): Promise<void> => {
    if (finish) {
      // 状态事件和回合收尾各调一次 finish，两次都在卡收口前通过了入口检查、排进同一条链：
      // 排在后面的这次到这里时卡已经收口。再发一次 daemon 里已没有这张卡的状态，
      // 会按 cardId 当孤儿卡再 PATCH 一遍，飞书把它当成新事件重推给卡里被 @ 的机器人
      if (agg.finished) return
      ensureFinishPlaceholder(agg, host.sessionKey);
      while (agg.dirty) {
        if (!await pushFrame({ ignoreGate: true })) break
      }
      if (!agg.cardId) {
        agg.dirty = true
        await pushFrame({ ignoreGate: true })
      }
      if (!agg.cardId) return
      const payload = buildStreamPayload(agg, host.sessionKey, { settled: !opts?.interrupted })
      agg.dirty = false
      await postStreamCard(host.sessionKey, "finish", payload, { cardId: agg.cardId, modelLabel: host.modelLabel, interrupted: opts?.interrupted, standby: opts?.standby })
      patchCard(undefined, agg.cardId)
      agg.finished = true
      return
    }
    if (agg.finished) return
    do {
      if (!await pushFrame()) break
    } while (agg.dirty)
  }

  agg.inflight = agg.inflight.then(run, run)
  await agg.inflight
}

export function endStreamRound(host: StreamCardHost): void {
  const agg = host.streamAgg
  if (!agg) {
    host.streamAgg = isFeishuChannel(host.sessionKey) ? newStreamAgg(true) : null
    return
  }
  if (agg.timer) {
    clearTimeout(agg.timer)
    agg.timer = null
  }
  const finishCardId = agg.cardId
  const shouldPost = !agg.finished && !!finishCardId
  agg.finished = true
  sealAllThinking(agg)
  sealRunningTools(agg)
  host.streamAgg = isFeishuChannel(host.sessionKey) ? newStreamAgg(true) : null
  if (!shouldPost) return
  ensureFinishPlaceholder(agg, host.sessionKey)
  const payload = buildStreamPayload(agg, host.sessionKey, { settled: true })
  const finishAndClear = async (): Promise<void> => {
    await postStreamCard(host.sessionKey, "finish", payload, { cardId: finishCardId, modelLabel: host.modelLabel })
    host.patchStreamCardId?.(undefined, { onlyIf: finishCardId })
  }
  agg.inflight = agg.inflight.then(finishAndClear, finishAndClear)
}

/**
 * 回合中途换卡：收口当前卡，后续输出另开新卡。返回是否真的收口了一张已建好的卡。
 * 新队列排在旧卡 finish 之后才发请求，并在那时重定出生：daemon 收口时记下 sealAt，
 * 出生早于它的队列首个 ensure 会被当旧回合作废（丢头）。
 */
export function rotateStreamCard(host: StreamCardHost): boolean {
  const sealed = host.streamAgg
  const hadCard = !!sealed && !sealed.finished && !!sealed.cardId
  endStreamRound(host)
  const next = host.streamAgg
  if (!sealed || !next) return hadCard
  const realign = (): void => {
    if (host.streamAgg === next) rebaseUnensuredQueue(host)
  }
  next.inflight = sealed.inflight.then(realign, realign)
  return hadCard
}

/**
 * 终端收口是否需要补一次无 cardId 的 finish。
 * daemon 侧可能经 MCP 合并（send_text/send_question）持有本会话的卡，而 Electron 侧
 * 无 agg（定时任务 UUID 会话恒如此）或 agg 从未建卡——常规 finish 发不出去。
 * 仅终态补发：FINISHED 必补；ERROR/EXPIRED/CANCELLED 仅非 keep 会话补
 * （keep 会话留卡待 Resume，对齐 agent-sdk.shouldSuspendStreamCard）；已知 cardId 的
 * 走常规带卡 finish，不重复。daemon 侧无卡时空操作（幂等）。
 */
export function needsOrphanCardFinish(keepSession: boolean, aggCardId: string | undefined, lastStatus: string | undefined): boolean {
  if (aggCardId) return false
  if (lastStatus === "FINISHED") return true
  if (!keepSession && (lastStatus === "ERROR" || lastStatus === "EXPIRED" || lastStatus === "CANCELLED")) return true
  return false
}

export function enterSilentPollPhase(host: PollPhaseHost): void {
  const stream = host.streamAgg
  if (stream && !stream.finished) {
    stream.segments = []
    stream.dirty = false
    if (stream.timer) {
      clearTimeout(stream.timer)
      stream.timer = null
    }
    stream.gateOpen = false
  }
  host.pollPhase.blocking = true
}

export function handleStreamPollPhaseEvent(
  host: PollPhaseHost,
  phase: "start" | "end",
  payload: PollPhaseEventPayload,
): void {
  if (phase === "start") {
    const blocking = payload.blocking === true
    if (blocking) {
      if (host.pollPhase.blocking) return
      host.pollPhase.blocking = true
      const stream = host.streamAgg
      if (stream && !stream.finished) stream.gateOpen = false
    } else {
      host.pollPhase.nonBlocking = true
    }
    return
  }

  const blocking = payload.blocking === true
  const wasNonBlocking = host.pollPhase.nonBlocking
  const wasBlocking = host.pollPhase.blocking
  host.pollPhase.nonBlocking = false

  const deliveredIds = (payload.messageIds ?? []).filter((id): id is string => !!id)
  let hasNewUserMsgs = false
  for (const id of deliveredIds) {
    if (!host.seenMessageIds.has(id)) {
      if (!id.startsWith("internal_")) hasNewUserMsgs = true
      host.seenMessageIds.add(id)
    }
  }
  const hasWorkMsgs = deliveredIds.length > 0
  // end / timeout / abort：本次阻塞 poll 空手而归，回到静默等待
  const emptyHanded = payload.reason === "end" || payload.reason === "timeout" || payload.reason === "abort"

  if (wasBlocking || blocking) {
    if (emptyHanded) {
      enterSilentPollPhase(host)
      return
    }
    if (hasWorkMsgs) {
      host.pollPhase.blocking = false
      host.streamAgg = isFeishuChannel(host.sessionKey) ? newStreamAgg(true) : null
      if (host.streamAgg) scheduleFlushStreamCard(host, true)
      return
    }
  }

  const stream = host.streamAgg
  if (!stream || stream.finished) return

  if (wasNonBlocking && !hasNewUserMsgs && hasWorkMsgs) {
    if (!stream.ensured) {
      stream.segments = []
      stream.dirty = false
    }
    stream.gateOpen = true
    scheduleFlushStreamCard(host, true)
    return
  }

  if (wasNonBlocking) {
    stream.gateOpen = true
    scheduleFlushStreamCard(host, true)
  }
}

export function isStreamSilenced(host: PollPhaseHost): boolean {
  return host.pollPhase.blocking
}

export function isToolStreamSilenced(host: PollPhaseHost): boolean {
  return host.pollPhase.blocking || host.pollPhase.nonBlocking
}
