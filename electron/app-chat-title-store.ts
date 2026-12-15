// ── 应用内对话：会话标题的存取 ─────────────────────────────────────────
// 标题存在本机 JSON 里（userData/app-chat-titles.json），对话页拿它当会话名。
// 谁来写：手动改名（覆盖）、生成标题（app-chat-title.ts）、AI 自己起的标题 / 兜底标题（只在还没有标题时写）。
// 清空记录 / 删除会话时一并清掉，下一条消息会重新起。
// 这个模块只管存取，不依赖引擎，提示词组装也能直接用（不会把引擎一起拖进来）。

import * as fs from "node:fs"
import * as path from "node:path"
import { app, BrowserWindow } from "electron"
import { broadcastLog } from "./ui-logger"
import { channelIdFromSessionKey } from "../src/shared/channel-types"
import { appChatSessionId } from "../src/shared/app-chat-types"
import { projectIdFromSessionKey } from "../src/shared/project-types"

export const MAX_TITLE_CHARS = 30

let cache: Record<string, string> | null = null
/** 正在起标题的会话；清空/删除/手动改名会把它摘掉，迟到的结果据此作废 */
export const inflight = new Map<string, symbol>()
const titleListeners = new Set<(titles: Record<string, string>) => void>()

export function subscribeAppChatTitles(listener: (titles: Record<string, string>) => void): () => void {
  titleListeners.add(listener)
  return () => { titleListeners.delete(listener) }
}

function titlesFile(): string {
  return path.join(app.getPath("userData"), "app-chat-titles.json")
}

export function titles(): Record<string, string> {
  if (cache) return cache
  const file = titlesFile()
  if (!fs.existsSync(file)) {
    cache = {}
    return cache
  }
  try {
    cache = JSON.parse(fs.readFileSync(file, "utf-8")) as Record<string, string>
  } catch (e: unknown) {
    broadcastLog(`[AppChat] 会话标题文件损坏，已忽略: ${e instanceof Error ? e.message : String(e)}`, "WARN")
    cache = {}
  }
  return cache
}

export function persistAndNotify(): void {
  fs.writeFileSync(titlesFile(), JSON.stringify(titles(), null, 2), "utf-8")
  const snapshot = getAppChatTitles()
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send("app-chat:titles", snapshot)
  for (const fn of titleListeners) {
    try { fn(snapshot) } catch { /* ignore */ }
  }
}

export function getAppChatTitles(): Record<string, string> {
  return { ...titles() }
}

/** 这个会话已经有标题了吗 */
export function hasAppChatTitle(sessionKey: string): boolean {
  return Boolean(titles()[appChatSessionId(sessionKey)])
}

export function removeAppChatTitle(sessionKey: string): void {
  const id = appChatSessionId(sessionKey)
  inflight.delete(id)
  if (!(id in titles())) return
  delete titles()[id]
  persistAndNotify()
}

/** 手动改名：覆盖自动标题并作废正在起的那次；留空等于删掉标题，恢复自动命名 */
export function renameAppChatTitle(sessionKey: string, name: string): void {
  const title = Array.from(name.trim()).slice(0, MAX_TITLE_CHARS).join("")
  if (!title) {
    removeAppChatTitle(sessionKey)
    return
  }
  const id = appChatSessionId(sessionKey)
  inflight.delete(id)
  titles()[id] = title
  persistAndNotify()
}

export function removeAppChatChannelTitles(channelId: string): void {
  const owner = channelId.toLowerCase()
  for (const id of [...inflight.keys()]) {
    if (channelIdFromSessionKey(id) === owner) inflight.delete(id)
  }
  const stale = Object.keys(titles()).filter((id) => channelIdFromSessionKey(id) === owner)
  if (stale.length === 0) return
  for (const id of stale) delete titles()[id]
  persistAndNotify()
}

/** 取标题文本的第一行，去掉两头的引号、标点；超过上限按字截断 */
export function normalizeTitle(raw: string): string {
  const firstLine = raw.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ""
  const cleaned = firstLine
    .replace(/^[#"'“”‘’「」『』《》\s]+/, "")
    .replace(/["'“”‘’「」『』《》。.!！?？,，、;；:：…\s]+$/, "")
  return Array.from(cleaned).slice(0, MAX_TITLE_CHARS).join("")
}

/**
 * 只在会话还没有标题时写入（AI 自己起的标题、兜底标题走这里）：已经有了（用户手动改过名、别人先写了）就不动。
 * 项目会话不写：它的名字就是项目名。返回是否真的写入了。
 */
export function setAppChatTitleIfAbsent(sessionKey: string, raw: string): boolean {
  if (projectIdFromSessionKey(sessionKey)) return false
  const id = appChatSessionId(sessionKey)
  if (titles()[id]) return false
  const title = normalizeTitle(raw)
  if (!title) return false
  titles()[id] = title
  persistAndNotify()
  return true
}
