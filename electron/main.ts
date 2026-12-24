import { app, BrowserWindow, ipcMain, dialog, shell, screen, nativeTheme } from "electron"
import * as path from "node:path"
import * as fs from "node:fs"
import * as os from "node:os"
import { getConfig, saveConfig, migrateSecretsToSafeStorage, scrubUndecryptableSecretsInStore, reportSecretDecryptFailuresIfNeeded, getAgentResource } from "./config-store"
import type { AppConfig } from "./config-store"
import { getAgentEngine } from "./agent-engine/factory"
import type { AgentResource } from "../src/shared/channel-types"
import { getBuiltinMcpManifest } from "../src/shared/builtin-mcp-manifest.js"
import {
  startDaemon,
  stopDaemon,
  getDaemonStatus,
  getQueueMessages,
  deleteQueueMessage,
  clearMessageQueue,
  applyProxyEnv,
  bootstrapProxyEnv,
  initDaemonManager,
  shutdownDaemonManager,
  saveAppConfigFromRenderer,
  noteGlobalSdkError,
} from "./daemon-manager"
import { warmModelsDevCatalog } from "./llm-model-catalog.js"
import {
  getMcpServerList,
  saveMcpServer,
  deleteMcpServer,
  loginMcpServer,
  cancelMcpLogin,
  logoutMcpServer,
  toggleMcpServer,
  getMcpEnabledMap,
  getMcpServerTools,
  getMcpStatusMap,
  warmupMcpCache,
} from "./mcp-manager"
import {
  listSkillRoots,
  listSkills,
  listSkillTree,
  resolveSkillDir,
  resolveSkillFile,
  resolveRootAbs,
  deleteSkill,
  deleteSkillEntry,
  revealSkillPath,
} from "./skill-store"
import { listSkillOptions } from "./skill-catalog"
import { linkTargetOf } from "../src/shared/safe-remove.js"
import {
  listHarnessRules,
  saveHarnessRule,
  deleteHarnessRule,
  migrateLegacyRulesOnce,
} from "./harness-rule-store"
import { initTray, destroyTray } from "./tray"
import { initAppUpdater } from "./updater"
import { initToolbox } from "./toolbox"
import { initShellPath } from "./shell-path"
import { initAppChat } from "./app-chat"
import { initAppChatNotify } from "./app-chat-notify"
import { initFilePreview, registerPreviewScheme } from "./file-preview"
import { initPreviewBrowser } from "./preview-browser"
import { installWindowContextMenu } from "./window-context-menu"
import { initPopupMenu } from "./popup-menu"
import { initMobileServer, stopMobileServer } from "./mobile-server"
import { broadcastLog, broadcastLogFileOnly } from "./ui-logger"
import { installHttp2Diag } from "./net-diag"
import { windowChromeOptions } from "../src/shared/window-chrome"
import { createIdleRestartProbes } from "./idle-probes"
import { consumeStayHiddenMarker } from "./update-restart-marker"
import { devTaskbarDetails } from "./dev-taskbar"
import { buildSavedBounds, resolveWindowPlacement } from "./window-bounds"
import type { SavedDisplay, SavedWindowBounds, WindowPlacement } from "./window-bounds"
import { hideMainWindowToTray, revealMainWindow } from "./close-window"
import { closeHidesToTray } from "../src/shared/close-window"

const profileArg = process.argv.find((a) => a.startsWith("--profile="))
const profileName = profileArg?.split("=")[1] || ""
if (profileName) {
  const baseDir = path.dirname(app.getPath("userData"))
  app.setPath("userData", path.join(baseDir, `lk-harness-${profileName}`))
}

// NODE_USE_ENV_PROXY 必须在 Node 发出首个请求前就在环境里（initDaemonManager 里再赋已晚）。
// 这里只管提前注入；后续代理变更仍走 syncMainProcessProxyEnv。
bootstrapProxyEnv()
// 预览协议要在 app ready 之前声明
registerPreviewScheme()

let mainWindow: BrowserWindow | null = null
let closeConfirmDialogOpen = false

function installWindowCloseHandler(win: BrowserWindow): void {
  win.on("close", (e) => {
    if (isQuitting) {
      return
    }

    const pref = getConfig().closeWindowAction

    if (closeHidesToTray(pref)) {
      e.preventDefault()
      hideMainWindowToTray(win, pref, process.platform, app.dock)
      return
    }

    if (pref === "quit") {
      isQuitting = true
      return
    }

    e.preventDefault()
    if (closeConfirmDialogOpen) {
      return
    }
    closeConfirmDialogOpen = true
    win.webContents.send("window:close-confirm")
  })
}

/** 上次记下的窗口位置；读不出来按没有处理 */
function readSavedWindowBounds(): SavedWindowBounds | undefined {
  try {
    return getConfig().windowBounds
  } catch { return undefined }
}

/**
 * 启动时窗口怎么摆：位置看不见（显示器拔掉）则回落默认；最大化的先放到记下的那块屏上再最大化，
 * 不然副屏上最大化的窗口重启后会回到主屏（规则见 window-bounds.ts）
 */
function loadWindowPlacement(saved: SavedWindowBounds | undefined): WindowPlacement {
  try {
    return resolveWindowPlacement(saved, screen.getAllDisplays())
  } catch { return resolveWindowPlacement(undefined, []) }
}

/** 移动/缩放/最大化防抖落盘 + 关闭时必存一次（含隐藏到托盘） */
function trackWindowBounds(win: BrowserWindow, initial: { maximized: boolean; display: SavedDisplay | undefined }): void {
  let timer: NodeJS.Timeout | null = null
  // 最小化时窗口自己报的「是否最大化」「在哪块屏」都不可靠，沿用上一次记下的；不用每次回头读配置（读配置要解密全部凭据）
  let lastDisplay = initial.display
  let lastMaximized = initial.maximized
  const persist = () => {
    if (win.isDestroyed()) return
    try {
      const minimized = win.isMinimized()
      const next = buildSavedBounds({
        normal: win.getNormalBounds(),
        maximized: win.isMaximized(),
        minimized,
        display: minimized ? undefined : screen.getDisplayMatching(win.getBounds()),
        previousMaximized: lastMaximized,
        previousDisplay: lastDisplay,
      })
      lastDisplay = next.display
      lastMaximized = next.maximized
      saveConfig({ windowBounds: next })
    } catch { /* 落盘失败不阻断 */ }
  }
  const schedule = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { timer = null; persist() }, 400)
  }
  win.on("resize", schedule)
  win.on("move", schedule)
  // 最大化/还原、用快捷键把最大化的窗口送到另一块屏上，都要重新记下所在的显示器
  win.on("maximize", schedule)
  win.on("unmaximize", schedule)
  win.on("close", () => {
    if (timer) { clearTimeout(timer); timer = null }
    persist()
  })
}

function resolveIcon(): string {
  const dir = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), "resources")
  if (process.platform === "win32") {
    const ico = path.join(dir, "icon.ico")
    if (fs.existsSync(ico)) return ico
  }
  return path.join(dir, "icon.png")
}

/** 同步开机自启系统设置到配置值（开发模式跳过，避免把 electron.exe 注册为自启） */
function applyLoginItemSetting(enabled: boolean): void {
  if (!app.isPackaged) return
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      args: profileName ? [`--profile=${profileName}`] : [],
    })
  } catch (e) {
    console.error("[main] 设置开机自启失败:", e)
  }
}

function createWindow(): void {
  const iconPath = resolveIcon()
  const saved = readSavedWindowBounds()
  const placement = loadWindowPlacement(saved)

  mainWindow = new BrowserWindow({
    width: placement.width,
    height: placement.height,
    minWidth: 780,
    minHeight: 560,
    // 最大化的也要带位置：系统按窗口当前所在的屏来最大化，不带就总是在主屏
    ...(placement.x !== undefined && placement.y !== undefined ? { x: placement.x, y: placement.y } : {}),
    title: profileName ? `LK Harness [${profileName}]` : "LK Harness",
    icon: iconPath,
    autoHideMenuBar: true,
    // Windows / Linux：无边框 + 自绘按钮；macOS：隐藏标题栏但保留系统红绿灯（见 window-chrome.ts）
    ...windowChromeOptions(process.platform),
    accentColor: false,
    webPreferences: {
      preload: path.join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
    show: false,
  })

  // 开发模式（electron.exe）：窗口单独设任务栏身份，免得任务栏拿默认 ID 匹配到开始菜单的 Electron.lnk、显示成原子图标
  const devTaskbar = devTaskbarDetails({
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
    iconPath,
    profileName,
  })
  if (devTaskbar) {
    try {
      mainWindow.setAppDetails(devTaskbar)
    } catch (e) {
      console.error("[main] 设置开发模式任务栏图标失败:", e)
    }
  }

  mainWindow.on("ready-to-show", () => {
    // 空闲自动重启安装之前窗口就收在托盘里：装完仍留在托盘，别在人不在电脑前时弹到最前面（记号读完即删，过期作废）
    if (consumeStayHiddenMarker(app.getPath("userData"))) return
    revealMainWindow(mainWindow, process.platform, app.dock)
  })

  installWindowCloseHandler(mainWindow)
  trackWindowBounds(mainWindow, { maximized: placement.maximize, display: saved?.display })
  if (placement.maximize) mainWindow.maximize()

  mainWindow.on("maximize", () => mainWindow?.webContents.send("window:maximized-change", true))
  mainWindow.on("unmaximize", () => mainWindow?.webContents.send("window:maximized-change", false))
  // macOS 的全屏（红绿灯里的绿色）：全屏时红绿灯收起，界面据此决定标题栏要不要给它让位
  mainWindow.on("enter-full-screen", () => mainWindow?.webContents.send("window:fullscreen-change", true))
  mainWindow.on("leave-full-screen", () => mainWindow?.webContents.send("window:fullscreen-change", false))

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: "deny" }
  })
  installWindowContextMenu(mainWindow)

  if (process.env.ELECTRON_RENDERER_URL) {
    mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"))
  }

  mainWindow.webContents.on("did-fail-load", (_e, code, desc) => {
    console.error("[main] did-fail-load:", code, desc)
  })
}

/** UI 校验 API Key / 拉模型列表用的临时资源：不落库，故用哨兵 id */
function adhocSdkResource(apiKey: string): AgentResource {
  return { id: "sdk_adhoc", name: "临时校验", type: "sdk", apiKey }
}

function registerIpcHandlers(): void {
  ipcMain.handle("window:minimize", () => mainWindow?.minimize())
  ipcMain.handle("window:maximize", () => {
    if (mainWindow?.isMaximized()) mainWindow.unmaximize()
    else mainWindow?.maximize()
  })
  ipcMain.handle("window:close", () => mainWindow?.close())
  ipcMain.handle("window:is-maximized", () => mainWindow?.isMaximized() ?? false)
  ipcMain.handle("window:is-fullscreen", () => mainWindow?.isFullScreen() ?? false)

  ipcMain.handle("config:get", () => getConfig())
  ipcMain.handle("config:save", (_, config) => saveAppConfigFromRenderer(config))
  ipcMain.handle("app:set-auto-start", (_, enabled: boolean) => {
    saveConfig({ autoStart: enabled })
    applyLoginItemSetting(enabled)
    return { ok: true }
  })
  ipcMain.handle("app:set-theme", (_, theme: AppConfig["theme"]) => {
    saveConfig({ theme })
    nativeTheme.themeSource = theme
    return { ok: true }
  })

  ipcMain.handle(
    "window:close-confirm-result",
    (_, payload: { action: "minimize" | "quit" | "cancel"; remember: boolean }) => {
      const win = mainWindow
      closeConfirmDialogOpen = false
      if (!win || win.isDestroyed()) {
        return
      }
      if (payload.action === "cancel") {
        return
      }
      if (payload.remember) {
        saveConfig({
          closeWindowAction: payload.action === "minimize" ? "minimize" : "quit",
        })
      }
      if (payload.action === "minimize") {
        hideMainWindowToTray(win, "minimize", process.platform, app.dock)
        return
      }
      isQuitting = true
      win.close()
    },
  )

  ipcMain.handle("dialog:selectDirectory", async () => {
    if (!mainWindow) return null
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ["openDirectory"],
      title: "选择工作目录",
    })
    return result.canceled ? null : result.filePaths[0]
  })

  ipcMain.handle("daemon:start", () => startDaemon())
  ipcMain.handle("daemon:stop", () => stopDaemon())
  ipcMain.handle("daemon:status", () => getDaemonStatus())
  ipcMain.handle("daemon:queue", () => getQueueMessages())
  ipcMain.handle("daemon:queue-delete", (_e, fileId: string) => deleteQueueMessage(fileId))
  ipcMain.handle("daemon:queue-clear", () => clearMessageQueue())
  ipcMain.handle("mcp:list-all", () => getMcpServerList())
  ipcMain.handle("mcp:save", (_, name: string, entry: Record<string, unknown>) => saveMcpServer(name, entry))
  ipcMain.handle("mcp:delete", (_, name: string) => {
    const server = getMcpServerList().find((s) => s.name === name)
    if (!server) return { ok: false, error: "MCP 服务器不存在" }
    return deleteMcpServer(name)
  })
  ipcMain.handle("mcp:login", (_, name: string) => loginMcpServer(name))
  ipcMain.handle("mcp:login-cancel", (_, name: string) => cancelMcpLogin(name))
  ipcMain.handle("mcp:logout", (_, name: string) => logoutMcpServer(name))
  ipcMain.handle("mcp:toggle", (_, name: string, enabled: boolean) => toggleMcpServer(name, enabled))
  ipcMain.handle("mcp:enabled-map", (_, force?: boolean) => getMcpEnabledMap(force ?? false))
  ipcMain.handle("mcp:status-map", (_, force?: boolean) => getMcpStatusMap(force ?? false))
  ipcMain.handle("mcp:tools", (_, name: string, force?: boolean) => getMcpServerTools(name, force ?? false))
  ipcMain.handle("mcp:builtin-manifest", () => getBuiltinMcpManifest())

  migrateLegacyRulesOnce()
  ipcMain.handle("claw-rules:list", () => listHarnessRules())
  ipcMain.handle("claw-rules:save", (_, id: string | null, name: string, content: string, enabled?: boolean) => {
    const rule = saveHarnessRule(id, name, content, enabled ?? true)
    return { ok: !!rule, rule }
  })
  ipcMain.handle("claw-rules:delete", (_, id: string) => ({
    ok: deleteHarnessRule(String(id)),
  }))
  ipcMain.handle("harness-rules:list", () => listHarnessRules())
  ipcMain.handle("harness-rules:save", (_, id: string | null, name: string, content: string, enabled?: boolean, scope?: import("../src/shared/harness-rule-store.js").RuleScope) => {
    const rule = saveHarnessRule(id, name, content, enabled ?? true, scope)
    return { ok: !!rule, rule }
  })
  ipcMain.handle("harness-rules:delete", (_, id: string) => ({
    ok: deleteHarnessRule(String(id)),
  }))

  ipcMain.handle("skills:roots", () => listSkillRoots())
  // 通道「其他人」的额外开放：可点名的 Skill（和名单一样只含模型会自动用的，按名字去重）
  ipcMain.handle("skills:options", () => listSkillOptions())

  ipcMain.handle("skills:list", (_, rootId = "cursor") => {
    return listSkills(String(rootId)).map((s) => ({
      rootId: s.rootId,
      skillPath: s.skillPath,
      name: s.skillPath,
      content: s.content,
    }))
  })

  ipcMain.handle("skills:tree", (_, rootId = "cursor") => listSkillTree(String(rootId)))

  ipcMain.handle("skills:read-file", (_, rootId: string, skillPath: string, relativePath: string) => {
    const filePath = resolveSkillFile(String(rootId), skillPath, relativePath)
    if (!filePath || !fs.existsSync(filePath)) return { ok: false, error: "文件不存在" }
    return { ok: true, content: fs.readFileSync(filePath, "utf-8") }
  })

  ipcMain.handle("skills:save-file", (_, rootId: string, skillPath: string, relativePath: string, content: string) => {
    const filePath = resolveSkillFile(String(rootId), skillPath, relativePath)
    if (!filePath) return { ok: false, error: "路径无效" }
    const dir = path.dirname(filePath)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(filePath, content, "utf-8")
    return { ok: true }
  })

  ipcMain.handle("skills:create-dir", (_, rootId: string, skillPath: string, relativePath: string) => {
    const dirPath = resolveSkillFile(String(rootId), skillPath, relativePath)
    if (!dirPath) return { ok: false, error: "路径无效" }
    if (!fs.existsSync(dirPath)) fs.mkdirSync(dirPath, { recursive: true })
    return { ok: true }
  })

  // 删除的实现和保险（不删根目录、不顺着链接删）都在 skill-store，那边能在临时目录里测
  ipcMain.handle("skills:delete-file", (_, rootId: string, skillPath: string, relativePath: string) => (
    deleteSkillEntry(String(rootId), String(skillPath), String(relativePath))
  ))

  ipcMain.handle("skills:save", (_, rootId: string, skillPath: string, content: string) => {
    const dir = resolveSkillDir(String(rootId), skillPath)
    if (!dir) return { ok: false, error: "路径无效" }
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "SKILL.md"), content, "utf-8")
    return { ok: true }
  })

  ipcMain.handle("skills:rename", (_, rootId: string, oldPath: string, newPath: string) => {
    const rootAbs = resolveRootAbs(String(rootId))
    const oldDir = resolveSkillDir(String(rootId), oldPath)
    if (!rootAbs || !oldDir || !fs.existsSync(oldDir)) return { ok: false, error: "原目录不存在" }
    const newDir = resolveSkillDir(String(rootId), newPath.replace(/\//g, path.sep))
    if (!newDir) return { ok: false, error: "路径无效" }
    if (fs.existsSync(newDir)) return { ok: false, error: "目标目录已存在" }
    fs.renameSync(oldDir, newDir)
    return { ok: true }
  })

  ipcMain.handle("skills:delete", (_, rootId: string, skillPath: string) => deleteSkill(String(rootId), String(skillPath)))

  // 在系统文件管理器里打开 Skill 目录 / Skill 文件夹 / 其中的文件夹（文件则是在所在文件夹里选中它）。
  // skillPath、relativePath 都传空串是 Skill 根目录；校验和「是文件还是文件夹」的判断在 skill-store，那边能在临时目录里测
  ipcMain.handle("skills:reveal", (_, rootId: string, skillPath: string, relativePath: string) => (
    revealSkillPath(String(rootId), String(skillPath), String(relativePath), shell)
  ))

  // 删除前问一下：这个 Skill 是不是指向别处的链接（是则返回真实路径，空串是悬空链接，null 是普通文件夹）
  ipcMain.handle("skills:link-target", (_, rootId: string, skillPath: string) => {
    const dir = resolveSkillDir(String(rootId), String(skillPath))
    return dir ? linkTargetOf(dir) : null
  })

  ipcMain.handle("models:list", async () => {
    const channel = getConfig().channels?.find((c) => c.enabled)
    if (!channel) return { ok: false, models: [], error: "未配置通道" }
    const resource = getAgentResource(channel.agentResourceId)
    const engine = getAgentEngine(resource)
    if (!engine.listModels) return { ok: false, models: [], error: "该资源不支持模型列表" }
    const r = await engine.listModels(resource, channel, channel.model, channel.modelParams)
    return r.ok ? { ok: true, models: r.models ?? [] } : { ok: false, models: [], error: r.error }
  })

  ipcMain.handle("sdk:check-api-key", (_, apiKey: string) => {
    const resource = adhocSdkResource(apiKey)
    return getAgentEngine(resource).checkCredentials?.(resource) ?? Promise.resolve({ ok: false, error: "不支持" })
  })
  ipcMain.handle("sdk:list-models", (_, apiKey: string, currentModel?: string, currentParams?: string) => {
    const resource = adhocSdkResource(apiKey)
    const engine = getAgentEngine(resource)
    return engine.listModels?.(resource, undefined, currentModel, currentParams)
      ?? Promise.resolve({ ok: false, error: "不支持" })
  })
  ipcMain.handle("llm:verify-resource", (_, resource: AgentResource) => {
    return getAgentEngine(resource).checkCredentials?.(resource) ?? Promise.resolve({ ok: false, error: "不支持" })
  })
  // 验证没过时界面给的一键补救：装命令行 / 登录（只有 Antigravity 引擎实现）
  ipcMain.handle("agent:install-cli", (_, resource: AgentResource) => {
    return getAgentEngine(resource).installCli?.() ?? Promise.resolve({ ok: false, error: "不支持" })
  })
  ipcMain.handle("agent:login-cli", (event, resource: AgentResource) => {
    return getAgentEngine(resource).loginCli?.(resource, (url) => {
      if (!event.sender.isDestroyed()) event.sender.send("agent:login-url", url)
    }) ?? Promise.resolve({ ok: false, error: "不支持" })
  })
  ipcMain.handle("agent:login-cancel", (_, resource: AgentResource) => {
    getAgentEngine(resource).cancelLogin?.()
  })
  ipcMain.handle("llm:list-models", (_, resource: AgentResource, currentModel?: string, currentParams?: string) => {
    const engine = getAgentEngine(resource)
    return engine.listModels?.(resource, undefined, currentModel, currentParams)
      ?? Promise.resolve({ ok: false, error: "不支持" })
  })
}

let isQuitting = false

function requestGracefulQuit(): void {
  isQuitting = true
  const win = mainWindow
  if (win && !win.isDestroyed()) {
    win.close()
  } else {
    app.quit()
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  app.on("second-instance", (_event, argv) => {
    if (argv.some((a) => a === "--graceful-quit")) {
      requestGracefulQuit()
      return
    }
    revealMainWindow(mainWindow, process.platform, app.dock)
  })
}

// 第三方 SDK（如 @cursor/sdk）深处的异步 socket 错误无法在调用点捕获，
// 全局兜底记日志，避免 Electron 默认弹出 "JavaScript error in main process" 并中断运行
// 网络类抖动（代理/NAT 掐掉闲置长连接等）降为 WARN：会话层已有 Resume 自愈机制
const NETWORK_NOISE_RE = /WRONG_VERSION_NUMBER|SSL routines|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE|socket hang up|fetch failed|GOAWAY|socket disconnected|secure TLS connection|stream closed with error code/i

function logGlobalError(kind: string, raw: unknown): void {
  const msg = raw instanceof Error ? raw.message : String(raw)
  try {
    // 网络噪声只入缓冲：真正 run 失败时合并到「运行失败」那一行，UI 不再单独刷
    noteGlobalSdkError(msg)
    if (NETWORK_NOISE_RE.test(msg)) return
    broadcastLog(`[Main] ${kind}: ${msg}`, "ERROR")
  } catch { console.error(`[Main] ${kind}:`, raw) }
}

process.on("uncaughtException", (err) => logGlobalError("未捕获异常", err))
process.on("unhandledRejection", (reason) => logGlobalError("未处理的 Promise 拒绝", reason))

let quitCleanupDone = false

app.on("before-quit", (e) => {
  isQuitting = true
  if (quitCleanupDone) return
  // 拦截首次退出：等 SDK run 取消落库再放行，否则会残留 active run 导致下次 Resume 卡死
  e.preventDefault()
  quitCleanupDone = true
  const forceExit = setTimeout(() => app.exit(0), 18_000)
  void shutdownDaemonManager().finally(() => {
    clearTimeout(forceExit)
    app.quit()
  })
})

app.whenReady().then(() => {
  void initShellPath((m) => broadcastLog(m)) // 必须最先：macOS 从 Dock 启动时 PATH 里没有终端配的 node，后面起的子进程都继承它
  // SDK 到 Cursor 的 HTTP/2 长连接：每次断线重连都会多算一个请求，把断开的时机和原因记进 app.log（只旁听）。
  // 只写文件、不进界面日志框：连接正常空闲关闭也会带 WARN，刷在界面上是干扰；排障时看 app.log 或导出诊断包
  installHttp2Diag({ log: (level, message) => broadcastLogFileOnly(message, level) })
  migrateSecretsToSafeStorage()
  scrubUndecryptableSecretsInStore()
  getConfig()
  reportSecretDecryptFailuresIfNeeded()
  registerIpcHandlers()
  applyLoginItemSetting(getConfig().autoStart)
  nativeTheme.themeSource = getConfig().theme
  createWindow()
  // 空闲自动重启安装只有 Windows 的静默更新用得上
  initAppUpdater(() => mainWindow, process.platform === "win32" ? createIdleRestartProbes() : undefined)
  initTray()
  initDaemonManager()
  warmupMcpCache()
  warmModelsDevCatalog()
  initToolbox()
  initAppChat()
  initAppChatNotify()
  initFilePreview()
  initPreviewBrowser()
  initPopupMenu()
  initMobileServer()
})

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit()
  }
})

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow()
  } else {
    revealMainWindow(mainWindow, process.platform, app.dock)
  }
})

app.on("will-quit", () => {
  void stopMobileServer()
  destroyTray()
})
