// ── 多消息通道共享类型与工具 ──────────────────────────────
// Electron 主进程与 Daemon 子进程共用。

import type { LlmApiProtocol } from "./agent-providers.js"

/** Agent 资源：SDK Key、大模型供应商实例，或本机 Antigravity（agy）登录态 */
export interface AgentResource {
  id: string;            // "sdk_<hex>" | "llm_<hex>" | "agy_<hex>"
  type: "sdk" | "llm-builtin" | "llm-custom" | "antigravity";
  name: string;
  apiKey?: string;       // SDK / 大模型供应商 / antigravity 的 Gemini API Key 模式
  /** antigravity：agy 可执行文件的绝对路径；留空走默认安装位置 / PATH */
  cliPath?: string;
  /** antigravity 的认证方式：login = 本机 agy 已登录的账号（默认，扣座席额度）；api-key = Gemini API Key（baseUrl 可选，指向兼容网关）；gcp = Google Cloud ADC */
  authMode?: "login" | "api-key" | "gcp";
  /** antigravity 的 gcp 模式：Google Cloud 项目 ID / 地区（地区留空用 agy 默认） */
  gcpProject?: string;
  gcpLocation?: string;
  /** antigravity：回合进行中又收到新消息时并入当前回合（插话）。默认开；false = 排队，等这一回合结束再处理 */
  steerMidTurn?: boolean;
  /** 校验成功后缓存的账号标识（仅展示用） */
  email?: string;
  /** 内置供应商 id（openai / anthropic …） */
  providerId?: string;
  /** 自定义网关 Base URL */
  baseUrl?: string;
  /** 自定义网关默认模型 ID 列表 */
  modelIds?: string[];
}

/** antigravity 验证没过时，应用能替用户补的那一步：install = 装 agy 命令行；login = 登录 Google 账号 */
export type AgyCliFix = "install" | "login";

/**
 * Antigravity CLI 的官方安装说明页（给人看的网页）。
 * 注意不是 antigravity.google/cli：那个地址就是安装脚本本身（application/x-sh），浏览器打开只会下载一个叫 cli 的文件。
 */
export const AGY_INSTALL_DOC_URL = "https://antigravity.google/docs/cli/installation";

/** 设置页 / 首次引导里「验证」的结果；fix 只在能由应用一键补上的失败里出现 */
export interface AgentCredentialCheck {
  ok: boolean;
  email?: string;
  error?: string;
  fix?: AgyCliFix;
}

/** 会话人群：主用户私聊（+ task/project/temp 系统会话归主） vs 其他人/群聊 */
export type ChannelAudience = "main" | "others";

/**
 * 会话场景：人群里「其他人」再细分成私聊和群聊。
 * main = 我（主用户私聊、定时任务、项目会话、项目专属群）；dm = 其他人私聊；group = 群聊。
 * 哪些场景存在由通道类型决定（见 channel-access.ts 的 channelScenes）：飞书三个都有，微信和应用内只有 main。
 */
export type ChannelScene = "main" | "dm" | "group";

/** 群聊准入：off 不允许 / allowlist 仅主用户开通过的群 / all 所有群 */
export type GroupPolicy = "off" | "allowlist" | "all";

/** 其他人（私聊 + 群聊）的能力档位：visitor 访客（只能对话，工具受限）/ full 和主用户一样 */
export type VisitorTier = "visitor" | "full";

/** 主用户开通过的群（原始 chat_id，不含通道前缀） */
export interface AllowedGroup {
  chatId: string;
  /** 开通时记下的群名，仅展示用 */
  name?: string;
  addedAt?: number;
}

/** 通道类型：飞书 / 微信 / 应用内对话（不经外部服务，永远是主用户私聊） */
export type ChannelType = "feishu" | "wechat" | "app";

export const CHANNEL_TYPE_LABELS: Record<ChannelType, string> = {
  feishu: "飞书",
  wechat: "微信",
  app: "应用内对话",
};

/** 应用内对话通道的固定主用户 chatId（通道无外部身份，创建即绑定） */
export const APP_CHANNEL_CHAT_ID = "app_main";

/** 消息通道：一个飞书自建应用、一个微信账号或一个应用内对话入口 */
export interface MessageChannel {
  id: string;            // "ch_<hex>"
  name: string;
  enabled: boolean;
  type: ChannelType;
  // 飞书凭据
  larkAppId?: string;
  larkAppSecret?: string;
  larkAppQuickCreated?: boolean;
  /** 飞书机器人应用名缓存（凭据校验时解析，离线可显示） */
  larkBotName?: string;
  // 微信凭据
  wechatToken?: string;
  wechatAccountId?: string;
  // Agent 绑定
  agentResourceId: string;        // sdk / llm 资源 id
  /** 其他人 Agent 资源 id，空 = 跟随主用户 */
  othersAgentResourceId?: string;
  model: string;                  // 主模型（"" / "auto" = 默认）
  modelParams: string;            // JSON 序列化的 {id,value}[]，仅 SDK
  othersModel: string;            // 其他人/群聊模型，空 = 跟随主模型
  othersModelParams: string;
  // 主用户（可选）
  mainUserEnabled: boolean;
  mainUserChatId: string;         // 原始 chatId（不含通道前缀）
  mainUserOpenId?: string;       // 绑定时刻记录的发送人 id（群/私聊同值，直比）
  // 其他人使用（通道级）
  /**
   * 旧的总开关，现在只是 `othersDm || groupPolicy !== "off"` 的派生值（保存时同步，降级回旧版本仍大致可用）。
   * 新代码读 othersDm / groupPolicy（resolveChannelAccess），不要直接读它。
   */
  allowOthers: boolean;
  /** 其他人私聊（仅飞书有效）。缺省：按旧 allowOthers 推 */
  othersDm?: boolean;
  /** 群聊准入（仅飞书有效）。缺省：旧 allowOthers=true 为 all，否则 off */
  groupPolicy?: GroupPolicy;
  /** 已开通的群（groupPolicy = allowlist 时生效；在群里 @机器人 发 /group allow 写入） */
  allowedGroups?: AllowedGroup[];
  /** 其他人的能力档位。缺省：旧 allowOthers=true 的存量通道为 full（行为不变），其余为 visitor */
  visitorTier?: VisitorTier;
  /** 访客档额外开放的用户 MCP 服务器名（默认一个都不开） */
  visitorMcp?: string[];
  /** 访客档额外开放的 Skill 名（默认一个都不开；开放任何 Skill 会同时开放读文件工具） */
  visitorSkills?: string[];
  /** 对外身份规则，注入到其他人会话的临时工作目录 */
  digitalIdentity: string;
  // 工作目录（主用户私聊时使用；空 = 回退全局兜底）
  workspaceDir: string;
  /** 该通道的常用目录（可切换会话来源）；undefined = 未迁移，回退全局 favoriteWorkspaces（应用内通道除外：没有就是空） */
  favoriteWorkspaces?: string[];
  /** 保留会话：run 结束后保留上下文（记录 agentId），新消息 Resume 延续对话（默认 true）
   * @deprecated 通道级旧字段，仅作主用户值回退；新代码按人群读 resolveChannelSessionFlags */
  keepSession?: boolean;
  /** 保持长连接：无限 poll 保活（默认 true；false = 回答完收回合按需唤醒）
   * @deprecated 同上 */
  persistentPoll?: boolean;
  /** 是否展示流式进度卡（默认 true；关闭后仅推送最终回复消息）
   * @deprecated 同上 */
  showThinking?: boolean;
  /** 流式卡保留最近 N 个思考/工具过程段（一个折叠组或一个单独的块算一段，默认 5；仅 showThinking 开启时生效）
   * @deprecated 同上 */
  streamKeepPerKind?: number;
  /** 完整回复后隐藏思考/工具/todos 折叠块，仅保留正文（默认 true）
   * @deprecated 同上 */
  hideThinkingOnFinish?: boolean;
  /** 主用户三开关（undefined = 回退旧通道级字段；存量迁移后落盘为显式值） */
  keepSessionMain?: boolean;
  persistentPollMain?: boolean;
  showThinkingMain?: boolean;
  streamKeepPerKindMain?: number;
  hideThinkingOnFinishMain?: boolean;
  /**
   * 单次请求连续对话（长连接的子模式，默认关；仅 Cursor SDK 引擎、且开了长连接才生效）：
   * 一个 Cursor 请求里连续处理多条消息，只算一次请求。见 electron/sdk-loop-run.ts
   */
  singleRunMain?: boolean;
  /**
   * 单次请求连续对话的空闲收尾（分钟，默认 30，0 = 不限）：这么久没有新消息，run 主动收尾。
   * 不收尾的话，没人说话的整夜里 Cursor 服务端每隔几十分钟掐一次长连接、SDK 每次自动重连都多算一次请求
   */
  singleRunIdleMinMain?: number;
  /** 其他人三开关（默认值：保留开/长连接关/思考关；不回退旧通道级字段） */
  keepSessionOthers?: boolean;
  persistentPollOthers?: boolean;
  showThinkingOthers?: boolean;
  streamKeepPerKindOthers?: number;
  hideThinkingOnFinishOthers?: boolean;
  /** 其他人的单次请求连续对话（默认关；访客档的会话不适用，见 launchSdkAgent） */
  singleRunOthers?: boolean;
  /** 其他人的连续对话空闲收尾（分钟，默认 30，0 = 不限） */
  singleRunIdleMinOthers?: number;
}

/** 连续对话空闲收尾的默认分钟数 */
export const SINGLE_RUN_IDLE_MIN_DEFAULT = 30;
/** 连续对话空闲收尾的分钟数上限（一天） */
export const SINGLE_RUN_IDLE_MIN_MAX = 24 * 60;

/** 规整连续对话空闲收尾的分钟数：没填 / 不是数 / 负数 = 默认 30；0 = 不限；超过一天按一天；小数取整 */
export function normalizeSingleRunIdleMin(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return SINGLE_RUN_IDLE_MIN_DEFAULT;
  return Math.min(SINGLE_RUN_IDLE_MIN_MAX, Math.round(v));
}

/** 「单次请求连续对话」始终显示的适用范围说明（只有 Cursor SDK 引擎认这个参数，见 AgentLaunchParams.singleRun） */
export const SINGLE_RUN_ENGINE_NOTE = "仅 Cursor SDK 引擎生效（Antigravity、大模型不适用）";

/**
 * 当前选的 Agent 资源上，「单次请求连续对话」为什么不生效；会生效（Cursor SDK）或还没选资源时返回 null。
 * 不生效时提示词里没有连续对话协议、AI 回复完就正常结束回合——这是引擎不支持，不是出错了。
 */
export function singleRunUnsupportedReason(resource: Pick<AgentResource, "type"> | undefined): string | null {
  if (!resource || resource.type === "sdk") return null;
  if (resource.type === "antigravity") return "当前 Agent 是 Antigravity，这个开关不生效：Antigravity 本身就保持长连接，回合进行中发新消息会并入当前回合。";
  return "当前 Agent 是大模型，这个开关不生效。";
}

/** 下发给 Daemon 的通道配置（含运行所需的全部字段） */
export interface DaemonChannelConfig {
  id: string;
  name: string;
  type: ChannelType;
  appId?: string;
  appSecret?: string;
  wechatToken?: string;
  wechatAccountId?: string;
  mainUserEnabled: boolean;
  mainUserChatId: string;
  mainUserOpenId?: string;       // 绑定时刻记录的发送人 id（群/私聊同值，直比）
  /** 入口准入（Daemon 在消息入队前判断；见 channel-access.ts）。缺省按旧 allowOthers 推 */
  othersDm?: boolean;
  groupPolicy?: GroupPolicy;
  /** 已开通的群（原始 chat_id） */
  allowedGroups?: string[];
  /** 旧总开关，仅在上面两项都缺省时回退 */
  allowOthers?: boolean;
  /** 通道默认 Agent 资源 id（主用户；Daemon 写 session override 时用） */
  agentResourceId?: string;
  /** 通道级工作目录，空 = 跟随全局 WORKSPACE_DIR */
  workspaceDir: string;
  /** 通道常用目录（/c w 快捷切换） */
  favoriteWorkspaces?: string[];
  /** 合成开关（keepSession && persistentPoll）：poll 响应随路下发，作为 Agent 收尾方式的权威来源
   * @deprecated 通道级旧字段；按人群读取 resolveDaemonSessionFlags */
  keepAlive?: boolean;
  /** 是否展示流式进度卡（默认 true）
   * @deprecated 同上 */
  showThinking?: boolean;
  /** 流式卡保留最近 N 个思考/工具过程段（一个折叠组或一个单独的块算一段，默认 5）
   * @deprecated 同上 */
  streamKeepPerKind?: number;
  /** 完整回复后隐藏思考/工具/todos 折叠块（默认 true）
   * @deprecated 同上 */
  hideThinkingOnFinish?: boolean;
  /** 主用户运行时开关（undefined = 回退旧通道级字段） */
  keepAliveMain?: boolean;
  showThinkingMain?: boolean;
  streamKeepPerKindMain?: number;
  hideThinkingOnFinishMain?: boolean;
  /** 其他人运行时开关（默认值：保活关/思考关；不回退旧字段） */
  keepAliveOthers?: boolean;
  showThinkingOthers?: boolean;
  streamKeepPerKindOthers?: number;
  hideThinkingOnFinishOthers?: boolean;
}

/** Daemon 上报的通道状态 */
export interface ChannelStatusInfo {
  id: string;
  name: string;
  type: ChannelType;
  connected: boolean;
  /** wechat: disconnected/qr_pending/logging_in/connected/error；feishu: connected/connecting */
  status: string;
  mainUserBound: boolean;
  /** 飞书机器人应用名（app_name，群内显示名） */
  botName?: string;
}

// ── chatKey：全局唯一聊天标识 `${channelId}|${rawChatId}` ──

export const CHAT_KEY_SEP = "|";

export function makeChatKey(channelId: string, chatId: string): string {
  if (!channelId) return chatId;
  return `${channelId}${CHAT_KEY_SEP}${chatId}`;
}

export function parseChatKey(chatKey: string): { channelId?: string; chatId: string } {
  const idx = chatKey.indexOf(CHAT_KEY_SEP);
  if (idx > 0 && chatKey.startsWith("ch_")) {
    return { channelId: chatKey.slice(0, idx), chatId: chatKey.slice(idx + 1) };
  }
  return { chatId: chatKey };
}

/** 从 sessionKey（`chatKey` 或 `chatKey::workspaceDir`）提取 chatKey 部分 */
export function chatIdFromSessionKey(sessionKey: string): string {
  const idx = sessionKey.indexOf("::");
  return idx > 0 ? sessionKey.slice(0, idx) : sessionKey;
}

/** 从 sessionKey（`chatKey` 或 `chatKey::workspaceDir`）解析 channelId */
export function channelIdFromSessionKey(sessionKey: string): string | undefined {
  return parseChatKey(chatIdFromSessionKey(sessionKey)).channelId;
}

/** 从 sessionKey 提取 `::` 后缀的工作目录；仅路径形态有效（排除 project_ 等非路径后缀） */
export function workspaceDirFromSessionKey(sessionKey: string): string | undefined {
  const idx = sessionKey.indexOf("::");
  if (idx < 0) return undefined;
  const dir = sessionKey.slice(idx + 2);
  return dir && /[\\/]/.test(dir) ? dir : undefined;
}

/**
 * 规范化会话 key：盘符路径上的重复反斜杠压成单个（防 JSON/环境变量双重转义导致队列目录分裂）。
 * 特殊后缀（project_/裸 temp_ 等）不动。
 */
export function normalizeSessionKey(sessionKey: string | undefined | null): string {
  if (!sessionKey) return "";
  const idx = sessionKey.indexOf("::");
  if (idx < 0) return sessionKey;
  const prefix = sessionKey.slice(0, idx + 2);
  let suffix = sessionKey.slice(idx + 2);
  if (!suffix) return sessionKey;
  if (suffix.startsWith("project_")) return sessionKey;
  if (!/[\\/]/.test(suffix) && !/^[A-Za-z]:/.test(suffix)) return sessionKey;
  // Windows 盘符路径：D:\\foo → D:\foo；保留开头的 UNC \\server 为两个反斜杠
  if (/^[A-Za-z]:/.test(suffix)) {
    suffix = suffix.replace(/\\+/g, "\\");
  } else if (suffix.startsWith("\\\\")) {
    suffix = "\\\\" + suffix.slice(2).replace(/\\+/g, "\\");
  } else {
    suffix = suffix.replace(/\\+/g, "\\");
  }
  return prefix + suffix;
}

// ── 人群判定：主用户 vs 其他人（Electron 与 Daemon 共用）─────

/** 系统会话一律归主：task 定时 / project 项目 / temp 临时（只有主用户能操作） */
function isSystemSession(sessionKey?: string, chatType?: string): boolean {
  if (chatType === "task" || chatType === "project" || chatType === "temp") return true;
  if (!sessionKey) return false;
  if (sessionKey.startsWith("temp_")) return true;
  const idx = sessionKey.indexOf("::");
  const suffix = idx >= 0 ? sessionKey.slice(idx + 2) : "";
  if (suffix.startsWith("project_")) return true;
  return sessionKey.includes("::project_");
}

/**
 * 解析会话人群。主用户 = p2p 且 rawChatId 等于通道绑定的 mainUserChatId；
 * chatType 未知时（Daemon 按 sessionKey 解析）仅按 id 相等判定。
 */
export function resolveChannelAudience(opts: {
  mainUserEnabled?: boolean;
  mainUserChatId?: string;
  chatKey?: string;
  chatType?: string;
  sessionKey?: string;
}): ChannelAudience {
  if (isSystemSession(opts.sessionKey, opts.chatType)) return "main";
  if (!opts.mainUserEnabled) return "others";
  const bound = opts.mainUserChatId?.trim();
  if (!bound) return "others";
  const chatKey = opts.chatKey ?? (opts.sessionKey ? chatIdFromSessionKey(opts.sessionKey) : "");
  if (!chatKey) return "others";
  const { chatId: raw } = parseChatKey(chatKey);
  if (raw !== bound) return "others";
  if (opts.chatType !== undefined && opts.chatType !== "p2p") return "others";
  return "main";
}

/**
 * 解析会话场景：先按 resolveChannelAudience 判人群，归主就是 main；其余再按聊天类型分私聊 / 群聊。
 * 聊天类型未知（只有会话键、拿不到 chat_type）时返回 undefined，调用方按「其他人（私聊或群聊都可能）」处理。
 */
export function resolveChannelScene(opts: Parameters<typeof resolveChannelAudience>[0]): ChannelScene | undefined {
  if (resolveChannelAudience(opts) === "main") return "main";
  if (opts.chatType === "group") return "group";
  if (opts.chatType === "p2p") return "dm";
  return undefined;
}

/** 按人群解析 Agent 资源 id；其他人空值=跟随主用户 */
export function resolveChannelResourceId(
  channel: Pick<MessageChannel, "agentResourceId" | "othersAgentResourceId"> | undefined,
  audience: ChannelAudience,
): string {
  if (audience === "others") return channel?.othersAgentResourceId?.trim() || channel?.agentResourceId || ""
  return channel?.agentResourceId || ""
}

/** 按人群读取通道三开关（含流式卡子项）；task 的长连接/思考强制关由调用方处理 */
export interface ChannelSessionFlags {
  keepSession: boolean;
  persistentPoll: boolean;
  /** 单次请求连续对话（长连接的子模式）；调用方还要叠加 persistentPoll、引擎类型、会话类型的限制 */
  singleRun: boolean;
  /** 连续对话空闲多少分钟后收尾；0 = 不限（已规整，见 normalizeSingleRunIdleMin） */
  singleRunIdleMin: number;
  showThinking: boolean;
  streamKeepPerKind: number;
  hideThinkingOnFinish: boolean;
}

export function resolveChannelSessionFlags(
  channel: Pick<MessageChannel,
    "keepSession" | "persistentPoll" | "showThinking" | "streamKeepPerKind" | "hideThinkingOnFinish" |
    "keepSessionMain" | "persistentPollMain" | "showThinkingMain" | "streamKeepPerKindMain" | "hideThinkingOnFinishMain" | "singleRunMain" | "singleRunIdleMinMain" |
    "keepSessionOthers" | "persistentPollOthers" | "showThinkingOthers" | "streamKeepPerKindOthers" | "hideThinkingOnFinishOthers" | "singleRunOthers" | "singleRunIdleMinOthers"
  > | undefined,
  audience: ChannelAudience,
): ChannelSessionFlags {
  if (audience === "main") {
    return {
      keepSession: channel?.keepSessionMain ?? channel?.keepSession ?? true,
      persistentPoll: channel?.persistentPollMain ?? channel?.persistentPoll ?? true,
      singleRun: channel?.singleRunMain ?? false,
      singleRunIdleMin: normalizeSingleRunIdleMin(channel?.singleRunIdleMinMain),
      showThinking: channel?.showThinkingMain ?? channel?.showThinking ?? true,
      streamKeepPerKind: channel?.streamKeepPerKindMain ?? channel?.streamKeepPerKind ?? 5,
      hideThinkingOnFinish: channel?.hideThinkingOnFinishMain ?? channel?.hideThinkingOnFinish ?? true,
    };
  }
  return {
    keepSession: channel?.keepSessionOthers ?? true,
    persistentPoll: channel?.persistentPollOthers ?? false,
    singleRun: channel?.singleRunOthers ?? false,
    singleRunIdleMin: normalizeSingleRunIdleMin(channel?.singleRunIdleMinOthers),
    showThinking: channel?.showThinkingOthers ?? false,
    streamKeepPerKind: channel?.streamKeepPerKindOthers ?? 5,
    hideThinkingOnFinish: channel?.hideThinkingOnFinishOthers ?? true,
  };
}

/** 按人群读取 Daemon 运行时开关；others 不回退旧通道级字段（默认值 保活关/思考关） */
export function resolveDaemonSessionFlags(
  cfg: Pick<DaemonChannelConfig,
    "keepAlive" | "showThinking" | "streamKeepPerKind" | "hideThinkingOnFinish" |
    "keepAliveMain" | "showThinkingMain" | "streamKeepPerKindMain" | "hideThinkingOnFinishMain" |
    "keepAliveOthers" | "showThinkingOthers" | "streamKeepPerKindOthers" | "hideThinkingOnFinishOthers"
  > | undefined,
  audience: ChannelAudience,
): { keepAlive: boolean; showThinking: boolean; streamKeepPerKind: number; hideThinkingOnFinish: boolean } {
  if (audience === "main") {
    return {
      keepAlive: cfg?.keepAliveMain ?? cfg?.keepAlive ?? true,
      showThinking: cfg?.showThinkingMain ?? cfg?.showThinking ?? true,
      streamKeepPerKind: cfg?.streamKeepPerKindMain ?? cfg?.streamKeepPerKind ?? 5,
      hideThinkingOnFinish: cfg?.hideThinkingOnFinishMain ?? cfg?.hideThinkingOnFinish ?? true,
    };
  }
  return {
    keepAlive: cfg?.keepAliveOthers ?? false,
    showThinking: cfg?.showThinkingOthers ?? false,
    streamKeepPerKind: cfg?.streamKeepPerKindOthers ?? 5,
    hideThinkingOnFinish: cfg?.hideThinkingOnFinishOthers ?? true,
  };
}
