import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { randomUUID, randomBytes } from "node:crypto"
import * as http from "node:http"
import * as path from "node:path"
import * as fs from "node:fs"
import * as os from "node:os"
import { app, BrowserWindow, dialog, ipcMain, powerSaveBlocker, shell } from "electron"
import {
  getConfig, saveConfig, type AppConfig,
  getChannels, getEnabledChannels, getChannel,
  updateChannel, migrateLegacyConfig, effectiveWorkspaceDir,
  resolveChannelForSession, getAgentResource, resolveChannelModel,
  getChannelFavoriteWorkspaces, setChannelFavoriteWorkspaces, migrateFavoriteWorkspacesToChannels,
  mainChatScopeKey, setMainChatIdForScope, upsertRepoProfiles, type MessageChannel,
  retireGlobalWorkspaceDir, primaryProbeWorkspace,
} from "./config-store"
import { parseChatKey, channelIdFromSessionKey, chatIdFromSessionKey, normalizeSessionKey, type DaemonChannelConfig, type ChannelStatusInfo } from "../src/shared/channel-types"
import { validateCron, readTasksFromFile, writeTasksToFile, previewCronNextRuns, getNextCronFireLabel } from "./cron-scheduler"
import { cancelAiTask } from "./session-tasks"
import type { ScheduledTask } from "../src/shared/scheduled-task"
import { isAiTask, mergeSavedTasksKeepingAi } from "../src/shared/ai-schedule.js"
import { keepTaskAppSessions } from "../src/shared/task-delivery.js"
import { aiScheduleStateFile, readAiScheduleRuns } from "../src/shared/ai-schedule-state.js"
import { readTaskRuns, taskRunLogFile } from "../src/shared/task-run-log.js"
import { buildSessionSchedules, removeUserTask } from "../src/shared/session-schedule-build.js"
import type { SessionTaskTarget } from "../src/shared/session-schedule.js"
import { resetChangedTaskModelOverrides } from "../src/shared/task-model-reset.js"
import { pushLog, pushUiLog, broadcastLog, getLogBuffer, clearLogBuffer, escapeLogContentSingleLine } from "./ui-logger"
import { shellPathReady } from "./shell-path"
import { startMainPerfMonitor, getMainPerfStats } from "./main-perf"
import { applyProxyEnv, syncMainProcessProxyEnv } from "./agent-env"
import { createUtf8Decoder, decodeUtf8Chunk, finishUtf8Decoder } from "../src/shared/utf8-stream.js"
import { redactDeep, redactedTail } from "../src/shared/redact.js"
import { migrateDataLayout } from "../src/shared/data-paths.js"
import { ensureSessionLayoutMigrated } from "../src/shared/session-layout-migrate.js"
import {
  getAgentEngine,
  activeAgentSessionCount,
  handleAgentPollPhase,
  clearAgentFailStreaks,
  switchAgentSessionModel,
  switchAgentSessionReasoning,
  switchAgentSessionProvider,
  getAgentSessionDiagnostics,
  getAgentResumableSummary,
  listAllAgentSessions,
  warmupAgentModels,
} from "./agent-engine"
import { noteGlobalSdkError, clearSdkFailStreak, checkSdkApiKey, listSdkModels } from "./agent-sdk"
import { initSessionModelStore, listQuickModels, getSessionOverride, removeRecentModel } from "../src/shared/session-model-store.js"
import { getSessionUsages } from "./session-usage-view"
import { initHarnessMcpStore } from "../src/shared/harness-mcp-store.js"
import { isThinkingLevel } from "../src/shared/session-thinking-store.js"
import { initHarnessRuleStore } from "../src/shared/harness-rule-store.js"
import { registerFeishuApp } from "./feishu-register"
import {
  setDaemonPort,
  cleanupChannelWorkspaces,
} from "./workspace-injector"
import {
  invalidateMcpEnabledCache,
  getMcpServerList,
  getMcpEnabledMap,
  deleteMcpServer,
  saveMcpServer,
  McpServerEntry,
} from "./mcp-manager"
import { FileCommand, reportCommandResult, handleFeishuModelCommand, handleFeishuMcpCommand, handleFeishuTaskCommand, type TaskRunFn } from "./command-handler"
import { handleFeishuProjectCommand, handleProjectSyncSignal, fillProjectNewFromText, handleProjectNewSubmit, replySetupHub, executeProjectDelete, archiveProjectGroup } from "./project-commands"
import { sendWelcomeCard } from "./quick-start-card"
import { buildHelpBodyForAdmin, buildHelpButtons } from "../src/shared/quick-start.js"
import { isGitRepoRoot } from "./project-worktree"
import { getDefaultNodeGuide } from "./project-prompts"
import {
  fetchCatalog,
  getSyncStatusForCatalogEntry,
  importGroupFromHub,
  importNodeFromHub,
  listHubNodes,
  previewHubItem,
  syncGroupFromHub,
  syncNodeFromHub,
  uploadGroup,
  uploadNode,
} from "./flow-hub-service"
import { exportConfigBundle, importConfigBundle, inspectConfigBundle, getLocalConfigSectionStats, type ConfigSection } from "./config-backup"
import { initProjectStore, getProject, getCurrentProject, listProjects, findProjectByGroupChat, getNodeGroups, saveNodeGroups, saveProject, parseNodeGroupExport, resolveUniqueNodeGroupId, setCurrentProjectId } from "../src/shared/project-store.js"
import { projectIdFromSessionKey, type ProjectNodeGroupDef } from "../src/shared/project-types.js"
import { bindProjectFromSettings, createProjectFromApp, deleteProjectByUser, setProjectArchivedByUser, getProjectView, inspectProjectRepo, listProjectChannelOptions, listProjectItems, listProjectRepoOptions, listProjectTemplates, projectHostRpcHandlers, projectsRootDir, runProjectStepFromApp, unbindProjectFromSettings } from "./project-create"
import { createHostRpcDispatcher } from "./host-rpc"
import { HOST_RPC_PREFIX } from "../src/shared/host-rpc.js"
import type { ProjectBindingChoice, ProjectCreateInput } from "../src/shared/project-app-types.js"
import { changeProjectGroups, templateUsage } from "../src/shared/project-create-plan.js"
import {
  readGitBranch,
  formatSessionLabel,
  resolveWorkspaceFromSessionKey,
  dirBaseName,
} from "../src/shared/session-label.js"
import { readLockFile, getLockFilePath, httpGet, httpPost, syncActiveSession, getCurrentActiveSession, enqueueToSession, resolveMainChatId, resolveMainSessionKey } from "./daemon-client"
import { forwardAppChatEvent, releaseQueuedAppChatMessages, renameAppChatSession, suggestAppChatSessionTitle } from "./app-chat"
import { resolveEffectiveSessionKey, resolveEffectiveModel } from "./session-key-resolver"
import {
  applyChannelWorkspaceSwitch,
  buildDaemonChannelConfig,
  formatWorkspaceSwitchText,
  pushChannelRuntimeToDaemon,
} from "./workspace-switch"
import {
  isSessionAgentRunning, stopSessionAgent, stopAllSessionAgents, interruptSessionTurn, endSessionStandby,
  dispatchSessionAgents, launchSessionAgent, triggerScheduledTaskNow,
  notifyChatFallback,
  getSessionAgentList, handleChatCommand, clearMessageQueue, getQueueMessages, deleteQueueMessage, formatSessionStatusBlock,
  listMainSessionTabs, listDashboardTree, resolveSessionModels, switchMainSession, deleteUserSession, leaveProjectSession,
  pullMergedMessagesFromQueue, isMainUser, extractChatId, chatNameCache, rememberP2pNames,
  fetchChatNames, fetchUserNames, initSessionDispatcher, previousActiveSessionMap,
  formatCurrentSessionBlock, currentResourceIdForSession, scheduleContextForSession, listTasksBoundToDelete,
  enforceChannelAccess,
  applyChannelPolicyChanges,
  resetSessionConversation,
  stopSessionByUser,
} from "./session-dispatcher"
import { resolveSessionWorkspaceDir } from "../src/shared/session-workspace.js"
import {
  listSessionsForManager, restoreSessionDefault, resetManagedSession, deleteManagedSession,
  previewSessionCleanup, runSessionCleanup,
  previewChannelModelImpact, clearOthersModelOverrides, stopOthersFollowingDefault,
} from "./session-manager"
import { sendQueuedNowFlow, type SendQueuedNowResult } from "./send-queued-now"
import { runGroupCommand } from "./group-command"
import { wakeAgyWorkers } from "./agy-worker-registry"
import { lookupChatName } from "./session-chat-name"
export { applyProxyEnv, syncMainProcessProxyEnv, bootstrapProxyEnv } from "./agent-env"
export { getLogBuffer } from "./ui-logger"
export { checkSdkApiKey, listSdkModels, noteGlobalSdkError, clearSdkFailStreak } from "./agent-sdk"
export { getQueueMessages, clearMessageQueue, deleteQueueMessage } from "./session-dispatcher"


async function stopAgent(): Promise<void> {
  const timeout = new Promise<void>((r) => setTimeout(r, 12_000))
  await Promise.race([stopAllSessionAgents(), timeout])
}

function getIndependentTaskStatuses(): Record<string, { running: boolean; pid?: number; startedAt?: number }> {
  const out: Record<string, { running: boolean; pid?: number; startedAt?: number }> = {}
  for (const s of listAllAgentSessions()) {
    if (s.chatType === "task" || s.chatType === "temp") out[s.sessionKey] = { running: true, startedAt: s.startedAt }
  }
  return out
}


const UNIFIED_DAEMON_PREFIX = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}\.\d{3} \[Daemon\] /

function pushDaemonStderrLine(rawLine: string): void {
  const t = rawLine.trim()
  if (!t) return
  if (UNIFIED_DAEMON_PREFIX.test(t)) {
    pushLog(t.replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:)/, "$1 $2"))
    return
  }
  pushUiLog("Daemon", "WARN", t)
}


export interface DaemonStatus {
  running: boolean
  /** 正在启动中（spawn 到就绪期间），UI 据此显示"启动中"并禁用启动按钮 */
  starting?: boolean
  version?: string
  uptime?: number
  queueLength?: number
  queueCounts?: { pending: number; processing: number }
  hasChatId?: boolean
  agentRunning?: boolean
  agentPid?: number | null
  sessionAgentCount?: number
  error?: string
  workspaceMismatch?: boolean
  daemonWorkspaceDir?: string
  channels?: ChannelStatusInfo[]
  feishuEnabled?: boolean
  feishuConnected?: boolean
  wechatEnabled?: boolean
  wechatStatus?: string
  wechatReady?: boolean
}

let daemonProcess: ChildProcess | null = null
let statusInterval: NodeJS.Timeout | null = null
let cachedPort: number | null = null
/** daemon 经标准输出发来的「要宿主做件事并回结果」的请求（管理 MCP 的 manage_project 建项等） */
const handleHostRpcLine = createHostRpcDispatcher({
  post: (url, body) => httpPost(url, body),
  handlers: projectHostRpcHandlers,
  warn: (m) => pushUiLog("Daemon", "WARN", `[HostRpc] ${m}`),
})
/** 本次由本应用启动成功时 Daemon 所绑定的工作目录（用于目录切换后的状态判断） */
let activeDaemonWorkspaceDir: string | null = null

/** 期望 Daemon 处于运行态：true 时若进程意外退出则自动重启；主动停止/退出应用置 false */
let daemonShouldRun = false
/** 启动进行中（含自动启动/自愈重启），用于向 UI 暴露"启动中"状态 */
let daemonStarting = false
let daemonRestartTimer: NodeJS.Timeout | null = null
let daemonRestartCount = 0
let lastDaemonStartAt = 0
const DAEMON_AUTO_RESTART_DELAY_MS = 3_000
const DAEMON_RESTART_WINDOW_MS = 60_000
const DAEMON_RESTART_MAX = 5

/** 运行期意外退出的自愈重启：带 crash-loop 退避（窗口内超限即停手报警，等待人工介入） */
function scheduleDaemonAutoRestart(exitCode: number | null): void {
  if (!daemonShouldRun) return
  if (daemonRestartTimer) { clearTimeout(daemonRestartTimer); daemonRestartTimer = null }
  const now = Date.now()
  if (now - lastDaemonStartAt > DAEMON_RESTART_WINDOW_MS) daemonRestartCount = 0
  if (daemonRestartCount >= DAEMON_RESTART_MAX) {
    daemonShouldRun = false
    broadcastLog(`[Daemon] 短时间内异常退出 ${daemonRestartCount} 次，已停止自动重启，请检查后在主页手动启动`, "ERROR")
    return
  }
  daemonRestartCount++
  broadcastLog(`[Daemon] 异常退出 (code=${exitCode})，${DAEMON_AUTO_RESTART_DELAY_MS / 1000}s 后自动重启 (第 ${daemonRestartCount}/${DAEMON_RESTART_MAX} 次)`, "WARN")
  daemonRestartTimer = setTimeout(() => {
    daemonRestartTimer = null
    if (!daemonShouldRun) return
    void startDaemon().then((r) => {
      if (!r.ok) broadcastLog(`[Daemon] 自动重启失败: ${r.error}`, "ERROR")
    })
  }, DAEMON_AUTO_RESTART_DELAY_MS)
}

let tempWsClient: import("@larksuiteoapi/node-sdk").WSClient | null = null
let tempConnAbort: (() => void) | null = null

// ── 主用户绑定等待器（daemon armed-bind 模式）──────────────
let bindWaiter: { channelId: string; resolve: (chatId: string) => void } | null = null

function resolveBindWaiter(channelId: string, chatId: string): void {
  if (bindWaiter && bindWaiter.channelId === channelId) {
    const w = bindWaiter
    bindWaiter = null
    w.resolve(chatId)
  }
}

// ── 微信临时连接：等待首条消息（Daemon 未运行时的绑定兜底）──
let wechatTempMgr: { stop: () => Promise<void> } | null = null

async function wechatWaitFirstMessageImpl(token: string, accountId: string, channelId?: string): Promise<{ ok: boolean; chatId?: string; error?: string }> {
  if (wechatTempMgr) { try { await wechatTempMgr.stop() } catch { /* ignore */ } wechatTempMgr = null }
  const dataDir = channelId
    ? path.join(app.getPath("userData"), "wechat-data", channelId)
    : path.join(app.getPath("userData"), "wechat-data")
  const { WeChatManager } = await import("../src/wechat-manager.js")

  return new Promise<{ ok: boolean; chatId?: string; error?: string }>((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return; done = true
      wechatTempMgr?.stop().catch(() => {}); wechatTempMgr = null
      resolve({ ok: false, error: "等待超时(5分钟)，请重试" })
    }, 5 * 60_000)

    const mgr = new WeChatManager({
      dataDir,
      log: (level: string, ...args: unknown[]) => console.log(`[main-wechat-temp] [${level}]`, ...args),
      onMessage: (msg: { chatType: string; chatId: string }) => {
        if (done) return
        if (msg.chatType === "p2p" && msg.chatId) {
          done = true; clearTimeout(timer)
          const stateFile = path.join(dataDir, "state.json")
          try {
            let st: Record<string, unknown> = {}
            if (fs.existsSync(stateFile)) st = JSON.parse(fs.readFileSync(stateFile, "utf-8"))
            st.lastChatId = msg.chatId
            if (!fs.existsSync(path.dirname(stateFile))) fs.mkdirSync(path.dirname(stateFile), { recursive: true })
            fs.writeFileSync(stateFile, JSON.stringify(st))
          } catch { /* ignore */ }
          mgr.stop().then(() => { wechatTempMgr = null }).catch(() => { wechatTempMgr = null })
          resolve({ ok: true, chatId: msg.chatId })
        }
      },
    })
    wechatTempMgr = mgr
    mgr.start(token, accountId).catch((err: Error) => {
      if (done) return; done = true; clearTimeout(timer)
      wechatTempMgr = null
      resolve({ ok: false, error: err?.message ?? "连接失败" })
    })
  })
}

function getDaemonEntryPath(): string {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "daemon", "daemon-entry.mjs")
  }
  const bundled = path.join(app.getAppPath(), "dist-bundle", "daemon-entry.mjs")
  if (fs.existsSync(bundled)) return bundled
  return path.join(app.getAppPath(), "dist", "daemon-entry.js")
}

async function startTempConnection(appId: string, appSecret: string): Promise<{ chatId: string }> {
  stopTempConnection()
  const Lark = await import("@larksuiteoapi/node-sdk")
  return new Promise((resolve, reject) => {
    let settled = false
    // 任何终态（成功/超时/取消/失败）都必须关闭临时连接：飞书按连接负载均衡推送事件，
    // 残留连接会截走 Daemon 正式连接的消息（且在主进程里，重启 Daemon 无法恢复）
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      tempConnAbort = null
      if (tempWsClient) {
        try { tempWsClient.close({ force: true }) } catch { /* ignore */ }
        tempWsClient = null
      }
      fn()
    }
    const timeout = setTimeout(() => {
      settle(() => reject(new Error("绑定超时（90秒内未收到飞书私聊消息）")))
    }, 90_000)
    tempConnAbort = () => settle(() => reject(new Error("cancelled")))

    const eventDispatcher = new Lark.EventDispatcher({}).register({
      "im.message.receive_v1": (data: any) => {
        const msg = data?.message
        if ((msg?.chat_type ?? "p2p") !== "p2p") return
        settle(() => resolve({ chatId: msg?.chat_id ?? "" }))
      },
    })

    const wsClient = new Lark.WSClient({ appId, appSecret, loggerLevel: Lark.LoggerLevel.error, autoReconnect: false })
    tempWsClient = wsClient
    wsClient.start({ eventDispatcher })
      .then(() => pushLog("[TEMP_CONN] 飞书临时 WebSocket 连接建立成功"))
      .catch((e: any) => settle(() => reject(new Error(`WebSocket 连接失败: ${e?.message ?? e}`))))
  })
}

function stopTempConnection(): void {
  if (tempConnAbort) { tempConnAbort(); tempConnAbort = null }
  if (tempWsClient) {
    try { tempWsClient.close({ force: true }) } catch { /* ignore */ }
    tempWsClient = null
  }
}



async function httpsPost(url: string, body: object, headers: Record<string, string> = {}, timeoutMs = 5000): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json().catch(() => null)
}

async function httpsGet(url: string, headers: Record<string, string> = {}, timeoutMs = 8000): Promise<any> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json().catch(() => null)
}

/** 用凭据获取飞书机器人应用信息（app_name / open_id），凭据无效时返回错误 */
async function fetchLarkBotInfo(appId: string, appSecret: string): Promise<{ ok: boolean; name?: string; openId?: string; error?: string }> {
  try {
    const tokenResp = await httpsPost("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      app_id: appId, app_secret: appSecret,
    })
    const token = tokenResp?.tenant_access_token
    if (!token) return { ok: false, error: tokenResp?.msg || "凭据无效（获取 token 失败）" }
    const botResp = await httpsGet("https://open.feishu.cn/open-apis/bot/v3/info", { Authorization: `Bearer ${token}` })
    const bot = botResp?.bot
    if (!bot?.app_name) return { ok: false, error: botResp?.msg || "未获取到机器人信息（请确认已开启机器人能力）" }
    return { ok: true, name: bot.app_name, openId: bot.open_id }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "请求失败" }
  }
}

async function larkSendTestMessage(channel: MessageChannel, receiveId: string): Promise<void> {
  if (!channel.larkAppId || !channel.larkAppSecret) throw new Error("飞书凭据未配置")
  const tokenResp = await httpsPost("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
    app_id: channel.larkAppId,
    app_secret: channel.larkAppSecret,
  })
  const token = tokenResp?.tenant_access_token
  if (!token) throw new Error("获取 access_token 失败")
  const sendResp = await httpsPost(
    `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=chat_id`,
    { receive_id: receiveId, msg_type: "interactive", content: JSON.stringify({ schema: "2.0", config: { wide_screen_mode: true }, body: { elements: [{ tag: "markdown", content: "🔗 绑定测试成功！连接正常。" }] } }) },
    { Authorization: `Bearer ${token}` },
  )
  if (sendResp?.code !== 0) throw new Error(sendResp?.msg || "发送失败")
}

async function wechatSendTestMessage(channel: MessageChannel): Promise<void> {
  if (!channel.wechatToken) throw new Error("微信 Token 未配置")
  const dataDir = path.join(app.getPath("userData"), "wechat-data", channel.id)
  return wechatSendTestMessageRaw(channel.wechatToken, dataDir, channel.mainUserEnabled ? channel.mainUserChatId : "")
}

async function wechatSendTestMessageRaw(token: string, dataDir: string, preferredChatId?: string): Promise<void> {
  if (!token?.trim()) throw new Error("微信 Token 未配置")
  const stateFile = path.join(dataDir, "state.json")
  if (!fs.existsSync(stateFile)) throw new Error("暂无微信交互记录，请先给机器人发一条消息")
  const state = JSON.parse(fs.readFileSync(stateFile, "utf-8"))
  const chatId = preferredChatId?.trim() || (state?.lastChatId as string | undefined)
  if (!chatId) throw new Error("暂无微信交互记录，请先给机器人发一条消息")
  const ctFile = path.join(dataDir, "wechat-ctx-tokens.json")
  if (!fs.existsSync(ctFile)) throw new Error("无会话上下文，请先给机器人发一条消息")
  const ctMap = JSON.parse(fs.readFileSync(ctFile, "utf-8")) as Record<string, string>
  const contextToken = ctMap[chatId]
  if (!contextToken) throw new Error("无会话上下文，请先给机器人发一条消息")
  const clientId = `claw:${Date.now()}-${randomBytes(4).toString("hex")}`
  const uin = Buffer.from(String(randomBytes(4).readUInt32BE(0)), "utf-8").toString("base64")
  const bodyStr = JSON.stringify({
    msg: {
      from_user_id: "", to_user_id: chatId, client_id: clientId,
      message_type: 2, message_state: 2,
      item_list: [{ type: 1, text_item: { text: "🔗 微信测试成功！连接正常。" } }],
      context_token: contextToken,
    },
    base_info: { channel_version: "standalone-0.1.0" },
  })
  const res = await fetch("https://ilinkai.weixin.qq.com/ilink/bot/sendmessage", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "AuthorizationType": "ilink_bot_token",
      "Authorization": `Bearer ${token.trim()}`,
      "Content-Length": String(Buffer.byteLength(bodyStr, "utf-8")),
      "X-WECHAT-UIN": uin,
    },
    body: bodyStr,
  })
  const raw = await res.text()
  if (!res.ok) throw new Error(`微信 API 错误 ${res.status}: ${raw}`)
  try {
    const json = JSON.parse(raw)
    if (json.ret && json.ret !== 0) throw new Error(`微信 API 返回错误: ${json.errmsg ?? raw}`)
  } catch (e) {
    if (e instanceof SyntaxError) return
    throw e
  }
}


export async function getDaemonStatus(): Promise<DaemonStatus> {
  const cfgWs = primaryProbeWorkspace()

  const statusFromHealth = (port: number, health: Record<string, unknown>): DaemonStatus => {
    cachedPort = port
    setDaemonPort(port)
    const status: DaemonStatus = {
      running: true,
      version: health.version as string,
      uptime: health.uptime as number,
      queueLength: health.queueLength as number,
      queueCounts: health.queueCounts as { pending: number; processing: number } | undefined,
      hasChatId: health.hasChatId as boolean,
      agentRunning: activeAgentSessionCount() > 0,
      agentPid: null,
      sessionAgentCount: activeAgentSessionCount(),
      channels: health.channels as ChannelStatusInfo[] | undefined,
      feishuEnabled: health.feishuEnabled as boolean | undefined,
      feishuConnected: health.feishuConnected as boolean | undefined,
      wechatEnabled: health.wechatEnabled as boolean | undefined,
      wechatStatus: health.wechatStatus as string | undefined,
      wechatReady: health.wechatReady as boolean | undefined,
    }
    return status
  }

  const tryHealth = async (port: number): Promise<DaemonStatus | null> => {
    try {
      const health = await httpGet(`http://127.0.0.1:${port}/health`) as Record<string, unknown>
      if (health.status !== "ok") {
        return null
      }
      return statusFromHealth(port, health)
    } catch {
      return null
    }
  }

  const lock = readLockFile()
  if (lock?.port) {
    const st = await tryHealth(lock.port)
    if (st) {
      const mismatch =
        activeDaemonWorkspaceDir !== null && activeDaemonWorkspaceDir !== cfgWs
      if (mismatch) {
        st.workspaceMismatch = true
        st.daemonWorkspaceDir = activeDaemonWorkspaceDir ?? undefined
      }
      return st
    }
  }

  if (cachedPort) {
    const st = await tryHealth(cachedPort)
    if (st) {
      const mismatch =
        !lock?.port ||
        lock.port !== cachedPort ||
        (activeDaemonWorkspaceDir !== null && activeDaemonWorkspaceDir !== cfgWs)
      if (mismatch) {
        st.workspaceMismatch = true
        st.daemonWorkspaceDir = activeDaemonWorkspaceDir ?? undefined
      }
      return st
    }
  }

  return { running: false, starting: daemonStarting, error: daemonStarting ? undefined : "Daemon 未运行" }
}

/** 通道是否凭据齐全可下发给 Daemon */
function channelReady(c: MessageChannel): boolean {
  if (!c.enabled) return false
  if (c.type === "app") return true
  if (c.type === "feishu") return !!(c.larkAppId?.trim() && c.larkAppSecret?.trim())
  return !!c.wechatToken?.trim()
}

function buildDaemonChannelConfigs(): DaemonChannelConfig[] {
  return getChannels().map(buildDaemonChannelConfig).filter((c): c is DaemonChannelConfig => c !== null)
}

function diffChannelEnabledChanges(prev: MessageChannel[], next: MessageChannel[]): { start: MessageChannel[]; stop: string[] } {
  const prevById = new Map(prev.map((c) => [c.id, c]))
  const nextById = new Map(next.map((c) => [c.id, c]))
  const start: MessageChannel[] = []
  const stop: string[] = []

  for (const c of next) {
    const was = prevById.get(c.id)
    if (!was) {
      if (c.enabled && channelReady(c)) start.push(c)
      continue
    }
    if (was.enabled && !c.enabled) stop.push(c.id)
    else if (!was.enabled && c.enabled && channelReady(c)) start.push(c)
  }
  for (const c of prev) {
    if (!nextById.has(c.id) && c.enabled) stop.push(c.id)
  }
  return { start, stop }
}

async function applyChannelLifecycleChanges(prev: MessageChannel[], next: MessageChannel[]): Promise<void> {
  const { start, stop } = diffChannelEnabledChanges(prev, next)
  if (start.length === 0 && stop.length === 0) return
  const port = cachedPort ?? readLockFile()?.port
  if (!port) return
  for (const id of stop) {
    try {
      await httpPost(`http://127.0.0.1:${port}/api/channel-lifecycle`, { action: "stop", id }, 5000)
    } catch (e: unknown) {
      broadcastLog(`[Channels] 通道停用失败(${id}): ${e instanceof Error ? e.message : e}`, "WARN")
    }
  }
  for (const c of start) {
    const cfg = buildDaemonChannelConfig(c)
    if (!cfg) continue
    try {
      await httpPost(`http://127.0.0.1:${port}/api/channel-lifecycle`, { action: "start", channel: cfg }, 10000)
    } catch (e: unknown) {
      broadcastLog(`[Channels] 通道启用失败(${c.name || c.id}): ${e instanceof Error ? e.message : e}`, "WARN")
    }
  }
  broadcastLog(`[Channels] 通道启停已热更新（${stop.length} 停 / ${start.length} 启）`)
  broadcastStatus(await getDaemonStatus())
}

export async function startDaemon(): Promise<{ ok: boolean; error?: string }> {
  if (daemonRestartTimer) { clearTimeout(daemonRestartTimer); daemonRestartTimer = null }
  const config = getConfig()
  const channelConfigs = buildDaemonChannelConfigs()
  if (channelConfigs.length === 0) {
    return { ok: false, error: "至少需要配置一个可用的消息通道（设置 → 消息通道）" }
  }
  const wsFallback = primaryProbeWorkspace()

  const existingStatus = await getDaemonStatus()
  if (existingStatus.running) {
    if (daemonProcess) {
      startStatusPolling()
      return { ok: true }
    }
    try {
      const lock = readLockFile()
      const portToShutdown = lock?.port ?? cachedPort
      if (portToShutdown) {
        await httpPost(`http://127.0.0.1:${portToShutdown}/shutdown`, {})
        await new Promise((r) => setTimeout(r, 1500))
      }
    } catch { /* ignore orphan cleanup */ }
  }

  // 强制清理旧 lock，确保 waitForLockFile 不会读到残留数据
  try { fs.unlinkSync(getLockFilePath()) } catch { /* ok if absent */ }

  const entryPath = getDaemonEntryPath()
  if (!fs.existsSync(entryPath)) {
    return { ok: false, error: `Daemon 入口文件不存在: ${entryPath}` }
  }

  daemonStarting = true
  broadcastStatus({ running: false, starting: true })

  try {
    const templateDir = app.isPackaged
      ? path.join(process.resourcesPath, "template")
      : path.join(app.getAppPath(), "resources", "template")

    // daemon 和它起的 Agent 继承这份 PATH：macOS / Linux 要等终端里的 PATH 补进来，否则它们找不到 node / lark-cli / meegle
    await shellPathReady()
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      LARK_WORKSPACE_DIR: wsFallback,
      APP_DATA_DIR: app.getPath("userData"),
      LK_HARNESS_TEMPLATE_DIR: templateDir,
      NODE_USE_ENV_PROXY: "1",
      // daemon 靠它发现应用已退出并自行结束（应用被强杀时子进程不会自动跟着死）
      LK_HARNESS_PARENT_PID: String(process.pid),
      CLAW_CHANNELS_JSON: JSON.stringify(channelConfigs),
      ...(config.daemonPort ? { LARK_DAEMON_PORT: String(config.daemonPort) } : {}),
    }
    applyProxyEnv(env, config)

    let earlyOutput = ""
    let earlyExit: number | null = null
    let daemonStdoutBuf = ""
    let daemonStderrBuf = ""
    const daemonOutDec = createUtf8Decoder()
    const daemonErrDec = createUtf8Decoder()

    daemonProcess = spawn(process.execPath, [entryPath], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
    })

    daemonProcess.stdout?.on("data", (d: Buffer) => {
      const chunk = decodeUtf8Chunk(daemonOutDec, d)
      earlyOutput += chunk
      daemonStdoutBuf += chunk
      const parts = daemonStdoutBuf.split(/\r?\n/)
      daemonStdoutBuf = parts.pop() ?? ""
      for (const raw of parts) {
        const line = raw.trim()
        if (!line || line.startsWith("[info]:")) continue
        if (line.startsWith(HOST_RPC_PREFIX)) {
          void handleHostRpcLine(line, cachedPort ?? readLockFile()?.port)
          continue
        }
        if (line.startsWith("__PROJECT_NOTIFY__:")) {
          try {
            const { chatId, text, buttons, footer, filePath, sessionKey } = JSON.parse(line.slice("__PROJECT_NOTIFY__:".length)) as {
              chatId: string; text: string; buttons?: { label: string; cmd: string; section?: string }[]; footer?: string; filePath?: string; sessionKey?: string
            }
            if (chatId && text) {
              const port = cachedPort ?? readLockFile()?.port
              const body = footer ? `${text}\n\n---\n${footer}` : text
              if (port) {
                void (async () => {
                  // 先发产物文件再发结论卡；出站均登记项目会话——用户引用文件/卡片回复时路由回项目会话
                  if (filePath && fs.existsSync(filePath)) {
                    await httpPost(`http://127.0.0.1:${port}/api/send-file`, {
                      file_path: filePath, session_key: sessionKey || chatId,
                    }, 15000).catch(() => {})
                  }
                  await reportCommandResult(port, "", true, body, chatId, buttons, sessionKey ? { sessionKey } : undefined)
                })()
              } else {
                void notifyChatFallback(chatId, body)
              }
            }
          } catch { /* ignore */ }
          continue
        }
        if (line.startsWith("__PROJECT_SYNC__:")) {
          try {
            const payload = JSON.parse(line.slice("__PROJECT_SYNC__:".length))
            void handleProjectSyncSignal(payload)
          } catch { /* ignore */ }
          continue
        }
        if (line.startsWith("__PROJECT_NEW_FILL__:")) {
          try {
            const payload = JSON.parse(line.slice("__PROJECT_NEW_FILL__:".length)) as {
              chatId: string; messageId: string; text: string
            }
            const port = cachedPort ?? readLockFile()?.port
            if (port && payload.chatId && payload.messageId) {
              void fillProjectNewFromText(port, payload.messageId, payload.chatId, payload.text || "")
            }
          } catch { /* ignore */ }
          continue
        }
        if (line.startsWith("__PROJECT_DELETE__:")) {
          try {
            const { projectId } = JSON.parse(line.slice("__PROJECT_DELETE__:".length)) as { projectId: string }
            if (projectId) {
              const target = getProject(projectId)
              void (async () => {
                await executeProjectDelete(projectId)
                const port = cachedPort ?? readLockFile()?.port
                if (target && port) await archiveProjectGroup(port, target)
              })()
            }
          } catch { /* ignore */ }
          continue
        }
        if (line.startsWith("__PROJECT_PROFILE_UPSERT__:")) {
          void (async () => { try {
            const payload = JSON.parse(line.slice("__PROJECT_PROFILE_UPSERT__:".length)) as {
              path: string; baseBranch: string; testBranch?: string; developBranch?: string
              chatId?: string; messageId?: string
            }
            const port = cachedPort ?? readLockFile()?.port
            // setup 表单提交（带 chatId）：路径必须是 git 根目录，否则拒绝并回错误（原卡置为错误视图）
            if (payload.chatId && !(await isGitRepoRoot(payload.path))) {
              if (port) {
                void reportCommandResult(port, payload.messageId || "", false,
                  `❌ 不是有效 git 根目录，未保存：${payload.path}`, payload.chatId,
                  [{ label: "重新添加", cmd: "/p setup add" }, { label: "返回 setup", cmd: "/p setup" }],
                  payload.messageId ? { patchMessageId: payload.messageId } : undefined)
              }
              return
            }
            upsertRepoProfiles([payload])
            // 单卡多视图：保存后原表单卡直接回到 setup 总览
            if (port && payload.chatId) {
              void replySetupHub(port, payload.messageId || "", payload.chatId, payload.messageId, `✅ 已保存代码仓库 ${path.basename(payload.path)}`)
            }
          } catch { /* ignore */ } })()
          continue
        }
        if (line.startsWith("__PROJECT_SETUP_FIELD__:")) {
          try {
            const payload = JSON.parse(line.slice("__PROJECT_SETUP_FIELD__:".length)) as {
              kind: "worktree" | "gitlab"; worktreeRoot?: string; gitlabToken?: string; gitlabHost?: string
              chatId?: string; messageId?: string
            }
            const port = cachedPort ?? readLockFile()?.port
            let notice = ""
            if (payload.kind === "worktree" && payload.worktreeRoot) {
              try { if (!fs.existsSync(payload.worktreeRoot)) fs.mkdirSync(payload.worktreeRoot, { recursive: true }) } catch { /* replySetupHub 会显示未变更 */ }
              saveConfig({ worktreeRoot: payload.worktreeRoot })
              notice = `✅ 工作区目录已设为 ${payload.worktreeRoot}`
            } else if (payload.kind === "gitlab") {
              const patch: { gitlabToken?: string; gitlabHost?: string } = {}
              if (payload.gitlabToken && payload.gitlabToken !== "-") patch.gitlabToken = payload.gitlabToken
              if (payload.gitlabHost) patch.gitlabHost = payload.gitlabHost.toLowerCase() === "clear" ? "" : payload.gitlabHost
              if (Object.keys(patch).length) saveConfig(patch)
              notice = "✅ GitLab 配置已更新"
            }
            // 单卡多视图：保存后原表单卡回到 setup 总览
            if (port && payload.chatId) {
              void replySetupHub(port, payload.messageId || "", payload.chatId, payload.messageId, notice)
            }
          } catch { /* ignore */ }
          continue
        }
        if (line.startsWith("__PROJECT_NEW_SUBMIT__:")) {
          try {
            const payload = JSON.parse(line.slice("__PROJECT_NEW_SUBMIT__:".length)) as {
              chatId: string; messageId: string
              name: string; goal: string; worktreeRoot: string
              featureBranch?: string
              storyUrl?: string; relatedDocs?: string; productDocUrl?: string; techDocUrl?: string
              groupId?: string
              groupIds?: string[]
              workspaceType?: string
              chatMode?: string
              existingGroupChatId?: string
              operatorOpenId?: string
              repos?: { repoPath: string; baseBranch: string; testBranch?: string; developBranch?: string }[]
            }
            const port = cachedPort ?? readLockFile()?.port
            if (port && payload.chatId && payload.messageId) {
              void handleProjectNewSubmit(port, payload.messageId, payload.chatId, payload)
            }
          } catch { /* ignore */ }
          continue
        }
        if (line.startsWith("__BIND_RESULT__:")) {
          try {
            const payload = JSON.parse(line.slice("__BIND_RESULT__:".length))
            const chatId = payload.chatId as string | undefined
            const channelId = payload.channelId as string | undefined
            const senderOpenId = typeof payload.senderOpenId === "string" && payload.senderOpenId.trim() ? payload.senderOpenId.trim() : undefined
            const fillOnly = payload.fillOnly === true
            if (chatId && channelId) {
              updateChannel(channelId, senderOpenId
                ? { mainUserEnabled: true, mainUserChatId: chatId, mainUserOpenId: senderOpenId }
                : { mainUserEnabled: true, mainUserChatId: chatId })
              broadcastLog(`[Bind] 通道 ${channelId} 主用户绑定成功: chat_id=${chatId}`)
              if (!fillOnly) {
                resolveBindWaiter(channelId, chatId)
                BrowserWindow.getAllWindows().forEach((w) => w.webContents.send("bind:result", { ok: true, value: chatId, channelId }))
                // 绑定成功顺手发一张「快速上手」卡：新用户不知道能干什么、怎么建项目，这是第一次能告诉他的时机
                const welcomePort = cachedPort ?? readLockFile()?.port
                if (welcomePort) void sendWelcomeCard(welcomePort, channelId, chatId)
              }
            }
          } catch { /* ignore */ }
          continue
        }
        if (line.startsWith("__WORKSPACE_SWITCH__:")) {
          try {
            const { dir } = JSON.parse(line.slice("__WORKSPACE_SWITCH__:".length))
            if (dir) void applyWorkspaceSwitch(dir, false, true)
          } catch { /* ignore */ }
          continue
        }
        if (line.startsWith("__WECHAT_QR__:")) {
          const rest = line.slice("__WECHAT_QR__:".length)
          const sep = rest.indexOf(":")
          const channelId = sep > 0 ? rest.slice(0, sep) : ""
          const dataUrl = sep > 0 ? rest.slice(sep + 1) : rest
          BrowserWindow.getAllWindows().forEach((w) => w.webContents.send("wechat:qrcode", dataUrl, channelId))
          continue
        }
        if (line.startsWith("__WECHAT_STATUS__:")) {
          const rest = line.slice("__WECHAT_STATUS__:".length)
          const sep = rest.indexOf(":")
          const channelId = sep > 0 ? rest.slice(0, sep) : ""
          const status = sep > 0 ? rest.slice(sep + 1) : rest
          BrowserWindow.getAllWindows().forEach((w) => w.webContents.send("wechat:status", status, channelId))
          continue
        }
        pushUiLog("Daemon", "INFO", line)
      }
    })

    daemonProcess.stderr?.on("data", (d: Buffer) => {
      const chunk = decodeUtf8Chunk(daemonErrDec, d)
      earlyOutput += chunk
      daemonStderrBuf += chunk
      const parts = daemonStderrBuf.split(/\r?\n/)
      daemonStderrBuf = parts.pop() ?? ""
      for (const raw of parts) {
        pushDaemonStderrLine(raw)
      }
    })

    daemonProcess.on("exit", (code) => {
      earlyExit = code
      daemonProcess = null
      cachedPort = null
      setDaemonPort(null)
      activeDaemonWorkspaceDir = null
      broadcastStatus({ running: false, error: `Daemon 退出 (code=${code})` })
      if (daemonShouldRun) scheduleDaemonAutoRestart(code)
    })

    const lock = await waitForLockFile(15_000, daemonProcess?.pid)
    if (!lock) {
      // 启动失败：清理可能僵死的进程，避免端口/资源泄漏（earlyExit 已退出则无需 kill）
      if (earlyExit === null && daemonProcess && !daemonProcess.killed) {
        try { daemonProcess.kill("SIGKILL") } catch { /* ignore */ }
        daemonProcess = null
      }
      if (earlyExit !== null) {
        return { ok: false, error: `Daemon 进程已退出 (code=${earlyExit})。输出:\n${earlyOutput.slice(-500)}` }
      }
      return { ok: false, error: "Daemon 启动超时（未生成 lock 文件）" }
    }

    cachedPort = lock.port
    setDaemonPort(lock.port)
    activeDaemonWorkspaceDir = wsFallback || null
    daemonShouldRun = true
    lastDaemonStartAt = Date.now()
    startStatusPolling()
    cleanupChannelWorkspaces()
    return { ok: true }
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: `启动失败: ${msg}` }
  } finally {
    daemonStarting = false
  }
}

export async function stopDaemon(): Promise<void> {
  daemonShouldRun = false
  if (daemonRestartTimer) { clearTimeout(daemonRestartTimer); daemonRestartTimer = null }
  stopStatusPolling()
  await stopAgent()
  clearLogBuffer()

  if (cachedPort) {
    try {
      await httpPost(`http://127.0.0.1:${cachedPort}/shutdown`, {})
      await new Promise((r) => setTimeout(r, 500))
    } catch { /* ignore */ }
  }

  if (daemonProcess && !daemonProcess.killed) {
    try { daemonProcess.kill("SIGTERM") } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 1000))
    if (daemonProcess && !daemonProcess.killed) {
      try { daemonProcess.kill("SIGKILL") } catch { /* ignore */ }
    }
  }
  daemonProcess = null
  cachedPort = null
  setDaemonPort(null)
  activeDaemonWorkspaceDir = null
  broadcastStatus({
    running: false,
    error: "Daemon 未运行",
    agentRunning: false,
    agentPid: null,
    queueLength: 0,
  })
}

function waitForLockFile(timeoutMs: number, expectedPid?: number): Promise<{ port: number } | null> {
  return new Promise((resolve) => {
    const start = Date.now()
    const check = () => {
      const lock = readLockFile()
      if (lock?.port && (!expectedPid || lock.pid === expectedPid)) {
        resolve(lock)
        return
      }
      if (Date.now() - start > timeoutMs) {
        resolve(null)
        return
      }
      setTimeout(check, 300)
    }
    check()
  })
}

function broadcastStatus(status: DaemonStatus): void {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("daemon:status-update", status)
  }
}


let powerSaveBlockerId: number | null = null
let sseReq: http.ClientRequest | null = null
let sseDispatchDebounce: NodeJS.Timeout | null = null

function startDaemonPowerSaveBlock(): void {
  stopDaemonPowerSaveBlock()
  try {
    powerSaveBlockerId = powerSaveBlocker.start("prevent-app-suspension")
  } catch { /* ignore */ }
}

function stopDaemonPowerSaveBlock(): void {
  if (powerSaveBlockerId !== null) {
    try {
      powerSaveBlocker.stop(powerSaveBlockerId)
    } catch { /* ignore */ }
    powerSaveBlockerId = null
  }
}

let sseBackoff = 1_000
const SSE_BACKOFF_MAX = 30_000

function scheduleSseReconnect(req: http.ClientRequest): void {
  if (sseReq !== req) return
  sseReq = null
  setTimeout(() => connectSseQueueEvents(), sseBackoff)
  sseBackoff = Math.min(sseBackoff * 2, SSE_BACKOFF_MAX)
}

/** 处理中的消息被撤回：停掉正在处理它的 Agent，队列里剩余未撤回的消息由调度重新拉起 */
async function stopAgentForRecalledMessage(sessionKey: string): Promise<void> {
  if (isSessionAgentRunning(sessionKey)) {
    await stopSessionAgent(sessionKey)
    broadcastLog(`[撤回] 处理中的消息已被撤回，已停止 ${sessionKey}`)
  }
  await dispatchSessionAgents()
}

function connectSseQueueEvents(): void {
  disconnectSseQueueEvents()
  const lock = readLockFile()
  if (!lock?.port) return
  const url = `http://127.0.0.1:${lock.port}/api/queue-events`
  let buf = ""
  const sseDec = createUtf8Decoder()
  const req = http.get(url, { timeout: 0 }, (res) => {
    sseBackoff = 1_000
    res.on("data", (chunk: Buffer) => {
      buf += decodeUtf8Chunk(sseDec, chunk)
      const lines = buf.split("\n")
      buf = lines.pop() ?? ""
      for (const line of lines) {
        if (!line.startsWith("data: ")) continue
        try {
          const ev = JSON.parse(line.slice(6))
          if (ev.type === "queue-update") {
            // 回合进行中的 Antigravity worker 借此立刻领新消息并入当前回合（插话），不用等轮询
            wakeAgyWorkers()
            if (sseDispatchDebounce) clearTimeout(sseDispatchDebounce)
            sseDispatchDebounce = setTimeout(() => dispatchSessionAgents().catch(() => {}), 300)
          } else if (ev.type === "message-recalled" && ev.sessionKey) {
            void stopAgentForRecalledMessage(ev.sessionKey)
              .catch((e: unknown) => broadcastLog(`[撤回] 停止 ${ev.sessionKey} 失败: ${e instanceof Error ? e.message : e}`, "WARN"))
          } else if (ev.type === "command-update") {
            void checkAndExecutePendingCommands().catch(() => {})
          } else if (ev.type === "temp-chat-active" && ev.invokerSessionKey) {
            if (projectIdFromSessionKey(ev.invokerSessionKey)) setCurrentProjectId(null, chatIdFromSessionKey(ev.invokerSessionKey))
          } else if (ev.type === "poll-phase" && ev.sessionKey && ev.phase) {
            handleAgentPollPhase(ev.sessionKey, ev.phase, ev)
          } else if (ev.type === "app-chat" && ev.event) {
            forwardAppChatEvent(ev.event)
          } else if (ev.type === "app-chat-title" && ev.sessionKey && typeof ev.title === "string") {
            // 标题只有主进程能写。ifAbsent：AI 自己起的标题（set_session_title），已有标题就不覆盖；
            // 否则是 daemon 给定时任务新建的应用内专属会话命名，直接写
            if (ev.ifAbsent === true) {
              const r = suggestAppChatSessionTitle(ev.sessionKey, ev.title)
              if (!r.ok) broadcastLog(`[AppChat] AI 起的会话标题没写入: ${r.error}`, "WARN")
            } else {
              const r = renameAppChatSession(ev.sessionKey, ev.title)
              if (!r.ok) broadcastLog(`[定时任务] 专属会话命名失败: ${r.error}`, "WARN")
            }
          }
        } catch { /* ignore */ }
      }
    })
    res.on("end", () => {
      buf += finishUtf8Decoder(sseDec)
      scheduleSseReconnect(req)
    })
  })
  sseReq = req
  req.on("error", () => scheduleSseReconnect(req))
}

function disconnectSseQueueEvents(): void {
  if (sseDispatchDebounce) { clearTimeout(sseDispatchDebounce); sseDispatchDebounce = null }
  if (sseReq) {
    try { sseReq.removeAllListeners(); sseReq.destroy() } catch { /* */ }
    sseReq = null
  }
}


async function consumeRestartNotify(): Promise<void> {
  try {
    const userData = app.getPath("userData")
    const candidates = [
      { path: path.join(userData, "pack-notify.json"), label: "Pack" },
      { path: path.join(userData, "dev-restart-notify.json"), label: "DevRestart" },
    ]
    let raw: { version?: string } | null = null
    let label = "Restart"
    for (const c of candidates) {
      if (!fs.existsSync(c.path)) continue
      try {
        const fileText = fs.readFileSync(c.path, "utf8").replace(/^\uFEFF/, "")
        raw = JSON.parse(fileText) as { version?: string }
        fs.unlinkSync(c.path)
        label = c.label
        break
      } catch { /* try next */ }
    }
    if (!raw) return
    const lock = readLockFile()
    if (!lock?.port) return
    for (let i = 0; i < 20; i++) {
      try {
        await httpGet(`http://127.0.0.1:${lock.port}/health`, 1000)
        break
      } catch {
        await new Promise((r) => setTimeout(r, 500))
      }
    }
    const chatId = await resolveMainChatId(lock.port)
    if (!chatId) {
      broadcastLog(`[${label}] 新版已启动，但未找到主用户会话，跳过 confirm-claimed`, "WARN")
      return
    }
    const ver = raw.version || "unknown"
    const mainSk = await resolveMainSessionKey(lock.port, chatId)
    if (mainSk) {
      try {
        await httpPost(`http://127.0.0.1:${lock.port}/api/confirm-claimed`, { session_key: mainSk }, 5000)
      } catch (e: unknown) {
        broadcastLog(`[${label}] 确认 claimed 失败: ${e instanceof Error ? e.message : e}`, "WARN")
      }
    }
    broadcastLog(`[${label}] 新版已启动 v${ver}（已确认主会话 claimed，队列为空不唤醒）`, "INFO")
  } catch (e: unknown) {
    broadcastLog(`[Restart] 启动通知失败: ${e instanceof Error ? e.message : e}`, "WARN")
  }
}

function startStatusPolling(): void {
  stopStatusPolling()
  startDaemonPowerSaveBlock()
  connectSseQueueEvents()
  void consumeRestartNotify()
  statusInterval = setInterval(async () => {
    try {
      const status = await getDaemonStatus()
      broadcastStatus(status)

      if (status.running && status.queueLength && status.queueLength > 0) {
        await dispatchSessionAgents()
      }

      const sessions = getSessionAgentList()
      if (getEnabledChannels().some((c) => c.type === "feishu")) {
        const uncachedGroups = sessions
          .filter((s) => {
            if (s.chatType !== "group") return false
            const chatId = s.sessionKey.includes("::") ? s.sessionKey.split("::")[0] : s.sessionKey
            return !chatNameCache.has(chatId)
          })
          .map((s) => s.sessionKey.includes("::") ? s.sessionKey.split("::")[0] : s.sessionKey)
        if (uncachedGroups.length > 0) await fetchChatNames(uncachedGroups)

        // open_id 按签发应用分组查询（open_id 是应用维度的，跨应用查询必然失败）
        const uncachedP2p = sessions
          .filter((s) => {
            const openId = "senderOpenId" in s ? s.senderOpenId : undefined
            return s.chatType === "p2p" && openId?.startsWith("ou_") && !chatNameCache.has(openId)
          })
        const byChannel = new Map<string | undefined, string[]>()
        for (const s of uncachedP2p) {
          const openId = "senderOpenId" in s ? s.senderOpenId : undefined
          if (!openId) continue
          const cid = channelIdFromSessionKey(s.sessionKey)
          const list = byChannel.get(cid) ?? []
          list.push(openId)
          byChannel.set(cid, list)
        }
        for (const [cid, ids] of byChannel) await fetchUserNames(ids, cid)

        // 记下运行中私聊的对方是谁（按聊天键，落盘）：会话空闲、应用重启之后，会话清单里才还认得出
        rememberP2pNames(sessions.map((s) => ({
          sessionKey: s.sessionKey,
          chatType: s.chatType,
          senderOpenId: "senderOpenId" in s ? s.senderOpenId : undefined,
        })))
      }

      if (status.running) {
        await checkAndExecutePendingCommands()
      }
    } catch (e: unknown) {
      broadcastLog(`[StatusPoll] 异常: ${e instanceof Error ? e.message : e}`, "ERROR")
    }
  }, 5_000)
}

function stopStatusPolling(): void {
  disconnectSseQueueEvents()
  if (statusInterval) {
    clearInterval(statusInterval)
    statusInterval = null
  }
  stopDaemonPowerSaveBlock()
}

/** daemon routing 里该 chat 绑定的 project_ 会话（store 未命中时的兜底） */
async function resolveRoutingProjectSession(port: number, chatId?: string): Promise<string | undefined> {
  if (!chatId) return undefined
  try {
    const res = (await httpGet(`http://127.0.0.1:${port}/api/active-sessions`)) as { sessions?: Record<string, string> }
    const map = res?.sessions ?? {}
    const direct = map[chatId]
    if (direct && projectIdFromSessionKey(direct)) return direct
    const raw = parseChatKey(chatId).chatId
    for (const [k, v] of Object.entries(map)) {
      if (projectIdFromSessionKey(v) && (k === chatId || parseChatKey(k).chatId === raw)) return v
    }
  } catch { /* daemon 未就绪 */ }
  return undefined
}

function resolveResetWorkspaceDir(sessionKey?: string, chatId?: string, chatType?: string): string | undefined {
  if (!sessionKey) return undefined
  const channel = chatId ? getChannel(parseChatKey(chatId).channelId) : undefined
  const mainWs = chatType === "p2p" && isMainUser(chatId, chatType)
    ? effectiveWorkspaceDir(channel)
    : undefined
  return resolveSessionWorkspaceDir({
    userDataDir: app.getPath("userData"),
    sessionKey,
    mainWorkspaceDir: mainWs,
  })
}

/** 清掉某会话的全部排队消息，返回清除条数 */
export async function clearSessionQueue(sessionKey: string): Promise<number> {
  const target = normalizeSessionKey(sessionKey) || sessionKey
  const pending = (await getQueueMessages()).filter((m) => (normalizeSessionKey(m.sessionKey) || m.sessionKey) === target)
  let cleared = 0
  for (const m of pending) {
    try { if (await deleteQueueMessage(m.fileId)) cleared++ } catch { /* ignore */ }
  }
  return cleared
}

/**
 * 暂存区「立即发送」：让排队中的消息现在就交给 Agent。
 * 优先软打断（只取消当前回合，Agent 不重启，自己回去领排队的消息）；
 * 引擎不支持/不适用/超时才退回「停止 + 重新拉起」。流程见 send-queued-now.ts
 */
export function sendQueuedNow(sessionKey: string): Promise<SendQueuedNowResult> {
  return sendQueuedNowFlow(sessionKey, {
    getQueue: getQueueMessages,
    deleteMessage: deleteQueueMessage,
    normalizeKey: normalizeSessionKey,
    isRunning: isSessionAgentRunning,
    interruptTurn: interruptSessionTurn,
    stopAgent: stopSessionAgent,
    dispatch: dispatchSessionAgents,
    showQueuedInChat: releaseQueuedAppChatMessages,
    later: (fn, ms) => { setTimeout(fn, ms) },
    log: (level, msg) => broadcastLog(`[Queue] ${msg}`, level),
  })
}

export async function applySessionModelChange(
  sessionKey: string,
  model: string,
  modelParams?: string,
  resourceId?: string,
): Promise<{ ok: boolean; deferred?: boolean; error?: string }> {
  const channel = resolveChannelForSession(sessionKey)
  if (!channel) return { ok: false, error: "未配置通道" }
  const { initSessionResourceStore } = await import("../src/shared/session-resource-store.js")
  initSessionResourceStore(app.getPath("userData"))
  // 当前供应商要按会话所属人群取（别人的会话用的可能是通道里单独配的「其他人供应商」），不能一律取通道主供应商
  const effResId = currentResourceIdForSession(sessionKey)
  const current = getAgentResource(effResId)
  if (!current.id?.trim()) return { ok: false, error: "未配置 Agent 资源" }
  const targetId = resourceId?.trim() || effResId
  const target = getAgentResource(targetId)
  if (!target.id?.trim()) return { ok: false, error: "Agent 资源未找到" }
  if (target.id !== current.id) {
    return switchAgentSessionProvider(sessionKey, current, target, { model, modelParams })
  }
  return switchAgentSessionModel(current, sessionKey, model, modelParams)
}

/** 会话级切推理档：供应商按会话当前生效的那家取（切完模型后档位归属新供应商），写覆盖 + 停进程、下条懒拉起 */
export async function applySessionThinkingChange(
  sessionKey: string,
  level: string,
): Promise<{ ok: boolean; deferred?: boolean; error?: string }> {
  if (!isThinkingLevel(level)) return { ok: false, error: "推理档不合法" }
  if (!resolveChannelForSession(sessionKey)) return { ok: false, error: "未配置通道" }
  const { initSessionResourceStore } = await import("../src/shared/session-resource-store.js")
  initSessionResourceStore(app.getPath("userData"))
  const resource = getAgentResource(currentResourceIdForSession(sessionKey))
  if (!resource.id?.trim()) return { ok: false, error: "未配置 Agent 资源" }
  return switchAgentSessionReasoning(resource, sessionKey, level)
}

async function checkAndExecutePendingCommands(): Promise<void> {
  const lock = readLockFile()
  if (!lock?.port) return

  let commandsRes: { commands?: FileCommand[] }
  try {
    commandsRes = await httpGet(`http://127.0.0.1:${lock.port}/commands`) as { commands?: FileCommand[] }
  } catch { return }

  const cmds = commandsRes.commands
  if (!cmds || cmds.length === 0) return

  for (const cmd of cmds) {
    let claimed: { command: string; messageId: string; chatId?: string; chatType?: string; fromCard?: boolean; senderOpenId?: string; senderIsMainUser?: boolean; quiet?: boolean; sessionKey?: string } | null
    try {
      const claimRes = await httpPost(`http://127.0.0.1:${lock.port}/commands/claim`, { id: cmd.id }) as
        { ok: boolean; command?: string; messageId?: string; chatId?: string; chatType?: string; fromCard?: boolean; senderOpenId?: string; senderIsMainUser?: boolean; quiet?: boolean; sessionKey?: string }
      if (!claimRes.ok) continue
      claimed = { command: claimRes.command!, messageId: claimRes.messageId!, chatId: claimRes.chatId, chatType: claimRes.chatType, fromCard: claimRes.fromCard, senderOpenId: claimRes.senderOpenId, senderIsMainUser: claimRes.senderIsMainUser, quiet: claimRes.quiet, sessionKey: claimRes.sessionKey }
    } catch { continue }

    const rawCmd = claimed.command.trim()
    const cmdTokens = rawCmd.split(/\s+/).filter((t) => t.length > 0)
    const head = (cmdTokens[0] ?? "").toLowerCase()
    initProjectStore(app.getPath("userData"))
    const isAdmin = isMainUser(claimed.chatId, claimed.chatType)
    // 群内主用户本人：daemon 入队时已用私聊映射验过（绑定 oc_ → ou_ 比对），这里只认值
    const isMainUserSender = claimed.senderIsMainUser === true
    const cmdSessionKey = await resolveEffectiveSessionKey(claimed.chatId, claimed.chatType, lock.port)
    const findProj = findProjectByGroupChat(claimed.chatId)
    const routingSession = await resolveRoutingProjectSession(lock.port, claimed.chatId)
    // 独立群：群内 /p、/m 不应要求主用户私聊管理员；store / cmdSession / routing 任一命中即放行
    const isProjectGroup = !!findProj
      || !!(cmdSessionKey && projectIdFromSessionKey(cmdSessionKey))
      || !!(routingSession && projectIdFromSessionKey(routingSession))
    const reply = (ok: boolean, msg: string, buttons?: { label: string; cmd: string; section?: string }[]) =>
      reportCommandResult(lock.port, claimed!.messageId, ok, msg, claimed!.chatId, buttons, patchTarget ? { patchMessageId: patchTarget } : undefined)
    const denyNonAdmin = () => {
      pushUiLog("Electron", "WARN",
        `[指令] DENY admin cmd=${rawCmd} chatId=${claimed!.chatId ?? "?"} chatType=${claimed!.chatType ?? "?"} sender=${claimed!.senderOpenId ? "***" + claimed!.senderOpenId.slice(-4) : "none"} mainUserSender=${claimed!.senderIsMainUser === true} findProject=${findProj?.id ?? "none"} cmdSession=${cmdSessionKey ?? "none"} routingSession=${routingSession ?? "none"}`)
      return reply(false, "🔒 该指令仅管理员可用")
    }
    // 原卡更新目标：仅按钮点击来源才 patch（手输指令的 messageId 是用户消息，不可 patch）
    const patchTarget = claimed.fromCard ? claimed.messageId : undefined

    broadcastLog(`[指令] 执行 ${rawCmd} (msgId=${claimed.messageId} admin=${isAdmin})`)
    try {
      switch (head) {
        case "/x":
        case "/stop": {
          const clearQueue = cmdTokens.slice(1).some((t) => t === "-c" || t === "--clear")
          // quiet：来源（流式卡的停止按钮）自己已有反馈，停成功就不再回结果；没停成的仍回
          const replyStopped = (msg: string) => (claimed.quiet ? Promise.resolve() : reply(true, msg))
          const sessionKey = cmdSessionKey
            ?? (routingSession && projectIdFromSessionKey(routingSession) ? routingSession : undefined)
          const sessions = getSessionAgentList()
          const matchedKey = (sessionKey && isSessionAgentRunning(sessionKey) ? sessionKey : undefined)
            ?? sessions.find((s) => isSessionAgentRunning(s.sessionKey)
              && claimed.chatId
              && (s.sessionKey === claimed.chatId || s.sessionKey.startsWith(`${claimed.chatId}::`))
            )?.sessionKey
          if (matchedKey) {
            const { dropped } = await stopSessionByUser(matchedKey, { clearQueue })
            const cleared = clearQueue ? dropped : 0
            await replyStopped(cleared > 0 ? `✅ 已停止当前对话（已清除 ${cleared} 条排队消息）` : "✅ 已停止当前对话")
          } else if (isAdmin) {
            const wasRunning = activeAgentSessionCount() > 0
            await stopAgent()
            if (wasRunning) await replyStopped("✅ 已停止")
            else await reply(true, "❌ 当前没有进行中的对话")
          } else {
            await reply(false, "❌ 当前没有进行中的对话")
          }
          break
        }

        case "/end-standby": {
          // 「结束保活」钮（飞书卡）：只让 SDK 连续对话的等待返回 end 收尾，不停 worker、不丢消息；
          // quiet（卡钮来源）不回结果，失败也静默（页脚会随 run 收尾撤掉保活标记，钮点击已有 toast）
          const sessionKey = claimed.sessionKey ?? cmdSessionKey ?? undefined
          const ended = sessionKey ? await endSessionStandby(sessionKey) : false
          pushUiLog("Electron", "INFO", `[指令] 结束保活 session=${sessionKey ?? "-"} ended=${ended}`)
          if (!claimed.quiet) {
            await reply(ended, ended ? "✅ 已结束保活" : "❌ 当前没有进行中的连续对话")
          }
          break
        }

        case "/f": {
          // 打断：先入队，再走「立即发送」流程：被打断那一回合的消息放弃，本条成为下一批
          if (!isAdmin && !isProjectGroup && !isMainUserSender) { await denyNonAdmin(); break }
          const content = cmdTokens.slice(1).join(" ").trim()
          if (!content) {
            await reply(false, "💡 用法：/f <内容>（打断当前对话并带新指示重开）")
            break
          }
          const sessionKey = cmdSessionKey
            ?? (routingSession && projectIdFromSessionKey(routingSession) ? routingSession : undefined)
          const sessions = getSessionAgentList()
          const matchedKey = (sessionKey && isSessionAgentRunning(sessionKey) ? sessionKey : undefined)
            ?? sessions.find((s) => isSessionAgentRunning(s.sessionKey)
              && claimed.chatId
              && (s.sessionKey === claimed.chatId || s.sessionKey.startsWith(`${claimed.chatId}::`))
            )?.sessionKey
            ?? sessionKey
            ?? claimed.chatId
          if (!matchedKey) {
            await reply(false, "❌ 无法定位会话")
            break
          }
          const enqueueChatType = (matchedKey && projectIdFromSessionKey(matchedKey))
            ? "project"
            : (claimed.chatType === "group" ? "group" : "p2p")
          const enq = await enqueueToSession(lock.port, matchedKey, `[打断] ${content}`, enqueueChatType, { messageId: claimed.messageId, senderOpenId: claimed.senderOpenId, senderType: "user" })
          if (!enq.ok) {
            await reply(false, `❌ 入队失败: ${enq.error}`)
            break
          }
          if (isSessionAgentRunning(matchedKey)) {
            const sent = await sendQueuedNow(matchedKey)
            broadcastLog(`[指令] /f ${matchedKey}：${sent.ok ? `已打断（${sent.via}）` : sent.error}`)
          } else {
            broadcastLog(`[指令] /f 已入队 ${matchedKey}（无进行中对话）`)
          }
          break
        }

        case "/s":
        case "/status": {
          const sessionKey = await resolveEffectiveSessionKey(claimed.chatId, claimed.chatType, lock.port)
          const sessions = getSessionAgentList()
          const matched = (sessionKey
            ? sessions.find((s) => s.sessionKey === sessionKey)
            : undefined)
            ?? (claimed.chatId
              ? sessions.find((s) => s.sessionKey === claimed.chatId || s.sessionKey.startsWith(`${claimed.chatId}::`))
              : undefined)
          const status = await getDaemonStatus()

          const channel = claimed.chatId
            ? (getChannel(parseChatKey(claimed.chatId).channelId) ?? resolveChannelForSession(sessionKey ?? claimed.chatId))
            : undefined
          const scenario = isAdmin ? "primary" as const : "others" as const
          const { model: effModel, modelParams: effParams } = resolveEffectiveModel(sessionKey, channel, scenario, matched)
          if (channel) {
            const resource = getAgentResource(channel.agentResourceId)
            if (resource) {
              await warmupAgentModels(resource, channel, effModel, effParams)
            }
          }

          const statusSk = sessionKey || claimed.chatId
          if (!statusSk) {
            await reply(false, "❌ 无法识别当前会话")
            break
          }
          const sessionBlock = await formatCurrentSessionBlock(statusSk, undefined, { hideWorkspace: !isAdmin })

          if (!isAdmin) {
            await reply(true, sessionBlock)
            break
          }

          const schedTasks = readTasksFromFile()
          const schedTotal = schedTasks.length
          const schedEnabled = schedTasks.filter((t) => t.enabled).length
          if (!channel && claimed.chatId) {
            await reply(false, "❌ 未找到当前对话所属通道")
            break
          }

          const appBlock = [
            "**🏗 应用**",
            `🛡️ 后台服务: ${status.running ? "✅ 运行中" : "❌ 未运行"}`,
            status.version ? `🔄 版本: ${status.version}` : "",
            status.uptime !== undefined ? `⌛️ 运行时间: ${Math.floor(status.uptime / 60)}分钟` : "",
            `⏰ 定时任务: 开启 ${schedEnabled} / 共 ${schedTotal} 条`,
          ].filter(Boolean).join("\n")

          // 会话块首行加粗（formatSessionStatusBlock 返回的首行是 📍 当前对话）
          const sessionLines = sessionBlock.split("\n")
          if (sessionLines[0]) sessionLines[0] = `**${sessionLines[0]}**`
          const sessionMd = sessionLines.join("\n")

          await reportCommandResult(lock.port, claimed!.messageId, true, "状态", claimed!.chatId, undefined, {
            patchMessageId: patchTarget,
            cardTitle: { title: "状态", subtitle: "当前对话" },
            sections: [
              {
                text: appBlock,
                buttons: [{ label: "🔁 重启", cmd: "/restart" }],
              },
              {
                text: `${sessionMd}\n\n💡 直接发消息继续当前对话；引用某条回复可切到对应项目`,
                buttons: [
                  { label: "🔄 刷新", cmd: "/s" },
                  { label: "♻ 重置", cmd: "/r" },
                ],
              },
            ],
          })
          break
        }

        case "/ls":
        case "/list": {
          const msgs = await getQueueMessages()
          const filtered = isAdmin ? msgs : msgs.filter((m) =>
            m.sessionKey === claimed!.chatId || m.sessionKey?.startsWith(claimed!.chatId + "::"))
          if (filtered.length === 0) {
            await reply(true, "📭 暂无排队消息")
          } else {
            const lines = filtered.map((m) => `  [${m.index}] ${m.preview}`)
            await reply(true, `📬 排队中 ${filtered.length} 条：\n${lines.join("\n")}`)
          }
          break
        }

        case "/t":
        case "/task": {
          if (!isAdmin) { await denyNonAdmin(); break }
          await handleFeishuTaskCommand(
            lock.port, claimed.messageId, rawCmd,
            (task) => triggerScheduledTaskNow(task),
            claimed.chatId,
            patchTarget,
          )
          break
        }

        case "/m":
        case "/model": {
          // 项目专属群内放行（与 /p 一致）：独立群项目的模型切换入口只在群里
          // 普通群主用户本人放行：/m set 只写当前会话 override，不碰通道默认
          if (!isAdmin && !isProjectGroup && !isMainUserSender) { await denyNonAdmin(); break }
          await handleFeishuModelCommand(lock.port, claimed.messageId, rawCmd, claimed.chatId, patchTarget, claimed.chatType)
          break
        }

        case "/mc":
        case "/mcp": {
          if (!isAdmin) { await denyNonAdmin(); break }
          await handleFeishuMcpCommand(lock.port, claimed.messageId, rawCmd, claimed.chatId, patchTarget)
          break
        }

        case "/project":
        case "/p": {
          if (!isAdmin && !isProjectGroup) { await denyNonAdmin(); break }
          await handleFeishuProjectCommand(lock.port, claimed.messageId, rawCmd, claimed.chatId, patchTarget)
          break
        }

        case "/group": {
          // 开通 / 关闭群：主用户私聊，或在群里验过身份的主用户本人（未开通的群里只有这条指令能通过 daemon 的准入）
          const r = await runGroupCommand(
            { tokens: cmdTokens, chatId: claimed.chatId, chatType: claimed.chatType, allowed: isAdmin || isMainUserSender },
            {
              getChannel,
              updateChannel,
              lookupChatName,
              isProjectGroup: (chatKey) => !!findProjectByGroupChat(chatKey),
              onChanged: async (channelId) => {
                await pushChannelRuntimeToDaemon()
                const res = await enforceChannelAccess(channelId)
                if (res.stopped > 0 || res.dropped > 0) broadcastLog(`[指令 /group] 已停止 ${res.stopped} 个会话，丢弃 ${res.dropped} 条积压消息`, "INFO")
              },
            },
          )
          await reply(r.ok, r.text)
          break
        }

        case "/rr":
        case "/restart": {
          if (!isAdmin) { await denyNonAdmin(); break }
          await stopAgent()
          const cleared = await clearMessageQueue()
          await reply(true, `✅ 已停止当前对话，清空 ${cleared} 条排队，正在重启…`)
          await stopDaemon()
          await new Promise((r) => setTimeout(r, 1500))
          const result = await startDaemon()
          if (!result.ok) broadcastLog(`[指令] Daemon 重启失败: ${result.error}`, "ERROR")
          break
        }

        case "/cl":
        case "/clean": {
          if (!isAdmin) { await denyNonAdmin(); break }
          const cleared = await clearMessageQueue()
          broadcastLog(`[指令 /clean] 已清空队列 ${cleared} 条`, "INFO")
          await reply(true, `✅ 已清空排队，共移除 ${cleared} 条`)
          break
        }

        case "/r":
        case "/reset": {
          // 命令带了显式 sessionKey（如 AI 调 manage_agent reset 时带的调用者会话）就优先认它：
          // 它是调用方点名的精确会话；按 chat 解析在应用内多会话共用一个 chat 时会指错。
          const sessionKey = claimed.sessionKey?.trim() || await resolveEffectiveSessionKey(claimed.chatId, claimed.chatType, lock.port)
          // 停 Agent、丢上下文（丢弃 resume 映射，下条消息全新会话），并丢掉已投递给旧 Agent 的消息：
          // 不丢的话调度器会当它掉线、拉起新 Agent 重投，「重置」本身也被重投，一直循环
          if (sessionKey) await resetSessionConversation(sessionKey)
          const wsDir = resolveResetWorkspaceDir(sessionKey, claimed.chatId, claimed.chatType)
          const cmdChannelId = claimed.chatId ? parseChatKey(claimed.chatId).channelId : undefined
          if (wsDir && cmdChannelId) setMainChatIdForScope(mainChatScopeKey(cmdChannelId, wsDir), "")
          broadcastLog(`[指令 /reset] 已重置会话 ${sessionKey ?? claimed.chatId ?? "unknown"}`, "INFO")
          await reply(true, "✅ 当前会话已重置, 请重新发消息开启新会话")
          break
        }

        case "/w":
        case "/workspace": {
          if (!isAdmin) { await denyNonAdmin(); break }
          await handleChatCommand(["/c", "w", ...cmdTokens.slice(1)], lock.port, claimed!.messageId, claimed!.chatId, patchTarget, claimed!.senderOpenId)
          break
        }

        case "/c":
        case "/chat": {
          if (!isAdmin) { await denyNonAdmin(); break }
          await handleChatCommand(cmdTokens, lock.port, claimed!.messageId, claimed!.chatId, patchTarget, claimed!.senderOpenId)
          break
        }

        case "/h":
        case "/help": {
          // 帮助分组：当前对话 / 排队 / 协作 / 系统（按钮和主用户正文在 shared/quick-start，和欢迎卡共用一份说法）
          const helpBtns = buildHelpButtons(isAdmin)
          const body = isAdmin
            ? buildHelpBodyForAdmin()
            : "💡 点下面按钮或直接发送指令；有下级选项的会先说明用法"
          await reportCommandResult(lock.port, claimed!.messageId, true, body, claimed!.chatId, helpBtns, {
            cardTitle: { title: "帮助", subtitle: "指令" },
            patchMessageId: patchTarget,
          })
          break
        }

        default:
          await reply(false, `😅 未知指令: ${head}`)
      }
    } catch (e: unknown) {
      broadcastLog(`[指令] ${rawCmd} 执行异常: ${e instanceof Error ? e.message : e}`, "ERROR")
      try { await reply(false, `❌ 执行异常: ${e instanceof Error ? e.message : e}`) } catch { /* ignore */ }
    }
  }
}


export interface WorkspaceSessionInfo {
  sessionKey: string
  chatName?: string
}

export interface ConfigSaveResult {
  ok: boolean
  /** 工作目录变更：旧目录下存在活跃会话，需用户选择保留或结束 */
  needWorkspaceConfirm?: boolean
  oldWorkspaceDir?: string
  newWorkspaceDir?: string
  existingSessions?: WorkspaceSessionInfo[]
  /** 因目录冲突未写入 store，完成向导需在切换成功后补写 */
  deferredSetupComplete?: boolean
  /** 本次已将工作目录写入配置；渲染进程应刷新依赖工作区的数据（如 MCP 列表与启用状态） */
  workspaceDirChanged?: boolean
}

/**
 * 切换工作目录：可选地停止旧会话，然后热更新到新目录。
 */
export { applyChannelWorkspaceSwitch } from "./workspace-switch"

export async function applyWorkspaceSwitch(workspaceDir: string, stopOldSessions: boolean, skipDaemonSync = false, notifyMain = false): Promise<{ ok: boolean; error?: string }> {
  // path.normalize 压平 D:\\foo（Windows existsSync 对双重反斜杠仍为 true，写入 config/sessionKey 会分裂队列）
  const w = path.normalize(workspaceDir.trim()).replace(/[\\/]+$/, "")
  if (!w) return { ok: false, error: "工作目录为空" }
  if (!/[\\/]/.test(w) || !fs.existsSync(w) || !fs.statSync(w).isDirectory()) {
    return { ok: false, error: `目录不存在或不是有效路径: ${w}` }
  }

  if (stopOldSessions) {
    await stopAllSessionAgents()
  }

  const mainChannel = getChannels().find((c) => c.enabled && c.mainUserEnabled)
  if (mainChannel) {
    const rawChat = mainChannel.mainUserChatId?.trim()
    const chatId = rawChat ? `${mainChannel.id}|${rawChat}` : undefined
    const r = await applyChannelWorkspaceSwitch(mainChannel.id, w, chatId)
    if (r.ok) broadcastStatus(await getDaemonStatus())
    if (r.ok && notifyMain) void notifyMainUsersWorkspaceSwitched(w)
    return r
  }

  invalidateMcpEnabledCache()

  if (!skipDaemonSync) {
    const lock = readLockFile()
    if (lock?.port) {
      try {
        // UI/Electron 路径 = 用户亲手操作，带 confirmed 直接生效；MCP 程序化调用不带则走主用户确认卡
        await httpPost(`http://127.0.0.1:${lock.port}/api/workspace`, { dir: w, confirmed: true })
      } catch (e: unknown) {
        broadcastLog(`[Workspace] Daemon WORKSPACE_DIR 同步失败: ${e instanceof Error ? e.message : e}`, "WARN")
      }
    }
  }

  // Daemon 侧目录已随切换更新，同步内存记录，否则状态检查会误报"目录与设置不一致"
  if (activeDaemonWorkspaceDir !== null) activeDaemonWorkspaceDir = w

  cleanupChannelWorkspaces()
  broadcastStatus(await getDaemonStatus())
  if (notifyMain) void notifyMainUsersWorkspaceSwitched(w)
  return { ok: true }
}

async function notifyMainUsersWorkspaceSwitched(dir: string): Promise<void> {
  const lock = readLockFile()
  if (!lock?.port) return
  const text = formatWorkspaceSwitchText(dir)
  for (const c of getConfig().channels ?? []) {
    if (!c.enabled || !c.mainUserEnabled) continue
    const chatId = c.mainUserChatId?.trim()
    if (!chatId) continue
    const sessionKey = `${c.id}|${chatId}`
    try {
      await httpPost(`http://127.0.0.1:${lock.port}/api/send-text`, { text, session_key: sessionKey }, 5000)
    } catch (e: unknown) {
      broadcastLog(`[Workspace] 切换通知发送失败(${c.name || c.id}): ${e instanceof Error ? e.message : e}`, "WARN")
    }
  }
}

function channelConnectionFields(c: MessageChannel): Record<string, string> {
  // 只含重建连接必需项：工作目录走 channel-flags 热更新，不在此列
  return {
    type: c.type,
    appId: c.larkAppId ?? "",
    appSecret: c.larkAppSecret ?? "",
    token: c.wechatToken ?? "",
    account: c.wechatAccountId ?? "",
  }
}

/** 已有通道的凭据/类型变更才需重建；启停与增删走 lifecycle 热更新 */
function changedConnectionChannels(prev: MessageChannel[], next: MessageChannel[]): MessageChannel[] {
  const prevById = new Map(prev.map((c) => [c.id, c]))
  const out: MessageChannel[] = []
  for (const nc of next) {
    const oc = prevById.get(nc.id)
    if (!oc) continue
    if (JSON.stringify(channelConnectionFields(oc)) !== JSON.stringify(channelConnectionFields(nc))) out.push(nc)
  }
  return out
}

/** 仅重建受影响的通道（stop + start），不重启整个 Daemon、不碰其他通道会话 */
async function applyChannelConnectionRestarts(prev: MessageChannel[], next: MessageChannel[]): Promise<void> {
  const changed = changedConnectionChannels(prev, next).filter((c) => c.enabled)
  if (changed.length === 0) return
  const port = cachedPort ?? readLockFile()?.port
  if (!port) return
  for (const c of changed) {
    const cfg = channelReady(c) ? buildDaemonChannelConfig(c) : null
    try {
      await httpPost(`http://127.0.0.1:${port}/api/channel-lifecycle`, { action: "stop", id: c.id }, 5000)
      if (!cfg) {
        broadcastLog(`[Channels] 通道「${c.name || c.id}」凭据已清空，保持停用`)
        continue
      }
      await httpPost(`http://127.0.0.1:${port}/api/channel-lifecycle`, { action: "start", channel: cfg }, 10000)
      broadcastLog(`[Channels] 通道「${c.name || c.id}」连接已重建（仅本通道）`)
    } catch (e: unknown) {
      broadcastLog(`[Channels] 通道重建失败(${c.name || c.id}): ${e instanceof Error ? e.message : e}`, "WARN")
    }
  }
  broadcastStatus(await getDaemonStatus())
}

async function pushChannelFlagsToDaemon(channels: MessageChannel[]): Promise<void> {
  await pushChannelRuntimeToDaemon(channels)
  broadcastLog("[Channels] 运行时配置已热更新至 Daemon（无需重启）")
}

export async function saveAppConfigFromRenderer(partial: Partial<AppConfig>): Promise<ConfigSaveResult> {
  const current = getConfig()
  // 保存前的通道快照（已套默认值，旧配置里没有的新字段也推算好了），保存后据此判断准入有没有变
  const prevNormalized = partial.channels !== undefined ? getChannels() : []
  const oldW = (current.workspaceDir || "").trim()
  const nextW = partial.workspaceDir !== undefined ? partial.workspaceDir.trim() : oldW
  const workspaceChanging = partial.workspaceDir !== undefined && nextW !== oldW && oldW !== ""

  if (workspaceChanging) {
    const st = await getDaemonStatus()
    const sessions = st.running ? getSessionAgentList() : []
    // 仅当存在活跃会话时才需要用户确认；无会话直接静默切换
    if (st.running && sessions.length > 0) {
      const deferredSc = partial.setupComplete === true
      const rest: Partial<AppConfig> = { ...partial }
      delete (rest as Record<string, unknown>).workspaceDir
      if (deferredSc) delete (rest as Record<string, unknown>).setupComplete
      saveConfig({ ...rest, workspaceDir: oldW })
      broadcastStatus(await getDaemonStatus())
      return {
        ok: true,
        needWorkspaceConfirm: true,
        oldWorkspaceDir: oldW,
        newWorkspaceDir: nextW,
        existingSessions: sessions.map((s) => ({ sessionKey: s.sessionKey, chatName: s.chatName })),
        deferredSetupComplete: deferredSc,
      }
    }
    if (st.running) {
      const rest: Partial<AppConfig> = { ...partial }
      delete (rest as Record<string, unknown>).workspaceDir
      saveConfig(rest)
      const r = await applyWorkspaceSwitch(nextW, false)
      if (!r.ok) {
        broadcastLog(`[Workspace] 切换失败: ${r.error}`, "ERROR")
        return { ok: false }
      }
      return { ok: true, workspaceDirChanged: true }
    }
  }

  const workspaceDirChanged = partial.workspaceDir !== undefined && nextW !== oldW
  if (workspaceDirChanged) {
    invalidateMcpEnabledCache()
  }

  saveConfig(partial)
  if (partial.httpProxy !== undefined || partial.httpsProxy !== undefined || partial.noProxy !== undefined) {
    syncMainProcessProxyEnv(getConfig())
    void import("./updater").then((m) => m.applyAppNetworkProxy()).catch(() => {})
  }

  if (partial.channels !== undefined) {
    // 启停/增删 → lifecycle；凭据变更 → 仅重建当事通道；其余（含工作目录）→ flags 热更新；全程不重启 Daemon
    const prevChannels = current.channels ?? []
    await applyChannelLifecycleChanges(prevChannels, partial.channels)
    await applyChannelConnectionRestarts(prevChannels, partial.channels)
    await pushChannelFlagsToDaemon(partial.channels)
    // 准入 / 访客限制变了：别人不再被允许的会话停掉、积压丢掉；访客限制变了的会话停掉等下一条消息按新限制重启
    await applyChannelPolicyChanges(prevNormalized, getChannels())
  }

  return { ok: true, ...(workspaceDirChanged ? { workspaceDirChanged: true } : {}) }
}

// ── 初始化 ───────────────────────────────────────────────

/** 旧单通道配置 → channels 模型一次性迁移（应用启动时执行） */
export function runLegacyConfigMigration(): void {
  retireGlobalWorkspaceDir()
  if (getConfig().channelsMigrated) return
  const wechatBase = path.join(app.getPath("userData"), "wechat-data")
  migrateLegacyConfig({
    readWechatLastChatId: () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(wechatBase, "state.json"), "utf-8"))?.lastChatId ?? ""
      } catch { return "" }
    },
    moveWechatDataDir: (channelId: string) => {
      try {
        if (!fs.existsSync(wechatBase)) return
        const dest = path.join(wechatBase, channelId)
        if (fs.existsSync(dest)) return
        fs.mkdirSync(dest, { recursive: true })
        for (const f of fs.readdirSync(wechatBase, { withFileTypes: true })) {
          if (f.isFile()) fs.renameSync(path.join(wechatBase, f.name), path.join(dest, f.name))
        }
        broadcastLog(`[Migrate] 微信数据目录已迁移到 wechat-data/${channelId}`)
      } catch { /* ignore */ }
    },
    patchScheduledTasks: (patch) => {
      const tasks = readTasksFromFile()
      if (tasks.length > 0) writeTasksToFile(tasks.map(patch))
    },
  })
}

/** 应用启动后自动拉起 Daemon（配置就绪时免手动点击）；已在运行则仅接管状态轮询与自愈 */
async function autoStartDaemonOnLaunch(): Promise<void> {
  const status = await getDaemonStatus()
  if (status.running) {
    daemonShouldRun = true
    lastDaemonStartAt = Date.now()
    startStatusPolling()
    return
  }
  const config = getConfig()
  if (!config.setupComplete || buildDaemonChannelConfigs().length === 0) {
    return
  }
  broadcastLog("[Daemon] 应用启动，自动拉起 Daemon…")
  const r = await startDaemon()
  if (!r.ok) broadcastLog(`[Daemon] 自动启动失败: ${r.error}`, "WARN")
  broadcastStatus(await getDaemonStatus())
}

export function initDaemonManager(): void {
  process.env.APP_DATA_DIR = app.getPath("userData")
  initHarnessMcpStore(app.getPath("userData"))
  initHarnessRuleStore(app.getPath("userData"))
  // SDK 跑在主进程：启动时就把代理灌进 process.env
  syncMainProcessProxyEnv(getConfig())
  initProjectStore(app.getPath("userData"))
  runLegacyConfigMigration()
  // 数据目录整理：根下散文件迁入 config/sessions/transcripts/catalogs（幂等）
  try {
    const ud = app.getPath("userData")
    const moved = migrateDataLayout(ud)
    if (moved.length > 0) broadcastLog(`[DataLayout] 已整理 ${moved.length} 个文件: ${moved.join(", ")}`)
    ensureSessionLayoutMigrated(ud)
    initSessionModelStore(ud)
  } catch {
    initSessionModelStore(app.getPath("userData"))
  }
  // 必须在 legacy 迁移之后：首次运行时通道由上一步创建
  migrateFavoriteWorkspacesToChannels()
  initSessionDispatcher()
  startMainPerfMonitor()
  ipcMain.handle("config:apply-workspace-switch", (_, workspaceDir: string, stopOldSessions: boolean, notifyMain?: boolean) => applyWorkspaceSwitch(workspaceDir, stopOldSessions, false, !!notifyMain))
  ipcMain.handle("daemon:get-log-buffer", () => getLogBuffer())
  ipcMain.handle("agent:stop", async () => { await stopAgent(); return { ok: true } })
  ipcMain.handle("agent:sessions", () => getSessionAgentList())
  ipcMain.handle("diagnostics:session", async (_e, sessionKey: string) => {
    const diag = getAgentSessionDiagnostics(sessionKey)
    let lastReplyAt: number | null = null
    const lock = readLockFile()
    if (lock?.port) {
      try {
        const r = (await httpGet(`http://127.0.0.1:${lock.port}/api/session-last-reply?sessionKey=${encodeURIComponent(sessionKey)}`)) as { lastReplyAt?: number | null }
        lastReplyAt = r?.lastReplyAt ?? null
      } catch { /* daemon 未运行 */ }
    }
    return { ...diag, lastReplyAt }
  })
  ipcMain.handle("diagnostics:export", () => exportDiagnostics())
  ipcMain.handle("bind:test", async (_e, channelId?: string) => {
    // Setup 向导（通道尚未创建）：用旧字段直接测试飞书
    if (!channelId) {
      const cfg = getConfig()
      const chatId = cfg.larkReceiveId?.trim()
      if (!chatId) return { ok: false, error: "未绑定主用户" }
      try {
        await larkSendTestMessage({ larkAppId: cfg.larkAppId, larkAppSecret: cfg.larkAppSecret } as MessageChannel, chatId)
        return { ok: true }
      } catch (e: any) {
        return { ok: false, error: e?.message ?? "发送失败" }
      }
    }
    const channel = getChannel(channelId)
    if (!channel) return { ok: false, error: "通道不存在" }
    try {
      // 优先走运行中的 Daemon（统一处理飞书/微信，含 lastP2pChatId 兜底）
      const lock = readLockFile()
      if (lock?.port) {
        const st = await getDaemonStatus()
        if (st.running && st.channels?.some((c) => c.id === channelId)) {
          const res = await httpPost(`http://127.0.0.1:${lock.port}/channel-test`, { channelId }, 10_000) as { ok?: boolean; error?: string }
          return res?.ok ? { ok: true } : { ok: false, error: res?.error ?? "发送失败" }
        }
      }
      if (channel.type === "feishu") {
        const chatId = channel.mainUserChatId?.trim()
        if (!chatId) return { ok: false, error: "未绑定主用户" }
        await larkSendTestMessage(channel, chatId)
        return { ok: true }
      }
      await wechatSendTestMessage(channel)
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: e?.message ?? "发送失败" }
    }
  })

  ipcMain.handle("bind:test-wechat", async () => {
    // Setup 向导（通道尚未创建）：旧字段 + 旧数据目录测试微信
    const cfg = getConfig()
    const wechatChannel = getChannels().find((c) => c.type === "wechat")
    try {
      if (wechatChannel?.wechatToken?.trim()) {
        await wechatSendTestMessage(wechatChannel)
      } else {
        await wechatSendTestMessageRaw(cfg.wechatToken, path.join(app.getPath("userData"), "wechat-data"))
      }
      return { ok: true }
    } catch (e: any) {
      return { ok: false, error: e?.message ?? "发送失败" }
    }
  })

  // ── 通道主用户绑定（Daemon armed-bind 优先，临时连接兜底）──
  ipcMain.handle("channel:bind-start", async (_e, channelId: string) => {
    const channel = getChannel(channelId)
    if (!channel) return { ok: false, error: "通道不存在" }

    // 分叉点统一清场：上一轮等待（armed-bind 或临时连接）必死，不留孤儿刷错
    bindWaiter = null
    stopTempConnection()
    if (wechatTempMgr) { try { await wechatTempMgr.stop() } catch { /* ignore */ } wechatTempMgr = null }

    const st = await getDaemonStatus()
    const lock = readLockFile()
    const viaDaemon = st.running && lock?.port && st.channels?.some((c) => c.id === channelId && c.connected)

    if (viaDaemon) {
      try {
        await httpPost(`http://127.0.0.1:${lock!.port}/channel-bind`, { channelId, arm: true })
      } catch (e: any) {
        return { ok: false, error: e?.message ?? "绑定请求失败" }
      }
      return await new Promise<{ ok: boolean; chatId?: string; error?: string }>((resolve) => {
        const timeout = setTimeout(() => {
          bindWaiter = null
          httpPost(`http://127.0.0.1:${lock!.port}/channel-bind`, { channelId, arm: false }).catch(() => {})
          resolve({ ok: false, error: "绑定超时（90秒内未收到私聊消息）" })
        }, 90_000)
        bindWaiter = { channelId, resolve: (chatId) => { clearTimeout(timeout); resolve({ ok: true, chatId }) } }
      })
    }

    // Daemon 未运行该通道：临时连接兜底
    if (channel.type === "feishu") {
      if (!channel.larkAppId?.trim() || !channel.larkAppSecret?.trim()) {
        return { ok: false, error: "请先填写飞书 App ID 和 App Secret" }
      }
      try {
        const result = await startTempConnection(channel.larkAppId.trim(), channel.larkAppSecret.trim())
        if (result.chatId) {
          updateChannel(channelId, { mainUserEnabled: true, mainUserChatId: result.chatId })
          return { ok: true, chatId: result.chatId }
        }
        return { ok: false, error: "未收到绑定结果" }
      } catch (err: any) {
        return { ok: false, error: err?.message ?? String(err) }
      }
    }

    // wechat：临时管理器等待首条消息（使用通道专属数据目录）
    if (!channel.wechatToken?.trim()) return { ok: false, error: "请先扫码获取微信 Token" }
    const r = await wechatWaitFirstMessageImpl(channel.wechatToken.trim(), channel.wechatAccountId?.trim() ?? "", channelId)
    if (r.ok && r.chatId) {
      updateChannel(channelId, { mainUserEnabled: true, mainUserChatId: r.chatId })
    }
    return r
  })

  ipcMain.handle("channel:bind-cancel", async (_e, channelId: string) => {
    bindWaiter = null
    stopTempConnection()
    if (wechatTempMgr) { try { await wechatTempMgr.stop() } catch { /* ignore */ } wechatTempMgr = null }
    const lock = readLockFile()
    if (lock?.port) {
      httpPost(`http://127.0.0.1:${lock.port}/channel-bind`, { channelId, arm: false }).catch(() => {})
    }
    return { ok: true }
  })

  ipcMain.handle("channel:unbind", (_e, channelId: string) => {
    updateChannel(channelId, { mainUserEnabled: false, mainUserChatId: "" })
    void pushChannelFlagsToDaemon(getChannels())
    return { ok: true }
  })

  ipcMain.handle("feishu:app-info", (_e, appId: string, appSecret: string) =>
    fetchLarkBotInfo(appId?.trim() ?? "", appSecret?.trim() ?? ""))
  ipcMain.handle("agent:stop-session", async (_e, sessionKey: string, clearQueue?: boolean) => {
    await stopSessionByUser(sessionKey, { clearQueue })
    return { ok: true }
  })
  ipcMain.handle("agent:send-queued-now", (_e, sessionKey: string) => sendQueuedNow(sessionKey))
  ipcMain.handle("agent:end-standby", async (_e, sessionKey: string) => ({ ok: await endSessionStandby(sessionKey) }))
  ipcMain.handle("session:set-model", (_e, sessionKey: string, model: string, modelParams?: string, resourceId?: string) =>
    applySessionModelChange(sessionKey, model, modelParams, resourceId))
  ipcMain.handle("session:set-thinking", (_e, sessionKey: string, level: string) =>
    applySessionThinkingChange(sessionKey, level))
  ipcMain.handle("session:list-tabs", () => listMainSessionTabs())
  ipcMain.handle("session:dashboard-tree", () => listDashboardTree())
  ipcMain.handle("session:models", (_e, sessionKeys: string[]) => resolveSessionModels(sessionKeys))
  ipcMain.handle("session:usage", (_e, sessionKeys: string[]) => getSessionUsages(sessionKeys))
  ipcMain.handle("channel:add-favorite-workspace", (_e, channelId: string, dir: string) => {
    const ch = getChannel(channelId)
    if (!ch) return { ok: false as const, error: "通道不存在" }
    const dirs = [...getChannelFavoriteWorkspaces(ch), dir]
    const favoriteWorkspaces = setChannelFavoriteWorkspaces(channelId, dirs)
    void pushChannelRuntimeToDaemon()
    return { ok: true as const, favoriteWorkspaces }
  })
  ipcMain.handle("session:switch", (_e, sessionKey: string) => switchMainSession(sessionKey))
  ipcMain.handle("session:delete", async (_e, sessionKey: string) => deleteUserSession(sessionKey))
  // 会话管理页（别人的会话）：换模型、停止沿用上面的 session:set-model / agent:stop-session
  ipcMain.handle("session-manager:list", () => listSessionsForManager())
  ipcMain.handle("session-manager:restore-default", (_e, sessionKey: string) => restoreSessionDefault(sessionKey))
  ipcMain.handle("session-manager:reset", (_e, sessionKey: string) => resetManagedSession(sessionKey))
  ipcMain.handle("session-manager:delete", (_e, sessionKey: string) => deleteManagedSession(sessionKey))
  ipcMain.handle("session-manager:cleanup-preview", (_e, opts: { olderThanDays?: number; channelId?: string }) => previewSessionCleanup(opts ?? {}))
  ipcMain.handle("session-manager:cleanup-run", (_e, opts: { olderThanDays?: number; channelId?: string; sessionKeys: string[] }) => runSessionCleanup(opts))
  // 保存通道里「其他人」的默认模型时：保存前预览影响、清除单独改过的模型；保存后停掉跟随默认的运行中会话
  ipcMain.handle("session-manager:channel-impact-preview", (_e, channelId: string, draft: unknown) => previewChannelModelImpact(channelId, draft))
  ipcMain.handle("session-manager:channel-impact-clear", (_e, channelId: string) => clearOthersModelOverrides(channelId))
  ipcMain.handle("session-manager:channel-impact-stop", (_e, channelId: string) => stopOthersFollowingDefault(channelId))
  ipcMain.handle("project:list", () => listProjectItems())
  ipcMain.handle("project:delete", (_e, projectId: string, channelId?: string) =>
    deleteProjectByUser(projectId, channelId ? { channelId } : undefined))
  ipcMain.handle("project:set-archived", (_e, projectId: string, archived: boolean, channelId?: string) =>
    setProjectArchivedByUser(projectId, archived === true, channelId ? { channelId } : undefined))
  ipcMain.handle("project:update", (_e, patch: {
    id: string
    name?: string
    goal?: string
    storyUrl?: string
    relatedDocs?: string
    productDocUrl?: string
    techDocUrl?: string
    groupId?: string
    groupIds?: string[]
    metadata?: Record<string, string>
  }) => {
    initProjectStore(app.getPath("userData"))
    const p = getProject(String(patch?.id || "").trim())
    if (!p) return { ok: false, error: "项目不存在" }
    if (typeof patch.name === "string") {
      const name = patch.name.trim()
      if (!name) return { ok: false, error: "名称不能为空" }
      p.name = name
    }
    if (typeof patch.goal === "string") p.goal = patch.goal.trim()
    if (typeof patch.storyUrl === "string") p.storyUrl = patch.storyUrl.trim() || undefined
    if (typeof patch.relatedDocs === "string") p.relatedDocs = patch.relatedDocs.trim() || undefined
    if (typeof patch.productDocUrl === "string") p.productDocUrl = patch.productDocUrl.trim() || undefined
    if (typeof patch.techDocUrl === "string") p.techDocUrl = patch.techDocUrl.trim() || undefined
    if (patch.metadata !== undefined) {
      if (patch.metadata && typeof patch.metadata === "object") {
        const meta: Record<string, string> = {}
        for (const [k, v] of Object.entries(patch.metadata)) {
          if (!k.trim()) continue
          meta[k] = String(v ?? "")
        }
        if (Object.keys(meta).length) p.metadata = meta
        else delete p.metadata
      } else {
        delete p.metadata
      }
    }
    if (Array.isArray(patch.groupIds) || typeof patch.groupId === "string") {
      if (!Array.isArray(patch.groupIds) && !String(patch.groupId).trim()) {
        p.groupId = undefined
        p.groupIds = undefined
      } else {
        const ids = Array.isArray(patch.groupIds) ? patch.groupIds : [String(patch.groupId)]
        const r = changeProjectGroups(ids, getNodeGroups())
        if (!r.ok) return { ok: false, error: r.error }
        p.groupIds = r.groupIds
        p.groupId = r.groupId
      }
    }
    saveProject(p)
    return { ok: true }
  })
  // ── 应用内项目：建项 / 步骤条 / 项目信息（手机端走 mobile-server，调的是同一组函数） ──
  ipcMain.handle("project:templates", () => listProjectTemplates())
  ipcMain.handle("project:root-dir", () => projectsRootDir())
  ipcMain.handle("project:repo-options", () => listProjectRepoOptions())
  ipcMain.handle("project:inspect-repo", (_e, repoPath: string) => inspectProjectRepo(String(repoPath || "")))
  ipcMain.handle("project:create-in-app", (_e, channelId: string, input: ProjectCreateInput) => createProjectFromApp(String(channelId || ""), input))
  // 项目接入哪些消息通道：建项对话框传它所在的应用内通道；设置页的项目详情不传（按本机管理员的权限）
  ipcMain.handle("project:channel-options", (_e, channelId?: string) => listProjectChannelOptions(channelId ? String(channelId) : undefined))
  ipcMain.handle("project:bind", (_e, projectId: string, choices: ProjectBindingChoice[]) => bindProjectFromSettings(String(projectId || ""), choices))
  ipcMain.handle("project:unbind", (_e, projectId: string, choice: ProjectBindingChoice) => unbindProjectFromSettings(String(projectId || ""), choice))
  ipcMain.handle("project:view", (_e, projectId: string, channelId: string) => getProjectView(projectId, channelId))
  ipcMain.handle("project:run-step", (_e, channelId: string, projectId: string, nodeId: string) =>
    runProjectStepFromApp(String(channelId || ""), projectId, String(nodeId || "")))
  ipcMain.handle("session:list-quick-models", () => {
    initSessionModelStore(app.getPath("userData"))
  initProjectStore(app.getPath("userData"))
    const cfg = getConfig()
    // 常用按供应商分别算：每家的收藏都在，已删除供应商的条目不占位（原来所有供应商共用 8 个名额，后面的收藏被截掉）
    const models = listQuickModels(cfg.favoriteModels ?? [], 8, {
      perProvider: true,
      resourceIds: new Set((cfg.agentResources ?? []).map((r) => r.id)),
    })
    return { ok: true as const, models }
  })
  ipcMain.handle("session:forget-quick-model", (_e, model: string, modelParams?: string, resourceId?: string) => {
    initSessionModelStore(app.getPath("userData"))
    removeRecentModel({ model, modelParams, ...(resourceId ? { resourceId } : {}) })
    return { ok: true as const }
  })
  ipcMain.handle("agent:stop-all-sessions", async () => {
    await stopAllSessionAgents()
    return { ok: true }
  })

  ipcMain.handle("temp-conn:start", async (_e, appId: string, appSecret: string) => {
    try {
      const result = await startTempConnection(appId, appSecret)
      return { ok: true, ...result }
    } catch (err: any) {
      return { ok: false, error: err?.message ?? String(err) }
    }
  })
  ipcMain.handle("temp-conn:stop", () => { stopTempConnection(); return { ok: true } })

  // ── WeChat QR code login (runs in main process, not daemon) ──
  let wechatQrAbort: AbortController | null = null

  ipcMain.handle("wechat:qr-login", async () => {
    if (wechatQrAbort) wechatQrAbort.abort()
    wechatQrAbort = new AbortController()
    const signal = wechatQrAbort.signal
    try {
      const { WeChatClient } = await import("../src/wechat/index.js")
      const QRCode = await import("qrcode")
      const tmpClient = new WeChatClient()
      const result = await tmpClient.login({
        signal,
        async onQRCode(url) {
          const dataUrl = await QRCode.toDataURL(url, { width: 280, margin: 2 })
          BrowserWindow.getAllWindows().forEach((w) => w.webContents.send("wechat:setup-qrcode", dataUrl))
        },
        onStatus(status) {
          BrowserWindow.getAllWindows().forEach((w) => w.webContents.send("wechat:setup-status", status))
        },
      })
      wechatQrAbort = null
      if (result.connected) {
        return { ok: true, botToken: result.botToken, accountId: result.accountId, baseUrl: result.baseUrl }
      }
      if (signal.aborted) return { ok: false, error: "cancelled" }
      return { ok: false, error: result.message }
    } catch (err: any) {
      wechatQrAbort = null
      if (err?.name === "AbortError" || signal.aborted) return { ok: false, error: "cancelled" }
      return { ok: false, error: err?.message ?? String(err) }
    }
  })

  ipcMain.handle("wechat:qr-login-cancel", () => {
    if (wechatQrAbort) { wechatQrAbort.abort(); wechatQrAbort = null }
    return { ok: true }
  })

  // ── Feishu one-click app registration (OAuth Device Flow) ──
  let feishuRegisterAbort: AbortController | null = null

  ipcMain.handle("feishu:register-app", async (_e, preset?: { name?: string; desc?: string }) => {
    if (feishuRegisterAbort) feishuRegisterAbort.abort()
    feishuRegisterAbort = new AbortController()
    const signal = feishuRegisterAbort.signal
    try {
      const QRCode = await import("qrcode")
      const result = await registerFeishuApp({
        name: preset?.name?.trim() || "LK Harness",
        desc: preset?.desc?.trim() || "IM Agent 协作助手",
        signal,
        onQrCodeUrl(url) {
          QRCode.toDataURL(url, { width: 280, margin: 2 })
            .then((dataUrl) => {
              BrowserWindow.getAllWindows().forEach((w) =>
                w.webContents.send("feishu:setup-qrcode", dataUrl),
              )
            })
            .catch(() => {})
        },
        onStatus(status) {
          BrowserWindow.getAllWindows().forEach((w) =>
            w.webContents.send("feishu:setup-status", status),
          )
        },
      })
      feishuRegisterAbort = null
      return { ok: true, appId: result.appId, appSecret: result.appSecret }
    } catch (err: unknown) {
      feishuRegisterAbort = null
      if (signal.aborted) return { ok: false, error: "cancelled" }
      const e = err as { message?: string }
      return { ok: false, error: e?.message ?? String(err) }
    }
  })

  ipcMain.handle("feishu:register-app-cancel", () => {
    if (feishuRegisterAbort) {
      feishuRegisterAbort.abort()
      feishuRegisterAbort = null
    }
    return { ok: true }
  })

  // ── Wait for first WeChat message (runs in main process, no daemon) ──

  ipcMain.handle("wechat:wait-first-message", (_e, token: string, accountId: string, channelId?: string) =>
    wechatWaitFirstMessageImpl(token, accountId, channelId))

  ipcMain.handle("wechat:cancel-wait-message", async () => {
    if (wechatTempMgr) { try { await wechatTempMgr.stop() } catch {} wechatTempMgr = null }
    return { ok: true }
  })

  ipcMain.handle("scheduled-tasks:get", () => {
    const tasks = readTasksFromFile()
    // AI 排程的已触发次数记在单独的状态文件里，随列表带给设置页显示
    const runs = tasks.some(isAiTask) ? readAiScheduleRuns(aiScheduleStateFile(app.getPath("userData"))) : {}
    return tasks.map((t) => (isAiTask(t) ? { ...t, runCount: runs[t.id] ?? 0 } : t))
  })
  ipcMain.handle("scheduled-tasks:save", (_, saved: ScheduledTask[]) => {
    const before = readTasksFromFile()
    // AI 排程不归设置页管：以文件为准（界面快照可能落后于 AI 刚建 / 刚被清理的排程）
    // 界面快照里没有 daemon 刚给任务建的应用内专属会话键：带回来，不然下次运行又建一个
    const tasks = keepTaskAppSessions(mergeSavedTasksKeepingAi(saved, before), before)
    writeTasksToFile(tasks)
    // 改过通道 / 供应商 / 模型的任务，把会话里登记的旧覆盖作废，下次触发按新设置重新登记
    try {
      initSessionModelStore(app.getPath("userData"))
      resetChangedTaskModelOverrides(before, tasks)
    } catch (e) {
      broadcastLog(`[定时任务] 作废旧模型覆盖失败: ${e instanceof Error ? e.message : e}`, "WARN")
    }
    return { ok: true }
  })
  ipcMain.handle("scheduled-tasks:validate-cron", (_, expression: string) => {
    return validateCron(expression)
  })
  ipcMain.handle("scheduled-tasks:preview-cron", (_, expression: string) => {
    return previewCronNextRuns(expression)
  })

  ipcMain.handle("scheduled-tasks:trigger", async (_, taskId: string) => {
    const task = readTasksFromFile().find((t) => t.id === taskId)
    if (!task) return { ok: false, error: "任务不存在" }
    if (!readLockFile()?.port) return { ok: false, error: "守护进程未运行" }
    if (task.independent !== false) clearAgentFailStreaks(task.id)
    // 投到哪（独立会话 / 绑定的 Agent 会话 / 通知方式）由 daemon 按任务配置定，与 cron 触发同一套
    return triggerScheduledTaskNow(task)
  })

  ipcMain.handle("scheduled-tasks:cancel-ai", (_, taskId: string) => cancelAiTask(taskId))

  ipcMain.handle("scheduled-tasks:get-status", () => getIndependentTaskStatuses())

  // 每个任务最近的运行记录（daemon 写、这里只读），设置页显示「上次什么时候跑、结果怎样」
  ipcMain.handle("scheduled-tasks:get-runs", () => readTaskRuns(taskRunLogFile(app.getPath("userData"))))

  // 对话页「这个会话的定时」：投递目标是该会话的任务（AI 给自己排的 + 设置页里选了它的，通知 AI / 通知我都算），
  // 连同下次触发时间、最近几次运行一起算好
  ipcMain.handle("scheduled-tasks:for-session", (_, sessionKey: string) => {
    if (typeof sessionKey !== "string" || !sessionKey.trim()) return []
    const tasks = readTasksFromFile()
    if (tasks.length === 0) return []
    const runs = tasks.some(isAiTask) ? readAiScheduleRuns(aiScheduleStateFile(app.getPath("userData"))) : {}
    const running = new Set(Object.entries(getIndependentTaskStatuses()).filter(([, s]) => s.running).map(([id]) => id))
    return buildSessionSchedules({
      tasks,
      ctx: scheduleContextForSession(sessionKey),
      aiRuns: runs,
      now: Date.now(),
      channels: getChannels(),
      runningTaskIds: running,
      runLog: readTaskRuns(taskRunLogFile(app.getPath("userData"))),
    })
  })

  // 删除用户建的任务（对话页快捷操作）。在主进程里「读—删—写」一气呵成，不像设置页那样拿界面快照整份覆盖。
  // AI 排程不走这里：它要走 daemon 的取消（在跑的先停用，不直接删）。
  ipcMain.handle("scheduled-tasks:delete", (_, taskId: string) => {
    const r = removeUserTask(readTasksFromFile(), taskId)
    if (!r.ok) return { ok: false, error: r.error }
    writeTasksToFile(r.tasks)
    return { ok: true }
  })

  // 删会话 / 删项目前：确认框要列出会跟着一起删的任务
  ipcMain.handle("scheduled-tasks:bound-to-delete", (_, target: SessionTaskTarget) => listTasksBoundToDelete(target))

  // ── 项目流程组 ──────────────────────────────────────
  ipcMain.handle("project-node-groups:get", () => {
    initProjectStore(app.getPath("userData"))
    return getNodeGroups().map((g) => ({
      ...g,
      nodes: g.nodes.map((n) => ({ ...n, defaultPrompt: getDefaultNodeGuide(n.id) })),
    }))
  })
  ipcMain.handle("project-node-groups:save", (_e, groups: ProjectNodeGroupDef[]) => {
    initProjectStore(app.getPath("userData"))
    saveNodeGroups(groups)
    return { ok: true }
  })
  ipcMain.handle("project-node-groups:usage", () => {
    initProjectStore(app.getPath("userData"))
    return templateUsage(listProjects())
  })
  ipcMain.handle("project-node-groups:export", async (_e, groupId: string) => {
    initProjectStore(app.getPath("userData"))
    const group = getNodeGroups().find((g) => g.id === groupId)
    if (!group) return { ok: false, error: "项目模板不存在" }
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: "窗口不可用" }
    const result = await dialog.showSaveDialog(win, {
      title: "导出项目模板",
      defaultPath: `${group.id}.json`,
      filters: [{ name: "JSON", extensions: ["json"] }],
    })
    if (result.canceled || !result.filePath) return { ok: false, error: "已取消" }
    const envelope = { kind: "lk-harness-node-group", version: 1, group }
    fs.writeFileSync(result.filePath, JSON.stringify(envelope, null, 2), "utf-8")
    return { ok: true, path: result.filePath }
  })
  ipcMain.handle("project-node-groups:import", async () => {
    initProjectStore(app.getPath("userData"))
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: "窗口不可用" }
    const result = await dialog.showOpenDialog(win, {
      title: "导入项目模板",
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    })
    if (result.canceled || !result.filePaths[0]) return { ok: false, error: "已取消" }
    let raw: unknown
    try {
      raw = JSON.parse(fs.readFileSync(result.filePaths[0], "utf-8"))
    } catch {
      return { ok: false, error: "JSON 解析失败" }
    }
    const parsed = parseNodeGroupExport(raw)
    if (!parsed) return { ok: false, error: "不是有效的项目模板文件" }
    const groups = getNodeGroups()
    const newId = resolveUniqueNodeGroupId(parsed.id, parsed.name, groups.map((g) => g.id))
    const imported = { ...parsed, id: newId }
    saveNodeGroups([...groups, imported])
    return { ok: true, group: imported }
  })

  ipcMain.handle("config:export", async (_e, sections?: ConfigSection[]) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: "窗口不可用" }
    const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "")
    const result = await dialog.showSaveDialog(win, {
      title: "导出 LK Harness 配置",
      defaultPath: `lk-harness-config-${stamp}.zip`,
      filters: [{ name: "ZIP", extensions: ["zip"] }],
    })
    if (result.canceled || !result.filePath) return { ok: false, error: "已取消" }
    const r = exportConfigBundle(result.filePath, sections)
    if (!r.ok) return r
    return { ok: true, path: result.filePath }
  })

  ipcMain.handle("config:import", async (_e, sectionsOrPath?: ConfigSection[] | string, sections?: ConfigSection[]) => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: "窗口不可用" }

    let filePath: string
    let selected: ConfigSection[] | undefined
    if (typeof sectionsOrPath === "string") {
      filePath = sectionsOrPath
      selected = sections
    } else {
      selected = sectionsOrPath
      const result = await dialog.showOpenDialog(win, {
        title: "导入 LK Harness 配置",
        properties: ["openFile"],
        filters: [{ name: "ZIP", extensions: ["zip"] }],
      })
      if (result.canceled || !result.filePaths[0]) return { ok: false, error: "已取消" }
      filePath = result.filePaths[0]
    }

    const r = importConfigBundle(filePath, selected)
    if (!r.ok) return r
    broadcastLog("[Config] 配置已导入，正在重启 Daemon...")
    await stopDaemon()
    await new Promise((resolve) => setTimeout(resolve, 800))
    const started = await startDaemon()
    if (!started.ok) broadcastLog(`[Config] Daemon 重启失败: ${started.error}`, "ERROR")
    broadcastStatus(await getDaemonStatus())
    return r
  })

  ipcMain.handle("config:pick-import-file", async () => {
    const win = BrowserWindow.getAllWindows()[0]
    if (!win) return { ok: false, error: "窗口不可用" }
    const result = await dialog.showOpenDialog(win, {
      title: "选择要导入的配置包",
      properties: ["openFile"],
      filters: [{ name: "ZIP", extensions: ["zip"] }],
    })
    if (result.canceled || !result.filePaths[0]) return { ok: false, error: "已取消" }
    const inspected = inspectConfigBundle(result.filePaths[0])
    if (!inspected.ok) return inspected
    return { ok: true, filePath: result.filePaths[0], sections: inspected.sections, items: inspected.items }
  })

  ipcMain.handle("config:local-section-stats", () => getLocalConfigSectionStats())

  ipcMain.handle("flow-hub:get-catalog", async (_e, force?: boolean) => fetchCatalog(!!force))
  ipcMain.handle("flow-hub:list-nodes", async () => listHubNodes())
  ipcMain.handle("flow-hub:get-sync-status", (_e, payload: { kind: "group" | "node"; hubId: string; contentHash: string; hubRevision?: number }) => {
    initProjectStore(app.getPath("userData"))
    return getSyncStatusForCatalogEntry(payload.kind, payload.hubId, payload.contentHash, payload.hubRevision)
  })
  ipcMain.handle("flow-hub:import-group", async (_e, hubId: string) => {
    initProjectStore(app.getPath("userData"))
    return importGroupFromHub(hubId)
  })
  ipcMain.handle("flow-hub:import-node", async (_e, payload: { hubId: string; targetGroupId: string; groupHubId?: string; nodeLocalId?: string }) => {
    initProjectStore(app.getPath("userData"))
    return importNodeFromHub(payload.hubId, payload.targetGroupId, undefined, {
      groupHubId: payload.groupHubId,
      nodeLocalId: payload.nodeLocalId,
    })
  })
  ipcMain.handle("flow-hub:upload-group", async (_e, groupId: string) => {
    initProjectStore(app.getPath("userData"))
    return uploadGroup(groupId)
  })
  ipcMain.handle("flow-hub:upload-node", async (_e, payload: { groupId: string; nodeId: string }) => {
    initProjectStore(app.getPath("userData"))
    return uploadNode(payload.groupId, payload.nodeId)
  })
  ipcMain.handle("flow-hub:sync-group", async (_e, payload: { hubId: string; mode: "overwrite" | "keep" }) => {
    initProjectStore(app.getPath("userData"))
    return syncGroupFromHub(payload.hubId, payload.mode)
  })
  ipcMain.handle("flow-hub:sync-node", async (_e, payload: { hubId: string; targetGroupId: string; mode: "overwrite" | "keep"; groupHubId?: string; nodeLocalId?: string }) => {
    initProjectStore(app.getPath("userData"))
    return syncNodeFromHub(payload.hubId, payload.targetGroupId, payload.mode, undefined, {
      groupHubId: payload.groupHubId,
      nodeLocalId: payload.nodeLocalId,
    })
  })
  ipcMain.handle("flow-hub:preview", async (_e, payload: { kind: "group" | "node"; hubId: string; nodeLocalId?: string }) =>
    previewHubItem(payload.kind, payload.hubId, payload.nodeLocalId))

  void autoStartDaemonOnLaunch()
}

// ── 诊断包导出 ───────────────────────────────────────────

/** 读日志尾部并脱敏（Authorization/令牌/URL 口令/系统用户名等），读不到时给占位 */
function redactedTailOfFile(p: string, lines = 400): string {
  try {
    return redactedTail(fs.readFileSync(p, "utf-8"), lines)
  } catch {
    return "(不存在或读取失败)"
  }
}

/**
 * 汇总日志、脱敏配置、会话/队列快照到单个文本文件，供远程排障。
 *
 * 脱敏规则见 src/shared/redact.ts：配置按**键名**递归遮（xxxToken/xxxSecret/xxxKey… 新增字段默认也安全），
 * 日志按模式遮。这是尽力而为：日志和队列快照里可能有消息片段，文件头已提醒使用者发出去之前自己看一眼。
 */
async function exportDiagnostics(): Promise<{ ok: boolean; path?: string; error?: string }> {
  try {
    const dir = path.join(app.getPath("userData"), "diagnostics")
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, "0")
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const file = path.join(dir, `diagnostics-${stamp}.txt`)

    const sanitized = redactDeep(getConfig())

    const lock = readLockFile()
    let daemonHealth: unknown = null
    let queueSnapshot: unknown = null
    if (lock?.port) {
      daemonHealth = await httpGet(`http://127.0.0.1:${lock.port}/health`).catch(() => null)
      queueSnapshot = await httpGet(`http://127.0.0.1:${lock.port}/queue`).catch(() => null)
    }

    const logsDir = path.join(app.getPath("userData"), "logs")
    const sections = [
      "# LK Harness 诊断包",
      `生成时间: ${now.toISOString()}`,
      `应用版本: ${app.getVersion()}  平台: ${process.platform} ${os.release()}  Electron: ${process.versions.electron}`,
      "注意：令牌/口令/密钥与系统用户名已脱敏，但队列快照和日志里可能有消息片段，发给别人之前请自己看一眼。",
      "",
      "## 配置（凭据已脱敏）",
      JSON.stringify(sanitized, null, 2),
      "",
      "## Daemon 状态",
      JSON.stringify(redactDeep(daemonHealth), null, 2),
      "",
      "## 活跃会话",
      JSON.stringify(redactDeep(getSessionAgentList()), null, 2),
      "",
      "## Resume 映射",
      JSON.stringify(redactDeep(getAgentResumableSummary()), null, 2),
      "",
      "## 主进程性能（10s 采样，loopLagMs 持续>1000 即主循环被闷）",
      JSON.stringify(getMainPerfStats(), null, 2),
      "",
      "## 消息队列快照",
      JSON.stringify(redactDeep(queueSnapshot), null, 2),
      "",
      "## app.log（尾部 400 行）",
      redactedTailOfFile(path.join(logsDir, "app.log")),
      "",
      "## daemon.log（尾部 400 行）",
      redactedTailOfFile(path.join(logsDir, "daemon.log")),
      "",
    ]
    fs.writeFileSync(file, sections.join("\n"), "utf-8")
    shell.showItemInFolder(file)
    return { ok: true, path: file }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 应用退出前的收尾：等 SDK run 取消落库后再放行退出。
 * fire-and-forget 的 kill 会让活跃 run 永远停在 active 状态（wedged），下次启动只能靠 force 自愈。
 */
export async function shutdownDaemonManager(): Promise<void> {
  daemonShouldRun = false
  if (daemonRestartTimer) { clearTimeout(daemonRestartTimer); daemonRestartTimer = null }
  stopStatusPolling()
  await stopAllSessionAgents()
  if (daemonProcess) {
    try { daemonProcess.kill() } catch { /* ignore */ }
    daemonProcess = null
  }
  cachedPort = null
  setDaemonPort(null)
  activeDaemonWorkspaceDir = null
}
