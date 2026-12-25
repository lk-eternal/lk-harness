import { contextBridge, ipcRenderer, webUtils } from "electron"
import type { AgentCredentialCheck, AgentResource, MessageChannel, ChannelStatusInfo } from "../src/shared/channel-types"
import type { AppChatEvent, AppChatResult, AppChatSendPayload } from "../src/shared/app-chat-types"
import type { HistoryQuery } from "../src/shared/app-chat-history-page"
import type { PopupMenuEntry } from "../src/shared/popup-menu"
import type { PinPlacement } from "../src/shared/app-chat-pins"
import type { GroupStatePatch, SessionGroupStates, SessionListGroupId } from "../src/shared/session-groups"
import type { BranchListResult, BranchSwitchResult, BranchTarget } from "../src/shared/git-branch"
import type { ProjectNodeGroupDef } from "../src/shared/project-types"
import type { InspectRepoResult, ProjectActionResult, ProjectBindingChoice, ProjectBindResult, ProjectChannelOption, ProjectCreateInput, ProjectCreateResult, ProjectListItem, ProjectRepoOption, ProjectTemplateInfo, ProjectUnbindResult, ProjectView } from "../src/shared/project-app-types"
import type { PreviewBytesResult, PreviewDirResult, PreviewOpenResult, PreviewPathCheck, PreviewRect, PreviewTextResult, PreviewWebNav, PreviewWebOpenTab, PreviewWebState, PreviewZipResult } from "../src/shared/preview-types"
import type { ScheduledTask } from "../src/shared/scheduled-task"
import type { BoundTaskBrief, SessionScheduleItem, SessionTaskTarget } from "../src/shared/session-schedule"
import type { TaskRunLog } from "../src/shared/task-run-log-rules"
import type { CleanupPreviewResult, CleanupRunResult, ManagerListResult, ManagerOpResult } from "../src/shared/managed-sessions"
import type { ChannelImpactClearResult, ChannelImpactPreviewResult, ChannelImpactStopResult } from "../src/shared/channel-model-impact"
import type { MobileServerStatus } from "./mobile-server"
import type { CloseWindowAction } from "../src/shared/close-window"

export type { AgentResource, MessageChannel, ChannelStatusInfo, ScheduledTask, MobileServerStatus }

export interface AppConfig {
  agentResources: AgentResource[]
  channels: MessageChannel[]
  workspaceDir: string
  favoriteWorkspaces?: string[]
  allowOthers: boolean
  autoStart: boolean
  setupComplete: boolean
  httpProxy: string
  httpsProxy: string
  noProxy: string
  closeWindowAction: CloseWindowAction
  theme: "system" | "light" | "dark"
  digitalIdentity: string
  // 旧字段（Setup 向导兼容）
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
  agentMode: "sdk"
  cursorApiKey: string
  gitlabToken?: string
  gitlabHost?: string
  repoRoots?: string[]
  worktreeRoot?: string
  gitPrinciples?: string
}

export interface DaemonStatus {
  running: boolean
  version?: string
  uptime?: number
  agentRunning?: boolean
  agentPid?: number | null
  sessionAgentCount?: number
  queueLength?: number
  hasChatId?: boolean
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

export interface ConfigSaveResult {
  ok: boolean
  needWorkspaceConfirm?: boolean
  oldWorkspaceDir?: string
  newWorkspaceDir?: string
  existingSessions?: { sessionKey: string; chatName?: string }[]
  deferredSetupComplete?: boolean
  workspaceDirChanged?: boolean
}

export type UpdaterCheckResult =
  | { status: "dev"; currentVersion: string; message: string }
  | { status: "error"; currentVersion: string; message: string }
  | { status: "latest"; currentVersion: string; latestVersion: string }
  | {
      status: "available"
      currentVersion: string
      latestVersion: string
      htmlUrl: string
      applyHint: string
      releaseNotes: string
    }
  | {
      status: "ready"
      currentVersion: string
      latestVersion: string
      htmlUrl: string
      applyHint: string
      releaseNotes: string
    }

export interface UpdaterApplyResult {
  ok: boolean
  error?: string
  message?: string
}

export type UpdaterStatusPayload =
  | { kind: "available" }
  /** silent=true：静默更新开着，下载好后不弹窗，退出应用时自动安装 */
  | { kind: "downloaded"; version: string; silent?: boolean; idleRestart?: boolean }
  | { kind: "downloading" }
  /** 下载完了，正在准备安装包（macOS dmg：挂载、拷出、核对版本），要几十秒 */
  | { kind: "preparing" }
  /** 下载中断，正在自动重试/续传；message 是给界面看的提示 */
  | { kind: "retrying"; message: string }

export interface AppModalRequestPayload {
  requestId: string
  title: string
  message: string
  detail?: string
  buttons: string[]
  defaultId?: number
  cancelId?: number
  variant?: "info" | "error" | "warning"
}

export interface SkillTreeNode {
  name: string
  type: "file" | "directory"
  children?: SkillTreeNode[]
}

export interface McpServerEntry {
  name: string
  type: "command" | "url"
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  source: "claw"
  authenticated?: boolean
  enabled?: boolean
  rawConfig?: Record<string, unknown>
}

const api = {
  getAppVersion: (): Promise<string> => ipcRenderer.invoke("updater:current-version"),
  checkAppUpdate: (): Promise<UpdaterCheckResult> => ipcRenderer.invoke("updater:check"),
  applyAppUpdate: (): Promise<UpdaterApplyResult> => ipcRenderer.invoke("updater:apply"),
  onUpdaterProgress: (cb: (percent: number) => void): (() => void) => {
    const handler = (_: unknown, percent: number) => cb(percent)
    ipcRenderer.on("updater:progress", handler)
    return () => ipcRenderer.removeListener("updater:progress", handler)
  },
  onUpdaterError: (cb: (message: string) => void): (() => void) => {
    const handler = (_: unknown, message: string) => cb(message)
    ipcRenderer.on("updater:error", handler)
    return () => ipcRenderer.removeListener("updater:error", handler)
  },
  onUpdaterStatus: (cb: (payload: UpdaterStatusPayload) => void): (() => void) => {
    const handler = (_: unknown, payload: UpdaterStatusPayload) => cb(payload)
    ipcRenderer.on("updater:status", handler)
    return () => ipcRenderer.removeListener("updater:status", handler)
  },
  getConfig: (): Promise<AppConfig> => ipcRenderer.invoke("config:get"),
  saveConfig: (config: Partial<AppConfig>): Promise<ConfigSaveResult> => ipcRenderer.invoke("config:save", config),
  setAutoStart: (enabled: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke("app:set-auto-start", enabled),
  setTheme: (theme: AppConfig["theme"]): Promise<{ ok: boolean }> => ipcRenderer.invoke("app:set-theme", theme),
  applyWorkspaceSwitch: (workspaceDir: string, stopOldSessions: boolean, notifyMain?: boolean): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("config:apply-workspace-switch", workspaceDir, stopOldSessions, notifyMain),
  respondWindowClose: (payload: { action: "minimize" | "trayOnly" | "quit" | "cancel"; remember: boolean }): Promise<void> =>
    ipcRenderer.invoke("window:close-confirm-result", payload),
  selectDirectory: (): Promise<string | null> => ipcRenderer.invoke("dialog:selectDirectory"),
  getToolboxStatus: (): Promise<{ larkCli: { installed: boolean; version?: string; loggedIn?: boolean; userName?: string }; meegle: { installed: boolean; version?: string } }> => ipcRenderer.invoke("toolbox:status"),
  installToolboxTool: (key: "larkCli" | "meegle"): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("toolbox:install", key),
  loginLarkCli: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("toolbox:login-lark"),
  appChatHistory: (sessionKey: string, query?: HistoryQuery): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:history", sessionKey, query),
  appChatSearch: (sessionKey: string, query: string): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:search", sessionKey, query),
  appChatSend: (payload: AppChatSendPayload): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:send", payload),
  appChatClear: (target: { sessionKey?: string; channelId?: string }): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:clear", target),
  appChatDeleteSession: (sessionKey: string): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:delete-session", sessionKey),
  appChatRenameSession: (sessionKey: string, name: string): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:rename-session", sessionKey, name),
  appChatTruncatePlan: (sessionKey: string, anchorId: string, mode: "delete" | "regen"): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:truncate-plan", sessionKey, anchorId, mode),
  appChatTruncateApply: (sessionKey: string, anchorId: string, mode: "delete" | "regen"): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:truncate-apply", sessionKey, anchorId, mode),
  appChatQueueEdit: (sessionKey: string, messageId: string, text: string): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:queue-edit", sessionKey, messageId, text),
  appChatQueueRemove: (sessionKey: string, messageId: string): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:queue-remove", sessionKey, messageId),
  appChatNewTempSession: (channelId: string, dir?: string): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:new-temp-session", channelId, dir),
  appChatSetSessionDir: (sessionKey: string, dir: string): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:set-session-dir", sessionKey, dir),
  appChatUsage: (channelId: string): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:usage", channelId),
  appChatLastActive: (sessionKeys: string[]): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:last-active", sessionKeys),
  /** 拖进输入框的文件 / 文件夹在本机的路径；没有本地路径的（从浏览器拖来的内容等）返回空串 */
  getPathForFile: (file: File): string => {
    try { return webUtils.getPathForFile(file) } catch { return "" }
  },
  appChatSaveImage: (bytes: ArrayBuffer, ext: string): Promise<{ ok: true; path: string } | { ok: false; error: string }> => ipcRenderer.invoke("app-chat:save-image", bytes, ext),
  appChatReadImage: (file: string): Promise<{ ok: true; dataUrl: string } | { ok: false; error: string }> => ipcRenderer.invoke("app-chat:read-image", file),
  appChatCopyImage: (file: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("app-chat:copy-image", file),
  appChatSaveImageAs: (file: string): Promise<{ ok: boolean; canceled?: boolean; error?: string }> => ipcRenderer.invoke("app-chat:save-image-as", file),
  appChatOpenFile: (file: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("app-chat:open-file", file),
  appChatShowInFolder: (file: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("app-chat:show-in-folder", file),
  /** 在鼠标位置弹一个原生右键菜单；返回点中的项的 id，点了菜单外面 / 按 Esc 返回 null */
  popupMenu: (entries: PopupMenuEntry[]): Promise<string | null> => ipcRenderer.invoke("ui:popup-menu", entries),
  previewFileOpen: (sessionKey: string, file: string): Promise<PreviewOpenResult> => ipcRenderer.invoke("preview:file-open", sessionKey, file),
  previewFileText: (token: string): Promise<PreviewTextResult> => ipcRenderer.invoke("preview:file-text", token),
  previewFileBytes: (token: string): Promise<PreviewBytesResult> => ipcRenderer.invoke("preview:file-bytes", token),
  previewFileZip: (token: string): Promise<PreviewZipResult> => ipcRenderer.invoke("preview:file-zip", token),
  previewFileCheck: (sessionKey: string, paths: string[]): Promise<(PreviewPathCheck | null)[]> => ipcRenderer.invoke("preview:file-check", sessionKey, paths),
  previewDirList: (sessionKey: string, dir: string): Promise<PreviewDirResult> => ipcRenderer.invoke("preview:dir-list", sessionKey, dir),
  previewWebOpen: (tabId: string, url: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("preview-web:open", tabId, url),
  previewWebNav: (tabId: string, action: PreviewWebNav): Promise<{ ok: boolean }> => ipcRenderer.invoke("preview-web:nav", tabId, action),
  previewWebBounds: (tabId: string | null, rect: PreviewRect | null): void => ipcRenderer.send("preview-web:bounds", tabId, rect),
  previewWebClose: (tabId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("preview-web:close", tabId),
  previewWebSnapshot: (tabId: string): Promise<{ ok: true; dataUrl: string } | { ok: false }> => ipcRenderer.invoke("preview-web:snapshot", tabId),
  previewWebClearData: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("preview-web:clear-data"),
  previewOpenExternalUrl: (url: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("preview:open-external-url", url),
  onPreviewWebState: (cb: (state: PreviewWebState) => void) => {
    const handler = (_: unknown, state: PreviewWebState) => cb(state)
    ipcRenderer.on("preview-web:state", handler)
    return () => ipcRenderer.removeListener("preview-web:state", handler)
  },
  onPreviewWebOpenTab: (cb: (payload: PreviewWebOpenTab) => void) => {
    const handler = (_: unknown, payload: PreviewWebOpenTab) => cb(payload)
    ipcRenderer.on("preview-web:open-tab", handler)
    return () => ipcRenderer.removeListener("preview-web:open-tab", handler)
  },
  appChatTitles: (): Promise<Record<string, string>> => ipcRenderer.invoke("app-chat:get-titles"),
  onAppChatTitles: (cb: (titles: Record<string, string>) => void) => {
    const handler = (_: unknown, titles: Record<string, string>) => cb(titles)
    ipcRenderer.on("app-chat:titles", handler)
    return () => ipcRenderer.removeListener("app-chat:titles", handler)
  },
  appChatPins: (): Promise<string[]> => ipcRenderer.invoke("app-chat:get-pins"),
  appChatSetPinned: (sessionKey: string, pinned: boolean): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:set-pinned", sessionKey, pinned),
  appChatMovePin: (sessionKey: string, targetKey: string, placement: PinPlacement): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:move-pin", sessionKey, targetKey, placement),
  onAppChatPins: (cb: (pins: string[]) => void) => {
    const handler = (_: unknown, pins: string[]) => cb(pins)
    ipcRenderer.on("app-chat:pins", handler)
    return () => ipcRenderer.removeListener("app-chat:pins", handler)
  },
  appChatSessionGroups: (): Promise<SessionGroupStates> => ipcRenderer.invoke("app-chat:get-session-groups"),
  appChatSetSessionGroup: (group: SessionListGroupId, patch: GroupStatePatch): Promise<AppChatResult> => ipcRenderer.invoke("app-chat:set-session-group", group, patch),
  onAppChatSessionGroups: (cb: (states: SessionGroupStates) => void) => {
    const handler = (_: unknown, states: SessionGroupStates) => cb(states)
    ipcRenderer.on("app-chat:session-groups", handler)
    return () => ipcRenderer.removeListener("app-chat:session-groups", handler)
  },
  /** 会话工作目录的分支列表（现读 git）；项目会话、没选目录的会话返回原因 */
  appChatListBranches: (sessionKey: string): Promise<BranchListResult> => ipcRenderer.invoke("app-chat:list-branches", sessionKey),
  appChatSwitchBranch: (sessionKey: string, target: BranchTarget): Promise<BranchSwitchResult> => ipcRenderer.invoke("app-chat:switch-branch", sessionKey, target),
  /** 分支被切换了（手机端切的也会推）：重新读会话列表上的分支 */
  onAppChatBranchChanged: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on("app-chat:branch-changed", handler)
    return () => ipcRenderer.removeListener("app-chat:branch-changed", handler)
  },
  onAppChatEvent: (cb: (event: AppChatEvent) => void) => {
    const handler = (_: unknown, event: AppChatEvent) => cb(event)
    ipcRenderer.on("app-chat:event", handler)
    return () => ipcRenderer.removeListener("app-chat:event", handler)
  },
  /** 对话页告诉主进程用户正看着哪个会话（不在对话页传 null）；主进程据此决定要不要弹「回复完成」通知 */
  appChatViewing: (sessionKey: string | null): void => ipcRenderer.send("app-chat:viewing", sessionKey),
  /** 点了「回复完成」通知：主进程已把窗口唤到前台，界面要切到这个会话 */
  onAppChatOpenSession: (cb: (sessionKey: string) => void) => {
    const handler = (_: unknown, sessionKey: string) => cb(sessionKey)
    ipcRenderer.on("app-chat:open-session", handler)
    return () => ipcRenderer.removeListener("app-chat:open-session", handler)
  },
  mobileStatus: (): Promise<MobileServerStatus> => ipcRenderer.invoke("mobile:status"),
  mobileUpdate: (patch: { enabled?: boolean; port?: number; publicUrl?: string }): Promise<MobileServerStatus> => ipcRenderer.invoke("mobile:update", patch),
  mobileResetToken: (): Promise<MobileServerStatus> => ipcRenderer.invoke("mobile:reset-token"),
  startDaemon: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("daemon:start"),
  stopAgent: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("agent:stop"),
  getSessionAgents: (): Promise<{ sessionKey: string; pid: number; startedAt: number; chatType: string; lastActivityAt: number; chatName?: string; workspaceDir?: string; source?: "sdk" | "llm" | "agy"; model?: string; modelParams?: string; resourceId?: string }[]> =>
    ipcRenderer.invoke("agent:sessions"),
  getSessionDiagnostics: (sessionKey: string): Promise<{ running: boolean; resumeAgentId?: string; resumeUpdatedAt?: number; lastRun?: { status: string; endedAt: number; durationMs?: number; error?: string }; lastReplyAt: number | null }> =>
    ipcRenderer.invoke("diagnostics:session", sessionKey),
  exportDiagnostics: (): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke("diagnostics:export"),
  stopSessionAgent: (sessionKey: string, clearQueue?: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke("agent:stop-session", sessionKey, clearQueue),
  sendQueuedNow: (sessionKey: string): Promise<{ ok: boolean; error?: string; via?: "soft" | "launching" | "relaunch" | "hard" }> => ipcRenderer.invoke("agent:send-queued-now", sessionKey),
  endStandby: (sessionKey: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("agent:end-standby", sessionKey),
  setSessionModel: (sessionKey: string, model: string, modelParams?: string, resourceId?: string): Promise<{ ok: boolean; deferred?: boolean; error?: string }> =>
    ipcRenderer.invoke("session:set-model", sessionKey, model, modelParams, resourceId),
  setSessionThinking: (sessionKey: string, level: string): Promise<{ ok: boolean; deferred?: boolean; error?: string }> =>
    ipcRenderer.invoke("session:set-thinking", sessionKey, level),
  listSessionTabs: (): Promise<{ ok: boolean; chatId?: string; activeKey?: string; tabs: { sessionKey: string; label: string; kind: "main" | "project" | "dir" | "temp" | "other"; running: boolean; current: boolean; removable?: boolean; model?: string; modelParams?: string; resourceId?: string; thinkingLevel?: string }[]; error?: string }> =>
    ipcRenderer.invoke("session:list-tabs"),
  listDashboardTree: (): Promise<{
    ok: boolean
    channels: {
      channelId: string
      name: string
      mainUserChatId?: string
      mainTabs: { sessionKey: string; label: string; kind: "main" | "project" | "dir" | "temp" | "other"; running: boolean; current: boolean; removable?: boolean; archived?: boolean; boundDir?: string; model?: string; modelParams?: string; resourceId?: string; thinkingLevel?: string; activatable?: boolean }[]
      activeKey?: string
    }[]
    running: { sessionKey: string; pid: number; startedAt: number; chatType: string; lastActivityAt: number; chatName?: string; workspaceDir?: string; source?: "sdk" | "llm" | "agy"; model?: string; modelParams?: string; resourceId?: string }[]
    error?: string
  }> => ipcRenderer.invoke("session:dashboard-tree"),
  getSessionModels: (sessionKeys: string[]): Promise<Record<string, { model?: string; modelParams?: string; resourceId?: string; branch?: string; thinkingLevel?: string }>> =>
    ipcRenderer.invoke("session:models", sessionKeys),
  getSessionUsage: (sessionKeys: string[]): Promise<Record<string, import("../src/shared/session-usage").SessionUsageInfo>> =>
    ipcRenderer.invoke("session:usage", sessionKeys),
  addChannelFavoriteWorkspace: (channelId: string, dir: string): Promise<{ ok: boolean; favoriteWorkspaces?: string[]; error?: string }> =>
    ipcRenderer.invoke("channel:add-favorite-workspace", channelId, dir),
  switchSession: (sessionKey: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("session:switch", sessionKey),
  deleteSession: (sessionKey: string): Promise<{ ok: boolean; error?: string; label?: string }> =>
    ipcRenderer.invoke("session:delete", sessionKey),
  listManagedSessions: (): Promise<ManagerListResult> => ipcRenderer.invoke("session-manager:list"),
  restoreSessionDefault: (sessionKey: string): Promise<ManagerOpResult> => ipcRenderer.invoke("session-manager:restore-default", sessionKey),
  resetManagedSession: (sessionKey: string): Promise<ManagerOpResult> => ipcRenderer.invoke("session-manager:reset", sessionKey),
  deleteManagedSession: (sessionKey: string): Promise<ManagerOpResult> => ipcRenderer.invoke("session-manager:delete", sessionKey),
  previewSessionCleanup: (opts: { olderThanDays?: number; channelId?: string }): Promise<CleanupPreviewResult> =>
    ipcRenderer.invoke("session-manager:cleanup-preview", opts),
  runSessionCleanup: (opts: { olderThanDays?: number; channelId?: string; sessionKeys: string[] }): Promise<CleanupRunResult> =>
    ipcRenderer.invoke("session-manager:cleanup-run", opts),
  previewChannelModelImpact: (channelId: string, draft: unknown): Promise<ChannelImpactPreviewResult> =>
    ipcRenderer.invoke("session-manager:channel-impact-preview", channelId, draft),
  clearOthersModelOverrides: (channelId: string): Promise<ChannelImpactClearResult> =>
    ipcRenderer.invoke("session-manager:channel-impact-clear", channelId),
  stopOthersFollowingDefault: (channelId: string): Promise<ChannelImpactStopResult> =>
    ipcRenderer.invoke("session-manager:channel-impact-stop", channelId),
  listProjects: (): Promise<ProjectListItem[]> => ipcRenderer.invoke("project:list"),
  /** 给了 channelId（应用内项目栏）只能删归这个通道的项目；设置页不传 */
  deleteProject: (projectId: string, channelId?: string): Promise<{ ok: boolean; name?: string; error?: string }> =>
    ipcRenderer.invoke("project:delete", projectId, channelId),
  /** 归档 / 取消归档；channelId 的含义同 deleteProject */
  setProjectArchived: (projectId: string, archived: boolean, channelId?: string): Promise<{ ok: boolean; name?: string; error?: string }> =>
    ipcRenderer.invoke("project:set-archived", projectId, archived, channelId),
  updateProject: (patch: {
    id: string; name?: string; goal?: string; storyUrl?: string; relatedDocs?: string; productDocUrl?: string; techDocUrl?: string
    groupId?: string; groupIds?: string[]; metadata?: Record<string, string>
  }): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("project:update", patch),
  listProjectTemplates: (): Promise<ProjectTemplateInfo[]> => ipcRenderer.invoke("project:templates"),
  getProjectsRootDir: (): Promise<string> => ipcRenderer.invoke("project:root-dir"),
  listProjectRepoOptions: (): Promise<ProjectRepoOption[]> => ipcRenderer.invoke("project:repo-options"),
  inspectProjectRepo: (repoPath: string): Promise<InspectRepoResult> => ipcRenderer.invoke("project:inspect-repo", repoPath),
  createProjectInApp: (channelId: string, input: ProjectCreateInput): Promise<ProjectCreateResult> =>
    ipcRenderer.invoke("project:create-in-app", channelId, input),
  /** 项目能接入的消息通道和各自能用的方式；建项对话框传它所在的应用内通道，设置页不传 */
  listProjectChannelOptions: (channelId?: string): Promise<ProjectChannelOption[]> =>
    ipcRenderer.invoke("project:channel-options", channelId),
  bindProject: (projectId: string, choices: ProjectBindingChoice[]): Promise<ProjectBindResult> =>
    ipcRenderer.invoke("project:bind", projectId, choices),
  unbindProject: (projectId: string, choice: ProjectBindingChoice): Promise<ProjectUnbindResult> =>
    ipcRenderer.invoke("project:unbind", projectId, choice),
  getProjectView: (projectId: string, channelId: string): Promise<ProjectView | null> =>
    ipcRenderer.invoke("project:view", projectId, channelId),
  runProjectStep: (channelId: string, projectId: string, nodeId: string): Promise<ProjectActionResult> =>
    ipcRenderer.invoke("project:run-step", channelId, projectId, nodeId),
  listQuickModels: (): Promise<{ ok: boolean; models: { model: string; modelParams?: string; label?: string; resourceId?: string }[] }> =>
    ipcRenderer.invoke("session:list-quick-models"),
  forgetQuickModel: (model: string, modelParams?: string, resourceId?: string): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("session:forget-quick-model", model, modelParams, resourceId),
  stopAllSessionAgents: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("agent:stop-all-sessions"),
  onSessionAgents: (cb: (list: { sessionKey: string; pid: number; startedAt: number; chatType: string; lastActivityAt: number; chatName?: string; workspaceDir?: string; source?: "sdk" | "llm" | "agy"; model?: string; modelParams?: string; resourceId?: string }[]) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, list: Parameters<typeof cb>[0]) => cb(list)
    ipcRenderer.on("agent:sessions", handler)
    return () => { ipcRenderer.removeListener("agent:sessions", handler) }
  },
  stopDaemon: (): Promise<void> => ipcRenderer.invoke("daemon:stop"),
  getDaemonStatus: (): Promise<DaemonStatus> => ipcRenderer.invoke("daemon:status"),
  getLogBuffer: (): Promise<string[]> => ipcRenderer.invoke("daemon:get-log-buffer"),
  getQueueMessages: (): Promise<{ index: number; fileId: string; preview: string; status?: "pending" | "processing"; sessionKey?: string; chatType?: string; timestamp?: number; senderOpenId?: string; sessionLabel?: string; channelName?: string; audience?: "main" | "others" }[]> => ipcRenderer.invoke("daemon:queue"),
  deleteQueueMessage: (fileId: string): Promise<boolean> => ipcRenderer.invoke("daemon:queue-delete", fileId),
  clearQueueMessages: (): Promise<number> => ipcRenderer.invoke("daemon:queue-clear"),
  listModels: (): Promise<{ ok: boolean; models: { id: string; label: string; current: boolean }[]; error?: string }> => ipcRenderer.invoke("models:list"),
  checkSdkApiKey: (apiKey: string): Promise<{ ok: boolean; email?: string; error?: string }> => ipcRenderer.invoke("sdk:check-api-key", apiKey),
  verifyLlmResource: (resource: AgentResource): Promise<AgentCredentialCheck> => ipcRenderer.invoke("llm:verify-resource", resource),
  installAgentCli: (resource: AgentResource): Promise<{ ok: boolean; version?: string; error?: string }> => ipcRenderer.invoke("agent:install-cli", resource),
  loginAgentCli: (resource: AgentResource): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("agent:login-cli", resource),
  cancelAgentLogin: (resource: AgentResource): Promise<void> => ipcRenderer.invoke("agent:login-cancel", resource),
  onAgentLoginUrl: (cb: (url: string) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, url: string) => cb(url)
    ipcRenderer.on("agent:login-url", handler)
    return () => { ipcRenderer.removeListener("agent:login-url", handler) }
  },
  listLlmModels: (resource: AgentResource, currentModel?: string, currentParams?: string): Promise<{ ok: boolean; models: { id: string; label: string; current?: boolean; thinkingLevels?: string[] }[]; error?: string }> => ipcRenderer.invoke("llm:list-models", resource, currentModel, currentParams),
  listSdkModels: (apiKey: string, currentModel?: string, currentParams?: string): Promise<{ ok: boolean; models: { id: string; label: string; params: string; current: boolean }[]; error?: string }> => ipcRenderer.invoke("sdk:list-models", apiKey, currentModel, currentParams),
  getScheduledTasks: (): Promise<ScheduledTask[]> => ipcRenderer.invoke("scheduled-tasks:get"),
  saveScheduledTasks: (tasks: ScheduledTask[]): Promise<{ ok: boolean }> => ipcRenderer.invoke("scheduled-tasks:save", tasks),
  validateCron: (expression: string): Promise<boolean> => ipcRenderer.invoke("scheduled-tasks:validate-cron", expression),
  previewCronNextRuns: (expression: string): Promise<{ ok: true; runs: string[] } | { ok: false; error: string }> =>
    ipcRenderer.invoke("scheduled-tasks:preview-cron", expression),
  triggerScheduledTask: (taskId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("scheduled-tasks:trigger", taskId),
  cancelAiScheduledTask: (taskId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("scheduled-tasks:cancel-ai", taskId),
  getScheduledTaskStatus: (): Promise<Record<string, { running: boolean; pid?: number; startedAt?: number }>> =>
    ipcRenderer.invoke("scheduled-tasks:get-status"),
  getScheduledTaskRuns: (): Promise<TaskRunLog> =>
    ipcRenderer.invoke("scheduled-tasks:get-runs"),
  getSessionSchedules: (sessionKey: string): Promise<SessionScheduleItem[]> =>
    ipcRenderer.invoke("scheduled-tasks:for-session", sessionKey),
  deleteScheduledTask: (taskId: string): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke("scheduled-tasks:delete", taskId),
  listTasksBoundToDelete: (target: SessionTaskTarget): Promise<BoundTaskBrief[]> =>
    ipcRenderer.invoke("scheduled-tasks:bound-to-delete", target),

  // ── 项目流程组 ──────────────────────────────────────
  getProjectNodeGroups: (): Promise<(Omit<ProjectNodeGroupDef, "nodes"> & { nodes: (ProjectNodeGroupDef["nodes"][number] & { defaultPrompt?: string })[] })[]> =>
    ipcRenderer.invoke("project-node-groups:get"),
  saveProjectNodeGroups: (groups: ProjectNodeGroupDef[]): Promise<{ ok: boolean }> =>
    ipcRenderer.invoke("project-node-groups:save", groups),
  getProjectNodeGroupUsage: (): Promise<Record<string, number>> =>
    ipcRenderer.invoke("project-node-groups:usage"),
  exportProjectNodeGroup: (groupId: string): Promise<{ ok: boolean; path?: string; error?: string }> =>
    ipcRenderer.invoke("project-node-groups:export", groupId),
  importProjectNodeGroup: (): Promise<{ ok: boolean; group?: ProjectNodeGroupDef; error?: string }> =>
    ipcRenderer.invoke("project-node-groups:import"),

  exportConfig: (sections?: string[]): Promise<{ ok: boolean; path?: string; error?: string }> => ipcRenderer.invoke("config:export", sections),
  pickImportConfigFile: (): Promise<{ ok: boolean; filePath?: string; sections?: string[]; items?: { id: string; label: string; count: number }[]; error?: string }> => ipcRenderer.invoke("config:pick-import-file"),
  getLocalConfigSectionStats: (): Promise<{ id: string; label: string; count: number }[]> => ipcRenderer.invoke("config:local-section-stats"),
  importConfig: (filePath: string, sections?: string[]): Promise<{ ok: boolean; error?: string; warnings?: string[] }> => ipcRenderer.invoke("config:import", filePath, sections),
  flowHub: {
    getCatalog: (force?: boolean): Promise<{ ok: true; catalog: import("../src/shared/flow-hub-types").FlowHubCatalog } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:get-catalog", force),
    listNodes: (): Promise<{ ok: true; nodes: import("../src/shared/flow-hub-types").FlowHubBrowsableNode[] } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:list-nodes"),
    getSyncStatus: (kind: "group" | "node", hubId: string, contentHash: string): Promise<import("../src/shared/flow-hub-types").FlowHubSyncStatus> =>
      ipcRenderer.invoke("flow-hub:get-sync-status", { kind, hubId, contentHash }),
    importGroup: (hubId: string): Promise<{ ok: true; group: unknown } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:import-group", hubId),
    importNode: (hubId: string, targetGroupId: string, opts?: { groupHubId?: string; nodeLocalId?: string }): Promise<{ ok: true; node: unknown } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:import-node", { hubId, targetGroupId, ...opts }),
    uploadGroup: (groupId: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:upload-group", groupId),
    uploadNode: (groupId: string, nodeId: string): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:upload-node", { groupId, nodeId }),
    syncGroup: (hubId: string, mode: "overwrite" | "keep"): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:sync-group", { hubId, mode }),
    syncNode: (hubId: string, targetGroupId: string, mode: "overwrite" | "keep", opts?: { groupHubId?: string; nodeLocalId?: string }): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:sync-node", { hubId, targetGroupId, mode, ...opts }),
    preview: (kind: "group" | "node", hubId: string, nodeLocalId?: string): Promise<{ ok: true; name: string; prompt?: string } | { ok: false; error: string }> =>
      ipcRenderer.invoke("flow-hub:preview", { kind, hubId, nodeLocalId }),
  },
  onScheduledTaskStatus: (cb: (statuses: Record<string, { running: boolean; pid?: number; startedAt?: number }>) => void) => {
    const handler = (_: unknown, statuses: Record<string, { running: boolean; pid?: number; startedAt?: number }>) => cb(statuses)
    ipcRenderer.on("scheduled-tasks:status", handler)
    return () => ipcRenderer.removeListener("scheduled-tasks:status", handler)
  },
  getMcpServers: (): Promise<McpServerEntry[]> => ipcRenderer.invoke("mcp:list-all"),
  saveMcpServer: (name: string, entry: Record<string, unknown>): Promise<{ ok: boolean }> => ipcRenderer.invoke("mcp:save", name, entry),
  deleteMcpServer: (name: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("mcp:delete", name),
  loginMcp: (name: string): Promise<{ ok: boolean; output: string }> => ipcRenderer.invoke("mcp:login", name),
  cancelMcpLogin: (name: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("mcp:login-cancel", name),
  logoutMcp: (name: string): Promise<{ ok: boolean; output: string }> => ipcRenderer.invoke("mcp:logout", name),
  toggleMcp: (name: string, enabled: boolean): Promise<{ ok: boolean; output: string }> => ipcRenderer.invoke("mcp:toggle", name, enabled),
  getMcpEnabledMap: (force?: boolean): Promise<Record<string, boolean>> => ipcRenderer.invoke("mcp:enabled-map", force),
  getMcpStatusMap: (force?: boolean): Promise<Record<string, string>> => ipcRenderer.invoke("mcp:status-map", force),
  getMcpTools: (name: string, force?: boolean): Promise<{ ok: boolean; tools: { name: string; description?: string; params?: { name: string; type?: string; description?: string; required?: boolean }[] }[]; error?: string; authRequired?: boolean }> => ipcRenderer.invoke("mcp:tools", name, force),
  getBuiltinMcpManifest: (): Promise<{ key: string; title: string; scope: string; tools: { name: string; description: string }[] }[]> => ipcRenderer.invoke("mcp:builtin-manifest"),
  getHarnessRules: (): Promise<{ id: string; name: string; content: string; enabled: boolean; scope?: import("../src/shared/harness-rule-store.js").RuleScope }[]> => ipcRenderer.invoke("harness-rules:list"),
  saveHarnessRule: (id: string | null, name: string, content: string, enabled?: boolean, scope?: import("../src/shared/harness-rule-store.js").RuleScope): Promise<{ ok: boolean; rule?: { id: string; name: string; content: string; enabled: boolean } }> => ipcRenderer.invoke("harness-rules:save", id, name, content, enabled, scope),
  deleteHarnessRule: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("harness-rules:delete", id),
  getClawRules: (): Promise<{ id: string; name: string; content: string; enabled: boolean }[]> => ipcRenderer.invoke("claw-rules:list"),
  saveClawRule: (id: string | null, name: string, content: string, enabled?: boolean): Promise<{ ok: boolean; rule?: { id: string; name: string; content: string; enabled: boolean } }> => ipcRenderer.invoke("claw-rules:save", id, name, content, enabled),
  deleteClawRule: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("claw-rules:delete", id),
  getSkillRoots: (): Promise<{ id: string; label: string; path: string; skillCount: number }[]> => ipcRenderer.invoke("skills:roots"),
  getSkillOptions: (): Promise<{ name: string; description: string; rootDir: string }[]> => ipcRenderer.invoke("skills:options"),
  getSkills: (rootId: string): Promise<{ rootId: string; skillPath: string; name: string; content: string }[]> => ipcRenderer.invoke("skills:list", rootId),
  getSkillTree: (rootId: string): Promise<SkillTreeNode[]> => ipcRenderer.invoke("skills:tree", rootId),
  readSkillFile: (rootId: string, skillPath: string, relativePath: string): Promise<{ ok: boolean; content?: string; error?: string }> => ipcRenderer.invoke("skills:read-file", rootId, skillPath, relativePath),
  saveSkillFile: (rootId: string, skillPath: string, relativePath: string, content: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("skills:save-file", rootId, skillPath, relativePath, content),
  deleteSkillFile: (rootId: string, skillPath: string, relativePath: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("skills:delete-file", rootId, skillPath, relativePath),
  createSkillDir: (rootId: string, skillPath: string, relativePath: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("skills:create-dir", rootId, skillPath, relativePath),
  saveSkill: (rootId: string, skillPath: string, content: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("skills:save", rootId, skillPath, content),
  renameSkill: (rootId: string, oldPath: string, newPath: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("skills:rename", rootId, oldPath, newPath),
  deleteSkill: (rootId: string, skillPath: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("skills:delete", rootId, skillPath),
  getSkillLinkTarget: (rootId: string, skillPath: string): Promise<string | null> => ipcRenderer.invoke("skills:link-target", rootId, skillPath),
  revealSkillPath: (rootId: string, skillPath: string, relativePath: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("skills:reveal", rootId, skillPath, relativePath),
  onMcpLoginComplete: (cb: (data: { serverName: string; ok: boolean }) => void) => {
    const handler = (_: unknown, data: { serverName: string; ok: boolean }) => cb(data)
    ipcRenderer.on("mcp:login-complete", handler)
    return () => ipcRenderer.removeListener("mcp:login-complete", handler)
  },
  startTempConnection: (appId: string, appSecret: string): Promise<{ ok: boolean; chatId?: string; error?: string }> =>
    ipcRenderer.invoke("temp-conn:start", appId, appSecret),
  stopTempConnection: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("temp-conn:stop"),
  testBind: (channelId?: string): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("bind:test", channelId),
  testWechat: (): Promise<{ ok: boolean; error?: string }> => ipcRenderer.invoke("bind:test-wechat"),
  startChannelBind: (channelId: string): Promise<{ ok: boolean; chatId?: string; error?: string }> =>
    ipcRenderer.invoke("channel:bind-start", channelId),
  cancelChannelBind: (channelId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("channel:bind-cancel", channelId),
  unbindChannel: (channelId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke("channel:unbind", channelId),
  onBindResult: (cb: (data: { ok: boolean; value: string; channelId?: string }) => void) => {
    const handler = (_: unknown, data: { ok: boolean; value: string; channelId?: string }) => cb(data)
    ipcRenderer.on("bind:result", handler)
    return () => ipcRenderer.removeListener("bind:result", handler)
  },
  onDaemonStatus: (cb: (status: DaemonStatus) => void) => {
    const handler = (_: unknown, status: DaemonStatus) => cb(status)
    ipcRenderer.on("daemon:status-update", handler)
    return () => ipcRenderer.removeListener("daemon:status-update", handler)
  },
  onDaemonLog: (cb: (line: string) => void) => {
    const handler = (_: unknown, line: string) => cb(line)
    ipcRenderer.on("daemon:log", handler)
    return () => ipcRenderer.removeListener("daemon:log", handler)
  },
  fetchFeishuAppInfo: (appId: string, appSecret: string): Promise<{ ok: boolean; name?: string; openId?: string; error?: string }> =>
    ipcRenderer.invoke("feishu:app-info", appId, appSecret),
  feishuRegisterApp: (preset?: { name?: string; desc?: string }): Promise<{ ok: boolean; appId?: string; appSecret?: string; error?: string }> =>
    ipcRenderer.invoke("feishu:register-app", preset),
  feishuRegisterAppCancel: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("feishu:register-app-cancel"),
  onFeishuSetupQrCode: (cb: (url: string) => void) => {
    const handler = (_: unknown, url: string) => cb(url)
    ipcRenderer.on("feishu:setup-qrcode", handler)
    return () => ipcRenderer.removeListener("feishu:setup-qrcode", handler)
  },
  onFeishuSetupStatus: (cb: (status: string) => void) => {
    const handler = (_: unknown, status: string) => cb(status)
    ipcRenderer.on("feishu:setup-status", handler)
    return () => ipcRenderer.removeListener("feishu:setup-status", handler)
  },
  wechatQrLogin: (): Promise<{ ok: boolean; botToken?: string; accountId?: string; baseUrl?: string; error?: string }> =>
    ipcRenderer.invoke("wechat:qr-login"),
  wechatQrLoginCancel: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("wechat:qr-login-cancel"),
  wechatWaitFirstMessage: (token: string, accountId: string, channelId?: string): Promise<{ ok: boolean; chatId?: string; error?: string }> =>
    ipcRenderer.invoke("wechat:wait-first-message", token, accountId, channelId),
  wechatCancelWaitMessage: (): Promise<{ ok: boolean }> => ipcRenderer.invoke("wechat:cancel-wait-message"),
  onWechatSetupQrCode: (cb: (url: string) => void) => {
    const handler = (_: unknown, url: string) => cb(url)
    ipcRenderer.on("wechat:setup-qrcode", handler)
    return () => ipcRenderer.removeListener("wechat:setup-qrcode", handler)
  },
  onWechatSetupStatus: (cb: (status: string) => void) => {
    const handler = (_: unknown, status: string) => cb(status)
    ipcRenderer.on("wechat:setup-status", handler)
    return () => ipcRenderer.removeListener("wechat:setup-status", handler)
  },
  onWechatStatus: (cb: (status: string, channelId?: string) => void) => {
    const handler = (_: unknown, status: string, channelId?: string) => cb(status, channelId)
    ipcRenderer.on("wechat:status", handler)
    return () => ipcRenderer.removeListener("wechat:status", handler)
  },
  onWechatQrCode: (cb: (dataUrl: string, channelId?: string) => void) => {
    const handler = (_: unknown, dataUrl: string, channelId?: string) => cb(dataUrl, channelId)
    ipcRenderer.on("wechat:qrcode", handler)
    return () => ipcRenderer.removeListener("wechat:qrcode", handler)
  },
  onWindowCloseConfirm: (cb: () => void) => {
    const handler = () => cb()
    ipcRenderer.on("window:close-confirm", handler)
    return () => ipcRenderer.removeListener("window:close-confirm", handler)
  },
  /** 关窗行为在设置页之外被改（关窗弹窗选不再提醒、配置导入）时通知设置页同步单选状态 */
  onCloseWindowActionChange: (cb: (action: CloseWindowAction) => void) => {
    const handler = (_: unknown, action: CloseWindowAction) => cb(action)
    ipcRenderer.on("config:close-window-action", handler)
    return () => ipcRenderer.removeListener("config:close-window-action", handler)
  },
  onAppModalRequest: (cb: (payload: AppModalRequestPayload) => void) => {
    const handler = (_: unknown, payload: AppModalRequestPayload) => cb(payload)
    ipcRenderer.on("app:modal-request", handler)
    return () => ipcRenderer.removeListener("app:modal-request", handler)
  },
  respondAppModal: (requestId: string, response: number): Promise<void> =>
    ipcRenderer.invoke("app:modal-result", { requestId, response }),

  /** 运行所在的系统（process.platform）：界面据此决定标题栏用自绘按钮还是系统的红绿灯 */
  platform: process.platform as string,
  windowMinimize: (): Promise<void> => ipcRenderer.invoke("window:minimize"),
  windowMaximize: (): Promise<void> => ipcRenderer.invoke("window:maximize"),
  windowClose: (): Promise<void> => ipcRenderer.invoke("window:close"),
  windowIsMaximized: (): Promise<boolean> => ipcRenderer.invoke("window:is-maximized"),
  onWindowMaximizedChange: (cb: (maximized: boolean) => void) => {
    const handler = (_: unknown, maximized: boolean) => cb(maximized)
    ipcRenderer.on("window:maximized-change", handler)
    return () => ipcRenderer.removeListener("window:maximized-change", handler)
  },
  windowIsFullScreen: (): Promise<boolean> => ipcRenderer.invoke("window:is-fullscreen"),
  onWindowFullScreenChange: (cb: (fullScreen: boolean) => void) => {
    const handler = (_: unknown, fullScreen: boolean) => cb(fullScreen)
    ipcRenderer.on("window:fullscreen-change", handler)
    return () => ipcRenderer.removeListener("window:fullscreen-change", handler)
  },

}

contextBridge.exposeInMainWorld("electronAPI", api)

export type ElectronAPI = typeof api
