import Store from "electron-store"
import { BrowserWindow, safeStorage } from "electron"
import { randomBytes } from "node:crypto"
import * as path from "node:path"
import * as os from "node:os"
import type { AgentResource, MessageChannel } from "../src/shared/channel-types"
import { APP_CHANNEL_CHAT_ID, channelIdFromSessionKey, normalizeSingleRunIdleMin } from "../src/shared/channel-types"
import { accessDefaultsFor } from "../src/shared/channel-access"
import { getSessionRecord } from "../src/shared/session-overrides-store.js"
import { preserveChannelBindings } from "../src/shared/channel-binding.js"
import { DEFAULT_GIT_PRINCIPLES, GIT_PRINCIPLES_MAX } from "../src/shared/project-git-principles.js"
import { resolveChannelDefaultModel, type ModelScenario } from "../src/shared/launch-model.js"
import type { ScheduledTask } from "../src/shared/scheduled-task"
import type { SavedWindowBounds } from "./window-bounds"
import { isCloseWindowAction, trayOnlyCloseSupported, type CloseWindowAction } from "../src/shared/close-window"

export type { AgentResource, MessageChannel, ScheduledTask }

export interface AppConfig {
  // ── 新模型：Agent 资源池 + 消息通道 ──
  agentResources: AgentResource[]
  channels: MessageChannel[]
  /** 旧配置 → 通道模型 一次性迁移标记 */
  channelsMigrated: boolean
  /** 全局常用目录是否已复制到各通道 */
  favWorkspacesMigrated: boolean

  // ── 全局配置 ──
  workspaceDir: string
  /** 常用工作目录种子；实际读写以 channel.favoriteWorkspaces 为准（无通道时的兜底） */
  favoriteWorkspaces: string[]
  /** 常用模型（飞书/Dashboard 快捷切会话模型；resourceId 缺省=未绑定老条目） */
  favoriteModels: { model: string; modelParams?: string; label?: string; resourceId?: string }[]
  autoStart: boolean
  setupComplete: boolean
  httpProxy: string
  httpsProxy: string
  noProxy: string
  /** 点关闭主窗口时：ask=弹窗选择；minimize=隐藏到托盘；trayOnly=隐藏到托盘并藏程序坞（仅 macOS 选项，其他平台读取时迁成 minimize）；quit=直接退出应用 */
  closeWindowAction: CloseWindowAction
  /** 启动时自动弹出升级提示；false=静默，用户仍可在「关于」手动检查更新 */
  autoUpgradePrompt: boolean
  /**
   * 静默更新（只在 Windows 生效）：后台自动下载新版本、不弹任何窗口，退出应用时自动静默安装（不出现安装向导）。
   * 开着时优先于 autoUpgradePrompt。缺省（配置里没有这个键）按开处理，显式 false 才是关：
   * 从没拨过这个开关的老用户升级后就是开着的，在设置里主动关过的保持关。
   */
  silentUpdate: boolean
  /**
   * 静默更新开着时，新版本下载好后，电脑空闲（15 分钟没人操作）且没有 AI 在工作，就自动重启并安装，
   * 给常驻托盘、从不退出的用户用。只在静默更新开着时有意义；缺省（旧配置里没有）按开处理，显式 false 才是关。
   */
  silentUpdateIdleRestart: boolean
  /** 界面主题：system=跟随系统；light/dark=固定。主进程同步给 nativeTheme，渲染层 CSS 用 prefers-color-scheme 响应 */
  theme: "system" | "light" | "dark"
  /** 主会话 chatId 映射（`channelId:workspaceDir` → chatId），用于 --resume 恢复上下文 */
  mainChatIds: Record<string, string>
  /** Daemon 固定端口（0 = 随机） */
  daemonPort: number
  /** 主窗口位置记忆（缺省=默认居中；显示器拔掉后自动回落）；最大化时 display 记着它在哪块屏上 */
  windowBounds?: SavedWindowBounds

  /** 项目工作区：GitLab token（ship / 私有仓 fetch） */
  gitlabToken: string
  /** GitLab Host，如 https://gitlab.com 或自建 */
  gitlabHost: string
  /** 已 clone 的代码仓库本地路径列表 */
  repoRoots: string[]
  /** 常用代码仓库（建项时勾选）：基线 / 测试 / 开发分支，以及建项时要不要克隆一份副本（clone=false 才存，缺省=克隆） */
  repoProfiles: { path: string; baseBranch: string; testBranch?: string; developBranch?: string; clone?: boolean }[]
  /** 项目文件夹的存放目录 */
  worktreeRoot: string
  /**
   * 项目会话开头的「Git 基本原则」（项目里记了代码仓库才带）。没设过=用默认文案，设成空=不带。
   * 缺省不写：这样以后默认文案升级了，没改过的人自动用上新的。
   */
  gitPrinciples?: string

  /** Flow Hub 共享仓库地址 */
  flowHubUrl: string
  /** Flow Hub 专用 GitLab Token（与项目 Token 分离） */
  flowHubToken: string
  /** Flow Hub 上传作者昵称 */
  flowHubAuthor: string

  /** 手机端网关：开关、监听端口、鉴权 Token、公网地址 */
  mobileEnabled: boolean
  mobilePort: number
  mobileToken: string
  mobilePublicUrl: string

  // ── 旧字段（仅用于迁移，新代码不应再读取）──
  allowOthers: boolean
  digitalIdentity: string
  larkAppId: string
  larkAppSecret: string
  larkAppQuickCreated: boolean
  larkReceiveId: string
  model: string
  modelParams: string
  agentNewSession: boolean
  feishuEnabled: boolean
  wechatEnabled: boolean
  wechatToken: string
  wechatAccountId: string
  agentMode: "sdk"  // 遗留字段，迁移用
  cursorApiKey: string
  othersModel: string
  othersModelParams: string
  taskModel: string
  taskModelParams: string
}

const defaults: AppConfig = {
  agentResources: [],
  channels: [],
  channelsMigrated: false,
  favWorkspacesMigrated: false,

  workspaceDir: "",
  favoriteWorkspaces: [],
  favoriteModels: [],
  autoStart: false,
  setupComplete: false,
  httpProxy: "",
  httpsProxy: "",
  noProxy: "localhost,127.0.0.1,feishu.cn,weixin.qq.com",
  closeWindowAction: "ask",
  autoUpgradePrompt: true,
  silentUpdate: true,
  silentUpdateIdleRestart: true,
  theme: "system",
  mainChatIds: {},
  daemonPort: 19528,

  gitlabToken: "",
  gitlabHost: "",
  repoRoots: [],
  repoProfiles: [],
  worktreeRoot: "",

  flowHubUrl: "",
  flowHubToken: "",
  flowHubAuthor: "",

  mobileEnabled: false,
  mobilePort: 19529,
  mobileToken: "",
  mobilePublicUrl: "",

  allowOthers: false,
  digitalIdentity: "",
  larkAppId: "",
  larkAppSecret: "",
  larkAppQuickCreated: false,
  larkReceiveId: "",
  model: "auto",
  modelParams: "",
  agentNewSession: false,
  feishuEnabled: false,
  wechatEnabled: false,
  wechatToken: "",
  wechatAccountId: "",
  agentMode: "sdk",
  cursorApiKey: "",
  othersModel: "",
  othersModelParams: "",
  taskModel: "",
  taskModelParams: "",
}

let _store: Store<AppConfig> | null = null

function getStore(): Store<AppConfig> {
  if (!_store) {
    _store = new Store<AppConfig>({
      name: "lk-harness-config",
      // 文件级混淆密钥（历史格式兼容，防手滑翻看）；真实凭据保护靠下方 safeStorage 字段级加密
      encryptionKey: "lk-harness-desktop-v1",
      defaults,
    })
  }
  return _store
}

/** getConfig 结果缓存：配置文件只由本模块写入，所有写入点统一经 writeStore 失效 */
let configCache: AppConfig | null = null

function writeStore(patch: Partial<AppConfig>): void {
  // electron-store 的 set(object) 重载要求完整 AppConfig，实际支持部分键合并
  getStore().set(patch as unknown as AppConfig)
  configCache = null
}

// ── 敏感凭据 OS 级加密 ────────────────────────────────────
// App Secret / iLink Token / API Key / GitLab Token 落盘为 enc:v1:<base64> 密文
// （Windows DPAPI / macOS Keychain）；getConfig 读出即明文，调用方无感。
// safeStorage 不可用（部分 Linux 无 keyring）时保持明文，行为同旧版。

const SECRET_PREFIX = "enc:v1:"

function canUseSafeStorage(): boolean {
  try { return safeStorage.isEncryptionAvailable() } catch { return false }
}

function sealSecret(value: string | undefined): string | undefined {
  if (!value || value.startsWith(SECRET_PREFIX) || !canUseSafeStorage()) return value
  try {
    return SECRET_PREFIX + safeStorage.encryptString(value).toString("base64")
  } catch { return value }
}

/** 解密失败去重（按密文前缀，不记明文） */
const loggedSecretFailures = new Set<string>()
let secretDecryptFailureReported = false
/** 解密失败累计次数：getConfig 读到失败值（app ready 前 / DPAPI 抖动）时不写缓存，避免空凭据被固化 */
let secretDecryptFailureCount = 0

function openSecret(value: string | undefined): string | undefined {
  if (!value || !value.startsWith(SECRET_PREFIX)) return value
  try {
    return safeStorage.decryptString(Buffer.from(value.slice(SECRET_PREFIX.length), "base64"))
  } catch {
    // OS 密钥不可用（换机/换用户/换 profile 目录）：密文无法还原，视为未配置
    secretDecryptFailureCount++
    loggedSecretFailures.add(value.slice(0, 20))
    return ""
  }
}

function isUndecryptableEnc(value: string | undefined): boolean {
  if (!value?.startsWith(SECRET_PREFIX)) return false
  if (!canUseSafeStorage()) return true
  try {
    safeStorage.decryptString(Buffer.from(value.slice(SECRET_PREFIX.length), "base64"))
    return false
  } catch {
    return true
  }
}

function scrubEncField(value: string | undefined): string | undefined {
  return isUndecryptableEnc(value) ? "" : value
}

/** 配置包导入：明文保留；本机 enc 解成明文供 save 重封；外机 enc 置空 */
export function normalizeImportedSecret(value: string | undefined): string | undefined {
  if (!value?.trim()) return value
  if (!value.startsWith(SECRET_PREFIX)) return value
  if (isUndecryptableEnc(value)) return ""
  return openSecret(value)
}

/** 落盘清掉本机无法解密的 enc:v1（僵尸密文）；返回清除条数 */
export function scrubUndecryptableSecretsInStore(): number {
  const raw = getStore().store
  let scrubbed = 0
  const bump = (before: string | undefined, after: string | undefined) => {
    if (before !== after && before?.startsWith(SECRET_PREFIX)) scrubbed++
  }

  const patch: Partial<AppConfig> = {}
  for (const key of ["gitlabToken", "flowHubToken", "mobileToken", "larkAppSecret", "wechatToken", "cursorApiKey"] as const) {
    const before = raw[key]
    const after = scrubEncField(before)
    bump(before, after)
    if (before !== after) patch[key] = after ?? ""
  }

  let channels = raw.channels
  if (channels?.length) {
    let changed = false
    channels = channels.map((c) => {
      const larkAppSecret = scrubEncField(c.larkAppSecret)
      const wechatToken = scrubEncField(c.wechatToken)
      bump(c.larkAppSecret, larkAppSecret)
      bump(c.wechatToken, wechatToken)
      if (larkAppSecret !== c.larkAppSecret || wechatToken !== c.wechatToken) {
        changed = true
        return { ...c, larkAppSecret, wechatToken }
      }
      return c
    })
    if (changed) patch.channels = channels
  }

  let agentResources = raw.agentResources
  if (agentResources?.length) {
    let changed = false
    agentResources = agentResources.map((r) => {
      const apiKey = scrubEncField(r.apiKey)
      bump(r.apiKey, apiKey)
      if (apiKey !== r.apiKey) {
        changed = true
        return { ...r, apiKey }
      }
      return r
    })
    if (changed) patch.agentResources = agentResources
  }

  if (Object.keys(patch).length > 0) {
    writeStore(patch)
  }
  loggedSecretFailures.clear()
  return scrubbed
}

/** 启动后调用一次：汇总 DPAPI 解密失败（scrub 之后 getConfig 仍解不开的） */
export function reportSecretDecryptFailuresIfNeeded(): void {
  if (secretDecryptFailureReported || loggedSecretFailures.size === 0) return
  secretDecryptFailureReported = true
  const n = loggedSecretFailures.size
  console.warn(
    `[config] ${n} encrypted credential(s) could not be decrypted (DPAPI/keyring); UI shows unset. `
    + "Re-enter in Settings. Dev profile uses lk-harness-dev - secrets are not shared with production.",
  )
}

/** 原始（仍加密）资源行：供安全回收判断（只有从未加密过的空行才能删） */
export function getRawAgentResources(): AgentResource[] {
  try {
    return getStore().store.agentResources ?? []
  } catch { return [] }
}

type SecretMapper = (value: string | undefined) => string | undefined

function mapChannelSecrets(channels: MessageChannel[] | undefined, fn: SecretMapper): MessageChannel[] | undefined {
  return channels?.map((c) => ({ ...c, larkAppSecret: fn(c.larkAppSecret), wechatToken: fn(c.wechatToken) }))
}

function mapResourceSecrets(resources: AgentResource[] | undefined, fn: SecretMapper): AgentResource[] | undefined {
  return resources?.map((r) => ({ ...r, apiKey: fn(r.apiKey) }))
}

/** 读侧解密（含旧顶层字段：迁移路径仍需可读） */
function openConfigSecrets(cfg: AppConfig): AppConfig {
  return {
    ...cfg,
    channels: mapChannelSecrets(cfg.channels, openSecret) ?? [],
    agentResources: mapResourceSecrets(cfg.agentResources, openSecret) ?? [],
    gitlabToken: openSecret(cfg.gitlabToken) ?? "",
    flowHubToken: openSecret(cfg.flowHubToken) ?? "",
    mobileToken: openSecret(cfg.mobileToken) ?? "",
    larkAppSecret: openSecret(cfg.larkAppSecret) ?? "",
    wechatToken: openSecret(cfg.wechatToken) ?? "",
    cursorApiKey: openSecret(cfg.cursorApiKey) ?? "",
  }
}

/** 写侧加密：仅处理本次要写的敏感键 */
function sealPartialSecrets(partial: Partial<AppConfig>): Partial<AppConfig> {
  const out = { ...partial }
  if (out.channels) out.channels = mapChannelSecrets(out.channels, sealSecret)!
  if (out.agentResources) out.agentResources = mapResourceSecrets(out.agentResources, sealSecret)!
  if (out.gitlabToken !== undefined) out.gitlabToken = sealSecret(out.gitlabToken) ?? ""
  if (out.flowHubToken !== undefined) out.flowHubToken = sealSecret(out.flowHubToken) ?? ""
  if (out.mobileToken !== undefined) out.mobileToken = sealSecret(out.mobileToken) ?? ""
  if (out.larkAppSecret !== undefined) out.larkAppSecret = sealSecret(out.larkAppSecret) ?? ""
  if (out.wechatToken !== undefined) out.wechatToken = sealSecret(out.wechatToken) ?? ""
  if (out.cursorApiKey !== undefined) out.cursorApiKey = sealSecret(out.cursorApiKey) ?? ""
  return out
}

/** 进程最早期读代理：不解密凭据，避免 bootstrap 污染 decrypt 失败计数 */
export function readProxyFieldsFromStore(): Pick<AppConfig, "httpProxy" | "httpsProxy" | "noProxy"> {
  try {
    const s = getStore().store
    return { httpProxy: s.httpProxy ?? "", httpsProxy: s.httpsProxy ?? "", noProxy: s.noProxy ?? "" }
  } catch {
    return { httpProxy: "", httpsProxy: "", noProxy: "" }
  }
}

/** 启动时一次性把存量明文凭据加密落盘（app ready 后调用；不可用则跳过） */
export function migrateSecretsToSafeStorage(): void {
  if (!canUseSafeStorage()) return
  const raw = getStore().store
  const plain = (v?: string) => !!v && !v.startsWith(SECRET_PREFIX)
  const dirty = (raw.channels ?? []).some((c) => plain(c.larkAppSecret) || plain(c.wechatToken))
    || (raw.agentResources ?? []).some((r) => plain(r.apiKey))
    || plain(raw.gitlabToken) || plain(raw.flowHubToken) || plain(raw.larkAppSecret) || plain(raw.wechatToken) || plain(raw.cursorApiKey)
  if (!dirty) return
  writeStore(sealPartialSecrets({
    channels: raw.channels,
    agentResources: raw.agentResources,
    gitlabToken: raw.gitlabToken,
    flowHubToken: raw.flowHubToken,
    larkAppSecret: raw.larkAppSecret,
    wechatToken: raw.wechatToken,
    cursorApiKey: raw.cursorApiKey,
  }))
}

/** 关窗行为归一化：存了坏值（手改配置、旧备份导入）兜底回每次询问；trayOnly 只在 macOS 给出选项，其他平台的存量值（含曾在 Windows 上选过的短暂版本）迁成普通最小化，行为本就一致 */
function normalizeCloseWindowAction(value: unknown): CloseWindowAction {
  if (!isCloseWindowAction(value)) return "ask"
  if (value === "trayOnly" && !trayOnlyCloseSupported(process.platform)) return "minimize"
  return value
}

export function getConfig(): AppConfig {
  if (configCache) return structuredClone(configCache)
  const failuresBefore = secretDecryptFailureCount
  const cfg = openConfigSecrets({ ...defaults, ...getStore().store })
  cfg.closeWindowAction = normalizeCloseWindowAction(cfg.closeWindowAction)
  const fav = dedupeFavoriteWorkspaces(cfg.favoriteWorkspaces)
  if (fav.length !== (cfg.favoriteWorkspaces?.length ?? 0)) {
    writeStore({ favoriteWorkspaces: fav })
    cfg.favoriteWorkspaces = fav
  } else {
    cfg.favoriteWorkspaces = fav
  }
  // 读取时还原被 path.normalize 拧坏的远程 URL，避免设置页继续展示/回写脏路径
  if (cfg.repoProfiles?.length) {
    cfg.repoProfiles = cfg.repoProfiles.map((p) => ({ ...p, path: normalizeRepoPath(p.path) }))
  }
  if (cfg.repoRoots?.length) {
    cfg.repoRoots = cfg.repoRoots.map((r) => normalizeRepoPath(r))
  }
  if (secretDecryptFailureCount === failuresBefore) configCache = structuredClone(cfg)
  return cfg
}

export function saveConfig(partial: Partial<AppConfig>): void {
  const cleaned = Object.fromEntries(
    Object.entries(partial).filter(([, v]) => v !== undefined),
  ) as Partial<AppConfig>
  if (cleaned.channels) {
    cleaned.channels = preserveChannelBindings(cleaned.channels, getStore().store.channels) ?? cleaned.channels
  }
  if (cleaned.channels) {
    cleaned.channels = preserveChannelBindings(cleaned.channels, getStore().store.channels) ?? cleaned.channels
  }
  if (cleaned.favoriteWorkspaces) {
    cleaned.favoriteWorkspaces = dedupeFavoriteWorkspaces(cleaned.favoriteWorkspaces)
  }
  // 压平 D:\\foo 双反斜杠脏输入；远程 URL 绝不能 path.normalize（Windows 会把 / 拧成 \\）
  if (cleaned.worktreeRoot?.trim()) cleaned.worktreeRoot = path.normalize(cleaned.worktreeRoot.trim())
  if (cleaned.repoRoots) cleaned.repoRoots = cleaned.repoRoots.map((r) => normalizeRepoPath(r)).filter(Boolean)
  if (cleaned.repoProfiles) {
    cleaned.repoProfiles = cleaned.repoProfiles
      .filter((p) => p?.path?.trim())
      .map((p) => ({ ...p, path: normalizeRepoPath(p.path) }))
  }
  if (typeof cleaned.gitPrinciples === "string") {
    const text = cleaned.gitPrinciples.replace(/\r\n/g, "\n").trim()
    if (text === DEFAULT_GIT_PRINCIPLES) {
      // 存成默认文案 = 没改过：把键删掉，以后默认文案升级了自动跟上
      getStore().delete("gitPrinciples")
      configCache = null
      delete cleaned.gitPrinciples
    } else {
      cleaned.gitPrinciples = text.slice(0, GIT_PRINCIPLES_MAX)
    }
  }
  if (Object.keys(cleaned).length > 0) {
    writeStore(sealPartialSecrets(cleaned))
  }
  if (cleaned.closeWindowAction !== undefined) {
    // 关窗行为可能从关窗弹窗、配置导入等设置页之外的地方写入，广播给渲染层让设置页实时同步，不必等页签切换重新读配置
    const effective = normalizeCloseWindowAction(cleaned.closeWindowAction)
    for (const win of BrowserWindow?.getAllWindows?.() ?? []) {
      if (typeof win.isDestroyed !== "function" || !win.isDestroyed()) {
        win.webContents.send("config:close-window-action", effective)
      }
    }
  }
}

/** 工作目录路径比较键：解析 + 去尾部分隔符 + 小写 */
export function workspacePathKey(p: string): string {
  try {
    return path.resolve(p.trim()).replace(/[\\/]+$/, "").toLowerCase()
  } catch {
    return p.trim().replace(/[\\/]+$/, "").toLowerCase()
  }
}

/** 常用目录去重（同路径不同写法只留一条） */
export function dedupeFavoriteWorkspaces(dirs: string[] | undefined): string[] {
  const map = new Map<string, string>()
  for (const raw of dirs ?? []) {
    const d = raw?.trim()
    if (!d) continue
    const key = workspacePathKey(d)
    if (!map.has(key)) {
      try { map.set(key, path.resolve(d)) } catch { map.set(key, d) }
    }
  }
  return [...map.values()]
}

export function isSameWorkspacePath(a: string, b: string): boolean {
  return workspacePathKey(a) === workspacePathKey(b)
}

// ── 通道 / 资源 工具 ──────────────────────────────────────

function pickDefaultAgentResource(resources: AgentResource[]): AgentResource | undefined {
  const sdk = resources.find((r) => r.type === "sdk" && r.apiKey?.trim())
  if (sdk) return sdk
  return resources.find((r) => (r.type === "llm-builtin" || r.type === "llm-custom") && r.apiKey?.trim())
    ?? resources.find((r) => r.type === "llm-builtin" || r.type === "llm-custom")
    ?? resources.find((r) => r.type === "sdk")
    ?? resources.find((r) => r.type === "antigravity")
}

export function newChannelId(): string {
  return `ch_${randomBytes(4).toString("hex")}`
}

export function newSdkResourceId(): string {
  return `sdk_${randomBytes(4).toString("hex")}`
}

/**
 * 旧版本迁移出的通道可能缺少通道级字段，用旧全局值兜底；
 * 主/其他开关：存量老值归主用户，其他人走独立默认值（思考关）。
 * 老配置里残留的 keepSession / persistentPoll 系列字段已没有设置项，读出来不再理会。
 */
function withChannelDefaults(c: MessageChannel, cfg: Pick<AppConfig, "allowOthers" | "digitalIdentity">): MessageChannel {
  return {
    ...c,
    // 应用内对话没有外部身份：通道本身就是主用户私聊，绑定恒成立
    ...(c.type === "app" ? { mainUserEnabled: true, mainUserChatId: APP_CHANNEL_CHAT_ID } : {}),
    // 其他人准入：新字段优先，缺省时按旧 allowOthers 推（升级后行为不变）；微信、应用内一律关
    ...accessDefaultsFor(c, cfg.allowOthers),
    digitalIdentity: c.digitalIdentity ?? cfg.digitalIdentity ?? "",
    othersAgentResourceId: c.othersAgentResourceId ?? "",
    showThinkingMain: c.showThinkingMain ?? c.showThinking ?? true,
    streamKeepPerKindMain: c.streamKeepPerKindMain ?? c.streamKeepPerKind ?? 5,
    hideThinkingOnFinishMain: c.hideThinkingOnFinishMain ?? c.hideThinkingOnFinish ?? true,
    singleRunMain: c.singleRunMain ?? false,
    singleRunIdleMinMain: normalizeSingleRunIdleMin(c.singleRunIdleMinMain),
    singleRunOthers: c.singleRunOthers ?? false,
    singleRunIdleMinOthers: normalizeSingleRunIdleMin(c.singleRunIdleMinOthers),
    showThinkingOthers: c.showThinkingOthers ?? false,
    streamKeepPerKindOthers: c.streamKeepPerKindOthers ?? 5,
    hideThinkingOnFinishOthers: c.hideThinkingOnFinishOthers ?? true,
  }
}

export function getChannels(): MessageChannel[] {
  const cfg = getConfig()
  return (cfg.channels ?? []).map((c) => withChannelDefaults(c, cfg))
}

export function getEnabledChannels(): MessageChannel[] {
  return getChannels().filter((c) => c.enabled)
}

export function getChannel(id?: string): MessageChannel | undefined {
  if (!id) return undefined
  // 会话列表里每个 tab 要查好几次所属通道：命中缓存时只克隆这一个通道，不再每次克隆整份配置
  // （含全部供应商、仓库配置……）再把所有通道都套一遍默认值
  if (!configCache) getConfig() // 填缓存；有凭据解密失败时 getConfig 不缓存，下面走完整路径
  if (!configCache) return getChannels().find((c) => c.id === id)
  const hit = configCache.channels?.find((c) => c.id === id)
  return hit ? structuredClone(withChannelDefaults(hit, configCache)) : undefined
}

/** 解析会话所属通道；解析不到时返回 undefined（禁止静默回退到「第一个启用通道」，防微信会话读到飞书配置） */
export function resolveChannelForSession(sessionKey: string): MessageChannel | undefined {
  const id = channelIdFromSessionKey(sessionKey)
  if (id) return getChannel(id)
  const rec = getSessionRecord(sessionKey)
  if (rec?.chatId) {
    const owner = channelIdFromSessionKey(rec.chatId)
    if (owner) return getChannel(owner)
  }
  return undefined
}

export function getAgentResource(id?: string): AgentResource {
  const resources = getConfig().agentResources ?? []
  if (id) {
    const hit = resources.find((r) => r.id === id)
    if (hit) return hit
  }
  const def = pickDefaultAgentResource(resources)
  if (def) return def
  return { id: "unset", type: "sdk", name: "未配置 Agent", apiKey: "" }
}

export function saveChannel(channel: MessageChannel): void {
  const channels = getChannels()
  const idx = channels.findIndex((c) => c.id === channel.id)
  if (idx >= 0) channels[idx] = channel
  else channels.push(channel)
  saveConfig({ channels })
}

export function updateChannel(id: string, partial: Partial<MessageChannel>): MessageChannel | undefined {
  const channels = getChannels()
  const idx = channels.findIndex((c) => c.id === id)
  if (idx < 0) return undefined
  channels[idx] = { ...channels[idx], ...partial }
  saveConfig({ channels })
  return channels[idx]
}

// ── 通道级常用目录 ────────────────────────────────────────
// 全局 favoriteWorkspaces 会让每个通道都列出同一批目录，看起来像会话串了。
// 通道自带列表后各自独立；undefined 表示尚未迁移，读时回退全局。
// 应用内通道例外：它的目录会话只来自用户在对话页自己加的，新建出来就是空的，不继承全局那批
// （全局这批是给飞书/微信 /c w 快捷切换用的；继承过来每个目录都会冒出一个会话，用户得逐个删）。

export function getChannelFavoriteWorkspaces(channel: MessageChannel | undefined): string[] {
  if (channel?.favoriteWorkspaces) return dedupeFavoriteWorkspaces(channel.favoriteWorkspaces)
  if (channel?.type === "app") return []
  return dedupeFavoriteWorkspaces(getConfig().favoriteWorkspaces)
}

export function setChannelFavoriteWorkspaces(channelId: string, dirs: string[]): string[] {
  const next = dedupeFavoriteWorkspaces(dirs)
  updateChannel(channelId, { favoriteWorkspaces: next })
  return next
}

function sameDirPath(a: string, b: string): boolean {
  return a.replace(/[\\/]+$/g, "").toLowerCase() === b.replace(/[\\/]+$/g, "").toLowerCase()
}

/** 删目录会话时只从该会话所属通道的常用列表移除，避免 Tab 刷新后再次出现；其它通道的会话列表不受影响 */
export function removeWorkspaceFromChannelFavorites(channelId: string, workspaceDir: string): void {
  const ws = workspaceDir.trim()
  const channel = getChannel(channelId)
  if (!ws || !channel) return
  const favs = getChannelFavoriteWorkspaces(channel)
  const next = favs.filter((d) => !sameDirPath(d, ws))
  if (next.length === favs.length) return
  setChannelFavoriteWorkspaces(channelId, next)
}

/** 全局常用目录一次性复制到各通道，此后两边独立演进 */
export function migrateFavoriteWorkspacesToChannels(): void {
  const cfg = getConfig()
  if (cfg.favWorkspacesMigrated) return
  const channels = getChannels()
  if (channels.length > 0) {
    const global = dedupeFavoriteWorkspaces(cfg.favoriteWorkspaces)
    // 应用内通道不继承全局常用目录（见 getChannelFavoriteWorkspaces）
    const next = channels.map((c) => c.favoriteWorkspaces ? c : { ...c, favoriteWorkspaces: c.type === "app" ? [] : [...global] })
    saveConfig({ channels: next, favWorkspacesMigrated: true })
    return
  }
  saveConfig({ favWorkspacesMigrated: true })
}

export type { ModelScenario }

/** 解析通道在某场景下的模型（others 留空则跟随主模型）；规则放在 shared，会话管理页和拉起 Agent 共用 */
export function resolveChannelModel(channel: MessageChannel | undefined, scenario: ModelScenario): { model: string; modelParams: string } {
  return resolveChannelDefaultModel(channel, scenario)
}

/** 通道的有效主工作目录（仅通道级，不再回退全局） */
export function effectiveWorkspaceDir(channel?: MessageChannel): string {
  return channel?.workspaceDir?.trim() ?? ""
}

/** Daemon 探测用的 cwd：首个已启用且配置了目录的通道，否则用户主目录 */
export function primaryProbeWorkspace(): string {
  for (const c of getConfig().channels ?? []) {
    const w = c.workspaceDir?.trim()
    if (c.enabled && w) return w
  }
  return os.homedir()
}

/** 将遗留的全局 workspaceDir 迁移到通道后清空 */
export function retireGlobalWorkspaceDir(): void {
  const cfg = getConfig()
  const globalWs = cfg.workspaceDir?.trim()
  if (!globalWs) return
  const channels = cfg.channels ?? []
  const migrated = channels.map((c) =>
    c.mainUserEnabled && !c.workspaceDir?.trim() ? { ...c, workspaceDir: globalWs } : c,
  )
  const changed = migrated.some((c, i) => c.workspaceDir !== channels[i]?.workspaceDir)
  saveConfig({
    ...(changed ? { channels: migrated } : {}),
    workspaceDir: "",
  })
}

// ── 旧配置迁移 ────────────────────────────────────────────

export interface LegacyMigrationHooks {
  /** 读取微信旧 state.json 的 lastChatId（迁移主用户绑定） */
  readWechatLastChatId?: () => string
  /** 迁移旧 wechat-data 目录到 wechat-data/<channelId> */
  moveWechatDataDir?: (channelId: string) => void
  /** 给 scheduled-tasks.json 中的任务补 channelId / model */
  patchScheduledTasks?: (patch: (t: ScheduledTask) => ScheduledTask) => void
}

/**
 * 把旧的单通道配置（larkApp* / wechat* / agentMode / 模型配置）升级为
 * agentResources + channels 模型。upsert 语义、可重入：
 * - 每种类型只迁移/更新第一个对应通道
 * - Setup 向导完成后会再次调用以同步向导写入的旧字段
 */
export function migrateLegacyConfig(hooks?: LegacyMigrationHooks): void {
  const cfg = getConfig()
  const partial: Partial<AppConfig> = {}

  let resources = [...(cfg.agentResources ?? [])]
  let resourcesChanged = false
  let legacySdkId = resources.find((r) => r.type === "sdk" && r.apiKey === cfg.cursorApiKey?.trim())?.id
  if (cfg.cursorApiKey?.trim() && !legacySdkId) {
    legacySdkId = newSdkResourceId()
    resources.push({ id: legacySdkId, type: "sdk", name: "SDK Key", apiKey: cfg.cursorApiKey.trim() })
    resourcesChanged = true
  }

  const agentResourceId = legacySdkId ?? pickDefaultAgentResource(resources)?.id ?? ""
  // 回收历史硬塞的空占位：只删原始值就是空串的行（从未加密过，可证明是空）；解不开的密文绝不动
  const rawEmptyIds = new Set(
    getRawAgentResources()
      .filter((r) => r.type === "sdk" && (r.apiKey ?? "") === "" && r.name === "Cursor SDK")
      .map((r) => r.id),
  )
  const placeholderIds = new Set(
    resources.filter((r) => r.type === "sdk" && !r.apiKey?.trim() && r.name === "Cursor SDK" && rawEmptyIds.has(r.id)).map((r) => r.id),
  )
  if (placeholderIds.size) {
    resources = resources.filter((r) => !placeholderIds.has(r.id))
    resourcesChanged = true
  }
  if (resourcesChanged) partial.agentResources = resources
  const channels = [...(cfg.channels ?? [])]
  if (placeholderIds.size) {
    for (const c of channels) {
      if (c.agentResourceId && placeholderIds.has(c.agentResourceId)) c.agentResourceId = ""
    }
    partial.channels = channels
  }
  const baseModel = {
    model: cfg.model ?? "auto",
    modelParams: cfg.modelParams ?? "",
    othersModel: cfg.othersModel ?? "",
    othersModelParams: cfg.othersModelParams ?? "",
    allowOthers: cfg.allowOthers ?? false,
    digitalIdentity: cfg.digitalIdentity ?? "",
  }

  if (cfg.feishuEnabled && cfg.larkAppId?.trim() && cfg.larkAppSecret?.trim()) {
    const existing = channels.find((c) => c.type === "feishu")
    if (existing) {
      existing.larkAppId = cfg.larkAppId.trim()
      existing.larkAppSecret = cfg.larkAppSecret.trim()
      existing.larkAppQuickCreated = cfg.larkAppQuickCreated
      existing.enabled = true
      if (cfg.larkReceiveId?.trim()) {
        existing.mainUserEnabled = true
        existing.mainUserChatId = cfg.larkReceiveId.trim()
      }
    } else {
      channels.push({
        id: newChannelId(),
        name: "飞书",
        enabled: true,
        type: "feishu",
        larkAppId: cfg.larkAppId.trim(),
        larkAppSecret: cfg.larkAppSecret.trim(),
        larkAppQuickCreated: cfg.larkAppQuickCreated,
        agentResourceId,
        ...baseModel,
        mainUserEnabled: !!cfg.larkReceiveId?.trim(),
        mainUserChatId: cfg.larkReceiveId?.trim() ?? "",
        workspaceDir: "",
      })
    }
  }

  if (cfg.wechatEnabled && cfg.wechatToken?.trim()) {
    const existing = channels.find((c) => c.type === "wechat")
    if (existing) {
      existing.wechatToken = cfg.wechatToken.trim()
      existing.wechatAccountId = cfg.wechatAccountId?.trim() ?? ""
      existing.enabled = true
      const lastChatId = hooks?.readWechatLastChatId?.() ?? ""
      if (lastChatId && !existing.mainUserChatId) {
        existing.mainUserEnabled = true
        existing.mainUserChatId = lastChatId
      }
    } else {
      const id = newChannelId()
      const lastChatId = hooks?.readWechatLastChatId?.() ?? ""
      channels.push({
        id,
        name: "微信",
        enabled: true,
        type: "wechat",
        wechatToken: cfg.wechatToken.trim(),
        wechatAccountId: cfg.wechatAccountId?.trim() ?? "",
        agentResourceId,
        ...baseModel,
        mainUserEnabled: !!lastChatId,
        mainUserChatId: lastChatId,
        workspaceDir: "",
      })
      hooks?.moveWechatDataDir?.(id)
    }
  }

  // 通道资源重绑：只在确实变化时写回，避免无辜重写把解密失败的空凭据落盘
  let channelsChanged = false
  partial.channels = channels.map((c) => {
    if (!c.agentResourceId || !resources.some((r) => r.id === c.agentResourceId)) {
      if (c.agentResourceId !== agentResourceId) channelsChanged = true
      return { ...c, agentResourceId }
    }
    return c
  })
  if (!channelsChanged && !placeholderIds.size) delete partial.channels

  // 定时任务补默认通道与旧任务模型
  if (!cfg.channelsMigrated && channels.length > 0) {
    const defaultChannelId = channels[0].id
    hooks?.patchScheduledTasks?.((t) => ({
      ...t,
      channelId: t.channelId || defaultChannelId,
      model: t.model ?? (cfg.taskModel?.trim() || undefined),
      modelParams: t.modelParams ?? (cfg.taskModel?.trim() ? cfg.taskModelParams : undefined),
    }))
  }

  // 旧 mainChatIds（workspaceDir → chatId）迁移为 channelId:workspaceDir 键
  if (!cfg.channelsMigrated && channels.length > 0) {
    const oldIds = cfg.mainChatIds ?? {}
    const newIds: Record<string, string> = {}
    for (const [key, chatId] of Object.entries(oldIds)) {
      if (key.startsWith("ch_") && key.includes(":")) {
        newIds[key] = chatId
      } else {
        newIds[`${channels[0].id}:${key}`] = chatId
      }
    }
    partial.mainChatIds = newIds
  }

  partial.channelsMigrated = true

  // 全局工作目录迁移到已绑主用户但通道目录为空的通道
  const globalWs = (cfg.workspaceDir ?? "").trim()
  if (globalWs) {
    const migrated = channels.map((c) =>
      c.mainUserEnabled && !c.workspaceDir?.trim() ? { ...c, workspaceDir: globalWs } : c,
    )
    if (migrated.some((c, i) => c.workspaceDir !== channels[i].workspaceDir)) {
      partial.channels = migrated
    }
  }

  saveConfig(partial)
}

// ── 主会话 chatId（SDK resume）─────────────────────────────

export function mainChatScopeKey(channelId: string, workspaceDir: string): string {
  return `${channelId}:${workspaceDir}`
}

export function getMainChatIdForScope(scope: string): string {
  return (getConfig().mainChatIds ?? {})[scope]?.trim() || ""
}

export function setMainChatIdForScope(scope: string, chatId: string): void {
  const config = getConfig()
  const ids = { ...(config.mainChatIds ?? {}), [scope]: chatId }
  if (!chatId) delete ids[scope]
  saveConfig({ mainChatIds: ids })
}

export type RepoProfileCfg = {
  path: string
  baseBranch: string
  testBranch?: string
  developBranch?: string
  /** 建项时克隆一份副本到项目目录；缺省=克隆。false=不克隆，只把仓库信息记进项目 */
  clone?: boolean
}

function isRemoteRepoPath(p: string): boolean {
  return /^(https?:\/\/|ssh:\/\/|git@)/i.test((p || "").trim())
}

/** 历史 bug 修复：远程地址曾被 path.resolve 拼成本地形态（D:\ws\https:\gitlab...\repo.git），读取时还原 */
function restoreMangledRemote(p: string): string {
  const m = p.match(/(https?|ssh):[\\/]+(.+)$/i)
  if (m) return `${m[1].toLowerCase()}://${m[2].replace(/\\/g, "/")}`
  const gitAt = p.toLowerCase().indexOf("git@")
  if (gitAt >= 0 && /git@[^\\/]+[:\\/].+$/i.test(p.slice(gitAt))) {
    return p.slice(gitAt).replace(/\\/g, "/")
  }
  return p
}

/** 远程地址保持原文（不做本地 resolve）；本地路径 resolve 规范化 */
export function normalizeRepoPath(raw: string): string {
  const t = (raw || "").trim()
  if (!t) return t
  const restored = restoreMangledRemote(t)
  if (isRemoteRepoPath(restored)) return restored
  return path.resolve(restored)
}

/** 去重 key：远程去尾 .git / 斜杠，本地统一小写路径 */
function repoProfileKey(p: string): string {
  const n = normalizeRepoPath(p).toLowerCase()
  if (isRemoteRepoPath(n)) return n.replace(/\.git$/i, "").replace(/[\\/]+$/, "")
  return n
}

export function getRepoProfiles(cfg: AppConfig = getConfig()): RepoProfileCfg[] {
  const profiles = cfg.repoProfiles || []
  if (profiles.length) {
    // 同仓的本地坏形态与还原后的远程地址会得到相同 key：后者优先保留
    const byKey = new Map<string, RepoProfileCfg>()
    for (const p of profiles) {
      if (!p?.path?.trim()) continue
      byKey.set(repoProfileKey(p.path), {
        path: normalizeRepoPath(p.path),
        baseBranch: (p.baseBranch || "main").trim() || "main",
        testBranch: p.testBranch?.trim() || undefined,
        developBranch: p.developBranch?.trim() || undefined,
        ...(p.clone === false ? { clone: false } : {}),
      })
    }
    return [...byKey.values()]
  }
  return (cfg.repoRoots || []).map((r) => ({
    path: normalizeRepoPath(r),
    baseBranch: "main",
  }))
}

export function upsertRepoProfiles(pairs: RepoProfileCfg[]): void {
  const byKey = new Map<string, RepoProfileCfg>()
  for (const p of [...getRepoProfiles(), ...pairs]) {
    if (!p?.path?.trim()) continue
    const key = repoProfileKey(p.path)
    // 调用方没说克隆不克隆（比如飞书里重新添加同一个仓库）就沿用原来的设置，别悄悄改回默认
    const clone = p.clone ?? byKey.get(key)?.clone
    byKey.set(key, {
      path: normalizeRepoPath(p.path),
      baseBranch: (p.baseBranch || "main").trim() || "main",
      testBranch: p.testBranch?.trim() || undefined,
      developBranch: p.developBranch?.trim() || undefined,
      ...(clone === false ? { clone: false } : {}),
    })
  }
  const next = [...byKey.values()]
  saveConfig({ repoProfiles: next, repoRoots: next.map((p) => p.path) })
}

/** 按路径或远程地址找常用仓库里的那一条（写法差一点也认得：大小写、末尾斜杠、.git） */
export function findRepoProfile(repoPath: string): RepoProfileCfg | undefined {
  const key = repoProfileKey(repoPath)
  return getRepoProfiles().find((p) => repoProfileKey(p.path) === key)
}

/**
 * 把还没记过的仓库记进常用仓库（建项时下次直接勾选）。已经记过的原样不动：
 * 它的测试/开发分支是用户配的，这次建项选的基线分支也不该顶掉它的默认值。
 */
export function addRepoProfilesIfMissing(pairs: RepoProfileCfg[]): void {
  const have = new Set(getRepoProfiles().map((p) => repoProfileKey(p.path)))
  const fresh: RepoProfileCfg[] = []
  for (const p of pairs) {
    if (!p?.path?.trim()) continue
    const key = repoProfileKey(p.path)
    if (have.has(key)) continue
    have.add(key)
    fresh.push(p)
  }
  if (fresh.length) upsertRepoProfiles(fresh)
}

export function removeRepoProfile(index1Based: number): RepoProfileCfg | null {
  const list = getRepoProfiles()
  const idx = index1Based - 1
  if (idx < 0 || idx >= list.length) return null
  const [removed] = list.splice(idx, 1)
  saveConfig({
    repoProfiles: list,
    repoRoots: list.map((p) => p.path),
  })
  return removed
}
