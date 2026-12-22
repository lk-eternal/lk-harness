import { Agent, type SDKAgent, type Run, type SDKMessage, type McpServerConfig } from "@cursor/sdk"
import { app } from "electron"
import { resolve, join, dirname } from "node:path"
import { existsSync, readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import { createRequire } from "node:module"
import { pushUiLog, broadcastLog, broadcastSessionStatus } from "./ui-logger"
import { normalizeSingleRunIdleMin, workspaceDirFromSessionKey } from "../src/shared/channel-types.js"
import type { ChatType, LaunchMeta } from "./agent-session-types"
import type { TranscriptTurn } from "./agent-engine/types"
import { resolveSessionChatName } from "./session-chat-name"
import { boundedCall, createTimeoutMessage, resumeTimeoutMessage } from "./bounded-call"
import { SdkAppendStore } from "./sdk-append-store"
import type { LoopEventView } from "./sdk-loop-run"
import { isLoopWaitInvocation, loopReplyOfToolCall } from "../src/shared/loop-protocol.js"
import { resolveDaemonPortForPrompt } from "./prompt-assembler"
import { buildSdkMcpServers, type HarnessMcpEndpoint } from "../src/shared/harness-mcp-store.js"
import type { VisitorLimits } from "../src/shared/visitor-limits.js"
import { getAgentResource, getConfig } from "./config-store"
import { notifySessionLaunched as notifyDaemonSessionLaunched } from "./daemon-client"
import { classifyAgentFailure, failureBackoffMs, nextFailCount, type AgentFailureKind } from "./agent-failure"
import { clearAllFailureNotices, clearFailureNotices, reportAgentFailure } from "./agent-failure-notice"
import {
  type StreamAgg,
  type StreamCardHost,
  type StreamTodoItem,
  applyTodoUpdate,
  buildStreamPayload,
  enqueueReply,
  enqueueThinking,
  enqueueTool,
  flushStreamCard,
  isFeishuChannel,
  shouldUseFeishuStreamAgg,
  isShowThinkingEnabled,
  isTodoUpdateInvocation,
  needsOrphanCardFinish,
  newStreamAgg,
  postStreamCard,
  clearStreamSegmentsForRetry,
  scheduleFlushStreamCard,
  sealAllThinking,
  sealRunningTools,
  summarizeToolArgs,
} from "./stream-card"
import {
  initSessionModelStore,
  resolveModelForSession,
  setSessionOverride,
  getSessionOverride,
  clearSessionOverride,
  recordModelUse,
} from "../src/shared/session-model-store.js"
import { setCursorSessionUsage } from "./session-usage-view"
import {
  patchSessionRecord,
  getSessionRecord,
  clearSessionRecordFields,
  readOverridesSnapshot,
  RESUME_ENTRY_TTL_MS,
  type SessionOverrideRecord,
} from "../src/shared/session-overrides-store.js"
import { modelSlugFromParams, rememberModelLabel } from "../src/shared/model-utils.js"
import { projectIdFromSessionKey } from "../src/shared/project-types.js"
import { ensureSessionLayoutMigrated } from "../src/shared/session-layout-migrate.js"
import { ensureSessionEntry, sessionSdkJsonlDir } from "../src/shared/session-entry-paths.js"
export interface SdkSessionAgent extends StreamCardHost {
  agent: SDKAgent
  /** 当前活跃 run；null 仅出现在 send 前的短暂窗口（run 结束即整体释放） */
  run: Run | null
  agentId: string
  startedAt: number
  lastActivityAt: number
  chatType: ChatType
  workspaceDir?: string
  senderOpenId?: string
  chatName?: string
  /** 定时任务 outbound 投递目标 */
  notifySessionKey?: string
  /** 是否跳过数字身份（主工作区 / 项目 / 任务） */
  useMainWorkspace?: boolean
  /** 主用户私聊：协议内嵌 admin 段 */
  includeAdmin?: boolean
  /** 通道级数字身份 */
  digitalIdentityOverride?: string
  abortController: AbortController
  /** 是否保留会话上下文（run 结束后记录 agentId，新消息 Resume 续上）。调度器恒传 true，已没有设置项 */
  keepSession: boolean
  /** 是否长连接（无限 poll 保活）；false = 回答完即收回合，按需唤醒。调度器只对定时任务传 false，已没有设置项 */
  persistentPoll: boolean
  /** 实际使用的模型 id（空/"auto" 时已解析为默认 composer-2） */
  model: string
  /** 模型参数 JSON（与启动时一致，供 UI 展示 slug） */
  modelParams?: string
  /** 所属供应商（收藏=供应商+模型整体，缺省=老数据未绑定） */
  resourceId?: string
  /** 流式日志聚合缓冲：连续同类型(thinking/text)增量合并成一条打印 */
  logAgg: { kind: "thinking" | "text" | null; buf: string }
  /** 飞书流式进度卡；非飞书通道为 null */
  streamAgg: StreamAgg | null
  /** 任务清单最新快照（会话级，跨换卡存活） */
  todoSnapshot: StreamTodoItem[] | null
  /** 最近一次 status 事件（含 RUNNING/ERROR 等），结束诊断与断线挂起判定用 */
  lastStatus?: { status: string; message?: string }
  /**
   * 「立即发送」软打断本轮：只对当前这一轮有效（worker 在回合返回后立刻清掉）。
   * 置位后：取消引发的 CANCELLED 不再把流式卡挂起（卡由 finishInterruptedTurn 封成「已打断」），
   * 取消引发的错误状态也不算回合失败。
   */
  interruptRequested?: boolean
  /** 已成功跑完 worker 回合的 messageId：黑洞重投时跳过重复处理 */
  processedMessageIds: Set<string>
  /** Session Worker 托管 poll 时为 true（listening 阶段 run 可能为 null） */
  workerActive?: boolean
  /** 账本超限 rollover：unregister 时不再写 resume */
  ledgerRollover?: boolean
  /** 这个账本里 AI 已经拿到的宿主提示词（协议、规则、Skill 名单）的指纹；没有 = 还没给过（新账本，或上次没送达） */
  protocolHash?: string
  /** 访客档（其他人的受限会话）：拉起时的限制，提示词指纹据此计算；undefined = 不受限 */
  visitor?: VisitorLimits
  /** 单次请求连续对话：当前 run 的回合控制器（只露事件流要看的那一块）；没开这个模式或 run 不在连续模式 = undefined */
  loop?: LoopEventView
  /** 单次请求连续对话：这一轮用发回复工具发给用户的内容（调用 id → 正文）。每轮开始时清空；没有 = 这一轮没发过回复 */
  turnReplies?: Map<string, string>
}

const sdkSessions = new Map<string, SdkSessionAgent>()
const pendingLaunches = new Set<string>()
/** /reset 代数：拉起过程中被重置的会话丢弃本次拉起，防止 rememberResumable 把旧上下文写回 */
const sessionResetGen = new Map<string, number>()

// ── 会话上下文恢复（Resume）──────────────────────────────
// 不保留闲置 agent 进程：闲置连接会被代理/NAT 静默掐死，复用必报 SSL WRONG_VERSION_NUMBER。
// run 结束即释放进程，仅持久化 sessionKey→agentId 映射；新消息 Agent.resume 恢复——
// 全新连接 + 历史上下文完整保留，应用重启后同样有效。
interface ResumeEntry {
  agentId: string
  workspaceDir: string
  updatedAt: number
  /** 这个账本里 AI 已经拿到的宿主提示词的指纹：和现在的不一样就补发一次 */
  protocolHash?: string
  /** 最近一次飞书流式卡 cardId；进程重启后用于收口孤儿卡，避免 Resume 再建一张重复卡 */
  streamCardId?: string
}

function ensureModelStore(): void {
  try { initSessionModelStore(app.getPath("userData")) } catch { /* tests / early */ }
}

/** 会话记录 → 可续聊条目；没有 agentId / 目录，或超过保留期的不算 */
function toResumeEntry(e: SessionOverrideRecord, now: number): ResumeEntry | undefined {
  if (!e.agentId || !e.workspaceDir) return undefined
  if (now - (e.updatedAt ?? 0) >= RESUME_ENTRY_TTL_MS) return undefined
  return {
    agentId: e.agentId,
    workspaceDir: e.workspaceDir,
    updatedAt: e.updatedAt,
    protocolHash: e.protocolHash,
    streamCardId: e.streamCardId,
  }
}

/** 全部可续聊的会话（诊断包、模糊匹配用）；要查某一个会话用 getResumable，不用把全部会话读一遍 */
function getResumableMap(): Map<string, ResumeEntry> {
  ensureModelStore()
  const now = Date.now()
  const map = new Map<string, ResumeEntry>()
  for (const [key, e] of Object.entries(readOverridesSnapshot().sessions)) {
    const entry = toResumeEntry(e, now)
    if (entry) map.set(key, entry)
  }
  return map
}

/** 某一个会话的可续聊条目：只读它自己的记录 */
function getResumable(sessionKey: string): ResumeEntry | undefined {
  ensureModelStore()
  const rec = getSessionRecord(sessionKey)
  return rec ? toResumeEntry(rec, Date.now()) : undefined
}

function isResumeEligible(session: SdkSessionAgent): boolean {
  return session.keepSession
    && (session.chatType === "p2p" || session.chatType === "group" || session.chatType === "project")
}

/**
 * 会话记录里要留的「未收口卡」cardId。
 * 只有还没结束的卡（进行中，或断线挂起待下一轮清屏重流）才值得留给 Resume 收口；已收口的卡必须从记录里去掉。
 * flushStreamCard(finish) 不会换掉 session.streamAgg，回合末尾它仍指着那张已结束的卡：
 * 直接取它的 cardId 会把刚清掉的记录写回去，之后每次 Resume 都对这张早已结束的卡再 PATCH 一遍，
 * 飞书会把这次更新当成新事件重推给卡里被 @ 的机器人。
 * agg 没有卡（还没建 / 已摘除）时记录保持原样。
 */
export function resolveRememberedStreamCardId(
  agg: { cardId?: string; finished: boolean } | null | undefined,
  recordedCardId: string | undefined,
): string | undefined {
  if (!agg?.cardId) return recordedCardId
  if (!agg.finished) return agg.cardId
  return recordedCardId === agg.cardId ? undefined : recordedCardId
}

function rememberResumable(session: SdkSessionAgent): void {
  if (!isResumeEligible(session) || !session.workspaceDir) return
  ensureModelStore()
  const prev = getSessionRecord(session.sessionKey)
  patchSessionRecord(session.sessionKey, {
    agentId: session.agentId,
    workspaceDir: session.workspaceDir,
    protocolHash: session.protocolHash,
    streamCardId: resolveRememberedStreamCardId(session.streamAgg, prev?.streamCardId),
  })
}

function patchResumableStreamCard(sessionKey: string, streamCardId: string | undefined, opts?: { onlyIf?: string }): void {
  ensureModelStore()
  const e = getSessionRecord(sessionKey)
  if (!e?.agentId) return
  // 清除必须带期望值：延迟 finish 的清理不能抹掉新回合刚记录的新卡
  if (opts?.onlyIf && e.streamCardId !== opts.onlyIf) return
  if (e.streamCardId === streamCardId) return
  patchSessionRecord(sessionKey, { streamCardId })
}

export function forgetResumable(sessionKey: string): void {
  ensureModelStore()
  // protocolHash 是「这个账本里 AI 拿到的宿主提示词版本」，账本丢了它也跟着作废
  clearSessionRecordFields(sessionKey, ["agentId", "workspaceDir", "protocolHash"])
}

let sdkIdleHandler: ((sessionKey: string) => void) | null = null
/** sessionKey → 连续失败次数与最近失败时间（冷却判定在调度器层，对所有叫醒源生效） */
const sdkFailStreak = new Map<string, {
  count: number
  lastFailAt: number
  /** 最近一次失败的类别：决定要不要退避（见 failureBackoffMs） */
  kind: AgentFailureKind
}>()

/** 同一错误文本连续重复时的日志折叠：只打第 1 次及每 10 次 */
const lastFailLogSignature = new Map<string, string>()
const FAIL_LOG_FOLD_EVERY = 10

function shouldLogRepeatedFailure(sessionKey: string, errorDetail: string | undefined, count: number): boolean {
  const signature = (errorDetail || "unknown").slice(0, 200)
  const repeated = lastFailLogSignature.get(sessionKey) === signature
  lastFailLogSignature.set(sessionKey, signature)
  return !repeated || count % FAIL_LOG_FOLD_EVERY === 0
}

/** run 收口释放后回调（调度器借此立即消费运行期间积压的消息，含异常结束） */
export function setSdkIdleHandler(fn: (sessionKey: string) => void): void {
  sdkIdleHandler = fn
}

export function clearSdkFailStreak(sessionKey: string): void {
  sdkFailStreak.delete(sessionKey)
  lastFailLogSignature.delete(sessionKey)
  clearFailureNotices(sessionKey)
}

export function clearAllSdkFailStreaks(): void {
  sdkFailStreak.clear()
  lastFailLogSignature.clear()
  clearAllFailureNotices()
}

// SDK socket 深处的网络错误只会抛到主进程全局兜底，无法关联到具体 run；
// 记一份近期错误，run 报错时附到详情里还原真实原因（如代理断连）
const recentGlobalErrors: { at: number; msg: string }[] = []

export function noteGlobalSdkError(msg: string): void {
  recentGlobalErrors.push({ at: Date.now(), msg })
  if (recentGlobalErrors.length > 20) recentGlobalErrors.shift()
}

function recentGlobalErrorHint(withinMs: number): string {
  const cutoff = Date.now() - withinMs
  for (let i = recentGlobalErrors.length - 1; i >= 0; i--) {
    if (recentGlobalErrors[i].at >= cutoff) return recentGlobalErrors[i].msg
  }
  return ""
}

/**
 * 失败后还要等多久才重试（阶梯见 failureBackoffMs）：
 * 瞬时故障（网络/断连）第一次立即重试，连着失败才逐步拉开；鉴权/配额这类永久错误、出口地区被拒第一次就要等——
 * 每次重试都是一个新 run，会在 Cursor 上记一次请求，也会把日志刷爆。
 * 只管调度器自己重投的消息；用户发来的新消息不受它限制（见 _planSessionLaunches）。
 */
export function sdkFailCooldownRemaining(sessionKey: string): number {
  const st = sdkFailStreak.get(sessionKey)
  if (!st) return 0
  return Math.max(0, st.lastFailAt + failureBackoffMs(st.kind, st.count) - Date.now())
}

/** pack/异常退出后 force 重发偶发挂死；超时后丢 resume，下次全新会话 */
const FORCE_SEND_TIMEOUT_MS = 30_000

/**
 * Agent.resume / Agent.create 的等待上限。SDK 没有超时也没有取消入口，网络半断时会一直挂到底层放弃
 * （实测一次 Resume 挂了 3 分 12 秒，期间用户没有任何回应，随后的重试 1.5 秒就成功）；正常的 Resume 约 1.5 秒。
 */
export const SDK_LAUNCH_TIMEOUT_MS = 45_000
/** 没指定模型（空或 "auto"）时 SDK Agent 用的默认模型；Cursor 下线旧模型时只改这一处 */
const SDK_DEFAULT_MODEL = "composer-2.5"

function sdkModelOrDefault(model: string | undefined): string {
  const id = model?.trim()
  return id && id !== "auto" ? id : SDK_DEFAULT_MODEL
}

const REATTACH_PROBE_MS = 1500

async function tryReattachActiveRun(
  agent: SDKAgent,
  workspaceDir: string,
  sessionKey: string,
): Promise<Run | null> {
  try {
    // 必须带上会话自己的 store：不带会落到 SDK 默认的 cwd 存储，那里没有这个 agent，报 "Agent ... not found"
    const store = resolveJsonlAgentStore(workspaceDir, sessionKey)
    const { items } = await Agent.listRuns(agent.agentId, { runtime: "local", cwd: workspaceDir, limit: 10, store })
    const active = items.find((r) => r.status === "running")
    if (!active) return null
    const run = await Agent.getRun(active.id, { runtime: "local", cwd: workspaceDir, store })
    if (run.status !== "running") return null
    pushUiLog("SDK", "INFO", `[${sessionKey}] 挂接残留 active run ${active.id}`)
    return run
  } catch (e: unknown) {
    pushUiLog("SDK", "DEBUG", `[${sessionKey}] getRun 挂接失败: ${e instanceof Error ? e.message : String(e)}`)
    return null
  }
}

function probeRunStillLive(run: Run, ms = REATTACH_PROBE_MS): Promise<boolean> {
  if (run.status !== "running") return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    const done = (live: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      off()
      resolve(live)
    }
    const timer = setTimeout(() => done(true), ms)
    const off = run.onDidChangeStatus((s) => { if (s !== "running") done(false) })
  })
}

async function cancelActiveRun(
  agent: SDKAgent,
  workspaceDir: string,
  sessionKey: string,
): Promise<boolean> {
  try {
    const store = resolveJsonlAgentStore(workspaceDir, sessionKey)
    const { items } = await Agent.listRuns(agent.agentId, { runtime: "local", cwd: workspaceDir, limit: 10, store })
    const active = items.find((r) => r.status === "running")
    if (!active) return false
    pushUiLog("SDK", "WARN", `[${sessionKey}] cancel 残留 active run ${active.id}`)
    await Agent.cancelRun(active.id, { runtime: "local", cwd: workspaceDir, store })
    return true
  } catch (e: unknown) {
    pushUiLog("SDK", "DEBUG", `[${sessionKey}] cancel 残留 run 失败: ${e instanceof Error ? e.message : String(e)}`)
    return false
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

function scheduleSdkIdle(sessionKey: string, errored: boolean, opts?: { kind?: AgentFailureKind; silent?: boolean }): void {
  if (errored) {
    const st = sdkFailStreak.get(sessionKey) ?? { count: 0, lastFailAt: 0, kind: "other" }
    const now = Date.now()
    st.count = nextFailCount(st.count, st.lastFailAt, now)
    st.lastFailAt = now
    st.kind = opts?.kind ?? "other"
    sdkFailStreak.set(sessionKey, st)
    if (!opts?.silent) {
      const waitMs = sdkFailCooldownRemaining(sessionKey)
      pushUiLog("SDK", st.count > 8 ? "ERROR" : "WARN",
        `[${sessionKey}] 异常结束×${st.count}，${waitMs > 0 ? `${Math.round(waitMs / 1000)}s 后重试` : "立即重试"}`)
    }
  } else {
    const prev = sdkFailStreak.get(sessionKey)
    clearSdkFailStreak(sessionKey)
    if (prev && prev.count >= 2) {
      pushUiLog("SDK", "INFO", `[${sessionKey}] 已恢复（曾连续失败 ${prev.count} 次）`)
    }
  }
  // 成功失败都立即叫醒调度器；失败后能不能马上再拉起由调度器按 sdkFailCooldownRemaining 判断
  sdkIdleHandler?.(sessionKey)
}

function sessionKeyEquals(a: string, b: string): boolean {
  if (a === b) return true
  return process.platform === "win32" && a.toLowerCase() === b.toLowerCase()
}

/** live 查找：精确 → Win 大小写对齐 → 同 chatId 唯一匹配（带 workspace 时必须对齐） */
function findSdkSessionLoose(sessionKey: string): SdkSessionAgent | undefined {
  const exact = sdkSessions.get(sessionKey)
  if (exact) return exact
  for (const [k, s] of sdkSessions) {
    if (sessionKeyEquals(k, sessionKey)) return s
  }
  const chatId = sessionKey.includes("::") ? sessionKey.slice(0, sessionKey.indexOf("::")) : sessionKey
  const matches = [...sdkSessions.values()].filter((s) => {
    const k = s.sessionKey
    return k === chatId || k.startsWith(`${chatId}::`)
      || (process.platform === "win32" && (
        k.toLowerCase() === chatId.toLowerCase()
        || k.toLowerCase().startsWith(`${chatId.toLowerCase()}::`)
      ))
  })
  if (matches.length === 0) return undefined
  if (sessionKey.includes("::")) {
    const ws = sessionKey.slice(sessionKey.indexOf("::") + 2)
    return matches.find((s) => {
      const i = s.sessionKey.indexOf("::")
      if (i < 0) return false
      const sw = s.sessionKey.slice(i + 2)
      return sessionKeyEquals(sw, ws)
    })
  }
  // 未带 workspace：仅当同 chat 唯一 live 时才兜底
  return matches.length === 1 ? matches[0] : undefined
}

function findResumableLoose(sessionKey: string): { key: string; entry: ResumeEntry } | undefined {
  const exact = getResumable(sessionKey)
  if (exact) return { key: sessionKey, entry: exact }
  // 精确键没有才要在全部会话里按「同一会话的不同写法」找
  const map = getResumableMap()
  for (const [k, e] of map) {
    if (sessionKeyEquals(k, sessionKey)) return { key: k, entry: e }
  }
  return undefined
}

function closeAndRemoveSession(session: SdkSessionAgent): void {
  try { session.agent.close() } catch { /* best-effort */ }
  sdkSessions.delete(session.sessionKey)
}

/** rg 候选路径（纯函数，便于单测 Rosetta 跨架构场景） */
export function buildRipgrepCandidates(opts: {
  platform: string
  arch: string
  resolvePkgDir: (pkg: string) => string | null
  appDir: string
  cwd: string
  pathEnv: string
}): string[] {
  const binaryName = opts.platform === "win32" ? "rg.exe" : "rg"
  const candidates: string[] = []
  const platformPkgs = [`@cursor/sdk-${opts.platform}-${opts.arch}`]
  // 跨架构兜底：Rosetta 转译下 process.arch 与打包架构不一致
  if (opts.platform === "darwin") {
    if (opts.arch === "x64") platformPkgs.push("@cursor/sdk-darwin-arm64")
    if (opts.arch === "arm64") platformPkgs.push("@cursor/sdk-darwin-x64")
  }
  for (const platformPkg of platformPkgs) {
    const pkgDir = opts.resolvePkgDir(platformPkg)
    if (pkgDir) candidates.push(join(pkgDir, "bin", binaryName))
    for (const base of [opts.appDir, opts.cwd]) {
      candidates.push(join(base, "node_modules", platformPkg, "bin", binaryName))
      candidates.push(join(base, "resources", "node_modules", platformPkg, "bin", binaryName))
    }
  }
  // 系统 PATH 兜底（brew 等装的 rg）：按目标平台分隔符拆，单测可跨 OS 模拟 darwin/win32
  const pathSep = opts.platform === "win32" ? ";" : ":"
  for (const d of opts.pathEnv.split(pathSep)) {
    const trimmed = d.trim().replace(/^"|"$/g, "")
    if (trimmed) candidates.push(join(trimmed, binaryName))
  }
  return candidates
}

function ensureSdkBinaryPaths(): void {
  if (process.env.CURSOR_RIPGREP_PATH) return

  const binaryName = process.platform === "win32" ? "rg.exe" : "rg"
  const candidates = buildRipgrepCandidates({
    platform: process.platform,
    arch: process.arch,
    resolvePkgDir: (pkg) => {
      try {
        const req = createRequire(import.meta.url)
        return dirname(req.resolve(`${pkg}/package.json`))
      } catch { return null }
    },
    appDir: process.env.PORTABLE_EXECUTABLE_DIR || dirname(process.execPath),
    cwd: resolve("."),
    pathEnv: process.env.PATH || "",
  })

  for (const p of candidates) {
    // asar 内的二进制无法 spawn（existsSync 对 asar 虚拟路径返回 true），需指向解包目录
    const real = p.includes("app.asar") && !p.includes("app.asar.unpacked")
      ? p.replace("app.asar", "app.asar.unpacked")
      : p
    if (existsSync(real)) {
      process.env.CURSOR_RIPGREP_PATH = real
      pushUiLog("SDK", "INFO", `Ripgrep 路径: ${real}`)
      return
    }
  }
  pushUiLog("SDK", "WARN", `未找到 ${binaryName}，SDK 可能报错 (searched: ${candidates.join(", ")})`)
}

/**
 * 按 cwd+sessionKey 缓存；避免 Windows SQLite WAL mid-run commit 失败（Cursor SDK 已知问题）。
 * 不用 SDK 自带的 JsonlLocalAgentStore：它每次读写都整文件解析/重写（账本到百 MB 后单次操作数百毫秒，
 * 全进程共用一把锁，Resume 还要把全部检查点读一遍，主进程直接被拖死），换成「只追加 + 按键分文件」的 SdkAppendStore。
 */
const jsonlAgentStores = new Map<string, SdkAppendStore>()

function workspaceStoreDirKey(workspaceDir: string): string {
  const sanitized = resolve(workspaceDir).replace(/[^a-zA-Z0-9_-]/g, "_")
  if (sanitized.length <= 120) return sanitized
  return createHash("sha256").update(workspaceDir).digest("hex").slice(0, 16)
}

function sessionStoreDirKey(sessionKey: string): string {
  return createHash("sha256").update(sessionKey).digest("hex").slice(0, 16)
}

function sdkStoreUserDataRoot(): string {
  return process.env.APP_DATA_DIR?.trim() || app.getPath("userData")
}

function jsonlStoreCacheKey(workspaceDir: string, sessionKey?: string): string {
  const cwd = resolve(workspaceDir)
  return sessionKey?.trim() ? `${cwd}\0${sessionKey}` : cwd
}

export function sdkJsonlStoreDir(workspaceDir: string, sessionKey?: string): string {
  const root = sdkStoreUserDataRoot()
  if (sessionKey?.trim()) {
    ensureSessionLayoutMigrated(root)
    ensureSessionEntry(root, sessionKey)
    return sessionSdkJsonlDir(root, sessionKey)
  }
  return join(root, "sdk-jsonl-stores", workspaceStoreDirKey(resolve(workspaceDir)))
}

export function clearSdkJsonlStore(workspaceDir: string, sessionKey?: string): void {
  if (!sessionKey?.trim()) {
    const cwd = resolve(workspaceDir)
    for (const k of [...jsonlAgentStores.keys()]) {
      if (k === cwd || k.startsWith(cwd + "\0")) {
        // 先关再删：旧实例上还在途的写入不能把刚清掉的目录又补建回来
        jsonlAgentStores.get(k)?.close()
        jsonlAgentStores.delete(k)
      }
    }
    try { rmSync(sdkJsonlStoreDir(workspaceDir), { recursive: true, force: true }) } catch { /* ignore */ }
    return
  }
  const cacheKey = jsonlStoreCacheKey(workspaceDir, sessionKey)
  jsonlAgentStores.get(cacheKey)?.close()
  jsonlAgentStores.delete(cacheKey)
  try { rmSync(sdkJsonlStoreDir(workspaceDir, sessionKey), { recursive: true, force: true }) } catch { /* ignore */ }
}

function resolveJsonlAgentStore(workspaceDir: string, sessionKey: string): SdkAppendStore {
  const cacheKey = jsonlStoreCacheKey(workspaceDir, sessionKey)
  let store = jsonlAgentStores.get(cacheKey)
  if (!store) {
    const rootDir = sdkJsonlStoreDir(workspaceDir, sessionKey)
    if (!existsSync(rootDir)) mkdirSync(rootDir, { recursive: true })
    store = new SdkAppendStore(rootDir, {
      log: (level, message) => pushUiLog("SDK", level, `[${sessionKey}] ${message}`),
    })
    jsonlAgentStores.set(cacheKey, store)
  }
  return store
}

/** 冷启动用的镜像历史：最近几轮；没有镜像或读失败返回 undefined */
async function mirrorHistoryForColdStart(sessionKey: string): Promise<TranscriptTurn[] | undefined> {
  try {
    const { initCarryoverStore, readMirrorTurns, takeLastTurns } = await import("./carryover.js")
    initCarryoverStore(app.getPath("userData"))
    const history = takeLastTurns(readMirrorTurns(sessionKey))
    return history.length > 0 ? history : undefined
  } catch {
    return undefined
  }
}

function broadcastSdkSessionStatus(): void {
  const list = [...sdkSessions.values()].map((s) => ({
    sessionKey: s.sessionKey,
    pid: 0,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    chatType: s.chatType as string,
    chatName: resolveSessionChatName(s.sessionKey, s.chatName, s.senderOpenId),
    workspaceDir: s.workspaceDir,
    model: s.model,
    modelParams: s.modelParams,
    ...(s.resourceId ? { resourceId: s.resourceId } : {}),
  }))
  broadcastSessionStatus(list, "sdk")
}


// stream() 发出的 thinking.text / assistant text 均为增量 delta，逐条打印会刷屏；
// 这里按类型聚合，切换类型 / 超过阈值 / 遇到 tool·status·结束时才落一条日志
const LOG_FLUSH_LEN = 400

/** 可 Resume 的异常终态：不把流式卡标成已完成，留到下一轮开始时清掉旧段落、同卡重新流式 */
function shouldSuspendStreamCard(session: SdkSessionAgent, status: string): boolean {
  if (!session.keepSession) return false
  return status === "ERROR" || status === "EXPIRED" || status === "CANCELLED"
}

/** 宿主 worker 回合开始：打开流式卡（新建；上一轮挂起未收口的同卡清掉旧段落重新流式，错误残文不保留） */
export function openStreamForSdkTurn(session: SdkSessionAgent): void {
  // 发回复的记录按轮算，和有没有流式卡无关（微信没有卡，也要判断这一轮回复过没有）
  session.turnReplies = undefined
  if (!shouldUseFeishuStreamAgg(session.sessionKey, session.chatType)) return
  if (!session.streamAgg || session.streamAgg.finished) {
    session.streamAgg = newStreamAgg(true)
  } else {
    clearStreamSegmentsForRetry(session.streamAgg)
    session.streamAgg.gateOpen = true
  }
}

/**
 * 拉起后通知 daemon：resumed=false 全新会话（收口上一 run 残留流式卡）。失败静默＝降级默认行为。
 */
async function notifySessionLaunched(sessionKey: string, resumed: boolean, modelLabel?: string): Promise<void> {
  await notifyDaemonSessionLaunched(sessionKey, { resumed, runtime: "sdk", modelLabel })
}

function flushSdkLog(session: SdkSessionAgent): void {
  const agg = session.logAgg
  const text = agg.buf.trim()
  if (agg.kind && text) {
    if (agg.kind === "thinking") {
      pushUiLog("SDK", "DEBUG", `[${session.sessionKey}] [thinking] ${text}`)
    } else {
      pushUiLog("SDK", "INFO", `[${session.sessionKey}] ${text}`)
    }
  }
  agg.kind = null
  agg.buf = ""
}

function appendSdkLog(session: SdkSessionAgent, kind: "thinking" | "text", delta: string): void {
  const agg = session.logAgg
  if (agg.kind && agg.kind !== kind) flushSdkLog(session)
  agg.kind = kind
  agg.buf += delta
  if (agg.buf.length >= LOG_FLUSH_LEN) flushSdkLog(session)
}

function formatRunResultForLog(result: unknown): string | undefined {
  if (result == null || result === "") return undefined
  const s = String(result)
  if (s.length <= 200) return `result=${s}`
  return `result=${s.slice(0, 200)}…(+${s.length - 200} chars)`
}

async function streamRunEvents(session: SdkSessionAgent, run: Run): Promise<void> {
  try {
    for await (const event of run.stream()) {
      if (session.abortController.signal.aborted) break
      session.lastActivityAt = Date.now()
      handleSdkEvent(session, event)
    }
    flushSdkLog(session)
  } catch (e: unknown) {
    flushSdkLog(session)
    if (!session.abortController.signal.aborted) {
      const msg = e instanceof Error ? `[${e.constructor.name}] ${e.message}` : String(e)
      const stack = e instanceof Error ? e.stack?.split("\n").slice(0, 3).join(" | ") : ""
      const cause = e instanceof Error && "cause" in e && e.cause ? JSON.stringify(e.cause) : ""
      pushUiLog("SDK", "ERROR", `[${session.sessionKey}] 流处理异常: ${msg}${stack ? ` stack=${stack}` : ""}${cause ? ` cause=${cause}` : ""}`)
    }
  } finally {
    if (session.abortController.signal.aborted) return
    // 软打断取消的回合：卡不在这里刷/挂起，由 worker 紧接着调 finishInterruptedTurn 封成「已打断」
    // （这里再刷一帧非 finish 的，可能比 finish 晚到，把卡重新写回「进行中」）。
    // 取消没赶上、回合其实自然结束了（FINISHED）的，仍走下面的正常收口
    if (session.interruptRequested && session.lastStatus?.status === "CANCELLED") return
    // run 结束：落最终内容并关闭 streaming_mode（飞书 CardKit）
    // 全程无 thinking/tool/text 则不建空卡
    try {
      const agg = session.streamAgg
      if (agg && (agg.ensured || agg.dirty || agg.segments.length)) {
        sealAllThinking(agg)
        sealRunningTools(agg)
        if (agg.suspended || (session.lastStatus && shouldSuspendStreamCard(session, session.lastStatus.status))) {
          agg.suspended = true
          await flushStreamCard(session, false)
        } else {
          await flushStreamCard(session, true)
        }
      } else {
        if (agg) agg.finished = true
        // daemon 侧或经 MCP 合并持有本会话的卡（定时任务 UUID 会话 Electron 侧恒无 agg）：
        // 常规 finish 发不出去时补一次无 cardId 的 finish，无卡则空操作（daemon 幂等）。
        if (needsOrphanCardFinish(session.keepSession, agg?.cardId, session.lastStatus?.status)) {
          await postStreamCard(session.sessionKey, "finish", { segments: [] })
        }
      }
    } catch { /* best-effort */ }
  }
}

function handleSdkEvent(session: SdkSessionAgent, event: SDKMessage): void {
  if (session.abortController.signal.aborted) return
  const loop = session.loop
  // 单次请求连续对话：模型正在等下一条消息时，它的任何输出（对命令结果的复述、收尾时的告别）都不进卡；
  // 流式卡由宿主按轮开、按轮收，等待期间没有「当前这一轮」
  const stream = loop?.waiting ? null : session.streamAgg
  // 模型对这一轮有输出：说明新一轮的命令输出确实交到了它手里（run 结束时据此判断消息有没有被吞）
  const noteOutput = () => { if (loop && !loop.waiting) loop.noteOutput() }
  switch (event.type) {
    case "assistant":
      for (const block of event.message.content) {
        if (block.type === "text" && block.text) {
          noteOutput()
          appendSdkLog(session, "text", block.text)
          // 宿主模式：assistant 正文进用户可见 reply 区（与 Pi LLM text_delta 一致）
          if (stream && !stream.finished) {
            stream.gateOpen = true
            enqueueReply(stream, block.text)
            scheduleFlushStreamCard(session)
          }
        }
      }
      break
    case "thinking":
      if (event.text) {
        noteOutput()
        appendSdkLog(session, "thinking", event.text)
        if (stream && !stream.finished && isShowThinkingEnabled(session.sessionKey)) {
          enqueueThinking(stream, event.text)
          scheduleFlushStreamCard(session)
        }
      }
      break
    case "tool_call": {
      flushSdkLog(session)
      // 等待命令的调用：只记日志，不进卡（running 靠命令里的路径认，completed 靠 running 时记下的调用 id）
      if (loop) {
        if (event.status === "running" && isLoopWaitInvocation(event.args)) loop.hideCall(event.call_id)
        if (loop.isCallHidden(event.call_id)) {
          if (event.status === "running") pushUiLog("SDK", "INFO", `[${session.sessionKey}] [loop] 等待下一条消息`)
          break
        }
        // 发回复工具发成功了：记下这一轮发给用户的内容（宿主据此判断这一轮有没有回复，镜像也取它）；同一次调用重复到达只记一份
        const reply = loopReplyOfToolCall(event)
        if (reply !== undefined) {
          const replies = (session.turnReplies ??= new Map())
          if (!replies.has(event.call_id)) pushUiLog("SDK", "INFO", `[${session.sessionKey}] [loop] 这一轮已发回复（${reply.length} 字）`)
          replies.set(event.call_id, reply)
        }
      }
      noteOutput()
      const summary = event.status === "running" ? summarizeToolArgs(event.args) : ""
      pushUiLog("SDK", "INFO", `[${session.sessionKey}] [tool] ${event.name}: ${event.status}${summary ? ` · ${summary}` : ""}`)
      if (stream && !stream.finished) {
        if (isTodoUpdateInvocation(event.name)) {
          stream.gateOpen = true
          applyTodoUpdate(session, stream, event.args)
          scheduleFlushStreamCard(session, true)
          break
        }
        stream.gateOpen = true
        enqueueTool(stream, event, summary)
        scheduleFlushStreamCard(session, event.status === "running")
      }
      break
    }
    case "status": {
      flushSdkLog(session)
      const isErr = event.status === "ERROR" || event.status === "EXPIRED"
      const interruptedCancel = event.status === "CANCELLED" && session.interruptRequested === true
      // 含 RUNNING：换模等待依赖 lastStatus，不能只记终态
      session.lastStatus = { status: event.status, message: event.message }
      const lvl = isErr ? "ERROR" as const : "INFO" as const
      pushUiLog("SDK", lvl, `[${session.sessionKey}] [status] ${event.status}${event.message ? ` - ${event.message}` : ""}`)
      // FINISHED / 终态：尽快收口流式卡（finally 还会再调一次 finish，排在后面的那次发现卡已收口就直接跳过）
      if (stream && (event.status === "FINISHED" || event.status === "ERROR" || event.status === "CANCELLED" || event.status === "EXPIRED")) {
        sealAllThinking(stream)
        sealRunningTools(stream)
        if (event.status === "FINISHED") {
          void flushStreamCard(session, true)
        } else if (interruptedCancel) {
          // 软打断：不刷帧也不挂起，等 finishInterruptedTurn 一次封口（见 streamRunEvents finally）
        } else if (shouldSuspendStreamCard(session, event.status)) {
          // 断线/取消：刷最后一帧但不 finish，Daemon 侧保留 card 供 Resume 接续
          stream.suspended = true
          void flushStreamCard(session, false)
        } else {
          void flushStreamCard(session, true)
        }
      }
      break
    }
  }
}

// ── 公开 API ────────────────────────────────────────

export function isSdkSessionRunning(sessionKey: string): boolean {
  if (pendingLaunches.has(sessionKey)) return true
  try {
    const { isSdkWorkerActive } = require("./sdk-session-worker.js") as typeof import("./sdk-session-worker.js")
    if (isSdkWorkerActive(sessionKey)) return true
  } catch { /* worker 未加载 */ }
  const s = findSdkSessionLoose(sessionKey)
  if (!s || s.abortController.signal.aborted) return false
  return s.run !== null || !!s.workerActive
}

/** 是否有可 Resume 的历史会话（上下文可恢复，无需完整冷启动提示） */
export function hasResumableSdkSession(sessionKey: string): boolean {
  return getResumable(sessionKey) !== undefined
}

// ── 会话诊断 ─────────────────────────────────────────────

export interface SdkRunResult {
  status: string
  endedAt: number
  durationMs?: number
  error?: string
}

export interface SdkSessionDiagnostics {
  running: boolean
  resumeAgentId?: string
  resumeUpdatedAt?: number
  lastRun?: SdkRunResult
}

/** 每会话最近一次 run 的终态（内存，重启清零；诊断面板用） */
const lastRunResults = new Map<string, SdkRunResult>()

export function getSdkSessionDiagnostics(sessionKey: string): SdkSessionDiagnostics {
  const resume = getResumable(sessionKey)
  return {
    running: isSdkSessionRunning(sessionKey),
    resumeAgentId: resume?.agentId,
    resumeUpdatedAt: resume?.updatedAt,
    lastRun: lastRunResults.get(sessionKey),
  }
}

/** 诊断包用：resume 映射概要（agentId 非敏感） */
export function getResumableSummary(): { sessionKey: string; agentId: string; workspaceDir: string; updatedAt: number }[] {
  return [...getResumableMap().entries()].map(([sessionKey, e]) => ({
    sessionKey, agentId: e.agentId, workspaceDir: e.workspaceDir, updatedAt: e.updatedAt,
  }))
}

export function getSdkSessionCount(): number {
  let count = 0
  for (const s of sdkSessions.values()) {
    if (!s.abortController.signal.aborted && s.run !== null) count++
  }
  return count
}

export function getSdkSessionList() {
  return [...sdkSessions.values()].map((s) => ({
    sessionKey: s.sessionKey,
    agentId: s.agentId,
    startedAt: s.startedAt,
    lastActivityAt: s.lastActivityAt,
    chatType: s.chatType,
    workspaceDir: s.workspaceDir,
    senderOpenId: s.senderOpenId,
    chatName: s.chatName,
    model: s.model,
    modelParams: s.modelParams,
    ...(s.resourceId ? { resourceId: s.resourceId } : {}),
  }))
}

export interface SdkLaunchOptions {
  sessionKey: string
  chatType: ChatType
  meta?: LaunchMeta
  workspaceDir: string
  useMainWorkspace?: boolean
  senderOpenId?: string
  chatName?: string
  taskMessage?: string
  historyTurns?: TranscriptTurn[]
  /** 该会话所属通道绑定的 SDK 资源 API Key */
  apiKey: string
  /** 该会话所属供应商 id（收藏与最近=供应商+模型整体） */
  resourceId?: string
  /** 调用方解析好的模型（空 = composer-2） */
  model?: string
  modelParams?: string
  /** 保留会话上下文（默认 true；false = 每条消息全新会话）。调度器恒传 true，已没有设置项 */
  keepSession?: boolean
  /** 长连接无限 poll 保活（默认 true；false = 回答完收回合按需唤醒）。调度器只对定时任务传 false，已没有设置项 */
  persistentPoll?: boolean
  /**
   * 通道开关：单次请求连续对话（长连接的子模式，默认关）。一个 Cursor run 里连续处理多条消息，只算一次请求：
   * 模型回复完不结束回合，执行一条本机等待命令领下一条。需要长连接；任务会话、访客档（工具受限，不一定有 Shell）不适用
   */
  singleRun?: boolean
  /** 连续对话空闲多少分钟没有新消息就收尾（0 = 不限；没传按默认 30，见 normalizeSingleRunIdleMin） */
  singleRunIdleMin?: number
  /** 主用户每次新会话：跳过 Resume，直接新建（上下文清零） */
  newSession?: boolean
  /** 调度拉起时队列里已有的 messageId：非空则 worker 首轮先 instant poll 把它们领走 */
  pendingMessageIds?: string[]
  /** 定时任务 outbound 投递目标（notify_session_key） */
  notifySessionKey?: string
  /** 通道级数字身份 */
  digitalIdentityOverride?: string
  /** 主用户私聊：挂载 lk-harness-admin 并在协议内嵌 admin 段 */
  includeAdmin?: boolean
  /** 其他人的受限会话（访客档）：工具白名单 / 只挂点名的用户 MCP / 只列点名的 Skill。缺省 = 不受限 */
  visitor?: VisitorLimits
}

export interface SdkTurnResult {
  ok: boolean
  errorDetail?: string
  /** 失败时的类别；成功或被停止时为空 */
  failureKind?: AgentFailureKind
}

/** 用量展示用：取整本账本的累计用量存进会话记录，取不到不影响收尾；run 结束与每轮收口共用同一出口 */
function recordCursorUsage(session: SdkSessionAgent): void {
  void (async () => {
    try {
      const usage = await session.agent.getUsage()
      const t = usage?.usage
      if (!t || (!t.totalTokens && !t.inputTokens && !t.outputTokens)) return
      setCursorSessionUsage(session.sessionKey, {
        input: t.inputTokens, output: t.outputTokens,
        cacheRead: t.cacheReadTokens, cacheWrite: t.cacheWriteTokens,
        reasoning: t.reasoningTokens,
      })
    } catch { /* best-effort */ }
  })()
}

/** run 生命周期托管：回合结束后保留 agent 与 session，供 worker 下一轮继续 */
function startRunLifecycle(session: SdkSessionAgent, run: Run): Promise<SdkTurnResult> {
  session.run = run
  session.lastActivityAt = Date.now()
  lastRunResults.delete(session.sessionKey)

  return streamRunEvents(session, run).then(async () => {
    const sessionKey = session.sessionKey
    recordCursorUsage(session)
    if (session.abortController.signal.aborted) {
      session.run = null
      pushUiLog("SDK", "INFO", `[${sessionKey}] Agent 已中止（用户停止或 daemon 关闭）`)
      return { ok: false, errorDetail: "aborted" }
    }
    let errorDetail: string | undefined
    let failureKind: AgentFailureKind | undefined
    if (run.status === "error") {
      const wr = await run.wait().catch((e: unknown) => e)
      let detail: string
      // 参与分类的只有报错文字：耗时、运行编号、模型名里碰巧出现的数字不算
      let reason: string
      if (wr instanceof Error) {
        detail = `${wr.constructor.name}: ${wr.message}${(wr as Error & { cause?: unknown }).cause ? ` cause=${String((wr as Error & { cause?: unknown }).cause)}` : ""}`
        reason = detail
      } else if (wr && typeof wr === "object") {
        const o = wr as Record<string, unknown>
        detail = JSON.stringify({
          status: o.status, result: o.result, error: o.error, message: o.message,
          durationMs: o.durationMs, id: o.id, model: o.model,
        })
        reason = JSON.stringify({ result: o.result, error: o.error, message: o.message })
      } else {
        detail = String(wr)
        reason = detail
      }
      const last = session.lastStatus
      const lastStr = last ? `lastStatus=${last.status}${last.message ? ` msg=${last.message}` : ""} ` : ""
      const netHint = recentGlobalErrorHint(120_000)
      const netStr = netHint ? ` | net=${netHint}` : ""
      errorDetail = `${lastStr}${detail}${netStr}`.slice(0, 500)
      failureKind = classifyAgentFailure(`${lastStr}${reason}${netStr}`)
    }

    lastRunResults.set(sessionKey, {
      status: run.status ?? "unknown",
      endedAt: Date.now(),
      durationMs: run.durationMs ?? undefined,
      error: errorDetail,
    })

    session.run = null
    const errored = run.status === "error"

    if (!errored) rememberResumable(session)
    broadcastSdkSessionStatus()
    if (errored) {
      const st = sdkFailStreak.get(sessionKey)
      const dur = run.durationMs != null ? `${run.durationMs}ms` : "?"
      if (shouldLogRepeatedFailure(sessionKey, errorDetail, st?.count ?? 1)) {
        pushUiLog("SDK", (st?.count ?? 0) > 8 ? "ERROR" : "WARN",
          `[${sessionKey}] worker 回合失败 ${dur} | ${errorDetail || "unknown"}`)
      }
    } else {
      const summary = [
        formatRunResultForLog(run.result),
        run.durationMs != null && `duration=${run.durationMs}ms`,
      ].filter(Boolean).join(", ")
      pushUiLog("SDK", "INFO", `[${sessionKey}] worker 回合结束 (status=${run.status}${summary ? `, ${summary}` : ""})`)
      // 连续对话里，新一轮的消息没交到模型手里就结束了：没有回复出站，不能更新「最近回复」，否则 daemon 不会重投这批消息
      if (!session.loop?.undelivered()) {
        const { hostTouchSessionReply } = await import("./poll-host.js")
        void hostTouchSessionReply(sessionKey).catch(() => {})
      }
    }
    return { ok: !errored, errorDetail, failureKind }
  })
}

/**
 * 超时放弃的 send 事后还是建出了 run：这一轮早已按失败处理，没人接手它。
 * 不取消的话它会白跑一段（在 Cursor 上记一次请求），还会成为下一次重发撞上的「残留 active run」——
 * 实测连着撞过三回：每回 cancel 一个残留 run、重发又挂 30s 超时，下回撞上的残留 run 编号却是新的。
 */
function cancelLateRun(sessionKey: string, what: string): (late: Run) => void {
  return (late) => {
    pushUiLog("SDK", "WARN", `[${sessionKey}] ${what}超时之后才建出 run ${late.id}，已取消这个晚到的 run`)
    void late.cancel().catch(() => undefined)
  }
}

async function sendSdkPrompt(session: SdkSessionAgent, prompt: string): Promise<Run> {
  const { agent, sessionKey, workspaceDir } = session
  try {
    return await agent.send(prompt)
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    if (!msg.includes("already has active run")) throw e

    pushUiLog("SDK", "WARN", `[${sessionKey}] 检测到残留 active run，先 cancel 清 store`)
    await cancelActiveRun(agent, workspaceDir ?? "", sessionKey)

    try {
      return await boundedCall(
        agent.send(prompt),
        FORCE_SEND_TIMEOUT_MS,
        `send after cancel timed out after ${FORCE_SEND_TIMEOUT_MS}ms`,
        cancelLateRun(sessionKey, "cancel 后重发"),
      )
    } catch (retryErr: unknown) {
      const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr)
      if (!retryMsg.includes("already has active run")) throw retryErr
      const reattached = await tryReattachActiveRun(agent, workspaceDir ?? "", sessionKey)
      if (reattached && await probeRunStillLive(reattached)) {
        throw new Error("active run reattached; worker 不应走到此路径")
      }
      pushUiLog("SDK", "WARN", `[${sessionKey}] cancel/挂接均失败，force 恢复重发`)
      try {
        return await boundedCall(
          agent.send(prompt, { local: { force: true } }),
          FORCE_SEND_TIMEOUT_MS,
          `force send timed out after ${FORCE_SEND_TIMEOUT_MS}ms`,
          cancelLateRun(sessionKey, "force 重发"),
        )
      } catch (forceErr: unknown) {
        // force 也失败：该 agent 已毒化（残留 active run 标记清不掉）。先把镜像历史搬运，
        // 再丢 resume——下轮全新会话带最近 10 轮续上；否则下轮原样 resume 再中毒，空转打满 CPU。
        try {
          const { initCarryoverStore, readMirrorTurns, takeLastTurns, stashCarryover } = await import("./carryover.js")
          initCarryoverStore(app.getPath("userData"))
          const history = takeLastTurns(readMirrorTurns(sessionKey))
          if (history.length > 0) {
            stashCarryover(sessionKey, {
              turns: history.length,
              fromLabel: "poisoned-resume",
              toLabel: "fresh",
              history,
            })
            pushUiLog("SDK", "INFO", `[${sessionKey}] 已搬运最近 ${history.length} 轮历史并丢弃毒 resume，下轮全新会话续上`)
          }
        } catch { /* 搬运失败不阻断丢弃 */ }
        forgetResumable(sessionKey)
        throw forceErr
      }
    }
  }
}

export async function executeSdkTurn(session: SdkSessionAgent, prompt: string): Promise<SdkTurnResult> {
  if (session.abortController.signal.aborted) {
    return { ok: false, errorDetail: "aborted" }
  }
  openStreamForSdkTurn(session)
  pushUiLog("SDK", "INFO", `[${session.sessionKey}] worker 回合 Prompt:\n${prompt}`)
  const run = await sendSdkPrompt(session, prompt)
  // 发送途中被停止：那时 session.run 还没登记，stopSdkWorker 没有 run 可取消；这里补一刀，
  // 否则事件流要等到下一个事件才发现已 abort
  if (session.abortController.signal.aborted) void run.cancel().catch(() => undefined)
  // 「立即发送」恰好点在 send 返回之前：那时 session.run 还没登记，软打断的 cancel 没有对象，这里补一刀
  else if (session.interruptRequested) void run.cancel().catch(() => undefined)
  return startRunLifecycle(session, run)
}

/**
 * 「立即发送」软打断了这一轮：把这一轮的流式卡封成「已打断」，下一轮开新卡。
 * 与 /stop 用同一套收口（避免 Resume/续写后旧卡与新卡叠内容）；卡已正常结束则什么都不做。
 */
export async function finishInterruptedTurn(session: SdkSessionAgent): Promise<void> {
  await sealStreamCardForStop(session)
}

/**
 * 这一轮有没有用发回复工具把回复发给用户：没有（回复写进了正文、思考里，或根本没回复），用户就什么都没收到。
 * 只认工具发出去的：正文、思考能不能被用户看到取决于模型把它归到哪一类，宿主分不出来。
 */
export function sdkLoopTurnEndsWithReply(session: SdkSessionAgent): boolean {
  return (session.turnReplies?.size ?? 0) > 0
}

/**
 * 单次请求连续对话里一轮收口（模型执行等待命令回来了）：把这一轮的流式卡封成最终帧，
 * 返回这一轮卡里的内容（镜像取助手正文用）。和 run 结束时 streamRunEvents 的收口是同一套规则：
 * 全程没有思考/工具/正文就不建空卡，但 daemon 侧可能经 MCP 合并持有本会话的卡，补一次无 cardId 的 finish（幂等）。
 * 封完的 agg 留在 session 上：下一轮 openStreamForSdkTurn 看它已 finished 就新开一张。
 * 模型此刻在等待命令里，run 还活着：随 finish 带上 standby，卡的页脚标「保活中」。
 * 收口时顺手记一份截至当轮的账本用量（保活期间界面能看到进展），run 结束时再最终对账一次。
 */
export async function settleSdkLoopTurn(session: SdkSessionAgent): Promise<StreamAgg["segments"]> {
  const agg = session.streamAgg
  try {
    if (agg && (agg.ensured || agg.dirty || agg.segments.length)) {
      sealAllThinking(agg)
      sealRunningTools(agg)
      await flushStreamCard(session, true, { standby: true })
    } else {
      if (agg) agg.finished = true
      if (needsOrphanCardFinish(session.keepSession, agg?.cardId, "FINISHED")) {
        await postStreamCard(session.sessionKey, "finish", { segments: [] }, { standby: true })
      }
    }
  } catch { /* best-effort */ }
  recordCursorUsage(session)
  return agg?.segments ?? []
}

export async function unregisterSdkSessionForWorker(session: SdkSessionAgent, aborted: boolean): Promise<void> {
  session.workerActive = false
  void sealStreamCardForStop(session).catch(() => {})
  if (!aborted && session.keepSession && !session.ledgerRollover) rememberResumable(session)
  // 仅当仍是 map 中的活跃实例时才 release——避免旧 worker finally 误删新 launch 登记的 session
  if (sdkSessions.get(session.sessionKey) === session) {
    await releaseSession(session)
  }
}

export function onSdkWorkerFinished(
  sessionKey: string,
  errored: boolean,
  opts?: { kind?: AgentFailureKind; errorDetail?: string; replyToMessageId?: string },
): void {
  // 新 launch / 新 worker 已接替时，旧 worker 的 finally 不应再触发调度
  if (pendingLaunches.has(sessionKey)) return
  const live = findSdkSessionLoose(sessionKey)
  if (live?.workerActive) return
  try {
    const { isSdkWorkerActive } = require("./sdk-session-worker.js") as typeof import("./sdk-session-worker.js")
    if (isSdkWorkerActive(sessionKey)) return
  } catch { /* worker 未加载 */ }
  if (errored) {
    const kind = opts?.kind ?? "other"
    scheduleSdkIdle(sessionKey, true, { kind, silent: true })
    const st = sdkFailStreak.get(sessionKey)
    const waitMs = sdkFailCooldownRemaining(sessionKey)
    const retryTip = waitMs > 0 ? `→ ${Math.round(waitMs / 1000)}s 后重试` : "→ 立即重试"
    if (shouldLogRepeatedFailure(sessionKey, opts?.errorDetail, st?.count ?? 1)) {
      pushUiLog("SDK", (st?.count ?? 0) > 8 ? "ERROR" : "WARN",
        `[${sessionKey}] worker 异常结束×${st?.count ?? 1} ${retryTip} | ${opts?.errorDetail || "unknown"}`)
    }
    broadcastLog(`[SDK] 会话 ${sessionKey} worker 异常: ${opts?.errorDetail}`, "ERROR")
    void reportAgentFailure(sessionKey, {
      kind,
      detail: opts?.errorDetail,
      retry: "auto",
      replyToMessageId: opts?.replyToMessageId,
    })
  } else {
    pushUiLog("SDK", "INFO", `[${sessionKey}] worker 已退出`)
    scheduleSdkIdle(sessionKey, false)
  }
}

export async function launchSdkAgent(opts: SdkLaunchOptions): Promise<{ ok: boolean; error?: string }> {
  const { sessionKey, chatType, meta, workspaceDir, senderOpenId, chatName, taskMessage } = opts

  const { startSdkWorkerLoop, isSdkWorkerActive, stopSdkWorker } = await import("./sdk-session-worker.js")

  if (isSdkWorkerActive(sessionKey)) {
    const s = findSdkSessionLoose(sessionKey)
    if (s) {
      s.lastActivityAt = Date.now()
      if (opts.notifySessionKey?.trim()) s.notifySessionKey = opts.notifySessionKey.trim()
      if (!s.senderOpenId && senderOpenId) s.senderOpenId = senderOpenId
    }
    return { ok: true }
  }

  if (isSdkSessionRunning(sessionKey) || pendingLaunches.has(sessionKey)) {
    const s = findSdkSessionLoose(sessionKey)
    if (s) {
      s.lastActivityAt = Date.now()
      if (opts.notifySessionKey?.trim()) s.notifySessionKey = opts.notifySessionKey.trim()
      // 异常重启等路径可能丢失用户标识，随新消息自愈回填（否则会话名永远兜底为「通道名·访客」）
      if (!s.senderOpenId && senderOpenId) s.senderOpenId = senderOpenId
    }
    return { ok: true }
  }

  pendingLaunches.add(sessionKey)
  const resetGenAtStart = sessionResetGen.get(sessionKey) ?? 0

  const apiKey = opts.apiKey?.trim()
  if (!apiKey) {
    pendingLaunches.delete(sessionKey)
    return { ok: false, error: "通道绑定的 SDK 资源未配置 API Key（设置 → Agent）" }
  }

  const keepSession = opts.keepSession ?? true
  const persistentPoll = keepSession && (opts.persistentPoll ?? true)
  const singleRun = persistentPoll && opts.singleRun === true && chatType !== "task" && !opts.visitor
  // 能开连续对话的资格（不含设置开关本身）：设置里改开关后，worker 据此重算是否生效，无资格的会话不会被打开开关误开
  const singleRunEligible = persistentPoll && chatType !== "task" && !opts.visitor

  try {
    ensureSdkBinaryPaths()
    ensureModelStore()
    try {
      const { initCarryoverStore } = await import("./carryover.js")
      initCarryoverStore(app.getPath("userData"))
    } catch { /* 镜像缺失不阻断 */ }

    const resolvedRef = resolveModelForSession(sessionKey, {
      model: sdkModelOrDefault(opts.model),
      modelParams: opts.modelParams ?? "",
      ...(opts.resourceId?.trim() ? { resourceId: opts.resourceId.trim() } : {}),
    })
    const modelId = sdkModelOrDefault(resolvedRef.model)
    const modelParams = resolvedRef.modelParams ?? ""
    const modelSelection: { id: string; params?: { id: string; value: string }[] } = { id: modelId }
    if (modelParams.trim()) {
      try {
        modelSelection.params = JSON.parse(modelParams)
      } catch { /* ignore bad JSON */ }
    }

    if (opts.newSession) {
      clearSdkJsonlStore(workspaceDir, sessionKey)
      pushUiLog("SDK", "INFO", `[${sessionKey}] 新家首次拉起（已清 sdk-jsonl）`)
    }

    const sdkStore = resolveJsonlAgentStore(workspaceDir, sessionKey)
    const localOptions = {
      cwd: workspaceDir,
      settingSources: [] as ("project" | "user")[],
      sandboxOptions: { enabled: false },
      store: sdkStore,
    }
    // 先把存储就绪（旧版 ndjson 迁到新布局，超大的直接丢弃）再查 resume：
    // 丢弃后旧 agent 不在了，下面的 Resume 会得到 not found，走「全新会话 + 镜像历史」，不会卡在读百 MB 文件上
    try {
      const prepared = await sdkStore.prepare()
      if (prepared.discardedLegacyBytes > 0) {
        pushUiLog("SDK", "WARN", `[${sessionKey}] 旧 SDK 存储 ${(prepared.discardedLegacyBytes / 1048576).toFixed(0)}MB 过大已丢弃，本次以最近对话冷启动`)
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e)
      pushUiLog("SDK", "ERROR", `[${sessionKey}] SDK 存储初始化失败: ${msg}`)
      return { ok: false, error: `SDK 存储初始化失败: ${msg}` }
    }

    const sdkPort = resolveDaemonPortForPrompt()
    const includeAdmin = opts.includeAdmin === true
    // 有卡片承载输出的一律走 interactive（无 send_result）；只有无卡片的独立定时任务走 task（有 send_result）
    // 访客（其他人的受限会话）用只有 send_question 的内置端点
    const visitor = opts.visitor
    const mcpEndpoint: HarnessMcpEndpoint = chatType === "task" ? "task" : visitor ? "visitor" : "interactive"
    // 项目工具硬切：仅项目会话额外挂载 lk-harness-project，其余会话无 project_*
    const includeProject = chatType === "project" || !!projectIdFromSessionKey(sessionKey)
    // 发回复工具只给开着单次请求连续对话的会话（别的会话回复照常写成正文）
    const mcpServers = buildSdkMcpServers(sdkPort, includeAdmin, mcpEndpoint, includeProject, sessionKey, visitor?.mcpAllow, singleRun) as Record<string, McpServerConfig>
    // tools 不随 Agent 持久化：Create 和 Resume 都用同一份选项，限制才不会在续聊时丢掉
    const agentBaseOpts = { apiKey, model: modelSelection, local: localOptions, mcpServers, ...(visitor ? { tools: visitor.sdkTools } : {}) }
    if (visitor) pushUiLog("SDK", "INFO", `[${sessionKey}] 访客档：工具=${visitor.sdkTools.join("/")}，用户 MCP=${visitor.mcpAllow.join("/") || "无"}，Skill=${visitor.skillAllow.join("/") || "无"}`)

    // Resume 语义：
    // - project 永远 Resume（带 taskMessage 时任务附在唤醒 prompt 里）
    // - task/temp 带 taskMessage 为任务首启不 Resume；无 taskMessage 为续聊，Resume 保上下文
    // - p2p/group 正常 Resume
    const wantResume = keepSession && !opts.newSession
      && (chatType === "project" || !taskMessage)
    if (!wantResume) forgetResumable(sessionKey)
    const resumable = wantResume ? getResumable(sessionKey) : undefined
    // 超时放弃之后才返回的 Agent 没人接手，必须释放，否则就是一个没人管的实例
    const releaseLateAgent = (what: string) => (late: SDKAgent): void => {
      pushUiLog("SDK", "INFO", `[${sessionKey}] ${what}超时后才返回，已释放这个晚到的 Agent (agentId=${late.agentId})`)
      try { late.close() } catch { /* best-effort */ }
    }
    let agent: SDKAgent | undefined
    // Resume 因「上下文已不存在」回退全新会话时，用镜像里最近几轮续上（调度器只在切供应商搬运时才带历史）
    let coldStartHistory: TranscriptTurn[] | undefined
    if (resumable && resumable.workspaceDir === workspaceDir) {
      try {
        pushUiLog("SDK", "INFO", `[${sessionKey}] Resume 恢复会话 (agentId=${resumable.agentId}, model=${JSON.stringify(modelSelection)}, 新连接/上下文保留)`)
        // 只发起一次：慢了就等到 45 秒时限，不并行再发（宁可慢一点，也不为抢时间多开一路）
        agent = await boundedCall(
          Agent.resume(resumable.agentId, agentBaseOpts),
          SDK_LAUNCH_TIMEOUT_MS,
          resumeTimeoutMessage(SDK_LAUNCH_TIMEOUT_MS),
          releaseLateAgent("Resume"),
        )
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e)
        // 只有服务端确认上下文不存在才允许回退全新会话；网络等瞬时故障直接放弃本次拉起——
        // resume 映射保留、消息还在队列，调度器下轮重试 Resume，上下文绝不因瞬时故障丢失
        if (/cannot use this model/i.test(msg)) {
          forgetResumable(sessionKey)
          pushUiLog("SDK", "WARN", `[${sessionKey}] Resume 模型与当前供应商不兼容，丢弃 resume 映射: ${msg}`)
        } else if (!/not found/i.test(msg)) {
          pushUiLog("SDK", "WARN", `[${sessionKey}] Resume 暂不可用（瞬时故障，保留上下文稍后重试）: ${msg}`)
          return { ok: false, error: `Resume 暂不可用: ${msg}` }
        }
        pushUiLog("SDK", "WARN", `[${sessionKey}] Resume 上下文已不存在，回退全新会话: ${msg}`)
        coldStartHistory = await mirrorHistoryForColdStart(sessionKey)
        if (coldStartHistory) pushUiLog("SDK", "INFO", `[${sessionKey}] 冷启动带上镜像最近 ${coldStartHistory.length} 轮历史`)
      }
    }
    const resumed = agent !== undefined

    if (!agent) {
      pushUiLog("SDK", "INFO", `[${sessionKey}] 正在创建 SDK Agent (cwd=${workspaceDir}, store=append, model=${JSON.stringify(modelSelection)})`)
      agent = await boundedCall(
        Agent.create(agentBaseOpts),
        SDK_LAUNCH_TIMEOUT_MS,
        createTimeoutMessage(SDK_LAUNCH_TIMEOUT_MS),
        releaseLateAgent("创建"),
      )
    }

    // 拉起期间被 /reset：本次 agent 可能带着旧上下文，直接丢弃（队列消息会驱动下一次全新拉起）
    if ((sessionResetGen.get(sessionKey) ?? 0) !== resetGenAtStart) {
      try { agent.close() } catch { /* best-effort */ }
      pushUiLog("SDK", "INFO", `[${sessionKey}] 拉起期间会话被重置，丢弃本次拉起（下次全新会话）`)
      return { ok: false, error: "会话已重置" }
    }

    // 残留旧实例必须先释放（abort 事件流）再登记新实例：直接 set 覆盖会留下无人管的旧事件流，
    // 新旧两个实例交替刷同一张流式卡（内容来回跳动、任务清单时有时无的根因）
    await stopSdkWorker(sessionKey)
    const stale = sdkSessions.get(sessionKey)
    if (stale) {
      pushUiLog("SDK", "WARN", `[${sessionKey}] 检测到残留旧会话实例，先行释放防双写 (agentId=${stale.agentId})`)
      await releaseSession(stale)
    }

    const abortController = new AbortController()
    const session: SdkSessionAgent = {
      sessionKey,
      agent,
      run: null,
      agentId: agent.agentId,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      chatType,
      workspaceDir,
      senderOpenId,
      chatName,
      notifySessionKey: opts.notifySessionKey?.trim() || undefined,
      useMainWorkspace: opts.useMainWorkspace,
      includeAdmin,
      visitor,
      digitalIdentityOverride: opts.digitalIdentityOverride,
      abortController,
      keepSession,
      persistentPoll,
      model: modelId,
      modelParams,
      resourceId: opts.resourceId,
      modelLabel: modelSlug(modelId, modelSelection.params ?? []),
      logAgg: { kind: null, buf: "" },
      streamAgg: shouldUseFeishuStreamAgg(sessionKey, chatType) ? newStreamAgg() : null,
      todoSnapshot: null,
      patchStreamCardId: (cardId, patchOpts) => patchResumableStreamCard(sessionKey, cardId, patchOpts),
      processedMessageIds: new Set<string>(),
      // 续上的账本里 AI 已经拿过哪一版宿主提示词；全新账本什么都没给过
      protocolHash: resumed ? resumable?.protocolHash : undefined,
    }

    sdkSessions.set(sessionKey, session)
    broadcastLog(`[SDK] 会话 ${sessionKey} 已${resumed ? "恢复" : "创建"}, agentId=${agent.agentId}, model=${JSON.stringify(modelSelection)}`)
    broadcastSdkSessionStatus()
    recordModelUse(sessionKey, { model: modelId, modelParams, ...(opts.resourceId ? { resourceId: opts.resourceId } : {}) })

    // 全新项目会话（not found 回退 / reset 后 / resume 映射丢失）必须重带项目元数据——
    // 新 Agent 没有历史上下文，不注入就不知道项目/仓库/分支/角色
    let effectiveTask = taskMessage
    if (!resumed && !effectiveTask?.trim() && chatType === "project") {
      const pid = projectIdFromSessionKey(sessionKey)
      if (pid) {
        try {
          const { getProject } = await import("../src/shared/project-store.js")
          const { buildProjectSessionPrompt } = await import("./project-prompts")
          const proj = getProject(pid)
          if (proj) {
            effectiveTask = buildProjectSessionPrompt(proj, { gitPrinciples: getConfig().gitPrinciples })
            pushUiLog("SDK", "INFO", `[${sessionKey}] 全新项目会话，已重新注入项目上下文（${proj.name}）`)
          }
        } catch (e: unknown) {
          pushUiLog("SDK", "WARN", `[${sessionKey}] 项目上下文注入失败: ${e instanceof Error ? e.message : String(e)}`)
        }
      }
    }
    const promptCtx = {
      meta,
      sessionKey,
      useMainWorkspace: opts.useMainWorkspace,
      includeAdmin,
      visitor,
      notifySessionKey: opts.notifySessionKey,
      digitalIdentityOverride: opts.digitalIdentityOverride,
      taskMessage: resumed ? taskMessage : effectiveTask,
      historyTurns: resumed ? undefined : (opts.historyTurns ?? coldStartHistory),
    }
    // pack/进程重启后 daemon 内存无卡，飞书旧流式卡仍在：Resume 前先按持久化 cardId 收口，避免再建一张重复卡
    if (resumed && resumable?.streamCardId && session.streamAgg) {
      pushUiLog("SDK", "INFO", `[${sessionKey}] Resume 收口孤儿流式卡 card=${resumable.streamCardId}`)
      await postStreamCard(sessionKey, "finish", { segments: [] }, { cardId: resumable.streamCardId })
      patchResumableStreamCard(sessionKey, undefined, { onlyIf: resumable.streamCardId })
    }
    await notifySessionLaunched(sessionKey, resumed, session.modelLabel)

    if ((sessionResetGen.get(sessionKey) ?? 0) === resetGenAtStart) {
      rememberResumable(session)
    }

    if (isSdkWorkerActive(sessionKey)) {
      session.workerActive = true
      return { ok: true }
    }

    pushUiLog("SDK", "INFO", `[${sessionKey}] ${resumed ? "恢复" : "启动"} Session Worker (persistentPoll=${persistentPoll}${singleRun ? ", singleRun=true" : ""})`)
    session.workerActive = true
    void startSdkWorkerLoop(session, {
      persistentPoll,
      singleRun,
      singleRunEligible,
      singleRunIdleMin: normalizeSingleRunIdleMin(opts.singleRunIdleMin),
      promptCtx,
      taskMessage: promptCtx.taskMessage,
      historyTurns: promptCtx.historyTurns,
      firstTurn: !resumed || !!(opts.pendingMessageIds?.length),
      withMemory: !resumed,
    })

    return { ok: true }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    broadcastLog(`[SDK] 启动失败 ${sessionKey}: ${msg}`, "ERROR")
    // 不动 resume 映射：仍指向上一个可用的 agentId，重试可续上上下文
    const failed = sdkSessions.get(sessionKey)
    if (failed) closeAndRemoveSession(failed)
    broadcastSdkSessionStatus()
    return { ok: false, error: msg }
  } finally {
    pendingLaunches.delete(sessionKey)
  }
}

/** /stop 等主动终止：finish 当前流式卡，避免 Resume 后旧卡与新卡叠内容 */
async function sealStreamCardForStop(session: SdkSessionAgent): Promise<void> {
  const agg = session.streamAgg
  if (!agg?.cardId || agg.finished) {
    session.streamAgg = null
    return
  }
  if (agg.timer) {
    clearTimeout(agg.timer)
    agg.timer = null
  }
  sealAllThinking(agg)
  sealRunningTools(agg)
  agg.finished = true
  const finishCardId = agg.cardId
  session.streamAgg = null
  try {
    const payload = buildStreamPayload(agg, session.sessionKey)
    await postStreamCard(session.sessionKey, "finish", payload, {
      cardId: finishCardId,
      modelLabel: session.modelLabel,
      interrupted: true,
    })
    patchResumableStreamCard(session.sessionKey, undefined, { onlyIf: finishCardId })
  } catch { /* best-effort */ }
}

/** 停止并释放会话：先 abort 再 cancel（工具执行中 cancel 可能延迟，但不再调度/刷卡） */
function releaseSession(s: SdkSessionAgent): Promise<void> {
  s.abortController.abort()
  if (s.streamAgg?.timer) {
    clearTimeout(s.streamAgg.timer)
    s.streamAgg.timer = null
  }
  const { agent, run } = s
  s.run = null
  sdkSessions.delete(s.sessionKey)
  if (!run) {
    try { agent.close() } catch { /* best-effort */ }
    return Promise.resolve()
  }
  const timeout = new Promise<void>((r) => setTimeout(r, 2000))
  return Promise.race([run.cancel().catch(() => {}), timeout]).then(() => {
    try { agent.close() } catch { /* best-effort */ }
  })
}

/** 停止会话进程（保留 resume 映射，下条消息仍可续上下文；清上下文用 resetSdkSessionContext） */
export async function stopSdkSession(sessionKey: string): Promise<void> {
  for (const k of [...pendingLaunches]) {
    if (sessionKeyEquals(k, sessionKey)) pendingLaunches.delete(k)
  }
  const { stopSdkWorker } = await import("./sdk-session-worker.js")
  await stopSdkWorker(sessionKey)
  const s = findSdkSessionLoose(sessionKey)
  if (!s) return
  pushUiLog("SDK", "INFO", `[${s.sessionKey}] 会话已停止`)
  void sealStreamCardForStop(s).catch(() => {})
  await releaseSession(s)
  broadcastSdkSessionStatus()
}

/** 切模：写 override + 停止当前 Agent（如有）；有排队消息时 dispatch 自动拉起。 */
export async function switchSdkSessionModel(
  sessionKey: string,
  model: string,
  modelParams?: string,
  resourceId?: string,
): Promise<{ ok: boolean; deferred?: boolean; error?: string }> {
  const mid = model?.trim()
  if (!mid) return { ok: false, error: "model 不能为空" }
  ensureModelStore()
  const params = modelParams ?? ""
  const live = findSdkSessionLoose(sessionKey)
  const rid = resourceId?.trim() || live?.resourceId
  setSessionOverride(sessionKey, { model: mid, modelParams: params, ...(rid ? { resourceId: rid } : {}) })
  recordModelUse(sessionKey, { model: mid, modelParams: params, ...(rid ? { resourceId: rid } : {}) })

  const effectiveKey = live?.sessionKey ?? sessionKey
  if (effectiveKey !== sessionKey && !sessionKeyEquals(effectiveKey, sessionKey)) {
    setSessionOverride(effectiveKey, { model: mid, modelParams: params, ...(rid ? { resourceId: rid } : {}) })
  }

  if (live) {
    pushUiLog("SDK", "INFO", `[${effectiveKey}] 换模 → ${mid}，停止当前 Agent`)
    const { stopSdkWorker } = await import("./sdk-session-worker.js")
    await stopSdkWorker(effectiveKey)
    await releaseSession(live)
    broadcastSdkSessionStatus()
  } else {
    pushUiLog("SDK", "INFO", `[${sessionKey}] 已记下模型 ${mid}`)
  }
  return { ok: true, deferred: true }
}

/** 显式重置会话上下文（/reset）：停 run、清 SDK 账本与 resume，下条消息全新会话 */
export function resetSdkSessionContext(sessionKey: string): void {
  sessionResetGen.set(sessionKey, (sessionResetGen.get(sessionKey) ?? 0) + 1)
  void import("./sdk-session-worker.js").then(({ stopSdkWorker }) => stopSdkWorker(sessionKey))
  const live = findSdkSessionLoose(sessionKey)
  const workspaceDir =
    live?.workspaceDir
    ?? getResumable(sessionKey)?.workspaceDir
    ?? getSessionRecord(sessionKey)?.workspaceDir
    ?? workspaceDirFromSessionKey(sessionKey)
  if (live) void releaseSession(live)
  if (workspaceDir) clearSdkJsonlStore(workspaceDir, sessionKey)
  forgetResumable(sessionKey)
}

/** 搬运用导出：镜像优先（双引擎统一源）；无镜像回退 transcript API / 流式卡正文 */
export async function exportSdkTranscript(sessionKey: string): Promise<import("./agent-engine/types.js").TranscriptTurn[]> {
  try {
    const { readMirrorTurns, takeLastTurns } = await import("./carryover.js")
    const mirror = readMirrorTurns(sessionKey)
    if (mirror.length > 0) return takeLastTurns(mirror)
  } catch { /* 旧路径 */ }
  try {
    const live = sdkSessions.get(sessionKey)
    if (!live) return []
    try {
      const api = (live.agent as unknown as { getTranscript?: () => Promise<unknown> })?.getTranscript
      if (typeof api === "function") {
        const raw = await api.call(live.agent)
        if (Array.isArray(raw)) {
          const turns = (raw as { role?: unknown; text?: unknown; content?: unknown }[])
            .filter((m) => (m.role === "user" || m.role === "assistant") && typeof (m.text ?? m.content) === "string" && String(m.text ?? m.content).trim())
            .map((m) => ({ role: m.role as "user" | "assistant", text: String(m.text ?? m.content).trim() }))
          if (turns.length > 0) {
            const { takeLastTurns } = await import("./carryover.js")
            return takeLastTurns(turns)
          }
        }
      }
    } catch { /* 流式卡回退 */ }
    const { takeLastTurns } = await import("./carryover.js")
    const replies = (live.streamAgg?.segments ?? [])
      .filter((s): s is { type: "reply"; text: string } => s.type === "reply" && !!s.text.trim())
      .map((s) => ({ role: "assistant" as const, text: s.text.trim() }))
    return takeLastTurns(replies)
  } catch { return [] }
}

/**
 * 停止全部运行中的会话进程；保留 resume 映射（应用重启后上下文可恢复）。
 * 返回的 Promise 在所有 run 取消落库（或超时）后 resolve——退出前 await 可避免残留 active run。
 */
export function stopAllSdkSessions(): Promise<void> {
  pendingLaunches.clear()
  return import("./sdk-session-worker.js").then(({ stopAllSdkWorkers }) =>
    stopAllSdkWorkers().then(() => {
      const sessions = [...sdkSessions.values()]
      for (const s of sessions) s.abortController.abort()
      broadcastSdkSessionStatus()
      const releases = sessions.map(async (s) => {
        void sealStreamCardForStop(s).catch(() => {})
        await releaseSession(s)
      })
      return Promise.all(releases).then(() => {})
    }),
  )
}

export async function checkSdkApiKey(apiKey: string): Promise<{ ok: boolean; email?: string; error?: string }> {
  const key = apiKey?.trim()
  if (!key) return { ok: false, error: "API Key 未配置" }

  try {
    const { Cursor } = await import("@cursor/sdk")
    const me = await Cursor.me({ apiKey: key })
    return { ok: true, email: me.userEmail }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: msg }
  }
}

const SDK_COMPLETE_TIMEOUT_MS = 60_000

/**
 * 一次性文本补全：临时 Agent 在空临时目录里跑一次就丢，不带任何内置工具，也不读项目/用户设置。
 * 模型用调用方给的会话当前模型（空或 "auto" 落到默认模型），不带推理档位等参数，用该模型的默认档。
 */
export async function completeSdkText(apiKey: string, model: string, prompt: string): Promise<{ ok: boolean; text?: string; error?: string }> {
  const key = apiKey?.trim()
  if (!key) return { ok: false, error: "API Key 未配置" }

  const dir = mkdtempSync(join(tmpdir(), "lk-sdk-complete-"))
  let agent: SDKAgent | undefined
  try {
    agent = await Agent.create({
      apiKey: key,
      model: { id: sdkModelOrDefault(model) },
      tools: [],
      local: { cwd: dir, settingSources: [], sandboxOptions: { enabled: false }, store: new SdkAppendStore(dir) },
    })
    const run = await agent.send(prompt)
    const res = await withTimeout(run.wait(), SDK_COMPLETE_TIMEOUT_MS, "SDK 文本补全")
    if (res.status !== "finished") return { ok: false, error: res.error?.message ?? `运行${res.status}` }
    return { ok: true, text: res.result ?? "" }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  } finally {
    try { agent?.close() } catch { /* best-effort */ }
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }
  }
}

export interface SdkModelOption {
  id: string
  label: string
  params: string
  current: boolean
}

/** 与设置页同一套：modelSlug（含 params 里的 1m/300k） */
function modelSlug(id: string, params: { id: string; value: string }[]): string {
  return modelSlugFromParams(id, params)
}

export async function listSdkModels(apiKey: string, currentModelId?: string, currentModelParams?: string): Promise<{ ok: boolean; models: SdkModelOption[]; error?: string }> {
  const key = apiKey?.trim()
  if (!key) return { ok: false, models: [], error: "API Key 未配置" }

  try {
    const { Cursor } = await import("@cursor/sdk")
    const sdkModels = await Cursor.models.list({ apiKey: key })
    const currentModel = currentModelId?.trim() || ""
    const currentParams = currentModelParams?.trim() || ""

    const models: SdkModelOption[] = []
    for (const m of sdkModels) {
      if (m.variants && m.variants.length > 0) {
        const slugCount = new Map<string, number>()
        for (const v of m.variants) {
          const s = modelSlug(m.id, v.params)
          slugCount.set(s, (slugCount.get(s) || 0) + 1)
        }
        for (const v of m.variants) {
          const ps = JSON.stringify(v.params)
          const slug = modelSlug(m.id, v.params)
          const hasDup = (slugCount.get(slug) || 0) > 1
          const label = hasDup
            ? `${slug} (${v.params.map((p) => `${p.id}=${p.value}`).join(", ")})`
            : slug
          rememberModelLabel(m.id, ps, label)
          models.push({
            id: m.id,
            label,
            params: ps,
            current: m.id === currentModel && ps === currentParams,
          })
        }
      } else {
        const label = m.id
        rememberModelLabel(m.id, "", label)
        models.push({
          id: m.id,
          label,
          params: "",
          current: m.id === currentModel && !currentParams,
        })
      }
    }
    return { ok: true, models }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, models: [], error: msg }
  }
}
