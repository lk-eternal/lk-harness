import * as http from "node:http";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  startDaemonScheduledTasks,
  stopDaemonScheduledTasks,
  setDaemonSchedulerLogger,
} from "./daemon-scheduled-tasks.js";
import { stripProxyEnv, localTimestamp, createLarkClient, LarkSender, LarkMessageEvent, LarkCardActionEvent, CardButton, CardInput, CardTitle, QuestionPageView, StreamFold, StreamQuestionSegment, cleanupMediaCache } from "./shared/lark-core.js";
import type { GroupInfoReply } from "./shared/group-info.js";
import { readImageFileSize } from "./shared/image-size.js";
import { WeChatManager } from "./wechat-manager.js";
import { AppChat } from "./app-channel.js";
import { appChatSessionId, type AppChatButton, type AppChatEvent } from "./shared/app-chat-types.js";
import { pageChatHistory, parseHistoryQuery } from "./shared/app-chat-history-page.js";
import { searchChatItems } from "./shared/app-chat-search.js";
import { SKIPPED_QUESTION_MARK, SKIP_ANSWER, answerKind, draftAnswer, isSkipAnswer, questionRecordParts, readFormAnswer } from "./shared/question-answer.js";
import type { AnswerKind } from "./shared/question-answer.js";
import { applyPageAction, currentPageIndex, emptyPageDraft, pageNav, parsePageAction, type PageAction, type PageQuestionState, type QuestionPageDraft } from "./shared/question-page.js";
import { formatQuestionBatchSummary } from "./shared/question-summary.js";
import { QuestionRounds, mayAnswerQuestion, mayStopTurn } from "./shared/question-round.js";
import { WITHDRAW_NOTE, formatWithdrawReport, withdrawOutcome, type WithdrawResult } from "./shared/question-withdraw.js";
import { MULTI_ANSWER_SEP, joinChoices, readFormChoices, readFormManual } from "./shared/question-multi.js";
import {
  MAX_QUESTIONS_PER_CALL,
  QUESTION_WAIT_DEFAULT_SECONDS,
  QUESTION_WAIT_MAX_SECONDS,
  QuestionWaits,
  clampWaitSeconds,
  formatNotWaitable,
  formatSentQuestions,
  formatWaitOutcome,
  normalizeQuestionInputs,
  questionWaitBudgetMs,
  type WaitTarget,
} from "./shared/question-wait.js";
import { GENERIC_FORM_MAX_FIELDS, GENERIC_FORM_MAX_OPTIONS, formatGenericFormAnswer, formatGenericFormTextFallback, normalizeGenericFormSpec, validateGenericFormValues, type GenericFormSpec } from "./shared/generic-form.js";
import { CARD_OVER_SIZE_CODE, streamCardBackoffMs, tightenByteBudget } from "./shared/stream-card-failure.js";
import { buildTurnFooter } from "./shared/turn-footer.js";
import { findTurnFolds, type TurnSegmentKind } from "./shared/turn-fold.js";
import { createReplyTargetTracker, sendReplyWithBackoff } from "./shared/inbound-reply-target.js";
import { bindCardAtTags, resolveInboundTexts } from "./shared/lark-mentions.js";
import { createSenderNameResolver, type SenderNameResolver } from "./sender-names.js";
import { isPollStopReason, POLL_BLOCK_TIMEOUT_MS, type PollPhaseReason } from "./shared/poll-protocol.js";
import { COMMANDS, commandTextWithImages, isImageCarryingCommand } from "./shared/command-catalog.js";
import {
  initFileQueue,
  getQueueDir,
  pushToFileQueue,
  getEarliestMessageTime,
  claimNextMessage,
  claimSessionMessages,
  batchOwnerOf,
  waitForSessionMessages,
  confirmClaimedMessages,
  getQueueLength as getFileQueueLength,
  getQueueCounts,
  getQueueMessages as getFileQueueMessages,
  deleteQueueMessage as deleteFileQueueMessage,
  deleteQueueMessagesByMessageId,
  hasClaimedMessage,
  listPendingMessageIds,
  removePendingMessage,
  rewritePendingMessage,
  getDistinctSessions,
  hasSessionQueueDir,
  cleanupStaleMessages,
  clearAllQueueMessages,
  isMessageHandled,
  setDuplicateDropLogger,
  type QueueMessage,
  type QueueMessageMeta,
} from "./file-queue.js";
import { LOCK_FILE_NAME } from "./shared/constants.js";
import { guardBrokenPipe, parsePidEnv, startParentWatchdog } from "./shared/process-guards.js";
import { removeLockFileIfOwned } from "./shared/lock-file.js";
import {
  makeChatKey,
  parseChatKey,
  chatIdFromSessionKey,
  channelIdFromSessionKey,
  workspaceDirFromSessionKey,
  normalizeSessionKey,
  resolveChannelAudience,
  resolveDaemonSessionFlags,
  APP_CHANNEL_CHAT_ID,
  CHANNEL_TYPE_LABELS,
  type DaemonChannelConfig,
  type ChannelStatusInfo,
} from "./shared/channel-types.js";
import { admitChat, denyReasonText, shouldSendDenyNotice, type AdmitResult } from "./shared/channel-access.js";
import { disambiguatePathLabel } from "./shared/path-label.js";
import { isTempChatWorkspace } from "./shared/temp-workspace.js";
import { deleteHarnessSkill, listHarnessSkills, readHarnessSkill, saveHarnessSkill, type SkillAdminResult } from "./shared/skill-admin.js";
import { readScheduledTasksFile, writeScheduledTasksFile, formatScheduledTaskLabel, defaultTaskModel, resolveTaskOutboundChatKey, resolveTaskNotify, isDirectNotifyTask, sendsStandaloneMessages, taskAgentSessionKey, taskNotifyChannelId, findScheduledTaskBySessionKey, isIndependentTaskSessionKey, taskCardFooter, taskCardHeader, taskSessionOverride, type ScheduledTask } from "./shared/scheduled-task.js";
import {
  TASK_RESULT_TOOL,
  TaskRunTracker,
  chooseNewTaskChannel,
  describeManagedTaskOutcome,
  formatAiSelfReminder,
  formatTaskImMessage,
  formatTaskResultForAgent,
  isLegacyDelivery,
  normalizeTaskDelivery,
  taskChatIdProblem,
  toUserNotifyTask,
} from "./shared/task-delivery.js";
import { resolveProjectAgentTarget } from "./shared/task-agent-target.js";
import {
  AI_SCHEDULE_LIMITS,
  aiTasksOwnedBy,
  buildAiScheduleTask,
  describeAiTask,
  evaluateAiTaskFire,
  isAiTask,
  isAiTaskLive,
  classifyAiScheduleOwner,
} from "./shared/ai-schedule.js";
import { createTempChatSession } from "./shared/temp-chat-session.js";
import { runWithMcpInvokerSessionKey, getMcpInvokerSessionKey, runWithMcpClientRequestTimeout, getMcpClientRequestTimeoutMs } from "./shared/mcp-invoker-context.js";
import { getHostRpc } from "./shared/host-rpc.js";
import { resolveMcpSendSessionKey } from "./shared/mcp-outbound-session-key.js";
import { configDir, sessionStateDir, migrateDataLayout } from "./shared/data-paths.js";
import { ensureSessionLayoutMigrated } from "./shared/session-layout-migrate.js";
import { ensureGlobalCommandsDir, globalCardQuestionsPath, globalGenericFormsPath, globalRoutingPath } from "./shared/session-entry-paths.js";
import { initSessionModelStore, setSessionOverride } from "./shared/session-model-store.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { registerAdminTools } from "./server-admin.js";
import { registerProjectAgentTools } from "./server-project.js";
import { registerScheduleTools, type ScheduleApi } from "./server-schedule.js";
import { registerMemoryTools } from "./server-memory.js";
import { aiScheduleStateFile, readAiScheduleRuns, writeAiScheduleRuns } from "./shared/ai-schedule-state.js";
import { readAliveAt, readTaskRuns, recordTaskRun, settleTaskRun, taskRunLogFile, touchAlive } from "./shared/task-run-log.js";
import type { TaskRunKind, TaskRunRecord } from "./shared/task-run-log-rules.js";
import { registerDiffTools } from "./server-diff.js";
import { initProjectStore, hasProjectNewDraft, getProject, getNodeGroups, findProjectByGroupChat, getProjectNewDraft, saveProjectNewDraft, clearProjectNewDraft } from "./shared/project-store.js";
import {
  initHarnessMcpStore,
  listHarnessMcpServers,
  saveHarnessMcpServer,
  deleteHarnessMcpServer,
  harnessMcpStoreDir,
  CLAW_MCP_KEY,
  ADMIN_MCP_KEY,
  INVOKER_SESSION_KEY_HEADER,
  CLIENT_REQUEST_TIMEOUT_HEADER,
  decodeInvokerSessionKey,
  parseClientRequestTimeoutMs,
} from "./shared/harness-mcp-store.js";
import { LOOP_REPLY_TOOL } from "./shared/loop-protocol.js";
import { MCP_OAUTH_PROXY_PREFIX } from "./shared/mcp-oauth.js";
import { createMcpOAuthService, type McpOAuthService } from "./shared/mcp-oauth-service.js";
import { openExternalUrl } from "./shared/open-external-url.js";
import {
  initHarnessRuleStore,
  listHarnessRules,
  saveHarnessRule,
  deleteHarnessRule,
} from "./shared/harness-rule-store.js";
import { projectIdFromSessionKey, projectSessionKeyFor, decodeRepoPairOption, splitRepoPairValues, isRemoteRepoRef, DEFAULT_NODE_GROUP_ID, formFieldStr, coerceFormMultiSelect } from "./shared/project-types.js";
import { buildSessionCardTitle, isSpecialSessionSuffix, resolveWorkspaceFromSessionKey } from "./shared/session-label.js";
import {
  listFeishuProjectsForPicker,
  resolveFeishuProjectFormDefaults,
  findFeishuPickItem,
  feishuPickOptionLabels,
} from "./shared/meegle-project-picker.js";

const _require = createRequire(import.meta.url);
const PKG_VERSION: string = (_require("../package.json") as { version: string }).version;

// ── 环境变量 ──────────────────────────────────────────────

const ENCRYPT_KEY = process.env.LARK_ENCRYPT_KEY ?? "";
const CONFIGURED_PORT = process.env.LARK_DAEMON_PORT ? Number(process.env.LARK_DAEMON_PORT) : 0;
let WORKSPACE_DIR = (() => {
  const raw = process.env.LARK_WORKSPACE_DIR ?? process.cwd();
  return /^[A-Za-z]:/.test(raw) ? raw.replace(/\\+/g, "\\") : raw;
})();
const MESSAGE_PREFIX = process.env.LARK_MESSAGE_PREFIX ?? "";
const APP_DATA_DIR = process.env.APP_DATA_DIR || "";

/** 代码仓库引用规范化：本地路径 normalize，远程地址原样保留 */
function normalizeRepoRef(v: string): string {
  const t = (v || "").trim();
  return isRemoteRepoRef(t) ? t : path.normalize(t);
}

type RepoProfile = { path: string; baseBranch: string; testBranch?: string; developBranch?: string };

function extractProjectFormCache(f: Record<string, unknown>): Record<string, string> {
  return {
    name: formFieldStr(f.name),
    featureBranch: formFieldStr(f.featureBranch),
    worktreeRoot: formFieldStr(f.worktreeRoot),
    storyUrl: formFieldStr(f.storyUrl),
    relatedDocs: formFieldStr(f.relatedDocs),
    chatMode: formFieldStr(f.chatMode),
    existingGroupChatId: formFieldStr(f.existingGroupChatId),
  };
}

function mergeRepoProfiles(base: RepoProfile[], extra: RepoProfile[]): RepoProfile[] {
  const seen = new Set<string>();
  const out: RepoProfile[] = [];
  for (const p of [...base, ...extra]) {
    const key = p.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function combinedFormRepoProfiles(draft: ReturnType<typeof getProjectNewDraft>): RepoProfile[] {
  if (!draft) return [];
  return mergeRepoProfiles(draft.formRepoProfiles || [], draft.formExtraRepos || []);
}

function buildProjectNewFormCardData(
  draft: ReturnType<typeof getProjectNewDraft>,
  worktreeRoot?: string,
  defaults?: Record<string, string>,
) {
  const wt = defaults?.worktreeRoot || draft?.formCache?.worktreeRoot || worktreeRoot || "";
  return LarkSender.buildProjectNewFormCard({
    repoProfiles: combinedFormRepoProfiles(draft),
    worktreeRoot: wt,
    nodeGroups: getNodeGroups().map((g) => ({ id: g.id, name: g.name })),
    defaults: defaults ?? draft?.formCache,
  });
}

function parseChannelConfigs(): DaemonChannelConfig[] {
  try {
    const raw = process.env.CLAW_CHANNELS_JSON ?? "";
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? (arr as DaemonChannelConfig[]) : [];
  } catch {
    return [];
  }
}

const CHANNEL_CONFIGS = parseChannelConfigs();

// ── 通道运行时开关（支持热更新，不重启 daemon；主/其他人按会话人群解析）────
interface ChannelRuntimeFlags {
  id: string;
  keepAlive?: boolean;
  showThinking?: boolean;
  streamKeepPerKind?: number;
  hideThinkingOnFinish?: boolean;
  keepAliveMain?: boolean;
  showThinkingMain?: boolean;
  streamKeepPerKindMain?: number;
  hideThinkingOnFinishMain?: boolean;
  keepAliveOthers?: boolean;
  showThinkingOthers?: boolean;
  streamKeepPerKindOthers?: number;
  hideThinkingOnFinishOthers?: boolean;
  name?: string;
  mainUserEnabled?: boolean;
  mainUserChatId?: string;
  mainUserOpenId?: string;
  workspaceDir?: string;
  favoriteWorkspaces?: string[];
  /** 入口准入（热更新：设置页改了、/group allow 之后立刻生效） */
  othersDm?: boolean;
  groupPolicy?: "off" | "allowlist" | "all";
  allowedGroups?: string[];
}

const channelRuntimeFlags = new Map<string, ChannelRuntimeFlags>(
  CHANNEL_CONFIGS.map((c) => [c.id, { ...c }]),
);

/** 会话人群：task/project/temp 归主；p2p 主绑定 chat 归主，其余归其他人 */
function channelAudienceForSession(sessionKey: string, cfg?: DaemonChannelConfig): "main" | "others" {
  let chatKey = chatIdFromSessionKey(sessionKey);
  if (!chatKey.includes("|") && !chatKey.startsWith("ch_")) {
    const mapped = sessionToChatMap.get(sessionKey);
    if (mapped) chatKey = mapped;
  }
  return resolveChannelAudience({
    mainUserEnabled: cfg?.mainUserEnabled,
    mainUserChatId: cfg?.mainUserChatId,
    chatKey,
    sessionKey,
  });
}

/** 按会话人群合并启动快照 + 热更新 flags + 通道 cfg 三层（undefined 逐层回退） */
function daemonFlagsForSession(sessionKey: string, cfg?: DaemonChannelConfig) {
  let channelId = channelIdFromSessionKey(sessionKey);
  if (!channelId) {
    const chatKey = sessionToChatMap.get(sessionKey);
    if (chatKey) channelId = parseChatKey(chatKey).channelId;
  }
  const live = (channelId ? channels.get(channelId)?.cfg : undefined) ?? cfg;
  const snap = channelId ? channelRuntimeFlags.get(channelId) : undefined;
  const audience = channelAudienceForSession(sessionKey, live ?? snap as DaemonChannelConfig | undefined);
  const merged = { ...(snap ?? {}), ...(live ?? {}) };
  return resolveDaemonSessionFlags(merged, audience);
}

export function updateChannelFlags(flags: ChannelRuntimeFlags[]): void {
  for (const f of flags) {
    const prev = channelRuntimeFlags.get(f.id) ?? { id: f.id };
    channelRuntimeFlags.set(f.id, { ...prev, ...f });
    const rt = channels.get(f.id);
    if (!rt) continue;
    if (typeof f.name === "string" && f.name) rt.cfg.name = f.name;
    if (typeof f.keepAlive === "boolean") rt.cfg.keepAlive = f.keepAlive;
    if (typeof f.showThinking === "boolean") rt.cfg.showThinking = f.showThinking;
    if (typeof f.showThinkingMain === "boolean") rt.cfg.showThinkingMain = f.showThinkingMain;
    if (typeof f.showThinkingOthers === "boolean") rt.cfg.showThinkingOthers = f.showThinkingOthers;
    if (typeof f.keepAliveMain === "boolean") rt.cfg.keepAliveMain = f.keepAliveMain;
    if (typeof f.keepAliveOthers === "boolean") rt.cfg.keepAliveOthers = f.keepAliveOthers;
    if (typeof f.streamKeepPerKindMain === "number" && Number.isFinite(f.streamKeepPerKindMain)) {
      rt.cfg.streamKeepPerKindMain = f.streamKeepPerKindMain;
    }
    if (typeof f.streamKeepPerKindOthers === "number" && Number.isFinite(f.streamKeepPerKindOthers)) {
      rt.cfg.streamKeepPerKindOthers = f.streamKeepPerKindOthers;
    }
    if (typeof f.hideThinkingOnFinishMain === "boolean") rt.cfg.hideThinkingOnFinishMain = f.hideThinkingOnFinishMain;
    if (typeof f.hideThinkingOnFinishOthers === "boolean") rt.cfg.hideThinkingOnFinishOthers = f.hideThinkingOnFinishOthers;
    if (typeof f.streamKeepPerKind === "number" && Number.isFinite(f.streamKeepPerKind)) {
      rt.cfg.streamKeepPerKind = f.streamKeepPerKind;
    }
    if (typeof f.hideThinkingOnFinish === "boolean") rt.cfg.hideThinkingOnFinish = f.hideThinkingOnFinish;
    if (typeof f.mainUserEnabled === "boolean") rt.cfg.mainUserEnabled = f.mainUserEnabled;
    if (typeof f.mainUserChatId === "string") rt.cfg.mainUserChatId = f.mainUserChatId;
    if (typeof f.mainUserOpenId === "string" && f.mainUserOpenId.trim()) rt.cfg.mainUserOpenId = f.mainUserOpenId.trim();
    if (typeof f.workspaceDir === "string") rt.cfg.workspaceDir = f.workspaceDir;
    if (Array.isArray(f.favoriteWorkspaces)) rt.cfg.favoriteWorkspaces = f.favoriteWorkspaces;
    if (typeof f.othersDm === "boolean") rt.cfg.othersDm = f.othersDm;
    if (f.groupPolicy === "off" || f.groupPolicy === "allowlist" || f.groupPolicy === "all") rt.cfg.groupPolicy = f.groupPolicy;
    if (Array.isArray(f.allowedGroups)) rt.cfg.allowedGroups = f.allowedGroups.filter((g): g is string => typeof g === "string");
  }
}

/** 会话收尾模式：true=宿主 worker 常驻挂 poll；false=按需唤醒，队列空时 poll 以 reason=end 返回、worker 退出。
 * task 会话一律 false（执行完即结束），其余按通道×人群解析 */
function resolveKeepAlive(sessionKey: string): boolean {
  const tasks = readTasksSafe();
  if (isIndependentTaskSessionKey(sessionKey, tasks)) return false;
  if (tasks.some((t) => t.id === sessionKey)) return false;
  let channelId = channelIdFromSessionKey(sessionKey);
  if (!channelId) {
    const chatKey = sessionToChatMap.get(sessionKey);
    if (chatKey) channelId = parseChatKey(chatKey).channelId;
    if (!channelId) {
      const task = tasks.find((t) => t.id === sessionKey);
      if (task?.channelId) channelId = task.channelId;
    }
  }
  const live = channelId ? channels.get(channelId)?.cfg : undefined;
  const snap = (channelId ? CHANNEL_CONFIGS.find((c) => c.id === channelId) : undefined)
    ?? (channelRuntimeFlags.size === 1 ? [...channelRuntimeFlags.values()][0] : undefined);
  return daemonFlagsForSession(sessionKey, live ?? snap as DaemonChannelConfig | undefined).keepAlive;
}

stripProxyEnv();

// ── 活跃 MCP 连接追踪 ──
let activeMcpConnections = 0;
let lastMcpRequestTime = 0;

// ── 日志 ─────────────────────────────────────────────────
// 统一日志目录：{APP_DATA_DIR}/logs/（daemon.log = Daemon 进程；app.log = Electron 主进程）

const LOG_FILE_PATH = path.join(APP_DATA_DIR, "logs", "daemon.log");
const MAX_LOG_SIZE = 2 * 1024 * 1024;
const LOG_ROTATE_CHECK_INTERVAL = 100;
let logWriteCount = 0;
let logDirEnsured = false;

/** 旧版本日志在 APP_DATA_DIR 根下，迁移到 logs/ 子目录（一次性，失败忽略） */
function migrateLegacyLogFile(): void {
  try {
    const legacy = path.join(APP_DATA_DIR, "daemon.log");
    if (fs.existsSync(legacy) && !fs.existsSync(LOG_FILE_PATH)) {
      fs.mkdirSync(path.dirname(LOG_FILE_PATH), { recursive: true });
      fs.renameSync(legacy, LOG_FILE_PATH);
    }
  } catch { /* ignore */ }
}

/** 换行用 ⏎ 标记（展示层还原），避免与 Windows 路径中 \n、\r 字面量冲突 */
function escapeLogContentSingleLine(s: string): string {
  return s.replace(/\r?\n/g, "⏎");
}

function ensureLogDir(): void {
  if (logDirEnsured) return;
  const dir = path.dirname(LOG_FILE_PATH);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  logDirEnsured = true;
}

function rotateLogIfNeeded(): void {
  if (++logWriteCount % LOG_ROTATE_CHECK_INTERVAL !== 0) return;
  try {
    if (fs.existsSync(LOG_FILE_PATH) && fs.statSync(LOG_FILE_PATH).size > MAX_LOG_SIZE) {
      const backup = LOG_FILE_PATH + ".old";
      if (fs.existsSync(backup)) fs.unlinkSync(backup);
      fs.renameSync(LOG_FILE_PATH, backup);
    }
  } catch { /* ignore */ }
}

function log(level: string, ...args: unknown[]): void {
  const ts = localTimestamp();
  const msg = args.map(a => typeof a === "string" ? a : JSON.stringify(a)).join(" ");
  const line = `${ts} [Daemon] ${level} ${escapeLogContentSingleLine(msg)}\n`;
  process.stderr.write(line);
  try {
    ensureLogDir();
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_FILE_PATH, line);
  } catch { /* ignore */ }
}

// ── 通道运行时（多飞书 + 多微信）──────────────────────────

interface ChannelRuntime {
  cfg: DaemonChannelConfig;
  // feishu
  client?: ReturnType<typeof createLarkClient>;
  sender?: LarkSender;
  botOpenId?: string;
  /** 机器人应用名（bot/v3/info 的 app_name），用于协作名册 */
  botName?: string;
  /** 进行中的机器人身份拉取（并发调用共享同一次请求） */
  botIdentityPending?: Promise<boolean>;
  /** 身份拉取失败后的后台退避重试定时器 */
  botIdentityRetryTimer?: ReturnType<typeof setTimeout>;
  botIdentityFailures?: number;
  /** 上次因身份未知而丢弃群消息的告警时间（限频用） */
  botIdentityDropWarnedAt?: number;
  /** 飞书发送者姓名的取名器：入队的消息和点选卡片的答案共用，缓存跟着通道走 */
  senderNames?: SenderNameResolver;
  feishuConnected?: boolean;
  // wechat
  wechat?: WeChatManager;
  /** 该通道最近一次私聊的原始 chatId */
  lastP2pChatId: string | null;
  /** 主用户绑定模式：下一条私聊消息绑定为主用户 */
  bindArmed: boolean;
}

const channels = new Map<string, ChannelRuntime>();

function channelWorkspaceDir(rt: ChannelRuntime): string {
  // 仅通道级，禁止回退全局：空目录通道的消息路由到裸 chatId，不进别的通道目录（防窜台）
  return rt.cfg.workspaceDir?.trim() ?? "";
}

/** 查通道当前工作目录（运行时优先，启动快照兜底） */
function channelDirById(channelId?: string): string {
  if (!channelId) return "";
  const rt = channels.get(channelId);
  if (rt?.cfg.workspaceDir?.trim()) return rt.cfg.workspaceDir.trim();
  return CHANNEL_CONFIGS.find((c) => c.id === channelId)?.workspaceDir?.trim() ?? "";
}

/** 目录是否同一（win/mac 文件系统不区分大小写） */
function sameWorkspaceDir(a: string, b: string): boolean {
  if (a === b) return true;
  if (process.platform === "win32" || process.platform === "darwin") return a.toLowerCase() === b.toLowerCase();
  return false;
}

function isChannelConnected(rt: ChannelRuntime): boolean {
  if (rt.cfg.type === "app") return true;
  if (rt.cfg.type === "feishu") return !!rt.feishuConnected && !!rt.sender;
  return rt.wechat?.isConnected() ?? false;
}

function channelStatusText(rt: ChannelRuntime): string {
  if (rt.cfg.type === "app") return "connected";
  if (rt.cfg.type === "wechat") return rt.wechat?.getStatus() ?? "disconnected";
  return rt.sender?.getWsConnectionStatus()?.state ?? (rt.feishuConnected ? "connected" : "connecting");
}

function getChannelStatusList(): ChannelStatusInfo[] {
  return [...channels.values()].map((rt) => ({
    id: rt.cfg.id,
    name: rt.cfg.name,
    type: rt.cfg.type,
    connected: isChannelConnected(rt),
    status: channelStatusText(rt),
    mainUserBound: !!(rt.cfg.mainUserEnabled && rt.cfg.mainUserChatId),
    botName: rt.botName,
  }));
}

/** 通道的默认私聊目标（主用户优先，其次最近私聊） */
function channelDefaultChatId(rt: ChannelRuntime): string | null {
  if (rt.cfg.mainUserEnabled && rt.cfg.mainUserChatId) return rt.cfg.mainUserChatId;
  return rt.lastP2pChatId;
}

function pickChannel(channelId?: string): ChannelRuntime | null {
  if (channelId) {
    const rt = channels.get(channelId);
    if (rt) return rt;
  }
  for (const rt of channels.values()) {
    if (isChannelConnected(rt)) return rt;
  }
  return channels.values().next().value ?? null;
}

/** 主用户绑定（armed bind）命中：写回 Electron 并回执 */
function completeBind(rt: ChannelRuntime, chatId: string, messageId?: string, senderOpenId?: string): void {
  rt.bindArmed = false;
  rt.cfg.mainUserEnabled = true;
  rt.cfg.mainUserChatId = chatId;
  if (senderOpenId?.trim()) rt.cfg.mainUserOpenId = senderOpenId.trim();
  if (rt.sender) rt.sender.chatId = chatId;
  process.stdout.write(`__BIND_RESULT__:${JSON.stringify({ channelId: rt.cfg.id, chatId, senderOpenId: rt.cfg.mainUserOpenId ?? senderOpenId })}\n`);
  log("INFO", `[Bind] 通道「${rt.cfg.name}」主用户绑定成功: ${chatId}`);
  if (messageId) {
    replyToMessage(messageId, "✅ 主用户绑定成功！", makeChatKey(rt.cfg.id, chatId)).catch(() => {});
  }
}

/** 已绑定但缺 openId 时补记（设置页手动绑 / 老版本升上来）：静默回写，不打扰 */
function fillMainUserOpenId(rt: ChannelRuntime, senderOpenId: string | undefined): void {
  const sender = senderOpenId?.trim();
  if (!sender || rt.cfg.mainUserOpenId?.trim() || !rt.cfg.mainUserChatId?.trim()) return;
  rt.cfg.mainUserOpenId = sender;
  process.stdout.write(`__BIND_RESULT__:${JSON.stringify({ channelId: rt.cfg.id, chatId: rt.cfg.mainUserChatId, senderOpenId: sender, fillOnly: true })}\n`);
  log("INFO", `[Bind] 通道「${rt.cfg.name}」补记主用户 openId`);
}

/** 启动回填一次：队列残留（.qmsg/.claimed 含发送人）即有现成对应，不必等下一条私聊 */
function seedMainUserOpenIdFromQueue(): void {
  try {
    for (const s of getDistinctSessions()) {
      if (s.chatType !== "p2p" || !s.senderOpenId) continue;
      const { channelId, chatId } = parseChatKey(chatIdFromSessionKey(s.sessionKey));
      const rt = channelId ? channels.get(channelId) : undefined;
      if (!rt || rt.cfg.mainUserOpenId?.trim()) continue;
      if (!rt.cfg.mainUserChatId?.trim() || chatId !== rt.cfg.mainUserChatId.trim()) continue;
      fillMainUserOpenId(rt, s.senderOpenId);
    }
  } catch { /* ignore */ }
}

function isWechatChatId(rawChatId?: string): rawChatId is string {
  if (!rawChatId) return false;
  return rawChatId.startsWith("wxid_") || rawChatId.startsWith("wx_") || rawChatId.includes("@chatroom") || rawChatId.includes("@im.wechat");
}

function isFeishuChatId(rawChatId?: string): rawChatId is string {
  if (!rawChatId) return false;
  return rawChatId.startsWith("oc_");
}

// ── WeChat 通道 ──────────────────────────────────────────

function wechatDataDir(channelId: string): string {
  return path.join(APP_DATA_DIR, "wechat-data", channelId);
}

function wechatStateFile(channelId: string): string {
  return path.join(wechatDataDir(channelId), "state.json");
}

function loadWechatState(rt: ChannelRuntime): void {
  try {
    const file = wechatStateFile(rt.cfg.id);
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, "utf-8"));
      if (data.lastChatId) {
        rt.lastP2pChatId = data.lastChatId;
        log("INFO", `[WeChat:${rt.cfg.name}] 已恢复 context 绑定: chatId=${rt.lastP2pChatId}`);
      }
    }
  } catch { /* ignore */ }
}

function saveWechatState(rt: ChannelRuntime): void {
  try {
    const file = wechatStateFile(rt.cfg.id);
    const dir = path.dirname(file);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ lastChatId: rt.lastP2pChatId }));
  } catch { /* ignore */ }
}

export function initWeChatChannel(rt: ChannelRuntime): WeChatManager {
  const channelId = rt.cfg.id;
  return new WeChatManager({
    dataDir: wechatDataDir(channelId),
    log: (level: string, ...args: unknown[]) => log(level, `[${rt.cfg.name}]`, ...args),
    onMessage: (msg) => {
      const chatKey = makeChatKey(channelId, msg.chatId);
      const firstMessage = !rt.lastP2pChatId;
      if (msg.chatType === "p2p" && msg.chatId) {
        rt.lastP2pChatId = msg.chatId;
        saveWechatState(rt);
      }
      if (rt.bindArmed && msg.chatType === "p2p" && msg.chatId) {
        completeBind(rt, msg.chatId, msg.messageId, msg.senderOpenId);
        return;
      }
      if (firstMessage) {
        log("INFO", `[WeChat:${rt.cfg.name}] 首条消息已收到，context_token 已绑定（chatId=${msg.chatId}），不入队`);
        return;
      }
      // 微信（ClawBot）只能自己用：不是主用户的消息一律丢掉，不入队
      const admission = inboundAccessGate(rt, msg.chatType, msg.chatId);
      if (!admission.ok) {
        handleInboundDenied(rt, admission.reason, msg.chatType, msg.chatId, { senderOpenId: msg.senderOpenId });
        return;
      }
      rememberChatType(chatKey, msg.chatType);
      if (msg.chatType === "p2p" && msg.chatId === rt.cfg.mainUserChatId) fillMainUserOpenId(rt, msg.senderOpenId);
      if (isCommand(msg.text)) {
        handleCommand(msg.text, msg.messageId, chatKey, msg.chatType, undefined, msg.senderOpenId).catch((e: any) =>
          log("ERROR", `[WeChat:${rt.cfg.name}] 指令处理失败: ${e?.message ?? e}`),
        );
        return;
      }
      if (hasProjectNewDraft(chatKey)) {
        process.stdout.write(`__PROJECT_NEW_FILL__:${JSON.stringify({ chatId: chatKey, messageId: msg.messageId, text: msg.text })}\n`);
        return;
      }
      pushMessage(msg.text, msg.messageId, chatKey, msg.chatType, msg.senderOpenId);
    },
    onQrCode: (dataUrl) => {
      process.stdout.write(`__WECHAT_QR__:${channelId}:${dataUrl}\n`);
    },
    onStatusChange: (status) => {
      process.stdout.write(`__WECHAT_STATUS__:${channelId}:${status}\n`);
    },
  });
}

// ── SSE 客户端管理 ───────────────────────────────────────

const sseClients = new Set<http.ServerResponse>();

function broadcastQueueEvent(chatId?: string): void {
  const data = JSON.stringify({ type: "queue-update", chatId: chatId ?? null, ts: Date.now() });
  for (const res of sseClients) {
    try { res.write(`data: ${data}\n\n`); } catch { sseClients.delete(res); }
  }
}

function broadcastTempChatActiveEvent(payload: { chatId: string; sessionKey: string; invokerSessionKey?: string }): void {
  const data = JSON.stringify({ type: "temp-chat-active", ...payload, ts: Date.now() });
  for (const res of sseClients) {
    try { res.write(`data: ${data}\n\n`); } catch { sseClients.delete(res); }
  }
}

/**
 * 应用内会话的标题：标题存在 electron 主进程，由它收到后写进去。
 * 默认直接命名（daemon 新建的定时任务专属会话）；ifAbsent=true 是 AI 自己起的标题，主进程只在会话还没有标题时才写，不覆盖用户改过的名字。
 */
function broadcastAppChatTitleEvent(sessionKey: string, title: string, opts?: { ifAbsent?: boolean }): void {
  const data = JSON.stringify({ type: "app-chat-title", sessionKey, title, ...(opts?.ifAbsent ? { ifAbsent: true } : {}), ts: Date.now() });
  for (const res of sseClients) {
    try { res.write(`data: ${data}\n\n`); } catch { sseClients.delete(res); }
  }
}

/** 指令入队即时通知 electron，避免等 5s 状态轮询 */
function broadcastCommandEvent(): void {
  const data = JSON.stringify({ type: "command-update", ts: Date.now() });
  for (const res of sseClients) {
    try { res.write(`data: ${data}\n\n`); } catch { sseClients.delete(res); }
  }
}

/** 处理中的消息被用户撤回：通知 electron 停止该会话 Agent 并重新调度剩余消息 */
function broadcastMessageRecalledEvent(sessionKey: string): void {
  const data = JSON.stringify({ type: "message-recalled", sessionKey, ts: Date.now() });
  for (const res of sseClients) {
    try { res.write(`data: ${data}\n\n`); } catch { sseClients.delete(res); }
  }
}

/** 应用内对话：聊天条目变更推给界面（正文不进日志） */
function broadcastAppChatEvent(event: AppChatEvent): void {
  const data = JSON.stringify({ type: "app-chat", event });
  for (const res of sseClients) {
    try { res.write(`data: ${data}\n\n`); } catch { sseClients.delete(res); }
  }
}

/** 点选提问的「一轮」：每道题记着自己是哪一轮问的，Agent 进入等待才算这一轮结束（见 question-round） */
const questionRounds = new QuestionRounds();

/** 阻塞式提问：send_question 发完题原地等用户答完的那些调用（见 question-wait） */
const questionWaits = new QuestionWaits();

const appChat = new AppChat(
  path.join(APP_DATA_DIR, "app-chat"),
  broadcastAppChatEvent,
  (sessionKey, round) => questionRounds.isEnded(sessionKey, round),
);

/** 宿主 Session Worker 的 poll HTTP 生命周期 → 流式卡状态（LLM 引擎用来管静默期） */
function broadcastPollPhaseEvent(
  sessionKey: string,
  phase: "start" | "end",
  opts: { blocking: boolean; reason?: PollPhaseReason; messageIds?: string[] },
): void {
  const data = JSON.stringify({
    type: "poll-phase",
    sessionKey,
    phase,
    blocking: opts.blocking,
    reason: opts.reason,
    messageIds: opts.messageIds,
    ts: Date.now(),
  });
  for (const res of sseClients) {
    try { res.write(`data: ${data}\n\n`); } catch { sseClients.delete(res); }
  }
}

// ── 会话路由映射 ─────────────────────────────────────────

const activeSessionMap = new Map<string, string>();
/** active 指针由用户显式切换而来的 chat：投递时不再被主工作目录纠正覆写（区分于 daemon 重启等遗留的残留指针） */
const explicitActiveChats = new Set<string>();
const messageSessionMap = new Map<string, string>();
const sessionToChatMap = new Map<string, string>();
const MSG_SESSION_MAP_MAX = 5000;
const sessionLastReplyAt = new Map<string, number>();

/** Agent 运行时（session-launched 登记）：流式卡合并 / finish 时区分 LLM 与 SDK 的行为 */
type SessionAgentRuntime = "llm" | "sdk";
const sessionAgentRuntime = new Map<string, SessionAgentRuntime>();

/**
 * 会话最近一次拉起时用的模型显示名（session-launched 登记）：
 * 独立定时任务的卡片页脚用（它不建流式卡）；流式卡运行中页脚也用它，因为随 finish 才下发的 modelLabel 那时还没到。
 */
export const sessionModelLabel = new Map<string, string>();

/** 记录出站回复时刻（zombie 假死判定 + 黑洞投递嫌疑判定） */
function touchSessionLastReply(sessionKey: string): void {
  sessionLastReplyAt.set(sessionKey, Date.now());
}

/** 最后一次向 Agent 投递消息的时刻（poll 响应写出即记，无论对端是否真收到） */
const sessionLastDeliveryAt = new Map<string, number>();
/** 已因黑洞嫌疑重投过一次的消息 id：第二次进 poll 不再重投，防 Agent 拒不回复导致死循环 */
const redeliveredMsgIds = new Map<string, Set<string>>();

function touchSessionDelivery(sessionKey: string): void {
  sessionLastDeliveryAt.set(sessionKey, Date.now());
}
/** chatKey / 裸 chatId → p2p|group，供发送时决定是否 reply */
const chatTypeByChatKey = new Map<string, string>();

function rememberChatType(chatRef?: string, chatType?: string): void {
  if (!chatRef || !chatType) return;
  if (chatType !== "p2p" && chatType !== "group") return;
  const prev = chatTypeByChatKey.get(chatRef);
  chatTypeByChatKey.set(chatRef, chatType);
  const { chatId: raw } = parseChatKey(chatRef);
  if (raw && raw !== chatRef) chatTypeByChatKey.set(raw, chatType);
  if (prev !== chatType) scheduleRoutingSave();
}

/**
 * 群聊保留 reply（引用对齐多话题）；p2p 直发砍掉引用条（header 仍保留）。
 * internal_ 不可 reply；无 chatId 只能 reply。
 */
function shouldReplyToMessage(ch: { type: "feishu"; rt: ChannelRuntime; chatId?: string }, messageId?: string): boolean {
  if (!messageId || messageId.startsWith("internal_")) return false;
  if (!ch.chatId) return true;
  const chatKey = makeChatKey(ch.rt.cfg.id, ch.chatId);
  const ct = chatTypeByChatKey.get(chatKey) || chatTypeByChatKey.get(ch.chatId);
  if (ct === "p2p") return false;
  if (ct === "group") return true;
  if (ch.rt.cfg.mainUserEnabled && ch.rt.cfg.mainUserChatId?.trim() === ch.chatId) return false;
  return true;
}

// ── 路由映射持久化：daemon 重启后回复历史消息仍能路由到原会话 ──
function routingFilePath(): string {
  if (!APP_DATA_DIR) return path.join(sessionStateDir("."), "session-routing.json");
  ensureSessionLayoutMigrated(APP_DATA_DIR);
  const global = globalRoutingPath(APP_DATA_DIR);
  const legacy = path.join(sessionStateDir(APP_DATA_DIR), "session-routing.json");
  if (fs.existsSync(global)) return global;
  if (fs.existsSync(legacy)) return legacy;
  return global;
}
let routingSaveTimer: NodeJS.Timeout | null = null;

/** 群指令发送人是否为通道主用户：绑定时刻直记的 openId，群/私聊同值 */
function isMainUserSender(chatKey: string | undefined, senderOpenId: string | undefined): boolean {
  if (!chatKey || !senderOpenId) return false;
  const { channelId } = parseChatKey(chatKey);
  const rt = channelId ? channels.get(channelId) : undefined;
  const bound = rt?.cfg.mainUserOpenId?.trim();
  if (!rt?.cfg.mainUserEnabled || !bound) return false;
  return senderOpenId === bound;
}

// ── 入口准入：别人能不能找到机器人 ───────────────────────────
// 被拒的消息在这里就丢掉：不入队、不起 Agent、不占会话。主用户、定时任务、项目会话不经这里（走不到「其他人」场景）。

/**
 * 一条入站消息属于哪个场景、放不放行。
 * p2p：主用户绑定的私聊 = 我（放行），其余私聊 = 其他人私聊；非 p2p 一律按群聊（含话题群）；
 * 项目专属群算「我」的（ownedGroup）。纯函数，便于测试。
 */
export function admitInboundMessage(
  cfg: DaemonChannelConfig,
  chatType: string | undefined,
  rawChatId: string,
  ownedGroup: boolean,
): AdmitResult {
  if (chatType === "p2p") {
    const main = !!cfg.mainUserEnabled && !!cfg.mainUserChatId?.trim() && cfg.mainUserChatId.trim() === rawChatId;
    return admitChat(cfg, main ? "main" : "dm", rawChatId);
  }
  return admitChat(cfg, "group", rawChatId, { ownedGroup });
}

/** /group 指令（开通 / 关闭 / 列出群）：主用户在还没开通的群里发它是唯一的开通入口，所以要放过准入 */
export function isGroupAdminCommand(text: string): boolean {
  return /^\/group(\s|$)/i.test(text.trim());
}

/** 「未开放」固定回复的发送记录：同一个人 24 小时内只回一次，别人不会被刷屏 */
const denyNoticeSent = new Map<string, number>();
/** 拒绝日志限频：同一个聊天同一个原因 10 分钟只记一次，被群里反复 @ 也不刷日志 */
const denyLogSent = new Map<string, number>();
const DENY_LOG_WINDOW_MS = 10 * 60 * 1000;
const DENY_DM_NOTICE = "🔒 这个机器人暂时没有向你开放。如需使用，请联系管理员。";

function inboundAccessGate(
  rt: ChannelRuntime,
  chatType: string | undefined,
  rawChatId: string,
): AdmitResult {
  const ownedGroup = chatType !== "p2p" && !!findProjectByGroupChat(makeChatKey(rt.cfg.id, rawChatId));
  return admitInboundMessage(rt.cfg, chatType, rawChatId, ownedGroup);
}

/**
 * 被准入拒掉的消息的善后：
 * - 其他人私聊（飞书）：回一句固定的话，24 小时一次，对方才知道不是机器人坏了；机器人发的消息不回（防两个机器人对话循环）；
 * - 群聊、微信：静默，只记日志。群里 @ 机器人却没反应也不会刷屏。
 */
function handleInboundDenied(
  rt: ChannelRuntime,
  reason: Extract<AdmitResult, { ok: false }>["reason"],
  chatType: string | undefined,
  rawChatId: string,
  opts: { senderOpenId?: string; senderType?: string },
): void {
  const now = Date.now();
  const logKey = `${rt.cfg.id}|${rawChatId}|${reason}`;
  if (shouldSendDenyNotice(denyLogSent, logKey, now, DENY_LOG_WINDOW_MS)) {
    const who = opts.senderOpenId ? `***${opts.senderOpenId.slice(-4)}` : "-";
    log("INFO", `[${rt.cfg.name || rt.cfg.id}] 拒绝入站（${denyReasonText(reason)}）: chat=${chatType ?? "?"}:${rawChatId} sender=${who}`);
  }
  if (reason !== "dm-off" || rt.cfg.type !== "feishu" || chatType !== "p2p") return;
  if (opts.senderType && opts.senderType !== "user") return;
  if (!rt.sender || !shouldSendDenyNotice(denyNoticeSent, `${rt.cfg.id}|${rawChatId}`, now)) return;
  // 直接发到对方的私聊：不走 replyToMessage（它会登记路由、记聊天类型，被拒的陌生人不该在 Daemon 里留下状态）
  void rt.sender.sendMessage(DENY_DM_NOTICE, undefined, rawChatId).catch((e: unknown) => {
    log("WARN", `未开放提示发送失败: ${e instanceof Error ? e.message : String(e)}`);
  });
}


/** 清掉误写入的展示标签后缀（无路径分隔符且非 project_），回写为真实 WORKSPACE_DIR；并压平双重反斜杠 */

/** 删除 activeSession / sessionToChat 中 chat 与 session 通道不一致的脏数据 */
function scrubCrossChannelRouting(): void {
  let n = 0;
  for (const [sessionKey, chatKey] of [...sessionToChatMap.entries()]) {
    const chatChannel = parseChatKey(chatKey).channelId;
    const sessionChannel = parseChatKey(chatIdFromSessionKey(sessionKey)).channelId;
    if (chatChannel && sessionChannel && chatChannel !== sessionChannel) {
      sessionToChatMap.delete(sessionKey);
      n++;
    }
  }
  for (const [chatKey, sessionKey] of [...activeSessionMap.entries()]) {
    const chatChannel = parseChatKey(chatKey).channelId;
    const sessionChannel = parseChatKey(chatIdFromSessionKey(sessionKey)).channelId;
    if (chatChannel && sessionChannel && chatChannel !== sessionChannel) {
      activeSessionMap.delete(chatKey);
      explicitActiveChats.delete(chatKey);
      n++;
    }
  }
  if (n > 0) scheduleRoutingSave();
}

function scrubInvalidActiveSessions(): void {
  let n = 0;
  for (const [chatId, sk] of [...activeSessionMap.entries()]) {
    const idx = sk.indexOf("::");
    if (idx < 0) continue;
    const suffix = sk.slice(idx + 2);
    const normalized = normalizeSessionKey(sk);
    if (normalized !== sk) {
      activeSessionMap.set(chatId, normalized);
      sessionToChatMap.delete(sk);
      sessionToChatMap.set(normalized, chatId);
      n++;
      log("INFO", `[Routing] 纠正双重转义会话: ${sk} → ${normalized}`);
      continue;
    }
    if (!suffix || isSpecialSessionSuffix(suffix)) continue;
    const channelId = parseChatKey(chatId).channelId;
    if (/[\\/]/.test(suffix)) {
      // 任意合法路径可切：会话隔离靠 channelId 前缀，目录同路径不治愈
      continue;
    }
    // 非路径垃圾后缀：回落本通道目录，无则剥成裸 chat
    const primaryDir = channelDirById(channelId);
    const next = primaryDir ? `${chatId}::${primaryDir}` : chatId;
    activeSessionMap.set(chatId, next);
    sessionToChatMap.delete(sk);
    if (next !== chatId) sessionToChatMap.set(next, chatId);
    explicitActiveChats.delete(chatId);
    n++;
    log("INFO", `[Routing] 纠正非法会话后缀: ${sk} → ${next}`);
  }
  if (n > 0) scheduleRoutingSave();
}

function loadRoutingMaps(): void {
  try {
    const routingFile = routingFilePath();
    if (!APP_DATA_DIR || !fs.existsSync(routingFile)) return;
    const raw = JSON.parse(fs.readFileSync(routingFile, "utf-8")) as {
      messageSession?: Record<string, string>; activeSession?: Record<string, string>; sessionToChat?: Record<string, string>; chatType?: Record<string, string>; explicitActive?: string[];
    };
    for (const [k, v] of Object.entries(raw.messageSession ?? {})) messageSessionMap.set(k, v);
    for (const [k, v] of Object.entries(raw.activeSession ?? {})) activeSessionMap.set(k, v);
    for (const [k, v] of Object.entries(raw.sessionToChat ?? {})) sessionToChatMap.set(k, v);
    for (const k of raw.explicitActive ?? []) explicitActiveChats.add(k);
    for (const [k, v] of Object.entries(raw.chatType ?? {})) {
      if (v === "p2p" || v === "group") chatTypeByChatKey.set(k, v);
    }
    scrubInvalidActiveSessions();
    scrubCrossChannelRouting();
    log("INFO", `[Routing] 路由映射已恢复: msg=${messageSessionMap.size}, active=${activeSessionMap.size}, chat=${sessionToChatMap.size}, chatType=${chatTypeByChatKey.size}, explicit=${explicitActiveChats.size}`);
  } catch (e: any) { log("WARN", `[Routing] 路由映射恢复失败: ${e?.message ?? e}`); }
}

function writeRoutingFile(): void {
  try {
    const data = {
      messageSession: Object.fromEntries(messageSessionMap),
      activeSession: Object.fromEntries(activeSessionMap),
      sessionToChat: Object.fromEntries(sessionToChatMap),
      chatType: Object.fromEntries(chatTypeByChatKey),
      explicitActive: [...explicitActiveChats],
    };
    const routingFile = routingFilePath();
    fs.mkdirSync(path.dirname(routingFile), { recursive: true });
    fs.writeFileSync(routingFile + ".tmp", JSON.stringify(data));
    fs.renameSync(routingFile + ".tmp", routingFile);
  } catch { /* ignore */ }
}

function scheduleRoutingSave(): void {
  if (!APP_DATA_DIR || routingSaveTimer) return;
  routingSaveTimer = setTimeout(() => {
    routingSaveTimer = null;
    writeRoutingFile();
  }, 1000);
  routingSaveTimer.unref?.();
}

/** 立即落盘并取消待写的防抖：Electron 侧读的是磁盘上的 routing.json，删会话后必须马上生效 */
function flushRoutingSave(): void {
  if (!APP_DATA_DIR) return;
  if (routingSaveTimer) {
    clearTimeout(routingSaveTimer);
    routingSaveTimer = null;
  }
  writeRoutingFile();
}

function routingKeyMatches(sessionKey: string, stored: string): boolean {
  const norm = normalizeSessionKey(sessionKey) || sessionKey;
  const sn = normalizeSessionKey(stored) || stored;
  return stored === sessionKey || sn === norm;
}

/** UI 删会话后清路由残留，避免旧 messageId→session 再次 touch 队列目录 */
function purgeSessionFromRouting(sessionKey: string): void {
  const norm = normalizeSessionKey(sessionKey) || sessionKey;
  if (!norm) return;
  let changed = false;
  for (const [mid, sk] of [...messageSessionMap.entries()]) {
    if (routingKeyMatches(norm, sk)) {
      messageSessionMap.delete(mid);
      changed = true;
    }
  }
  if (sessionToChatMap.delete(norm)) changed = true;
  if (norm !== sessionKey && sessionToChatMap.delete(sessionKey)) changed = true;
  for (const [chatId, sk] of [...activeSessionMap.entries()]) {
    if (routingKeyMatches(norm, sk)) {
      activeSessionMap.delete(chatId);
      explicitActiveChats.delete(chatId);
      changed = true;
    }
  }
  // 不能走 1s 防抖：删除返回后界面马上刷新会话树，那时磁盘上的路由还登记着已删会话，它会以「新会话」的样子多留几秒
  if (changed) flushRoutingSave();
}

// ── 完成确认 ────────────────────────────────────────────
// 这一批消息处理完的两个信号都走这里：Agent 挂阻塞 poll（声明手头活全部干完），或 worker 回合结束后调 /api/confirm-claimed
// （回合结束就退出的 worker 不会再挂 poll）。确认删除全部 .claimed 并打 DONE，文件即状态，daemon 重启不丢；
// 这一批处理完 = 一轮结束，这一轮问的题已选完的答案此时才交给 Agent。
// （模型违规「没回复就挂 poll」时会误确认一次——代价是漏答可追问，远优于守卫机制带来的复杂度与吞消息风险）
function confirmSessionDone(sessionKey: string): number {
  const done = confirmClaimedMessages(undefined, sessionKey);
  const ids = done.filter((mid) => mid && !mid.startsWith("internal_"));
  if (done.length > 0) broadcastQueueEvent(sessionKey);
  if (ids.length > 0) {
    addReactionToMessages(ids, sessionKey, "DONE");
    log("INFO", `完成确认: 删除 ${done.length} 条队列消息, DONE 表情 ${ids.length} 条, session=${sessionKey}`);
  }
  onTaskSessionConfirmed(sessionKey, done);
  endQuestionRound(sessionKey);
  return done.length;
}

/**
 * 这一轮结束了：这一轮问的题此后都算已结束，选完的答案此时交给 Agent。
 * 触发有两个：这一批消息处理完（confirmSessionDone），用户叫停（/turn-stopped，叫停流程已经丢了已投递的消息，这里不碰队列）。
 */
function endQuestionRound(sessionKey: string): void {
  questionRounds.end(sessionKey);
  // 还在原地等答案的提问调用作废：这一轮都结束了，它们要么早被消费，要么答案走下面这条原来的消息路径
  questionWaits.cancel(sessionKey);
  deliverReadyQuestionAnswers(sessionKey);
}

// ── Agent-Poll 生命周期追踪 ─────────────────────────────────
const activePollConnections = new Map<string, Set<http.ServerResponse>>();

function registerPollConn(sessionKey: string, res: http.ServerResponse): void {
  let set = activePollConnections.get(sessionKey);
  if (!set) { set = new Set(); activePollConnections.set(sessionKey, set); }
  set.add(res);
}

function unregisterPollConn(sessionKey: string, res: http.ServerResponse): void {
  const set = activePollConnections.get(sessionKey);
  if (set) { set.delete(res); if (set.size === 0) activePollConnections.delete(sessionKey); }
}

/** 销毁会话残留的旧 Poll 长连接。消息领取即消费，无 hold 状态需要回滚 */
function terminateSession(sessionKey: string): void {
  const conns = activePollConnections.get(sessionKey);
  if (conns?.size) {
    log("INFO", `终止会话Poll连接: session=${sessionKey} count=${conns.size}`);
    for (const r of conns) { try { r.destroy(); } catch {} }
    activePollConnections.delete(sessionKey);
  }
  // sessionAgentRuntime 随 session-launched 登记、跨 poll 连接存活；此处勿删（否则 LLM 流式卡 finish 认不出 runtime → 不 touch → 黑洞重投）
}

function terminateSessionsByChat(chatId: string): void {
  for (const key of [...activePollConnections.keys()]) {
    if (key.startsWith(chatId + "::") || key === chatId) terminateSession(key);
  }
}

function setActiveSession(chatId: string, sessionKey: string, explicit = false): boolean {
  const normalized = normalizeSessionKey(sessionKey) || sessionKey;
  const chatNorm = normalizeSessionKey(chatId) || chatId;
  const chatChannel = parseChatKey(chatId).channelId;
  const sessionChannel = parseChatKey(chatIdFromSessionKey(normalized)).channelId;
  if (chatChannel && sessionChannel && chatChannel !== sessionChannel) {
    log("WARN", `[Routing] 拒绝跨通道 active 绑定: chat=${chatId} session=${normalized}`);
    return false;
  }
  // 带 chat 前缀的会话（chatKey::…）必须属于该 chat，禁止 A 群绑到 B 群项目会话
  if (normalized.includes("::")) {
    const sessionChat = chatIdFromSessionKey(normalized);
    const sameKey = normalized === chatNorm || normalized.startsWith(`${chatNorm}::`);
    const sameRaw = !!sessionChat && parseChatKey(sessionChat).chatId === parseChatKey(chatId).chatId;
    if (!sameKey && !sameRaw) {
      log("WARN", `[Routing] 拒绝跨会话 active 绑定: chat=${chatId} session=${normalized}`);
      return false;
    }
  }
  activeSessionMap.set(chatId, normalized);
  sessionToChatMap.set(normalized, chatId);
  if (explicit) explicitActiveChats.add(chatId); else explicitActiveChats.delete(chatId);
  scheduleRoutingSave();
  log("INFO", `会话路由更新: ${chatId} → ${normalized}${explicit ? " (显式)" : ""}`);
  return true;
}

function resolveRawChatId(sessionKey?: string): string | undefined {
  if (!sessionKey) return undefined;
  const mapped = sessionToChatMap.get(sessionKey);
  if (mapped) {
    const mapChannel = parseChatKey(mapped).channelId;
    const selfChannel = parseChatKey(chatIdFromSessionKey(sessionKey)).channelId;
    if (mapChannel && selfChannel && mapChannel !== selfChannel) {
      return chatIdFromSessionKey(sessionKey);
    }
    return mapped;
  }
  return chatIdFromSessionKey(sessionKey);
}

function extractWorkspaceDir(sessionKey?: string): string | undefined {
  if (!sessionKey) return undefined;
  const idx = sessionKey.indexOf("::");
  if (idx < 0) return undefined;
  const wsDir = sessionKey.slice(idx + 2);
  // 仅路径形态的后缀才是工作目录（排除 project_ 等非路径会话后缀）
  if (!wsDir || !/[\\/]/.test(wsDir)) return undefined;
  return wsDir;
}

/** 工作目录去重键：规范化 + 去尾部分隔符 + 小写，避免同目录被计成两个 */
function workspaceDirKey(ws: string): string {
  return path.normalize(ws.trim()).replace(/[\\/]+$/, "").toLowerCase();
}

/** 该聊天下已知工作目录（poll 连接 + 近 30 分钟有回复的会话） */
function listChatWorkspaceDirs(chatKey: string): string[] {
  const prefix = chatKey + "::";
  const dirs = new Map<string, string>(); // norm -> original
  const consider = (sk: string) => {
    if (!(sk === chatKey || sk.startsWith(prefix))) return;
    const ws = extractWorkspaceDir(sk);
    if (!ws) return;
    const norm = workspaceDirKey(ws);
    if (!dirs.has(norm)) dirs.set(norm, ws);
  };
  for (const k of activePollConnections.keys()) consider(k);
  const now = Date.now();
  for (const [k, t] of sessionLastReplyAt) {
    if (now - t < 30 * 60_000) consider(k);
  }
  return [...dirs.values()];
}

function extractWorkspaceTitle(sessionKey?: string, peers?: string[]): string | undefined {
  const wsDir = extractWorkspaceDir(sessionKey);
  if (!wsDir) return undefined;
  return disambiguatePathLabel(wsDir, peers ?? [wsDir]);
}

/** 该聊天下活跃「工作目录」数（挂起 poll + 近 30 分钟有回复；按规范化路径去重，同目录多会话不计多） */
function chatActiveSessionCount(chatKey: string): number {
  const prefix = chatKey + "::";
  const dirs = new Set<string>();
  const add = (sk: string) => {
    if (!sk.startsWith(prefix)) return;
    const ws = extractWorkspaceDir(sk);
    if (!ws) return;
    dirs.add(workspaceDirKey(ws));
  };
  for (const k of activePollConnections.keys()) add(k);
  const now = Date.now();
  for (const [k, t] of sessionLastReplyAt) {
    if (now - t < 30 * 60_000) add(k);
  }
  return dirs.size;
}


/** 按 chatKey / 裸 chatId 查当前活跃会话（带工作区的完整 sessionKey） */
function lookupActiveSessionKey(chatRef?: string): string | undefined {
  if (!chatRef) return undefined;
  const direct = activeSessionMap.get(chatRef);
  if (direct) return direct;
  const { chatId: raw } = parseChatKey(chatRef);
  if (raw && raw !== chatRef) {
    const byRaw = activeSessionMap.get(raw);
    if (byRaw) return byRaw;
  }
  for (const [k, v] of activeSessionMap) {
    if (k === chatRef || k.endsWith("|" + chatRef)) return v;
    if (raw && (k === raw || k.endsWith("|" + raw))) return v;
  }
  return undefined;
}

/** 优先带 ::工作区 的 key，保证 title/配色稳定同一会话 */
function preferWorkspaceSessionKey(...keys: (string | undefined)[]): string | undefined {
  const hit = keys.find((k) => {
    if (!k) return false;
    const idx = k.indexOf("::");
    if (idx < 0) return false;
    const suffix = k.slice(idx + 2);
    if (!suffix) return false;
    // 项目/工作流会话身份同样明确，不能被"当前活跃会话"抢走标题与配色
    return isSpecialSessionSuffix(suffix) || /[\\/]/.test(suffix);
  });
  return hit || keys.find((k) => !!k);
}

/** 飞书里的「主用户私聊」：卡片头部（会话标题 / 任务标识）只在这里显示；群聊 / 非主用户 / 缺 chatId 一律不露 */
function isMainUserPrivateChat(ch: ResolvedChannel): ch is Extract<ResolvedChannel, { type: "feishu" }> & { chatId: string } {
  if (ch.type !== "feishu") return false;
  const { mainUserEnabled, mainUserChatId } = ch.rt.cfg;
  if (!mainUserEnabled || !mainUserChatId?.trim()) return false;
  return !!ch.chatId && ch.chatId === mainUserChatId.trim();
}

/** 仅主用户私聊显示会话标题（目录/项目 + 分支）；群聊/非主用户/缺 chatId 一律不露。
 * 主用户私聊只要认定身份，就尽量给出标题——否则飞书卡片无 header，看起来就像「没颜色」。 */
function resolveReplyTitle(ch: ResolvedChannel, sessionKey?: string): CardTitle | undefined {
  if (!isMainUserPrivateChat(ch)) return undefined;

  const chatKey = makeChatKey(ch.rt.cfg.id, ch.chatId);
  const sk = sessionKey
    || activeSessionMap.get(chatKey)
    || activeSessionMap.get(ch.chatId)
    || undefined;

  const pid = sk ? projectIdFromSessionKey(sk) : undefined;
  if (pid) {
    const p = getProject(pid);
    const card = buildSessionCardTitle({ sessionKey: sk, project: p });
    if (card) return card;
  }

  const fromSk = resolveWorkspaceFromSessionKey(sk);
  // 仅用会话自带目录展示，不回退全局（防 A 目录名出现在 B 的卡片上）
  const wsDir = (fromSk && fs.existsSync(fromSk) ? fromSk : undefined);
  if (wsDir) {
    const peers = listChatWorkspaceDirs(chatKey);
    return buildSessionCardTitle({
      sessionKey: sk,
      workspaceDir: wsDir,
      peers: peers.length ? peers : [wsDir],
    }) || { title: wsDir.split(/[\\/]/).filter(Boolean).pop() || wsDir };
  }
  return { title: "会话" };
}

/**
 * send_text / send_question 发到飞书的卡片头部：横幅标题。
 *  - 独立定时任务：任务自己的标识（⏰ 任务名），不借聊天当前的活跃会话。
 *    出站目标是聊天键、不带会话，借了就会把任务结果标成活跃会话发的（可能是某个项目，甚至是已归档的项目）。
 *  - 其余：会话键 > 消息所属会话 > 聊天当前的活跃会话（带工作区的优先，保证标题稳定在同一个会话上）。
 * 标题仍只在主用户私聊显示。
 * taskTitled：这条的横幅是任务自己的标识（⏰ 任务名）且会显示。发任务消息时据此决定正文里还要不要再写一遍任务名，见 resolveSendCardText。
 */
export function resolveSendCardHeader(
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  input: { sessionKey?: string; invokerSessionKey?: string; messageId?: string; tasks: ScheduledTask[] },
): { title: CardTitle | undefined; taskTitled: boolean } {
  const task = taskCardHeader({ sessionKey: input.sessionKey, invokerSessionKey: input.invokerSessionKey, tasks: input.tasks });
  if (task) {
    const shown = isMainUserPrivateChat(ch);
    return { title: shown ? task.title : undefined, taskTitled: shown };
  }
  const sk = preferWorkspaceSessionKey(
    input.sessionKey,
    input.messageId ? messageSessionMap.get(input.messageId) : undefined,
    ch.chatId ? lookupActiveSessionKey(makeChatKey(ch.rt.cfg.id, ch.chatId)) : undefined,
  );
  return { title: resolveReplyTitle(ch, sk || input.sessionKey), taskTitled: false };
}

/**
 * 任务消息在飞书里发哪份正文（formatTaskImMessage 的两份）：
 * 横幅已经是「⏰ 任务名」时用不带任务名的 titledText，不然正文第一行又写一遍；其余用带任务名的 text。
 * 含 @ 的消息发送端会降级成纯文本、没有横幅（LarkSender.formatForSend），这时任务名只能留在正文里。
 * 没带 titledText（不是任务消息、或老调用方）一律原样用 text。
 */
export function resolveSendCardText(header: { taskTitled: boolean }, text: string, titledText?: string): string {
  if (!header.taskTitled || typeof titledText !== "string" || !titledText.trim()) return text;
  if (LarkSender.containsAtTag(text)) return text;
  return titledText;
}

type ResolvedChannel =
  | { type: "wechat"; rt: ChannelRuntime; chatId: string }
  | { type: "app"; rt: ChannelRuntime; chatId: string }
  | { type: "feishu"; rt: ChannelRuntime; chatId?: string }
  | { type: "error"; message: string };

function resolveChannel(sessionKey?: string, opts?: { allowDefault?: boolean }): ResolvedChannel {
  const allowDefault = opts?.allowDefault !== false;
  const rawKey = resolveRawChatId(sessionKey);

  if (rawKey) {
    const { channelId, chatId } = parseChatKey(rawKey);
    if (channelId) {
      const rt = channels.get(channelId);
      if (rt) {
        if (rt.cfg.type === "app") return { type: "app", rt, chatId };
        if (rt.cfg.type === "wechat") {
          return rt.wechat?.isConnected()
            ? { type: "wechat", rt, chatId }
            : { type: "error", message: `微信通道「${rt.cfg.name}」未连接` };
        }
        if (rt.sender) return { type: "feishu", rt, chatId };
        return { type: "error", message: `飞书通道「${rt.cfg.name}」未连接` };
      }
    }
    // 旧格式（无通道前缀）：按 chatId 形态启发式匹配
    for (const rt of channels.values()) {
      if (rt.cfg.type === "wechat" && isWechatChatId(rawKey) && rt.wechat?.isConnected()) {
        return { type: "wechat", rt, chatId: rawKey };
      }
      if (rt.cfg.type === "feishu" && isFeishuChatId(rawKey) && rt.sender) {
        return { type: "feishu", rt, chatId: rawKey };
      }
    }
  }

  // 发送 API 禁止兜底到主用户（防 IDE 捏造 session_key 误发）
  if (!allowDefault) {
    return { type: "error", message: "无法解析 session_key 对应的通道，已拒绝兜底发送" };
  }

  // 兜底：第一个有默认私聊目标的已连接通道（仅内部非发送路径）
  for (const rt of channels.values()) {
    // 应用内对话只接受显式 session_key 路由，不参与兜底（防内部通知漏进本机对话）
    if (rt.cfg.type === "app") continue;
    const target = channelDefaultChatId(rt);
    if (!target || !isChannelConnected(rt)) continue;
    if (rt.cfg.type === "wechat") return { type: "wechat", rt, chatId: target };
    return { type: "feishu", rt, chatId: target };
  }
  for (const rt of channels.values()) {
    if (rt.cfg.type === "feishu" && rt.sender) return { type: "feishu", rt };
  }
  return { type: "error", message: "无可用消息通道" };
}

/** remember 写入决策（纯函数）：裸 id（task.id 等无通道前缀）已有真实映射时禁止自映射覆盖；无映射也不写自映射（自映射解析不出通道） */
export function resolveRememberedChatKey(sessionKey: string, existing: string | undefined): string | undefined {
  const chatKey = chatIdFromSessionKey(sessionKey);
  if (!chatKey) return undefined;
  if (existing === chatKey) return undefined;
  if (!parseChatKey(chatKey).channelId) return undefined;
  return chatKey;
}

/** 将 sessionKey 记入路由表（poll / 启动时调用），供 send 白名单校验 */
function rememberSessionKey(sessionKey: string): void {
  if (!sessionKey) return;
  const next = resolveRememberedChatKey(sessionKey, sessionToChatMap.get(sessionKey));
  if (next === undefined) return;
  sessionToChatMap.set(sessionKey, next);
  scheduleRoutingSave();
}

/** session_key 是否已被 daemon 登记（启动/入队/poll/路由时写入） */
function isKnownSessionKey(sessionKey: string): boolean {
  if (!sessionKey) return false;
  if (sessionToChatMap.has(sessionKey)) return true;
  for (const v of activeSessionMap.values()) { if (v === sessionKey) return true; }
  for (const v of messageSessionMap.values()) { if (v === sessionKey) return true; }
  if (activePollConnections.has(sessionKey)) return true;
  if (hasSessionQueueDir(sessionKey)) return true;
  const chatKey = chatIdFromSessionKey(sessionKey);
  const { channelId } = parseChatKey(chatKey);
  if (channelId && channels.has(channelId)) {
    if (sessionKey === chatKey) return true;
    const suffix = sessionKey.slice(chatKey.length + 2); // after "::"
    if (suffix.startsWith("project_")) return true;
  }
  return false;
}

const SEND_REJECT_HINT =
  "发送须由 Harness Agent 经 MCP 调用（系统注入路由），或提供已登记的路由键 / 可反查的 message_id；" +
  "Cursor IDE 直连 Daemon 时禁止调用 lk-harness 发送类 API。";

/**
 * 发送前校验：拒绝 IDE 误调 / 捏造 session_key。
 * - 两者皆空 → 拒
 * - 有 session_key → 必须在 daemon 已知记录中（或为已注册通道的 chatKey）
 * - 仅有 message_id → 必须能映射到已知会话（messageSessionMap / internalMsgChatMap）
 * 通过后不会再落入 resolveChannel 的「发给主用户」兜底。
 */
function rejectUnroutedSend(res: http.ServerResponse, api: string, sessionKey?: string, messageId?: string): boolean {
  const sk = sessionKey?.trim() || "";
  const mid = messageId?.trim() || "";

  if (!sk && !mid) {
    log("WARN", `[${api}] 已拒绝无 session_key/message_id 的发送请求（疑似 IDE 人工会话误调用）`);
    json(res, { ok: false, error: `缺少 session_key 与 message_id。${SEND_REJECT_HINT}` });
    return true;
  }

  if (sk) {
    // 旧版路由格式 / 明显捏造
    if (sk.startsWith("agent:") || /^agent:main:/.test(sk)) {
      log("WARN", `[${api}] 已拒绝旧版/捏造 session_key: ${sk.slice(0, 80)}`);
      json(res, { ok: false, error: `session_key 格式非法（疑似凭空捏造的旧版路由键）。${SEND_REJECT_HINT}` });
      return true;
    }
    if (!isKnownSessionKey(sk)) {
      log("WARN", `[${api}] 已拒绝未知 session_key: ${sk.slice(0, 120)}`);
      json(res, { ok: false, error: `session_key 不在系统记录中（未由 lk-harness 调度启动）。${SEND_REJECT_HINT}` });
      return true;
    }
    return false;
  }

  // 仅 message_id：必须能反查到已知会话，禁止裸 message_id 走主用户兜底
  if (mid.startsWith("internal_")) {
    if (internalMsgChatMap.has(mid)) return false;
  }
  if (messageSessionMap.has(mid)) return false;
  log("WARN", `[${api}] 已拒绝无法路由的 message_id（无 session_key）: ${mid.slice(0, 60)}`);
  json(res, { ok: false, error: `仅提供 message_id 时无法路由到已知会话，请同时传入 session_key。${SEND_REJECT_HINT}` });
  return true;
}

function trackMessageSession(messageId: string, sessionKey: string): void {
  if (!messageId || !sessionKey) return;
  if (messageSessionMap.size >= MSG_SESSION_MAP_MAX) {
    const oldest = messageSessionMap.keys().next().value;
    if (oldest) messageSessionMap.delete(oldest);
  }
  messageSessionMap.set(messageId, sessionKey);
  scheduleRoutingSave();
}

/** 已打过 Get 表情的消息——与路由映射解耦：映射在入队时即建立，表情只在首次投递时打 */
const reactedMessageIds = new Set<string>();

/**
 * 每个会话「这一轮在回应哪条用户消息」。流式卡片（Agent 的主回复）建卡时靠它以回复的方式发出，
 * 和发文件、发图片、问题卡一样遵守 shouldReplyToMessage（群聊回复，单聊直发）。
 */
const replyTargets = createReplyTargetTracker();

/** 应用内点选答案的投递消息 id 前缀：答案已经显示在问题卡上，投递时不再往聊天流补记录 */
const APP_ANSWER_ID_PREFIX = "internal_app_";

/** 记录消息归属会话，并返回首次投递（未打过表情）的 messageId，避免重投时重复打表情 */
function collectFreshAndTrack(messages: QueueMessage[], sessionKey: string): string[] {
  replyTargets.observeDelivery(normalizeSessionKey(sessionKey) || sessionKey, messages);
  questionRounds.setOwner(sessionKey, batchOwnerOf(messages));
  const fresh: string[] = [];
  for (const m of messages) {
    if (!m.messageId) continue;
    if (!reactedMessageIds.has(m.messageId)) {
      fresh.push(m.messageId);
      reactedMessageIds.add(m.messageId);
      if (reactedMessageIds.size > MSG_SESSION_MAP_MAX) {
        const oldest = reactedMessageIds.values().next().value;
        if (oldest) reactedMessageIds.delete(oldest);
      }
    }
    trackMessageSession(m.messageId, sessionKey);
  }
  // 应用内对话：投递给 Agent 的消息离开暂存区，进入聊天流；聊天流里还没有记录的（任务、项目步骤等）补一条。
  // 点选答案不补：它已经显示在问题卡上
  if (appChannelOfSession(sessionKey)) {
    appChat.markDelivered(sessionKey, messages.map((m) => m.messageId).filter(Boolean));
    appChat.recordDelivered(sessionKey, messages.filter((m) => m.messageId && !m.messageId.startsWith(APP_ANSWER_ID_PREFIX)));
  }
  return fresh;
}

function hasUserDeliverableMessages(messages: QueueMessage[]): boolean {
  return messages.some((m) => !!m.messageId);
}

/**
 * 阻塞 poll 最长挂起：到点以 reason=timeout 空返回，宿主 Session Worker 续挂。
 * 时长取自协议常量（必须小于宿主请求库的 300 秒默认上限，见 poll-protocol.ts）；
 * 环境变量只给端到端测试缩短用，让「到点续挂」几百毫秒内跑完，生产不设。
 */
const pollBlockTimeoutMs = Number(process.env.LARK_POLL_BLOCK_TIMEOUT_MS) || POLL_BLOCK_TIMEOUT_MS;

/** 排查 poll 投递：把投递给宿主 Session Worker 的消息摘要写入 daemon.log */
function logPollDelivery(
  sessionKey: string,
  opts: { blocking: boolean; reason: PollPhaseReason; messages: QueueMessage[]; keepAlive?: boolean },
): void {
  const preview = opts.messages.map((m, i) => {
    const id = m.messageId || "(sys)"
    const t = (m.text ?? "").replace(/\s+/g, " ").trim()
    const snip = t.length > 160 ? `${t.slice(0, 160)}…` : t
    return `#${i} id=${id} "${snip}"`
  }).join(" | ")
  log("DEBUG", `[Poll→Worker] reason=${opts.reason} blocking=${opts.blocking} session=${sessionKey} keepAlive=${opts.keepAlive} count=${opts.messages.length}${preview ? ` | ${preview}` : ""}`)
}

/**
 * poll 响应收口：日志 + SSE poll-phase end + HTTP 响应一处写完，三者不会漏改或错序。
 * reason 为 end / timeout 时是空返回，HTTP 体带 reason 供宿主 worker 决定退出还是续挂；其余带消息返回。
 * 响应里没有写给模型看的文案：Agent 本身不 poll（协议里没有 poll），读响应的只有宿主 worker。
 */
function respondPoll(
  res: http.ServerResponse,
  sessionKey: string,
  opts: { blocking: boolean; reason: PollPhaseReason; keepAlive: boolean; messages?: QueueMessage[] },
): void {
  const messages = opts.messages ?? [];
  // timeout 是常驻会话每几分钟一次的心跳，不逐次写日志（否则每个会话每几分钟一条，成了新的刷屏）
  if (opts.reason !== "timeout") logPollDelivery(sessionKey, { ...opts, messages });
  broadcastPollPhaseEvent(sessionKey, "end", {
    blocking: opts.blocking,
    reason: opts.reason,
    messageIds: messages.map((m) => m.messageId).filter((id): id is string => !!id),
  });
  json(res, isPollStopReason(opts.reason)
    ? { messages: [], reason: opts.reason }
    : { messages: sanitizePollMessages(messages) });
}

/** 阻塞路径：有用户消息就 seal（含重投），保证新回合 bornAt 晚于 sealAt */
async function sealOnUserDelivery(sessionKey: string, messages: QueueMessage[]): Promise<void> {
  if (!hasUserDeliverableMessages(messages)) return;
  await sealActiveStreamCardOnDelivery(sessionKey);
}

function addReactionToMessages(messageIds: string[], sessionKey: string, emojiType = "Get"): void {
  const ch = resolveChannel(sessionKey, { allowDefault: false });
  if (ch.type !== "feishu" || !ch.rt.sender) return;
  const sender = ch.rt.sender;
  for (const mid of messageIds) {
    // internal_（卡片点击等）不是飞书 message_id，调 reaction API 会 400
    if (!mid || mid.startsWith("internal_")) continue;
    sender.addReaction(mid, emojiType).catch(() => {});
  }
}

// 回复不删除消息：消息保持 .claimed「处理中」，Agent 挂阻塞 poll 时隐式确认删除。

function resolveRoutingKey(chatId?: string, replyMessageId?: string): { sessionKey?: string; viaReply: boolean } {
  if (replyMessageId) {
    const sk = messageSessionMap.get(replyMessageId);
    if (sk) {
      // 同一条消息（message_id 全局唯一）可能被多个通道分别接收（bot 协作 reply 链）。
      // messageId 映射仅在通道一致时生效，否则会把 A 通道的消息错投进 B 通道的会话。
      const skChannel = channelIdFromSessionKey(sk);
      const msgChannel = chatId ? parseChatKey(chatId).channelId : undefined;
      if (!skChannel || !msgChannel || skChannel === msgChannel) {
        log("INFO", `路由命中 messageId 映射: ${replyMessageId} → ${sk}`);
        return { sessionKey: sk, viaReply: true };
      }
      log("INFO", `messageId 映射跨通道(${skChannel}→${msgChannel})，忽略: ${replyMessageId}`);
    }
  }
  if (!chatId) return { sessionKey: undefined, viaReply: false };
  return { sessionKey: activeSessionMap.get(chatId) ?? chatId, viaReply: false };
}

// ── 文件队列 ─────────────────────────────────────────────

function initQueue(): void {
  const dir = initFileQueue();
  log("INFO", `共享文件队列: ${dir}`);
  // 队列里冒出「已经处理过的消息」的文件：只可能是别的进程写进来的（比如没退干净的旧 daemon），留一条日志方便认出它
  setDuplicateDropLogger((id) => log("WARN", `丢弃重复投递的队列文件（该消息此前已处理过）: id=${id}；若反复出现，说明还有别的 daemon 进程在往同一个队列目录写`));
  cleanupStaleMessages();
  // 周期清理：.tmp 孤儿 + 超 72h 未确认的 .claimed（死会话兜底）
  setInterval(() => cleanupStaleMessages(), 6 * 60 * 60 * 1000).unref();
}

/** 媒体缓存清理：启动清一次 + 每 6 小时清一次，删除 24 小时前的旧文件 */
function startMediaCacheCleanup(): void {
  const MAX_AGE_MS = 24 * 60 * 60 * 1000;
  const sweep = () => {
    const n = cleanupMediaCache(MAX_AGE_MS);
    if (n > 0) log("INFO", `媒体缓存已清理 ${n} 个过期文件`);
  };
  sweep();
  setInterval(sweep, 6 * 60 * 60 * 1000).unref();
}

function pushMessage(content: string, messageId?: string, chatId?: string, chatType?: string, senderOpenId?: string, replyMessageId?: string, meta?: QueueMessageMeta): void {
  if (!content?.trim()) {
    // 群里引用旧消息补 @（正文剥掉 @ 后为空）：实质内容在引用里，不能丢
    if (meta?.quoted_message?.text?.trim()) {
      content = "（用户仅 @ 了你，正文为空；请处理他引用的那条消息）";
    } else {
      log("WARN", `丢弃空消息 (messageId=${messageId})`);
      return;
    }
  }
  const resolved = resolveRoutingKey(chatId, replyMessageId);
  let routedId = resolved.sessionKey;
  // 非回复消息的 p2p 路由规则:一律投递到当前主工作目录会话(引用回复才跟随原会话)。
  // 显式切换(/c 等)或特殊会话(裸 temp_/task_，或 ::project_)时尊重 active 指针。
  // 注意：展示标签误写入的非路径后缀(如 cp-scheduling·workspace)必须纠正，不能当特殊会话。
  if (!resolved.viaReply && chatId && chatType === "p2p") {
    const idx = routedId ? routedId.indexOf("::") : -1;
    const suffix = routedId && idx >= 0 ? routedId.slice(idx + 2) : "";
    const isExplicitSession = !!routedId && routedId !== chatId && (
      explicitActiveChats.has(chatId) || idx < 0 || isSpecialSessionSuffix(suffix)
    );
    if (!isExplicitSession) {
      const { channelId } = parseChatKey(chatId);
      const rt = channelId ? channels.get(channelId) : undefined;
      const wsDir = rt ? channelWorkspaceDir(rt) : WORKSPACE_DIR;
      if (wsDir && /[\\/]/.test(wsDir)) {
        const mainSessionKey = normalizeSessionKey(`${chatId}::${wsDir}`) || `${chatId}::${wsDir}`;
        if (routedId !== mainSessionKey) {
          setActiveSession(chatId, mainSessionKey);
          routedId = mainSessionKey;
        }
      }
    }
  }
  // 项目专属群：命中项目接入的某个群的消息强制路由到该群自己的项目会话（无视 active 指针，永不串台；
  // 每次都按群查，所以 daemon 重启后路由映射丢了也不会落进裸 chatKey 幽灵会话）
  if (!resolved.viaReply && chatId && chatType === "group") {
    const grp = findProjectByGroupChat(chatId);
    const grpSessionKey = grp ? projectSessionKeyFor(grp, chatId) : undefined;
    if (grpSessionKey && routedId !== grpSessionKey) {
      setActiveSession(chatId, grpSessionKey, true);
      routedId = grpSessionKey;
    }
  }
  if (chatId && chatType) rememberChatType(chatId, chatType);
  const fullMeta: QueueMessageMeta = { ...(meta || {}) };
  if (chatId) fullMeta.chatId = chatId;
  if (chatType) fullMeta.chatType = chatType;
  if (senderOpenId) fullMeta.senderOpenId = senderOpenId;
  // 用户直接打字（非卡片点击）：他没选完的题由这段文字代替。已选的答案和被关掉的题先于这条消息汇总交给 Agent（只涉及那一轮已结束的卡）
  const typedSessionKey = messageId && !messageId.startsWith("internal_") ? routedId : undefined;
  // 只替他自己的题作答：群里别人的题不碰（题的归属人是他，或他是管理员才算）
  const typedForOwner: OwnerFilter = (owner) => mayAnswerQuestion(owner, senderOpenId, isMainUserSender(chatId, senderOpenId));
  if (typedSessionKey) releaseEndedCardAnswers(typedSessionKey, typedForOwner);
  const written = pushToFileQueue(content, messageId, `daemon-${process.pid}`, routedId, false, Object.keys(fullMeta).length > 0 ? fullMeta : undefined);
  if (written) {
    // 入队即建立 messageId→会话映射：回复一条尚未被 Agent 领取的消息也能正确路由
    if (messageId && routedId) trackMessageSession(messageId, routedId);
    // 把那一轮已结束、没选的题关掉；不 seal 活流式卡（干活中插话不拆卡，换回合由 blocking poll 投递负责）
    if (typedSessionKey) {
      void expireOpenCardQuestionsForSession(typedSessionKey, "问题已关闭", typedForOwner);
      // Agent 正原地等答案（阻塞式提问）：他的话代替没选的题，已选的答案和被关掉的题现在就回给那次调用，新消息排在后面等下一轮
      questionWaits.notifyTyped(typedSessionKey, typedForOwner);
    }
    const preview = content.length > 200 ? `${content.slice(0, 200)} …(+${content.length - 200} chars)` : content;
    log("INFO", `消息已写入共享队列: ${JSON.stringify(preview)} (id=${messageId ?? "none"}, chat=${chatId ?? "none"}${routedId !== chatId ? ` → routed=${routedId}` : ""}${replyMessageId ? `, reply=${replyMessageId}` : ""})`);
    broadcastQueueEvent(routedId);
  } else if (isMessageHandled(messageId)) {
    log("INFO", `消息已跳过（此前已处理过，飞书重推）: id=${messageId}`);
  } else {
    log("INFO", `消息已跳过（重复或写入失败）: id=${messageId ?? "none"}`);
  }
}

function clearFileQueue(): number {
  const count = clearAllQueueMessages();
  log("INFO", `队列已清空: ${count} 条消息`);
  return count;
}

// ── 飞书 WebSocket 长连接（每通道一条）───────────────────

const FEISHU_WS_WATCHDOG_MS = 60_000;

function startFeishuWsWatchdog(): void {
  setInterval(() => {
    for (const rt of channels.values()) {
      if (rt.cfg.type !== "feishu" || !rt.sender) continue;
      const st = rt.sender.getWsConnectionStatus();
      if (!st) continue;
      if (st.state === "connected") {
        if (!rt.feishuConnected) {
          rt.feishuConnected = true;
          log("INFO", `[${rt.cfg.name}] WebSocket 状态恢复: connected`);
        }
      } else if (st.state === "reconnecting" || st.state === "failed") {
        if (rt.feishuConnected) {
          rt.feishuConnected = false;
          log("WARN", `[${rt.cfg.name}] WebSocket 状态异常: ${st.state} (attempts=${st.reconnectAttempts})`);
        }
      }
    }
  }, FEISHU_WS_WATCHDOG_MS).unref();
}

const BOT_IDENTITY_RETRY_BASE_MS = 5_000;
const BOT_IDENTITY_RETRY_MAX_MS = 60_000;
const BOT_IDENTITY_DROP_WARN_INTERVAL_MS = 60_000;

/** 拉取机器人身份（open_id / 名称）。失败则排退避重试，直到成功或通道停用。 */
async function fetchBotIdentity(rt: ChannelRuntime): Promise<boolean> {
  try {
    const botInfo = await rt.client!.request({ method: "GET", url: "/open-apis/bot/v3/info" }) as any;
    const openId = botInfo?.bot?.open_id;
    if (!openId) throw new Error("bot/v3/info 响应缺少 open_id");
    rt.botOpenId = openId;
    rt.botName = botInfo.bot.app_name || rt.cfg.name;
    rt.botIdentityFailures = 0;
    log("INFO", `[${rt.cfg.name}] 机器人 open_id: ${rt.botOpenId} (${rt.botName})`);
    return true;
  } catch (e: any) {
    rt.botIdentityFailures = (rt.botIdentityFailures ?? 0) + 1;
    log("WARN", `[${rt.cfg.name}] 获取机器人信息失败(第 ${rt.botIdentityFailures} 次): ${e?.message ?? e}`);
    scheduleBotIdentityRetry(rt);
    return false;
  }
}

function scheduleBotIdentityRetry(rt: ChannelRuntime): void {
  if (rt.botIdentityRetryTimer || channels.get(rt.cfg.id) !== rt) return;
  const failures = rt.botIdentityFailures ?? 1;
  const delay = Math.min(BOT_IDENTITY_RETRY_BASE_MS * 2 ** (failures - 1), BOT_IDENTITY_RETRY_MAX_MS);
  rt.botIdentityRetryTimer = setTimeout(() => {
    rt.botIdentityRetryTimer = undefined;
    void ensureBotIdentity(rt);
  }, delay);
  rt.botIdentityRetryTimer.unref();
}

/** 保证机器人身份已知；已知则立即返回，进行中则复用同一次请求。 */
function ensureBotIdentity(rt: ChannelRuntime): Promise<boolean> {
  if (rt.botOpenId) return Promise.resolve(true);
  if (!rt.botIdentityPending) {
    rt.botIdentityPending = fetchBotIdentity(rt).finally(() => { rt.botIdentityPending = undefined; });
  }
  return rt.botIdentityPending;
}

function warnDroppedForUnknownBotIdentity(rt: ChannelRuntime, chatId: string): void {
  const now = Date.now();
  if (now - (rt.botIdentityDropWarnedAt ?? 0) < BOT_IDENTITY_DROP_WARN_INTERVAL_MS) return;
  rt.botIdentityDropWarnedAt = now;
  log("WARN", `[${rt.cfg.name}] 机器人身份未知，群消息已丢弃 chat=${chatId}（后台持续重试获取身份）`);
}

function isBotMentioned(rt: ChannelRuntime, ev: LarkMessageEvent): boolean {
  if (!rt.botOpenId) return false;
  return ev.mentions.some((m) => m.id === rt.botOpenId); // @所有人不算点名机器人
}

function sanitizePollMessages(messages: QueueMessage[]): QueueMessage[] {
  return messages.map((m) => {
    if (!m.meta) return m;
    const meta = { ...m.meta } as Record<string, unknown>;
    delete meta.botOpenId;
    delete meta.botName;
    delete meta.botRoster;
    const cleaned = Object.fromEntries(Object.entries(meta).filter(([, v]) => v !== undefined));
    return { ...m, meta: Object.keys(cleaned).length ? cleaned as QueueMessage["meta"] : undefined };
  });
}

async function stopChannelRuntime(channelId: string): Promise<boolean> {
  const rt = channels.get(channelId);
  if (!rt) return false;
  const name = rt.cfg.name;
  if (rt.cfg.type === "feishu") {
    clearTimeout(rt.botIdentityRetryTimer);
    rt.botIdentityRetryTimer = undefined;
    rt.sender?.closeConnection(true);
    rt.feishuConnected = false;
  } else if (rt.wechat) {
    await rt.wechat.stop();
  }
  channels.delete(channelId);
  channelRuntimeFlags.delete(channelId);
  log("INFO", `[${name}] 通道已停用`);
  return true;
}

async function startChannelRuntime(cfg: DaemonChannelConfig): Promise<void> {
  if (channels.has(cfg.id)) await stopChannelRuntime(cfg.id);
  const rt: ChannelRuntime = { cfg, lastP2pChatId: null, bindArmed: false };
  channels.set(cfg.id, rt);
  channelRuntimeFlags.set(cfg.id, { ...cfg });
  if (cfg.type === "feishu") {
    await startFeishuChannel(rt);
  } else if (cfg.type === "wechat") {
    loadWechatState(rt);
    rt.wechat = initWeChatChannel(rt);
    await rt.wechat.start(cfg.wechatToken ?? "", cfg.wechatAccountId);
  } else {
    rememberChatType(makeChatKey(cfg.id, APP_CHANNEL_CHAT_ID), "p2p");
  }
  log("INFO", `[${cfg.name}] 通道已启用`);
}

/** 通讯录里一个人的姓名；查不到返回 undefined，原因打 WARN。open_id 是应用维度的，只能用签发它的应用查 */
async function lookupContactName(client: NonNullable<ChannelRuntime["client"]>, channelName: string, openId: string): Promise<string | undefined> {
  const hint = "（需 contact:contact.base:readonly 且用户在应用通讯录可见范围内；外部用户无法解析，将以“通道名·访客”展示）";
  try {
    const r: any = await client.contact.user.get({
      path: { user_id: openId },
      params: { user_id_type: "open_id" },
    });
    const user = r?.data?.user ?? r?.user;
    const name = user?.name || user?.nickname || user?.en_name;
    if (name) return name;
    // code=0 仅表示接口通了，不等于拿到姓名（可见范围外常返回空 user）
    const code = r?.code ?? "?";
    const msg = r?.msg ?? "返回为空";
    const detail = user
      ? `code=${code} ${msg}，user 无 name/nickname/en_name`
      : `code=${code} ${msg}，data.user 为空（多半不在通讯录可见范围）`;
    log("WARN", `用户名解析失败 ${openId}@${channelName}: ${detail}${hint}`);
  } catch (e: any) {
    const msg = e?.response?.data?.msg ?? e?.message ?? String(e);
    log("WARN", `用户名解析失败 ${openId}@${channelName}: ${msg}${hint}`);
  }
  return undefined;
}

/**
 * 群信息（项目群会话第一轮给 AI 的名单）：群名、成员、机器人自己、主用户。
 * 群成员接口不返回机器人，单独带上；主用户只在通道开着主用户时才有。
 */
export async function loadGroupInfo(rt: ChannelRuntime | undefined, chatId: string): Promise<GroupInfoReply> {
  if (!rt?.client || !rt.sender) return { ok: false, error: "通道没连上，或不是飞书通道" };
  const names = await rt.sender.fetchChatMemberNames(chatId);
  if (!names) return { ok: false, error: "拉取群成员失败（需开通读取群成员的权限，且机器人在群里）" };
  let name: string | undefined;
  try {
    const r: any = await rt.client.im.chat.get({ path: { chat_id: chatId } });
    name = r?.data?.name || r?.data?.chat?.name;
  } catch { /* 群名只是锦上添花 */ }
  const mainUser = rt.cfg.mainUserEnabled ? rt.cfg.mainUserOpenId?.trim() : undefined;
  return {
    ok: true,
    ...(name ? { name } : {}),
    members: Object.entries(names).map(([id, memberName]) => ({ id, name: memberName })),
    ...(rt.botOpenId ? { bot: { id: rt.botOpenId, ...(rt.botName ? { name: rt.botName } : {}) } } : {}),
    ...(mainUser ? { mainUser } : {}),
  };
}

export async function startFeishuChannel(rt: ChannelRuntime): Promise<void> {
  const { appId, appSecret } = rt.cfg;
  if (!appId || !appSecret) { log("ERROR", `[${rt.cfg.name}] 飞书凭据未配置`); return; }

  rt.client = createLarkClient(appId, appSecret);
  rt.sender = new LarkSender({
    client: rt.client,
    chatId: rt.cfg.mainUserEnabled ? rt.cfg.mainUserChatId : "",
    messagePrefix: MESSAGE_PREFIX,
    log: (level: string, ...args: unknown[]) => log(level, `[${rt.cfg.name}]`, ...args),
  });
  wireReplyTargetRecalled(rt);

  await ensureBotIdentity(rt);

  const sender = rt.sender;
  const client = rt.client;
  const senderNames = createSenderNameResolver({
    groupMembers: (chatId) => sender.fetchChatMemberNames(chatId),
    contact: (openId) => lookupContactName(client, rt.cfg.name, openId),
  });
  rt.senderNames = senderNames;
  const wsLifecycle = {
    onReady: () => { rt.feishuConnected = true; },
    onReconnecting: () => { rt.feishuConnected = false; },
    onReconnected: () => { rt.feishuConnected = true; void ensureBotIdentity(rt); },
    onDisconnected: () => { rt.feishuConnected = false; },
    onError: () => { rt.feishuConnected = false; },
  };
  const onMessage = (ev: LarkMessageEvent): void => {
    rt.feishuConnected = true;
    const { text, messageId, chatId, chatType, messageType, rawContent, senderOpenId, parentId } = ev;
    const chatKey = makeChatKey(rt.cfg.id, chatId);

    if (chatType === "p2p" && chatId) {
      rt.lastP2pChatId = chatId;
      if (chatId === rt.cfg.mainUserChatId) fillMainUserOpenId(rt, senderOpenId);
      if (rt.bindArmed) {
        completeBind(rt, chatId, messageId, senderOpenId);
        return;
      }
      if (!sender.chatId) {
        sender.chatId = chatId;
        log("INFO", `[${rt.cfg.name}] 自动绑定默认 chat_id: ${chatId}`);
      }
    }

    if (chatType === "group" && !isBotMentioned(rt, ev)) {
      return;
    }

    // 两份文本：cleanText 剥掉 @ 自己——指令识别（含 p2p 里 @_user_1 /p 这种）、建项草稿、日志、判空都用它，
    // 否则 isCommand 认不出「@机器人 /p use xxx」；agentText 给 Agent 看，群聊里保留 @ 自己，
    // 让它知道这条消息点名了谁、其中有没有自己（只 @ 了机器人、正文为空时仍是空串，交给 pushMessage 的兜底）。
    // 图文混排的 @ 在解析后是带用户 id 的 at 标签（纯文本是 @_user_N 占位符），先 bindCardAtTags 按 id 对回占位符。
    const { command: cleanText, agent: agentText } = resolveInboundTexts(bindCardAtTags(text, ev.mentions), ev.mentions, rt.botOpenId, chatType);

    // 入口准入：其他人私聊 / 群聊没开放的，这里直接丢掉（不入队、不起 Agent）。
    // 例外：主用户在还没开通的群里发 /group，那是开通这个群的唯一入口。
    const admission = inboundAccessGate(rt, chatType, chatId);
    if (!admission.ok) {
      const isGroupAdmin = chatType !== "p2p" && messageType === "text"
        && isGroupAdminCommand(cleanText) && isMainUserSender(chatKey, senderOpenId);
      if (!isGroupAdmin) {
        handleInboundDenied(rt, admission.reason, chatType, chatId, {
          senderOpenId,
          senderType: ev.senderType === "bot" || ev.senderType === "app" ? "bot" : "user",
        });
        return;
      }
    }

    log("INFO", `[${rt.cfg.name}] 收到消息 [${chatType}] chat=${chatId} sender=${senderOpenId ?? "?"}${ev.senderType === "bot" || ev.senderType === "app" ? "(bot)" : ""}${parentId ? ` reply=${parentId}` : ""}: ${cleanText.slice(0, 100)}`);
    rememberChatType(chatKey, chatType);

    if (messageType === "text" && isCommand(cleanText)) {
      handleCommand(cleanText, messageId, chatKey, chatType, undefined, senderOpenId).catch((e: any) =>
        log("ERROR", `指令处理失败: ${e?.message ?? e}`),
      );
      return;
    }

    if (messageType === "text" && hasProjectNewDraft(chatKey)) {
      process.stdout.write(`__PROJECT_NEW_FILL__:${JSON.stringify({ chatId: chatKey, messageId, text: cleanText })}\n`);
      return;
    }

    const enqueue = async (content: string) => {
      const meta: QueueMessageMeta = {
        senderType: ev.senderType === "bot" || ev.senderType === "app" ? "bot" : "user",
      };
      const chat = { type: chatType, id: chatId };
      const senderName = meta.senderType === "user" ? await senderNames.resolve(senderOpenId, chat) : undefined;
      if (senderName) meta.senderName = senderName;
      if (ev.threadId) meta.threadId = ev.threadId;
      if (parentId) {
        let original = await sender.fetchQuotedMessage(parentId, rt.botOpenId);
        if (!original) {
          for (const peer of channels.values()) {
            if (peer === rt || peer.cfg.type !== "feishu" || !peer.sender) continue;
            original = await peer.sender.fetchQuotedMessage(parentId, peer.botOpenId);
            if (original) break;
          }
        }
        if (original) {
          const quotedName = original.sender_type === "user" ? await senderNames.resolve(original.sender_open_id, chat) : undefined;
          meta.quoted_message = quotedName ? { ...original, sender_name: quotedName } : original;
        }
      }
      pushMessage(content, messageId, chatKey, chatType, senderOpenId, parentId, meta);
    };

    if (messageType === "text") {
      enqueue(agentText);
    } else {
      // 非文本先落盘再判指令：图文混排（post）也可能是指令（/f + 图片），不能只看 messageType
      // interactive 事件快照可能是流式占位/降级文本，先用 API 全量重拉，失败再回退事件快照
      const loadBody = messageType === "interactive"
        ? sender.fetchMessageContent(messageId).then((full) => full || sender.processIncomingMessage(messageId, messageType, rawContent))
        : sender.processIncomingMessage(messageId, messageType, rawContent);
      loadBody
        .then((result) => {
          // 其他机器人发来的卡片，@ 是 <at id=…></at>（名字空、id 是对方应用视角的），先对到事件的 mentions 再统一还原
          const raw = result || text;
          const body = resolveInboundTexts(bindCardAtTags(raw, ev.mentions), ev.mentions, rt.botOpenId, chatType);
          if (isCommand(body.command)) {
            handleCommand(body.command, messageId, chatKey, chatType, undefined, senderOpenId).catch((e: any) =>
              log("ERROR", `指令处理失败: ${e?.message ?? e}`),
            );
            return;
          }
          enqueue(body.agent);
        })
        .catch(() => enqueue(agentText));
    }
  };
  sender.startConnection(appId, appSecret, ENCRYPT_KEY, (ev) => {
    if (ev.chatType === "group" && !rt.botOpenId) {
      void ensureBotIdentity(rt).then((ok) => {
        if (ok) onMessage(ev);
        else warnDroppedForUnknownBotIdentity(rt, ev.chatId);
      });
      return;
    }
    onMessage(ev);
  }, (cardEvt) => handleCardAction(rt, cardEvt), wsLifecycle, (recall) => {
    handleMessageRecalled(rt, recall.messageId, recall.chatId, recall.recallType);
  }).then(
    () => { rt.feishuConnected = true; },
    () => { rt.feishuConnected = false; },
  );
}

// ── 指令系统 ─────────────────────────────────────────────

function isCommand(text: string): boolean {
  const trimmed = text.trim().toLowerCase();
  return Object.keys(COMMANDS).some((cmd) => trimmed === cmd || trimmed.startsWith(cmd + " "));
}

/** Agent SDK → 飞书 CardKit：按执行时间线交错 think/tool/reply；finish 后下一轮新建 */
interface AgentStreamToolItem {
  name: string;
  status: string;
  summary?: string;
  ms?: number;
}

type AgentStreamSegment =
  | { type: "thinking"; text: string; ms?: number; panelId?: string }
  | { type: "tools"; tools: AgentStreamToolItem[]; panelId?: string }
  /**
   * fromMcp：send_text 等发出来的正文（不是 Agent 流式输出的那段话）；思考关闭、回合收口时不参与「只留结论」。
   * byReplyTool：它是连续对话里「发回复」工具发的：回合正常收口时，有它就只留它，Agent 自己流出来的正文不再留（见 buildCardSegmentsFromPayload）
   */
  | { type: "reply"; text: string; fromMcp?: boolean; byReplyTool?: boolean }
  | { type: "todos"; items: AgentStreamTodoItem[] }
  | { type: "question"; blockId: string; text: string; options: string[]; answered?: string; closedNote?: string; multi?: boolean; draft?: QuestionPageDraft }
  | { type: "image"; imageKey: string; width: number; height: number };

/** 流式卡内联图片块：imageKey 来自上传，width/height 是原图宽高（算显示尺寸用）；insertAt 是挂进来时卡上已有的段数 */
interface StreamImageBlock {
  imageKey: string;
  width: number;
  height: number;
  insertAt: number;
}

interface StreamQuestionBlock {
  blockId: string;
  insertAt: number;
  text: string;
  options: string[];
  answered?: string;
  closedNote?: string;
  /** 多选题：勾选框直接写选项全文，答案是勾选项按题目顺序拼成的（answered） */
  multi?: boolean;
  /** 用户在卡上还没提交的选择：点选、勾选、跳过、手动输入都只改它，卡按它画；提交时才算成 answered。没动过 = 没有 */
  draft?: QuestionPageDraft;
  /** 问这道题时 Agent 所在的那一轮（见 question-round）。没有 = 不参与轮次，选完就交 */
  round?: string;
  /** 这道题归谁：那一轮的发言人。只有他和管理员能点、他打字才算代替它。没有 = 谁都可以 */
  owner?: string;
  /** 这道题在它那一轮里的题号：Agent 凭它撤回这道题。只在内存里，重启后那一轮已结束，不需要存盘 */
  no?: number;
  /** 答案（或「被用户的话代替」）已经作为阻塞式提问的工具结果交给了 Agent：这一轮结束时不再作为消息交第二遍 */
  delivered?: boolean;
  /** 同一次 send_question 调用发出的题共用的批次号：它们挂在时间线的同一个位置，不会被两题之间到达的 SDK 更新拆开。只在内存里，重启后不需要 */
  batch?: string;
}

/** 这道题还没交给 Agent：没关掉、答案也没通过阻塞式提问交走 */
function isQuestionBlockPending(b: Pick<StreamQuestionBlock, "closedNote" | "delivered">): boolean {
  return !b.closedNote && !b.delivered;
}

/** 随未决问题登记存盘的题目快照：渲染这道题（关闭 / 已作答的样子）所需的全部信息，不含它在时间线里的位置 */
type StreamQuestionSnapshot = Omit<StreamQuestionBlock, "insertAt">;

interface StreamPanelState {
  panelSeq: number;
  knownPanelIds: Set<string>;
  /** 应保持展开的面板（尾部 2 + 曾处于尾部 2 的块） */
  expandedPanelIds: Set<string>;
}

interface AgentStreamTodoItem {
  content: string;
  status: string;
}

interface AgentStreamCardPayload {
  segments: AgentStreamSegment[];
  /** 问题卡当前翻到的那页（见 AgentStreamCardState.questionCursor） */
  questionCursor?: string;
  /** 兼容旧字段 */
  thinking?: string;
  thinkingMs?: number;
  tools?: AgentStreamToolItem[];
  reply?: string;
}

interface AgentStreamCardState {
  cardId: string;
  messageId?: string;
  sequence: number;
  channelId: string;
  showThinking: boolean;
  sessionTitle?: CardTitle;
  lastHash: string;
  lastSegments: AgentStreamSegment[];
  /** byTool：这段是「发回复」工具发的（和别的 send 正文各自成段，不并到一起） */
  mcpReplies: Array<{ text: string; insertAt: number; byTool?: boolean }>;
  /** 流式卡内联问题块（按 insertAt 插入时间线；SDK 刷新不覆盖） */
  questionBlocks: StreamQuestionBlock[];
  /** 问题卡当前翻到哪一页：那道未决题的 blockId；没设或那道题已答完 / 关了，就是第一道未决题 */
  questionCursor?: string;
  /** 流式卡内联图片块（叠加方式同问题块）；没有 = 这张卡没内联过图片 */
  imageBlocks?: StreamImageBlock[];
  createdAt: number;
  /** 串行 CardKit 写操作，避免与 SDK update / MCP merge 撞 sequence */
  inflight: Promise<unknown>;
  /** 思考/工具块稳定 id 与展开态追踪（splice 后 element_id 不复用） */
  panelSeq: number;
  knownPanelIds: Set<string>;
  expandedPanelIds: Set<string>;
  /** 卡已终态：渲染剥块/completed；与 opts.finish（收口动作）分离 */
  finished?: boolean;
  /**
   * 收口时刻，页脚耗时（建卡→收口）的终点。带未决问题的卡收口后还会活着，点选答案、关题都会再刷新一次，
   * 页脚不能跟着「现在」走，否则等用户点选的时间也被算进去。卡被续写后再次收口时重新记。
   */
  finishedAt?: number;
  /** 页脚用模型名（Electron 随 finish 下发，update 刷新） */
  modelLabel?: string;
  /** 回合没跑完就被收口（Electron 随 finish 下发），页脚标注「已中断」 */
  interrupted?: boolean;
  /** 单次请求连续对话里收口时 run 还活着在等下一条（Electron 随 finish 下发），页脚标注「保活中」；run 结束或下一轮开始时撤掉，见 clearStandbyStreamCard */
  standby?: boolean;
  /** 这张卡的体积预算（字节）：飞书报 200860 后收紧；没设就用默认值。只收紧不放宽，卡只活一个回合 */
  byteBudget?: number;
  /** 整卡更新连续失败的次数；成功清零 */
  updateFailures?: number;
  /** 失败后的退避：这个时刻之前不再发流式刷新（收口不受限），期间的新内容留在 lastSegments 里，放行时一并带上 */
  retryNotBefore?: number;
  /** 最近一次整卡刷新成功的时刻：页脚走表只补「很久没刷过」的卡，有事件在刷的卡不用管 */
  lastRefreshAt?: number;
  /** 页脚走表已经排了一次刷新、还没跑完：上一次没完成前不再重复排，避免慢网络下队列堆积 */
  footerTickPending?: boolean;
  /** 卡现在是否处于流式模式（最近一次整卡覆盖或收口之后）：只有流式中，推送增量才有打字机 */
  streamingOn?: boolean;
  /** reply_md 元素在卡上现有的正文：新正文以它为前缀，推送的增量才会逐字出现 */
  replyOnCard?: string;
}

const agentStreamCards = new Map<string, AgentStreamCardState>();
// ── 卡片操作全序链 ──────────────────────────────────────
// 同一张卡有四个并发写入方：SDK 思考/工具流、MCP send_*、消息投递收口、飞书按钮回调。
// 全部排进 per-session 单链按到达顺序执行——判定与动作同一临界区，渲染状态机等效单输入流。
const cardOpChains = new Map<string, Promise<void>>();

function enqueueCardOp<T>(sessionKey: string, fn: () => Promise<T> | T): Promise<T> {
  const prev = cardOpChains.get(sessionKey) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(() => undefined, () => undefined);
  cardOpChains.set(sessionKey, tail);
  // 链跑完且没人接在后面就摘掉，否则每个历史会话都永久占一条 Promise 链
  void tail.then(() => {
    if (cardOpChains.get(sessionKey) === tail) cardOpChains.delete(sessionKey);
  });
  return next;
}

/**
 * 每会话最近一次收口时刻。SDK 队列自带诞生时刻（bornAt，同机时钟可比）：
 * 诞生早于收口 = 旧回合的时间线，ensure/update 一律拒绝（gone）——幂等判定，
 * 连续多个旧请求都会被正确拒绝（此前的一次性消费标记会放过第二个）。
 * 收口后诞生的新回合队列正常放行，新思考不再被误丢。
 */
const sessionCardSealAt = new Map<string, number>();
const CARD_SEAL_STALE_TTL_MS = 60_000;
const CARD_SEAL_MAP_MAX = 500;

function markCardSealed(sessionKey: string): void {
  // 按插入序淘汰最早的：每次 set 前先 delete，保证活跃会话排到队尾不被误删
  sessionCardSealAt.delete(sessionKey);
  if (sessionCardSealAt.size >= CARD_SEAL_MAP_MAX) {
    const oldest = sessionCardSealAt.keys().next().value;
    if (oldest) sessionCardSealAt.delete(oldest);
  }
  sessionCardSealAt.set(sessionKey, Date.now());
}

function isStaleQueue(sessionKey: string, queueBornAt?: number): boolean {
  const sealAt = sessionCardSealAt.get(sessionKey);
  if (sealAt === undefined) return false;
  if (queueBornAt && queueBornAt > sealAt) return false;
  // 无 bornAt（异常/旧版）只在收口后短窗内视为旧队列，避免永久拒绝
  if (!queueBornAt && Date.now() - sealAt >= CARD_SEAL_STALE_TTL_MS) return false;
  return true;
}

function overlayQuestionBlocks(segs: AgentStreamSegment[], blocks: StreamQuestionBlock[]): AgentStreamSegment[] {
  if (!blocks.length) return segs;
  const out = [...segs];
  let offset = 0;
  for (const b of [...blocks].sort((a, c) => a.insertAt - c.insertAt)) {
    const idx = Math.min(Math.max(b.insertAt, 0) + offset, out.length);
    out.splice(idx, 0, {
      type: "question",
      blockId: b.blockId,
      text: b.text,
      options: b.options,
      answered: b.answered,
      closedNote: b.closedNote,
      ...(b.multi ? { multi: true } : {}),
      ...(b.draft ? { draft: b.draft } : {}),
    });
    offset++;
  }
  return out;
}

/** 图片块的 insertAt 量的是除图片以外的时间线（见 buildCardBaseSegments），所以最后叠，各块互不挪位 */
function overlayImageBlocks(segs: AgentStreamSegment[], blocks: StreamImageBlock[]): AgentStreamSegment[] {
  if (!blocks.length) return segs;
  const out = [...segs];
  let offset = 0;
  for (const b of [...blocks].sort((a, c) => a.insertAt - c.insertAt)) {
    out.splice(Math.min(Math.max(b.insertAt, 0) + offset, out.length), 0, { type: "image", imageKey: b.imageKey, width: b.width, height: b.height });
    offset++;
  }
  return out;
}

function hasOpenQuestionBlock(state: AgentStreamCardState): boolean {
  return state.questionBlocks.some((b) => !b.answered && !b.closedNote);
}

function formatStreamQuestionBatchSummary(blocks: ReadonlyArray<Pick<StreamQuestionBlock, "text" | "answered">>): string {
  return formatQuestionBatchSummary(blocks.map((b) => ({ text: questionDisplayBody(b.text), answered: b.answered })));
}

function hashStreamPart(s: string): string {
  return createHash("sha1").update(s).digest("hex").slice(0, 16);
}

function formatThinkingDuration(ms?: number, finished?: boolean): string {
  if (ms == null || ms < 0) return finished ? "💭 思考完成" : "💭 思考中…";
  const sec = (ms / 1000).toFixed(1);
  return `💭 思考了 ${sec}s`;
}

function resolveToolIcon(name: string): string {
  const n = name.trim().toLowerCase().replace(/-/g, "_");
  const table: Array<{ aliases: string[]; icon: string }> = [
    { aliases: ["skill"], icon: "app-default_outlined" },
    { aliases: ["read", "open"], icon: "file-link-text_outlined" },
    { aliases: ["write", "edit", "strreplace", "search_replace"], icon: "edit_outlined" },
    { aliases: ["web_search", "websearch", "search"], icon: "search_outlined" },
    { aliases: ["web_fetch", "webfetch", "fetch"], icon: "language_outlined" },
    { aliases: ["grep"], icon: "doc-search_outlined" },
    { aliases: ["glob"], icon: "folder_outlined" },
    { aliases: ["shell", "bash", "exec", "command", "run", "terminal"], icon: "setting_outlined" },
    { aliases: ["browser", "playwright", "navigate"], icon: "browser-mac_outlined" },
    { aliases: ["agent", "task", "spawn"], icon: "robot_outlined" },
    { aliases: ["check", "determine", "verify"], icon: "list-check_outlined" },
  ];
  for (const row of table) {
    if (row.aliases.some((a) => n === a || n.includes(a))) return row.icon;
  }
  return "setting-inter_outlined";
}

function mapToolStepStatus(status: string, finish: boolean): "running" | "success" | "error" {
  if (status === "error") return "error";
  // 收口后不残留 running：终态事件丢失（换卡竞态/run中断）时按成功渲染
  if (status === "running") return finish ? "success" : "running";
  return "success";
}

function isSubagentToolName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === "task" || n.startsWith("task ") || n.startsWith("🤖") || n.includes("subagent");
}

function buildToolSteps(tools: AgentStreamToolItem[], finish: boolean): Array<{
  title: string; status: string; detail?: string; icon?: string;
}> {
  return tools.map((t) => {
    const sub = isSubagentToolName(t.name);
    const title = sub && !t.name.includes("Subagent") && !t.name.startsWith("🤖")
      ? `🤖 Subagent · ${t.name}`
      : t.name;
    return {
      title,
      status: mapToolStepStatus(t.status, finish),
      detail: t.summary?.trim() || undefined,
      icon: resolveToolIcon(t.name),
    };
  });
}

function buildToolsPanelTitle(tools: AgentStreamToolItem[]): string {
  const hasSub = tools.some((t) => isSubagentToolName(t.name));
  const runningSub = tools.some((t) => isSubagentToolName(t.name) && t.status === "running");
  if (runningSub) return `🤖 Subagent 执行中 · 工具 ${tools.length} 步`;
  if (hasSub) return `🛠️ 工具执行 · ${tools.length} 步（含 Subagent）`;
  return `🛠️ 工具执行 · ${tools.length} 步`;
}

function normalizeAgentStreamPayload(body: {
  segments?: AgentStreamSegment[];
  thinking?: string;
  thinkingMs?: number;
  tools?: AgentStreamToolItem[];
  reply?: string;
  markdown?: string;
}): AgentStreamCardPayload {
  if (Array.isArray(body.segments) && body.segments.length) {
    return { segments: body.segments };
  }
  // 旧客户端：扁平字段 → 单段时间线
  const thinking = typeof body.thinking === "string" ? body.thinking : "";
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const reply = typeof body.reply === "string" ? body.reply
    : (typeof body.markdown === "string" ? body.markdown : "");
  const segments: AgentStreamSegment[] = [];
  if (thinking.trim()) segments.push({ type: "thinking", text: thinking, ms: body.thinkingMs });
  if (tools.length) segments.push({ type: "tools", tools });
  if (reply.trim()) segments.push({ type: "reply", text: reply });
  return { segments, thinking, thinkingMs: body.thinkingMs, tools, reply };
}

function ensureSegmentPanelIds(
  panelState: StreamPanelState,
  segments: AgentStreamSegment[],
  prevSegments?: AgentStreamSegment[],
): void {
  const prevFold = prevSegments?.filter((s) => s.type === "thinking" || s.type === "tools") ?? [];
  let fi = 0;
  for (const seg of segments) {
    if (seg.type !== "thinking" && seg.type !== "tools") continue;
    if (seg.panelId) {
      fi++;
      continue;
    }
    const old = prevFold[fi];
    if (old?.panelId && old.type === seg.type) {
      seg.panelId = old.panelId;
    } else {
      const prefix = seg.type === "thinking" ? "t" : "o";
      seg.panelId = `${prefix}${++panelState.panelSeq}`;
    }
    fi++;
  }
}

type CardBodySegment =
  | { type: "thinking"; text: string; title?: string; panelId?: string; expanded?: boolean; fold?: StreamFold }
  | { type: "tools"; title?: string; panelId?: string; expanded?: boolean; steps: Array<{ title: string; status: string; detail?: string; icon?: string }>; stats?: { calls: number; failed: number }; fold?: StreamFold }
  | { type: "reply"; text: string; fold?: StreamFold }
  | { type: "todos"; items: Array<{ content: string; status: string }>; fold?: StreamFold }
  | StreamQuestionSegment
  | { type: "image"; imageKey: string; width: number; height: number };

/**
 * 回合收口后要折起来的过程（规则见 shared/turn-fold）：按时间线下标给出每一段所属的折叠，不在折叠里的是 undefined。
 * 任务清单在飞书卡里是时间线上的一块，和思考、工具一样算过程。
 */
function planTurnFolds(segments: AgentStreamSegment[]): Array<StreamFold | undefined> {
  const kinds = segments.map((seg): TurnSegmentKind =>
    seg.type === "reply" ? "reply" : seg.type === "question" || seg.type === "image" ? "other" : "process");
  const foldAt: Array<StreamFold | undefined> = segments.map(() => undefined);
  for (const { start, end } of findTurnFolds(kinds)) {
    const fold: StreamFold = { id: `f${start}`, thinkings: 0, toolCalls: 0, failed: 0, replies: 0 };
    for (let i = start; i < end; i++) {
      const seg = segments[i];
      if (seg.type === "thinking") fold.thinkings++;
      else if (seg.type === "reply") fold.replies++;
      else if (seg.type === "tools") {
        fold.toolCalls += seg.tools.length;
        fold.failed += seg.tools.filter((t) => t.status === "error").length;
      }
      foldAt[i] = fold;
    }
  }
  return foldAt;
}

function hideThinkingOnFinishEnabled(sessionKey: string, cfg: DaemonChannelConfig): boolean {
  return daemonFlagsForSession(sessionKey, cfg).hideThinkingOnFinish;
}

/**
 * 思考关闭、回合正常收口时每段要留的回复的下标：问题把回合隔成几段，每段只留最后一段 Agent 的回复（结论）。
 * send_text 等发出来的正文（fromMcp）是明确发给用户的，不参与挑选，也不会被丢。
 */
function sectionConclusionIndexes(segments: AgentStreamSegment[]): Set<number> {
  const keep = new Set<number>();
  let last = -1;
  segments.forEach((seg, i) => {
    if (seg.type === "question") {
      if (last >= 0) keep.add(last);
      last = -1;
    } else if (seg.type === "reply" && !seg.fromMcp && seg.text.trim()) {
      last = i;
    }
  });
  if (last >= 0) keep.add(last);
  return keep;
}

/** 飞书卡片体积上限：单块思考只留尾部，单块工具只留最近若干步。应用内通道不经过这里，不受限 */
const FEISHU_THINKING_TAIL_CHARS = 1500;
const FEISHU_MAX_TOOL_STEPS = 40;

/**
 * 回合正常收口、且这一轮用「发回复」工具发过回复：用户只看工具发出来的内容，
 * Agent 自己流出来的正文（不是任何 send 发的那种）不再留；没发过、或回合被打断，原样返回。
 * 思考、工具、图片、问题记录不受影响。
 */
function withoutAgentRepliesIfToolReplied(segments: AgentStreamSegment[], settled: boolean | undefined): AgentStreamSegment[] {
  if (!settled || !segments.some((s) => s.type === "reply" && s.byReplyTool === true && s.text.trim())) return segments;
  return segments.filter((s) => !(s.type === "reply" && !s.fromMcp));
}

export function buildCardSegmentsFromPayload(
  payload: AgentStreamCardPayload,
  opts: {
    finish: boolean;
    showThinking: boolean;
    hideThinkingOnFinish?: boolean;
    skipThinkingOnlyPlaceholder?: boolean;
    /** 回合正常收口（没被打断）：最后一个回复之前夹着中间说明的过程折起来，只留结论 */
    settled?: boolean;
  },
  panelState?: StreamPanelState,
  sessionKey?: string,
) {
  const stripFoldables = opts.finish && opts.hideThinkingOnFinish !== false;
  const out: CardBodySegment[] = [];
  const segments = withoutAgentRepliesIfToolReplied(payload.segments, opts.settled);
  const foldAt = opts.settled && opts.showThinking ? planTurnFolds(segments) : [];
  const foldOf = (i: number) => (foldAt[i] ? { fold: foldAt[i] } : {});
  const conclusionAt = opts.settled && !opts.showThinking ? sectionConclusionIndexes(segments) : undefined;
  // 卡上还没答的题合成一页（一次一题），画在第一道未决题的位置，其余未决题不再单独画；答完 / 关闭的题在原位留记录，紧挨着的合成一个灰框
  const openQuestions = segments.filter((s): s is QuestionSegment => s.type === "question" && isOpenQuestion(s));
  let pageDrawn = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.type === "question") {
      if (isOpenQuestion(seg)) {
        if (!pageDrawn) out.push(openQuestionsPageSegment(openQuestions, payload.questionCursor, sessionKey));
        pageDrawn = true;
        continue;
      }
      appendQuestionRecord(out, seg);
    } else if (seg.type === "image") {
      out.push({ type: "image", imageKey: seg.imageKey, width: seg.width, height: seg.height });
    } else if (seg.type === "thinking") {
      if (!opts.showThinking || stripFoldables) continue;
      if (!seg.text?.trim()) continue;
      out.push({
        type: "thinking",
        text: seg.text.length > FEISHU_THINKING_TAIL_CHARS
          ? "…" + seg.text.slice(-FEISHU_THINKING_TAIL_CHARS)
          : seg.text,
        title: formatThinkingDuration(seg.ms, opts.finish || seg.ms != null),
        panelId: seg.panelId,
        expanded: false,
        ...foldOf(i),
      });
    } else if (seg.type === "tools") {
      if (!opts.showThinking || stripFoldables) continue;
      if (!seg.tools?.length) continue;
      const tools = seg.tools.length > FEISHU_MAX_TOOL_STEPS
        ? seg.tools.slice(-FEISHU_MAX_TOOL_STEPS)
        : seg.tools;
      const steps = buildToolSteps(tools, opts.finish);
      out.push({
        type: "tools",
        title: buildToolsPanelTitle(tools),
        panelId: seg.panelId,
        expanded: false,
        steps,
        // 折叠组头要的是整段的真实调用数：上面按体积截掉的旧步骤也得算进去
        stats: { calls: seg.tools.length, failed: seg.tools.filter((t) => t.status === "error").length },
        ...foldOf(i),
      });
    } else if (seg.type === "todos") {
      if (!opts.showThinking || stripFoldables) continue;
      if (!seg.items?.length) continue;
      out.push({ type: "todos", items: seg.items.map((t) => ({ content: t.content, status: t.status })), ...foldOf(i) });
    } else if (seg.text.trim()) {
      // 隐藏过程时，折叠区间里的中间说明也算过程，和思考、工具一起不留
      if (stripFoldables && foldAt[i]) continue;
      // 思考关闭、回合收口：每一段只留结论，段里更早的说明不留
      if (conclusionAt && !seg.fromMcp && !conclusionAt.has(i)) continue;
      const prev = out.at(-1);
      // 思考关闭时过程不画，原本被工具隔开的几段正文紧挨着，并成一段
      if (!opts.showThinking && prev?.type === "reply") prev.text = `${prev.text}\n\n${seg.text}`;
      else out.push({ type: "reply", text: seg.text, ...foldOf(i) });
    }
  }
  if (stripFoldables && !out.some((s) => s.type === "reply" && s.text.trim())) {
    if (!opts.skipThinkingOnlyPlaceholder) {
      out.push({ type: "reply", text: LarkSender.THINKING_ONLY_PLACEHOLDER });
    }
  }
  let n = 0;
  for (let i = out.length - 1; i >= 0 && n < 2; i--) {
    const s = out[i];
    if ((s.type === "thinking" || s.type === "tools") && !s.fold) {
      s.expanded = true;
      n++;
    }
  }
  return out;
}

/** 思考关闭时过程不上卡，指纹只看画得出来的部分：只有工具、任务清单变化的帧不重画整卡 */
function payloadFingerprint(payload: AgentStreamCardPayload, finish: boolean, showThinking = true): string {
  const segments = showThinking ? payload.segments : payload.segments.filter((s) => s.type !== "thinking" && s.type !== "tools" && s.type !== "todos");
  return hashStreamPart(JSON.stringify({ segments, cursor: payload.questionCursor, finish }));
}

function getSessionRuntime(sessionKey: string): SessionAgentRuntime | undefined {
  const sk = normalizeSessionKey(sessionKey) || sessionKey;
  return sessionAgentRuntime.get(sk);
}

/** SDK / LLM 统一时间线合并：reply 保留为正文，thinking/tools 独立 */
function prepareStreamSegments(_sessionKey: string, segments: AgentStreamSegment[]): AgentStreamSegment[] {
  return coalesceTimeline(segments);
}

/** 最终时间线：空丢弃；工具/正文相邻合并；思考保持独立块（不吞旧块）；todos 原样保留 */
function coalesceTimeline(segments: AgentStreamSegment[]): AgentStreamSegment[] {
  const out: AgentStreamSegment[] = [];
  for (const seg of segments) {
    if (seg.type === "thinking") {
      const text = seg.text?.trim();
      if (!text) continue;
      out.push({ ...seg, text });
      continue;
    }
    if (seg.type === "reply") {
      const text = seg.text?.trim();
      if (!text) continue;
      const last = out[out.length - 1];
      // 「发回复」工具发的和别的正文各自成段：并到一起就分不清哪句是工具发的，收口时 Agent 自己的那句就删不掉了
      if (last?.type === "reply" && !!last.byReplyTool === !!seg.byReplyTool) {
        last.text = last.text.trim() ? `${last.text}\n\n${text}` : text;
        if (seg.fromMcp) last.fromMcp = true;
      } else out.push({ type: "reply", text, ...(seg.fromMcp ? { fromMcp: true } : {}), ...(seg.byReplyTool ? { byReplyTool: true } : {}) });
      continue;
    }
    if (seg.type === "question" || seg.type === "image") {
      out.push(seg);
      continue;
    }
    if (seg.type === "todos") {
      if (seg.items?.length) out.push(seg);
      continue;
    }
    if (!seg.tools?.length) continue;
    const last = out[out.length - 1];
    if (last?.type === "tools") last.tools.push(...seg.tools);
    else out.push({ type: "tools", tools: [...seg.tools], panelId: seg.panelId });
  }
  return out;
}

/** send_* 入队正文：插到当前时间线末尾（避免 SDK 未 flush 时 insertAt=0 导致正文跑到思考前） */
function enqueueMcpBody(sessionKey: string, state: AgentStreamCardState, text: string, byTool = false): void {
  const t = text.trim();
  if (!t) return;
  const insertAt = prepareStreamSegments(sessionKey, state.lastSegments).length;
  const last = state.mcpReplies[state.mcpReplies.length - 1];
  // 连续 send：合并到同一插入点（「发回复」工具发的和别的 send 各自成段，不合并）
  if (last && last.insertAt >= insertAt && !!last.byTool === byTool) {
    last.text = last.text.trim() ? `${last.text}\n\n${t}` : t;
    last.insertAt = Math.max(last.insertAt, insertAt);
    return;
  }
  state.mcpReplies.push({ text: t, insertAt, ...(byTool ? { byTool: true } : {}) });
}

function overlayMcpOnPayload(sessionKey: string, state: AgentStreamCardState, sdkSegments: AgentStreamSegment[]): AgentStreamSegment[] {
  const segs = prepareStreamSegments(sessionKey, sdkSegments);
  const injections = [...state.mcpReplies].sort((a, b) => a.insertAt - b.insertAt);
  let offset = 0;
  for (const item of injections) {
    if (!item.text.trim()) continue;
    // 下限为记录点，上限为当前末尾——SDK 后续追加的思考/工具仍排在 MCP 正文之后
    const idx = Math.min(Math.max(item.insertAt, 0) + offset, segs.length);
    segs.splice(idx, 0, { type: "reply", text: item.text, fromMcp: true, ...(item.byTool ? { byReplyTool: true } : {}) });
    offset++;
  }
  return coalesceTimeline(segs);
}

/** 卡上除内联图片以外的时间线：SDK 时间线 + MCP 正文 + 内联问题块 */
function buildCardBaseSegments(sessionKey: string, state: AgentStreamCardState): AgentStreamSegment[] {
  return overlayQuestionBlocks(
    overlayMcpOnPayload(sessionKey, state, state.lastSegments),
    state.questionBlocks,
  );
}

/** 卡片渲染的唯一输入：SDK 时间线 + MCP 正文 + 内联问题块 + 内联图片块。指纹与渲染必须同源，否则去重永不命中 */
function buildCardMergedPayload(sessionKey: string, state: AgentStreamCardState): AgentStreamCardPayload {
  return {
    segments: overlayImageBlocks(buildCardBaseSegments(sessionKey, state), state.imageBlocks ?? []),
    questionCursor: state.questionCursor,
  };
}

/**
 * 页脚：模型 · 状态 · 耗时 · 时间（内容与顺序由共享的 buildTurnFooter 定，和应用内聊天一致），正文区不掺元信息。
 * 运行中：带「运行中…」，耗时走到现在，没有完成时间；收口后耗时固定为 建卡→收口，末尾补完成时间
 */
function cardFooterMarkdown(sessionKey: string, state: AgentStreamCardState, terminal: boolean): string {
  const nowMs = Date.now();
  const endAt = terminal ? (state.finishedAt ?? nowMs) : nowMs;
  return LarkSender.turnFooterMarkdown(buildTurnFooter({
    // 模型名随 finish 才下发，运行中靠会话拉起时登记的
    modelLabel: state.modelLabel?.trim() || sessionModelLabel.get(normalizeSessionKey(sessionKey) || sessionKey),
    status: terminal ? (state.interrupted ? "interrupted" : state.standby ? "standby" : undefined) : "running",
    elapsedMs: endAt - (state.createdAt || endAt),
    time: terminal ? endAt : undefined,
  }));
}

/** 拼流式卡 JSON（纯构建，不动 sequence/lastHash/终态，供全量刷新与回调回卡共用） */
function buildAgentStreamCardJson(
  sessionKey: string,
  state: AgentStreamCardState,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  finish: boolean,
): { cardJson: Record<string, unknown> } {
  // 每次刷新读 live 开关，避免创建卡后改设置不生效（按会话人群解析）
  const liveFlags = daemonFlagsForSession(sessionKey, ch.rt.cfg);
  state.showThinking = liveFlags.showThinking;
  if (!state.knownPanelIds) state.knownPanelIds = new Set();
  if (!state.expandedPanelIds) state.expandedPanelIds = new Set();
  if (state.panelSeq == null) state.panelSeq = 0;
  if (!state.questionBlocks) state.questionBlocks = [];
  const terminal = finish || state.finished === true;
  ensureSegmentPanelIds(state, state.lastSegments);
  const merged = buildCardMergedPayload(sessionKey, state);
  ensureSegmentPanelIds(state, merged.segments, state.lastSegments);
  // 内联的问题、图片本身就是这个回合的内容，不用「仅包含思考」的占位
  const hasInlineBlock = merged.segments.some((s) => s.type === "question" || s.type === "image");
  const cardSegs = buildCardSegmentsFromPayload(merged, {
    finish: terminal,
    showThinking: state.showThinking,
    hideThinkingOnFinish: hideThinkingOnFinishEnabled(sessionKey, ch.rt.cfg),
    skipThinkingOnlyPlaceholder: hasInlineBlock,
    settled: terminal && !state.interrupted,
  }, state, sessionKey);
  const status = terminal ? "completed" as const : "streaming" as const;
  const footer = cardFooterMarkdown(sessionKey, state, terminal);
  const cardJson = LarkSender.buildStreamingCardJson({
    status,
    showThinking: state.showThinking,
    keepPerKind: LarkSender.normalizeStreamKeepPerKind(daemonFlagsForSession(sessionKey, ch.rt.cfg).streamKeepPerKind),
    byteBudget: state.byteBudget,
    sessionTitle: state.sessionTitle,
    segments: cardSegs,
    panelState: state,
    ...(footer ? { footer } : {}),
    ...(terminal
      ? (state.standby && !state.interrupted ? { stopValue: { kind: "end_standby" }, stopHoverText: "结束保活" } : {})
      : { stopValue: { kind: "stop_turn" } }),
  });
  return { cardJson };
}

/**
 * 回复正文变长时，整卡覆盖之前先把完整新正文推给 reply_md，这一段才会逐字出现（整卡覆盖本身没有打字机）。
 * 只在卡处于流式、且新正文以卡上现有正文为前缀时推送；其余情况（第一块正文、前缀变了、流式已被飞书关掉）
 * 不推，随后的整卡覆盖本来就带完整正文，最差只是这一段整段出现，所以推送失败不用补救。
 */
async function pushReplyDelta(sender: LarkSender, state: AgentStreamCardState, cardJson: Record<string, unknown>): Promise<void> {
  const { streaming, replyText } = LarkSender.readTypewriterTarget(cardJson);
  const onCard = state.replyOnCard;
  if (!state.streamingOn || !streaming || !replyText || onCard === undefined) return;
  if (replyText === onCard || !replyText.startsWith(onCard)) return;
  state.sequence += 1;
  if (await sender.streamCardElementContent(state.cardId, replyText, state.sequence)) state.replyOnCard = replyText;
}

/** 全量刷新流式卡（PUT 整卡）。仅允许在 enqueueCardOp 链内调用：与内部 inflight 链双重串行，直接并发调会撞 sequence。 */
async function refreshAgentStreamCard(
  sessionKey: string,
  state: AgentStreamCardState,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  opts: { finish: boolean },
): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    // 首次收口记下终点；已收口的卡再刷新（点选答案、新消息送达关题）沿用原值，页脚耗时不再增长
    if (opts.finish && !state.finished) state.finishedAt = Date.now();
    let { cardJson } = buildAgentStreamCardJson(sessionKey, state, ch, opts.finish);
    const merged = buildCardMergedPayload(sessionKey, state);
    const terminal = opts.finish || state.finished === true;
    const sender = ch.rt.sender!;
    if (opts.finish && !state.finished) {
      state.sequence += 1;
      const closed = await sender.closeStreamingCard(state.cardId, state.sequence);
      if (closed) {
        // 关卡即终态：即使随后的 update 失败，也不能再把 streaming_mode 写回 true
        state.finished = true;
        state.streamingOn = false;
      } else {
        // cardJson 已带 streaming_mode:false；close 失败仍继续全量 update，避免卡死
        log("WARN", `[StreamCard] close 失败仍继续 update session=${sessionKey} seq=${state.sequence}`);
      }
    }
    await pushReplyDelta(sender, state, cardJson);
    state.sequence += 1;
    let failure: { code?: number; msg?: string } = {};
    let ok = await sender.updateStreamingCard(state.cardId, cardJson, state.sequence, (f) => { failure = f; });
    if (!ok && failure.code === CARD_OVER_SIZE_CODE) {
      // 飞书说卡片超过 30 KB：我们的估算偏松（或这一帧有估算不到的内容）。
      // 以飞书的报错为准，把这张卡的体积预算收紧后重建再发一次，并记住新预算——之后每一帧都按它收敛，不再一帧帧撞墙
      const before = state.byteBudget ?? LarkSender.STREAM_CARD_BYTE_BUDGET;
      state.byteBudget = tightenByteBudget(before);
      log("WARN", `[StreamCard] 卡片体积超限(200860)，预算 ${Math.round(before / 1024)}KB → ${Math.round(state.byteBudget / 1024)}KB 后重试 session=${sessionKey} card=${state.cardId}`);
      ({ cardJson } = buildAgentStreamCardJson(sessionKey, state, ch, opts.finish));
      state.sequence += 1;
      failure = {};
      ok = await sender.updateStreamingCard(state.cardId, cardJson, state.sequence, (f) => { failure = f; });
    }
    if (ok) {
      if (state.updateFailures) {
        log("INFO", `[StreamCard] 整卡更新已恢复 session=${sessionKey} card=${state.cardId}（此前连续失败 ${state.updateFailures} 次）`);
      }
      state.updateFailures = 0;
      state.retryNotBefore = undefined;
      state.lastRefreshAt = Date.now();
      const sent = LarkSender.readTypewriterTarget(cardJson);
      state.streamingOn = sent.streaming;
      state.replyOnCard = sent.replyText;
      if (opts.finish) {
        state.finished = true;
        rememberFinalizedStreamCard(state.cardId);
      }
      state.lastHash = payloadFingerprint(merged, opts.finish, state.showThinking);
      const sk = normalizeSessionKey(sessionKey) || sessionKey;
      const hasReply = merged.segments.some((s) => s.type === "reply" && s.text.trim());
      if (hasReply) touchSessionLastReply(sk);
      else if (terminal) {
        const rt = getSessionRuntime(sessionKey);
        if (rt === "llm" || rt === "sdk") touchSessionLastReply(sk);
      }
    } else {
      // 失败了：记下连续失败次数并退避（流式刷新在 retryNotBefore 之前不再发，见 updateAgentStreamCard）。
      // 过去失败后没有任何应对，下一次新内容立刻再发一遍同样会失败的整卡，约每秒一次
      state.updateFailures = (state.updateFailures ?? 0) + 1;
      state.retryNotBefore = Date.now() + streamCardBackoffMs(state.updateFailures);
    }
    return ok;
  };
  const next = state.inflight.then(run, run);
  state.inflight = next.then(() => undefined, () => undefined);
  return next;
}


/**
 * 页脚走表：流式卡页脚里的耗时要自己往前走。卡片平时只在 Agent 有新事件时才刷新，
 * 长工具调用、长时间思考期间没有事件，不补刷的话耗时会停在上一次事件那一刻，看起来像卡死了。
 */
const STREAM_FOOTER_TICK_MS = 5_000;
/** 卡建出来超过这个时间就不再替它走表：Electron 异常退出后可能留下永远收不了口的卡，不能无限刷下去 */
const STREAM_FOOTER_MAX_AGE_MS = 6 * 3600_000;

/**
 * 给每张「还在跑、已经 ≥ 5s 没刷新过」的流式卡补一次整卡刷新（只为更新页脚耗时）。
 * 跳过：已收口的卡、卡上还有没答的题的卡（整卡覆盖会清掉用户在飞书里还没提交的勾选和输入）、
 * 仍在失败退避期的卡（别在飞书报错时再加压）、上一次走表还没跑完的卡、超过 6 小时的卡。
 * 刷新入该会话的全序链执行，与事件驱动的刷新、收口互相串行；真正跑之前再确认一次这张卡还是在跑的那张。
 */
export function tickStreamCardFooters(): void {
  const now = Date.now();
  for (const [sessionKey, state] of agentStreamCards) {
    if (state.finished || state.footerTickPending) continue;
    if (state.questionBlocks.some(isOpenQuestion)) continue;
    if (now - (state.createdAt || now) > STREAM_FOOTER_MAX_AGE_MS) continue;
    if (state.retryNotBefore && now < state.retryNotBefore) continue;
    if (now - (state.lastRefreshAt ?? state.createdAt ?? now) < STREAM_FOOTER_TICK_MS) continue;
    state.footerTickPending = true;
    enqueueCardOp(sessionKey, async () => {
      try {
        if (agentStreamCards.get(sessionKey) !== state || state.finished) return;
        const ch = resolveChannel(sessionKey, { allowDefault: false });
        if (ch.type !== "feishu") return;
        await refreshAgentStreamCard(sessionKey, state, ch, { finish: false });
      } finally {
        state.footerTickPending = false;
      }
    }).catch((e: any) => {
      log("WARN", `[StreamCard] 页脚走表刷新异常 session=${sessionKey} card=${state.cardId}: ${e?.message ?? e}`);
    });
  }
}

function isStreamCardEnabled(sessionKey: string, ch: Extract<ResolvedChannel, { type: "feishu" }>): boolean {
  if (isIndependentTaskSessionKey(sessionKey, readTasksSafe())) return false;
  return daemonFlagsForSession(sessionKey, ch.rt.cfg).showThinking;
}

function isGroupFeishuChat(ch: Extract<ResolvedChannel, { type: "feishu" }>): boolean {
  if (!ch.chatId) return false;
  const chatKey = makeChatKey(ch.rt.cfg.id, ch.chatId);
  const ct = chatTypeByChatKey.get(chatKey) || chatTypeByChatKey.get(ch.chatId);
  return ct === "group";
}

/**
 * send_text/send_question 是否来自独立发消息的定时任务（独立运行，或直接通知用户的非独立任务）。
 * 任务没有会话回合去收口流式卡，出站只能是独立消息。
 * 出站目标会被换成通知群的 chatKey，任务身份只能看调用方 key；无调用方时 sessionKey 本身就是调用方（Electron 宿主直发）。
 */
function isIndependentTaskSend(sessionKey: string, invokerSessionKey: string | undefined): boolean {
  const task = findScheduledTaskBySessionKey(invokerSessionKey || sessionKey, readTasksSafe());
  return !!task && sendsStandaloneMessages(task);
}

/** 这次发送是不是 Agent 在某个会话的回合里发的：应用内可以把它并进该回合卡的当前位置。没带会话的系统通知、独立定时任务都不是 */
function isInTurnSend(sessionKey: string | undefined, invokerSessionKey: string | undefined): boolean {
  return !!sessionKey && !isIndependentTaskSend(sessionKey, invokerSessionKey);
}

/** 无活跃流式卡时先建卡，供 send_text/send_question 抢先合并（ACK 早于思考/工具）。整体入全序链。 */
async function ensureStreamCardForMcpMerge(
  sessionKey: string,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  firstBody?: string,
  byReplyTool = false,
): Promise<{ state?: AgentStreamCardState; bodyMerged: boolean }> {
  if (!isStreamCardEnabled(sessionKey, ch) && !firstBody?.trim()) return { bodyMerged: false };
  // 应用无 cardkit 权限：直接走普通消息，不白撞建卡 API
  if (ch.rt.sender?.isCardkitDenied()) return { bodyMerged: false };
  return enqueueCardOp(sessionKey, async () => {
    // firstBody 语义 = 「确保正文落卡」：链内执行，无论新建还是并入已有卡都不丢正文
    const ensured = await ensureAgentStreamCard(sessionKey, { segments: [] }, ch, firstBody, byReplyTool);
    if (!ensured.ok) {
      log("WARN", `[StreamCard] MCP 合并建卡失败: ${ensured.error ?? "unknown"}`);
      return { bodyMerged: false };
    }
    return { state: agentStreamCards.get(sessionKey), bodyMerged: ensured.bodyMerged === true };
  });
}

/** 仅允许在 enqueueCardOp 链内调用（全序保证判定与动作原子） */
async function ensureAgentStreamCard(
  sessionKey: string,
  payload: AgentStreamCardPayload,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  mcpBody?: string,
  /** mcpBody 是「发回复」工具发的 */
  byReplyTool = false,
): Promise<{ ok: boolean; cardId?: string; messageId?: string; error?: string; bodyMerged?: boolean; skipped?: boolean }> {
  if (ch.rt.sender?.isCardkitDenied()) {
    return { ok: false, error: "应用未开通 cardkit:card:write，流式卡已降级普通消息", skipped: true };
  }
  const body = mcpBody?.trim();
  const existing = agentStreamCards.get(sessionKey);
  if (existing) {
    // MCP 已建空卡时，SDK ensure 须把当前队列写入，否则会一直只有 send_* 正文
    if (payload.segments.length) {
      const prev = [...existing.lastSegments];
      existing.lastSegments = payload.segments;
      existing.finished = false;
      ensureSegmentPanelIds(existing, existing.lastSegments, prev);
      await refreshAgentStreamCard(sessionKey, existing, ch, { finish: false });
    }
    // mcpBody 语义 = 「确保这段正文落卡」：SDK 竞态先建卡时正文必须并入已有卡，
    // 绝不能静默丢弃（曾导致回复被吞：Agent 报成功但用户看不到正文）
    if (body) {
      enqueueMcpBody(sessionKey, existing, body, byReplyTool);
      const merged = await refreshAgentStreamCard(sessionKey, existing, ch, { finish: false });
      return { ok: true, cardId: existing.cardId, messageId: existing.messageId, bodyMerged: merged };
    }
    return { ok: true, cardId: existing.cardId, messageId: existing.messageId, bodyMerged: false };
  }
  const sender = ch.rt.sender!;
  const sessionFlags = daemonFlagsForSession(sessionKey, ch.rt.cfg);
  const showThinking = sessionFlags.showThinking;
  const keepPerKind = LarkSender.normalizeStreamKeepPerKind(sessionFlags.streamKeepPerKind);
  const sessionTitle = resolveReplyTitle(ch, sessionKey);
  if (!ch.chatId) return { ok: false, error: "无法解析发送目标 chatId" };
  // MCP 首段正文随建卡一次渲染到位（reply 通道，绕过 fold 防降级为思考），避免空白卡闪现
  const mcpReplies: Array<{ text: string; insertAt: number; byTool?: boolean }> = mcpBody?.trim()
    ? [{ text: mcpBody.trim(), insertAt: 0, ...(byReplyTool ? { byTool: true } : {}) }]
    : [];
  const folded: AgentStreamCardPayload = { segments: prepareStreamSegments(sessionKey, payload.segments) };
  if (mcpReplies.length) folded.segments = [...folded.segments, { type: "reply", text: mcpReplies[0].text, fromMcp: true, ...(byReplyTool ? { byReplyTool: true } : {}) }];
  const panelBoot: StreamPanelState = { panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set() };
  ensureSegmentPanelIds(panelBoot, folded.segments);
  let segments = buildCardSegmentsFromPayload(folded, { finish: false, showThinking }, panelBoot);
  // 空卡也能创建（仅会话横幅）；没有横幅时放极短占位，避免飞书拒空 body
  if (!segments.length && !sessionTitle) {
    segments = [{ type: "reply", text: "…" }];
  }
  const cardId = await sender.createStreamingCardEntity({
    showThinking,
    keepPerKind,
    segments,
    sessionTitle,
  });
  if (!cardId) return { ok: false, error: "创建流式卡片失败（检查 cardkit:card:write 权限）" };
  // 和发文件、发图片、问题卡同一条规则：群聊以回复的方式发出（引用这一轮在回应的那条用户消息），单聊直发。
  // 回复会因为目标消息被撤回等原因失败，这时退回直发，卡片不能丢
  const inboundId = replyTargets.get(normalizeSessionKey(sessionKey) || sessionKey);
  const replyTo = shouldReplyToMessage(ch, inboundId) ? inboundId : undefined;
  const sentMsgId = await sendReplyWithBackoff(
    (rid) => sender.sendCardEntity(cardId, rid, ch.chatId),
    replyTo,
    (rid) => log("INFO", `[StreamCard] 回复退避: reply=${rid} → chat_id=${ch.chatId}`),
  );
  if (sentMsgId === undefined) {
    return { ok: false, error: "发送流式卡片失败" };
  }
  const messageId = typeof sentMsgId === "string" ? sentMsgId : undefined;
  agentStreamCards.set(sessionKey, {
    cardId,
    messageId,
    sequence: 0,
    channelId: ch.rt.cfg.id,
    showThinking,
    sessionTitle,
    lastHash: payloadFingerprint(payload, false, showThinking),
    lastSegments: [...folded.segments],
    mcpReplies,
    questionBlocks: [],
    createdAt: Date.now(),
    inflight: Promise.resolve(),
    panelSeq: panelBoot.panelSeq,
    knownPanelIds: panelBoot.knownPanelIds,
    expandedPanelIds: panelBoot.expandedPanelIds,
  });
  if (messageId) trackMessageSession(messageId, sessionKey);
  rememberSessionKey(sessionKey);
  log("INFO", `[StreamCard] 已创建 session=${sessionKey} card=${cardId} msg=${messageId ?? "(none)"} segs=${payload.segments.length}${mcpReplies.length ? " +body" : ""}`);
  return { ok: true, cardId, messageId, bodyMerged: mcpReplies.length > 0 };
}


async function updateAgentStreamCard(
  sessionKey: string,
  payload: AgentStreamCardPayload,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  expectCardId?: string,
  modelLabel?: string,
): Promise<{ ok: boolean; cardId?: string; messageId?: string; error?: string; gone?: boolean; skipped?: boolean }> {
  let state = agentStreamCards.get(sessionKey);
  if (!state) {
    const ensured = await ensureAgentStreamCard(sessionKey, payload, ch);
    if (!ensured.ok) return ensured;
    return { ok: true, cardId: ensured.cardId, messageId: ensured.messageId };
  }
  // 代际校验：SDK 带的是旧卡队列（卡已被收口、当前是新卡）——丢弃，防旧时间线污染新卡
  if (expectCardId && state.cardId !== expectCardId) {
    log("INFO", `[StreamCard] update 旧卡队列已过期 expect=${expectCardId} live=${state.cardId} session=${sessionKey}`);
    return { ok: true, gone: true, cardId: state.cardId };
  }
  // 空时间线不覆盖已有内容（队列语义：空的丢弃）
  if (payload.segments.length) {
    const prev = [...state.lastSegments];
    state.lastSegments = payload.segments;
    state.finished = false;
    ensureSegmentPanelIds(state, state.lastSegments, prev);
  }
  if (modelLabel?.trim()) state.modelLabel = modelLabel.trim();
  if (!state.mcpReplies.length) {
    const fp = payloadFingerprint(buildCardMergedPayload(sessionKey, state), false, state.showThinking);
    if (fp === state.lastHash) {
      return { ok: true, cardId: state.cardId, messageId: state.messageId };
    }
  }
  // 上次整卡更新失败、还在退避期：新内容已经记在 state.lastSegments 里，放行的那一次会一并发出；收口不受这个限制
  if (state.retryNotBefore && Date.now() < state.retryNotBefore) {
    return { ok: true, skipped: true, cardId: state.cardId, messageId: state.messageId };
  }
  const ok = await refreshAgentStreamCard(sessionKey, state, ch, { finish: false });
  if (!ok) return { ok: false, cardId: state.cardId, messageId: state.messageId, error: "更新流式卡片失败" };
  return { ok: true, cardId: state.cardId, messageId: state.messageId };
}

/** 内存里没有这张卡（重启后）时，往卡上写操作用的 sequence：同一张卡上上一次用过的值 */
const orphanCardSequence = new Map<string, number>();
const ORPHAN_CARD_SEQUENCE_MAX = 200;

/**
 * 内存无卡时给飞书卡片写操作取 sequence：必须大于卡已用值（严格递增），秒级时间戳恒大于运行中用的计数器。
 * 同一秒内对同一张卡连续写（关两道题、关题再收口）时秒数会重复，飞书会拒掉后一个（300317），所以每次至少比上次大 1。
 */
function nextOrphanCardSequence(cardId: string): number {
  const next = Math.max(Math.floor(Date.now() / 1000), (orphanCardSequence.get(cardId) ?? 0) + 1);
  if (orphanCardSequence.size >= ORPHAN_CARD_SEQUENCE_MAX) {
    const oldest = orphanCardSequence.keys().next().value;
    if (oldest) orphanCardSequence.delete(oldest);
  }
  orphanCardSequence.set(cardId, next);
  return next;
}

/**
 * 页脚已经写成最终样子（正常收口过）的卡。
 * 孤儿卡收口会把页脚改写成「已中断」，但一张卡正常收口后，Electron 那边迟到或重复的 finish 也会走到孤儿路径，
 * 靠这个集合认出「这张卡已经收口过，别把它改成已中断」。只在内存里记：重启后记忆清空，
 * 那时留下的孤儿卡页脚多半还停在「运行中…」，改成「已中断」正合适。
 */
const finalizedStreamCards = new Set<string>();
const FINALIZED_STREAM_CARDS_MAX = 500;
function rememberFinalizedStreamCard(cardId: string): void {
  finalizedStreamCards.delete(cardId);
  finalizedStreamCards.add(cardId);
  if (finalizedStreamCards.size > FINALIZED_STREAM_CARDS_MAX) {
    const oldest = finalizedStreamCards.values().next().value;
    if (oldest !== undefined) finalizedStreamCards.delete(oldest);
  }
}

/**
 * daemon 内存无卡时按 cardId 收口飞书孤儿流式卡（pack/进程重启后常见）。
 * sequence 见 nextOrphanCardSequence；
 * 只关 streaming_mode 不全量 update——daemon 不知道卡内容，空 segments 会把正文冲掉。
 * markInterrupted：卡页脚还停在「运行中…」时，单独把页脚这一个元素改写成「已中断」（卡上有页脚元素，见 TURN_FOOTER_ID）；
 * 已知正常收口过的卡不改。
 */
async function finishOrphanStreamCardById(
  cardId: string,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  opts?: { markInterrupted?: boolean },
): Promise<boolean> {
  const sender = ch.rt.sender!;
  try {
    const closed = await sender.closeStreamingCard(cardId, nextOrphanCardSequence(cardId));
    // 关不掉说明卡多半已不存在（被撤回/删除），再改页脚只会多一条失败日志
    if (closed && opts?.markInterrupted && !finalizedStreamCards.has(cardId)) {
      const footer = LarkSender.turnFooterMarkdown(buildTurnFooter({ status: "interrupted" }));
      await sender.replaceCardElement(cardId, LarkSender.TURN_FOOTER_ID, LarkSender.turnFooterElement(footer), nextOrphanCardSequence(cardId));
    }
    return closed;
  } catch (e: any) {
    log("WARN", `[StreamCard] 孤儿卡收口失败 card=${cardId}: ${e?.message ?? e}`);
    return false;
  }
}

/** 收口时 run 还活着、页脚写着「保活中」的卡，每个会话至多一张 */
const standbyStreamCards = new Map<string, AgentStreamCardState>();

function rememberStandbyStreamCard(sessionKey: string, state: AgentStreamCardState): void {
  if (!state.standby) return;
  const prev = standbyStreamCards.get(sessionKey);
  if (prev && prev !== state) void clearStandbyStreamCard(sessionKey);
  standbyStreamCards.set(sessionKey, state);
}

/**
 * run 结束了或下一轮开始了：把最近一张「保活中」卡的页脚改回去。只改页脚这一个元素，
 * 不重画整卡——整卡要按当时的会话状态重建，旧卡上会混进新一轮的内容。
 */
function clearStandbyStreamCard(sessionKey: string): Promise<void> {
  const state = standbyStreamCards.get(sessionKey);
  if (!state) return Promise.resolve();
  standbyStreamCards.delete(sessionKey);
  return enqueueCardOp(sessionKey, async () => {
    state.standby = false;
    const ch = resolveChannel(sessionKey, { allowDefault: false });
    if (ch.type !== "feishu" || !ch.rt.sender) return;
    const sender = ch.rt.sender;
    const run = async (): Promise<void> => {
      state.sequence += 1;
      const footer = LarkSender.turnFooterElement(cardFooterMarkdown(sessionKey, state, true));
      const ok = await sender.replaceCardElement(state.cardId, LarkSender.TURN_FOOTER_ID, footer, state.sequence);
      // 卡上还挂着未答的问题时没有页脚元素，改不了是正常的；答完整卡重画时页脚已经是新的
      if (!ok) log("INFO", `[StreamCard] 撤掉「保活中」页脚没成功 session=${sessionKey} card=${state.cardId}`);
    };
    const next = state.inflight.then(run, run);
    state.inflight = next.then(() => undefined, () => undefined);
    await next;
  });
}

async function finishAgentStreamCard(
  sessionKey: string,
  payload: AgentStreamCardPayload,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  expectCardId?: string,
  modelLabel?: string,
  interrupted?: boolean,
  standby?: boolean,
): Promise<{ ok: boolean; cardId?: string; messageId?: string; error?: string; skipped?: boolean }> {
  const state = agentStreamCards.get(sessionKey);
  if (!state) {
    if (expectCardId) {
      const ok = await finishOrphanStreamCardById(expectCardId, ch, { markInterrupted: true });
      if (ok) log("INFO", `[StreamCard] 已收口孤儿卡 card=${expectCardId} session=${sessionKey}`);
      return { ok, cardId: expectCardId };
    }
    return { ok: true };
  }
  // 延迟 finish 常晚于下一轮建卡：必须按 cardId 对齐，否则会误杀新卡导致「一切多条」
  if (expectCardId && state.cardId !== expectCardId) {
    log("INFO", `[StreamCard] finish 忽略过期卡 expect=${expectCardId} live=${state.cardId} session=${sessionKey}`);
    return { ok: true, skipped: true, cardId: expectCardId };
  }
  if (!expectCardId) {
    const age = Date.now() - (state.createdAt || 0);
    if (age < 3000) {
      log("WARN", `[StreamCard] finish 无 cardId 且卡过新(${age}ms)，跳过防误杀 session=${sessionKey} card=${state.cardId}`);
      return { ok: true, skipped: true, cardId: state.cardId };
    }
  }
  // 空时间线不覆盖（队列语义：空的丢弃），避免收口把卡冲短
  if (payload.segments.length) {
    const prev = [...state.lastSegments];
    state.lastSegments = payload.segments;
    ensureSegmentPanelIds(state, state.lastSegments, prev);
  }
  if (modelLabel?.trim()) state.modelLabel = modelLabel.trim();
  if (interrupted) state.interrupted = true;
  if (standby) state.standby = true;
  // 未决问题：同样 finish 剥块/停 streaming，卡仍存活待点选
  if (hasOpenQuestionBlock(state)) {
    const ok = await refreshAgentStreamCard(sessionKey, state, ch, { finish: true });
    if (ok) rememberStandbyStreamCard(sessionKey, state);
    log("INFO", `[StreamCard] finish 收口（保留未决问题卡） session=${sessionKey} card=${state.cardId}`);
    return { ok, skipped: true, cardId: state.cardId, messageId: state.messageId };
  }
  // 摘卡收口；此后到达链上的 send_* 走新卡，旧队列 ensure/update 按 sealAt 拒绝
  agentStreamCards.delete(sessionKey);
  markCardSealed(sessionKey);
  const ok = await refreshAgentStreamCard(sessionKey, state, ch, { finish: true });
  if (!ok) {
    // 状态已摘，再失败就没人能关这张卡了：至少把 streaming 灭掉，不留转圈的孤儿卡
    await finishOrphanStreamCardById(state.cardId, ch);
    return { ok: false, cardId: state.cardId, messageId: state.messageId, error: "结束流式卡片失败" };
  }
  rememberStandbyStreamCard(sessionKey, state);
  const result = { ok: true, cardId: state.cardId, messageId: state.messageId };
  log("INFO", `[StreamCard] 已结束 session=${sessionKey} card=${result.cardId}`);
  return result;
}

/**
 * 消息送达（含重投）：收口当前卡，后续回复走新卡。入全序链执行。
 * 卡上还开着的题不在这里关：送达只说明新一轮开始，不代表用户放弃了这些题。
 * 它们留在旧卡上继续可点（登记里有卡号和题目快照，点选走就地作答）；只有用户在那一轮结束后打字，才会被关掉。
 * 投递路径必须 await 完成后再响应 poll——顺序保证「收口时刻早于 Agent 收到消息」，
 * 新回合队列的诞生时间恒晚于收口时间，建卡放行不再依赖毫秒时序。
 */
function sealActiveStreamCardOnDelivery(sessionKey: string): Promise<void> {
  return enqueueCardOp(sessionKey, async () => {
    const state = agentStreamCards.get(sessionKey);
    if (!state) return;
    agentStreamCards.delete(sessionKey);
    markCardSealed(sessionKey);
    const ch = resolveChannel(sessionKey, { allowDefault: false });
    if (ch.type !== "feishu") return;
    const ok = await refreshAgentStreamCard(sessionKey, state, ch, { finish: true });
    if (!ok) {
      log("WARN", `[StreamCard] 消息送达收口失败 session=${sessionKey} card=${state.cardId}`);
      await finishOrphanStreamCardById(state.cardId, ch);
    }
  });
}

/**
 * 用户撤回了处理中的消息：摘掉该会话当前流式卡并撤回卡片消息。入全序链执行；
 * markCardSealed 让旧回合队列随后到达的 update/finish 按 sealAt 作废，不会把卡重建出来。
 */
function retractActiveStreamCard(rt: ChannelRuntime, sessionKey: string): Promise<void> {
  return enqueueCardOp(sessionKey, async () => {
    const state = agentStreamCards.get(sessionKey);
    if (!state) return;
    agentStreamCards.delete(sessionKey);
    markCardSealed(sessionKey);
    if (!state.messageId) {
      log("WARN", `[StreamCard] 撤回流式卡: 卡无 messageId，无法撤回 session=${sessionKey} card=${state.cardId}`);
      return;
    }
    cardQuestionMap.delete(state.messageId);
    scheduleCardQuestionSave();
    const ok = await rt.sender!.deleteMessage(state.messageId);
    log(ok ? "INFO" : "WARN", `[StreamCard] 撤回流式卡${ok ? "完成" : "失败"} session=${sessionKey} card=${state.cardId} msg=${state.messageId}`);
  });
}


// ── 卡片按钮回调 ─────────────────────────────────────────

interface CardQuestionEntry {
  text: string; displayBody?: string; options: string[]; sessionKey?: string; chatKey?: string;
  createdAt: number; title?: CardTitle; isStreamCard?: boolean; questionBlockId?: string;
  /** 多选题：勾选框直接写选项全文；这里记「这是多选题」 */
  multi?: boolean;
  /**
   * 题卡是不是翻页版（一次一题，点选都回调、草稿存在 daemon）。没有 = 升级前发出的表单版 / 按钮版旧卡，
   * 重启后点选、关题仍走旧卡的改法。流式卡的草稿在各题快照里，独立题卡只有一道题，草稿记在这条登记上。
   */
  paged?: boolean;
  draft?: QuestionPageDraft;
  /** 流式卡翻到哪道题（题块 ID）：重启后内存里的游标没了，翻页版的卡靠它按用户翻到的那页画回 */
  cursor?: string;
  /**
   * 流式卡里的题：CardKit 卡片 ID 和这张卡上各题的快照（同一张卡的多道题共用这一条登记，按 messageId 存）。
   * 进程重启后内存里的流式卡没了，关题和点选都靠这两样把卡上的题就地改掉，不动卡里的思考、工具和正文。
   * 旧版本存下的登记没有这两项，那种卡只能在点选时提示已过期。
   */
  cardId?: string;
  blocks?: StreamQuestionSnapshot[];
  /** 最近一次点选这张卡的人：答案要等这一轮结束才交给 Agent，交的时候点选事件早已过去 */
  operatorOpenId?: string;
  /** 用户打字时这张卡上已选的答案和没选的题已汇总交给了 Agent，没选的题正在关：此后不再按「选完」交第二遍 */
  answersDelivered?: boolean;
}
const cardQuestionMap = new Map<string, CardQuestionEntry>();
const CARD_QUESTION_MAX = 500;
/** 点选后答案要等 Agent 这一轮说完才提交：接在「已选择: X」后面提示用户 */
const QUESTION_WAIT_TOAST_SUFFIX = "，AI 说完后一起提交";
/** 群里别人点了不是问他的题：只提示，不改卡、不入队 */
const NOT_YOUR_QUESTION_TOAST = "这道题是问另一位成员的，请让他本人选择";
const STOP_TURN_DENIED_TOAST = "只有提问的人和主用户能停止";
const STOP_TURN_ENDED_TOAST = "这一轮已经结束";
const END_STANDBY_DENIED_TOAST = "只有提问的人和主用户能结束保活";
/** 独立题卡（不在流式卡里）只有一道题，勾选框 name 前缀固定即可 */
const STANDALONE_FORM_PREFIX = "qm";
const MULTI_LEGACY_CARD_TOAST = "这张多选卡是旧版样式，已失效，请直接回复选项文字，或让 Agent 重新提问";
const MULTI_NO_CHOICES_TOAST = "没读到勾选内容（旧版卡片或飞书客户端过旧），请直接回复选项文字，或让 Agent 重新提问";

/** 问题块稳定元素 ID：q_ + blockId 短哈希=10 字符（element_id 上限 20），全量渲染与点选 surgical 更新同源 */
function streamQuestionElementId(blockId: string): string {
  return `q_${hashStreamPart(String(blockId)).slice(0, 8)}`;
}

type QuestionSegment = Extract<AgentStreamSegment, { type: "question" }>;

/** 还没答、也没关掉的题 */
function isOpenQuestion(q: Pick<QuestionSegment, "answered" | "closedNote">): boolean {
  return !q.answered && !q.closedNote;
}

/** 问题卡一页的组件 ID：一张卡上只有一页，整卡刷新和重启后就地替换都靠这个固定 ID */
const QUESTION_PAGE_ELEMENT_ID = "q_page";

/**
 * 问题卡一页的内容：单选题把选项文字接在题干下面、按钮只写字母；多选题勾选框直接写选项全文。
 * 回调值带着渲染时的未决题数 n：提交时只答用户看到的这 n 道，渲染之后才发出的题（还没画到卡上）不会被顺手当成跳过。
 * blockId 缺省 = 独立题卡（只有一道题，不在流式卡里）。
 */
function questionPageView(
  q: { blockId?: string; text: string; options: string[]; multi?: boolean },
  draft: QuestionPageDraft,
  index: number,
  total: number,
  sessionKey: string | undefined,
): QuestionPageView {
  const stem = questionDisplayBody(q.text);
  const titled = total > 1 ? `<font color='grey'>${index + 1}/${total}</font>　${stem}` : stem;
  return {
    elementId: QUESTION_PAGE_ELEMENT_ID,
    body: q.multi ? titled : questionBodyText(titled, q.options),
    multi: !!q.multi,
    options: q.options.map((o, i) => ({ label: q.multi ? o : questionOptionLetter(i), picked: draft.picked.includes(o) })),
    skipped: draft.skip,
    manualOpen: draft.manualOpen,
    manual: draft.manual,
    nav: pageNav(index, total, !!q.multi),
    action: { kind: "qp", ...(sessionKey ? { sk: sessionKey } : {}), ...(q.blockId ? { b: q.blockId } : {}), n: total },
  };
}

/** 画一页 / 一行记录要用的题：活卡的题块、渲染用的题段、重启后登记里的题快照都满足 */
type PageQuestionSource = Pick<StreamQuestionBlock, "blockId" | "text" | "options" | "multi" | "draft" | "answered" | "closedNote">;

/** 卡上未决的题合成的一页（一次一题）：画在第一道未决题的位置，翻到哪页看游标 */
function openQuestionsPageSegment(questions: PageQuestionSource[], cursorId: string | undefined, sessionKey?: string): { type: "question"; page: QuestionPageView } {
  const index = currentPageIndex(questions.map((q) => q.blockId), cursorId);
  const q = questions[index];
  return { type: "question", page: questionPageView(q, q.draft ?? emptyPageDraft(), index, questions.length, sessionKey) };
}

/** 一道题答完 / 被关闭后在原位留下的记录：紧挨着前一条记录的，并进同一个灰框 */
function appendQuestionRecord(out: CardBodySegment[], q: PageQuestionSource): void {
  const row = questionRecordParts(q);
  const last = out.at(-1);
  if (last?.type === "question" && "records" in last) {
    last.records.rows.push(row);
    return;
  }
  out.push({ type: "question", records: { elementId: streamQuestionElementId(q.blockId), rows: [row] } });
}

/** 表单里勾选框、跳过、输入框 name 的前缀：流式卡里同卡可能有多道题，用题块 ID 区分；独立卡只有一道题 */
function questionFormPrefix(blockId: string | undefined): string {
  return blockId ? streamQuestionElementId(blockId) : STANDALONE_FORM_PREFIX;
}

/** 问题正文：有选项拼选项表，无选项原文；全量渲染与 surgical 共用一份 */
function questionBodyText(text: string, options: string[]): string {
  return options?.length ? questionBodyWithOptions(text, options) : text;
}

/** 作答的是哪道题：判断答案是点选项得来的、跳过、还是手动输入的。拿不到题（登记已淘汰）就当点选 */
type AnsweredQuestion = { options: readonly string[]; multi?: boolean };
function questionAnswerKind(answer: string, q: AnsweredQuestion | undefined): AnswerKind {
  return q ? answerKind(answer, q.options, !!q.multi) : (isSkipAnswer(answer) ? "skip" : "option");
}

/** 手动输入的文字显示在卡片灰字里：压成一行、截短，免得把卡撑大 */
const ANSWER_FOOTER_MAX_CHARS = 200;

/** 作答后卡片上的灰字：点选项 / 跳过 / 手动输入各写各的 */
function answeredQuestionFooter(answer: string, q?: AnsweredQuestion): string {
  const kind = questionAnswerKind(answer, q);
  if (kind === "skip") return "⏭️ 已跳过";
  if (kind === "custom") {
    const oneLine = answer.replace(/\s*\n\s*/g, " ").trim();
    return `✅ 你的回答: ${oneLine.length > ANSWER_FOOTER_MAX_CHARS ? `${oneLine.slice(0, ANSWER_FOOTER_MAX_CHARS)}…` : oneLine}`;
  }
  return `✅ 已选择: **${answer}**`;
}

/** 作答后飞书弹的提示（不含「AI 说完后一起提交」那段后缀） */
function answeredQuestionToast(answer: string, q?: AnsweredQuestion): string {
  const kind = questionAnswerKind(answer, q);
  if (kind === "skip") return "已跳过";
  return `${kind === "custom" ? "已提交" : "已选择"}: ${answer.slice(0, 30)}`;
}
function cardQuestionFilePath(): string {
  if (!APP_DATA_DIR) return path.join(sessionStateDir("."), "card-questions.json");
  ensureSessionLayoutMigrated(APP_DATA_DIR);
  const global = globalCardQuestionsPath(APP_DATA_DIR);
  const legacy = path.join(sessionStateDir(APP_DATA_DIR), "card-questions.json");
  if (fs.existsSync(global)) return global;
  if (fs.existsSync(legacy)) return legacy;
  return global;
}
let cardQuestionSaveTimer: NodeJS.Timeout | null = null;

function loadCardQuestions(): void {
  try {
    const cardFile = cardQuestionFilePath();
    if (!APP_DATA_DIR || !fs.existsSync(cardFile)) return;
    const raw = JSON.parse(fs.readFileSync(cardFile, "utf-8")) as Record<string, CardQuestionEntry>;
    const now = Date.now();
    let n = 0;
    for (const [id, entry] of Object.entries(raw)) {
      if (!entry?.text || !id) continue;
      // 丢弃超过 24h 的未决卡，避免永久堆积
      if (entry.createdAt && now - entry.createdAt > 24 * 3600_000) continue;
      cardQuestionMap.set(id, entry);
      n++;
    }
    log("INFO", `[CardQ] 未决问题卡已恢复: ${n}`);
  } catch (e: any) {
    log("WARN", `[CardQ] 恢复失败: ${e?.message ?? e}`);
  }
}

function scheduleCardQuestionSave(): void {
  if (!APP_DATA_DIR || cardQuestionSaveTimer) return;
  cardQuestionSaveTimer = setTimeout(() => {
    cardQuestionSaveTimer = null;
    try {
      const data = Object.fromEntries(cardQuestionMap);
      const cardFile = cardQuestionFilePath();
      fs.mkdirSync(path.dirname(cardFile), { recursive: true });
      fs.writeFileSync(cardFile + ".tmp", JSON.stringify(data));
      fs.renameSync(cardFile + ".tmp", cardFile);
    } catch { /* ignore */ }
  }, 500);
  cardQuestionSaveTimer.unref?.();
}

function handleMessageRecalled(rt: ChannelRuntime, messageId: string, chatId: string, recallType?: string): void {
  try {
    const { removed, sessionKeys, processingSessionKeys } = deleteQueueMessagesByMessageId(messageId);
    if (cardQuestionMap.has(messageId)) {
      cardQuestionMap.delete(messageId);
      scheduleCardQuestionSave();
    }
    if (removed > 0) {
      log("INFO", `[${rt.cfg.name}] 消息已撤回，移出队列 ${removed} 条 messageId=${messageId} chat=${chatId} recall=${recallType ?? "?"}`);
      for (const sk of sessionKeys) broadcastQueueEvent(sk);
      // 处理中的消息被撤回：先摘卡再通知停 AI，避免停止流程把卡收口后再也找不到 messageId
      for (const sk of processingSessionKeys) {
        void retractActiveStreamCard(rt, normalizeSessionKey(sk))
          .catch((e: any) => log("WARN", `[${rt.cfg.name}] 撤回流式卡异常 session=${sk}: ${e?.message ?? e}`))
          .finally(() => broadcastMessageRecalledEvent(sk));
      }
    } else {
      log("DEBUG", `[${rt.cfg.name}] 消息撤回（队列无匹配）messageId=${messageId} chat=${chatId} recall=${recallType ?? "?"}`);
    }
  } catch (e: any) {
    log("WARN", `[${rt.cfg.name}] 撤回处理失败: ${e?.message ?? e}`);
  }
}

/**
 * 撤回事件（im.message.recalled_v1）要在开发者后台单独订阅，没订阅就一条都收不到，处理中的消息撤了也没人知道。
 * 回复用户消息时飞书说它已撤回（230011）是另一条不依赖订阅的线索：走和撤回事件同一套处理。
 */
function wireReplyTargetRecalled(rt: ChannelRuntime): void {
  const sender = rt.sender;
  if (!sender) return;
  sender.onReplyTargetRecalled = (messageId, chatId) => {
    log("INFO", `[${rt.cfg.name}] 回复时飞书提示目标消息已撤回(230011)，按撤回处理 messageId=${messageId}`);
    handleMessageRecalled(rt, messageId, chatId ?? "", "reply_target_recalled");
  };
}

function rememberCardQuestion(messageId: string, entry: CardQuestionEntry): void {
  if (cardQuestionMap.size >= CARD_QUESTION_MAX) {
    const oldest = cardQuestionMap.keys().next().value;
    if (oldest) cardQuestionMap.delete(oldest);
  }
  cardQuestionMap.set(messageId, entry);
  scheduleCardQuestionSave();
}

// ── 通用表单卡（send_form）的登记：和题卡同一套收口 ──────────────────────────────
// 一张表按 formId 存（回调值里带 formId），messageId 只是发送后回填的附带信息。
// 落盘独立一个文件 generic-forms.json（内部全局目录），重启后未过期的表单还能接着交。

interface GenericFormEntry {
  formId: string
  /** 发送成功后回填的卡片消息 ID；回复成功但没回 ID 时为缺省，首次回调时补上 */
  messageId?: string
  sessionKey?: string
  chatKey?: string
  /** 发起这一轮的发言人：默认只有他本人和管理员能提交（submitByAnyone 的表除外） */
  owner?: string
  /** 发表单时所在的那一轮；独立任务的表单没有轮次，提交即交 */
  round?: string
  spec: GenericFormSpec
  createdAt: number
  /** 已提交：给 Agent 的文本和按 key 存的机器值 */
  submittedText?: string
  submittedValues?: Record<string, string | string[]>
  submittedBy?: string
  /** 提交文本已经交出去了（原地等待的工具结果，或排进队列的消息），只许交一次 */
  delivered?: boolean
  /** 没等到提交就被打字代替而关闭 */
  closed?: boolean
}

const genericForms = new Map<string, GenericFormEntry>();
const GENERIC_FORM_MAX = 200;
const GENERIC_FORM_EXPIRE_MS = 24 * 3600_000;

function genericFormFilePath(): string {
  if (!APP_DATA_DIR) return path.join(sessionStateDir("."), "generic-forms.json");
  return globalGenericFormsPath(APP_DATA_DIR);
}
let genericFormSaveTimer: NodeJS.Timeout | null = null;

function loadGenericForms(): void {
  try {
    const file = genericFormFilePath();
    if (!APP_DATA_DIR || !fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, GenericFormEntry>;
    const now = Date.now();
    let n = 0;
    for (const [formId, entry] of Object.entries(raw)) {
      if (!entry?.spec?.title || !Array.isArray(entry.spec.fields) || entry.spec.fields.length === 0) continue;
      if (entry.createdAt && now - entry.createdAt > GENERIC_FORM_EXPIRE_MS) continue;
      genericForms.set(entry.formId || formId, entry);
      n++;
    }
    if (n > 0) log("INFO", `[GenericForm] 未决表单卡已恢复: ${n}`);
  } catch (e: any) {
    log("WARN", `[GenericForm] 恢复失败: ${e?.message ?? e}`);
  }
}

function scheduleGenericFormSave(): void {
  if (!APP_DATA_DIR || genericFormSaveTimer) return;
  genericFormSaveTimer = setTimeout(() => {
    genericFormSaveTimer = null;
    try {
      const file = genericFormFilePath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + ".tmp", JSON.stringify(Object.fromEntries(genericForms)));
      fs.renameSync(file + ".tmp", file);
    } catch { /* ignore */ }
  }, 500);
  genericFormSaveTimer.unref?.();
}

function rememberGenericForm(entry: GenericFormEntry): void {
  if (genericForms.size >= GENERIC_FORM_MAX) {
    const oldest = genericForms.keys().next().value;
    if (oldest) genericForms.delete(oldest);
  }
  genericForms.set(entry.formId, entry);
  scheduleGenericFormSave();
}

/** 按 formId 找登记；回调没带 formId 时按卡片消息 ID 反查 */
function findGenericForm(formId: string | undefined, messageId: string): GenericFormEntry | undefined {
  if (formId && genericForms.has(formId)) return genericForms.get(formId);
  if (!messageId) return undefined;
  for (const entry of genericForms.values()) {
    if (entry.messageId === messageId) return entry;
  }
  return undefined;
}

/** 把一张已关闭的表单卡定格（失败只记日志，不影响已结算的等待） */
function sealGenericFormCard(entry: GenericFormEntry): void {
  if (!entry.messageId) return;
  const ch = entry.sessionKey
    ? resolveChannel(entry.sessionKey, { allowDefault: false })
    : entry.chatKey ? resolveChannel(entry.chatKey, { allowDefault: false }) : undefined;
  if (!ch || ch.type !== "feishu" || !ch.rt.sender) return;
  void ch.rt.sender.patchCard(entry.messageId, "⌛ 表单已关闭", entry.spec.title)
    .then((ok) => { if (!ok) log("WARN", `[GenericForm] 关闭卡面更新失败 form=${entry.formId}`); })
    .catch((e: any) => log("WARN", `[GenericForm] 关闭卡面异常 form=${entry.formId}: ${e?.message ?? e}`));
}

/** 通用表单的阻塞等待目标：提交了就把提交文本当工具结果交回；被打字代替就关表；点叉关闭同样关表，只是结算口径不同 */
function genericFormWaitTarget(entry: GenericFormEntry): WaitTarget {
  return {
    tag: entry.formId,
    takeIfComplete: () => {
      if (entry.delivered || entry.closed || !entry.submittedText) return undefined;
      entry.delivered = true;
      scheduleGenericFormSave();
      return entry.submittedText;
    },
    closeOnTyped: (mayClose) => {
      if (entry.delivered || entry.closed || entry.submittedText) return undefined;
      if (!mayClose(entry.owner)) return undefined;
      entry.closed = true;
      scheduleGenericFormSave();
      sealGenericFormCard(entry);
      return {};
    },
    closeOnDismiss: (mayClose) => {
      if (entry.delivered || entry.closed || entry.submittedText) return undefined;
      if (!mayClose(entry.owner)) return undefined;
      // 卡面由 dismiss 回调当场换成「菜单已关闭」，这里不再 patch 一次
      entry.closed = true;
      scheduleGenericFormSave();
      return { text: "用户关闭了表单。" };
    },
  };
}

function expireOpenCardQuestions(chatKey: string, note: string): void {
  if (!chatKey) return;
  const targets: { messageId: string; entry: CardQuestionEntry }[] = [];
  for (const [messageId, entry] of cardQuestionMap) {
    const ck = entry.chatKey || (entry.sessionKey ? chatIdFromSessionKey(entry.sessionKey) : undefined);
    if (ck === chatKey) targets.push({ messageId, entry });
  }
  if (targets.length === 0) {
    if (cardQuestionMap.size > 0) {
      log("INFO", `关闭问题卡片: 本聊天无登记 (chat=${chatKey}, map=${cardQuestionMap.size})`);
    }
    return;
  }
  const ch = resolveChannel(chatKey, { allowDefault: false });
  if (ch.type !== "feishu" || !ch.rt.sender) {
    log("WARN", `关闭问题卡片: 通道不可用，保留登记以便重试 (chat=${chatKey}, n=${targets.length})`);
    return;
  }
  const sender = ch.rt.sender;
  let closed = 0;
  for (const { messageId, entry } of targets) {
    void (async () => {
      const ok = await sealQuestionCardByMessageId(messageId, entry, note)
        || await sender.patchCard(messageId, entry.displayBody ?? questionDisplayBody(entry.text, 120), entry.title, `⌛ _${note}_`);
      if (ok) {
        cardQuestionMap.delete(messageId);
        scheduleCardQuestionSave();
      } else {
        log("WARN", `关闭问题卡片未成功，保留登记: ${messageId}`);
      }
    })().catch((e: any) => log("WARN", `关闭问题卡片失败: ${e?.message ?? e}`));
    closed++;
  }
  log("INFO", `已请求关闭 ${closed} 张未决问题卡片 (chat=${chatKey})`);
}

/** 按 messageId 定位活跃流式卡并在全序链内收口（题干进正文 + 状态行 footer）；无匹配卡返回 false */
async function sealQuestionCardByMessageId(messageId: string, entry: CardQuestionEntry, note: string): Promise<boolean> {
  let hitSk: string | undefined;
  for (const [sk, state] of agentStreamCards) {
    if (state.messageId === messageId) { hitSk = sk; break; }
  }
  if (!hitSk) return false;
  const sk = hitSk;
  return enqueueCardOp(sk, async () => {
    const state = agentStreamCards.get(sk);
    if (!state || state.messageId !== messageId) return false;
    // 问题已关/已答但 map 残留：不 seal 活卡，让 expire 路径只清 map
    if (!hasOpenQuestionBlock(state)) return false;
    for (const b of state.questionBlocks ?? []) {
      if (!b.answered && !b.closedNote) b.closedNote = note;
    }
    const sch = resolveChannel(sk, { allowDefault: false });
    if (sch.type !== "feishu") return false;
    return refreshAgentStreamCard(sk, state, sch, { finish: false });
  });
}

/**
 * Agent 撤回本轮自己发在流式卡里的题：按题号找到、还没作答的，标成「AI 已撤回」再刷卡，登记快照同步。
 * 卡没刷成功就把标记退回去并报错：卡上还开着的题和内存里不一致，比撤回失败更糟。
 */
async function withdrawStreamQuestions(
  sessionKey: string,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  nos: readonly number[],
): Promise<WithdrawResult[]> {
  return enqueueCardOp(sessionKey, async () => {
    const state = agentStreamCards.get(sessionKey);
    const round = questionRounds.current(sessionKey);
    const withdrawn: StreamQuestionBlock[] = [];
    const results = nos.map((no): WithdrawResult => {
      const block = state?.questionBlocks.find((b) => b.round === round && b.no === no);
      const outcome = withdrawOutcome(block);
      if (block && outcome === "withdrawn") {
        block.closedNote = WITHDRAW_NOTE;
        withdrawn.push(block);
      }
      return { no, outcome };
    });
    if (!state || withdrawn.length === 0) return results;
    const refreshed = await refreshAgentStreamCard(sessionKey, state, ch, { finish: false })
      || await refreshAgentStreamCard(sessionKey, state, ch, { finish: false });
    if (!refreshed) {
      for (const block of withdrawn) delete block.closedNote;
      throw new Error("飞书卡片刷新失败，撤回没有生效，请稍后重试");
    }
    syncQuestionEntrySnapshot(state.messageId, state);
    return results;
  });
}

/** 把活流式卡按当前题块状态刷一遍（用户打字关掉没选的题后，卡上要跟着收起来）。失败只记日志 */
async function refreshStreamQuestionCard(sessionKey: string): Promise<void> {
  const ch = resolveChannel(sessionKey, { allowDefault: false });
  if (ch.type !== "feishu") return;
  await enqueueCardOp(sessionKey, async () => {
    const state = agentStreamCards.get(sessionKey);
    if (!state) return;
    const ok = await refreshAgentStreamCard(sessionKey, state, ch, { finish: false })
      || await refreshAgentStreamCard(sessionKey, state, ch, { finish: false });
    if (ok) syncQuestionEntrySnapshot(state.messageId, state);
    else log("WARN", `[send-question] 用户打字关掉题后刷卡失败，卡上的选项还开着 session=${sessionKey}`);
  });
}

/**
 * 阻塞式提问（飞书流式卡）：把这一轮里指定题号的几道题当作一批来等（见 question-wait）。
 * 答完了就把这批题标成已交付：卡上的样子不变，只是这一轮结束时不再作为消息交第二遍。
 * 用户打字时已选的同样标成已交付，没选的关掉并刷卡。题不在这一轮的活卡里返回 undefined。
 */
function streamQuestionWaitTarget(sessionKey: string, nos: readonly number[]): WaitTarget | undefined {
  const round = questionRounds.current(sessionKey);
  const wanted = new Set(nos);
  const batch = (): StreamQuestionBlock[] =>
    (agentStreamCards.get(sessionKey)?.questionBlocks ?? []).filter((b) => b.round === round && b.no !== undefined && wanted.has(b.no));
  if (batch().length !== wanted.size) return undefined;
  const pending = (): StreamQuestionBlock[] => batch().filter(isQuestionBlockPending);
  const syncEntry = (): void => {
    const state = agentStreamCards.get(sessionKey);
    if (state) syncQuestionEntrySnapshot(state.messageId, state);
  };
  return {
    takeIfComplete: () => {
      const blocks = pending();
      if (blocks.length === 0 || blocks.some((b) => !b.answered)) return undefined;
      for (const b of blocks) b.delivered = true;
      syncEntry();
      return formatStreamQuestionBatchSummary(blocks);
    },
    closeOnTyped: (mayClose) => {
      const blocks = pending();
      if (blocks.length === 0 || !blocks.every((b) => mayClose(b.owner))) return undefined;
      const text = formatQuestionBatchSummary(blocks.map((b) => ({ text: questionDisplayBody(b.text), answered: b.answered, closed: !b.answered })));
      for (const b of blocks) {
        if (b.answered) b.delivered = true;
        else b.closedNote = "问题已关闭";
      }
      syncEntry();
      if (blocks.some((b) => !b.answered)) void refreshStreamQuestionCard(sessionKey);
      return { text };
    },
  };
}

/**
 * 把图片并进这个会话正在进行的流式卡，显示在发出时的位置（和问题块、MCP 正文同一套叠加）。
 * 没有进行中的卡（没有，或这个回合已收口）、读不出图片尺寸、上传失败、刷卡失败返回 false，调用方改发独立图片消息：
 * 图片不会丢，只是不在卡里。刷卡失败时把图片块退回去，卡停在上一帧，不留飞书不认的内容。
 */
export async function embedImageInStreamCard(
  sessionKey: string,
  ch: Extract<ResolvedChannel, { type: "feishu" }>,
  imagePath: string,
): Promise<boolean> {
  const liveStream = () => {
    const stream = agentStreamCards.get(sessionKey);
    return stream && !stream.finished ? stream : undefined;
  };
  // 没有进行中的卡就不必读、不必上传了（调用方改发独立图片时会自己上传）；进了链之后还要再看一次，上传期间卡可能已经收口
  if (!liveStream()) return false;
  // 先读尺寸再上传：读不出就不白传一次
  const size = await readImageFileSize(imagePath);
  if (!size) {
    log("WARN", `[send-image] 读不出图片尺寸，改发独立消息 path=${imagePath}`);
    return false;
  }
  const imageKey = await ch.rt.sender!.uploadImage(imagePath);
  if (!imageKey) return false;
  return enqueueCardOp(sessionKey, async () => {
    const stream = liveStream();
    if (!stream) return false;
    const block: StreamImageBlock = { imageKey, ...size, insertAt: buildCardBaseSegments(sessionKey, stream).length };
    stream.imageBlocks = [...(stream.imageBlocks ?? []), block];
    if (await refreshAgentStreamCard(sessionKey, stream, ch, { finish: false })) return true;
    stream.imageBlocks = stream.imageBlocks.filter((b) => b !== block);
    log("WARN", `[send-image] 流式卡刷新失败，图片改发独立消息 session=${sessionKey}`);
    return false;
  });
}

/** 问题卡正文（发题/终态共用）；Agent text 原样上卡，仅 trim / 可选截断 */
function questionDisplayBody(raw: string, maxLen?: number): string {
  let t = raw.trim();
  if (maxLen && maxLen > 0 && t.length > maxLen) t = `${t.slice(0, maxLen)}…`;
  return t;
}

function questionOptionLetter(i: number): string {
  return i < 26 ? String.fromCharCode(65 + i) : String(i + 1);
}

/** 题干 markdown + 选项全文列表（作答后定格的卡面、微信降级文本用） */
function questionBodyWithOptions(raw: string, options: string[], maxLen?: number): string {
  const body = questionDisplayBody(raw, maxLen);
  if (!options.length) return body;
  const list = options
    .map((o, i) => `**${questionOptionLetter(i)}.** ${o}`)
    .join("\n");
  return body ? `${body}\n\n${list}` : list;
}

/** @deprecated 用 questionDisplayBody；保留别名防漏改 */
function questionBrief(questionText: string, maxLen?: number): string {
  return questionDisplayBody(questionText, maxLen);
}

function closedQuestionFooter(_questionText: string, note: string): string {
  return `⌛ _${note}_`;
}

/** 已失效（用户打字关掉 / AI 撤回）的题：默认折叠，标题栏直接写原因（折叠后看不到面板里的 footer） */
type ClosedQuestionPanel = { expanded: false; headerTitle: string };
function closedQuestionPanel(note: string): ClosedQuestionPanel {
  return { expanded: false, headerTitle: `⌛ ${note}` };
}

/** 流式卡当前各题的快照（随未决问题登记存盘，重启后靠它认出卡上的题） */
function snapshotQuestionBlocks(blocks: StreamQuestionBlock[]): StreamQuestionSnapshot[] {
  return blocks.map((b) => ({
    blockId: b.blockId,
    text: b.text,
    options: [...b.options],
    ...(b.answered ? { answered: b.answered } : {}),
    ...(b.closedNote ? { closedNote: b.closedNote } : {}),
    ...(b.delivered ? { delivered: true } : {}),
    ...(b.draft ? { draft: { ...b.draft, picked: [...b.draft.picked] } } : {}),
    ...(b.multi ? { multi: true } : {}),
    ...(b.round ? { round: b.round } : {}),
    ...(b.owner ? { owner: b.owner } : {}),
  }));
}

/**
 * 流式卡发出一道题：按卡片消息号登记。同一张卡的多道题共用这一条登记（后发的覆盖先发的），
 * 所以登记里除了最新一题的内容，还带上卡号和这张卡上各题的快照——重启后靠它们认出卡上有哪些题。
 */
function rememberStreamCardQuestion(
  stream: AgentStreamCardState,
  entry: Omit<CardQuestionEntry, "isStreamCard" | "cardId" | "blocks">,
): void {
  if (!stream.messageId) return;
  rememberCardQuestion(stream.messageId, {
    ...entry,
    isStreamCard: true,
    paged: true,
    cardId: stream.cardId,
    blocks: snapshotQuestionBlocks(stream.questionBlocks),
    ...(stream.questionCursor ? { cursor: stream.questionCursor } : {}),
  });
}

/** 活卡上的题有人作答后，把快照同步进登记：之后重启了，登记里各题的状态才和卡上显示的一致 */
function syncQuestionEntrySnapshot(messageId: string | undefined, state: AgentStreamCardState): void {
  const entry = messageId ? cardQuestionMap.get(messageId) : undefined;
  if (!entry?.isStreamCard) return;
  entry.cardId = state.cardId;
  entry.blocks = snapshotQuestionBlocks(state.questionBlocks);
  entry.cursor = state.questionCursor;
  scheduleCardQuestionSave();
}

/**
 * 内存里已经没有这张流式卡（进程重启后常见）：把卡上的一道题就地换成「已选择 / 已关闭」的样子，
 * 只替换这一道题的组件，卡上的思考、工具、正文原样不动。靠登记里存的 cardId 和题目快照定位。
 */
async function replaceOrphanQuestionBlock(
  sender: LarkSender,
  cardId: string,
  block: StreamQuestionSnapshot,
  footer: string,
  panel?: ClosedQuestionPanel,
): Promise<boolean> {
  const elementId = streamQuestionElementId(block.blockId);
  const element = LarkSender.buildQuestionBlockElement({
    questionText: questionBodyText(block.text, block.options),
    footer,
    elementId,
    ...panel,
  });
  return sender.replaceCardElement(cardId, elementId, element, nextOrphanCardSequence(cardId));
}

/** 翻页版的流式卡不在内存里：把卡上的那一页就地换成这些题的记录（一题一行）。页的组件 ID 固定，认得出 */
async function replaceOrphanQuestionPage(
  sender: LarkSender,
  cardId: string,
  blocks: StreamQuestionSnapshot[],
): Promise<boolean> {
  const element = LarkSender.buildQuestionRecordsElement(QUESTION_PAGE_ELEMENT_ID, blocks.map((b) => questionRecordParts(b)));
  return sender.replaceCardElement(cardId, QUESTION_PAGE_ELEMENT_ID, element, nextOrphanCardSequence(cardId));
}

/**
 * 内存里没有这张流式卡时，关掉卡上还开着的题。返回是否全部改成功（没有开着的题也算成功）。
 * paged：翻页版的卡，开着的题合成一页，整页换成「已关闭」的记录；旧版的卡一道题一个组件，逐个换。
 */
async function closeOrphanStreamQuestions(
  sender: LarkSender,
  cardId: string,
  blocks: StreamQuestionSnapshot[],
  note: string,
  paged: boolean,
): Promise<boolean> {
  if (paged) {
    const open = blocks.filter((b) => !b.answered && !b.closedNote);
    // 先标记再发请求：期间点选或再来一次关题都按「已关闭」处理
    for (const b of open) b.closedNote = note;
    return open.length === 0 || await replaceOrphanQuestionPage(sender, cardId, open);
  }
  let allOk = true;
  for (const b of blocks) {
    if (b.answered || b.closedNote) continue;
    // 先标记再发请求：期间点选或再来一次关题都按「已关闭」处理
    b.closedNote = note;
    if (!await replaceOrphanQuestionBlock(sender, cardId, b, closedQuestionFooter(b.text, note), closedQuestionPanel(note))) allOk = false;
  }
  return allOk;
}

/**
 * 用户打字替代了没选的题：按 session 关闭未决问题（禁止按 chat 扩散，避免同私聊多会话误伤）。
 * 只关所属那一轮已经结束的卡；那一轮还在跑的卡不动（用户可能还没看到这一轮后面发的题）。
 * 群里别人的题不关：mayClose 判断题归属人是不是打字的人（默认不限）。
 * force（重置收口用）：整轮作废，不看轮次是否已结束，这个会话开着的题全关——重置后新会话不该再收到旧题的答案。
 */
async function expireOpenCardQuestionsForSession(
  sessionKey: string | undefined,
  note: string,
  mayClose: OwnerFilter = () => true,
  opts?: { force?: boolean },
): Promise<void> {
  if (!sessionKey) return;
  const targets: { messageId: string; entry: CardQuestionEntry }[] = [];
  for (const [messageId, entry] of cardQuestionMap) {
    if (isSameSession(entry.sessionKey, sessionKey) && (opts?.force || cardQuestionRoundsEnded(entry)) && cardQuestionsOpenToTypist(entry, mayClose)) {
      targets.push({ messageId, entry });
    }
  }
  if (!targets.length) return;
  const ch = resolveChannel(sessionKey, { allowDefault: false });
  if (ch.type !== "feishu" || !ch.rt.sender) return;
  const sender = ch.rt.sender;
  for (const { messageId, entry } of targets) {
    try {
      const ok = await sealQuestionCardByMessageId(messageId, entry, note);
      if (ok) {
        cardQuestionMap.delete(messageId);
        scheduleCardQuestionSave();
        continue;
      }
      if (entry.isStreamCard) {
        // 流式卡不在内存里（重启后常见）。只摘登记不改卡的话，卡上的选项会一直开着，点了还会出岔子；
        // 登记里存了卡号和各题快照就把还开着的题就地改成已关闭，没有（旧版本存下的）只能摘登记
        const closed = entry.cardId && entry.blocks
          ? await closeOrphanStreamQuestions(sender, entry.cardId, entry.blocks, note, !!entry.paged)
          : undefined;
        cardQuestionMap.delete(messageId);
        scheduleCardQuestionSave();
        if (closed === undefined) log("INFO", `流式问题卡已收口或不存在，登记里没有卡号，没法改卡: ${messageId}`);
        else if (closed) log("INFO", `流式问题卡不在内存里，已把卡上还开着的题改成已关闭: ${messageId}`);
        else log("WARN", `流式问题卡不在内存里，改成已关闭时有题没改成功: ${messageId}`);
        continue;
      }
      const patched = await sender.patchCard(
        messageId, entry.displayBody ?? questionDisplayBody(entry.text), entry.title, closedQuestionFooter(entry.text, note),
      );
      if (patched) {
        cardQuestionMap.delete(messageId);
        scheduleCardQuestionSave();
      } else {
        log("WARN", `关闭问题卡片未成功，保留登记: ${messageId}`);
      }
    } catch (e: any) {
      log("WARN", `关闭问题卡片失败: ${e?.message ?? e}`);
    }
  }
  log("INFO", `已关闭 ${targets.length} 张未决问题卡片 (session=${sessionKey})`);
}

/** 已应答过的问题卡 messageId：防连点/重复提交把同一个选项入队多次 */
const answeredCardQuestions = new Set<string>();
const ANSWERED_CARD_MAX = 500;

function markCardQuestionAnswerAttempt(dedupeKey: string): boolean {
  if (!dedupeKey) return true;
  if (answeredCardQuestions.has(dedupeKey)) return false;
  answeredCardQuestions.add(dedupeKey);
  if (answeredCardQuestions.size > ANSWERED_CARD_MAX) {
    const oldest = answeredCardQuestions.values().next().value;
    if (oldest) answeredCardQuestions.delete(oldest);
  }
  return true;
}

function releaseCardQuestionAnswerAttempt(dedupeKey: string): void {
  if (dedupeKey) answeredCardQuestions.delete(dedupeKey);
}

/** internal 消息（卡片点击/输入框提交）→ 来源聊天 chatKey；回复 internal 消息时按此路由回原聊天，防止 chat 直发窜台 */
const internalMsgChatMap = new Map<string, string>();

function trackInternalMsgChat(messageId: string, chatKey: string): void {
  if (internalMsgChatMap.size >= CARD_QUESTION_MAX) {
    const oldest = internalMsgChatMap.keys().next().value;
    if (oldest) internalMsgChatMap.delete(oldest);
  }
  internalMsgChatMap.set(messageId, chatKey);
}

/** 发送目标解析：回复 internal 消息时优先路由回其来源聊天（session_key 解析的默认目标可能是别的聊天） */
function routeTargetKey(sessionKey?: string, messageId?: string): string | undefined {
  if (messageId?.startsWith("internal_")) {
    const chatKey = internalMsgChatMap.get(messageId);
    if (chatKey) return chatKey;
  }
  if (sessionKey) return sessionKey;
  if (messageId) {
    const sk = messageSessionMap.get(messageId);
    if (sk) return sk;
  }
  return undefined;
}


function findStreamCardByMessageId(messageId: string): { sessionKey: string; state: AgentStreamCardState } | undefined {
  if (!messageId) return undefined;
  for (const [sessionKey, state] of agentStreamCards) {
    if (state.messageId === messageId) return { sessionKey, state };
  }
  return undefined;
}

/**
 * 卡片回调事件不带 chat_type，而飞书 p2p 的 chat_id 同样是 oc_ 开头——只按前缀猜会把
 * 「别人的私聊」判成群，进而污染 chatTypeByChatKey 与群专属路由。优先查收消息时记下的真实类型。
 */
function resolveCardActionChatType(rt: ChannelRuntime, chatKey: string, rawChatId?: string): string {
  const known = chatTypeByChatKey.get(chatKey) || (rawChatId ? chatTypeByChatKey.get(rawChatId) : undefined);
  if (known === "p2p" || known === "group") return known;
  if (rt.cfg.mainUserEnabled && rt.cfg.mainUserChatId === rawChatId) return "p2p";
  return rawChatId?.startsWith("on_") ? "group" : "p2p";
}

// ── 点选的答案什么时候交给 Agent ─────────────────────────────────────────
// 点选只记下答案，不立刻交。一张卡上的题都选完、且问这些题的那一轮已经结束（Agent 进入等待），
// 才把这张卡的问题和回答作为一条消息交给 Agent；这一轮还在跑就先留在登记里，Agent 进入等待时再交（阻塞 poll）。
// 这样 Agent 不会拿着第一题的答案先跑起来，跑完了才等到第二题。

/** 这张卡上还没关掉的题，所属的那一轮是否都已结束（没有题 / 没记轮次的旧登记都算已结束） */
function cardQuestionRoundsEnded(entry: CardQuestionEntry): boolean {
  const sessionKey = entry.sessionKey ?? "";
  return (entry.blocks ?? []).every((b) => !isQuestionBlockPending(b) || questionRounds.isEnded(sessionKey, b.round));
}

/** 判断一道题的归属人是不是归打字的人管：传入题的归属人 */
type OwnerFilter = (owner: string | undefined) => boolean;

/** 这张卡上还开着的题是不是都归打字的人管（没有归属人的题谁都管） */
function cardQuestionsOpenToTypist(entry: CardQuestionEntry, mayClose: OwnerFilter): boolean {
  return (entry.blocks ?? []).every((b) => !isQuestionBlockPending(b) || mayClose(b.owner));
}

/** 点选的人能不能答这道题：题的归属人本人，或通道主用户 */
function clickerMayAnswer(rt: ChannelRuntime, evt: LarkCardActionEvent, owner: string | undefined): boolean {
  return mayAnswerQuestion(owner, evt.operatorOpenId, isMainUserSender(makeChatKey(rt.cfg.id, evt.chatId), evt.operatorOpenId));
}

/** 点选答案的消息元数据：姓名只取发言时已经取到的（入队路径是同步的，不联网），没取到就没有 */
function clickerMeta(rt: ChannelRuntime | undefined, openId: string | undefined): QueueMessageMeta {
  const senderName = rt?.senderNames?.peek(openId);
  return { senderType: "user", ...(senderName ? { senderName } : {}) };
}

/** 把一张卡上的答案（问题和回答）作为用户消息排进会话队列 */
function enqueueCardAnswers(card: {
  messageId: string; sessionKey?: string; chatKey?: string; operatorOpenId?: string; summary: string;
}): void {
  const { messageId, sessionKey, summary } = card;
  const chatKey = card.chatKey || (sessionKey ? chatIdFromSessionKey(sessionKey) : "");
  const ch = sessionKey ? resolveChannel(sessionKey, { allowDefault: false }) : undefined;
  const chatType = ch?.type === "feishu" ? resolveCardActionChatType(ch.rt, chatKey, parseChatKey(chatKey).chatId) : "p2p";
  if (sessionKey) trackMessageSession(messageId, sessionKey);
  // 同一毫秒可能连着交好几张卡，id 里带随机后缀防重复被队列丢掉
  const internalId = `internal_card_${Date.now()}_${randomUUID().slice(0, 8)}`;
  trackInternalMsgChat(internalId, chatKey);
  pushMessage(summary, internalId, chatKey, chatType, card.operatorOpenId, messageId, clickerMeta(ch?.type === "feishu" ? ch.rt : undefined, card.operatorOpenId));
}

/**
 * 这张卡上的题都选完、所属那一轮也结束了：把问题和回答交给 Agent，摘掉登记。返回是否交出。
 * 还有题没选、或这一轮还在跑：什么都不做，答案留在登记里。
 */
function deliverCardAnswersIfReady(messageId: string, entry: CardQuestionEntry): boolean {
  if (entry.answersDelivered) return false;
  const live = (entry.blocks ?? []).filter(isQuestionBlockPending);
  if (live.length === 0 || live.some((b) => !b.answered)) return false;
  if (!cardQuestionRoundsEnded(entry)) return false;
  cardQuestionMap.delete(messageId);
  scheduleCardQuestionSave();
  enqueueCardAnswers({
    messageId, sessionKey: entry.sessionKey, chatKey: entry.chatKey, operatorOpenId: entry.operatorOpenId,
    summary: formatStreamQuestionBatchSummary(live),
  });
  return true;
}

/** 两个 sessionKey 是不是同一个会话（路径分隔符等写法不同也算同一个） */
function isSameSession(a: string | undefined, b: string): boolean {
  return !!a && (normalizeSessionKey(a) || a) === (normalizeSessionKey(b) || b);
}

/**
 * 这一轮结束了（这一批消息已确认处理完）：这个会话里选完的答案现在交给 Agent。
 * 飞书是登记里等着这一轮结束的卡；应用内对话是等着的各组问题。
 */
function deliverReadyQuestionAnswers(sessionKey: string): void {
  const ch = resolveChannel(sessionKey, { allowDefault: false });
  if (ch.type === "app") {
    for (const { text, anchorId } of appChat.takeReadyAnswers(sessionKey)) enqueueAppAnswers(sessionKey, text, anchorId);
    return;
  }
  if (ch.type !== "feishu") return;
  for (const [messageId, entry] of [...cardQuestionMap]) {
    if (entry.isStreamCard && isSameSession(entry.sessionKey, sessionKey)) deliverCardAnswersIfReady(messageId, entry);
  }
  // 通用表单：发表单那一轮已结束、表单已提交的，按同一规矩把提交文本交出去（只交一次）
  for (const entry of [...genericForms.values()]) {
    if (!entry.submittedText || entry.delivered || entry.closed) continue;
    if (!entry.sessionKey || !isSameSession(entry.sessionKey, sessionKey)) continue;
    entry.delivered = true;
    scheduleGenericFormSave();
    enqueueCardAnswers({
      messageId: entry.messageId ?? "", sessionKey: entry.sessionKey, chatKey: entry.chatKey,
      operatorOpenId: entry.submittedBy, summary: entry.submittedText,
    });
  }
}

/** 应用内对话的答案作为用户消息排进会话队列；anchorId 是其中一道题的 messageId，没有路由绑定时靠它回到原会话 */
function enqueueAppAnswers(sessionKey: string, text: string, anchorId: string | undefined): void {
  const chatKey = chatIdFromSessionKey(sessionKey);
  const internalId = `${APP_ANSWER_ID_PREFIX}${randomUUID()}`;
  trackInternalMsgChat(internalId, chatKey);
  pushMessage(text, internalId, chatKey, "p2p", undefined, anchorId, { senderType: "user" });
}

/**
 * 用户打字发了消息：这个会话里所属那一轮已经结束、还没收口的卡，已选的答案和没选的题汇总成一条先交给 Agent
 * （排在用户这条消息前面）；没选的题在汇总里标成已关闭，卡随后由 expireOpenCardQuestionsForSession 真正关掉。
 * 那一轮还在跑的卡、别人的卡不动。
 */
function releaseEndedCardAnswers(sessionKey: string, mayRelease: OwnerFilter): void {
  for (const [messageId, entry] of [...cardQuestionMap]) {
    if (entry.answersDelivered || !isSameSession(entry.sessionKey, sessionKey)) continue;
    if (!cardQuestionRoundsEnded(entry) || !cardQuestionsOpenToTypist(entry, mayRelease)) continue;
    // 流式卡：还没关掉的题，选了的带回答，没选的随后被关；单题卡答完就摘登记，登记还在就是还没答
    const pending = entry.isStreamCard
      ? (entry.blocks ?? []).filter(isQuestionBlockPending).map((b) => ({ text: questionDisplayBody(b.text), answered: b.answered, closed: !b.answered }))
      : [{ text: questionDisplayBody(entry.text), closed: true }];
    if (pending.length === 0) continue;
    entry.answersDelivered = true;
    scheduleCardQuestionSave();
    enqueueCardAnswers({
      messageId, sessionKey: entry.sessionKey, chatKey: entry.chatKey, operatorOpenId: entry.operatorOpenId,
      summary: formatQuestionBatchSummary(pending),
    });
  }
}

/**
 * 点选一张流式卡里的题，但内存里已经没有这张卡了（进程重启后常见；或卡已被关掉而飞书客户端还没刷新）。
 * 登记里存着卡号和各题快照、这道题还开着：照常作答，只把这道题就地改成「已选择」，卡上别的内容不动；
 * 认不出这道题、或已经作答 / 关闭：只提示已过期，不改卡，也不往队列里塞任何东西。
 */
async function handleOrphanStreamQuestionAction(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  value: { kind?: string; opt?: string; blockId?: string },
  entry: CardQuestionEntry | undefined,
): Promise<unknown> {
  const expired = { toast: { type: "warning", content: "该问题已过期，请直接发消息告知选择" } };
  const blockId = String(value.blockId ?? "");
  const block = entry?.blocks?.find((b) => b.blockId === blockId);
  const sender = rt.sender;
  if (!entry || !entry.cardId || !entry.blocks || !block || block.answered || block.closedNote || !sender) return expired;
  if (!clickerMayAnswer(rt, evt, block.owner)) return { toast: { type: "warning", content: NOT_YOUR_QUESTION_TOAST } };
  const sessionKey = entry.sessionKey;

  let opt: string;
  if (value.kind === "question_submit") {
    if (!block.multi) return expired;
    const formPrefix = questionFormPrefix(blockId);
    const manual = readFormManual(evt.formValue, formPrefix);
    if (manual) {
      opt = manual;
    } else {
      const picked = readFormChoices(block.options, evt.formValue, formPrefix);
      if (!picked) {
        log("WARN", `[${rt.cfg.name}] 多选提交没带勾选内容 (msg=${evt.messageId}, block=${blockId}) form_value=${JSON.stringify(evt.formValue ?? null)?.slice(0, 300)}`);
        return { toast: { type: "warning", content: MULTI_NO_CHOICES_TOAST } };
      }
      opt = joinChoices(block.options, picked);
      if (!opt) return { toast: { type: "warning", content: "请先勾选至少一项" } };
    }
  } else if (value.kind === "question_skip") {
    opt = SKIP_ANSWER;
  } else {
    opt = String(value.opt ?? "").trim() || (evt.inputValue ?? "").trim();
    if (!opt) return expired;
  }

  const dedupeKey = `${evt.messageId}:${blockId}`;
  if (!markCardQuestionAnswerAttempt(dedupeKey)) {
    log("INFO", `[${rt.cfg.name}] 问题卡片重复点击已忽略 (msg=${evt.messageId}, block=${blockId})`);
    return { toast: { type: "info", content: "已提交，请稍候" } };
  }
  log("INFO", `[${rt.cfg.name}] 问题卡片选择(卡不在内存里，按登记就地更新): ${opt} (msg=${evt.messageId}, session=${sessionKey ?? "-"}, block=${blockId})`);
  block.answered = opt;
  const ok = await replaceOrphanQuestionBlock(sender, entry.cardId, block, answeredQuestionFooter(opt, block));
  if (!ok) {
    block.answered = undefined;
    releaseCardQuestionAnswerAttempt(dedupeKey);
    return { toast: { type: "warning", content: "更新失败，请重试" } };
  }

  if (evt.operatorOpenId) entry.operatorOpenId = evt.operatorOpenId;
  scheduleCardQuestionSave();
  // 和活卡一样：这张卡的题都选完、这一轮也结束了才把问题和回答交给 Agent，否则留着等 Agent 进入等待
  const delivered = entry.blocks.every((b) => b.answered || b.closedNote) && deliverCardAnswersIfReady(evt.messageId, entry);
  if (delivered) return { toast: { type: "success", content: "已全部选择，正在通知 Agent" } };
  const waits = !cardQuestionRoundsEnded(entry);
  return { toast: { type: "success", content: `${answeredQuestionToast(opt, block)}${waits ? QUESTION_WAIT_TOAST_SUFFIX : ""}` } };
}

/**
 * 把答案记到活流式卡的这几道题上（answers：题块 ID → 作答值，只记还开着的题）、刷卡，
 * 再决定答案怎么交给 Agent：有阻塞调用在等就作为它的返回；否则登记里的这张卡等这一轮结束、题都选完才交；登记已被淘汰就直接入队。
 * 刷卡失败返回 undefined，答案不留在题上。
 */
async function answerLiveStreamQuestions(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  sk: string,
  entry: CardQuestionEntry | undefined,
  answers: ReadonlyMap<string, string>,
  chatKey: string,
): Promise<{ delivered: boolean; waitsForRound: boolean; cardJson?: Record<string, unknown> } | undefined> {
  const t0 = Date.now();
  // 先刷卡片再入队：避免 Agent 收到答案后 SDK 旧队列覆盖「已选择」
  const op = await enqueueCardOp(sk, async (): Promise<{
    ok: boolean;
    cardJson?: Record<string, unknown>;
    allAnswered?: boolean;
    summary?: string;
  }> => {
    const state = agentStreamCards.get(sk);
    if (!state) return { ok: false };
    const marked = state.questionBlocks.filter((b) => answers.has(b.blockId) && !b.answered && !b.closedNote);
    if (marked.length === 0) return { ok: false };
    for (const b of marked) b.answered = answers.get(b.blockId);
    const ch = resolveChannel(sk, { allowDefault: false });
    if (ch.type !== "feishu" || !(await refreshAgentStreamCard(sk, state, ch, { finish: false }))) {
      for (const b of marked) b.answered = undefined;
      return { ok: false };
    }
    log("INFO", `[${rt.cfg.name}] 问题卡片已全量更新 costMs=${Date.now() - t0} (msg=${evt.messageId})`);
    const { cardJson } = buildAgentStreamCardJson(sk, state, ch, false);
    const allAnswered = !hasOpenQuestionBlock(state);
    // 登记里各题的状态跟着走：之后重启了，靠它才知道卡上哪些题已经答过
    syncQuestionEntrySnapshot(state.messageId ?? evt.messageId, state);
    const summary = allAnswered ? formatStreamQuestionBatchSummary(state.questionBlocks.filter((b) => !b.delivered)) : undefined;
    return { ok: true, cardJson, allAnswered, summary };
  });
  if (!op.ok) return undefined;

  // Agent 正原地等这批题（阻塞式提问）：这批答完，答案作为那次提问调用的结果交给它，不再另发消息
  const handedToWaiter = questionWaits.notifyAnswered(sk);
  // 点选只记下答案：这张卡的题都选完、这一轮也结束了才交给 Agent，否则留着，等 Agent 进入等待时再交
  let delivered = handedToWaiter;
  if (entry) {
    if (evt.operatorOpenId) entry.operatorOpenId = evt.operatorOpenId;
    if (op.allAnswered && !handedToWaiter) delivered = deliverCardAnswersIfReady(evt.messageId, entry);
  } else if (op.allAnswered && op.summary && !handedToWaiter) {
    // 登记已被淘汰：没有轮次可依据，选完就交
    enqueueCardAnswers({ messageId: evt.messageId, sessionKey: sk, chatKey, operatorOpenId: evt.operatorOpenId, summary: op.summary });
    delivered = true;
  }
  return { delivered, waitsForRound: !delivered && !!entry && !cardQuestionRoundsEnded(entry), cardJson: op.cardJson };
}

/** 独立题卡作答：登记摘掉，答案作为用户消息入队，卡片定格成已作答的样子 */
function answerStandaloneQuestion(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  entry: CardQuestionEntry | undefined,
  opt: string,
  chatKey: string,
): Record<string, unknown> {
  const internalId = `internal_card_${Date.now()}`;
  trackInternalMsgChat(internalId, chatKey);
  const chatType = resolveCardActionChatType(rt, chatKey, evt.chatId);
  if (entry) {
    cardQuestionMap.delete(evt.messageId);
    scheduleCardQuestionSave();
  }
  const answerText = formatQuestionBatchSummary([{ text: entry?.text ?? "（题干未登记）", answered: opt }]);
  pushMessage(answerText, internalId, chatKey, chatType, evt.operatorOpenId, evt.messageId, clickerMeta(rt, evt.operatorOpenId));

  const body = entry?.displayBody ?? questionDisplayBody(entry?.text ?? "问题");
  return {
    toast: { type: "success", content: answeredQuestionToast(opt, entry) },
    card: { type: "raw", data: LarkSender.buildCard(body, entry?.title, undefined, undefined, answeredQuestionFooter(opt, entry)) },
  };
}

/** 通用表单提交的提示语（和题卡同一套口径） */
const GENERIC_FORM_EXPIRED_TOAST = { toast: { type: "warning", content: "该表单已过期或已关闭，请直接发消息告知填写内容" } };
const GENERIC_FORM_NOT_YOURS_TOAST = "这张表单是发给另一位成员填的，请让他本人填写";

/**
 * 通用表单卡「提交」的回调：按登记里的字段表校验整表，过了就定格卡面并交答案。
 * 交法和独立题卡一致：正在原地等（send_form 的阻塞等待）就直接作工具结果；
 * 没人等而发表单那一轮已经结束就立刻排队；那一轮还在跑就先留着，等轮末（deliverReadyQuestionAnswers）交。
 */
function handleGenericFormSubmit(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  value: { formId?: string; sk?: string },
): Record<string, unknown> {
  const entry = findGenericForm(value.formId, evt.messageId);
  if (!entry || entry.closed) return GENERIC_FORM_EXPIRED_TOAST;
  if (entry.submittedText) return { toast: { type: "info", content: "已提交，请稍候" } };
  if (!entry.spec.submitByAnyone && !clickerMayAnswer(rt, evt, entry.owner)) {
    return { toast: { type: "warning", content: GENERIC_FORM_NOT_YOURS_TOAST } };
  }
  const checked = validateGenericFormValues(entry.spec, evt.formValue);
  if (!checked.ok) return { toast: { type: "warning", content: checked.reason } };

  entry.submittedText = formatGenericFormAnswer(entry.spec, checked.values);
  entry.submittedValues = checked.values;
  entry.submittedBy = evt.operatorOpenId;
  if (evt.messageId && !entry.messageId) entry.messageId = evt.messageId;
  scheduleGenericFormSave();
  log("INFO", `[GenericForm] 表单已提交 form=${entry.formId} title=${entry.spec.title} session=${entry.sessionKey ?? "-"}`);
  if (entry.sessionKey && evt.messageId) trackMessageSession(evt.messageId, entry.sessionKey);

  // 有人在原地等这张表就当场交（takeIfComplete 会把 delivered 置位）；没人等就按轮次决定立刻排队还是等轮末
  if (entry.sessionKey) questionWaits.notifyAnswered(entry.sessionKey);
  let waitsForRound = false;
  if (!entry.delivered) {
    const roundEnded = !entry.round || (entry.sessionKey ? questionRounds.isEnded(entry.sessionKey, entry.round) : true);
    if (roundEnded) {
      entry.delivered = true;
      scheduleGenericFormSave();
      enqueueCardAnswers({
        messageId: evt.messageId, sessionKey: entry.sessionKey, chatKey: entry.chatKey,
        operatorOpenId: evt.operatorOpenId, summary: entry.submittedText,
      });
    } else {
      waitsForRound = true;
    }
  }
  return {
    toast: {
      type: "success",
      content: waitsForRound ? `已提交${QUESTION_WAIT_TOAST_SUFFIX}` : "已提交，正在通知 Agent",
    },
    card: { type: "raw", data: LarkSender.buildGenericFormSubmittedCard(entry.spec, checked.values) },
  };
}

/** 表单里要读的题：no 是它在表单里的序号（从 1 起），提示「第几题」用 */
interface QuestionFormRead {
  no: number;
  prefix: string;
  question: { options: string[]; multi?: boolean };
}

/** 读表单里这几道题的作答；有一道勾法自相矛盾就整张不收，返回要弹的提示 */
function readQuestionFormAnswers(
  reads: readonly QuestionFormRead[],
  formValue: Readonly<Record<string, unknown>> | undefined,
  total: number,
): { answers: string[] } | { toast: Record<string, unknown> } {
  const answers: string[] = [];
  for (const { no, prefix, question } of reads) {
    const r = readFormAnswer(question, formValue, prefix);
    if (!r.ok) return { toast: { type: "warning", content: total > 1 ? `第 ${no} 题：${r.reason}` : r.reason } };
    answers.push(r.answer);
  }
  return { answers };
}

const QUESTION_EXPIRED_TOAST = { toast: { type: "warning", content: "该问题已过期，请直接发消息告知选择" } };

/** 提交表单后飞书弹的提示 */
function questionFormSubmittedToast(count: number, delivered: boolean, waitsForRound: boolean): Record<string, unknown> {
  const what = count > 1 ? `已提交 ${count} 道题` : "已提交";
  return { type: "success", content: delivered ? `${what}，正在通知 Agent` : `${what}${waitsForRound ? QUESTION_WAIT_TOAST_SUFFIX : ""}` };
}

/**
 * 旧版表单卡（升级前发出、还留在聊天里的）的「提交」：一次提问的几道题在卡上是同一个表单、一个提交，
 * 每道题的作答（勾选 / 跳过 / 手动输入，没动的按跳过）一次读出来。现在发出的翻页版卡见 handleQuestionPageAction。
 * 任何一道题勾法自相矛盾就整张不提交，只提示重选，已勾的内容留在表单里。
 * 三种卡：内存里的流式卡；重启后内存里没有的流式卡（按登记就地改）；独立题卡（回调里没有题块 ID）。
 */
async function handleQuestionFormSubmit(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  value: { sk?: string; blockIds?: unknown },
): Promise<unknown> {
  const entry = cardQuestionMap.get(evt.messageId);
  // 优先 map；map 缺失时用按钮内嵌的 session_key（防 reply 未回 message_id 导致未登记）
  const sessionKey = entry?.sessionKey || value.sk || undefined;
  const blockIds = Array.isArray(value.blockIds) ? value.blockIds.map(String) : [];
  const chatKey = makeChatKey(rt.cfg.id, evt.chatId);
  if (!evt.formValue || Object.keys(evt.formValue).length === 0) {
    // 提交里没有表单内容：飞书客户端没回传。读不到就当没勾的话，会把整批题都按跳过交给 Agent
    log("WARN", `[${rt.cfg.name}] 题表单提交没带表单内容 (msg=${evt.messageId}) form_value=${JSON.stringify(evt.formValue ?? null)?.slice(0, 300)}`);
    return { toast: { type: "warning", content: MULTI_NO_CHOICES_TOAST } };
  }

  if (blockIds.length === 0) {
    if (!entry || entry.isStreamCard) return QUESTION_EXPIRED_TOAST;
    const read = readQuestionFormAnswers([{ no: 1, prefix: STANDALONE_FORM_PREFIX, question: entry }], evt.formValue, 1);
    if ("toast" in read) return read;
    const [opt] = read.answers;
    if (!markCardQuestionAnswerAttempt(evt.messageId)) {
      log("INFO", `[${rt.cfg.name}] 问题卡片重复点击已忽略 (msg=${evt.messageId})`);
      return { toast: { type: "info", content: "已提交，请稍候" } };
    }
    log("INFO", `[${rt.cfg.name}] 问题卡片选择: ${opt} (msg=${evt.messageId}, session=${sessionKey ?? "-"})`);
    if (sessionKey) trackMessageSession(evt.messageId, sessionKey);
    return answerStandaloneQuestion(rt, evt, entry, opt, chatKey);
  }

  const streamHit = findStreamCardByMessageId(evt.messageId)
    ?? (entry?.isStreamCard && sessionKey && agentStreamCards.get(sessionKey)
      ? { sessionKey, state: agentStreamCards.get(sessionKey)! }
      : undefined);
  // 内存里没有这张卡、或者当前的活卡里没有这些题（重启后常见，按会话兜底拿到的是另一张新卡）：
  // 不能动活卡——会把新卡上的题顺手答掉；按登记就地改旧卡
  if (!streamHit || !streamHit.state.questionBlocks.some((b) => blockIds.includes(b.blockId))) {
    return handleOrphanQuestionFormSubmit(rt, evt, blockIds, entry);
  }

  const open: Array<{ no: number; block: StreamQuestionBlock }> = [];
  for (const [i, id] of blockIds.entries()) {
    const block = streamHit.state.questionBlocks.find((b) => b.blockId === id);
    if (block && !block.answered && !block.closedNote) open.push({ no: i + 1, block });
  }
  if (open.length === 0) return QUESTION_EXPIRED_TOAST;
  if (open.some(({ block }) => !clickerMayAnswer(rt, evt, block.owner))) {
    return { toast: { type: "warning", content: NOT_YOUR_QUESTION_TOAST } };
  }
  const read = readQuestionFormAnswers(
    open.map(({ no, block }) => ({ no, prefix: questionFormPrefix(block.blockId), question: block })),
    evt.formValue,
    blockIds.length,
  );
  if ("toast" in read) return read;

  const dedupeKey = `${evt.messageId}:form:${blockIds.join(",")}`;
  if (!markCardQuestionAnswerAttempt(dedupeKey)) {
    log("INFO", `[${rt.cfg.name}] 问题卡片重复提交已忽略 (msg=${evt.messageId})`);
    return { toast: { type: "info", content: "已提交，请稍候" } };
  }
  log("INFO", `[${rt.cfg.name}] 问题表单提交: ${read.answers.map((a) => a.slice(0, 30)).join(" | ")} (msg=${evt.messageId}, session=${sessionKey ?? "-"}, blocks=${open.length})`);
  if (sessionKey) trackMessageSession(evt.messageId, sessionKey);
  const result = await answerLiveStreamQuestions(
    rt, evt, streamHit.sessionKey, entry, new Map(open.map(({ block }, i) => [block.blockId, read.answers[i]])), chatKey,
  );
  if (!result) {
    releaseCardQuestionAnswerAttempt(dedupeKey);
    return { toast: { type: "warning", content: "更新失败，请重试" } };
  }
  const resp: Record<string, unknown> = { toast: questionFormSubmittedToast(open.length, result.delivered, result.waitsForRound) };
  if (result.cardJson) resp.card = { type: "raw", data: result.cardJson };
  return resp;
}

/**
 * 内存里已经没有这张流式卡：把表单就地换成一个「已作答」面板（每道题和它的回答），卡上别的内容不动。
 * 面板的组件 ID 和表单同一个（取表单第一道题的）；一道题还在登记里开着才答，认不出、已作答或已关闭的只提示已过期。
 */
async function handleOrphanQuestionFormSubmit(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  blockIds: string[],
  entry: CardQuestionEntry | undefined,
): Promise<unknown> {
  const sender = rt.sender;
  if (!entry || !entry.cardId || !entry.blocks || !sender) return QUESTION_EXPIRED_TOAST;
  const snapshots = entry.blocks;
  const open: Array<{ no: number; block: StreamQuestionSnapshot }> = [];
  for (const [i, id] of blockIds.entries()) {
    const block = snapshots.find((b) => b.blockId === id);
    if (block && !block.answered && !block.closedNote) open.push({ no: i + 1, block });
  }
  if (open.length === 0) return QUESTION_EXPIRED_TOAST;
  if (open.some(({ block }) => !clickerMayAnswer(rt, evt, block.owner))) {
    return { toast: { type: "warning", content: NOT_YOUR_QUESTION_TOAST } };
  }
  const read = readQuestionFormAnswers(
    open.map(({ no, block }) => ({ no, prefix: questionFormPrefix(block.blockId), question: block })),
    evt.formValue,
    blockIds.length,
  );
  if ("toast" in read) return read;

  const dedupeKey = `${evt.messageId}:form:${blockIds.join(",")}`;
  if (!markCardQuestionAnswerAttempt(dedupeKey)) {
    log("INFO", `[${rt.cfg.name}] 问题卡片重复提交已忽略 (msg=${evt.messageId})`);
    return { toast: { type: "info", content: "已提交，请稍候" } };
  }
  log("INFO", `[${rt.cfg.name}] 问题表单提交(卡不在内存里，按登记就地更新): ${read.answers.map((a) => a.slice(0, 30)).join(" | ")} (msg=${evt.messageId}, session=${entry.sessionKey ?? "-"}, blocks=${open.length})`);
  for (const [i, { block }] of open.entries()) block.answered = read.answers[i];
  const blocks = open.map(({ block }) => block);
  if (!await replaceOrphanQuestionForm(sender, entry.cardId, streamQuestionElementId(blockIds[0]), blocks)) {
    for (const block of blocks) block.answered = undefined;
    releaseCardQuestionAnswerAttempt(dedupeKey);
    return { toast: { type: "warning", content: "更新失败，请重试" } };
  }

  if (evt.operatorOpenId) entry.operatorOpenId = evt.operatorOpenId;
  scheduleCardQuestionSave();
  // 和活卡一样：这张卡的题都选完、这一轮也结束了才把问题和回答交给 Agent，否则留着等 Agent 进入等待
  const delivered = snapshots.every((b) => b.answered || b.closedNote) && deliverCardAnswersIfReady(evt.messageId, entry);
  return { toast: questionFormSubmittedToast(open.length, delivered, !delivered && !cardQuestionRoundsEnded(entry)) };
}

/** 把表单换成「已作答」面板：一道题和活卡上作答后的样子一致；几道题就把每题和回答排在同一个面板里 */
async function replaceOrphanQuestionForm(
  sender: LarkSender,
  cardId: string,
  elementId: string,
  blocks: StreamQuestionSnapshot[],
): Promise<boolean> {
  const [first] = blocks;
  const element = blocks.length === 1
    ? LarkSender.buildQuestionBlockElement({
      questionText: questionBodyText(first.text, first.options),
      footer: answeredQuestionFooter(first.answered ?? "", first),
      elementId,
    })
    : LarkSender.buildQuestionBlockElement({
      questionText: blocks
        .map((b, i) => `**${i + 1}.** ${questionDisplayBody(b.text)}\n${answeredQuestionFooter(b.answered ?? "", b)}`)
        .join("\n\n"),
      elementId,
      headerTitle: `✅ 已作答 · ${blocks.length} 题`,
    });
  return sender.replaceCardElement(cardId, elementId, element, nextOrphanCardSequence(cardId));
}

/** 独立题卡只有一道题，没有题块 ID：翻页逻辑里用一个固定的 ID 代表它 */
const STANDALONE_PAGE_ID = "_";

function pageStateOf(b: PageQuestionSource): PageQuestionState {
  return { id: b.blockId, options: b.options, multi: b.multi, draft: b.draft };
}

/** 翻页版问题卡的回调值（kind=qp）：a 动作，b 点的那页的题块 ID（独立题卡没有），n 渲染这页时卡上有几道未决题，i 选项下标 */
interface QuestionPageValue {
  sk?: string;
  b?: string;
  n?: number;
  a?: string;
  i?: number;
}

/**
 * 翻页版问题卡上点了一个控件：先把草稿和游标记下，再看这一下该怎么办——
 * 提交（用户看到的几页按各自的草稿作答）、重画这一页，或只记下（多选勾一下客户端已经显示了）。
 * 三种卡：内存里的流式卡；重启后内存里没有的流式卡（按登记就地改）；独立题卡（回调里没有题块 ID）。
 */
async function handleQuestionPageAction(rt: ChannelRuntime, evt: LarkCardActionEvent, value: QuestionPageValue): Promise<unknown> {
  const action = parsePageAction(value, evt.inputValue);
  if (!action) return QUESTION_EXPIRED_TOAST;
  const entry = cardQuestionMap.get(evt.messageId);
  // 优先 map；map 缺失时用回调值内嵌的 session_key（防 reply 未回 message_id 导致未登记）
  const sessionKey = entry?.sessionKey || value.sk || undefined;
  const chatKey = makeChatKey(rt.cfg.id, evt.chatId);
  const blockId = typeof value.b === "string" ? value.b : "";
  if (!blockId) return handleStandalonePageAction(rt, evt, action, entry, sessionKey, chatKey);

  const shownCount = typeof value.n === "number" && value.n > 0 ? value.n : undefined;
  const streamHit = findStreamCardByMessageId(evt.messageId)
    ?? (entry?.isStreamCard && sessionKey && agentStreamCards.get(sessionKey)
      ? { sessionKey, state: agentStreamCards.get(sessionKey)! }
      : undefined);
  // 内存里没有这张卡、或者当前的活卡里没有这道题（重启后常见，按会话兜底拿到的是另一张新卡）：
  // 不能动活卡——会把新卡上的题顺手答掉；按登记就地改旧卡
  if (!streamHit || !streamHit.state.questionBlocks.some((b) => b.blockId === blockId)) {
    return handleOrphanPageAction(rt, evt, action, blockId, shownCount, entry);
  }
  return handleLivePageAction(rt, evt, action, blockId, shownCount, streamHit, entry, chatKey);
}

/** 内存里的流式卡：草稿和游标记在题块上，提交走和旧版一样的作答流程（刷卡、通知等答案的 Agent、登记快照） */
async function handleLivePageAction(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  action: PageAction,
  blockId: string,
  shownCount: number | undefined,
  hit: { sessionKey: string; state: AgentStreamCardState },
  entry: CardQuestionEntry | undefined,
  chatKey: string,
): Promise<unknown> {
  const { sessionKey: sk, state } = hit;
  // 用户看到的页：渲染时卡上的前 n 道未决题。渲染之后才发出的题还没画到卡上，不能算进这次提交
  const open = state.questionBlocks.filter(isOpenQuestion);
  const shown = open.slice(0, shownCount ?? open.length);
  const click = applyPageAction(shown.map(pageStateOf), blockId, action);
  if (!click) return QUESTION_EXPIRED_TOAST;
  if (shown.some((b) => !clickerMayAnswer(rt, evt, b.owner))) {
    return { toast: { type: "warning", content: NOT_YOUR_QUESTION_TOAST } };
  }
  // 草稿和游标马上记下、不等刷卡：连点时每一下都接着上一下的结果算
  const block = shown.find((b) => b.blockId === blockId)!;
  block.draft = click.draft;
  state.questionCursor = click.cursorId;
  syncQuestionEntrySnapshot(state.messageId ?? evt.messageId, state);

  if (click.submit) {
    const dedupeKey = `${evt.messageId}:qp:${shown.map((b) => b.blockId).join(",")}`;
    if (!markCardQuestionAnswerAttempt(dedupeKey)) {
      log("INFO", `[${rt.cfg.name}] 问题卡片重复提交已忽略 (msg=${evt.messageId})`);
      return { toast: { type: "info", content: "已提交，请稍候" } };
    }
    const answers = new Map(shown.map((b): [string, string] => [b.blockId, draftAnswer(b, b.draft ?? emptyPageDraft())]));
    log("INFO", `[${rt.cfg.name}] 问题卡片提交: ${[...answers.values()].map((a) => a.slice(0, 30)).join(" | ")} (msg=${evt.messageId}, session=${sk}, blocks=${shown.length})`);
    trackMessageSession(evt.messageId, sk);
    const result = await answerLiveStreamQuestions(rt, evt, sk, entry, answers, chatKey);
    if (!result) {
      releaseCardQuestionAnswerAttempt(dedupeKey);
      return { toast: { type: "warning", content: "更新失败，请重试" } };
    }
    const resp: Record<string, unknown> = { toast: questionFormSubmittedToast(shown.length, result.delivered, result.waitsForRound) };
    if (result.cardJson) resp.card = { type: "raw", data: result.cardJson };
    return resp;
  }

  if (!click.redraw) return {};
  const cardJson = await redrawLiveStreamCard(sk);
  if (!cardJson) return { toast: { type: "warning", content: "更新失败，请重试" } };
  return { card: { type: "raw", data: cardJson } };
}

/**
 * 按草稿把整张流式卡画回，返回新卡面：回调的响应里带上它，客户端当场换上，不等服务端那份卡刷完（等的话每点一下多转一个整卡 PUT 的来回）。
 * 服务端的卡随后在链里补刷，失败只记日志：草稿已经记下，下一次刷新会按同样的草稿画。卡已收口返回 undefined
 */
async function redrawLiveStreamCard(sk: string): Promise<Record<string, unknown> | undefined> {
  const cardJson = await enqueueCardOp(sk, () => {
    const state = agentStreamCards.get(sk);
    if (!state) return undefined;
    const ch = resolveChannel(sk, { allowDefault: false });
    return ch.type === "feishu" ? buildAgentStreamCardJson(sk, state, ch, false).cardJson : undefined;
  });
  if (cardJson) {
    enqueueCardOp(sk, async () => {
      const state = agentStreamCards.get(sk);
      const ch = resolveChannel(sk, { allowDefault: false });
      if (state && ch.type === "feishu") await refreshAgentStreamCard(sk, state, ch, { finish: false });
    }).catch((e: any) => {
      log("WARN", `[StreamCard] 问题卡点击后补刷整卡异常 session=${sk}: ${e?.message ?? e}`);
    });
  }
  return cardJson;
}

/**
 * 内存里已经没有这张流式卡（重启后常见）：草稿和游标记在登记里，翻页就地重画那一页；
 * 提交就把那一页换成各题的记录，卡上别的内容不动。认不出这道题、已作答或已关闭的只提示已过期。
 */
async function handleOrphanPageAction(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  action: PageAction,
  blockId: string,
  shownCount: number | undefined,
  entry: CardQuestionEntry | undefined,
): Promise<unknown> {
  const sender = rt.sender;
  if (!entry?.paged || !entry.cardId || !entry.blocks || !sender) return QUESTION_EXPIRED_TOAST;
  const open = entry.blocks.filter(isOpenQuestion);
  const shown = open.slice(0, shownCount ?? open.length);
  const click = applyPageAction(shown.map(pageStateOf), blockId, action);
  if (!click) return QUESTION_EXPIRED_TOAST;
  if (shown.some((b) => !clickerMayAnswer(rt, evt, b.owner))) {
    return { toast: { type: "warning", content: NOT_YOUR_QUESTION_TOAST } };
  }
  const cardId = entry.cardId;
  const block = shown.find((b) => b.blockId === blockId)!;
  block.draft = click.draft;
  entry.cursor = click.cursorId;
  scheduleCardQuestionSave();

  if (!click.submit) {
    if (!click.redraw) return {};
    const { page } = openQuestionsPageSegment(open, entry.cursor, entry.sessionKey);
    const ok = await sender.replaceCardElement(cardId, QUESTION_PAGE_ELEMENT_ID, LarkSender.buildQuestionPageElement(page), nextOrphanCardSequence(cardId));
    return ok ? {} : { toast: { type: "warning", content: "更新失败，请重试" } };
  }

  const dedupeKey = `${evt.messageId}:qp:${shown.map((b) => b.blockId).join(",")}`;
  if (!markCardQuestionAnswerAttempt(dedupeKey)) {
    log("INFO", `[${rt.cfg.name}] 问题卡片重复提交已忽略 (msg=${evt.messageId})`);
    return { toast: { type: "info", content: "已提交，请稍候" } };
  }
  for (const b of shown) b.answered = draftAnswer(b, b.draft ?? emptyPageDraft());
  log("INFO", `[${rt.cfg.name}] 问题卡片提交(卡不在内存里，按登记就地更新): ${shown.map((b) => (b.answered ?? "").slice(0, 30)).join(" | ")} (msg=${evt.messageId}, session=${entry.sessionKey ?? "-"}, blocks=${shown.length})`);
  if (!await replaceOrphanQuestionPage(sender, cardId, shown)) {
    for (const b of shown) b.answered = undefined;
    releaseCardQuestionAnswerAttempt(dedupeKey);
    return { toast: { type: "warning", content: "更新失败，请重试" } };
  }
  if (evt.operatorOpenId) entry.operatorOpenId = evt.operatorOpenId;
  scheduleCardQuestionSave();
  // 和活卡一样：这张卡的题都选完、这一轮也结束了才把问题和回答交给 Agent，否则留着等 Agent 进入等待
  const delivered = entry.blocks.every((b) => b.answered || b.closedNote) && deliverCardAnswersIfReady(evt.messageId, entry);
  return { toast: questionFormSubmittedToast(shown.length, delivered, !delivered && !cardQuestionRoundsEnded(entry)) };
}

/** 独立题卡（只有一道题，不在流式卡里）：草稿记在登记上，重画就是回调响应里换一张新卡，提交按旧版的定格方式 */
async function handleStandalonePageAction(
  rt: ChannelRuntime,
  evt: LarkCardActionEvent,
  action: PageAction,
  entry: CardQuestionEntry | undefined,
  sessionKey: string | undefined,
  chatKey: string,
): Promise<unknown> {
  if (!entry?.paged || entry.isStreamCard) return QUESTION_EXPIRED_TOAST;
  const click = applyPageAction(
    [{ id: STANDALONE_PAGE_ID, options: entry.options, multi: entry.multi, draft: entry.draft }],
    STANDALONE_PAGE_ID,
    action,
  );
  if (!click) return QUESTION_EXPIRED_TOAST;
  entry.draft = click.draft;
  scheduleCardQuestionSave();

  if (click.submit) {
    const opt = draftAnswer(entry, click.draft);
    if (!markCardQuestionAnswerAttempt(evt.messageId)) {
      log("INFO", `[${rt.cfg.name}] 问题卡片重复点击已忽略 (msg=${evt.messageId})`);
      return { toast: { type: "info", content: "已提交，请稍候" } };
    }
    log("INFO", `[${rt.cfg.name}] 问题卡片选择: ${opt} (msg=${evt.messageId}, session=${sessionKey ?? "-"})`);
    if (sessionKey) trackMessageSession(evt.messageId, sessionKey);
    return answerStandaloneQuestion(rt, evt, entry, opt, chatKey);
  }

  if (!click.redraw) return {};
  const page = questionPageView(entry, click.draft, 0, 1, sessionKey);
  return {
    card: { type: "raw", data: LarkSender.buildQuestionPageCard({ page: { ...page, body: `${MESSAGE_PREFIX}${page.body}` }, title: entry.title }) },
  };
}

// 测试入口：卡片回调是个有状态的状态机（提交 / 作答），要在测试里连同它读写的卡片状态一起驱动
export { handleCardAction, agentStreamCards, standbyStreamCards, cardQuestionMap, channels, activeSessionMap, updateAgentStreamCard, finishAgentStreamCard, clearStandbyStreamCard, expireOpenCardQuestionsForSession, sealActiveStreamCardOnDelivery, pushMessage, questionRounds, questionWaits, streamQuestionWaitTarget, deliverReadyQuestionAnswers, endQuestionRound, rememberStreamCardQuestion, withdrawStreamQuestions, streamQuestionElementId, collectFreshAndTrack, handleMessageRecalled, wireReplyTargetRecalled, sseClients, genericForms, genericFormWaitTarget, handleGenericFormSubmit };

/** 卡片按钮点击回调；返回值作为 card.action.trigger 响应（toast + 更新卡片） */
async function handleCardAction(rt: ChannelRuntime, evt: LarkCardActionEvent): Promise<unknown> {
  const value = evt.value as { kind?: string; opt?: string; cmd?: string; sk?: string; approve?: string; dir?: string; blockId?: string; b?: string; n?: number; a?: string; i?: number; formId?: string } | undefined;
  const chatKey = makeChatKey(rt.cfg.id, evt.chatId);

  const panelMatch = evt.elementId?.match(/^(?:think|tool)_(.+)$/);
  if (panelMatch && !value?.kind) {
    const panelId = panelMatch[1];
    const hit = findStreamCardByMessageId(evt.messageId);
    if (hit?.state) {
      if (!hit.state.expandedPanelIds) hit.state.expandedPanelIds = new Set();
      if (evt.expanded === true) hit.state.expandedPanelIds.add(panelId);
      else if (evt.expanded === false) hit.state.expandedPanelIds.delete(panelId);
      else if (hit.state.expandedPanelIds.has(panelId)) hit.state.expandedPanelIds.delete(panelId);
      else hit.state.expandedPanelIds.add(panelId);
      log("INFO", `[StreamCard] 面板展开态 panel=${panelId} open=${hit.state.expandedPanelIds.has(panelId)} msg=${evt.messageId}`);
    }
    return {};
  }

  // 翻页版问题卡（一次一题）：页上每个控件都回调，选了什么记在草稿里
  if (value?.kind === "qp") return handleQuestionPageAction(rt, evt, value);

  // 旧版多选卡（每个选项一个开关按钮）已经不再支持：升级前发出、还留在聊天里的旧卡点开关会走到这里，
  // 直接说明，别让用户点了没反应
  if (value?.kind === "question_toggle") {
    return { toast: { type: "warning", content: MULTI_LEGACY_CARD_TOAST } };
  }

  // 题表单的「提交」：升级前发出的表单版旧卡，一次提问的几道题一起提交
  if (value?.kind === "question_form") return handleQuestionFormSubmit(rt, evt, value);

  // 通用表单卡（send_form）的提交：字段表以登记为准，校验后答案回会话
  if (value?.kind === "generic_form") {
    return handleGenericFormSubmit(rt, evt, value as { formId?: string; sk?: string });
  }

  // 以下三种是题表单之前的旧卡（升级前发出、还留在聊天里的）：每道题各自回调。
  // question：单选点一下即作答 / 输入框自由输入（含「手动输入」）；question_submit：多选题提交，答案取表单里的勾选
  // （「手动输入」写了就以它为准）；question_skip：用户跳过这道题
  if (value?.kind === "question" || value?.kind === "question_submit" || value?.kind === "question_skip") {
    const entry = cardQuestionMap.get(evt.messageId);
    // 优先 map；map 缺失时用按钮内嵌的 session_key（防 reply 未回 message_id 导致未登记）
    const sessionKey = entry?.sessionKey || value.sk || undefined;
    const blockId = value.blockId as string | undefined;
    const streamHit = findStreamCardByMessageId(evt.messageId)
      ?? (entry?.isStreamCard && sessionKey && agentStreamCards.get(sessionKey)
        ? { sessionKey, state: agentStreamCards.get(sessionKey)! }
        : undefined);
    // 按钮带 blockId 就是流式卡里的题。内存里没有这张卡、或者当前的活卡里没有这道题（重启后常见，
    // 上面按会话兜底拿到的是另一张新卡）：不能走下面的老路——它会把整张卡换成一行「已选择」，
    // 把卡上的思考、工具、正文全冲掉，还会往队列塞一条答案，让 Agent 把新卡上的题顺手关掉
    if (blockId && !streamHit?.state.questionBlocks?.some((b) => b.blockId === blockId)) {
      return handleOrphanStreamQuestionAction(rt, evt, value, entry);
    }
    const clickedBlock = streamHit?.state.questionBlocks?.find((b) => b.blockId === blockId);
    if (!clickerMayAnswer(rt, evt, clickedBlock?.owner)) {
      return { toast: { type: "warning", content: NOT_YOUR_QUESTION_TOAST } };
    }
    const streamQuestion = !!streamHit && (streamHit.state.questionBlocks?.length ?? 0) > 0;
    // 按钮点击取 opt；输入框提交取 input_value（自由输入）；多选提交取表单里的勾选（按题目顺序拼接）
    let opt: string;
    if (value.kind === "question_submit") {
      const multiSrc: { multi?: boolean; options: string[]; answered?: string; closedNote?: string } | undefined = streamQuestion
        ? streamHit!.state.questionBlocks.find((b) => b.blockId === blockId)
        : entry;
      if (!multiSrc?.multi || multiSrc.answered || multiSrc.closedNote) {
        return { toast: { type: "warning", content: "该问题已过期，请直接发消息告知选择" } };
      }
      const formPrefix = questionFormPrefix(streamQuestion ? blockId : undefined);
      const manual = readFormManual(evt.formValue, formPrefix);
      if (manual) {
        // 手动输入框里写了字：以它为准，勾选忽略
        opt = manual;
      } else {
        const picked = readFormChoices(multiSrc.options, evt.formValue, formPrefix);
        if (!picked) {
          // 表单里没有本题的勾选框字段：旧版卡片的提交按钮，或客户端没回传勾选内容。记下原始值方便排查
          log("WARN", `[${rt.cfg.name}] 多选提交没带勾选内容 (msg=${evt.messageId}, block=${blockId ?? "-"}) form_value=${JSON.stringify(evt.formValue ?? null)?.slice(0, 300)}`);
          return { toast: { type: "warning", content: MULTI_NO_CHOICES_TOAST } };
        }
        opt = joinChoices(multiSrc.options, picked);
        if (!opt) return { toast: { type: "warning", content: "请先勾选至少一项" } };
      }
    } else if (value.kind === "question_skip") {
      opt = SKIP_ANSWER;
    } else {
      opt = String(value.opt ?? "").trim() || (evt.inputValue ?? "").trim();
    }
    // 只回 toast：返回 raw card 会把整张流式卡（思考/工具/正文）冲成一行提示
    if (!opt || (!entry && !sessionKey)) {
      return { toast: { type: "warning", content: "该问题已过期，请直接发消息告知选择" } };
    }
    if (streamQuestion && !blockId) {
      return { toast: { type: "warning", content: "该问题已过期，请直接发消息告知选择" } };
    }
    const dedupeKey = streamQuestion && blockId ? `${evt.messageId}:${blockId}` : evt.messageId;
    if (!markCardQuestionAnswerAttempt(dedupeKey)) {
      log("INFO", `[${rt.cfg.name}] 问题卡片重复点击已忽略 (msg=${evt.messageId}, block=${blockId ?? "-"})`);
      return { toast: { type: "info", content: "已提交，请稍候" } };
    }
    log("INFO", `[${rt.cfg.name}] 问题卡片选择: ${opt} (msg=${evt.messageId}, session=${sessionKey ?? "-"}, block=${blockId ?? "-"})`);
    if (sessionKey) trackMessageSession(evt.messageId, sessionKey);

    if (streamHit) {
      const result = await answerLiveStreamQuestions(rt, evt, streamHit.sessionKey, entry, new Map(blockId ? [[blockId, opt]] : []), chatKey);
      if (!result) {
        releaseCardQuestionAnswerAttempt(dedupeKey);
        return { toast: { type: "warning", content: "更新失败，请重试" } };
      }
      const toastText = result.delivered
        ? "已全部选择，正在通知 Agent"
        : `${answeredQuestionToast(opt, clickedBlock ?? entry)}${result.waitsForRound ? QUESTION_WAIT_TOAST_SUFFIX : ""}`;
      const resp: Record<string, unknown> = { toast: { type: "success", content: toastText } };
      if (result.cardJson) resp.card = { type: "raw", data: result.cardJson };
      return resp;
    }

    return answerStandaloneQuestion(rt, evt, entry, opt, chatKey);
  }

  if (value?.kind === "ws_confirm") {
    const approve = String(value.approve ?? "") === "1";
    const dir = String(value.dir ?? "").trim();
    // 只认主用户本人点击（卡片只发主用户私聊，双保险）
    if (!rt.cfg.mainUserEnabled || rt.cfg.mainUserChatId !== evt.chatId) {
      return { toast: { type: "warning", content: "仅主用户可操作" } };
    }
    if (!pendingWorkspaceSwitch || pendingWorkspaceSwitch.dir !== dir) {
      return {
        toast: { type: "warning", content: "该请求已过期" },
        card: { type: "raw", data: LarkSender.buildCard(`⌛ 切换请求已过期\n📁 \`${dir}\``) },
      };
    }
    pendingWorkspaceSwitch = null;
    if (!approve) {
      log("INFO", `[Workspace] 主用户拒绝切换: ${dir}`);
      return {
        toast: { type: "info", content: "已取消" },
        card: { type: "raw", data: LarkSender.buildCard(`❌ 已拒绝切换全局工作目录\n📁 \`${dir}\``) },
      };
    }
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      return {
        toast: { type: "error", content: "目录已不存在" },
        card: { type: "raw", data: LarkSender.buildCard(`❌ 目录已不存在，切换取消\n📁 \`${dir}\``) },
      };
    }
    applyWorkspaceHotSwitch(dir);
    log("INFO", `[Workspace] 主用户批准切换: ${dir}`);
    return {
      toast: { type: "success", content: "已切换" },
      card: { type: "raw", data: LarkSender.buildCard(`✅ 全局工作目录已切换\n📁 \`${dir}\``) },
    };
  }

  if (value?.kind === "dismiss") {
    // 通用表单卡的小叉要认领登记：先结算可能在原地等这张表的调用，没人等时只关登记；
    // 能不能关和能不能提交是同一套规则，无权的人点了只提示，卡留着给有权的人用
    const formEntry = findGenericForm((value as { formId?: string }).formId, evt.messageId);
    if (formEntry && !formEntry.submittedText && !formEntry.delivered && !formEntry.closed) {
      const mayClose = (owner: string | undefined) => formEntry.spec.submitByAnyone || clickerMayAnswer(rt, evt, owner);
      if (!mayClose(formEntry.owner)) {
        return { toast: { type: "warning", content: GENERIC_FORM_NOT_YOURS_TOAST } };
      }
      if (formEntry.sessionKey) questionWaits.notifyDismissed(formEntry.sessionKey, mayClose, formEntry.formId);
      if (!formEntry.closed) {
        formEntry.closed = true;
        scheduleGenericFormSave();
      }
      log("INFO", `[GenericForm] 表单已关闭 form=${formEntry.formId} title=${formEntry.spec.title} by=${evt.operatorOpenId ?? "-"}`);
    }
    return { card: { type: "raw", data: LarkSender.buildDismissedCard() } };
  }

  if (value?.kind === "stop_turn") {
    const hit = findStreamCardByMessageId(evt.messageId);
    if (!hit) return { toast: { type: "warning", content: STOP_TURN_ENDED_TOAST } };
    const owner = questionRounds.owner(hit.sessionKey);
    if (!mayStopTurn(owner, evt.operatorOpenId, isMainUserSender(chatKey, evt.operatorOpenId))) {
      return { toast: { type: "warning", content: STOP_TURN_DENIED_TOAST } };
    }
    log("INFO", `[${rt.cfg.name}] 卡片停止点击 session=${hit.sessionKey} operator=${evt.operatorOpenId ?? "-"}`);
    const chatType = resolveCardActionChatType(rt, chatKey, evt.chatId);
    // 流式卡自己会收口成「已中断」：不回写这张卡（fromCard），成功也不再另发结果（quiet），失败才发
    handleCommand("/x", evt.messageId, chatKey, chatType, undefined, evt.operatorOpenId, true).catch((e: any) => log("ERROR", `卡片停止失败: ${e?.message ?? e}`));
    return { toast: { type: "info", content: "正在停止…" } };
  }

  if (value?.kind === "end_standby") {
    // 保活中的卡已收口摘卡，只在保活登记里（按 messageId 反查会话）
    const hit = [...standbyStreamCards.entries()].find(([, s]) => s.messageId === evt.messageId);
    if (!hit) return { toast: { type: "warning", content: STOP_TURN_ENDED_TOAST } };
    const sessionKey = hit[0];
    const owner = questionRounds.owner(sessionKey);
    if (!mayStopTurn(owner, evt.operatorOpenId, isMainUserSender(chatKey, evt.operatorOpenId))) {
      return { toast: { type: "warning", content: END_STANDBY_DENIED_TOAST } };
    }
    log("INFO", `[${rt.cfg.name}] 卡片结束保活点击 session=${sessionKey} operator=${evt.operatorOpenId ?? "-"}`);
    const chatType = resolveCardActionChatType(rt, chatKey, evt.chatId);
    // 入内部指令队列让 electron 结束该会话的连续对话等待（quiet：成了不另回结果，页脚标记随 run 收尾撤掉）
    pushCommandToQueue("/end-standby", evt.messageId, "card", chatKey, chatType, true, evt.operatorOpenId, isMainUserSender(chatKey, evt.operatorOpenId), true, sessionKey);
    return { toast: { type: "info", content: "正在结束保活…" } };
  }

  if (value?.kind === "cmd") {
    const cmd = String(value.cmd ?? "").trim();
    if (!cmd || !isCommand(cmd)) return { toast: { type: "error", content: "无效指令" } };
    log("INFO", `[${rt.cfg.name}] 卡片指令点击: ${cmd}`);
    // 主用户私聊点按钮 → p2p（供 isMainUser）；群内点按钮 → group（供独立群放行 /p）
    const chatType = resolveCardActionChatType(rt, chatKey, evt.chatId);
    handleCommand(cmd, evt.messageId, chatKey, chatType, true, evt.operatorOpenId).catch((e: any) => log("ERROR", `卡片指令失败: ${e?.message ?? e}`));
    return { toast: { type: "info", content: `已执行 ${cmd}` } };
  }

  if (value?.kind === "project_new_feishu_pick") {
    const cbv = value as { pickId?: string; worktreeRoot?: string };
    const draft = getProjectNewDraft(chatKey);
    const item = findFeishuPickItem(draft?.formFeishuPickItems, cbv.pickId || "");
    if (!item) {
      return { toast: { type: "error", content: "选项已过期，请重新 /p new" } };
    }
    const filled = await resolveFeishuProjectFormDefaults(item);
    if (draft) {
      draft.step = "form";
      draft.formFeishuPickItems = undefined;
      const wt = draft.formCache?.worktreeRoot || cbv.worktreeRoot || "";
      draft.formCache = {
        ...(draft.formCache || {}),
        worktreeRoot: wt,
        ...(filled
          ? { name: filled.name, storyUrl: filled.storyUrl, relatedDocs: filled.relatedDocs }
          : {}),
      };
      saveProjectNewDraft(draft);
    }
    return {
      toast: {
        type: filled ? "success" : "warning",
        content: filled ? "已预填飞书项目信息" : "未能拉取详情，请手填",
      },
      card: { type: "raw", data: buildProjectNewFormCardData(draft, cbv.worktreeRoot, draft?.formCache) },
    };
  }

  if (value?.kind === "project_new_feishu_manual") {
    const cbv = value as { worktreeRoot?: string };
    const draft = getProjectNewDraft(chatKey);
    if (draft) {
      draft.step = "form";
      draft.formFeishuPickItems = undefined;
      saveProjectNewDraft(draft);
    }
    return {
      card: { type: "raw", data: buildProjectNewFormCardData(draft, cbv.worktreeRoot) },
    };
  }

  if (value?.kind === "project_new_open_add_repo") {
    const cbv = value as { worktreeRoot?: string };
    const f = evt.formValue || {};
    const draft = getProjectNewDraft(chatKey) || {
      chatKey,
      step: "form" as const,
      formMode: "main" as const,
      formRepoProfiles: [],
      formExtraRepos: [],
      updatedAt: Date.now(),
    };
    draft.step = "form";
    draft.formMode = "add_repo";
    draft.formCache = extractProjectFormCache(f);
    draft.updatedAt = Date.now();
    saveProjectNewDraft(draft);
    const wt = formFieldStr(f.worktreeRoot) || cbv.worktreeRoot || "";
    return {
      toast: { type: "info", content: "填写代码仓库信息" },
      card: { type: "raw", data: LarkSender.buildProjectNewAddRepoCard({ worktreeRoot: wt }) },
    };
  }

  if (value?.kind === "project_new_back_main") {
    const cbv = value as { worktreeRoot?: string };
    const draft = getProjectNewDraft(chatKey);
    if (draft) {
      draft.formMode = "main";
      draft.updatedAt = Date.now();
      saveProjectNewDraft(draft);
    }
    const profiles = combinedFormRepoProfiles(draft);
    const wt = draft?.formCache?.worktreeRoot || cbv.worktreeRoot || "";
    return {
      card: {
        type: "raw",
        data: buildProjectNewFormCardData(draft, wt, draft?.formCache),
      },
    };
  }

  if (value?.kind === "project_new_add_repo_confirm") {
    const cbv = value as { worktreeRoot?: string };
    const f = evt.formValue || {};
    const repoPathRaw = formFieldStr(f.repoPathCustom);
    const baseBranch = formFieldStr(f.baseBranchCustom);
    const testBranch = formFieldStr(f.testBranchCustom) || undefined;
    const developBranch = formFieldStr(f.developBranchCustom) || undefined;
    if (!repoPathRaw) return { toast: { type: "error", content: "请填写代码仓库路径" } };
    if (!baseBranch) return { toast: { type: "error", content: "请填写基线分支" } };
    const rp = normalizeRepoRef(repoPathRaw);
    const draft = getProjectNewDraft(chatKey) || {
      chatKey,
      step: "form" as const,
      formMode: "main" as const,
      formRepoProfiles: [],
      formExtraRepos: [],
      updatedAt: Date.now(),
    };
    draft.step = "form";
    draft.formMode = "main";
    const extras = draft.formExtraRepos || [];
    if (!extras.some((e) => e.path.toLowerCase() === rp.toLowerCase())) {
      extras.push({ path: rp, baseBranch, testBranch, developBranch });
    }
    draft.formExtraRepos = extras;
    draft.updatedAt = Date.now();
    saveProjectNewDraft(draft);
    const profiles = combinedFormRepoProfiles(draft);
    const wt = draft.formCache?.worktreeRoot || cbv.worktreeRoot || "";
    return {
      toast: { type: "success", content: "代码仓库已添加" },
      card: {
        type: "raw",
        data: buildProjectNewFormCardData(draft, wt, draft.formCache),
      },
    };
  }

  if (value?.kind === "project_new_form") {
    const f = evt.formValue || {};
    const cbv = value as { worktreeRoot?: string; groupId?: string; groupIds?: string[]; workspaceType?: string } | undefined;
    const name = formFieldStr(f.name);
    const goal = "";
    const worktreeRaw = formFieldStr(f.worktreeRoot) || formFieldStr(cbv?.worktreeRoot);
    const worktreeRoot = worktreeRaw ? path.normalize(worktreeRaw) : "";
    const featureBranch = formFieldStr(f.featureBranch);
    const storyUrl = formFieldStr(f.storyUrl);
    const relatedDocs = formFieldStr(f.relatedDocs);
    const chatModeRaw = formFieldStr(f.chatMode);
    const chatMode = chatModeRaw === "inline" ? "inline" : chatModeRaw === "bind" ? "bind" : "group";
    const existingGroupChatId = formFieldStr(f.existingGroupChatId);
    if (chatMode === "bind" && !existingGroupChatId) {
      return { toast: { type: "error", content: "绑定已有群时请填写群 chat_id（oc_…）" } };
    }
    const workspaceType = cbv?.workspaceType === "plain" ? "plain" : "worktree";

    const groupIdsList = coerceFormMultiSelect(f.group_ids);
    const groupIds = groupIdsList.length
      ? groupIdsList
      : (formFieldStr(f.group_id) || formFieldStr(cbv?.groupId)
        ? [formFieldStr(f.group_id) || formFieldStr(cbv?.groupId)]
        : [DEFAULT_NODE_GROUP_ID]);
    const groupId = groupIds[0] || DEFAULT_NODE_GROUP_ID;

    if (!name) return { toast: { type: "error", content: "请填写项目名称" } };

    // 所选模板不接代码仓库（存量/显式 workspaceType）：不带仓库；storyUrl 与新表单一致可空
    if (workspaceType === "plain") {
      process.stdout.write(`__PROJECT_NEW_SUBMIT__:${JSON.stringify({
        chatId: chatKey,
        messageId: evt.messageId,
        name, goal, worktreeRoot, featureBranch: "",
        storyUrl, relatedDocs,
        groupId, groupIds,
        workspaceType,
        chatMode,
        existingGroupChatId,
        operatorOpenId: evt.operatorOpenId || "",
        repos: [],
      })}\n`);
      clearProjectNewDraft(chatKey);
      return {
        toast: { type: "info", content: "正在创建项目…" },
        card: { type: "raw", data: LarkSender.buildCard(`📦 正在创建项目 **${name}**…`, "创建项目") },
      };
    }

    const decodePair = (raw: string) => {
      const r = decodeRepoPairOption(String(raw || ""));
      return { ...r, path: normalizeRepoRef(r.path || "") };
    };
    const selectedList = splitRepoPairValues(f.repoPairs);
    type RepoIn = { repoPath: string; baseBranch: string; testBranch?: string; developBranch?: string };
    const repos: RepoIn[] = [];
    const seen = new Set<string>();
    for (const item of selectedList) {
      const { path: rp, baseBranch, testBranch, developBranch } = decodePair(item);
      if (!rp) continue;
      const key = rp.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      repos.push({ repoPath: rp, baseBranch, testBranch, developBranch });
    }

    process.stdout.write(`__PROJECT_NEW_SUBMIT__:${JSON.stringify({
      chatId: chatKey,
      messageId: evt.messageId,
      name, goal, worktreeRoot, featureBranch,
      storyUrl, relatedDocs,
      groupId, groupIds,
      workspaceType,
      chatMode,
      existingGroupChatId,
      operatorOpenId: evt.operatorOpenId || "",
      repos,
    })}\n`);
    clearProjectNewDraft(chatKey);
    return {
      toast: { type: "info", content: "正在创建项目…" },
      card: { type: "raw", data: LarkSender.buildCard(`📦 正在创建项目 **${name}**…`, "创建项目") },
    };
  }

  if (value?.kind === "repo_setup_form") {
    const f = evt.formValue || {};
    const repoPathRaw = formFieldStr(f.repoPath);
    const baseBranch = formFieldStr(f.baseBranch);
    const testBranch = formFieldStr(f.testBranch) || undefined;
    const developBranch = formFieldStr(f.developBranch) || undefined;
    if (!repoPathRaw) return { toast: { type: "error", content: "请填写代码仓库本地路径或远程地址" } };
    if (!baseBranch) return { toast: { type: "error", content: "请填写基线分支" } };
    const repoPath = normalizeRepoRef(repoPathRaw);
    // 卡片保持可改：路径无效只 toast，不落库不更新卡片（远程地址不做本地存在性校验）
    if (!isRemoteRepoRef(repoPath) && (!fs.existsSync(repoPath) || !fs.existsSync(path.join(repoPath, ".git")))) {
      return { toast: { type: "error", content: `不是有效 git 根目录: ${repoPath}` } };
    }
    process.stdout.write(`__PROJECT_PROFILE_UPSERT__:${JSON.stringify({
      path: repoPath, baseBranch, testBranch, developBranch,
      chatId: chatKey, messageId: evt.messageId,
    })}\n`);
    // 宿主保存后会把本卡 patch 回 setup 总览（单卡多视图）
    return {
      toast: { type: "success", content: "已提交" },
      card: { type: "raw", data: LarkSender.buildCard("⏳ 正在保存代码仓库…", "添加代码仓库") },
    };
  }

  if (value?.kind === "setup_worktree_form") {
    const f = evt.formValue || {};
    const raw = formFieldStr(f.worktreeRoot);
    if (!raw) return { toast: { type: "error", content: "请填写目录" } };
    if (!path.isAbsolute(raw)) return { toast: { type: "error", content: "请填写绝对路径" } };
    process.stdout.write(`__PROJECT_SETUP_FIELD__:${JSON.stringify({
      kind: "worktree", worktreeRoot: path.normalize(raw), chatId: chatKey, messageId: evt.messageId,
    })}\n`);
    return {
      toast: { type: "success", content: "已提交" },
      card: { type: "raw", data: LarkSender.buildCard("⏳ 正在保存工作区目录…", "设置工作区目录") },
    };
  }

  if (value?.kind === "setup_gitlab_form") {
    const f = evt.formValue || {};
    const token = formFieldStr(f.gitlabToken);
    const host = formFieldStr(f.gitlabHost);
    if (!token && !host) return { toast: { type: "info", content: "未填写任何变更" } };
    process.stdout.write(`__PROJECT_SETUP_FIELD__:${JSON.stringify({
      kind: "gitlab", gitlabToken: token || undefined, gitlabHost: host || undefined, chatId: chatKey, messageId: evt.messageId,
    })}\n`);
    return {
      toast: { type: "success", content: "已提交" },
      card: { type: "raw", data: LarkSender.buildCard("⏳ 正在保存 GitLab 配置…", "设置 GitLab") },
    };
  }

  return {};
}

/** 应用内对话的出站落点：显式会话 > 触发消息所属会话 > 当前活跃会话 > 裸 chatKey */
function resolveAppSessionKey(ch: { rt: ChannelRuntime; chatId: string }, messageId?: string, sessionKey?: string): string {
  const chatKey = makeChatKey(ch.rt.cfg.id, ch.chatId);
  return sessionKey
    || (messageId ? messageSessionMap.get(messageId) : undefined)
    || lookupActiveSessionKey(chatKey)
    || chatKey;
}

function appNoticeParts(
  text: string,
  buttons?: { label: string; cmd: string; section?: string }[],
  sections?: { text: string; buttons?: { label: string; cmd: string; section?: string }[] }[],
): { text: string; buttons: AppChatButton[] } {
  const body = [text, ...(sections ?? []).map((s) => s.text)].filter((t) => t.trim()).join("\n\n");
  const all = sections?.length ? sections.flatMap((s) => s.buttons ?? []) : (buttons ?? []);
  return {
    text: body,
    buttons: all
      .filter((b) => b.cmd.trim())
      .map((b) => ({ label: (b.label || b.cmd).trim(), cmd: b.cmd.trim(), ...(b.section ? { section: b.section } : {}) })),
  };
}

async function replyToMessage(
  messageId: string,
  text: string,
  chatId?: string,
  buttons?: { label: string; cmd: string; section?: string }[],
  opts?: {
    cardTitle?: { title: string; subtitle?: string };
    sections?: { text: string; buttons?: { label: string; cmd: string; section?: string }[] }[];
    /** 出站消息登记到此会话：用户引用该卡片回复可路由回原会话（如项目通知） */
    sessionKey?: string;
    /** 原卡更新：patch 该卡片替代新发消息（仅飞书；失败自动回退新发） */
    patchMessageId?: string;
    /** 指令菜单卡：追加 ✕ 关闭按钮（普通 Agent 回复不应开启） */
    offerDismiss?: boolean;
  },
): Promise<void> {
  // 优先显式 chatId；缺省时从消息路由表找回，禁止 allowDefault 兜底到别的通道（防微信指令回飞书）
  const routeKey = chatId
    || (messageId ? messageSessionMap.get(messageId) : undefined)
    || (messageId?.startsWith("internal_") ? internalMsgChatMap.get(messageId) : undefined);
  const ch = resolveChannel(routeKey, { allowDefault: false });
  if (ch.type === "error") {
    log("WARN", `回复失败: ${ch.message} (messageId=${messageId}, chatId=${chatId ?? "-"})`);
    return;
  }
  if (ch.type === "app") {
    const notice = appNoticeParts(text, buttons, opts?.sections);
    appChat.addNotice(resolveAppSessionKey(ch, messageId, opts?.sessionKey), notice.text, notice.buttons);
    return;
  }
  if (ch.type === "wechat") {
    // 微信无交互卡片：降级为「标签 + 可复制指令」（飞书仍走按钮卡，此处不动飞书）
    const fmtBtn = (b: { label: string; cmd: string }, n: number) => {
      const label = (b.label || b.cmd).trim();
      const cmd = (b.cmd || "").trim();
      if (!cmd) return `${n}. ${label}`;
      if (label === cmd) return `${n}. ${cmd}`;
      return `${n}. ${label}\n   发送：${cmd}`;
    };
    let body = text;
    const secs = opts?.sections;
    if (secs?.length) {
      const chunks: string[] = [];
      for (const sec of secs) {
        let part = sec.text;
        if (sec.buttons?.length) {
          const lines: string[] = ["（微信无按钮，复制下方「发送：」后的指令发出即可）"];
          let n = 1;
          for (const b of sec.buttons.slice(0, 20)) lines.push(fmtBtn(b, n++));
          part = `${part}\n${lines.join("\n")}`;
        }
        chunks.push(part);
      }
      body = chunks.join("\n\n");
    } else if (buttons && buttons.length > 0) {
      const lines: string[] = ["（微信无按钮，复制下方「发送：」后的指令发出即可）"];
      let n = 1;
      let lastSec: string | undefined;
      for (const b of buttons.slice(0, 20)) {
        if (b.section && b.section !== lastSec) {
          lines.push(`【${b.section}】`);
          lastSec = b.section;
        }
        lines.push(fmtBtn(b, n++));
      }
      body = `${text}\n\n${lines.join("\n")}`;
    }
    try { await ch.rt.wechat!.sendText(ch.chatId, body); } catch (e: any) { log("WARN", `微信回复失败: ${e?.message}`); }
    return;
  }
  const sender = ch.rt.sender!;
  // 显式登记的出站会话（如项目通知）最优先——用户活跃在别的会话时，项目卡不能标成活跃会话；
  // 其次当前活跃会话（含工作区），避免 messageSession 只记了裸 chatKey 导致标题抖动
  const mappedSk = messageId ? messageSessionMap.get(messageId) : undefined;
  const activeSk = lookupActiveSessionKey(chatId) || lookupActiveSessionKey(routeKey);
  const titleSessionKey = preferWorkspaceSessionKey(opts?.sessionKey, activeSk, mappedSk, routeKey);
  const title = opts?.cardTitle || resolveReplyTitle(ch, titleSessionKey);
  // 群聊指令卡保留 reply（多人并发指令要对得上号）；p2p 直发去引用条
  const replyId = shouldReplyToMessage(ch, messageId) ? messageId : undefined;
  const mapBtns = (list?: { label: string; cmd: string; section?: string }[]): CardButton[] =>
    (list ?? []).map((b) => ({
      label: b.label, value: { kind: "cmd", cmd: b.cmd }, type: "default" as const, section: b.section,
    }));
  const cardSections = opts?.sections?.map((s) => ({ text: s.text, buttons: mapBtns(s.buttons) }));
  // 原卡更新：patch 点击来源卡片，成功即结束；失败回退新发
  const offerDismiss = opts?.offerDismiss ?? false;
  if (opts?.patchMessageId && !opts.patchMessageId.startsWith("internal_")) {
    const patched = await sender.patchCard(opts.patchMessageId, text, title, undefined, mapBtns(buttons), cardSections, offerDismiss);
    if (patched) return;
    log("WARN", `原卡更新失败，回退新发消息 (${opts.patchMessageId})`);
  }
  if ((buttons && buttons.length > 0) || (cardSections && cardSections.length > 0)) {
    const btns = mapBtns(buttons);
    let sent = await sender.sendCardWithButtons(text, btns, replyId, ch.chatId, title, undefined, undefined, cardSections, offerDismiss);
    if (sent === undefined && replyId && ch.chatId) {
      sent = await sender.sendCardWithButtons(text, btns, undefined, ch.chatId, title, undefined, undefined, cardSections, offerDismiss);
    }
    if (typeof sent === "string" && opts?.sessionKey) trackMessageSession(sent, opts.sessionKey);
    return;
  }
  let sentTextId: string | undefined | null;
  if (replyId) {
    sentTextId = await sender.replyMessage(replyId, text, title, offerDismiss);
    if (!sentTextId && ch.chatId) sentTextId = await sender.sendMessage(text, undefined, ch.chatId, title, offerDismiss);
  } else if (ch.chatId) {
    sentTextId = await sender.sendMessage(text, undefined, ch.chatId, title, offerDismiss);
  } else if (messageId && !messageId.startsWith("internal_")) {
    sentTextId = await sender.replyMessage(messageId, text, title, offerDismiss);
  }
  if (typeof sentTextId === "string" && opts?.sessionKey) trackMessageSession(sentTextId, opts.sessionKey);
}

// ── 共享指令文件队列（.fcmd）──────────────────────────────

function commandQueueDir(): string | null {
  if (!APP_DATA_DIR) return null;
  ensureSessionLayoutMigrated(APP_DATA_DIR);
  return ensureGlobalCommandsDir(APP_DATA_DIR);
}

function pushCommandToQueue(command: string, messageId: string, source: string, chatId?: string, chatType?: string, fromCard?: boolean, senderOpenId?: string, senderIsMainUser?: boolean, quiet?: boolean, sessionKey?: string): boolean {
  const queueDir = commandQueueDir();
  if (!queueDir) return false;
  const ts = Date.now();
  const safeId = messageId.replace(/[^a-zA-Z0-9_-]/g, "_");

  try {
    const existing = fs.readdirSync(queueDir);
    if (existing.some((f) => f.includes(`_${safeId}.fcmd`))) return false;
  } catch { /* ignore */ }

  try {
    const data = JSON.stringify({ command, messageId, timestamp: ts, source, chatId, chatType, fromCard, senderOpenId, senderIsMainUser, quiet, sessionKey });
    const filename = `${ts}_${safeId}.fcmd`;
    const tmpPath = path.join(queueDir, filename + ".tmp");
    const finalPath = path.join(queueDir, filename);
    fs.writeFileSync(tmpPath, data, "utf-8");
    fs.renameSync(tmpPath, finalPath);
    if (messageId && chatId) trackMessageSession(messageId, sessionKey || lookupActiveSessionKey(chatId) || chatId);
    log("INFO", `指令已入队: ${command} (msgId=${messageId}, source=${source})`);
    broadcastCommandEvent();
    return true;
  } catch { return false; }
}

interface CmdEntry { id: string; command: string; messageId: string; chatId?: string; chatType?: string; fromCard?: boolean; senderOpenId?: string; senderIsMainUser?: boolean; quiet?: boolean; sessionKey?: string }

function getPendingCommands(): CmdEntry[] {
  const queueDir = commandQueueDir();
  if (!queueDir) return [];
  try {
    const files = fs.readdirSync(queueDir).filter((f) => f.endsWith(".fcmd")).sort();
    return files.map((f) => {
      try {
        const raw = fs.readFileSync(path.join(queueDir, f), "utf-8");
        const p = JSON.parse(raw);
        return { id: f, command: p.command, messageId: p.messageId, chatId: p.chatId, chatType: p.chatType, fromCard: p.fromCard, senderOpenId: p.senderOpenId, senderIsMainUser: p.senderIsMainUser, quiet: p.quiet, sessionKey: p.sessionKey };
      } catch { return null; }
    }).filter(Boolean) as CmdEntry[];
  } catch { return []; }
}

function claimCommand(fileId: string): Omit<CmdEntry, "id"> | null {
  const queueDir = commandQueueDir();
  if (!queueDir) return null;
  const basename = path.basename(fileId);
  if (basename !== fileId || !fileId.endsWith(".fcmd")) return null;
  const srcPath = path.join(queueDir, basename);
  const claimedPath = srcPath + ".claimed";
  try {
    fs.renameSync(srcPath, claimedPath);
    const raw = fs.readFileSync(claimedPath, "utf-8");
    fs.unlinkSync(claimedPath);
    const p = JSON.parse(raw);
    return { command: p.command, messageId: p.messageId, chatId: p.chatId, chatType: p.chatType, fromCard: p.fromCard, senderOpenId: p.senderOpenId, senderIsMainUser: p.senderIsMainUser, quiet: p.quiet, sessionKey: p.sessionKey };
  } catch { return null; }
}

function cleanExpiredCommands(): void {
  const queueDir = commandQueueDir();
  if (!queueDir) return;
  const now = Date.now();
  try {
    const files = fs.readdirSync(queueDir).filter((f) => f.endsWith(".fcmd"));
    for (const f of files) {
      try {
        const raw = fs.readFileSync(path.join(queueDir, f), "utf-8");
        const parsed = JSON.parse(raw);
        if (now - (parsed.timestamp ?? 0) > 60_000) {
          fs.unlinkSync(path.join(queueDir, f));
          log("WARN", `指令超时已清除: ${parsed.command} (msgId=${parsed.messageId})`);
          if (parsed.messageId) {
            replyToMessage(parsed.messageId, `⚠️ 指令 ${parsed.command} 执行超时`, parsed.chatId).catch(() => {});
          }
        }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

async function handleCommand(text: string, messageId: string, chatId?: string, chatType?: string, fromCard?: boolean, senderOpenId?: string, quiet?: boolean): Promise<void> {
  const trimmed = text.trim();
  const head = trimmed.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (chatId && (head === "/stop" || head === "/x" || trimmed.toLowerCase() === "/restart")) {
    terminateSessionsByChat(chatId);
  }
  pushCommandToQueue(trimmed, messageId, `daemon-${process.pid}`, chatId, chatType, fromCard, senderOpenId, isMainUserSender(chatId, senderOpenId), quiet);
}

// ── HTTP Server ──────────────────────────────────────────

let daemonPort = 0;

function readBody(req: http.IncomingMessage, limitBytes = 8 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

function json(res: http.ServerResponse, data: unknown, status = 200): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data));
}

// ── URL 型 MCP 的 OAuth（授权流程 + 本地代理；token 只有 daemon 写） ──

let mcpOAuthService: McpOAuthService | undefined;

function getMcpOAuthService(): McpOAuthService {
  mcpOAuthService ??= createMcpOAuthService({
    dir: harnessMcpStoreDir(),
    getServerConfig: (name) => {
      const cfg = listHarnessMcpServers().find((s) => s.name === name)?.config;
      if (!cfg || typeof cfg.url !== "string") return undefined;
      const h = cfg.headers;
      const headers = h && typeof h === "object" && !Array.isArray(h)
        ? Object.fromEntries(Object.entries(h as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string"))
        : undefined;
      return { url: cfg.url, ...(headers ? { headers } : {}) };
    },
    openUrl: openExternalUrl,
    log: (level, message) => log(level, message),
  });
  return mcpOAuthService;
}

/** /api/mcp-oauth/*：授权 / 查进度 / 取消 / 退出授权（给设置页的 IPC 用） */
async function handleMcpOAuthApi(pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (!pathname.startsWith("/api/mcp-oauth/")) return false;
  if (req.method !== "POST") { json(res, { ok: false, error: "method not allowed" }, 405); return true; }
  const { name } = JSON.parse((await readBody(req)) || "{}") as { name?: string };
  if (!name?.trim()) { json(res, { ok: false, error: "name is required" }, 400); return true; }
  const svc = getMcpOAuthService();
  switch (pathname) {
    case "/api/mcp-oauth/login": json(res, await svc.startLogin(name)); return true;
    case "/api/mcp-oauth/login-status": json(res, svc.loginStatus(name)); return true;
    case "/api/mcp-oauth/login-cancel": json(res, { ok: svc.cancelLogin(name) }); return true;
    case "/api/mcp-oauth/logout": json(res, { ok: true, ...(await svc.logout(name)) }); return true;
    default: return false;
  }
}

// ── MCP over StreamableHTTP ─────────────────────────────


function httpJson<T = any>(url: string, body?: unknown, timeoutMs = 30_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const isPost = body !== undefined;
    const payload = isPost ? JSON.stringify(body) : undefined;
    const parsed = new URL(url);
    const req = http.request({
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method: isPost ? "POST" : "GET",
      headers: isPost ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload!) } : undefined,
      timeout: timeoutMs,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch { reject(new Error(`daemon JSON parse: ${Buffer.concat(chunks).toString().slice(0, 200)}`)); }
      });
    });
    req.on("error", (e) => reject(new Error(`daemon request failed: ${e.message}`)));
    req.on("timeout", () => { req.destroy(); reject(new Error("daemon request timeout")); });
    if (payload) req.write(payload);
    req.end();
  });
}

function localDaemonUrl(p: string): string {
  return `http://127.0.0.1:${daemonPort}${p}`;
}

const MCP_SEND_NO_ROUTE = "[send_failed] 须在 Harness 调度的 Agent 会话中调用";

function resolveSendSessionKeyForMcp(): string | undefined {
  return resolveMcpSendSessionKey(
    getMcpInvokerSessionKey(),
    readTasksSafe().map(withResolvedChannel),
    taskOutboundMainChatId,
  );
}

/** visitor：受限访客会话只给提问、撤回提问和表单（媒体 / Diff 工具能读写本机任意路径） */
export function registerAgentOutboundTools(s: McpServer, opts?: { taskResult?: boolean; visitor?: boolean }): void {
  if (opts?.taskResult === true) {
    s.tool(
      TASK_RESULT_TOOL,
      [
        "提交定时任务这一次运行的结果，结果按任务设置送达（不通知 / 通知 AI：投进所选会话并唤醒它 / 通知我：以 AI 口吻发给用户）。",
        "没什么要汇报的传 quiet=true，不发消息；没调用本工具也一样静默，不会再给用户补发提示。",
        "飞书群里 @ 成员：在 text 中使用 `<at user_id=\"ou_xxx\">名字</at>`。",
      ].join("\n"),
      {
        text: z.string().optional().describe("结果正文（Markdown）。quiet=true 时可省略"),
        quiet: z.boolean().optional().describe("true = 这次没有需要通知的内容，不发任何消息"),
      },
      async ({ text, quiet }) => {
        try {
          const r = await submitTaskResult(getMcpInvokerSessionKey(), { text, quiet });
          return { content: [{ type: "text" as const, text: r.message }] };
        } catch (e: any) {
          log("ERROR", `${TASK_RESULT_TOOL} 异常: ${e?.message ?? e}`);
          return { content: [{ type: "text" as const, text: `[error] ${e?.message ?? "unknown error"}` }] };
        }
      },
    );
  }

  if (opts?.visitor !== true) registerMediaOutboundTools(s);
  registerQuestionOutboundTool(s);
  registerFormOutboundTool(s);
  if (opts?.visitor !== true) registerDiffTools(s);
  if (opts?.visitor !== true) registerSessionTitleTool(s);
}

const SESSION_TITLE_MAX_INPUT_CHARS = 60;

/** set_session_title 的落点：只给应用内的普通对话会话；返回给 AI 的一句话 */
function applyAgentSessionTitle(invokerSessionKey: string | undefined, rawTitle: string): string {
  const sk = invokerSessionKey?.trim();
  if (!sk) return MCP_SEND_NO_ROUTE;
  const title = Array.from(rawTitle.trim()).slice(0, SESSION_TITLE_MAX_INPUT_CHARS).join("");
  if (!title) return "[error] 标题不能为空";
  if (projectIdFromSessionKey(sk)) return "项目会话的名字就是项目名，不需要起标题。";
  if (resolveChannel(sk, { allowDefault: false }).type !== "app") return "只有应用内对话有会话标题，这个会话不用起。";
  broadcastAppChatTitleEvent(sk, title, { ifAbsent: true });
  return "标题已记下。";
}

function registerSessionTitleTool(s: McpServer): void {
  s.tool(
    "set_session_title",
    [
      "给当前应用内对话会话起标题（会话列表里显示的名字）。只在提示词提醒你「这个会话还没有标题」时调用，调一次就够。",
      "会话已经有标题（用户改过名、或之前已经起过）时会被忽略，不会覆盖。只对应用内的普通对话会话有效，项目会话和其他渠道不用起。",
      "调用后正常处理用户消息，不要把起标题这件事告诉用户。",
    ].join(""),
    {
      title: z.string().min(1).describe("标题，不超过 16 个字，与用户消息使用同一种语言，只写主题，不加引号和标点"),
    },
    async ({ title }) => {
      try {
        return { content: [{ type: "text" as const, text: applyAgentSessionTitle(getMcpInvokerSessionKey(), title) }] };
      } catch (e: any) {
        log("ERROR", `set_session_title 异常: ${e?.message ?? e}`);
        return { content: [{ type: "text" as const, text: `[error] ${e?.message ?? "unknown error"}` }] };
      }
    },
  );
}

function registerMediaOutboundTools(s: McpServer): void {
  s.tool(
    "send_image",
    "发送本地图片到飞书/微信。image_path 为本地文件绝对路径。",
    {
      image_path: z.string().describe("图片绝对路径"),
      message_id: z.string().optional().describe("要回复的消息 ID（取自用户消息 <message> 标签的 id 属性）；传入后以回复模式发送"),
    },
    async ({ image_path, message_id }) => {
      try {
        const routeKey = resolveSendSessionKeyForMcp();
        if (!routeKey) return { content: [{ type: "text" as const, text: MCP_SEND_NO_ROUTE }] };
        const r = await httpJson<{ ok: boolean; error?: string }>(localDaemonUrl("/api/send-image"), { image_path, message_id, session_key: routeKey, invoker_session_key: getMcpInvokerSessionKey() });
        if (!r?.ok) return { content: [{ type: "text" as const, text: `[send_failed] ${r?.error?.trim() || "图片发送失败"}` }] };
        return { content: [{ type: "text" as const, text: "图片已发送" }] };
      } catch (e: any) {
        log("ERROR", `send_image 异常: ${e?.message ?? e}`);
        return { content: [{ type: "text" as const, text: `[error] ${e?.message ?? "unknown error"}` }] };
      }
    },
  );

  s.tool(
    "send_file",
    "发送本地文件到飞书/微信。file_path 为本地文件绝对路径。",
    {
      file_path: z.string().describe("文件绝对路径"),
      file_name: z.string().min(1).optional().describe("用户看到的文件名，带扩展名，扩展名须与文件实际格式一致；不传则用 file_path 的文件名"),
      message_id: z.string().optional().describe("要回复的消息 ID（取自用户消息 <message> 标签的 id 属性）；传入后以回复模式发送"),
    },
    async ({ file_path, file_name, message_id }) => {
      try {
        const routeKey = resolveSendSessionKeyForMcp();
        if (!routeKey) return { content: [{ type: "text" as const, text: MCP_SEND_NO_ROUTE }] };
        const r = await httpJson<{ ok: boolean; error?: string }>(localDaemonUrl("/api/send-file"), { file_path, file_name, message_id, session_key: routeKey, invoker_session_key: getMcpInvokerSessionKey() });
        if (!r?.ok) return { content: [{ type: "text" as const, text: `[send_failed] ${r?.error?.trim() || "文件发送失败"}` }] };
        return { content: [{ type: "text" as const, text: "文件已发送" }] };
      } catch (e: any) {
        log("ERROR", `send_file 异常: ${e?.message ?? e}`);
        return { content: [{ type: "text" as const, text: `[error] ${e?.message ?? "unknown error"}` }] };
      }
    },
  );
}

const SEND_QUESTION_DESCRIPTION = [
  `向用户提问并给出选项，默认单选，multi_select=true 为多选。只问一道用 text + options；一次问多道用 questions 数组（最多 ${MAX_QUESTIONS_PER_CALL} 道，每道自带 text / options / multi_select），要问的题一次发完。`,
  `发出后默认原地等用户作答（最多 wait_seconds 秒，默认 ${QUESTION_WAIT_DEFAULT_SECONDS}，上限 ${QUESTION_WAIT_MAX_SECONDS}；你所在引擎的单次工具调用超时更短时会自动收紧，以返回里写的秒数为准）：这批题都答完，答案就是本次调用的返回，你接着往下做，不用结束本轮。`,
  "用户没点选而是直接打字回复：返回已选的答案，没答的题关闭，他的新消息在你结束本轮后交给你，请尽快收尾。",
  "到点没答完：返回「用户 N 秒内没有答完」，题仍然有效，请用一句话说明在等用户选择后结束本轮；要等本轮的题都选完，答案才会在下一轮作为一条消息交给你，答了一部分的不会先交给你；不要重复发题。",
  "wait_seconds=0 表示不等：发完就返回，答案要等本轮结束且本轮的题都选完才作为一条消息交给你，此时先发题，再写分析和结论；结论是本轮最后一段文字，写完就结束，不要再补收尾。",
  `用户每道题都可以不点选项：点「跳过」表示不想回答（该题的回答显示为「${SKIPPED_QUESTION_MARK}」，不要追问同一道题），或手动输入选项里没有的回答（原样作为该题的回答，不在选项里）。所以不用自己加「其他」「跳过」选项，处理答案时要接受它不在选项里。`,
  "后一题依赖前一题答案的，不要放进同一批，答完再发下一批。题发出后会返回题号，不再需要的题用 withdraw_question 撤回。需要用户做事而你要继续等结果时，用文字说明，不要发选项卡。",
].join("");

/**
 * 阻塞式提问要等的这几道题：按通道找到它们，生成「答完了吗 / 打字关掉」的等待目标。
 * 等不了的（独立定时任务、微信没有点选卡、独立题卡、题已经不在这一轮里）返回原因，调用方照旧发完就返回。
 */
function resolveQuestionWaitTarget(
  routeKey: string,
  invokerSessionKey: string | undefined,
  messageId: string | undefined,
  nos: readonly number[],
): { sessionKey: string; target: WaitTarget } | { reason: string } {
  const ch = resolveChannel(routeTargetKey(routeKey, messageId), { allowDefault: false });
  if (ch.type === "error") return { reason: ch.message };
  if (isIndependentTaskSend(routeKey, invokerSessionKey)) return { reason: "独立定时任务没有会话回合" };
  if (ch.type === "app") {
    const sessionKey = resolveAppSessionKey(ch, messageId, routeKey);
    const target = appChat.waitTarget(sessionKey, questionRounds.current(sessionKey), nos);
    return target ? { sessionKey, target } : { reason: "这几道题已经不在这一轮里" };
  }
  if (ch.type === "feishu") {
    const target = streamQuestionWaitTarget(routeKey, nos);
    return target ? { sessionKey: routeKey, target } : { reason: "这几道题不在当前的流式卡里" };
  }
  return { reason: "这个渠道没有点选卡片，用户直接回复文字" };
}

function registerQuestionOutboundTool(s: McpServer): void {
  s.tool(
    "send_question",
    SEND_QUESTION_DESCRIPTION,
    {
      text: z.string().optional().describe("问题题目（支持 markdown）。保持简练，不要在题目里写结论。只问一道时用 text + options；问多道用 questions"),
      options: z.array(z.string()).min(1).max(10).optional().describe("选项文本列表（1-10 个）。选项前不要写序号，渲染层会自动带上。多选时选项文本里不要含「、」，多选答案用它连接"),
      multi_select: z.boolean().optional().describe(`true = 多选题：用户可勾选多个选项后提交，收到的答案是被选中的选项文本按题目顺序用「${MULTI_ANSWER_SEP}」连起来；默认 false（单选）`),
      questions: z.array(z.object({
        text: z.string().describe("这道题的题目（支持 markdown）"),
        options: z.array(z.string()).min(1).max(10).describe("这道题的选项文本列表（1-10 个）"),
        multi_select: z.boolean().optional().describe("这道题是否多选，默认单选"),
      })).min(1).max(MAX_QUESTIONS_PER_CALL).optional().describe(`一次问多道题（最多 ${MAX_QUESTIONS_PER_CALL} 道），和 text / options 二选一。这批题都答完才一起返回`),
      wait_seconds: z.number().optional().describe(`发完后原地等用户作答的秒数，默认 ${QUESTION_WAIT_DEFAULT_SECONDS}，上限 ${QUESTION_WAIT_MAX_SECONDS}（引擎的单次调用超时更短时自动收紧）；0 = 不等，发完就返回（答案在本轮结束后作为消息交给你）`),
      message_id: z.string().optional().describe("要回复的消息 ID（取自用户消息 <message> 标签的 id 属性）；传入后以回复模式发送"),
    },
    async ({ text, options, multi_select, questions, wait_seconds, message_id }, extra) => {
      try {
        const routeKey = resolveSendSessionKeyForMcp();
        if (!routeKey) return { content: [{ type: "text" as const, text: MCP_SEND_NO_ROUTE }] };
        const input = normalizeQuestionInputs({ text, options, multi_select, questions });
        if (!input.ok) return { content: [{ type: "text" as const, text: `[send_failed] ${input.error}` }] };

        const invokerSessionKey = getMcpInvokerSessionKey();
        // 发题和等待共用调用方引擎的单次调用时间：超过它引擎先放弃调用，Agent 拿到的是协议错误而不是「题仍然有效」
        const startedAt = Date.now();
        const budgetMs = questionWaitBudgetMs(getMcpClientRequestTimeoutMs());
        const nos: number[] = [];
        let degraded = false;
        const batchId = randomUUID();
        for (const [i, q] of input.questions.entries()) {
          const r = await httpJson<{ ok: boolean; degraded?: boolean; no?: number; error?: string }>(localDaemonUrl("/api/send-question"), { text: q.text, options: q.options, multi_select: q.multi_select, message_id, session_key: routeKey, invoker_session_key: invokerSessionKey, batch_id: batchId });
          if (!r?.ok) {
            // 前面已发出的题仍然有效：告诉 Agent 题号，由它决定撤回还是留着
            const done = i > 0 ? `；前 ${i} 道已发出（${formatSentQuestions(nos, degraded)}），可用 withdraw_question 撤回` : "";
            return { content: [{ type: "text" as const, text: `[send_failed] ${r?.error?.trim() || "问题发送失败"}${done}` }] };
          }
          degraded = degraded || r.degraded === true;
          if (r.no !== undefined) nos.push(r.no);
        }
        const sent = formatSentQuestions(nos, degraded);
        const seconds = clampWaitSeconds(wait_seconds, budgetMs);
        if (seconds === 0) return { content: [{ type: "text" as const, text: sent }] };

        // 每道题都带题号 = 参与这一轮，才等得了；独立定时任务、微信、独立题卡没有题号，照旧发完就返回
        const waitable = nos.length === input.questions.length
          ? resolveQuestionWaitTarget(routeKey, invokerSessionKey, message_id, nos)
          : { reason: "这个场景的题不参与会话回合（独立定时任务、微信或独立题卡）" };
        if ("reason" in waitable) return { content: [{ type: "text" as const, text: `${sent}。${formatNotWaitable(waitable.reason)}` }] };

        const waitMs = Math.max(0, Math.min(seconds * 1000, budgetMs - (Date.now() - startedAt)));
        log("INFO", `[send-question] 原地等答案 session=${waitable.sessionKey} 题号=${nos.join(",")} 最长 ${Math.round(waitMs / 1000)}s`);
        const outcome = await questionWaits.wait(waitable.sessionKey, waitable.target, waitMs, extra.signal);
        log("INFO", `[send-question] 等待结束 session=${waitable.sessionKey} 题号=${nos.join(",")} 结果=${outcome.kind}`);
        return { content: [{ type: "text" as const, text: `${sent}。\n\n${formatWaitOutcome(outcome, Math.round(waitMs / 1000))}` }] };
      } catch (e: any) {
        log("ERROR", `send_question 异常: ${e?.message ?? e}`);
        return { content: [{ type: "text" as const, text: `[error] ${e?.message ?? "unknown error"}` }] };
      }
    },
  );

  s.tool(
    "withdraw_question",
    "撤回本轮自己用 send_question 发出、现在不再需要的题（比如发完题又换了思路）。按发题时告诉你的题号撤，可以一次撤多道；撤掉的题在用户那边收起选项、标上「已撤回」，不会再占着本轮的答案。只能撤本轮发出的题；用户已经作答的题不撤，答案照常交给你。",
    {
      numbers: z.array(z.number().int().min(1)).min(1).max(20).describe("要撤回的题号（send_question 返回的「题号」）"),
    },
    async ({ numbers }) => {
      try {
        const routeKey = resolveSendSessionKeyForMcp();
        if (!routeKey) return { content: [{ type: "text" as const, text: MCP_SEND_NO_ROUTE }] };
        const r = await httpJson<{ ok: boolean; results?: WithdrawResult[]; error?: string }>(localDaemonUrl("/api/withdraw-question"), { numbers, session_key: routeKey, invoker_session_key: getMcpInvokerSessionKey() });
        if (!r?.ok) return { content: [{ type: "text" as const, text: `[send_failed] ${r?.error?.trim() || "撤回失败"}` }] };
        return { content: [{ type: "text" as const, text: formatWithdrawReport(r.results ?? []) }] };
      } catch (e: any) {
        log("ERROR", `withdraw_question 异常: ${e?.message ?? e}`);
        return { content: [{ type: "text" as const, text: `[error] ${e?.message ?? "unknown error"}` }] };
      }
    },
  );
}

const SEND_FORM_DESCRIPTION = [
  "发一张通用表单卡给用户一次填多项（飞书群聊/私聊）：先给字段表，再一次提交全部字段。适合要收集多个结构化参数的场景（如学号、订单号、查询类型一次收齐），字段多或要自由填写时用它；只需要选一个答案时用 send_question。",
  "字段表：title 是卡片标题；fields 每项含 key（提交值里的键名，字母开头、整表唯一，起名用下游参数名）、label（给人看的标签）、type（text 文本 / select 单选 / multi_select 多选）。text 字段可加 multiline=true 用多行文本框（回车换行，适合整段粘贴多行内容，提交值带换行符）；select 和 multi_select 必须给 options（{label, value} 或纯字符串数组，label=value）；required 的项没填不能提交；default 是没选/没填时的提交值（文本框会预填，单选多选在提交时补上）。一次最多 10 个字段。",
  "默认只有本轮发言人本人和管理员能提交这张表（群里别人点了只会收到提示）；要在群里收集所有人的填写时传 submit_by_anyone=true。",
  `发出后默认原地等用户提交（最多 wait_seconds 秒，默认 ${QUESTION_WAIT_DEFAULT_SECONDS}，上限 ${QUESTION_WAIT_MAX_SECONDS}，引擎单次调用超时会自动收紧）：提交后答案就是本次调用的返回（含逐项「标签：值」和一行按 key 的参数 JSON），你接着往下做。用户改打字回复，这张表关闭，打字内容下一轮交给你；到点没交仍然有效。wait_seconds=0 或独立定时任务不等待：提交后答案在本轮结束后作为一条消息交给你。应用内对话暂不支持表单卡（会直接报错让你改用 send_question）；微信无卡时降级为文本，用户打字回复。`,
].join("\n");

/** send_form 能不能原地等：飞书交互会话才等得了（独立定时任务没有回合，微信没有交互卡） */
function resolveGenericFormWaitTarget(
  routeKey: string,
  invokerSessionKey: string | undefined,
  messageId: string | undefined,
  formId: string,
): { sessionKey: string; target: WaitTarget } | { reason: string } {
  const ch = resolveChannel(routeTargetKey(routeKey, messageId), { allowDefault: false });
  if (ch.type === "error") return { reason: ch.message };
  if (isIndependentTaskSend(routeKey, invokerSessionKey)) return { reason: "独立定时任务没有会话回合" };
  if (ch.type !== "feishu") return { reason: "这个渠道没有交互卡片，用户直接回复文字" };
  const entry = findGenericForm(formId, "");
  if (!entry) return { reason: "这张表单不在登记里" };
  return { sessionKey: entry.sessionKey || routeKey, target: genericFormWaitTarget(entry) };
}

function registerFormOutboundTool(s: McpServer): void {
  s.tool(
    "send_form",
    SEND_FORM_DESCRIPTION,
    {
      title: z.string().min(1).describe("表单卡标题，如「表单查询」"),
      fields: z.array(z.object({
        key: z.string().describe("提交值里的键名：字母开头、只含字母数字下划线、整表唯一，建议用下游要用的参数名"),
        label: z.string().describe("给填写人看的字段标签"),
        type: z.enum(["text", "select", "multi_select"]).describe("text=文本框，select=单选下拉，multi_select=多选下拉"),
        required: z.boolean().optional().describe("true=必填，没填不能提交"),
        multiline: z.boolean().optional().describe("仅 text 字段：true=多行文本框（回车换行，可整段粘贴多行内容）"),
        placeholder: z.string().optional().describe("输入框占位提示"),
        default: z.string().optional().describe("默认值：文本框预填该值；单选/多选是没选时的提交值（须为 options 里的某个 value）"),
        options: z.array(z.union([z.string(), z.object({ label: z.string(), value: z.string() })])).min(1).max(GENERIC_FORM_MAX_OPTIONS).optional().describe("select/multi_select 的选项，每项 {label, value} 或纯字符串（label=value）；最多 20 个"),
      })).min(1).max(GENERIC_FORM_MAX_FIELDS).describe("字段表（最多 10 个字段），按填写顺序排列"),
      submit_label: z.string().optional().describe("提交按钮文字，缺省「提交」"),
      submit_by_anyone: z.boolean().optional().describe("true=任何人都能提交这张表；缺省只有本轮发言人本人和管理员能提交"),
      wait_seconds: z.number().optional().describe(`发完后原地等用户提交的秒数，默认 ${QUESTION_WAIT_DEFAULT_SECONDS}，上限 ${QUESTION_WAIT_MAX_SECONDS}（引擎超时自动收紧）；0 = 不等，提交后答案在本轮结束后作为消息交给你`),
      message_id: z.string().optional().describe("要回复的消息 ID（取自用户消息 <message> 标签的 id 属性）；传入后以回复模式发送"),
    },
    async ({ title, fields, submit_label, submit_by_anyone, wait_seconds, message_id }, extra) => {
      try {
        const routeKey = resolveSendSessionKeyForMcp();
        if (!routeKey) return { content: [{ type: "text" as const, text: MCP_SEND_NO_ROUTE }] };
        const normalized = normalizeGenericFormSpec({ title, fields, submit_label, submit_by_anyone });
        if (!normalized.ok) return { content: [{ type: "text" as const, text: `[send_failed] ${normalized.error}` }] };

        const invokerSessionKey = getMcpInvokerSessionKey();
        const startedAt = Date.now();
        const budgetMs = questionWaitBudgetMs(getMcpClientRequestTimeoutMs());
        const r = await httpJson<{ ok: boolean; degraded?: boolean; form_id?: string; error?: string }>(localDaemonUrl("/api/send-form"), {
          title, fields, submit_label, submit_by_anyone, message_id, session_key: routeKey, invoker_session_key: invokerSessionKey,
        });
        if (!r?.ok || !r.form_id) {
          return { content: [{ type: "text" as const, text: `[send_failed] ${r?.error?.trim() || "表单发送失败"}` }] };
        }
        const sent = r.degraded ? "表单已以文本形式发送（该渠道无交互卡片）" : "表单已发送";
        const seconds = clampWaitSeconds(wait_seconds, budgetMs);
        if (seconds === 0) return { content: [{ type: "text" as const, text: sent }] };

        const waitable = r.degraded
          ? { reason: "这个渠道没有交互卡片，用户直接回复文字" }
          : resolveGenericFormWaitTarget(routeKey, invokerSessionKey, message_id, r.form_id);
        if ("reason" in waitable) return { content: [{ type: "text" as const, text: `${sent}。${formatNotWaitable(waitable.reason)}` }] };

        const waitMs = Math.max(0, Math.min(seconds * 1000, budgetMs - (Date.now() - startedAt)));
        log("INFO", `[send-form] 等待提交 session=${waitable.sessionKey} form=${r.form_id} 最长 ${Math.round(waitMs / 1000)}s`);
        const outcome = await questionWaits.wait(waitable.sessionKey, waitable.target, waitMs, extra.signal);
        log("INFO", `[send-form] 等待结束 session=${waitable.sessionKey} form=${r.form_id} 结果=${outcome.kind}`);
        return { content: [{ type: "text" as const, text: `${sent}。\n\n${formatWaitOutcome(outcome, Math.round(waitMs / 1000))}` }] };
      } catch (e: any) {
        log("ERROR", `send_form 异常: ${e?.message ?? e}`);
        return { content: [{ type: "text" as const, text: `[error] ${e?.message ?? "unknown error"}` }] };
      }
    },
  );
}

/**
 * 单次请求连续对话里发回复：用户只看得到这个工具发出的内容（协议见 shared/loop-protocol）。
 * 走和其他出站正文同一条 /api/send-text：飞书并进当前回合卡，应用内并进回合卡当前位置，微信发一条文本。
 * 失败带 isError 返回：宿主靠它认出「这次没发出去」，不算这一轮发过回复。
 */
export function registerLoopReplyTool(s: McpServer): void {
  s.tool(
    LOOP_REPLY_TOOL,
    [
      "发出你对用户的回复（Markdown）。连续对话里用户只看得到这个工具发出的内容，你写在正文、思考里的文字他看不到。",
      "每处理完一条消息调用一次，把结论、分析发出去；没什么要说的，也发一句简短的「已处理」。可以分几次调用，每次追加一段。发完再去等下一条消息。",
      "图片、文件、选择题仍然用 send_image、send_file、send_question。",
    ].join(""),
    {
      text: z.string().min(1).describe("回复正文（Markdown）"),
      message_id: z.string().optional().describe("要回复的消息 ID（取自用户消息 <message> 标签的 id 属性）；传入后以回复模式发送"),
    },
    async ({ text, message_id }) => {
      try {
        const routeKey = resolveSendSessionKeyForMcp();
        if (!routeKey) return { isError: true, content: [{ type: "text" as const, text: MCP_SEND_NO_ROUTE }] };
        const r = await httpJson<{ ok: boolean; error?: string }>(localDaemonUrl("/api/send-text"), { text, message_id, session_key: routeKey, invoker_session_key: getMcpInvokerSessionKey(), as_reply: true });
        if (!r?.ok) return { isError: true, content: [{ type: "text" as const, text: `[send_failed] ${r?.error?.trim() || "回复发送失败"}` }] };
        return { content: [{ type: "text" as const, text: "回复已发送" }] };
      } catch (e: any) {
        log("ERROR", `${LOOP_REPLY_TOOL} 异常: ${e?.message ?? e}`);
        return { isError: true, content: [{ type: "text" as const, text: `[error] ${e?.message ?? "unknown error"}` }] };
      }
    },
  );
}

function createTaskMcpServer(): McpServer {
  const s = new McpServer({ name: "lk-harness-task", version: PKG_VERSION, description: `独立定时任务会话 – 含 ${TASK_RESULT_TOOL} / 媒体 / 提问` });
  registerAgentOutboundTools(s, { taskResult: true });
  return s;
}

/** 交互会话模式：无 send_result，保留 send_question / 媒体 / Diff（输出由流式卡片承载） */
function createInteractiveMcpServer(): McpServer {
  const s = new McpServer({ name: "lk-harness-interactive", version: PKG_VERSION, description: `交互会话 – 提问/媒体/Diff（无 ${TASK_RESULT_TOOL}）` });
  registerAgentOutboundTools(s, { taskResult: false });
  return s;
}

/**
 * 访客会话（其他人，受限档）：只有 send_question / withdraw_question / send_form。
 * send_image / send_file 接收本机任意绝对路径，访客一句话就能让 AI 把本机文件发给自己；render_branch_diff 会读本机仓库。
 */
function createVisitorMcpServer(): McpServer {
  const s = new McpServer({ name: "lk-harness-visitor", version: PKG_VERSION, description: "访客会话 – 仅点选提问与表单" });
  registerAgentOutboundTools(s, { visitor: true });
  return s;
}

/** AI 自排程：主用户会话 / 项目会话挂载（见 buildBuiltinMcpServers）；具体谁能排由 classifyAiScheduleOwner 判定 */
function createScheduleMcpServer(): McpServer {
  const s = new McpServer({ name: "lk-harness-schedule", version: PKG_VERSION, description: "AI 自排程 – 给当前会话排定时任务" });
  registerScheduleTools(s, aiScheduleApi, getMcpInvokerSessionKey);
  return s;
}

/** 会话记忆：交互会话挂载（见 buildBuiltinMcpServers），记忆永远属于调用者所在的会话 */
function createMemoryMcpServer(): McpServer {
  const s = new McpServer({ name: "lk-harness-memory", version: PKG_VERSION, description: "会话记忆与历史 – 记录和读取当前会话的记忆，查当前会话更早的聊天内容" });
  registerMemoryTools(s, APP_DATA_DIR, getMcpInvokerSessionKey);
  return s;
}

/** 单次请求连续对话的会话才挂载（见 buildBuiltinMcpServers）：发回复 */
function createLoopMcpServer(): McpServer {
  const s = new McpServer({ name: "lk-harness-loop", version: PKG_VERSION, description: "连续对话 – 发回复（用户只看得到它发出的内容）" });
  registerLoopReplyTool(s);
  return s;
}

/** 项目会话模式：仅项目工具 */
function createProjectMcpServer(): McpServer {
  const s = new McpServer({ name: "lk-harness-project", version: PKG_VERSION, description: "项目工具 – 仅项目会话" });
  registerProjectAgentTools(s);
  return s;
}

function createAdminMcpServer(): McpServer {
  const s = new McpServer({ name: "lk-harness-admin", version: PKG_VERSION, description: "lk-harness 管理工具" });
  registerAdminTools(s);
  return s;
}

function startHttpServer(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url ?? "", `http://${req.headers.host ?? "localhost"}`);
      const pathname = reqUrl.pathname;
      const method = req.method;

      try {
        if (pathname === "/mcp-task" || pathname === "/mcp-admin" || pathname === "/mcp-interactive" || pathname === "/mcp-visitor" || pathname === "/mcp-project" || pathname === "/mcp-schedule" || pathname === "/mcp-memory" || pathname === "/mcp-loop") {
          const isTask = pathname === "/mcp-task";
          // 访客会话的内置端点只有提问、撤回提问和表单、连续对话的端点只有发回复：和交互端点一样算「会话在用 MCP」
          const isVisitor = pathname === "/mcp-visitor";
          const isLoop = pathname === "/mcp-loop";
          const isInteractive = pathname === "/mcp-interactive" || isVisitor || isLoop;
          const isProject = pathname === "/mcp-project";
          const isSchedule = pathname === "/mcp-schedule";
          const isMemory = pathname === "/mcp-memory";
          const srv = isVisitor ? createVisitorMcpServer()
            : isLoop ? createLoopMcpServer()
            : isInteractive ? createInteractiveMcpServer()
            : isTask ? createTaskMcpServer()
            : isProject ? createProjectMcpServer()
            : isSchedule ? createScheduleMcpServer()
            : isMemory ? createMemoryMcpServer()
            : createAdminMcpServer();
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          if (isTask || isInteractive) { activeMcpConnections++; lastMcpRequestTime = Date.now(); }
          res.on("close", () => {
            transport.close(); srv.close();
            if (isTask || isInteractive) activeMcpConnections = Math.max(0, activeMcpConnections - 1);
          });
          await srv.connect(transport);
          const invokerSk = (pathname === "/mcp-admin" || pathname === "/mcp-interactive" || isVisitor || isLoop || pathname === "/mcp-task" || isSchedule || isMemory)
            ? decodeInvokerSessionKey(req.headers[INVOKER_SESSION_KEY_HEADER.toLowerCase()] as string | undefined)
            : undefined;
          const clientTimeoutMs = parseClientRequestTimeoutMs(req.headers[CLIENT_REQUEST_TIMEOUT_HEADER.toLowerCase()] as string | undefined);
          await runWithMcpInvokerSessionKey(invokerSk, () => runWithMcpClientRequestTimeout(clientTimeoutMs, async () => { await transport.handleRequest(req, res); }));
          return;
        }

        // 已授权 URL MCP 的本地代理：补 Bearer 后转给真正的服务器（密钥校验在代理里）
        if (pathname.startsWith(MCP_OAUTH_PROXY_PREFIX)) {
          await getMcpOAuthService().handleProxy(req, res, decodeURIComponent(pathname.slice(MCP_OAUTH_PROXY_PREFIX.length)));
          return;
        }

        if (await handleAdminApi(pathname, method!, req, res)) return;

        if (method === "GET" && (pathname === "/health" || pathname === "/status")) {
          cleanExpiredCommands();
          const channelList = getChannelStatusList();
          const feishuList = channelList.filter((c) => c.type === "feishu");
          const wechatList = channelList.filter((c) => c.type === "wechat");
          json(res, {
            status: "ok",
            version: PKG_VERSION,
            uptime: Math.floor(process.uptime()),
            queueLength: getFileQueueLength(),
            queueCounts: getQueueCounts(),
            channels: channelList,
            // 兼容字段（聚合视图）
            hasChatId: channelList.some((c) => c.connected),
            feishuEnabled: feishuList.length > 0,
            feishuConnected: feishuList.some((c) => c.connected),
            wechatEnabled: wechatList.length > 0,
            wechatStatus: wechatList.some((c) => c.status === "connected") ? "connected" : (wechatList[0]?.status ?? "disconnected"),
            wechatReady: wechatList.some((c) => c.connected),
          });
          return;
        }

        if (method === "GET" && pathname === "/queue") {
          json(res, { length: getFileQueueLength(), messages: getFileQueueMessages() });
          return;
        }

        if (method === "POST" && pathname === "/queue-delete") {
          const body = JSON.parse(await readBody(req));
          const { fileId } = body as { fileId?: string };
          if (!fileId) { json(res, { ok: false, error: "fileId required" }, 400); return; }
          const view = getFileQueueMessages().find((v) => v.fileId === fileId);
          const ok = deleteFileQueueMessage(fileId);
          if (ok && view?.messageId && view.sessionKey) dropQueuedAppItems(view.sessionKey, [view.messageId]);
          json(res, { ok, queueLength: getFileQueueLength() });
          return;
        }

        if (method === "POST" && pathname === "/turn-stopped") {
          const body = JSON.parse(await readBody(req));
          const { sessionKey } = body as { sessionKey?: string };
          if (!sessionKey) { json(res, { ok: false, error: "sessionKey required" }, 400); return; }
          endQuestionRound(normalizeSessionKey(sessionKey) || sessionKey);
          json(res, { ok: true });
          return;
        }

        if (method === "POST" && pathname === "/shutdown") {
          log("INFO", ">>> 收到 shutdown 请求，准备退出");
          json(res, { ok: true });
          setTimeout(() => {
            stopDaemonScheduledTasks();
            removeLockFile();
            process.exit(0);
          }, 200);
          return;
        }

        if (method === "POST" && pathname === "/channel-test") {
          const body = JSON.parse(await readBody(req));
          const channelId = typeof body.channelId === "string" ? body.channelId : "";
          const rt = channels.get(channelId);
          if (!rt) { json(res, { ok: false, error: "通道不存在或未启用" }, 400); return; }
          if (!isChannelConnected(rt)) { json(res, { ok: false, error: "通道未连接" }, 400); return; }
          const chatId = channelDefaultChatId(rt);
          if (!chatId) { json(res, { ok: false, error: "暂无私聊记录，请先绑定主用户或给机器人发一条消息" }, 400); return; }
          try {
            if (rt.cfg.type === "app") {
              const chatKey = makeChatKey(rt.cfg.id, chatId);
              appChat.addNotice(lookupActiveSessionKey(chatKey) || chatKey, "🔗 应用内对话测试成功！连接正常。");
              json(res, { ok: true });
            } else if (rt.cfg.type === "wechat") {
              json(res, { ok: await rt.wechat!.sendText(chatId, "🔗 微信测试成功！连接正常。") });
            } else {
              const msgId = await rt.sender!.sendMessage("🔗 绑定测试成功！连接正常。", undefined, chatId);
              json(res, { ok: !!msgId });
            }
          } catch (e: any) {
            json(res, { ok: false, error: e?.message ?? "发送失败" }, 500);
          }
          return;
        }

        if (method === "POST" && pathname === "/channel-bind") {
          const body = JSON.parse(await readBody(req));
          const channelId = typeof body.channelId === "string" ? body.channelId : "";
          const arm = body.arm !== false;
          const rt = channels.get(channelId);
          if (!rt) { json(res, { ok: false, error: "通道不存在或未启用" }, 400); return; }
          rt.bindArmed = arm;
          log("INFO", `[Bind] 通道「${rt.cfg.name}」绑定模式: ${arm ? "开启（等待私聊消息）" : "取消"}`);
          json(res, { ok: true });
          return;
        }

        // 通道运行时开关热更新（保活模式/名称/主用户绑定），不重启 daemon、不打断会话
        if (method === "POST" && pathname === "/api/channel-flags") {
          const body = JSON.parse(await readBody(req)) as { channels?: ChannelRuntimeFlags[] };
          const flags = Array.isArray(body.channels) ? body.channels : [];
          updateChannelFlags(flags);
          log("INFO", `通道开关已热更新: ${flags.map((f) => `${f.id}:keepAlive=${f.keepAlive}`).join(", ") || "(空)"}`);
          json(res, { ok: true });
          return;
        }

        if (method === "POST" && pathname === "/api/channel-lifecycle") {
          const body = JSON.parse(await readBody(req)) as { action?: string; id?: string; channel?: DaemonChannelConfig };
          if (body.action === "stop") {
            const id = typeof body.id === "string" ? body.id.trim() : "";
            if (!id) { json(res, { ok: false, error: "id required" }, 400); return; }
            json(res, { ok: await stopChannelRuntime(id) });
            return;
          }
          if (body.action === "start") {
            const cfg = body.channel;
            if (!cfg?.id || !cfg.type) { json(res, { ok: false, error: "channel required" }, 400); return; }
            try {
              await startChannelRuntime(cfg);
              json(res, { ok: true });
            } catch (e: unknown) {
              json(res, { ok: false, error: e instanceof Error ? e.message : String(e) }, 500);
            }
            return;
          }
          json(res, { ok: false, error: "unknown action" }, 400);
          return;
        }

        if (method === "POST" && pathname === "/enqueue") {
          const body = JSON.parse(await readBody(req));
          const content = typeof body.content === "string" ? body.content : "";
          if (!content) { json(res, { error: "content is required" }, 400); return; }
          const chatId = typeof body.chatId === "string" ? body.chatId.trim() : "";
          const chatType = typeof body.chatType === "string" ? body.chatType : "p2p";
          const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
          const channelId = typeof body.channelId === "string" ? body.channelId.trim() : "";
          const model = typeof body.model === "string" ? body.model.trim() : "";
          const modelParams = typeof body.modelParams === "string" ? body.modelParams : "";
          const bodyResourceId = typeof body.resourceId === "string" ? body.resourceId.trim() : "";
          const internalMsgId = `internal_enqueue_${Date.now()}`;
          const inboundId = typeof body.messageId === "string" ? body.messageId.trim() : "";
          const effectiveId = inboundId || internalMsgId;
          const senderOpenId = typeof body.senderOpenId === "string" ? body.senderOpenId.trim() : "";
          const senderType = typeof body.senderType === "string" ? body.senderType.trim() : "";
          const senderMeta = { ...(senderOpenId ? { senderOpenId } : {}), ...(senderType ? { senderType } : {}) };
          if (sessionKey) {
            // 直投指定会话（独立定时任务 / 项目节点等）：绕过 p2p 主目录强制路由，队列保障崩溃重投
            const normalized = normalizeSessionKey(sessionKey) || sessionKey;
            const rt = pickChannel(channelId || undefined);
            const target = rt ? channelDefaultChatId(rt) : null;
            const boundChat = chatId || (rt && target ? makeChatKey(rt.cfg.id, target) : undefined);
            if (boundChat) sessionToChatMap.set(normalized, boundChat);
            // 供应商：调用方显式给的（任务自己选的）> 通道的
            const override = taskSessionOverride({ model, modelParams, resourceId: bodyResourceId }, rt?.cfg.agentResourceId);
            if (override) {
              try {
                setSessionOverride(normalized, override)
              }
              catch (e: unknown) { log("WARN", `enqueue 模型 override 失败: ${e instanceof Error ? e.message : String(e)}`); }
            }
            const queueMeta = {
              chatType,
              ...(boundChat ? { chatId: boundChat } : {}),
              ...senderMeta,
            };
            const queueWasIdle = getFileQueueLength(normalized) === 0;
            const pushed = pushToFileQueue(content, effectiveId, `daemon-${process.pid}`, normalized, false, queueMeta);
            // 独立任务会话的消息：记入运行记账，回合结束时才能对账「AI 有没有提交结果」
            const queuedTask = pushed ? findScheduledTaskBySessionKey(normalized, readTasksSafe()) : undefined;
            if (queuedTask && queuedTask.independent !== false) taskRuns.queued(queuedTask.id, queueWasIdle);
            trackMessageSession(effectiveId, normalized);
            rememberSessionKey(normalized);
            broadcastQueueEvent(chatIdFromSessionKey(normalized) || (rt && target ? makeChatKey(rt.cfg.id, target) : undefined));
            log("INFO", `任务已直投会话队列: session=${normalized} len=${content.length}`);
          } else if (chatId) {
            pushMessage(content, effectiveId, chatId, chatType, senderOpenId || undefined, undefined, senderType ? { senderType } : undefined);
          } else {
            pushMessage(content, effectiveId, undefined, undefined, senderOpenId || undefined, undefined, senderType ? { senderType } : undefined);
          }
          json(res, { ok: true, queueLength: getFileQueueLength() });
          return;
        }

        // 手动触发定时任务（设置页「立即执行」）：与 cron 触发同一套入队逻辑，但不经 AI 排程的次数 / 合并关卡
        if (method === "POST" && pathname === "/api/task-trigger") {
          const body = JSON.parse(await readBody(req));
          const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
          const task = taskId ? readTasksSafe().find((t) => t.id === taskId) : undefined;
          if (!task) { json(res, { ok: false, error: "任务不存在" }); return; }
          const nowStr = new Date().toLocaleString("zh-CN");
          const r = await startScheduledTask(task, `[定时任务: ${task.name}] (手动触发: ${nowStr})\n\n${task.content}`, Date.now(), true);
          json(res, r);
          return;
        }

        // 设置页取消 AI 排程：与 AI 自己 schedule_cancel 同一套（在跑的先停用，不直接删）
        if (method === "POST" && pathname === "/api/ai-task-cancel") {
          const body = JSON.parse(await readBody(req));
          const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
          let tasks: ScheduledTask[];
          try {
            tasks = readTasks();
          } catch (e) {
            json(res, { ok: false, error: e instanceof Error ? e.message : String(e) });
            return;
          }
          const target = tasks.find((t) => t.id === taskId && isAiTask(t));
          if (!target) { json(res, { ok: false, error: "排程不存在（可能已结束并被清理）" }); return; }
          json(res, { ok: true, ...cancelAiTaskRecord(tasks, target) });
          return;
        }

        if (method === "POST" && pathname === "/clear-queue") {
          const pending = getFileQueueMessages().filter((v) => v.status === "pending" && v.messageId && v.sessionKey);
          const cleared = clearFileQueue();
          for (const v of pending) dropQueuedAppItems(v.sessionKey!, [v.messageId!]);
          json(res, { ok: true, cleared });
          return;
        }

        if (method === "POST" && pathname === "/dequeue-all") {
          const body = await readBody(req).catch(() => "{}");
          const parsed = JSON.parse(body || "{}") as { sessionKey?: string; chatId?: string };
          const filterSession = parsed.sessionKey || parsed.chatId;
          if (!filterSession) {
            json(res, { ok: false, error: "sessionKey is required" }, 400);
            return;
          }
          const messages: QueueMessage[] = [];
          let m: ReturnType<typeof claimNextMessage>;
          while ((m = claimNextMessage(filterSession)) !== null) {
            if (m.messageId) trackMessageSession(m.messageId, filterSession);
            messages.push(m);
          }
          if (messages.length > 0) log("INFO", `dequeue-all 已领取 ${messages.length} 条: session=${filterSession}`);
          json(res, { ok: true, messages, queueLength: getFileQueueLength() });
          return;
        }

        if (method === "GET" && pathname === "/queue-chat-ids") {
          json(res, { chats: getDistinctSessions() });
          return;
        }

        if (method === "GET" && pathname === "/commands") {
          json(res, { commands: getPendingCommands() });
          return;
        }

        if (method === "POST" && pathname === "/commands/claim") {
          const body = JSON.parse(await readBody(req));
          const result = claimCommand(body.id);
          json(res, result ? { ok: true, ...result } : { ok: false, error: "not found" });
          return;
        }

        if (method === "POST" && pathname === "/create-project-group") {
          const body = JSON.parse(await readBody(req)) as {
            name?: string; description?: string; channelId?: string; ownerOpenId?: string; avatarPng?: string;
          };
          const name = (body.name || "").trim();
          if (!name) { json(res, { ok: false, error: "name is required" }, 400); return; }
          const rt = pickChannel(body.channelId);
          if (!rt || rt.cfg.type !== "feishu" || !rt.client || !rt.sender) {
            log("WARN", "[Project] 独立群创建失败: 无可用飞书通道");
            json(res, { ok: false, error: "无可用飞书通道" });
            return;
          }
          const owner = (body.ownerOpenId || "").trim();
          const avatarKey = body.avatarPng ? await rt.sender.uploadAvatar(Buffer.from(body.avatarPng, "base64")) : undefined;
          if (body.avatarPng && !avatarKey) log("WARN", `[Project] 群头像没传上，群用飞书默认头像: ${name}`);
          try {
            const r: any = await rt.client.im.chat.create({
              params: { user_id_type: "open_id", set_bot_manager: true } as any,
              data: {
                name: name.slice(0, 60),
                description: (body.description || "").slice(0, 100),
                chat_mode: "group",
                chat_type: "private",
                ...(avatarKey ? { avatar: avatarKey } : {}),
                ...(owner ? { owner_id: owner, user_id_list: [owner] } : {}),
              } as any,
            });
            const chatId: string | undefined = r?.data?.chat_id;
            if (!chatId) {
              const err = `建群失败: ${r?.msg || "响应无 chat_id"}`;
              log("WARN", `[Project] 独立群创建失败: ${err}`);
              json(res, { ok: false, error: err });
              return;
            }
            const chatKey = makeChatKey(rt.cfg.id, chatId);
            rememberChatType(chatKey, "group");
            log("INFO", `[Project] 项目群已创建: ${name} → ${chatKey}`);
            json(res, { ok: true, chatId, chatKey });
          } catch (e: any) {
            const err = e?.response?.data?.msg || e?.message || String(e);
            log("WARN", `[Project] 独立群创建失败: ${err}`);
            json(res, { ok: false, error: err });
          }
          return;
        }

        if (method === "POST" && pathname === "/archive-project-group") {
          const body = JSON.parse(await readBody(req)) as { chatKey?: string; name?: string };
          const chatKey = (body.chatKey || "").trim();
          const newName = (body.name || "").trim();
          if (!chatKey || !newName) { json(res, { ok: false, error: "chatKey/name is required" }, 400); return; }
          const { channelId, chatId } = parseChatKey(chatKey);
          const rt = channelId ? channels.get(channelId) : pickChannel();
          if (!rt || rt.cfg.type !== "feishu" || !rt.client) { json(res, { ok: false, error: "无可用飞书通道" }); return; }
          try {
            const r: any = await rt.client.im.chat.update({ path: { chat_id: chatId }, data: { name: newName.slice(0, 60) } as any });
            if (r?.code) throw new Error(`code=${r.code} ${r.msg ?? ""}`);
            log("INFO", `[Project] 项目群已归档改名: ${chatKey} → ${newName}`);
            json(res, { ok: true });
          } catch (e: any) {
            const err = e?.response?.data?.msg || e?.message || String(e);
            log("WARN", `[Project] 项目群归档改名失败: ${chatKey}: ${err}`);
            json(res, { ok: false, error: err });
          }
          return;
        }

        if (method === "POST" && pathname === "/cmd/result") {
          const body = JSON.parse(await readBody(req)) as {
            messageId: string; ok: boolean; message: string; chatId?: string;
            buttons?: { label: string; cmd: string; section?: string }[];
            cardTitle?: { title: string; subtitle?: string };
            sections?: { text: string; buttons?: { label: string; cmd: string; section?: string }[] }[];
            sessionKey?: string;
            patchMessageId?: string;
          };
          log("INFO", `指令执行完成: ok=${body.ok}, msgId=${body.messageId}, chatId=${body.chatId ?? "N/A"}`);
          // 空 messageId 但有 chatId 时仍需投递（如项目节点完成通知）：replyToMessage 会走 chat 直发
          if (body.messageId || body.chatId) {
            await replyToMessage(body.messageId || "", body.message, body.chatId, body.buttons, {
              cardTitle: body.cardTitle,
              sections: body.sections,
              sessionKey: body.sessionKey,
              patchMessageId: body.patchMessageId,
              offerDismiss: true,
            });
          }
          json(res, { ok: true });
          return;
        }

        json(res, { error: "not found" }, 404);
      } catch (e: any) {
        log("ERROR", `HTTP 错误: ${pathname} ${e?.message ?? e}`);
        json(res, { error: e?.message ?? "internal error" }, 500);
      }
    });

    server.requestTimeout = 300_000;

    const tryListen = (port: number) => {
      server.once("error", (err: NodeJS.ErrnoException) => {
        if (port > 0 && err.code === "EADDRINUSE") {
          log("WARN", `端口 ${port} 被占用，回退到随机端口`);
          server.removeAllListeners("error");
          tryListen(0);
          return;
        }
        log("ERROR", `HTTP Server 错误: ${err.message}`);
        reject(err);
      });
      server.listen(port, "127.0.0.1", () => {
        const addr = server.address() as { port: number };
        log("INFO", `HTTP Server 监听: http://127.0.0.1:${addr.port}`);
        resolve(addr.port);
      });
    };
    tryListen(CONFIGURED_PORT);
  });
}

// ── 管理 API 辅助函数 ────────────────────────────────────

const HOME_DIR = os.homedir();
const SKILLS_DIR = path.join(HOME_DIR, ".cursor", "skills");
const TASKS_FILE = path.join(configDir(APP_DATA_DIR), "scheduled-tasks.json");

function getProjectMcpPath(): string {
  return path.join(WORKSPACE_DIR, ".cursor", "mcp.json");
}

function readJsonSafe(filePath: string): any {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch { /* ignore */ }
  return null;
}

function writeJsonSafe(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf-8");
}

function readTasks(): ScheduledTask[] {
  return readScheduledTasksFile(TASKS_FILE);
}

function readTasksSafe(): ScheduledTask[] {
  try {
    return readTasks();
  } catch (e) {
    log("ERROR", `读取定时任务失败: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

function writeTasks(tasks: ScheduledTask[]): void {
  writeScheduledTasksFile(TASKS_FILE, tasks);
}

// ── CRUD 子路由 ──────────────────────────────────────────

async function handleMcpAdmin(method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (method === "GET") {
    const servers: Record<string, { config: unknown }> = {};
    for (const s of listHarnessMcpServers()) {
      servers[s.name] = { config: s.config };
    }
    json(res, { ok: true, servers });
    return true;
  }
  if (method === "POST") {
    const body = JSON.parse(await readBody(req));
    const { action, name, config } = body as { action: string; name?: string; config?: string };

    if (action === "add") {
      if (!name || !config) { json(res, { ok: false, error: "name and config required" }, 400); return true; }
      if ([CLAW_MCP_KEY, ADMIN_MCP_KEY].includes(name)) {
        json(res, { ok: false, error: "reserved name" }, 400); return true;
      }
      let parsed: unknown;
      try { parsed = JSON.parse(config); } catch { json(res, { ok: false, error: "invalid config JSON" }, 400); return true; }
      saveHarnessMcpServer(name, parsed as Record<string, unknown>);
      json(res, { ok: true, message: `${name} saved` });
      return true;
    }
    if (action === "delete") {
      if (!name) { json(res, { ok: false, error: "name required" }, 400); return true; }
      if (deleteHarnessMcpServer(name)) {
        json(res, { ok: true, message: `${name} deleted` });
        return true;
      }
      json(res, { ok: false, error: "not found" }, 404);
      return true;
    }
    json(res, { ok: false, error: "unknown action" }, 400);
    return true;
  }
  return false;
}

async function handleRulesAdmin(method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (method === "GET") {
    json(res, { ok: true, rules: listHarnessRules().map((r) => r.name) });
    return true;
  }
  if (method === "POST") {
    const body = JSON.parse(await readBody(req));
    const { action, name, content } = body as { action: string; name?: string; content?: string };

    if (action === "read") {
      if (!name) { json(res, { ok: false, error: "name required" }, 400); return true; }
      const id = name.replace(/\.mdc$|\.md$/i, "");
      const rule = listHarnessRules().find((r) => r.id === id || r.name === name);
      if (!rule) { json(res, { ok: false, error: "not found" }, 404); return true; }
      json(res, { ok: true, content: rule.content });
      return true;
    }
    if (action === "save") {
      if (!name || content === undefined) { json(res, { ok: false, error: "name and content required" }, 400); return true; }
      const id = name.replace(/\.mdc$|\.md$/i, "");
      const saved = saveHarnessRule(id, id, content, true);
      if (!saved) { json(res, { ok: false, error: "save failed" }, 400); return true; }
      json(res, { ok: true, message: `${saved.name} saved` });
      return true;
    }
    if (action === "delete") {
      if (!name) { json(res, { ok: false, error: "name required" }, 400); return true; }
      const id = name.replace(/\.mdc$|\.md$/i, "");
      if (!deleteHarnessRule(id)) { json(res, { ok: false, error: "not found" }, 404); return true; }
      json(res, { ok: true, message: `${name} deleted` });
      return true;
    }
    json(res, { ok: false, error: "unknown action" }, 400);
    return true;
  }
  return false;
}

/** manage_skills 的读写都在 shared/skill-admin.ts（带路径校验，能在临时目录里测）；这里只负责回 HTTP */
function sendSkillResult(res: http.ServerResponse, r: SkillAdminResult<object>): void {
  if (r.ok) json(res, r);
  else json(res, { ok: false, error: r.error }, r.status);
}

async function handleSkillsAdmin(method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (method === "GET") {
    json(res, { ok: true, skills: listHarnessSkills(SKILLS_DIR) });
    return true;
  }
  if (method === "POST") {
    const body = JSON.parse(await readBody(req));
    const { action, name, content } = body as { action: string; name?: string; content?: string };

    if (action === "read") {
      if (!name) { json(res, { ok: false, error: "name required" }, 400); return true; }
      sendSkillResult(res, readHarnessSkill(SKILLS_DIR, name));
      return true;
    }
    if (action === "save") {
      if (!name || content === undefined) { json(res, { ok: false, error: "name and content required" }, 400); return true; }
      sendSkillResult(res, saveHarnessSkill(SKILLS_DIR, name, content));
      return true;
    }
    if (action === "delete") {
      if (!name) { json(res, { ok: false, error: "name required" }, 400); return true; }
      sendSkillResult(res, await deleteHarnessSkill(SKILLS_DIR, name));
      return true;
    }
    json(res, { ok: false, error: "unknown action" }, 400);
    return true;
  }
  return false;
}

/**
 * 对话里让 AI 管理任务时，告诉它「这个任务实际会去哪」（所属通道、投给哪个会话、是不是它自己所在的会话）。
 * invokerSessionKey = 调用 manage_tasks 的会话；没有就不判断「是不是当前会话」。
 */
function describeManagedTask(task: ScheduledTask, invokerSessionKey?: string): string {
  const t = withResolvedChannel(task);
  const notifyChannelId = taskNotifyChannelId(t);
  const rt = notifyChannelId ? channels.get(notifyChannelId) : undefined;
  // 通知 AI 且没绑项目：投进通道主会话或所选会话，要告诉 AI 它是不是自己所在的会话
  const toMainSession = !t.targetProjectId?.trim() && resolveTaskNotify(t) === "agent";
  let mainSessionKey: string | null | undefined;
  let mainSessionIsInvoker: boolean | undefined;
  if (toMainSession) {
    const target = resolveTaskAgentTarget(t);
    mainSessionKey = target.ok ? target.sessionKey : null;
    const invoker = normalizeSessionKey(invokerSessionKey);
    if (target.ok && invoker) {
      const a = normalizeSessionKey(target.sessionKey);
      // Windows / macOS 文件系统不区分大小写
      mainSessionIsInvoker = a === invoker || (process.platform !== "linux" && a.toLowerCase() === invoker.toLowerCase());
    }
  }
  return describeManagedTaskOutcome(
    t,
    {
      channelName: (id) => (id ? channels.get(id)?.cfg.name : undefined),
      projectName: (id) => getProject(id)?.name,
      isAppChannel: (id) => !!id && channels.get(id)?.cfg.type === "app",
    },
    {
      channelName: rt?.cfg.name,
      channelKind: rt ? CHANNEL_TYPE_LABELS[rt.cfg.type] : undefined,
      channelIsExternalIm: !!rt && rt.cfg.type !== "app",
      mainSessionKey,
      mainSessionIsInvoker,
    },
  );
}

async function handleTasksAdmin(method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (method === "GET") {
    try {
      const invoker = new URL(req.url ?? "", "http://localhost").searchParams.get("invoker") ?? undefined;
      const tasks = readTasks().map((t) => ({ ...t, summary: describeManagedTask(t, invoker) }));
      json(res, { ok: true, tasks });
    } catch (e) {
      json(res, { ok: false, error: e instanceof Error ? e.message : String(e) }, 503);
    }
    return true;
  }
  if (method === "POST") {
    const body = JSON.parse(await readBody(req));
    const { action, id, name, cron, content, enabled, chatId, invokerSessionKey } = body as {
      action: string; id?: string; name?: string; cron?: string; content?: string; enabled?: boolean
      /** 飞书会话（群）ID：不填 = 主用户私聊；只对飞书通道有效 */
      chatId?: string
      /** 调用 manage_tasks 的会话（admin MCP 带来）：用来选所属通道、判断「是不是当前会话」 */
      invokerSessionKey?: string
    };
    let tasks: ScheduledTask[];
    try {
      tasks = readTasks();
    } catch (e) {
      json(res, { ok: false, error: e instanceof Error ? e.message : String(e) }, 503);
      return true;
    }

    if (action === "add") {
      if (!name || !cron || !content) { json(res, { ok: false, error: "name, cron, content required" }, 400); return true; }
      // 用 manage_tasks 建的任务和设置页一样，只有「独立运行 + 通知我」一种（toUserNotifyTask）：对话里让 AI 建的任务，用户期望做完能收到结果。
      // 通道：AI 没法指定，默认是它自己所在的通道，不是「第一个通道」（见 chooseNewTaskChannel）；
      // 模型：AI 不选，写入通道现在的供应商 + 主模型；应用内的专属会话在第一次投递时建（ensureTaskAppSession）
      const invokerChannelId = invokerSessionKey ? channelIdFromSessionKey(normalizeSessionKey(invokerSessionKey)) : undefined;
      const newChannelId = chooseNewTaskChannel({ explicit: undefined, invokerChannelId, channelIds: [...channels.keys()] });
      const chatProblem = taskChatIdProblem(newChannelId ? channels.get(newChannelId)?.cfg.type : undefined, chatId);
      if (chatProblem) { json(res, { ok: false, error: chatProblem }, 400); return true; }
      const newTask: ScheduledTask = toUserNotifyTask({
        id: crypto.randomUUID(), name: name.trim(), cron: cron.trim(), content,
        enabled: enabled ?? true,
        channelId: newChannelId,
        ...defaultTaskModel(newChannelId ? channels.get(newChannelId)?.cfg : undefined),
        ...(chatId?.trim() ? { notifyChatId: chatId.trim() } : {}),
      });
      tasks.push(newTask);
      writeTasks(tasks);
      json(res, { ok: true, task: newTask, summary: describeManagedTask(newTask, invokerSessionKey) });
      return true;
    }
    if (!id) { json(res, { ok: false, error: "id required" }, 400); return true; }
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) { json(res, { ok: false, error: "task not found" }, 404); return true; }

    if (action === "update") {
      if (name !== undefined) tasks[idx].name = name.trim();
      if (cron !== undefined) tasks[idx].cron = cron.trim();
      if (content !== undefined) tasks[idx].content = content;
      if (enabled !== undefined) tasks[idx].enabled = enabled;
      const ai = isAiTask(tasks[idx]);
      const channelCfg = channels.get(taskNotifyChannelId(withResolvedChannel(tasks[idx])) ?? "")?.cfg;
      const chatProblem = taskChatIdProblem(channelCfg?.type, chatId);
      if (chatProblem) { json(res, { ok: false, error: chatProblem }, 400); return true; }
      // 只有飞书通道的 notifyChatId 是用户填的会话 ID；应用内通道里它存的是任务的专属会话键，不能被清空
      if (chatId !== undefined && !ai && channelCfg?.type === "feishu") tasks[idx].notifyChatId = chatId.trim() || undefined;
      // 改过的任务一律落成「独立运行 + 通知我」（旧版交付方式在这里转过来）；没写过模型的补上通道现在的默认。AI 自排程不动它的投递方式
      const converted = !ai && isLegacyDelivery(tasks[idx]);
      if (ai) {
        tasks[idx] = normalizeTaskDelivery(tasks[idx]);
      } else {
        tasks[idx] = toUserNotifyTask(tasks[idx].model?.trim() ? tasks[idx] : { ...tasks[idx], ...defaultTaskModel(channelCfg) });
      }
      writeTasks(tasks);
      const note = converted ? "\n注意：这是旧版交付方式的任务，已一并改成「独立运行 + 通知我」（每次全新 Agent 执行，结果发给用户）。" : "";
      json(res, { ok: true, task: tasks[idx], summary: describeManagedTask(tasks[idx], invokerSessionKey) + note });
      return true;
    }
    if (action === "delete") {
      const removed = tasks.splice(idx, 1)[0];
      writeTasks(tasks);
      json(res, { ok: true, removed });
      return true;
    }
    if (action === "toggle") {
      tasks[idx].enabled = !tasks[idx].enabled;
      writeTasks(tasks);
      json(res, { ok: true, task: tasks[idx], summary: describeManagedTask(tasks[idx], invokerSessionKey) });
      return true;
    }
    json(res, { ok: false, error: "unknown action" }, 400);
    return true;
  }
  return false;
}

// ── 管理 API 路由分发 ────────────────────────────────────

type RouteHandler = (method: string, req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;

const ADMIN_CRUD_ROUTES: Record<string, RouteHandler> = {
  "/api/mcp": handleMcpAdmin,
  "/api/rules": handleRulesAdmin,
  "/api/skills": handleSkillsAdmin,
  "/api/tasks": handleTasksAdmin,
};

/** chatKey 是否某启用通道的主用户私聊 */
function isMainUserChatKey(chatKey: string): boolean {
  const { channelId, chatId } = parseChatKey(chatKey);
  const rt = channelId ? channels.get(channelId) : undefined;
  return !!rt && rt.cfg.mainUserEnabled === true && (rt.cfg.mainUserChatId || "").trim() === chatId;
}

/** 全局工作目录热切换主体：只迁移主用户私聊的会话指针——群聊/微信/其它会话不被全局切换拽走 */
function applyWorkspaceHotSwitch(newDir: string): { oldDir: string } {
  const oldDir = WORKSPACE_DIR;
  WORKSPACE_DIR = newDir;
  if (oldDir !== newDir) {
    for (const [chatId, oldSessionKey] of activeSessionMap) {
      if (!isMainUserChatKey(chatId)) continue;
      const idx = oldSessionKey.indexOf("::");
      const suffix = idx >= 0 ? oldSessionKey.slice(idx + 2) : "";
      if (idx >= 0 && isSpecialSessionSuffix(suffix)) continue;
      if (suffix === newDir) continue;
      const newSessionKey = normalizeSessionKey(`${chatId}::${newDir}`) || `${chatId}::${newDir}`;
      activeSessionMap.set(chatId, newSessionKey);
      if (idx >= 0) sessionToChatMap.delete(oldSessionKey);
      sessionToChatMap.set(newSessionKey, chatId);
      log("INFO", `[Workspace] 会话路由迁移: ${oldSessionKey} → ${newSessionKey}`);
    }
    scheduleRoutingSave();
  }
  log("INFO", `[Workspace] hot-updated: ${oldDir} -> ${newDir}`);
  process.stdout.write(`__WORKSPACE_SWITCH__:${JSON.stringify({ dir: newDir })}\n`);
  return { oldDir };
}

/** MCP 发起的切目录待确认请求（单槽，新请求顶旧）；曾有项目子代理误调 set 把全局目录偷走造成全面窜台 */
let pendingWorkspaceSwitch: { dir: string; requestedAt: number } | null = null;

async function sendWorkspaceConfirmCard(dir: string): Promise<boolean> {
  let sent = false;
  for (const rt of channels.values()) {
    if (rt.cfg.type !== "feishu" || !rt.sender) continue;
    if (!rt.cfg.mainUserEnabled || !rt.cfg.mainUserChatId?.trim()) continue;
    const buttons: CardButton[] = [
      { label: "✅ 确认切换", value: { kind: "ws_confirm", approve: "1", dir } },
      { label: "❌ 取消", value: { kind: "ws_confirm", approve: "0", dir } },
    ];
    const text = [
      "**⚠️ 有会话请求切换全局工作目录**",
      `📁 目标: \`${dir}\``,
      "",
      "切换会影响主会话的消息路由，请确认是否放行。",
    ].join("\n");
    const msgId = await rt.sender.sendCardWithButtons(text, buttons, undefined, rt.cfg.mainUserChatId.trim());
    if (msgId) sent = true;
  }
  return sent;
}

async function handleWorkspaceAdmin(method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (method === "GET") {
    json(res, { ok: true, workspaceDir: WORKSPACE_DIR });
    return true;
  }
  if (method === "PUT" || method === "POST") {
    const body = JSON.parse(await readBody(req));
    const { dir, confirmed } = body as { dir?: string; confirmed?: boolean };
    if (!dir?.trim()) { json(res, { ok: false, error: "dir is required" }, 400); return true; }
    // path.normalize 压平 D:\\foo（Windows existsSync 对双重反斜杠仍返回 true，但 sessionKey 哈希会分裂）
    const newDir = path.normalize(dir.trim()).replace(/[\\/]+$/, "");
    if (!/[\\/]/.test(newDir) || !fs.existsSync(newDir) || !fs.statSync(newDir).isDirectory()) {
      json(res, { ok: false, error: "directory does not exist" }, 400);
      return true;
    }
    if (WORKSPACE_DIR === newDir) {
      json(res, { ok: true, message: "已是当前工作目录", dir: newDir });
      return true;
    }
    // 未经确认的切换（MCP manage_workspace 等程序化调用）必须主用户批准——
    // 项目会话/子代理误调 set 会把全局目录偷走，所有主会话消息随之窜台
    if (!confirmed) {
      pendingWorkspaceSwitch = { dir: newDir, requestedAt: Date.now() };
      const sent = await sendWorkspaceConfirmCard(newDir);
      if (sent) {
        json(res, { ok: true, pending: true, message: "切换全局工作目录需主用户批准，确认卡片已发送，批准后自动生效" });
      } else {
        pendingWorkspaceSwitch = null;
        json(res, { ok: false, error: "无法发送确认卡片（无可用主用户通道），请在应用设置中手动切换工作目录" }, 400);
      }
      return true;
    }
    const { oldDir } = applyWorkspaceHotSwitch(newDir);
    json(res, { ok: true, message: `工作目录已切换`, dir: newDir, oldDir });
    return true;
  }
  return false;
}

async function handleAgentAdmin(_method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (_method !== "POST") return false;
  const body = JSON.parse(await readBody(req));
  const { action } = body as { action: string };
  const supportedActions = ["stop", "restart", "reset", "clean", "launch"];

  if (action === "launch") {
    const { message, chatId: bodyChatId, channelId: bodyChannelId, invokerSessionKey } = body as {
      message?: string; chatId?: string; channelId?: string; invokerSessionKey?: string;
    };
    if (!message?.trim()) { json(res, { ok: false, error: "message is required" }, 400); return true; }
    const chatId = bodyChatId?.trim();
    if (!chatId || !chatId.includes("|")) {
      json(res, { ok: false, error: "launch 须在聊天会话中调用（无法解析当前 chat）" }, 400);
      return true;
    }
    const channelId = bodyChannelId || parseChatKey(chatId).channelId;
    const rt = pickChannel(channelId || undefined);
    if (!rt) {
      json(res, { ok: false, error: "无法解析消息通道" }, 400);
      return true;
    }
    if (!APP_DATA_DIR) {
      json(res, { ok: false, error: "APP_DATA_DIR 未配置" }, 500);
      return true;
    }
    const { sessionKey, workspaceDir } = createTempChatSession(APP_DATA_DIR, chatId);
    if (!setActiveSession(chatId, sessionKey, true)) {
      json(res, { ok: false, error: "会话路由绑定失败" }, 409);
      return true;
    }
    const internalMsgId = `internal_temp_${Date.now()}`;
    sessionToChatMap.set(sessionKey, chatId);
    const launchSenderOpenId = rt.cfg.mainUserOpenId?.trim();
    pushToFileQueue(message.trim(), internalMsgId, `daemon-${process.pid}`, sessionKey, false, {
      chatType: "p2p",
      chatId,
      senderType: "user",
      ...(launchSenderOpenId ? { senderOpenId: launchSenderOpenId } : {}),
    });
    trackMessageSession(internalMsgId, sessionKey);
    rememberSessionKey(sessionKey);
    broadcastQueueEvent(chatId);
    broadcastTempChatActiveEvent({ chatId, sessionKey, invokerSessionKey: invokerSessionKey?.trim() });
    log("INFO", `临时会话已创建并入队: ${sessionKey} len=${message.trim().length}`);
    json(res, { ok: true, sessionKey, workspaceDir, message: "已切换临时目录会话并入队" });
    return true;
  }
  if (action === "reset") {
    // reset 只重置调用者自己的会话，目标由调用方给出的 sessionKey 定死。
    // 以前这里不看调用者、拼主用户飞书会话入队 /reset：在应用内调 reset
    // 实际清的是飞书主会话。认不出调用者就拒绝，绝不兜底到别人会话上。
    const invokerSessionKey = (body as { invokerSessionKey?: string }).invokerSessionKey?.trim();
    if (!invokerSessionKey) {
      json(res, { ok: false, error: "reset 必须带 invokerSessionKey（调用者所在会话），无法确定时拒绝重置" }, 400);
      return true;
    }
    const resetMsgId = `api-${Date.now()}`;
    pushCommandToQueue("/reset", resetMsgId, "mcp-api", chatIdFromSessionKey(invokerSessionKey), "p2p", undefined, undefined, undefined, undefined, invokerSessionKey);
    json(res, { ok: true, sessionKey: invokerSessionKey, message: "reset queued for invoker session" });
    return true;
  }
  if (supportedActions.includes(action)) {
    if (action === "stop" || action === "restart") {
      for (const key of [...activePollConnections.keys()]) {
        terminateSession(key);
      }
    }
    const msgId = `api-${Date.now()}`;
    // 带上任一已绑定主用户的 chatKey，否则 electron 侧 isMainUser 会判非管理员拒绝 /restart 等
    let adminChatId: string | undefined;
    let adminChatType: string | undefined = "p2p";
    for (const rt of channels.values()) {
      if (rt.cfg.mainUserEnabled && rt.cfg.mainUserChatId?.trim()) {
        adminChatId = makeChatKey(rt.cfg.id, rt.cfg.mainUserChatId.trim());
        break;
      }
    }
    pushCommandToQueue(`/${action}`, msgId, `mcp-api`, adminChatId, adminChatType);
    json(res, { ok: true, message: `/${action} command queued` });
    return true;
  }
  json(res, { ok: false, error: `unknown action, supported: ${supportedActions.join(", ")}` }, 400);
  return true;
}

/** 宿主对「要它做件事」请求的回执 / 结果（协议见 shared/host-rpc.ts）；不认识的 id（已超时、已完成）静默忽略 */
async function handleHostRpcReply(method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (method !== "POST") return false;
  let body: unknown;
  try { body = JSON.parse(await readBody(req)); } catch { json(res, { ok: false, error: "invalid json" }, 400); return true; }
  json(res, { ok: true, known: getHostRpc().settle(body) });
  return true;
}

const ADMIN_ENTITY_ROUTES: Record<string, RouteHandler> = {
  "/api/workspace": handleWorkspaceAdmin,
  "/api/agent": handleAgentAdmin,
  "/api/host-rpc": handleHostRpcReply,
};

/** sessionKey 属于某个应用内对话通道的固定主用户私聊时返回该通道运行时 */
function appChannelOfSession(sessionKey: string): ChannelRuntime | undefined {
  const channelId = channelIdFromSessionKey(sessionKey);
  const rt = channelId ? channels.get(channelId) : undefined;
  if (rt?.cfg.type !== "app") return undefined;
  return chatIdFromSessionKey(sessionKey) === makeChatKey(rt.cfg.id, APP_CHANNEL_CHAT_ID) ? rt : undefined;
}

/** 排队的消息被别处丢弃（队列面板删除、停止并清空队列）时，应用内对话暂存区里的对应记录一并移除 */
function dropQueuedAppItems(sessionKey: string, messageIds: string[]): void {
  const key = normalizeSessionKey(sessionKey);
  if (key && appChannelOfSession(key)) appChat.dropQueued(key, messageIds);
}

async function handleAppChatApi(pathname: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  const body = JSON.parse(await readBody(req)) as {
    sessionKey?: string; sessionKeys?: string[]; channelId?: string; text?: string; images?: string[]; questionId?: string; option?: string; messageId?: string; path?: string; query?: string; anchorId?: string; mode?: string;
  };
  const sessionKey = normalizeSessionKey(body.sessionKey);

  if (pathname === "/api/app-chat/usage") {
    json(res, { ok: true, bytes: appChat.usageBytes(body.channelId ?? "") });
    return true;
  }

  if (pathname === "/api/app-chat/last-active") {
    const times: Record<string, number> = {};
    for (const raw of Array.isArray(body.sessionKeys) ? body.sessionKeys : []) {
      const key = normalizeSessionKey(raw);
      if (!appChannelOfSession(key)) continue;
      const ts = appChat.lastActiveAt(key);
      if (ts !== undefined) times[appChatSessionId(key)] = ts;
    }
    json(res, { ok: true, times });
    return true;
  }

  if (pathname === "/api/app-chat/clear" && !sessionKey) {
    const rt = body.channelId ? channels.get(body.channelId) : undefined;
    if (rt?.cfg.type !== "app") { json(res, { ok: false, error: "通道不存在或不是应用内对话" }, 400); return true; }
    appChat.clearChannel(rt.cfg.id);
    json(res, { ok: true });
    return true;
  }

  // 重置会话的收口：关掉还没交给 Agent 的问题（不经汇总入队，答案不进新会话）、取消最近任务清单的
  // 未完成项（任务条是渲染时从记录反推出来的，不清掉新会话还会挂着旧清单）、把飞书卡上还开着的题
  // 全部关掉、收尾提问轮次、撤掉「保活中」。
  // 顺序要紧：关题和强关飞书卡必须在收尾轮次之前——收尾轮次会把已答完的题当汇总入队，
  // 先关掉它们就不会再被交出；强关不等轮次结束判定，因为重置就是整轮作废。
  // 放在「非应用内通道」guard 之前：收口是跨通道的（飞书会话的卡和轮次也要收），放后面会被 400 挡掉。
  if (pathname === "/api/app-chat/session-closeout") {
    questionWaits.cancel(sessionKey);
    const closed = appChat.closeUndeliveredQuestions(sessionKey, "会话已重置，问题已关闭");
    const todosClosed = appChat.clearLatestTodosOnReset(sessionKey);
    await expireOpenCardQuestionsForSession(sessionKey, "会话已重置，问题已关闭", () => true, { force: true });
    endQuestionRound(sessionKey);
    appChat.clearStandby(sessionKey);
    void clearStandbyStreamCard(sessionKey);
    json(res, { ok: true, closed, todosClosed });
    return true;
  }

  const rt = appChannelOfSession(sessionKey);
  if (!rt) { json(res, { ok: false, error: "会话不属于应用内对话通道" }, 400); return true; }

  if (pathname === "/api/app-chat/history") {
    // 暂存区与真实队列对账，再把历史交出去；带 limit 只给最近一页（见 app-chat-history-page.ts），不带就是整段
    if (appChat.hasQueued(sessionKey)) appChat.reconcileQueued(sessionKey, listPendingMessageIds(sessionKey));
    const page = pageChatHistory(appChat.list(sessionKey), parseHistoryQuery(body));
    json(res, { ok: true, items: page.items, hasMore: page.hasMore });
    return true;
  }

  // 在完整历史里搜（界面只加载了最近一页）：命中只带定位用的 id 和一小段文字
  if (pathname === "/api/app-chat/search") {
    json(res, { ok: true, ...searchChatItems(appChat.list(sessionKey), typeof body.query === "string" ? body.query : "") });
    return true;
  }

  // 手机端取图片/文件前的归属校验：只回一个是/否，不必把整段历史传过去
  if (pathname === "/api/app-chat/references-path") {
    json(res, { ok: true, owned: appChat.referencesPath(sessionKey, typeof body.path === "string" ? body.path : "") });
    return true;
  }

  // 暂存区：撤回一条还在排队的消息。已被 Agent 领取就撤不回了，同步清掉排队标记让界面收敛
  if (pathname === "/api/app-chat/queue-remove") {
    const messageId = body.messageId?.trim() ?? "";
    if (!appChat.queuedItem(sessionKey, messageId)) { json(res, { ok: false, error: "这条消息已送达 Agent" }, 409); return true; }
    if (!removePendingMessage(sessionKey, messageId)) {
      appChat.markDelivered(sessionKey, [messageId]);
      json(res, { ok: false, error: "这条消息已送达 Agent" }, 409);
      return true;
    }
    appChat.removeItem(sessionKey, messageId);
    json(res, { ok: true });
    return true;
  }

  // 暂存区：改一条还在排队的消息的正文（图片保持不变），排队顺序不变
  if (pathname === "/api/app-chat/queue-edit") {
    const messageId = body.messageId?.trim() ?? "";
    const text = (body.text ?? "").trim();
    const item = appChat.queuedItem(sessionKey, messageId);
    if (!item) { json(res, { ok: false, error: "这条消息已送达 Agent" }, 409); return true; }
    const images = (item.images ?? []).filter((p) => fs.existsSync(p));
    if (!text && images.length === 0) { json(res, { ok: false, error: "消息不能为空，不要的话请删除它" }, 400); return true; }
    const content = [...images.map((p) => `[图片已保存: ${p}]`), text].filter(Boolean).join("\n");
    if (!rewritePendingMessage(sessionKey, messageId, content)) {
      appChat.markDelivered(sessionKey, [messageId]);
      json(res, { ok: false, error: "这条消息已送达 Agent" }, 409);
      return true;
    }
    appChat.editQueuedText(sessionKey, messageId, text);
    json(res, { ok: true });
    return true;
  }

  // 暂存区「立即发送」：排队的消息先进聊天流，不等打断完成、Agent 领走（和 /f 直接上屏一致）。
  // 只改界面上的位置，消息还在真实队列里，Agent 之后照常领取
  if (pathname === "/api/app-chat/queue-release") {
    json(res, { ok: true, released: appChat.releaseQueued(sessionKey) });
    return true;
  }

  // 删除/重新回答的第一步：只算计划不改任何东西（界面确认框要拿条数；执行时 Electron 还会先重置上下文）
  if (pathname === "/api/app-chat/truncate-plan") {
    const anchorId = body.anchorId?.trim() ?? "";
    const mode = body.mode === "regen" ? "regen" : "delete";
    const planned = appChat.planTruncate(sessionKey, anchorId, mode);
    if (!planned.ok) { json(res, { ok: false, error: planned.error }, 409); return true; }
    json(res, {
      ok: true,
      removedCount: planned.plan.removedCount,
      primingCount: planned.plan.primingTurns.length,
      retainedTurns: planned.plan.retainedTurns,
      primingTurns: planned.plan.primingTurns,
      ...(planned.plan.trigger ? { trigger: planned.plan.trigger } : {}),
    });
    return true;
  }

  // 第二步：界面记录真正截断（引擎上下文的重置在 Electron 侧先做完，这里只动记录）
  if (pathname === "/api/app-chat/truncate-apply") {
    const anchorId = body.anchorId?.trim() ?? "";
    const mode = body.mode === "regen" ? "regen" : "delete";
    const planned = appChat.planTruncate(sessionKey, anchorId, mode);
    if (!planned.ok) { json(res, { ok: false, error: planned.error }, 409); return true; }
    let removed: string[];
    try {
      removed = appChat.truncateFrom(sessionKey, planned.plan.cutIndex, planned.plan.orphanIds, planned.plan.trigger?.images);
    } catch (e) {
      json(res, { ok: false, error: e instanceof Error ? e.message : String(e) }, 409);
      return true;
    }
    const trigger = mode === "regen" ? planned.plan.trigger : undefined;
    // 点选答案的记录还在：直接重交，不走发送链（那条链会补一个用户气泡）。挪到末尾的记录是新 id，登记后才回得到原会话
    if (trigger?.answerAnchorId) {
      trackMessageSession(trigger.answerAnchorId, sessionKey);
      enqueueAppAnswers(sessionKey, trigger.text, trigger.answerAnchorId);
    }
    json(res, {
      ok: true,
      removedCount: removed.length,
      ...(trigger && !trigger.answerAnchorId ? { trigger } : {}),
    });
    return true;
  }

  if (pathname === "/api/app-chat/clear") {
    appChat.clearSession(sessionKey);
    json(res, { ok: true });
    return true;
  }

  if (pathname !== "/api/app-chat/send") return false;

  const chatKey = chatIdFromSessionKey(sessionKey);
  if (!setActiveSession(chatKey, sessionKey, true)) { json(res, { ok: false, error: "会话路由绑定失败" }, 409); return true; }

  if (body.questionId) {
    const option = body.option?.trim();
    if (!option) { json(res, { ok: false, error: "option 必填" }, 400); return true; }
    const answered = appChat.answerQuestion(sessionKey, body.questionId, option);
    if (!answered.ok) {
      json(res, { ok: false, error: "该问题已关闭或已作答" }, 409);
      return true;
    }
    // 点选只记下答案：这一轮的题选完、且这一轮已结束才有 deliver，否则等 Agent 进入等待时再交
    if (answered.deliver !== undefined) enqueueAppAnswers(sessionKey, answered.deliver, body.questionId);
    // Agent 正原地等这批题（阻塞式提问）：这批答完，答案就作为那次提问调用的结果交给它，不再另发消息
    const handedToWaiter = questionWaits.notifyAnswered(sessionKey);
    json(res, { ok: true, delivered: answered.deliver !== undefined || handedToWaiter });
    return true;
  }

  const text = (body.text ?? "").trim();
  // 粘贴时图片先放在临时目录（24 小时后会被清掉）。发出去的这一刻收进会话自己的目录：之后记录里、交给 Agent 的都是这份，
  // 和会话记录同生命周期，不会过几天打开聊天变成「图片不可用」
  const sources = (Array.isArray(body.images) ? body.images : []).filter((p) => typeof p === "string" && fs.existsSync(p));
  const images = appChat.adoptImages(sessionKey, sources);
  if (!text && images.length === 0) { json(res, { ok: false, error: "消息为空" }, 400); return true; }

  const messageId = `app_${randomUUID()}`;
  trackMessageSession(messageId, sessionKey);
  // 带图发出的消息：只有 /f 仍是指令（图片标记跟在指令文本后面，一起交给 Agent）；别的指令带图照旧按普通消息处理
  const asCommand = isCommand(text) && (images.length === 0 || isImageCarryingCommand(text));
  // Agent 正在干活时发来的普通消息要排队，界面放进暂存区；指令和项目草稿填写即时处理，不排队。
  // 「在干活」= 有未收口的回合卡，或有已领取未确认的消息：后者覆盖领取之后、第一段输出之前回合卡还没出现的空窗
  const agentBusy = appChat.hasLiveTurn(sessionKey) || hasClaimedMessage(sessionKey);
  const queued = !asCommand && !hasProjectNewDraft(chatKey) && agentBusy;
  appChat.addUser(sessionKey, messageId, text, images, queued);

  if (asCommand) {
    handleCommand(commandTextWithImages(text, images), messageId, chatKey, "p2p").catch((e: unknown) =>
      log("ERROR", `[${rt.cfg.name}] 指令处理失败: ${e instanceof Error ? e.message : String(e)}`),
    );
  } else if (hasProjectNewDraft(chatKey)) {
    process.stdout.write(`__PROJECT_NEW_FILL__:${JSON.stringify({ chatId: chatKey, messageId, text })}\n`);
  } else {
    // 用户直接打字：那一轮已结束的题一并收口——已选的答案、没选而被关掉的题汇总成独立一条先交给 Agent
    // （用户之后编辑/撤回自己的消息不会连带丢掉它）；那一轮还在跑的题不动
    const closedSummary = appChat.closeEndedQuestions(sessionKey, "问题已关闭");
    if (closedSummary) enqueueAppAnswers(sessionKey, closedSummary, undefined);
    const content = [...images.map((p) => `[图片已保存: ${p}]`), text].filter(Boolean).join("\n");
    pushMessage(content, messageId, chatKey, "p2p", undefined, undefined, { senderType: "user" });
  }
  json(res, { ok: true, messageId, adoptedImages: Object.fromEntries(sources.map((from, i) => [from, images[i]])) });
  return true;
}

async function handleAdminApi(pathname: string, method: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (!pathname.startsWith("/api/")) return false;
  if (method === "POST" && pathname.startsWith("/api/app-chat/")) return handleAppChatApi(pathname, req, res);
  if (pathname.startsWith("/api/mcp-oauth/")) return handleMcpOAuthApi(pathname, req, res);

  if (method === "GET" && pathname === "/api/status") {
    const tasks = readTasks();
    const recentlyActive = lastMcpRequestTime > 0 && (Date.now() - lastMcpRequestTime) < 120_000;
    const channelList = getChannelStatusList();
    json(res, {
      daemon: {
        running: true, version: PKG_VERSION, uptime: Math.floor(process.uptime()), port: daemonPort,
        agentRunning: activeMcpConnections > 0 || recentlyActive,
        sessionAgentCount: activeMcpConnections,
      },
      queue: { length: getFileQueueLength() },
      tasks: { total: tasks.length, enabled: tasks.filter((t) => t.enabled).length },
      channels: channelList,
      feishu: { connected: channelList.some((c) => c.type === "feishu" && c.connected), hasChatId: channelList.some((c) => c.type === "feishu" && c.mainUserBound) },
      wechat: { enabled: channelList.some((c) => c.type === "wechat"), status: channelList.some((c) => c.type === "wechat" && c.status === "connected") ? "connected" : "disconnected" },
    });
    return true;
  }

  const crudHandler = ADMIN_CRUD_ROUTES[pathname];
  if (crudHandler) return crudHandler(method, req, res);

  // ── 消息发送 API ──
  if (method === "POST" && pathname === "/api/send-text") {
    const body = JSON.parse(await readBody(req));
    const { text, message_id, session_key, invoker_session_key, titled_text, as_reply } = body as { text: string; message_id?: string; session_key?: string; invoker_session_key?: string; titled_text?: string; as_reply?: boolean };
    if (!text) { json(res, { ok: false, error: "text is required" }, 400); return true; }
    // 「发回复」工具发的：回合收口时只留它发的，Agent 自己流出来的正文不再留（应用内、飞书卡各自按这个标记取舍）
    const byReplyTool = as_reply === true;
    if (rejectUnroutedSend(res, "send-text", session_key, message_id)) return true;

    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { log("WARN", `[send-text] 通道解析失败: ${ch.message} (session=${session_key ?? "-"})`); json(res, { ok: false, error: ch.message }, 400); return true; }
    if (ch.type === "app") {
      const itemId = appChat.addText(resolveAppSessionKey(ch, message_id, session_key), text, isInTurnSend(session_key, invoker_session_key), byReplyTool);
      if (session_key) touchSessionLastReply(session_key);
      json(res, { ok: true, message_id: itemId || undefined });
      return true;
    }
    if (ch.type === "wechat") {
      json(res, { ok: await ch.rt.wechat!.sendText(ch.chatId, text) });
    } else {
      const sender = ch.rt.sender!;
      // 卡内 <at id=> 自带显示+通知：IM 语法直转后落卡，不再暂存/补发
      const cardBody = LarkSender.stripAtTagsForCardDisplay(text);
      // 有活跃卡则正文并入；无卡则建卡即带正文（防空白卡闪现）。
      // bodyMerged 由串行链内保证（SDK 竞态建卡时并入已有卡）——为 false 必须回退独立消息，严禁静默吞正文
      if (session_key && !isIndependentTaskSend(session_key, invoker_session_key)) {
        const r = await ensureStreamCardForMcpMerge(session_key, ch, cardBody, byReplyTool);
        if (r.state && r.bodyMerged) {
          touchSessionLastReply(session_key);
          json(res, { ok: true, message_id: r.state.messageId, merged: true });
          return true;
        }
        // fall through：无卡（降级/建卡失败）、刷卡失败 → 独立消息兜底
      }
      const header = resolveSendCardHeader(ch, {
        sessionKey: session_key,
        invokerSessionKey: invoker_session_key,
        messageId: message_id,
        tasks: readTasksSafe(),
      });
      const { title } = header;
      // 任务消息：横幅已经是任务名时，正文不再重复写一遍
      const cardText = resolveSendCardText(header, text, titled_text);
      // 独立定时任务不建流式卡，没有收口页脚；它的卡片在这里补一行「用的哪个模型」。其余会话（走不到这里的、或不是独立任务的）不加
      const footer = taskCardFooter({
        sessionKey: session_key,
        invokerSessionKey: invoker_session_key,
        tasks: readTasksSafe(),
        modelLabelOf: (k) => sessionModelLabel.get(normalizeSessionKey(k) || k),
      });
      let sentMsgId: string | undefined;
      // p2p 直发砍引用条；群聊保留 reply；internal_ 不可 reply
      if (shouldReplyToMessage(ch, message_id)) {
        sentMsgId = await sender.sendMessage(cardText, message_id, undefined, title, false, footer);
        if (!sentMsgId) {
          log("INFO", `回复退避: message_id=${message_id} → ${ch.chatId ? `chat_id=${ch.chatId}` : "无目标"}`);
          if (ch.chatId) sentMsgId = await sender.sendMessage(cardText, undefined, ch.chatId, title, false, footer);
        }
      } else {
        if (!ch.chatId) { json(res, { ok: false, error: "无法解析发送目标 chatId" }, 400); return true; }
        sentMsgId = await sender.sendMessage(cardText, undefined, ch.chatId, title, false, footer);
      }
      if (sentMsgId && session_key) trackMessageSession(sentMsgId, session_key);
      json(res, { ok: !!sentMsgId, message_id: sentMsgId });
    }
    if (session_key) touchSessionLastReply(session_key);
    return true;
  }

  if (method === "POST" && pathname === "/api/project-new-form") {
    const body = JSON.parse(await readBody(req));
    const { message_id, session_key, repo_roots, repo_profiles, worktree_root } = body as {
      message_id?: string; session_key?: string; repo_roots?: string[];
      repo_profiles?: { path: string; baseBranch: string }[]; worktree_root?: string
    };
    if (rejectUnroutedSend(res, "project-new-form", session_key, message_id)) return true;
    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { json(res, { ok: false, error: ch.message }, 400); return true; }
    if (ch.type === "wechat" || ch.type === "app") {
      const roots = (repo_roots || []).map((r, i) => `#${i + 1} ${r}`).join("\n") || "(无预置代码仓库，请在路径里手填)";
      const tip = [
        `${ch.type === "wechat" ? "微信" : "应用内对话"}暂不支持表单卡片，请用一行命令：`,
        "/p new <名> <代码仓库序号或路径> <基线分支> <新建分支名> <目标…>",
        "",
        `worktree 根: ${worktree_root || "(未设)"}`,
        `代码仓库:\n${roots}`,
      ].join("\n");
      let sent = true;
      if (ch.type === "wechat") sent = await ch.rt.wechat!.sendText(ch.chatId, tip);
      else appChat.addNotice(resolveAppSessionKey(ch, message_id), tip);
      json(res, { ok: sent, degraded: true });
      return true;
    }
    const sender = ch.rt.sender!;
    const chatKey = ch.chatId ? makeChatKey(ch.rt.cfg.id, ch.chatId) : (session_key || "");
    if (chatKey) {
      saveProjectNewDraft({
        chatKey,
        step: "feishu_pick",
        formMode: "main",
        formRepoProfiles: repo_profiles || [],
        formExtraRepos: [],
        updatedAt: Date.now(),
      });
    }
    const draft = chatKey ? getProjectNewDraft(chatKey) : undefined;
    const items = chatKey ? await listFeishuProjectsForPicker() : null;
    if (draft) {
      if (items?.length) {
        draft.step = "feishu_pick";
        draft.formFeishuPickItems = items;
      } else {
        draft.step = "form";
        draft.formFeishuPickItems = undefined;
      }
      saveProjectNewDraft(draft);
    }
    const card = items?.length
      ? LarkSender.buildProjectNewFeishuPickCard({
          items: feishuPickOptionLabels(items),
          worktreeRoot: worktree_root,
        })
      : buildProjectNewFormCardData(
          draft ?? {
            chatKey: chatKey || "",
            step: "form",
            formMode: "main",
            formRepoProfiles: repo_profiles || [],
            formExtraRepos: [],
            updatedAt: Date.now(),
          },
          worktree_root,
        );
    let sent = message_id && !message_id.startsWith("internal_")
      ? await sender.sendInteractiveCard(card, message_id, undefined)
      : undefined;
    if (sent === undefined && ch.chatId) {
      sent = await sender.sendInteractiveCard(card, undefined, ch.chatId);
    }
    if (sent === undefined) {
      const roots = (repo_roots || []).map((r, i) => `#${i + 1} ${r}`).join("\n") || "(无预置代码仓库)";
      const tip = [
        "❌ 创建项目表单卡片被飞书拒绝（请检查路径/卡片格式）。临时可用一行命令：",
        "/p new <名> <代码仓库序号或路径> <基线分支> <新建分支名> <目标…>",
        "",
        `worktree 根: ${worktree_root || "(未设)"}`,
        `代码仓库:\n${roots}`,
      ].join("\n");
      if (message_id && !message_id.startsWith("internal_")) await sender.sendMessage(tip, message_id, undefined);
      else if (ch.chatId) await sender.sendMessage(tip, undefined, ch.chatId);
      json(res, { ok: false, error: "feishu card rejected" });
      return true;
    }
    json(res, { ok: true, message_id: typeof sent === "string" ? sent : undefined });
    return true;
  }

  if (method === "POST" && pathname === "/api/project-setup-form") {
    const body = JSON.parse(await readBody(req));
    const { message_id, session_key, form, patch_message_id, worktree_root, gitlab_host, token_masked } = body as {
      message_id?: string; session_key?: string;
      form?: "repo" | "worktree" | "gitlab"; patch_message_id?: string;
      worktree_root?: string; gitlab_host?: string; token_masked?: string;
    };
    if (rejectUnroutedSend(res, "project-setup-form", session_key, message_id)) return true;
    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { json(res, { ok: false, error: ch.message }, 400); return true; }
    if (ch.type === "wechat" || ch.type === "app") {
      // 微信/应用内对话无表单卡：调用方降级走分步问答
      json(res, { ok: false, degraded: true, error: `${ch.type} form unsupported` });
      return true;
    }
    const sender = ch.rt.sender!;
    const card = (form === "worktree" || form === "gitlab")
      ? LarkSender.buildSetupFieldFormCard({ form, worktreeRoot: worktree_root, gitlabHost: gitlab_host, tokenMasked: token_masked })
      : LarkSender.buildRepoSetupFormCard();
    // 单卡多视图：按钮点击来源时原卡直接切到表单视图
    if (patch_message_id && !patch_message_id.startsWith("internal_")) {
      const patched = await sender.patchRawCard(patch_message_id, card);
      if (patched) { json(res, { ok: true, message_id: patch_message_id }); return true; }
    }
    let sent = message_id && !message_id.startsWith("internal_")
      ? await sender.sendInteractiveCard(card, message_id, undefined)
      : undefined;
    if (sent === undefined && ch.chatId) {
      sent = await sender.sendInteractiveCard(card, undefined, ch.chatId);
    }
    json(res, { ok: sent !== undefined, message_id: typeof sent === "string" ? sent : undefined });
    return true;
  }

  if (method === "POST" && pathname === "/api/send-question") {
    const body = JSON.parse(await readBody(req));
    const { text, options, multi_select, message_id, session_key, invoker_session_key, batch_id } = body as { text: string; options: unknown; multi_select?: unknown; message_id?: string; session_key?: string; invoker_session_key?: string; batch_id?: string };
    const opts = (Array.isArray(options) ? options : []).map((o) => String(o).trim()).filter(Boolean).slice(0, 10);
    // 多选：只有 2 个及以上选项才有意义（单个选项勾选无从谈起，按普通单选发）
    const multi = multi_select === true && opts.length >= 2;
    if (!text?.trim() || opts.length === 0) { json(res, { ok: false, error: "text 与 options 必填" }, 400); return true; }
    if (rejectUnroutedSend(res, "send-question", session_key, message_id)) return true;

    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { log("WARN", `[send-question] 通道解析失败: ${ch.message} (session=${session_key ?? "-"})`); json(res, { ok: false, error: ch.message }, 400); return true; }

    if (ch.type === "app") {
      const appSessionKey = resolveAppSessionKey(ch, message_id, session_key);
      // 独立定时任务没有会话回合，一轮永远等不到结束：它的题不记轮次，选完就交
      const round = session_key && isIndependentTaskSend(session_key, invoker_session_key) ? undefined : questionRounds.current(appSessionKey);
      const no = round ? questionRounds.nextQuestionNo(appSessionKey) : undefined;
      const questionId = appChat.addQuestion(appSessionKey, text, opts, multi, round, no);
      trackMessageSession(questionId, appSessionKey);
      json(res, { ok: true, message_id: questionId, ...(no !== undefined ? { no } : {}) });
    } else if (ch.type === "wechat") {
      // 微信无交互卡片：降级为文本选项列表，用户直接回复字母或内容
      const fallback = `${text}\n\n${multi ? "可多选，请回复多个字母或选项内容（用空格或逗号隔开）:" : "请回复字母或选项内容:"}\n${opts.map((o, i) => `${questionOptionLetter(i)}. ${o}`).join("\n")}`;
      json(res, { ok: await ch.rt.wechat!.sendText(ch.chatId, fallback), degraded: true });
    } else {
      const sender = ch.rt.sender!;
      // 问题一律进流式卡（思考开关只影响思考/工具面板显隐）；合并失败才降级独立卡；独立定时任务直接发独立卡
      if (session_key && !isIndependentTaskSend(session_key, invoker_session_key)) {
        // 建卡/并卡 + 设未决问题 + finish 刷卡整段入全序链，防与 SDK flush / 收口交错
        const qResult = await enqueueCardOp(session_key, async (): Promise<{ messageId?: string; no: number } | undefined> => {
          const ensured = await ensureAgentStreamCard(session_key, { segments: [] }, ch);
          if (!ensured.ok) return undefined;
          const stream = agentStreamCards.get(session_key);
          if (!stream) return undefined;
          const displayBody = questionDisplayBody(text);
          const blockId = `q${Date.now()}_${hashStreamPart(String(Math.random())).slice(0, 4)}`;
          // 回合已 finish 但仍有未决题时，后续 send_question 须续写同卡而非降级独立卡
          if (stream.finished) stream.finished = false;
          const no = questionRounds.nextQuestionNo(session_key);
          // 同一次调用的题挂在同一个位置：流式卡的时间线要等 SDK 防抖后才推过来，每道题各取一次下标会被两题之间到达的更新拆开
          const batchAnchor = batch_id ? stream.questionBlocks.find((b) => b.batch === batch_id) : undefined;
          stream.questionBlocks.push({
            blockId,
            insertAt: batchAnchor?.insertAt ?? stream.lastSegments.length,
            ...(batch_id ? { batch: batch_id } : {}),
            text: displayBody,
            options: opts,
            ...(multi ? { multi: true } : {}),
            round: questionRounds.current(session_key),
            owner: questionRounds.owner(session_key),
            no,
          });
          let mergedOk = await refreshAgentStreamCard(session_key, stream, ch, { finish: false });
          if (!mergedOk) {
            mergedOk = await refreshAgentStreamCard(session_key, stream, ch, { finish: false });
          }
          if (!mergedOk) {
            stream.questionBlocks = stream.questionBlocks.filter((b) => b.blockId !== blockId);
            log("WARN", `[send-question] 流式卡刷新失败 session=${session_key} blocks=${stream.questionBlocks.length}`);
            return undefined;
          }
          if (stream.messageId) {
            rememberStreamCardQuestion(stream, {
              text, displayBody, options: opts, sessionKey: session_key,
              chatKey: session_key ? chatIdFromSessionKey(session_key) : (ch.chatId ? makeChatKey(ch.rt.cfg.id, ch.chatId) : undefined),
              createdAt: Date.now(),
              title: stream.sessionTitle,
              questionBlockId: blockId,
            });
            trackMessageSession(stream.messageId, session_key);
          }
          return { messageId: stream.messageId, no };
        });
        if (qResult) {
          touchSessionLastReply(session_key);
          json(res, { ok: true, message_id: qResult.messageId, merged: true, no: qResult.no });
          return true;
        }
        if (agentStreamCards.has(session_key)) {
          log("WARN", `[send-question] 已有流式卡，拒绝降级独立题卡 session=${session_key}`);
          json(res, { ok: false, error: "流式卡合并失败，未发送独立题卡" }, 500);
          return true;
        }
      }
      const { title } = resolveSendCardHeader(ch, {
        sessionKey: session_key,
        invokerSessionKey: invoker_session_key,
        messageId: message_id,
        tasks: readTasksSafe(),
      });
      const displayBody = questionBodyWithOptions(text, opts);
      // 独立题卡只有一道题：一页（选项、「跳过」「手动输入」，多选另有「提交」）。答完用 displayBody（带 A./B. 选项表）定格。
      const sendQuestionCard = (replyId?: string, chatId?: string) => sender.sendQuestionPageCard({
        page: questionPageView({ text, options: opts, multi }, emptyPageDraft(), 0, 1, session_key),
        title,
      }, replyId, chatId);
      // p2p 直发；群聊先 reply，失败再直发（null=已回复成功勿再发）
      let sentMsgId: string | null | undefined;
      if (shouldReplyToMessage(ch, message_id)) {
        sentMsgId = await sendQuestionCard(message_id);
        if (sentMsgId === undefined) {
          log("INFO", `问题卡片回复退避: message_id=${message_id} → ${ch.chatId ? `chat_id=${ch.chatId}` : "无目标"}`);
          if (ch.chatId) sentMsgId = await sendQuestionCard(undefined, ch.chatId);
        }
      } else {
        if (!ch.chatId) { json(res, { ok: false, error: "无法解析发送目标 chatId" }, 400); return true; }
        sentMsgId = await sendQuestionCard(undefined, ch.chatId);
      }
      const ok = sentMsgId !== undefined; // null 也算成功（已回复到原聊天）
      if (typeof sentMsgId === "string" && sentMsgId) {
        rememberCardQuestion(sentMsgId, {
          text, displayBody, options: opts, sessionKey: session_key,
          chatKey: session_key ? chatIdFromSessionKey(session_key) : (ch.chatId ? makeChatKey(ch.rt.cfg.id, ch.chatId) : undefined),
          createdAt: Date.now(), title, paged: true,
          ...(multi ? { multi: true } : {}),
        });
        if (session_key) trackMessageSession(sentMsgId, session_key);
      }
      json(res, { ok, message_id: typeof sentMsgId === "string" ? sentMsgId : undefined });
    }
    if (session_key) touchSessionLastReply(session_key);
    return true;
  }

  if (method === "POST" && pathname === "/api/send-form") {
    const body = JSON.parse(await readBody(req));
    const { title, fields, submit_label, submit_by_anyone, message_id, session_key, invoker_session_key } = body as {
      title?: unknown; fields?: unknown; submit_label?: unknown; submit_by_anyone?: unknown;
      message_id?: string; session_key?: string; invoker_session_key?: string;
    };
    const normalized = normalizeGenericFormSpec({ title, fields, submit_label, submit_by_anyone });
    if (!normalized.ok) { json(res, { ok: false, error: normalized.error }, 400); return true; }
    if (rejectUnroutedSend(res, "send-form", session_key, message_id)) return true;

    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { log("WARN", `[send-form] 通道解析失败: ${ch.message}`); json(res, { ok: false, error: ch.message }, 400); return true; }
    if (ch.type === "app") {
      json(res, { ok: false, error: "应用内对话这版暂不支持表单卡，请改用 send_question 向用户收集信息" }, 400);
      return true;
    }

    const spec = normalized.spec;
    if (ch.type === "wechat") {
      // 微信无交互卡片：降级为文本字段清单，用户打字回复
      const sent = await ch.rt.wechat!.sendText(ch.chatId, formatGenericFormTextFallback(spec));
      json(res, { ok: sent, degraded: true });
      return true;
    }

    const sender = ch.rt.sender!;
    const formId = randomUUID();
    const resolvedSessionKey = session_key || (message_id ? messageSessionMap.get(message_id) : undefined);
    const independent = !!resolvedSessionKey && isIndependentTaskSend(resolvedSessionKey, invoker_session_key);
    const entry: GenericFormEntry = {
      formId,
      sessionKey: resolvedSessionKey,
      chatKey: ch.chatId ? makeChatKey(ch.rt.cfg.id, ch.chatId) : (resolvedSessionKey ? chatIdFromSessionKey(resolvedSessionKey) : undefined),
      owner: resolvedSessionKey ? questionRounds.owner(resolvedSessionKey) : undefined,
      round: resolvedSessionKey && !independent ? questionRounds.current(resolvedSessionKey) : undefined,
      spec,
      createdAt: Date.now(),
    };
    // 先登记再发卡：用户点得再快，回调进来时字段表已经在册
    rememberGenericForm(entry);
    const sendForm = (replyId?: string, chatId?: string) => sender.sendGenericFormCard(spec, formId, resolvedSessionKey, replyId, chatId);
    let sentMsgId: string | null | undefined;
    if (shouldReplyToMessage(ch, message_id)) {
      sentMsgId = await sendForm(message_id);
      if (sentMsgId === undefined) {
        log("INFO", `[send-form] 回复退避: message_id=${message_id} → ${ch.chatId ? `chat_id=${ch.chatId}` : "无目标"}`);
        if (ch.chatId) sentMsgId = await sendForm(undefined, ch.chatId);
      }
    } else {
      if (!ch.chatId) {
        genericForms.delete(formId);
        scheduleGenericFormSave();
        json(res, { ok: false, error: "无法解析发送目标 chatId" }, 400);
        return true;
      }
      sentMsgId = await sendForm(undefined, ch.chatId);
    }
    if (sentMsgId === undefined) {
      genericForms.delete(formId);
      scheduleGenericFormSave();
      json(res, { ok: false, error: "表单卡发送失败" }, 500);
      return true;
    }
    if (typeof sentMsgId === "string" && sentMsgId) {
      entry.messageId = sentMsgId;
      scheduleGenericFormSave();
      if (resolvedSessionKey) trackMessageSession(sentMsgId, resolvedSessionKey);
    }
    json(res, { ok: true, form_id: formId, message_id: typeof sentMsgId === "string" ? sentMsgId : undefined });
    if (resolvedSessionKey) touchSessionLastReply(resolvedSessionKey);
    return true;
  }

  if (method === "POST" && pathname === "/api/withdraw-question") {
    const body = JSON.parse(await readBody(req));
    const { numbers, message_id, session_key, invoker_session_key } = body as { numbers: unknown; message_id?: string; session_key?: string; invoker_session_key?: string };
    const nos = [...new Set((Array.isArray(numbers) ? numbers : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (nos.length === 0) { json(res, { ok: false, error: "numbers 必填：send_question 返回的题号" }, 400); return true; }
    if (rejectUnroutedSend(res, "withdraw-question", session_key, message_id)) return true;

    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { log("WARN", `[withdraw-question] 通道解析失败: ${ch.message} (session=${session_key ?? "-"})`); json(res, { ok: false, error: ch.message }, 400); return true; }
    if (ch.type === "wechat") { json(res, { ok: false, error: "微信里的题是发出去的纯文本选项，没法撤回" }); return true; }
    if (!session_key || isIndependentTaskSend(session_key, invoker_session_key)) {
      json(res, { ok: false, error: "独立定时任务发的题不参与轮次，没法撤回" });
      return true;
    }

    try {
      if (ch.type === "app") {
        const appSessionKey = resolveAppSessionKey(ch, message_id, session_key);
        json(res, { ok: true, results: appChat.withdrawQuestions(appSessionKey, questionRounds.current(appSessionKey), nos, WITHDRAW_NOTE) });
      } else {
        json(res, { ok: true, results: await withdrawStreamQuestions(session_key, ch, nos) });
      }
    } catch (e: any) {
      json(res, { ok: false, error: e?.message ?? "撤回失败" }, 500);
    }
    return true;
  }

  if (method === "POST" && pathname === "/api/delete-message") {
    const body = JSON.parse(await readBody(req));
    const { message_id, session_key } = body as { message_id?: string; session_key?: string };
    if (!message_id) { json(res, { ok: false, error: "message_id is required" }, 400); return true; }
    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { log("WARN", `[delete-message] 通道解析失败: ${ch.message} (session=${session_key ?? "-"})`); json(res, { ok: false, error: ch.message }, 400); return true; }
    if (ch.type === "app") {
      const appSessionKey = resolveAppSessionKey(ch, undefined, session_key);
      json(res, { ok: appChat.removeItem(appSessionKey, message_id) });
      return true;
    }
    if (ch.type !== "feishu") { json(res, { ok: true, skipped: true }); return true; }
    const ok = await ch.rt.sender!.deleteMessage(message_id);
    json(res, { ok });
    return true;
  }

  if (method === "POST" && pathname === "/api/send-image") {
    const body = JSON.parse(await readBody(req));
    const { image_path, message_id, session_key, invoker_session_key } = body as { image_path: string; message_id?: string; session_key?: string; invoker_session_key?: string };
    if (!image_path) { json(res, { ok: false, error: "image_path is required" }, 400); return true; }
    if (rejectUnroutedSend(res, "send-image", session_key, message_id)) return true;
    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { log("WARN", `[send-image] 通道解析失败: ${ch.message} (session=${session_key ?? "-"})`); json(res, { ok: false, error: ch.message }, 400); return true; }
    let sentOk: boolean;
    if (ch.type === "app") {
      if (!fs.existsSync(image_path)) { json(res, { ok: false, error: "图片文件不存在" }, 400); return true; }
      appChat.addImage(resolveAppSessionKey(ch, message_id, session_key), image_path, isInTurnSend(session_key, invoker_session_key));
      sentOk = true;
    } else if (ch.type === "wechat") {
      sentOk = await ch.rt.wechat!.sendMedia(ch.chatId, image_path);
    } else if (session_key && !isIndependentTaskSend(session_key, invoker_session_key) && await embedImageInStreamCard(session_key, ch, image_path)) {
      // 回合进行中：图片并进了流式卡发出时的位置，没有独立消息（也就没有消息号可登记路由）
      sentOk = true;
    } else {
      const replyId = shouldReplyToMessage(ch, message_id) ? message_id : undefined;
      if (!replyId && !ch.chatId) { json(res, { ok: false, error: "无法解析发送目标 chatId" }, 400); return true; }
      const sentId = await ch.rt.sender!.sendImage(image_path, replyId, ch.chatId);
      // 登记出站消息路由：用户引用这张图片回复时能路由回原会话
      if (sentId && session_key) trackMessageSession(sentId, session_key);
      sentOk = !!sentId;
    }
    json(res, sentOk ? { ok: true } : { ok: false, error: "图片发送失败（文件不存在或上传/发送被拒，详见 daemon 日志）" });
    if (sentOk && session_key) {
      // 媒体是独立消息：不封口流式卡，后续输出继续落旧卡
      touchSessionLastReply(session_key);
    }
    return true;
  }

  if (method === "POST" && pathname === "/api/send-file") {
    const body = JSON.parse(await readBody(req));
    const { file_path, file_name, message_id, session_key, invoker_session_key } = body as { file_path: string; file_name?: string; message_id?: string; session_key?: string; invoker_session_key?: string };
    if (!file_path) { json(res, { ok: false, error: "file_path is required" }, 400); return true; }
    if (rejectUnroutedSend(res, "send-file", session_key, message_id)) return true;
    const ch = resolveChannel(routeTargetKey(session_key, message_id), { allowDefault: false });
    if (ch.type === "error") { log("WARN", `[send-file] 通道解析失败: ${ch.message} (session=${session_key ?? "-"})`); json(res, { ok: false, error: ch.message }, 400); return true; }
    let sentOk: boolean;
    if (ch.type === "app") {
      if (!fs.existsSync(file_path)) { json(res, { ok: false, error: "文件不存在" }, 400); return true; }
      appChat.addFile(resolveAppSessionKey(ch, message_id, session_key), file_path, isInTurnSend(session_key, invoker_session_key), file_name);
      sentOk = true;
    } else if (ch.type === "wechat") {
      sentOk = await ch.rt.wechat!.sendMedia(ch.chatId, file_path, file_name);
    } else {
      const replyId = shouldReplyToMessage(ch, message_id) ? message_id : undefined;
      if (!replyId && !ch.chatId) { json(res, { ok: false, error: "无法解析发送目标 chatId" }, 400); return true; }
      const sentId = await ch.rt.sender!.sendFile(file_path, replyId, ch.chatId, file_name);
      // 登记出站消息路由：用户引用这份文件回复时能路由回原会话
      if (sentId && session_key) trackMessageSession(sentId, session_key);
      sentOk = !!sentId;
    }
    json(res, sentOk ? { ok: true } : { ok: false, error: "文件发送失败（文件不存在或上传/发送被拒，详见 daemon 日志）" });
    if (sentOk && session_key) {
      // 媒体是独立消息：不封口流式卡，后续输出继续落旧卡
      touchSessionLastReply(session_key);
    }
    return true;
  }


  if (method === "POST" && pathname === "/api/agent-stream-card") {
    const body = JSON.parse(await readBody(req));
    const { session_key, action, segments, card_id, queue_born_at, model_label, interrupted, standby } = body as {
      session_key?: string;
      action?: string;
      segments?: AgentStreamSegment[];
      card_id?: string;
      queue_born_at?: number;
      model_label?: string;
      interrupted?: boolean;
      standby?: boolean;
    };
    if (!session_key || !action) {
      json(res, { ok: false, error: "session_key and action required" }, 400);
      return true;
    }
    const sk = normalizeSessionKey(session_key) || session_key;
    if (isIndependentTaskSessionKey(sk, readTasksSafe())) {
      json(res, { ok: true, skipped: true });
      return true;
    }
    const ch = resolveChannel(sk, { allowDefault: false });
    if (ch.type === "error") {
      json(res, { ok: false, error: ch.message }, 400);
      return true;
    }
    if (ch.type === "app") {
      if (action !== "ensure" && action !== "update" && action !== "finish") {
        json(res, { ok: false, error: `unknown action: ${action}` }, 500);
        return true;
      }
      const r = appChat.streamCard(sk, action, segments, { cardId: card_id, modelLabel: model_label, interrupted, standby });
      if (r.gone) {
        json(res, { ok: true, gone: true, cardId: r.cardId });
        return true;
      }
      const runtime = getSessionRuntime(sk);
      if (r.hasReply || (action === "finish" && (runtime === "llm" || runtime === "sdk"))) touchSessionLastReply(sk);
      json(res, { ok: true, cardId: r.cardId });
      return true;
    }
    if (ch.type === "wechat") {
      json(res, { ok: true, skipped: true });
      return true;
    }
    if (!isStreamCardEnabled(sk, ch)) {
      // 思考关闭只隐藏思考/工具面板：带正文（reply/question）照常建卡展示；纯思考载荷才跳过
      const hasVisible = Array.isArray(segments) && segments.some((s) => s?.type === "reply" || s?.type === "question")
      if (!hasVisible) {
        json(res, { ok: true, skipped: true });
        return true;
      }
    }
    const payload = normalizeAgentStreamPayload({ segments });
    try {
      // 整段入全序链：gone 判定与 ensure/update/finish 动作同一临界区
      const result = await enqueueCardOp(sk, async () => {
        if ((action === "ensure" || action === "update")
          && !agentStreamCards.has(sk)
          && isStaleQueue(sk, queue_born_at)) {
          const sealAt = sessionCardSealAt.get(sk);
          log("INFO", `[StreamCard] ${action} 旧回合队列已随收口作废 session=${sk} bornAt=${queue_born_at ?? "none"} sealAt=${sealAt ?? "none"} deltaMs=${queue_born_at != null && sealAt != null ? queue_born_at - sealAt : "?"}`);
          return { ok: true, gone: true };
        }
        return action === "ensure"
          ? ensureAgentStreamCard(sk, payload, ch)
          : action === "update"
            ? updateAgentStreamCard(sk, payload, ch, card_id, model_label)
            : action === "finish"
              ? finishAgentStreamCard(sk, payload, ch, card_id, model_label, interrupted, standby)
              : { ok: false, error: `unknown action: ${action}` };
      });
      json(res, result, result.ok || (result as { skipped?: boolean }).skipped ? 200 : 500);
    } catch (e: any) {
      log("WARN", `[StreamCard] ${action} 异常: ${e?.message ?? e}`);
      json(res, { ok: false, error: e?.message ?? String(e) }, 500);
    }
    return true;
  }

  // 单次请求连续对话：这个会话的 run 不再等下一条了（下一轮开始、run 结束），撤掉最近一张回复上的「保活中」
  if (method === "POST" && pathname === "/api/stream-card-standby-off") {
    const body = JSON.parse(await readBody(req));
    const { session_key } = body as { session_key?: string };
    if (!session_key) { json(res, { ok: false, error: "session_key required" }, 400); return true; }
    const sk = normalizeSessionKey(session_key) || session_key;
    const ch = resolveChannel(sk, { allowDefault: false });
    if (ch.type === "app") appChat.clearStandby(sk);
    else if (ch.type === "feishu") await clearStandbyStreamCard(sk);
    json(res, { ok: true });
    return true;
  }

  if (method === "POST" && pathname === "/api/session-launched") {
    const body = JSON.parse(await readBody(req));
    const { session_key, resumed, runtime, model_label } = body as {
      session_key?: string; resumed?: boolean; runtime?: SessionAgentRuntime; model_label?: string;
    };
    if (!session_key) { json(res, { ok: false, error: "session_key required" }, 400); return true; }
    const sk = normalizeSessionKey(session_key) || session_key;
    if (runtime === "llm" || runtime === "sdk") {
      sessionAgentRuntime.set(sk, runtime);
    }
    // 每次拉起都覆盖：这次没带模型名就清掉旧的，页脚不能沿用上一次拉起时的模型
    const modelLabel = typeof model_label === "string" ? model_label.trim() : "";
    if (modelLabel) sessionModelLabel.set(sk, modelLabel);
    else sessionModelLabel.delete(sk);
    if (!resumed) {
      // 全新会话（上下文丢失）：收口上一个 run 的残留流式卡，防新回复追加旧卡
      void sealActiveStreamCardOnDelivery(sk);
    }
    json(res, { ok: true });
    return true;
  }

  // worker 回合结束后确认这一批已处理；pack / dev 重启后确认主会话残留 .claimed，避免重投的旧消息被再次执行
  if (method === "POST" && pathname === "/api/confirm-claimed") {
    const body = JSON.parse(await readBody(req));
    const { session_key } = body as { session_key?: string };
    if (!session_key) { json(res, { ok: false, error: "session_key required" }, 400); return true; }
    const sk = normalizeSessionKey(session_key) || session_key;
    json(res, { ok: true, confirmed: confirmSessionDone(sk) });
    return true;
  }

  if (method === "GET" && pathname === "/api/session-last-reply") {
    const sk = new URL(req.url ?? "", "http://localhost").searchParams.get("sessionKey") || "";
    json(res, { lastReplyAt: sk ? (sessionLastReplyAt.get(sk) ?? null) : null });
    return true;
  }

  if (method === "POST" && pathname === "/api/touch-session-reply") {
    const body = JSON.parse(await readBody(req));
    const { session_key } = body as { session_key?: string };
    if (!session_key) { json(res, { ok: false, error: "session_key required" }, 400); return true; }
    const sk = normalizeSessionKey(session_key) || session_key;
    touchSessionLastReply(sk);
    json(res, { ok: true });
    return true;
  }

  // E2E 注入用：直接入队消息（不广播 → 不触发 Electron 拉起真实 Agent，由测试脚本自己 poll）
  if (method === "POST" && pathname === "/api/debug/push-message") {
    const body = JSON.parse(await readBody(req));
    const { text, session_key, message_id } = body as { text?: string; session_key?: string; message_id?: string };
    if (!text || !session_key) { json(res, { ok: false, error: "text and session_key required" }, 400); return true; }
    const sk = normalizeSessionKey(session_key) || session_key;
    const mid = message_id || `internal_e2e_${Date.now()}`;
    const written = pushToFileQueue(text, mid, `e2e-${process.pid}`, sk, false, { senderType: "user" });
    if (written && mid) trackMessageSession(mid, sk);
    rememberSessionKey(sk);
    json(res, { ok: written, message_id: mid });
    return true;
  }

  // E2E 断言用：导出会话当前流式卡状态（仅本机回环可达，无鉴权风险）
  if (method === "GET" && pathname === "/api/debug/stream-card") {
    const sk = new URL(req.url ?? "", "http://localhost").searchParams.get("sessionKey") || "";
    const state = sk ? agentStreamCards.get(sk) : undefined;
    // 读也入链：等在途写操作落定后再快照，断言不吃中间态
    const snapshot = sk ? await enqueueCardOp(sk, () => {
      const s = agentStreamCards.get(sk);
      if (!s) return undefined;
      return {
        cardId: s.cardId,
        messageId: s.messageId,
        sequence: s.sequence,
        lastSegments: s.lastSegments,
        mcpReplies: s.mcpReplies,
        questionBlocks: s.questionBlocks ?? [],
        createdAt: s.createdAt,
      };
    }) : undefined;
    json(res, {
      exists: !!state,
      card: snapshot ?? null,
      sealAt: sk ? (sessionCardSealAt.get(sk) ?? null) : null,
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/session-earliest-msg") {
    const sk = new URL(req.url ?? "", "http://localhost").searchParams.get("sessionKey") || "";
    json(res, { earliestMsgTime: sk ? getEarliestMessageTime(sk) : null });
    return true;
  }

  if (method === "POST" && pathname === "/api/active-session") {
    const body = await readBody(req);
    const { chatId, sessionKey } = JSON.parse(body);
    if (chatId && sessionKey) {
      const ok = setActiveSession(chatId, sessionKey, true);
      json(res, ok ? { ok: true } : { ok: false, error: "cross-channel active binding rejected" }, ok ? 200 : 409);
    } else {
      json(res, { ok: false, error: "chatId and sessionKey required" }, 400);
    }
    return true;
  }

  if (method === "GET" && pathname === "/api/active-sessions") {
    const entries: Record<string, string> = {};
    for (const [k, v] of activeSessionMap) entries[k] = v;
    json(res, { sessions: entries });
    return true;
  }

  if (method === "DELETE" && pathname === "/api/active-session") {
    const qs = new URL(req.url ?? "", "http://localhost").searchParams;
    const chatId = qs.get("chatId");
    if (chatId) { activeSessionMap.delete(chatId); explicitActiveChats.delete(chatId); scheduleRoutingSave(); }
    json(res, { ok: true });
    return true;
  }

  if (method === "POST" && pathname === "/api/purge-session-routing") {
    const body = JSON.parse(await readBody(req));
    const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey.trim() : "";
    if (!sessionKey) {
      json(res, { ok: false, error: "sessionKey required" }, 400);
      return true;
    }
    purgeSessionFromRouting(sessionKey);
    json(res, { ok: true });
    return true;
  }

  if (method === "GET" && pathname === "/api/poll-message") {
    const qs = new URL(req.url ?? "", "http://localhost").searchParams;
    const rawSessionKey = qs.get("sessionKey") || qs.get("chatId") || undefined;
    const sessionKeyFilter = rawSessionKey ? (normalizeSessionKey(rawSessionKey) || rawSessionKey) : undefined;
    const waitParam = qs.get("wait");
    const blocking = waitParam !== "false" && waitParam !== "0";

    if (!sessionKeyFilter) {
      log("WARN", "poll-message 缺少 sessionKey，已拒绝（防止跨会话误领消息）");
      json(res, { error: "sessionKey is required" }, 400);
      return true;
    }

    // 登记会话：Agent 按协议先 poll 再 send，白名单据此放行
    rememberSessionKey(sessionKeyFilter);

    const keepAlive = resolveKeepAlive(sessionKeyFilter);

    // 非阻塞（冷启动/唤醒检查）：顶掉旧连接后领取不删——.qmsg→.claimed，
    // 返回全部排队+处理中消息（含幽灵连接领走的重投）。任何时候下一次 poll 必须能看到未完成的消息。
    if (!blocking) {
      broadcastPollPhaseEvent(sessionKeyFilter, "start", { blocking: false });
      terminateSession(sessionKeyFilter);
      const messages = claimSessionMessages(sessionKeyFilter);
      let freshIds: string[] = [];
      if (messages.length > 0) {
        freshIds = collectFreshAndTrack(messages, sessionKeyFilter);
        log("INFO", `消息已投递(instant): count=${messages.length} session=${sessionKeyFilter}`);
        touchSessionDelivery(sessionKeyFilter);
        addReactionToMessages(freshIds, sessionKeyFilter, "Get");
        // 空闲「待点选」卡（已 finish 但为未决问题保留）必须摘掉，否则下一回合续写同一张卡。
        // Agent 正在写的卡（finished=false）不碰，未决问题也不 expire——那是 blocking 路径的活。
        if (sessionKeyFilter && agentStreamCards.get(sessionKeyFilter)?.finished) {
          await sealActiveStreamCardOnDelivery(sessionKeyFilter);
        }
      }
      respondPoll(res, sessionKeyFilter, { blocking: false, reason: "instant", keepAlive, messages });
      return true;
    }

    // 阻塞：新 poll 永远顶掉旧连接（幽灵 curl 不占坑，被它领走的消息已是 .claimed，本次确认或下次重投）
    terminateSession(sessionKeyFilter);

    let disconnected = false;
    registerPollConn(sessionKeyFilter, res);
    broadcastPollPhaseEvent(sessionKeyFilter, "start", { blocking: true });
    req.on("close", () => { disconnected = true; unregisterPollConn(sessionKeyFilter, res); });
    req.socket.setTimeout(0);

    // 黑洞投递嫌疑：上次投递后 Agent 没有任何出站（send_* 均未发生）就直接来挂 poll——
    // 大概率上次响应写进了已死连接（curl 被工具桥杀掉但 TCP 未断，daemon 无感知），Agent 从未见过那批消息。
    // 此时不确认，把全部未确认消息立即重投给本次 poll；每条只重投一次，防 Agent 拒不回复时死循环。
    {
      const deliveredAt = sessionLastDeliveryAt.get(sessionKeyFilter) ?? 0;
      const repliedAt = sessionLastReplyAt.get(sessionKeyFilter) ?? 0;
      if (deliveredAt > repliedAt) {
        const pending = claimSessionMessages(sessionKeyFilter);
        let seen = redeliveredMsgIds.get(sessionKeyFilter);
        const firstTime = pending.filter((m) => m.messageId && !seen?.has(m.messageId));
        if (firstTime.length > 0) {
          if (!seen) { seen = new Set(); redeliveredMsgIds.set(sessionKeyFilter, seen); }
          for (const m of firstTime) seen.add(m.messageId);
          unregisterPollConn(sessionKeyFilter, res);
          const freshIds = collectFreshAndTrack(pending, sessionKeyFilter);
          touchSessionDelivery(sessionKeyFilter);
          log("INFO", `疑似黑洞投递（投递后无出站回复），重投 ${pending.length} 条未确认消息: session=${sessionKeyFilter}`);
          // 阻塞重投 = 新回合：有用户消息就 seal（不依赖 freshIds，避免重投丢思考）
          await sealOnUserDelivery(sessionKeyFilter, pending);
          respondPoll(res, sessionKeyFilter, { blocking: true, reason: "redeliver", keepAlive, messages: pending });
          addReactionToMessages(freshIds, sessionKeyFilter, "Get");
          return true;
        }
      }
    }

    // 阻塞 poll = Agent 声明手头事项全部处理完：确认全部 .claimed 并打 DONE，一轮结束，选完的答案交给 Agent（下面等消息时就会领到）
    confirmSessionDone(sessionKeyFilter);
    redeliveredMsgIds.delete(sessionKeyFilter);

    // 空等挂起 = 回合结束：兜底收口无未决问题的活卡（SDK 侧 ensure 失败无 cardId 时不会自己 finish）
    const liveCard = agentStreamCards.get(sessionKeyFilter);
    if (liveCard && !hasOpenQuestionBlock(liveCard)) {
      void sealActiveStreamCardOnDelivery(sessionKeyFilter);
    }

    // keep_alive=false 不真挂起：入队前再扫一次，防挂 poll 竞态丢消息
    if (!keepAlive) {
      unregisterPollConn(sessionKeyFilter, res);
      const pending = claimSessionMessages(sessionKeyFilter);
      if (pending.length > 0 && hasUserDeliverableMessages(pending)) {
        const freshIds = collectFreshAndTrack(pending, sessionKeyFilter);
        touchSessionDelivery(sessionKeyFilter);
        log("INFO", `消息已投递(poll/竞态): count=${pending.length} session=${sessionKeyFilter}`);
        await sealOnUserDelivery(sessionKeyFilter, pending);
        respondPoll(res, sessionKeyFilter, { blocking: true, reason: "messages", keepAlive, messages: pending });
        addReactionToMessages(freshIds, sessionKeyFilter, "Get");
        return true;
      }
      respondPoll(res, sessionKeyFilter, { blocking: true, reason: "end", keepAlive });
      return true;
    }

    const messages = await waitForSessionMessages(pollBlockTimeoutMs, undefined, sessionKeyFilter, () => disconnected);
    unregisterPollConn(sessionKeyFilter, res);

    // 客户端已断开：消息仍是 .claimed（未确认），下次 poll 会重新投递，不会丢
    if (disconnected) {
      if (messages.length > 0) {
        log("INFO", `Poll 连接已断开，${messages.length} 条消息保持未确认待重投: session=${sessionKeyFilter}`);
      }
      broadcastPollPhaseEvent(sessionKeyFilter, "end", { blocking: true, reason: "abort" });
      return true;
    }

    if (messages.length === 0) {
      respondPoll(res, sessionKeyFilter, { blocking: true, reason: "timeout", keepAlive });
      return true;
    }

    const freshIds = collectFreshAndTrack(messages, sessionKeyFilter);
    log("INFO", `消息已投递(poll): count=${messages.length} session=${sessionKeyFilter}`);
    touchSessionDelivery(sessionKeyFilter);
    // 阻塞投递用户消息：有 messageId 就 seal（含重投），不依赖 freshIds
    await sealOnUserDelivery(sessionKeyFilter, messages);
    respondPoll(res, sessionKeyFilter, { blocking: true, reason: "messages", keepAlive, messages });
    addReactionToMessages(freshIds, sessionKeyFilter, "Get");
    return true;
  }

  // ── SSE 队列事件流 ──
  if (pathname === "/api/queue-events" && method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "connected", ts: Date.now() })}\n\n`);
    sseClients.add(res);
    req.on("close", () => { sseClients.delete(res); });
    return true;
  }

  // ── Chat 名称查询（按 chatKey 路由到对应通道）──
  if (pathname === "/api/chat-names" && method === "POST") {
    const body = JSON.parse(await readBody(req));
    const chatIds = Array.isArray(body.chatIds) ? body.chatIds as string[] : [];
    const names: Record<string, string> = {};
    for (const cid of chatIds) {
      const { channelId, chatId } = parseChatKey(cid);
      const rt = channelId ? channels.get(channelId) : [...channels.values()].find((c) => c.cfg.type === "feishu" && c.client);
      const client = rt?.client;
      if (!client) continue;
      try {
        const r: any = await client.im.chat.get({ path: { chat_id: chatId } });
        const name = r?.data?.name || r?.data?.chat?.name;
        if (name) names[cid] = name;
      } catch { /* ignore */ }
    }
    json(res, { ok: true, names });
    return true;
  }

  // ── 群信息（项目群会话第一轮给 AI 的名单，按 chatKey 路由到对应通道）──
  if (pathname === "/api/group-info" && method === "POST") {
    const body = JSON.parse(await readBody(req));
    const { channelId, chatId } = parseChatKey(typeof body.chatId === "string" ? body.chatId : "");
    json(res, await loadGroupInfo(channelId ? channels.get(channelId) : undefined, chatId));
    return true;
  }

  // ── 用户名查询（通过 open_id 获取用户名）──
  // open_id 是应用维度的：只有签发它的应用（所属通道）能解析，跨通道查询必然报 "open_id cross app"
  if (pathname === "/api/user-names" && method === "POST") {
    const body = JSON.parse(await readBody(req));
    const openIds = Array.isArray(body.openIds) ? body.openIds as string[] : [];
    const owner = typeof body.channelId === "string" ? channels.get(body.channelId) : undefined;
    const names: Record<string, string> = {};
    if (!owner?.client) {
      if (openIds.length > 0) {
        log("WARN", `用户名解析跳过 ${openIds.join(",")}: 所属通道 ${body.channelId ?? "未知"} 未连接或非飞书通道`);
      }
      json(res, { ok: true, names });
      return true;
    }
    for (const oid of openIds) {
      const name = await lookupContactName(owner.client, owner.cfg.name, oid);
      if (name) names[oid] = name;
    }
    json(res, { ok: true, names });
    return true;
  }

  const crudHandler2 = ADMIN_ENTITY_ROUTES[pathname];
  if (crudHandler2) return crudHandler2(method, req, res);

  return false;
}

// ── Lock 文件 ────────────────────────────────────────────

function getLockFilePath(): string {
  return path.join(APP_DATA_DIR, LOCK_FILE_NAME);
}

function writeLockFile(port: number): void {
  const lockPath = getLockFilePath();
  const lockDir = path.dirname(lockPath);
  if (!fs.existsSync(lockDir)) fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(lockPath, JSON.stringify({
    pid: process.pid, port, version: PKG_VERSION,
    startedAt: localTimestamp(), workspaceDir: WORKSPACE_DIR,
  }));
}

/** 只删自己写的锁：旧 daemon 晚退出时不能把新 daemon 的锁带走 */
function removeLockFile(): void {
  try {
    removeLockFileIfOwned(getLockFilePath(), process.pid);
  } catch { /* ignore */ }
}

// ── 主函数 ───────────────────────────────────────────────

// ── 定时任务：投递 / 结果提交 / 运行记账 / AI 自排程 ─────────────
// 纯规则（通知方式推断、文案、校验、AI 排程限制）在 shared/task-delivery.ts、shared/ai-schedule.ts；
// 这里只做落地：找会话、写队列、发消息、读写任务文件。

/** 一次运行 = 任务消息入队 → AI 提交结果(send_result) → 这批消息确认处理完时对账 */
const taskRuns = new TaskRunTracker();

// ── 运行记录：设置页「上次什么时候跑、结果怎样」 ──────────────────
// 到点留一条短记录（规则在 shared/task-run-log-rules.ts，文件读写在 shared/task-run-log.ts）。
// 记录只是辅助信息，写不进去只记日志，不挡任务触发；任务文件不动（改了会触发调度器重载）。

const TASK_RUN_LOG_FILE = taskRunLogFile(APP_DATA_DIR || ".");

/** 独立任务这一轮在运行记录里的触发点：AI 提交结果 / 这一轮做完时，要回头把「已触发」改成最终结果 */
const taskRunLogAt = new Map<string, number>();

function writeRunLog(write: () => void): void {
  try {
    write();
  } catch (e: unknown) {
    log("WARN", `定时任务运行记录写入失败: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function noteTaskRun(task: ScheduledTask, rec: TaskRunRecord): void {
  writeRunLog(() => recordTaskRun(TASK_RUN_LOG_FILE, task.id, rec));
}

/** at = noteTaskRun 记下的触发点；没有（daemon 重启后接不上这一轮）就不改。from 给了就只改当前还是这个状态的 */
function settleTaskRunLog(
  taskId: string,
  at: number | undefined,
  patch: { kind: TaskRunKind; detail?: string },
  from?: TaskRunKind,
): void {
  if (at === undefined) return;
  writeRunLog(() => settleTaskRun(TASK_RUN_LOG_FILE, taskId, at, patch, from));
}

/** 任务入队的结果记一笔。独立任务的结果要等这一轮做完才知道，先记「已触发」并留下触发点 */
function noteTaskEnqueued(task: ScheduledTask, at: number, r: { ok: boolean; error?: string }, manual = false): void {
  const flags = manual ? { manual: true as const } : {};
  if (!r.ok) {
    noteTaskRun(task, { at, kind: "undelivered", detail: r.error, ...flags });
    return;
  }
  noteTaskRun(task, { at, kind: "triggered", ...flags });
  if (task.independent !== false) taskRunLogAt.set(task.id, at);
}

/** 调度器发现错过的触发点：合并成一条（再多也只一条），上个进程退出前刚触发过的点不算 */
function noteTaskMissed(task: ScheduledTask, slots: number[]): void {
  const known = new Set((readTaskRuns(TASK_RUN_LOG_FILE)[task.id] ?? []).map((r) => r.at));
  const missed = slots.filter((slot) => !known.has(slot));
  if (missed.length === 0) return;
  noteTaskRun(task, { at: missed[missed.length - 1], kind: "missed", count: missed.length, detail: "电脑休眠、关机或应用没开" });
}

/** 记下「现在还活着」（下次启动找错过的触发点用），顺带清掉已删除任务的记录。任务文件读不出来就只记时间 */
function touchTaskRunAlive(): void {
  let liveTaskIds: Set<string> | undefined;
  try {
    liveTaskIds = new Set(readTasks().map((t) => t.id));
  } catch {
    liveTaskIds = undefined;
  }
  writeRunLog(() => touchAlive(TASK_RUN_LOG_FILE, Date.now(), liveTaskIds));
}

/** 所属通道没填 = 第一个可用通道（与设置页「默认」一致）；拼出站 chatKey 必须有明确通道 id */
function withResolvedChannel(task: ScheduledTask): ScheduledTask {
  if (task.channelId?.trim()) return task;
  const rt = pickChannel(undefined);
  return rt ? { ...task, channelId: rt.cfg.id } : task;
}

/** 任务出站（结果 / 图片 / 文件）用的通道 = 通知通道（旧任务可能单独存了 notifyChannelId）；通道不存在返回 null */
function taskOutboundRuntime(task: ScheduledTask): ChannelRuntime | null {
  const channelId = taskNotifyChannelId(task);
  return channelId ? (channels.get(channelId) ?? null) : null;
}

/** 出站通道的主用户私聊 id（供 resolveTaskOutboundChatKey 在没填聊天 ID 时用） */
function taskOutboundMainChatId(task: ScheduledTask): string | null {
  const rt = taskOutboundRuntime(task);
  return rt ? (rt.cfg.mainUserChatId ?? channelDefaultChatId(rt)) : null;
}

function taskOutboundChatKey(task: ScheduledTask): string | undefined {
  const t = withResolvedChannel(task);
  return resolveTaskOutboundChatKey(t, taskOutboundMainChatId(t));
}

/** 「通知我」的目标有没有问题（有问题返回原因，没问题返回 undefined）。应用内通道的专属会话缺了就建，见 ensureTaskAppSession */
function userNotifyProblem(task: ScheduledTask): string | undefined {
  const t = withResolvedChannel(task);
  const rt = taskOutboundRuntime(t);
  if (!rt) return "找不到发送目标：通知的通道不存在，请在设置里重新选择";
  if (rt.cfg.type !== "app") {
    return taskOutboundChatKey(t) ? undefined : "找不到发送目标：没填聊天 ID，且该通道未绑定主用户";
  }
  return undefined;
}

/**
 * 应用内通道「通知我」要送到的会话：每个任务一个专属会话（临时会话，标题 = 任务名），写在任务的 notifyChatId 里。
 * 存着的会话还在就用它；没有、被用户删了、或属于别的通道（换过通知通道）就新建一个，并把会话键写回任务文件。
 * 全程同步（建目录、读写任务文件都没有 await），同一任务并发触发不会各建一个。
 * 返回带上最新 notifyChatId 的任务；不是应用内通道的任务原样返回。
 */
function ensureTaskAppSession(task: ScheduledTask): { ok: true; task: ScheduledTask } | { ok: false; error: string } {
  const rt = taskOutboundRuntime(task);
  if (!rt || rt.cfg.type !== "app") return { ok: true, task };
  const stored = readTasksSafe().find((x) => x.id === task.id);
  const existing = normalizeSessionKey((stored ?? task).notifyChatId?.trim() ?? "");
  if (existing && channelIdFromSessionKey(existing) === rt.cfg.id && !pickedSessionGone(existing)) {
    return { ok: true, task: { ...task, notifyChatId: existing } };
  }
  try {
    const { sessionKey } = createTempChatSession(APP_DATA_DIR, makeChatKey(rt.cfg.id, APP_CHANNEL_CHAT_ID));
    rememberSessionKey(sessionKey);
    broadcastAppChatTitleEvent(sessionKey, formatScheduledTaskLabel(task.name));
    if (stored) {
      writeTasks(readTasksSafe().map((x) => (x.id === task.id ? { ...x, notifyChatId: sessionKey } : x)));
    }
    log("INFO", `定时任务「${task.name}」新建了应用内专属会话: ${sessionKey}`);
    return { ok: true, task: { ...task, notifyChatId: sessionKey } };
  } catch (e) {
    return { ok: false, error: `创建应用内专属会话失败: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/** 「通知我」送出前的准备：目标有没有问题，应用内通道顺便确保专属会话存在；返回带上最新会话键的任务 */
function prepareUserNotify(task: ScheduledTask): { ok: true; task: ScheduledTask } | { ok: false; error: string } {
  const t = withResolvedChannel(task);
  const problem = userNotifyProblem(t);
  return problem ? { ok: false, error: problem } : ensureTaskAppSession(t);
}

type TaskAgentTarget =
  | { ok: true; sessionKey: string; chatKey: string; chatType: "p2p" | "project"; label: string }
  | { ok: false; error: string; /** 目标永久失效（项目没了 / 已归档 / 创建排程的会话被删） */ retire: boolean };

/** AI 排程的创建者是主用户聊天下的非主会话（其他目录 / 临时会话）时返回它的会话键，其余返回空 */
function aiChatOwnerSessionKey(task: ScheduledTask): string {
  if (!isAiTask(task) || !task.ownerSessionKey) return "";
  const c = classifyScheduleOwner(task.ownerSessionKey);
  return c.ok && c.owner.kind === "chat" ? c.owner.sessionKey : "";
}

/** 设置页给任务选的会话是不是已经没了：只有临时会话会被删（目录没了），其余目录 / 项目会话不会消失 */
function pickedSessionGone(sessionKey: string): boolean {
  const dir = workspaceDirFromSessionKey(sessionKey);
  return !!dir && isTempChatWorkspace(dir) && !fs.existsSync(dir);
}

/**
 * 任务绑定的 Agent 会话（通知 AI 的目标）：
 *  - 项目会话的排程 = 该项目的会话；
 *  - 主用户聊天下的其他会话（其他目录 / 临时会话）建的 AI 排程 = 创建它的那个会话，那个会话被删了就作废；
 *  - 设置页选了具体会话的任务 = 那个会话（临时会话被删了就投递失败，等用户重新选）；
 *  - 其余 = 通知通道的主会话（不跟随当前 active 的项目会话）。
 */
function resolveTaskAgentTarget(task: ScheduledTask): TaskAgentTarget {
  const notifyChannelId = taskNotifyChannelId(withResolvedChannel(task));
  const projectId = task.targetProjectId?.trim();
  if (projectId) {
    const r = resolveProjectAgentTarget(projectId, getProject(projectId), notifyChannelId);
    return r.ok ? { ...r, chatType: "project" } : r;
  }
  const ownerKey = aiChatOwnerSessionKey(task);
  if (ownerKey) {
    // pushToFileQueue 会把被删会话的目录重新建出来，所以先看它还在不在
    if (!hasSessionQueueDir(ownerKey)) return { ok: false, retire: true, error: "创建这个排程的会话已被删除" };
    return { ok: true, sessionKey: ownerKey, chatKey: chatIdFromSessionKey(ownerKey), chatType: "p2p", label: "创建它的会话" };
  }
  const picked = taskAgentSessionKey(task);
  if (picked) {
    const sessionKey = normalizeSessionKey(picked) || picked;
    const owner = channelIdFromSessionKey(sessionKey);
    if (!owner || !channels.has(owner) || (notifyChannelId && owner !== notifyChannelId)) {
      return { ok: false, retire: false, error: "所选会话不属于任务的通道（通道已不存在或换过），请在设置里重新选择" };
    }
    if (pickedSessionGone(sessionKey)) return { ok: false, retire: false, error: "所选会话已被删除，请在设置里重新选择" };
    return { ok: true, sessionKey, chatKey: chatIdFromSessionKey(sessionKey), chatType: "p2p", label: "所选会话" };
  }
  const rt = pickChannel(notifyChannelId);
  const target = rt ? channelDefaultChatId(rt) : null;
  if (!rt || !target) return { ok: false, retire: false, error: "通道无主用户且无私聊记录，找不到主会话" };
  const wsDir = channelWorkspaceDir(rt);
  if (!wsDir) return { ok: false, retire: false, error: `通道「${rt.cfg.name}」未配置工作目录，找不到主会话` };
  const chatKey = makeChatKey(rt.cfg.id, target);
  const sessionKey = normalizeSessionKey(`${chatKey}::${wsDir}`) || `${chatKey}::${wsDir}`;
  return { ok: true, sessionKey, chatKey, chatType: "p2p", label: "主会话" };
}

/** 往 Agent 会话队列投一条消息（走文件队列：崩溃可重投，由 dispatcher 拉起 / 唤醒 Agent） */
function pushToAgentSession(target: Extract<TaskAgentTarget, { ok: true }>, content: string, messageId: string): boolean {
  const sessionKey = normalizeSessionKey(target.sessionKey) || target.sessionKey;
  const meta: QueueMessageMeta = target.chatType === "project" ? { chatType: "project", chatId: target.chatKey } : { chatType: "p2p" };
  if (!pushToFileQueue(content, messageId, `daemon-${process.pid}`, sessionKey, false, meta)) return false;
  trackMessageSession(messageId, sessionKey);
  rememberSessionKey(sessionKey);
  broadcastQueueEvent(target.chatKey);
  return true;
}

/**
 * 定时任务入队（要启动 / 唤醒 Agent 的两种）：
 *  - 非独立运行 + 通知 AI：任务内容直接投进绑定的 Agent 会话（所选会话 / 项目会话 / 主会话 / 创建 AI 排程的那个会话）。
 *  - 独立运行：投进任务自己的会话队列（会话 key = task.id），由全新 Agent 执行；
 *    结果由 AI 调 send_result 交付，出站目标见 taskOutboundChatKey。
 * 非独立运行 + 通知我不经过这里（不启动 Agent），见 startScheduledTask。
 * 失败重试共用调度器；返回值给手动触发用，cron 触发只看日志。
 */
function enqueueScheduledTaskMessage(task: ScheduledTask, content: string): { ok: boolean; error?: string } {
  const internalMsgId = `internal_${task.id}_${Date.now()}`;
  const fail = (error: string) => {
    log("WARN", `定时任务「${task.name}」${error}`);
    return { ok: false, error };
  };

  if (task.independent === false) {
    const target = resolveTaskAgentTarget(task);
    if (!target.ok) return fail(`未投递: ${target.error}`);
    if (!pushToAgentSession(target, content, internalMsgId)) return fail("未投递: 写入会话队列失败");
    log("INFO", `定时任务已直投${target.label}: ${task.name} → ${target.sessionKey}`);
    return { ok: true };
  }

  let t = withResolvedChannel(task);
  // 结果送不到就别白跑一轮 Agent：通道没了 / 目标会话没了，直接记「未投递」；应用内的专属会话缺了就先建好
  const mode = resolveTaskNotify(t);
  if (mode === "im") {
    const prepared = prepareUserNotify(t);
    if (!prepared.ok) return fail(`跳过: ${prepared.error}`);
    t = prepared.task;
  } else if (mode === "agent") {
    const target = resolveTaskAgentTarget(t);
    if (!target.ok) return fail(`跳过: ${target.error}`);
  }
  const outboundChatKey = taskOutboundChatKey(t);
  if (outboundChatKey) {
    log("INFO", `定时任务「${task.name}」MCP 投递目标: ${outboundChatKey}`);
    sessionToChatMap.set(task.id, outboundChatKey);
    // 应用内通道的出站目标是所选会话本身（带 ::目录）：登记一下，send_image / send_file 的出站校验才认它；
    // 聊天键（飞书 / 微信 / 主用户私聊）不登记，否则侧边栏会多出一个叫聊天键的空会话
    if (outboundChatKey.includes("::")) rememberSessionKey(outboundChatKey);
  } else {
    log("INFO", `定时任务「${task.name}」没有可用的出站聊天（所属通道未绑定主用户）：send_image / send_file 不可用`);
  }
  const rt = pickChannel(t.channelId);
  const override = taskSessionOverride(task, rt?.cfg.agentResourceId);
  if (override) {
    try {
      setSessionOverride(task.id, override);
    } catch (e: unknown) {
      log("WARN", `定时任务模型 override 写入失败: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const queueWasIdle = getFileQueueLength(task.id) === 0;
  if (!pushToFileQueue(content, internalMsgId, `daemon-${process.pid}`, task.id, false, { chatType: "task" })) {
    return fail("未投递: 写入会话队列失败");
  }
  taskRuns.queued(task.id, queueWasIdle);
  trackMessageSession(internalMsgId, task.id);
  rememberSessionKey(task.id);
  broadcastQueueEvent(outboundChatKey);
  log("INFO", `定时任务已直投独立会话队列: ${task.name} → ${task.id}`);
  return { ok: true };
}

/**
 * 把一段文字按任务的通知方式送出去。text 传不带任务名的正文，任务名由各通知方式自己按需加。
 * 独立运行传 AI 提交的结果；非独立运行 + 通知我传任务内容本身（通知 AI 的任务内容走队列，不经过这里）。
 */
async function deliverTaskText(
  task: ScheduledTask,
  text: string,
): Promise<{ ok: true; where: string } | { ok: false; error: string }> {
  const mode = resolveTaskNotify(task);
  if (mode === "agent") {
    const target = resolveTaskAgentTarget(task);
    if (!target.ok) return { ok: false, error: target.error };
    if (!pushToAgentSession(target, formatTaskResultForAgent(task, text), `internal_taskresult_${task.id}_${Date.now()}`)) {
      return { ok: false, error: "写入会话队列失败" };
    }
    log("INFO", `定时任务「${task.name}」结果已投进${target.label}队列 len=${text.length}`);
    return { ok: true, where: `「${target.label}」的队列` };
  }
  if (mode === "im") {
    const prepared = prepareUserNotify(task);
    if (!prepared.ok) return { ok: false, error: prepared.error };
    const t = prepared.task;
    // 两份正文：带任务名的 text（没有任务横幅的通道用）、不带的 titled_text（飞书横幅已是任务名时用，见 resolveSendCardText）
    const msg = formatTaskImMessage(t, text);
    if (taskOutboundRuntime(t)?.cfg.type === "app") {
      // 应用内会话直接写进聊天流：/api/send-text 要求会话已被 daemon 登记，设置页刚选的 / 很久没用的会话会被它拒掉
      appChat.addText(normalizeSessionKey(t.notifyChatId?.trim() ?? ""), msg.text);
      return { ok: true, where: "应用内会话" };
    }
    const routeKey = taskOutboundChatKey(t);
    if (!routeKey) return { ok: false, error: "找不到发送目标" };
    const r = await httpJson<{ ok: boolean; error?: string }>(localDaemonUrl("/api/send-text"), {
      text: msg.text,
      titled_text: msg.titledText,
      session_key: routeKey,
      invoker_session_key: task.id,
    });
    if (!r?.ok) return { ok: false, error: r?.error?.trim() || "消息发送失败" };
    return { ok: true, where: "IM" };
  }
  return { ok: true, where: "（不通知，仅记录）" };
}

/**
 * 任务到点的统一入口（cron / 手动触发）：
 *  - 非独立运行 + 通知我：不启动 Agent，任务内容原样以 AI 口吻发给用户；
 *  - 其余：入队，由 Agent 执行（独立运行）或直接收到任务内容（非独立 + 通知 AI）。
 * 结果记进运行记录；返回值给手动触发用。
 */
async function startScheduledTask(
  task: ScheduledTask,
  content: string,
  at: number,
  manual = false,
): Promise<{ ok: boolean; error?: string }> {
  if (!isDirectNotifyTask(task)) {
    const r = enqueueScheduledTaskMessage(task, content);
    noteTaskEnqueued(task, at, r, manual);
    return r;
  }
  const r = await deliverTaskText(task, task.content);
  const flags = manual ? { manual: true as const } : {};
  if (!r.ok) {
    log("WARN", `定时任务「${task.name}」未投递: ${r.error}`);
    noteTaskRun(task, { at, kind: "undelivered", detail: r.error, ...flags });
    return { ok: false, error: r.error };
  }
  log("INFO", `定时任务已直发给用户: ${task.name} → ${r.where}`);
  noteTaskRun(task, { at, kind: "reported", detail: r.where, ...flags });
  return { ok: true };
}

/** send_result：独立任务本次运行的结果。成功才记账，失败让 AI 能重试；重复提交拒绝 */
async function submitTaskResult(
  invoker: string | undefined,
  p: { text?: string; quiet?: boolean },
): Promise<{ ok: boolean; message: string }> {
  const sk = invoker?.trim();
  const task = sk ? findScheduledTaskBySessionKey(sk, readTasksSafe()) : undefined;
  if (!task || task.independent === false) {
    return { ok: false, message: `[send_failed] ${TASK_RESULT_TOOL} 只能在独立运行的定时任务会话里调用` };
  }
  const text = (p.text ?? "").trim();
  const quiet = p.quiet === true;
  if (!quiet && !text) {
    return { ok: false, message: "[send_failed] 没有 text：写结果正文，或传 quiet=true 表示这次没有需要通知的内容" };
  }
  if (taskRuns.alreadySubmitted(task.id)) {
    return { ok: false, message: "[send_failed] 本次运行已经提交过结果，不要重复提交，直接结束。" };
  }
  if (quiet) {
    taskRuns.submitted(task.id, true);
    settleTaskRunLog(task.id, taskRunLogAt.get(task.id), { kind: "quiet" });
    log("INFO", `定时任务「${task.name}」本次无需通知（quiet）`);
    return { ok: true, message: "已记录：这次没有需要通知的内容。任务到此结束。" };
  }
  const r = await deliverTaskText(task, text);
  if (!r.ok) {
    settleTaskRunLog(task.id, taskRunLogAt.get(task.id), { kind: "undelivered", detail: r.error });
    log("WARN", `定时任务「${task.name}」结果投递失败: ${r.error}`);
    return { ok: false, message: `[send_failed] ${r.error}` };
  }
  taskRuns.submitted(task.id, false);
  settleTaskRunLog(task.id, taskRunLogAt.get(task.id), { kind: "reported", detail: r.where });
  log("INFO", `定时任务「${task.name}」已提交结果 → ${r.where} len=${text.length}${resolveTaskNotify(task) === "none" ? ` 内容: ${text.slice(0, 120)}` : ""}`);
  return { ok: true, message: `结果已处理 → ${r.where}。任务到此结束，不要再发别的。` };
}

/**
 * 一批消息被确认处理完（回合成功结束）：若是独立任务会话，对账 AI 有没有提交结果。
 * 什么都没提交就是没有要汇报的：静默，只在日志和运行记录里留一笔，不给任何人发提示。
 * 回合失败不走这里（消息留在 .claimed 里由调度器重投），失败通知另议。
 */
function onTaskSessionConfirmed(sessionKey: string, doneIds: string[]): void {
  if (doneIds.length === 0) return;
  const task = findScheduledTaskBySessionKey(sessionKey, readTasksSafe());
  if (!task || task.independent === false) return;
  if (!doneIds.some((id) => id.startsWith(`internal_${task.id}_`))) return;
  const hasPending = getFileQueueMessages(sessionKey).some((v) => v.status === "pending");
  const outcome = taskRuns.finished(task.id, hasPending);
  const runAt = taskRunLogAt.get(task.id);
  if (!hasPending) taskRunLogAt.delete(task.id);
  if (outcome !== "missing") return;
  log("INFO", `定时任务「${task.name}」运行结束，没有提交结果（未调用 ${TASK_RESULT_TOOL}，视为无需汇报）`);
  settleTaskRunLog(task.id, runAt, { kind: "quiet", detail: "没调用 send_result" }, "triggered");
}

// ── AI 自排程 ────────────────────────────────────────────
// 排程本身是普通的 scheduled-tasks.json 条目（createdBy=ai），调度器照常触发；
// 区别在触发前的关卡：次数 / 过期 / 目标有效 / 上一次没跑完不叠加。累计次数记在单独的状态文件里，
// 不改任务文件（改了会触发调度器重载）。

const AI_SCHEDULE_STATE_FILE = aiScheduleStateFile(APP_DATA_DIR || ".");

function readAiRuns(): Record<string, number> {
  return readAiScheduleRuns(AI_SCHEDULE_STATE_FILE);
}

function writeAiRuns(runs: Record<string, number>): void {
  try {
    writeAiScheduleRuns(AI_SCHEDULE_STATE_FILE, runs);
  } catch (e: unknown) {
    log("WARN", `AI 排程次数状态写入失败: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 这个排程的上一次运行还没结束：独立运行的会话队列里还有消息（排队中或处理中）。只有独立运行有「在跑」的概念 */
function isAiTaskBusy(task: ScheduledTask): boolean {
  if (task.independent === false) return false;
  return getFileQueueLength(task.id) > 0;
}

/** 从任务文件里删掉一批 AI 排程（读不出文件时什么都不动，避免把整份任务写成空） */
function removeAiTasks(ids: string[]): boolean {
  if (ids.length === 0) return true;
  let tasks: ScheduledTask[];
  try {
    tasks = readTasks();
  } catch (e: unknown) {
    log("WARN", `清理 AI 排程失败（任务文件读取失败）: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
  const drop = new Set(ids);
  const kept = tasks.filter((t) => !(drop.has(t.id) && isAiTask(t)));
  if (kept.length === tasks.length) return true;
  writeTasks(kept);
  const runs = readAiRuns();
  let changed = false;
  for (const id of ids) {
    if (id in runs) { delete runs[id]; changed = true; }
  }
  if (changed) writeAiRuns(runs);
  return true;
}

/** 调度器触发入口：用户的任务原样入队；AI 排程先过关卡 */
function fireScheduledTask(task: ScheduledTask, content: string, fireAt: number): void {
  if (!isAiTask(task)) {
    startScheduledTask(task, content, fireAt).catch((e: unknown) => {
      log("WARN", `定时任务「${task.name}」触发异常: ${e instanceof Error ? e.message : String(e)}`);
    });
    return;
  }
  const runs = readAiRuns();
  const decision = evaluateAiTaskFire(task, runs[task.id] ?? 0, Date.now());
  if (!decision.fire) {
    if (!isAiTaskBusy(task) && removeAiTasks([task.id])) log("INFO", `AI 排程「${task.name}」${decision.retire}，已作废并清理`);
    return;
  }
  const skip = (reason: string) => {
    log("INFO", `AI 排程「${task.name}」本次跳过: ${reason}`);
    noteTaskRun(task, { at: fireAt, kind: "skipped", detail: reason });
  };
  if (resolveTaskNotify(task) === "agent") {
    const target = resolveTaskAgentTarget(task);
    if (!target.ok) {
      if (target.retire) {
        if (!isAiTaskBusy(task) && removeAiTasks([task.id])) log("INFO", `AI 排程「${task.name}」目标已失效（${target.error}），已作废并清理`);
      } else {
        skip(target.error);
      }
      return;
    }
    // 提醒还没被会话处理掉就不再叠一条（会话忙 / 挂起时避免提醒堆积）
    if (task.independent === false && getFileQueueMessages(target.sessionKey).some((v) => v.messageId?.startsWith(`internal_${task.id}_`))) {
      skip("上一条提醒还在会话队列里没处理");
      return;
    }
  }
  if (isAiTaskBusy(task)) {
    skip("上一次运行还没结束");
    return;
  }
  const message = task.independent === false
    ? formatAiSelfReminder(task, task.content, { run: decision.run, maxRuns: task.maxRuns })
    : content;
  const r = enqueueScheduledTaskMessage(task, message);
  noteTaskEnqueued(task, fireAt, r);
  if (r.ok) {
    runs[task.id] = decision.run;
    writeAiRuns(runs);
  }
}

/** 定期清理：用完 / 过期 / 被取消 / 目标失效的 AI 排程，以及已不存在任务的次数记录 */
function sweepAiTasks(): void {
  let tasks: ScheduledTask[];
  try {
    tasks = readTasks();
  } catch {
    return;
  }
  const runs = readAiRuns();
  const now = Date.now();
  const dead: string[] = [];
  for (const t of tasks) {
    if (!isAiTask(t) || isAiTaskBusy(t)) continue;
    if (!t.enabled || !isAiTaskLive(t, runs[t.id] ?? 0, now)) { dead.push(t.id); continue; }
    if (resolveTaskNotify(t) === "agent") {
      const target = resolveTaskAgentTarget(t);
      if (!target.ok && target.retire) dead.push(t.id);
    }
  }
  if (dead.length > 0) {
    log("INFO", `清理 AI 排程 ${dead.length} 个（用完 / 过期 / 已取消 / 目标失效）`);
    removeAiTasks(dead);
  }
  const ids = new Set(tasks.map((t) => t.id));
  const stale = Object.keys(runs).filter((id) => !ids.has(id));
  if (stale.length > 0) {
    for (const id of stale) delete runs[id];
    writeAiRuns(runs);
  }
}

/** 调用者是谁决定排程归谁（规则在 classifyAiScheduleOwner），这里只把项目表和通道表接进去 */
function classifyScheduleOwner(invoker: string | undefined) {
  return classifyAiScheduleOwner(invoker, {
    project: (id) => getProject(id),
    channel: (id) => {
      const rt = channels.get(id);
      if (!rt) return undefined;
      return {
        id: rt.cfg.id,
        mainUserEnabled: rt.cfg.mainUserEnabled,
        mainUserChatId: rt.cfg.mainUserChatId,
        workspaceDir: channelWorkspaceDir(rt),
      };
    },
  });
}

const aiScheduleApi: ScheduleApi = {
  create(invoker, input) {
    const o = classifyScheduleOwner(invoker);
    if (!o.ok) return o;
    let tasks: ScheduledTask[];
    try {
      tasks = readTasks();
    } catch (e: unknown) {
      return { ok: false, error: `任务文件暂时读不了，稍后再试（${e instanceof Error ? e.message : String(e)}）` };
    }
    const runs = readAiRuns();
    const now = Date.now();
    const active = aiTasksOwnedBy(tasks, o.owner.sessionKey).filter((t) => isAiTaskLive(t, runs[t.id] ?? 0, now)).length;
    const r = buildAiScheduleTask(input, o.owner, { now, activeCount: active, id: `ai-${randomUUID().slice(0, 10)}` });
    if (!r.ok) return r;
    writeTasks([...tasks, r.task]);
    log("INFO", `AI 排程已创建: 「${r.task.name}」${r.task.cron} ${r.task.independent === false ? "[提醒本会话]" : "[独立运行→投回本会话]"} owner=${o.owner.sessionKey}`);
    const limit = [
      r.task.maxRuns !== undefined ? `最多 ${r.task.maxRuns} 次` : "",
      r.task.expiresAt !== undefined ? `${new Date(r.task.expiresAt).toLocaleString("zh-CN", { hour12: false })} 过期` : "",
    ].filter(Boolean).join("，");
    return {
      ok: true,
      text: [
        `已创建排程「${r.task.name}」 id=${r.task.id}`,
        `cron: ${r.task.cron}（${limit}）`,
        `接下来几次触发: ${r.nextRuns.join(" / ")}`,
        r.task.independent === false
          ? "到点会把提醒原文发回本会话，由你自己接着做。"
          : "到点由全新 Agent 执行，它用 send_result 交回的结论会作为一条消息投进本会话。",
      ].join("\n"),
    };
  },

  list(invoker) {
    const o = classifyScheduleOwner(invoker);
    if (!o.ok) return o;
    let tasks: ScheduledTask[];
    try {
      tasks = readTasks();
    } catch (e: unknown) {
      return { ok: false, error: `任务文件暂时读不了，稍后再试（${e instanceof Error ? e.message : String(e)}）` };
    }
    const mine = aiTasksOwnedBy(tasks, o.owner.sessionKey);
    if (mine.length === 0) return { ok: true, text: "本会话没有 AI 排程。" };
    const runs = readAiRuns();
    const now = Date.now();
    return { ok: true, text: [`本会话的 AI 排程（${mine.length} 个，上限 ${AI_SCHEDULE_LIMITS.maxActivePerSession}）:`, ...mine.map((t) => describeAiTask(t, runs[t.id] ?? 0, now))].join("\n") };
  },

  cancel(invoker, id) {
    const o = classifyScheduleOwner(invoker);
    if (!o.ok) return o;
    let tasks: ScheduledTask[];
    try {
      tasks = readTasks();
    } catch (e: unknown) {
      return { ok: false, error: `任务文件暂时读不了，稍后再试（${e instanceof Error ? e.message : String(e)}）` };
    }
    const target = aiTasksOwnedBy(tasks, o.owner.sessionKey).find((t) => t.id === id.trim());
    if (!target) return { ok: false, error: `本会话没有 id=${id} 的 AI 排程（用 schedule_list 看现有的）` };
    const { busy } = cancelAiTaskRecord(tasks, target);
    return {
      ok: true,
      text: busy ? `已取消「${target.name}」：不会再触发（上一次运行还没结束，随后自动清理）。` : `已取消「${target.name}」。`,
    };
  },
};

/**
 * 取消一个 AI 排程（AI 自己取消 / 设置页取消共用）。上一次运行还没结束就先停用：
 * 直接删会让还在跑的任务找不到自己（send_result 认不出调用者），随后由定期清理删除。
 */
function cancelAiTaskRecord(tasks: ScheduledTask[], target: ScheduledTask): { busy: boolean } {
  if (isAiTaskBusy(target)) {
    writeTasks(tasks.map((t) => (t.id === target.id ? { ...t, enabled: false } : t)));
    log("INFO", `AI 排程「${target.name}」已取消（上一次运行未结束，先停用，稍后清理）`);
    return { busy: true };
  }
  removeAiTasks([target.id]);
  log("INFO", `AI 排程「${target.name}」已取消`);
  return { busy: false };
}

export async function daemonMain(): Promise<void> {
  // 必须最先装：应用没了以后 stderr 写不出去会 EPIPE，没有监听就会在 uncaughtException 里无限自激
  guardBrokenPipe([process.stdout, process.stderr]);
  if (CHANNEL_CONFIGS.length === 0) {
    log("ERROR", "未配置任何消息通道，至少需要启用一个（CLAW_CHANNELS_JSON 为空）");
    process.exit(1);
  }

  migrateLegacyLogFile();
  log("INFO", `Daemon v${PKG_VERSION} 启动`);
  log("INFO", `workspace: ${WORKSPACE_DIR}`);
  log("INFO", `通道(${CHANNEL_CONFIGS.length}): ${CHANNEL_CONFIGS.map((c) => `${c.name}[${c.type}]`).join(" + ")}`);
  log("INFO", `日志文件: ${LOG_FILE_PATH}`);

  const cleanup = () => {
    stopDaemonScheduledTasks();
    removeLockFile();
    process.exit(0);
  };
  process.on("SIGINT", cleanup);
  process.on("SIGTERM", cleanup);
  process.on("exit", removeLockFile);
  process.on("exit", () => appChat.flush());

  // 应用把自己的 pid 交给 daemon：应用没了（被强杀 / 崩溃）就跟着退出，不留没人管的孤儿
  const parentPid = parsePidEnv(process.env.LK_HARNESS_PARENT_PID);
  if (parentPid) {
    startParentWatchdog({
      parentPid,
      onOrphaned: () => {
        log("WARN", `父进程 (pid=${parentPid}) 已退出，daemon 自行退出，避免变成没人管的孤儿进程`);
        cleanup();
      },
    });
  }

  // 全局兜底：消息桥接守护进程，掉线比带病更糟——漏网异步异常只记录不退出，避免飞书/微信整体掉线
  process.on("uncaughtException", (e) => {
    log("ERROR", `未捕获异常: ${e?.stack ?? e}`);
  });
  process.on("unhandledRejection", (reason) => {
    log("ERROR", `未处理的 Promise 拒绝: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
  });

  initQueue();
  if (APP_DATA_DIR) {
    try {
      const moved = migrateDataLayout(APP_DATA_DIR);
      if (moved.length > 0) log("INFO", `[DataLayout] 已整理 ${moved.length} 个文件: ${moved.join(", ")}`);
      ensureSessionLayoutMigrated(APP_DATA_DIR);
    } catch { /* 迁移失败不阻断启动 */ }
  }
  loadRoutingMaps();
  seedMainUserOpenIdFromQueue();
  loadCardQuestions();
  loadGenericForms();
  if (APP_DATA_DIR) {
    initProjectStore(APP_DATA_DIR);
    initSessionModelStore(APP_DATA_DIR);
    initHarnessMcpStore(APP_DATA_DIR);
    // 提前建好 OAuth 代理密钥：Electron 之后拼会话的 MCP 配置时读的是同一份
    getMcpOAuthService();
    initHarnessRuleStore(APP_DATA_DIR);
  }
  startMediaCacheCleanup();

  for (const cfg of CHANNEL_CONFIGS) {
    startChannelRuntime(cfg).catch((e: unknown) => {
      log("ERROR", `[${cfg.name}] 通道启动失败: ${e instanceof Error ? e.message : e}`);
    });
  }
  startFeishuWsWatchdog();

  daemonPort = await startHttpServer();
  process.env.LARK_DAEMON_PORT = String(daemonPort);
  writeLockFile(daemonPort);
  log("INFO", "MCP 服务已就绪 (/mcp-task + /mcp-interactive + /mcp-admin + /mcp-project)");

  setDaemonSchedulerLogger((msg) => { log("INFO", msg); });
  startDaemonScheduledTasks(
    (task, content, fireAt) => { fireScheduledTask(task, content, fireAt); },
    { lastAliveAt: readAliveAt(TASK_RUN_LOG_FILE), onMissed: noteTaskMissed },
  );
  touchTaskRunAlive();
  setInterval(touchTaskRunAlive, 60_000).unref();
  setInterval(sweepAiTasks, 60_000).unref();
  setInterval(tickStreamCardFooters, STREAM_FOOTER_TICK_MS).unref();

  log("INFO", `Daemon 就绪 ✓ port=${daemonPort}`);
}

