// ── 应用内对话：主进程桥接 ─────────────────────────────────────────────
// 界面 ↔ Daemon：历史/发送/清空走 Daemon 的 /api/app-chat/*，聊天条目事件由
// daemon-manager 的 SSE 转给 forwardAppChatEvent，再推到所有窗口。

import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, shell } from "electron"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { randomUUID } from "node:crypto"
import { readLockFile } from "./daemon-client"
import { getAgentResource, getChannel } from "./config-store"
import { deleteUserSession, truncateAppChatConversation } from "./session-dispatcher"
import { ensureAppChatTitle, getAppChatTitles, removeAppChatChannelTitles, removeAppChatTitle, renameAppChatTitle, setAppChatTitleIfAbsent } from "./app-chat-title"
import { getAppChatPins, moveAppChatPin, removeAppChatPin, setAppChatPinned } from "./app-chat-pins"
import { getSessionGroupStates, setSessionGroupState } from "./app-chat-session-groups"
import { listSessionBranches, subscribeBranchChanged, switchSessionBranch } from "./session-branch"
import { parseBranchTarget } from "../src/shared/git-branch"
import { parsePinPlacement } from "../src/shared/app-chat-pins"
import { parseGroupId, parseGroupPatch } from "../src/shared/session-groups"
import { APP_CHANNEL_CHAT_ID, chatIdFromSessionKey, channelIdFromSessionKey, makeChatKey, resolveChannelResourceId, workspaceDirFromSessionKey } from "../src/shared/channel-types"
import { initSessionModelStore, seedNewSessionModel } from "../src/shared/session-model-store"
import { initSessionOverridesStore, patchSessionRecord } from "../src/shared/session-overrides-store"
import { initProjectStore, renameProject } from "../src/shared/project-store"
import { projectIdFromSessionKey } from "../src/shared/project-types"
import { normalizeProjectName } from "../src/shared/project-create-plan"
import { createTempChatSession } from "../src/shared/temp-chat-session"
import { isTempChatWorkspace } from "../src/shared/temp-workspace"
import type { AppChatEvent, AppChatResult, AppChatSendPayload } from "../src/shared/app-chat-types"
import { parseHistoryQuery, type HistoryQuery } from "../src/shared/app-chat-history-page"
import { canOpenWithDefaultApp } from "../src/shared/preview-kinds"
import { APP_CHAT_IMAGE_MIME, APP_CHAT_IMAGE_MISSING, MAX_APP_CHAT_IMAGE_BYTES } from "../src/shared/app-chat-image"

/**
 * 粘贴 / 选图时先放在这里（和飞书下载图片同目录，Daemon 的媒体缓存清理会在 24 小时后删掉）。
 * 只是「还没发送」的暂存：点发送时 Daemon 会把图片收进这个会话自己的目录，之后和会话记录同生命周期。
 */
const IMAGE_DIR = path.join(os.tmpdir(), "lk-harness-images")
const IMAGE_MIME = APP_CHAT_IMAGE_MIME
const MAX_IMAGE_BYTES = MAX_APP_CHAT_IMAGE_BYTES

export async function callAppChatDaemon(action: string, body: object): Promise<AppChatResult> {
  const lock = readLockFile()
  if (!lock?.port) return { ok: false, error: "Daemon 未运行" }
  try {
    const res = await fetch(`http://127.0.0.1:${lock.port}/api/app-chat/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    return (await res.json()) as AppChatResult
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 清聊天记录，会话摘要标题随记录一起清掉（下一条消息重新生成） */
export async function clearAppChatRecords(target: { sessionKey?: string; channelId?: string }): Promise<AppChatResult> {
  const r = await callAppChatDaemon("clear", target)
  if (!r.ok) return r
  if (target.sessionKey) removeAppChatTitle(target.sessionKey)
  else if (target.channelId) removeAppChatChannelTitles(target.channelId)
  return r
}

/**
 * 改会话名（桌面端和手机端共用）。
 * 项目会话的名字就是项目名：改它改的是项目的名称，设置页项目详情里的名称是同一个字段，不另存一份标题；
 * 名字规则和建项一样（不能留空、不超过上限），所以项目会话没有「留空恢复自动命名」。
 * 其它会话存成会话标题，留空恢复自动命名。
 */
export function renameAppChatSession(sessionKey: string, name: string): AppChatResult {
  const channelId = channelIdFromSessionKey(sessionKey)
  if (!channelId || getChannel(channelId)?.type !== "app") return { ok: false, error: "不是应用内对话的会话" }
  try {
    const projectId = projectIdFromSessionKey(sessionKey)
    if (projectId) {
      const checked = normalizeProjectName(name)
      if (!checked.ok) return { ok: false, error: checked.error }
      initProjectStore(app.getPath("userData"))
      if (!renameProject(projectId, checked.name)) return { ok: false, error: "项目不存在" }
      return { ok: true }
    }
    renameAppChatTitle(sessionKey, name)
    return { ok: true }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * AI 自己给会话起的标题（set_session_title）：只在会话还没有标题时才写。
 * 用户手动改过名、别处已经起了标题的，直接忽略，不覆盖；项目会话的名字就是项目名，也不写。
 */
export function suggestAppChatSessionTitle(sessionKey: string, title: string): AppChatResult {
  const channelId = channelIdFromSessionKey(sessionKey)
  if (!channelId || getChannel(channelId)?.type !== "app") return { ok: false, error: "不是应用内对话的会话" }
  try {
    setAppChatTitleIfAbsent(sessionKey, title)
    return { ok: true }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 置顶 / 取消置顶；返回最新的置顶列表，调用方（手机端）可以直接用来刷新 */
export function setAppChatSessionPinned(sessionKey: string, pinned: boolean): AppChatResult {
  const channelId = channelIdFromSessionKey(sessionKey)
  if (!channelId || getChannel(channelId)?.type !== "app") return { ok: false, error: "不是应用内对话的会话" }
  try {
    setAppChatPinned(sessionKey, pinned)
    return { ok: true, pins: getAppChatPins() }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 拖动调整置顶的顺序：把 sessionKey 挪到 targetKey 的前面 / 后面；返回最新的置顶列表 */
export function moveAppChatSessionPin(sessionKey: unknown, targetKey: unknown, placement: unknown): AppChatResult {
  const where = parsePinPlacement(placement)
  if (typeof sessionKey !== "string" || typeof targetKey !== "string" || !where) return { ok: false, error: "置顶排序的参数不对" }
  try {
    moveAppChatPin(sessionKey, targetKey, where)
    return { ok: true, pins: getAppChatPins() }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 折叠 / 展开会话列表的某一类（项目 / 会话 / 已归档）；返回各类最新的状态，调用方（手机端）可以直接用来刷新 */
export function setAppChatSessionGroup(group: unknown, patch: unknown): AppChatResult {
  const id = parseGroupId(group)
  const parsed = parseGroupPatch(patch)
  if (!id || !parsed) return { ok: false, error: "会话分类的参数不对" }
  try {
    setSessionGroupState(id, parsed)
    return { ok: true, sessionGroups: getSessionGroupStates() }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

export async function sendAppChatMessage(payload: AppChatSendPayload): Promise<AppChatResult> {
  const r = await callAppChatDaemon("send", payload)
  if (r.ok && !payload.questionId) {
    // 起标题的素材就是刚发出的这条：新会话里它是第一条，重置后它是重置后的第一条。
    // 从全历史捞「第一条非指令消息」在重置后会捞到重置前的消息，标题就起错了话题；
    // 指令和纯图片没有可起标题的文字，这次不起、等下一条文字消息再试
    const text = payload.text?.trim() ?? ""
    void ensureAppChatTitle(payload.sessionKey, async () => (text && !text.startsWith("/") ? text : undefined))
  }
  return r
}

/**
 * 新会话的默认模型用「这个通道里我上一次用的模型」，不是通道设置里的默认模型。
 * 供应商取会话启动时实际生效的那个（通道没绑供应商时启动会回落到默认供应商），
 * 写进去的 override 要与它一致才会在启动时生效，界面显示和实际用的才不会对不上。
 */
function seedNewSessionDefaultModel(channelId: string, sessionKey: string): void {
  try {
    const channel = getChannel(channelId)
    const resource = getAgentResource(resolveChannelResourceId(channel, "main"))
    if (resource.id === "unset") return
    initSessionModelStore(app.getPath("userData"))
    seedNewSessionModel(sessionKey, channelId, resource.id)
  } catch { /* 记录读写失败就退回通道默认模型，不影响新建会话 */ }
}

/** 用户选的工作目录必须真实存在且是目录；返回规范化后的绝对路径（去掉末尾分隔符） */
function checkPickedDir(dir: string | undefined): { ok: true; dir: string } | { ok: false; error: string } {
  const d = dir?.trim()
  if (!d || !path.isAbsolute(d)) return { ok: false, error: "请选择一个有效的目录" }
  try {
    if (!fs.statSync(d).isDirectory()) return { ok: false, error: `不是目录：${d}` }
  } catch {
    return { ok: false, error: `目录不存在：${d}` }
  }
  return { ok: true, dir: path.resolve(d) }
}

/** 把工作目录记到会话上：此后 Agent 以它为 cwd 启动（见 SessionOverrideRecord.boundDir） */
function bindSessionDir(sessionKey: string, dir: string): void {
  initSessionOverridesStore(app.getPath("userData"))
  patchSessionRecord(sessionKey, { boundDir: dir })
}

/**
 * 新建应用内临时会话：只建好临时目录并返回会话键，会话在第一条消息发出时才真正建立。
 * 带 dir 时会话直接选好这个工作目录（目录与会话不是一一对应，已有会话在用同一个目录也照样新建）。
 */
export function createAppChatTempSession(channelId: string, dir?: string): AppChatResult {
  if (getChannel(channelId)?.type !== "app") return { ok: false, error: "不是应用内对话的通道" }
  const picked = dir === undefined ? undefined : checkPickedDir(dir)
  if (picked && !picked.ok) return { ok: false, error: picked.error }
  try {
    const { sessionKey } = createTempChatSession(app.getPath("userData"), makeChatKey(channelId, APP_CHANNEL_CHAT_ID))
    try {
      seedNewSessionDefaultModel(channelId, sessionKey)
      if (picked) bindSessionDir(sessionKey, picked.dir)
    } catch (e: unknown) {
      removeTempWorkspace(sessionKey)
      throw e
    }
    return { ok: true, sessionKey }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 给还没开始的临时会话选工作目录（或改选）。会话一开始就不能再换：
 * SDK 的续聊要求 cwd 不变，换了目录 Agent 的上下文就接不上，所以开始后换目录要新建会话。
 * 键里带真实目录的会话（常用目录、主目录）目录就是它的身份，也不能改。
 */
export async function setAppChatSessionDir(sessionKey: string, dir: string): Promise<AppChatResult> {
  const channelId = channelIdFromSessionKey(sessionKey)
  if (!channelId || getChannel(channelId)?.type !== "app") return { ok: false, error: "不是应用内对话的会话" }
  if (!isTempChatWorkspace(workspaceDirFromSessionKey(sessionKey))) return { ok: false, error: "这个会话的目录是固定的，要换目录请新建会话" }
  const picked = checkPickedDir(dir)
  if (!picked.ok) return { ok: false, error: picked.error }
  const active = await callAppChatDaemon("last-active", { sessionKeys: [sessionKey] })
  if (!active.ok) return { ok: false, error: active.error ?? "无法确认会话状态，请稍后再试" }
  if (Object.keys(active.times ?? {}).length > 0) return { ok: false, error: "会话已经开始，不能再换目录；要换目录请新建会话" }
  try {
    bindSessionDir(sessionKey, picked.dir)
    return { ok: true }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}

/** 删掉临时会话的目录；只动 <userData>/workspaces 下 temp_<时间戳> 形态的目录，其它目录一律不碰 */
function removeTempWorkspace(sessionKey: string): void {
  const dir = workspaceDirFromSessionKey(sessionKey)
  if (!dir || !isTempChatWorkspace(dir)) return
  const root = path.resolve(app.getPath("userData"), "workspaces")
  const target = path.resolve(dir)
  if (path.dirname(target).toLowerCase() !== root.toLowerCase()) return
  try {
    fs.rmSync(target, { recursive: true, force: true })
  } catch { /* 目录被占用时留在磁盘上，不影响会话删除 */ }
}

/** 删除应用内会话：先清 Agent 侧（进程、上下文、常用目录），成功后再清聊天记录；临时会话的目录一并删掉 */
export async function deleteAppChatSession(sessionKey: string): Promise<AppChatResult> {
  const channelId = channelIdFromSessionKey(sessionKey)
  if (!channelId || getChannel(channelId)?.type !== "app") return { ok: false, error: "不是应用内对话的会话" }
  const r = await deleteUserSession(sessionKey, chatIdFromSessionKey(sessionKey))
  if (!r.ok) return { ok: false, error: r.error }
  removeTempWorkspace(sessionKey)
  removeAppChatPin(sessionKey)
  return clearAppChatRecords({ sessionKey })
}

/** 删除/重新回答的计划（只算不改）：界面确认框拿条数用；全量轮次只在 daemon 与主进程之间传 */
export async function planAppChatTruncate(sessionKey: string, anchorId: string, mode: string): Promise<AppChatResult> {
  const channelId = channelIdFromSessionKey(sessionKey)
  if (!channelId || getChannel(channelId)?.type !== "app") return { ok: false, error: "不是应用内对话的会话" }
  const r = await callAppChatDaemon("truncate-plan", { sessionKey, anchorId, mode: mode === "regen" ? "regen" : "delete" })
  if (!r.ok) return r
  return { ok: true, removedCount: r.removedCount, primingCount: r.primingCount }
}

/** 删除/重新回答执行（真截断）：界面截断与上下文重置在 session-dispatcher 的 truncateAppChatConversation 里 */
export async function applyAppChatTruncate(sessionKey: string, anchorId: string, mode: string): Promise<AppChatResult> {
  const channelId = channelIdFromSessionKey(sessionKey)
  if (!channelId || getChannel(channelId)?.type !== "app") return { ok: false, error: "不是应用内对话的会话" }
  return truncateAppChatConversation(sessionKey, anchorId, mode === "regen" ? "regen" : "delete")
}

/** 暂存区：编辑一条还在排队的消息的正文 */
export function editQueuedAppChatMessage(sessionKey: string, messageId: string, text: string): Promise<AppChatResult> {
  return callAppChatDaemon("queue-edit", { sessionKey, messageId, text })
}

/** 暂存区：撤回一条还在排队的消息 */
export function removeQueuedAppChatMessage(sessionKey: string, messageId: string): Promise<AppChatResult> {
  return callAppChatDaemon("queue-remove", { sessionKey, messageId })
}

/**
 * 暂存区「立即发送」：排队的消息先进聊天流（和 `/f` 直接上屏一致），不等打断完成、Agent 领走。
 * 不是应用内对话的会话（飞书等）没有暂存区，直接当没事发生。
 */
export function releaseQueuedAppChatMessages(sessionKey: string): Promise<AppChatResult> {
  if (getChannel(channelIdFromSessionKey(sessionKey))?.type !== "app") return Promise.resolve({ ok: true })
  return callAppChatDaemon("queue-release", { sessionKey })
}

const appChatEventListeners = new Set<(event: AppChatEvent) => void>()

export function subscribeAppChatEvent(listener: (event: AppChatEvent) => void): () => void {
  appChatEventListeners.add(listener)
  return () => { appChatEventListeners.delete(listener) }
}

export function forwardAppChatEvent(event: AppChatEvent): void {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send("app-chat:event", event)
  for (const fn of appChatEventListeners) {
    try { fn(event) } catch { /* ignore */ }
  }
}

export function saveAppChatImage(bytes: ArrayBuffer, ext: string): { ok: true; path: string } | { ok: false; error: string } {
  const normalized = `.${ext.replace(/^\./, "").toLowerCase()}`
  if (!IMAGE_MIME[normalized]) return { ok: false, error: `不支持的图片格式: ${ext}` }
  if (bytes.byteLength > MAX_IMAGE_BYTES) return { ok: false, error: "图片超过 20MB" }
  fs.mkdirSync(IMAGE_DIR, { recursive: true })
  const file = path.join(IMAGE_DIR, `img_app_${randomUUID()}${normalized}`)
  fs.writeFileSync(file, Buffer.from(bytes))
  return { ok: true, path: file }
}

/**
 * 读图片转 data URL。用异步读：对话里每张图都要来这里取一次，图大（几 MB 的截图）、会话里图多时，
 * 同步读盘 + base64 会把主进程占住，列表、切换会话的响应都跟着卡。
 */
export async function readAppChatImage(file: string, opts?: { maxWidth?: number }): Promise<{ ok: true; dataUrl: string } | { ok: false; error: string }> {
  const mime = IMAGE_MIME[path.extname(file).toLowerCase()]
  if (!mime) return { ok: false, error: "不是图片文件" }
  let size: number
  try {
    size = (await fs.promises.stat(file)).size
  } catch {
    return { ok: false, error: APP_CHAT_IMAGE_MISSING }
  }
  if (size > MAX_IMAGE_BYTES) return { ok: false, error: "图片超过 20MB" }
  try {
    const buf = await fs.promises.readFile(file)
    // 手机端气泡只要缩略图：主进程里缩完再发（原图下行量大时等很久）；缩图失败（格式解不了等）退回原图，不让看图这一步变脆弱
    if (opts?.maxWidth && opts.maxWidth > 0) {
      try {
        const image = nativeImage.createFromBuffer(buf)
        if (!image.isEmpty() && image.getSize().width > opts.maxWidth) {
          const resized = image.resize({ width: opts.maxWidth })
          return { ok: true, dataUrl: `data:image/jpeg;base64,${resized.toJPEG(80).toString("base64")}` }
        }
      } catch {
        // 退回原图
      }
    }
    return { ok: true, dataUrl: `data:${mime};base64,${buf.toString("base64")}` }
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : "读取图片失败" }
  }
}

function copyImage(file: string): { ok: boolean; error?: string } {
  if (!IMAGE_MIME[path.extname(file).toLowerCase()]) return { ok: false, error: "不是图片文件" }
  if (!fs.existsSync(file)) return { ok: false, error: "文件不存在" }
  const image = nativeImage.createFromPath(file)
  if (image.isEmpty()) return { ok: false, error: "图片无法解码" }
  clipboard.writeImage(image)
  return { ok: true }
}

async function saveImageAs(file: string): Promise<{ ok: boolean; canceled?: boolean; error?: string }> {
  const ext = path.extname(file).toLowerCase()
  if (!IMAGE_MIME[ext]) return { ok: false, error: "不是图片文件" }
  if (!fs.existsSync(file)) return { ok: false, error: "文件不存在" }
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return { ok: false, error: "窗口不可用" }
  const result = await dialog.showSaveDialog(win, {
    title: "保存图片",
    defaultPath: path.join(app.getPath("downloads"), path.basename(file)),
    filters: [{ name: "图片", extensions: [ext.slice(1)] }],
  })
  if (result.canceled || !result.filePath) return { ok: true, canceled: true }
  try {
    fs.copyFileSync(file, result.filePath)
  } catch (e: unknown) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
  return { ok: true }
}

async function openFile(file: string): Promise<{ ok: boolean; error?: string }> {
  if (!canOpenWithDefaultApp(file)) return { ok: false, error: "该类型文件不允许直接打开，请用「所在位置」" }
  if (!fs.existsSync(file)) return { ok: false, error: "文件不存在" }
  const failure = await shell.openPath(file)
  return failure ? { ok: false, error: failure } : { ok: true }
}

export function initAppChat(): void {
  ipcMain.handle("app-chat:history", (_e, sessionKey: string, query?: HistoryQuery) => callAppChatDaemon("history", { sessionKey, ...parseHistoryQuery(query) }))
  ipcMain.handle("app-chat:search", (_e, sessionKey: string, query: string) => callAppChatDaemon("search", { sessionKey, query }))
  ipcMain.handle("app-chat:send", (_e, payload: AppChatSendPayload) => sendAppChatMessage(payload))
  ipcMain.handle("app-chat:clear", (_e, target: { sessionKey?: string; channelId?: string }) => clearAppChatRecords(target))
  ipcMain.handle("app-chat:get-titles", () => getAppChatTitles())
  ipcMain.handle("app-chat:get-pins", () => getAppChatPins())
  ipcMain.handle("app-chat:set-pinned", (_e, sessionKey: string, pinned: boolean) => setAppChatSessionPinned(sessionKey, pinned === true))
  ipcMain.handle("app-chat:move-pin", (_e, sessionKey: unknown, targetKey: unknown, placement: unknown) => moveAppChatSessionPin(sessionKey, targetKey, placement))
  ipcMain.handle("app-chat:get-session-groups", () => getSessionGroupStates())
  ipcMain.handle("app-chat:set-session-group", (_e, group: unknown, patch: unknown) => setAppChatSessionGroup(group, patch))
  ipcMain.handle("app-chat:list-branches", (_e, sessionKey: string) => listSessionBranches(String(sessionKey ?? "")))
  ipcMain.handle("app-chat:switch-branch", async (_e, sessionKey: string, target: unknown) => {
    const t = parseBranchTarget(target)
    return t ? switchSessionBranch(String(sessionKey ?? ""), t) : { ok: false as const, error: "没有指定要切换的分支" }
  })
  // 分支被切换（桌面端或手机端）：让对话页马上刷新会话列表上的分支
  subscribeBranchChanged(() => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send("app-chat:branch-changed")
  })
  ipcMain.handle("app-chat:delete-session", (_e, sessionKey: string) => deleteAppChatSession(sessionKey))
  ipcMain.handle("app-chat:rename-session", (_e, sessionKey: string, name: string) => renameAppChatSession(sessionKey, name))
  ipcMain.handle("app-chat:truncate-plan", (_e, sessionKey: string, anchorId: string, mode: string) => planAppChatTruncate(sessionKey, anchorId, mode))
  ipcMain.handle("app-chat:truncate-apply", (_e, sessionKey: string, anchorId: string, mode: string) => applyAppChatTruncate(sessionKey, anchorId, mode))
  ipcMain.handle("app-chat:queue-edit", (_e, sessionKey: string, messageId: string, text: string) => editQueuedAppChatMessage(sessionKey, messageId, text))
  ipcMain.handle("app-chat:queue-remove", (_e, sessionKey: string, messageId: string) => removeQueuedAppChatMessage(sessionKey, messageId))
  ipcMain.handle("app-chat:new-temp-session", (_e, channelId: string, dir?: string) => createAppChatTempSession(channelId, dir))
  ipcMain.handle("app-chat:set-session-dir", (_e, sessionKey: string, dir: string) => setAppChatSessionDir(sessionKey, dir))
  ipcMain.handle("app-chat:usage", (_e, channelId: string) => callAppChatDaemon("usage", { channelId }))
  ipcMain.handle("app-chat:last-active", (_e, sessionKeys: string[]) => callAppChatDaemon("last-active", { sessionKeys }))
  ipcMain.handle("app-chat:save-image", (_e, bytes: ArrayBuffer, ext: string) => saveAppChatImage(bytes, ext))
  ipcMain.handle("app-chat:read-image", (_e, file: string) => readAppChatImage(file))
  ipcMain.handle("app-chat:copy-image", (_e, file: string) => copyImage(file))
  ipcMain.handle("app-chat:save-image-as", (_e, file: string) => saveImageAs(file))
  ipcMain.handle("app-chat:open-file", (_e, file: string) => openFile(file))
  ipcMain.handle("app-chat:show-in-folder", (_e, file: string) => {
    if (!fs.existsSync(file)) return { ok: false, error: "文件不存在" }
    shell.showItemInFolder(file)
    return { ok: true }
  })
}
