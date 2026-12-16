// ── 应用内对话：会话摘要标题 ─────────────────────────────────────────
// 会话的第一条文字消息发出后，给会话起一个短标题，存在本机 JSON 里，对话页拿它当会话名（存取见 app-chat-title-store）。
// 怎么起看引擎：
//   · Cursor SDK 引擎：不再单独花一次请求让模型写标题。每轮提示词会提醒 AI 自己调 set_session_title 起名（见 prompt-assembler），
//     这里只留一个兜底：等 SDK_TITLE_FALLBACK_MS 还没有标题（AI 没起、或没挂这个工具），就拿第一条消息的开头当标题。
//   · 其他引擎（Pi 等）：照旧用该会话所属 Agent 的引擎补全一次生成。
// 清空记录 / 删除会话时一并清掉，下一条消息会重新起。生成失败只记日志，会话名继续显示目录名，下一条消息再试。

import { app } from "electron"
import { getAgentResource, getChannel } from "./config-store"
import { getAgentEngine } from "./agent-engine"
import { broadcastLog } from "./ui-logger"
import { channelIdFromSessionKey } from "../src/shared/channel-types"
import { appChatSessionId } from "../src/shared/app-chat-types"
import { projectIdFromSessionKey } from "../src/shared/project-types"
import { initSessionModelStore, getSessionOverride } from "../src/shared/session-model-store.js"
import { initSessionResourceStore, resolveResourceForSession } from "../src/shared/session-resource-store.js"
import { inflight, normalizeTitle, persistAndNotify, titles } from "./app-chat-title-store"

export {
  getAppChatTitles,
  hasAppChatTitle,
  removeAppChatChannelTitles,
  removeAppChatTitle,
  renameAppChatTitle,
  setAppChatTitleIfAbsent,
  subscribeAppChatTitles,
} from "./app-chat-title-store"

const MAX_SOURCE_CHARS = 500
/** 兜底标题取第一条消息开头的字数；超出加省略号 */
const FALLBACK_TITLE_CHARS = 16
/** SDK 引擎：给 AI 这么久自己起标题，到点还没有就用兜底 */
export const SDK_TITLE_FALLBACK_MS = 120_000

function buildPrompt(firstMessage: string): string {
  return [
    "为下面这条用户消息起一个会话标题。",
    "要求：不超过 16 个字，与消息使用同一种语言，只输出标题本身，不加引号、标点或任何解释。",
    "",
    "用户消息：",
    firstMessage.slice(0, MAX_SOURCE_CHARS),
  ].join("\n")
}

function resolveSessionEngine(sessionKey: string) {
  const channel = getChannel(channelIdFromSessionKey(sessionKey))
  if (!channel) throw new Error("会话所属通道不存在")
  const userData = app.getPath("userData")
  initSessionModelStore(userData)
  initSessionResourceStore(userData)
  const resource = getAgentResource(resolveResourceForSession(sessionKey, channel.agentResourceId) ?? channel.agentResourceId)
  return { channel, resource, engine: getAgentEngine(resource) }
}

async function generate(sessionKey: string, firstMessage: string): Promise<string> {
  const { channel, resource, engine } = resolveSessionEngine(sessionKey)
  if (!engine.complete) throw new Error(`引擎「${engine.kind}」不支持文本补全`)
  const model = getSessionOverride(sessionKey, resource.id)?.model?.trim() || channel.model?.trim() || ""
  const r = await engine.complete({ resource, model, prompt: buildPrompt(firstMessage) })
  if (!r.ok) throw new Error(r.error || "模型调用失败")
  const title = normalizeTitle(r.text ?? "")
  if (!title) throw new Error("模型没有返回可用的标题")
  return title
}

/** 兜底标题：第一条消息里第一行像样的文字（跳过 [图片已保存: …] 这类附件占位行），太长截断加省略号 */
export function fallbackTitle(firstMessage: string): string {
  const lines = firstMessage.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const line = lines.find((l) => !/^\[[^\]]*已保存[^\]]*\]$/.test(l)) ?? lines[0] ?? ""
  const title = normalizeTitle(line)
  const chars = Array.from(title)
  return chars.length > FALLBACK_TITLE_CHARS ? `${chars.slice(0, FALLBACK_TITLE_CHARS).join("")}…` : title
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * 会话还没有标题、也没在起时，取第一条文字消息起标题并保存；loadFirstMessage 只在确实需要时才调用。
 * 项目会话不起：它的名字就是项目名（见 appChatSessionName），不花一次模型调用去生成一个不会显示的标题。
 */
export async function ensureAppChatTitle(sessionKey: string, loadFirstMessage: () => Promise<string | undefined>): Promise<void> {
  if (projectIdFromSessionKey(sessionKey)) return
  const id = appChatSessionId(sessionKey)
  if (titles()[id] || inflight.has(id)) return
  const token = Symbol(id)
  inflight.set(id, token)
  try {
    const firstMessage = await loadFirstMessage()
    if (!firstMessage) return
    const engineKind = resolveSessionEngine(sessionKey).engine.kind
    if (engineKind === "cursor-sdk" || engineKind === "antigravity") {
      // 不另花一次请求：AI 会在第一轮里自己调 set_session_title；等不到就用第一条消息的开头
      await sleep(SDK_TITLE_FALLBACK_MS)
      if (inflight.get(id) !== token || titles()[id]) return
      const title = fallbackTitle(firstMessage)
      if (!title) return
      titles()[id] = title
      persistAndNotify()
      return
    }
    const title = await generate(sessionKey, firstMessage)
    if (inflight.get(id) !== token) return
    titles()[id] = title
    persistAndNotify()
  } catch (e: unknown) {
    broadcastLog(`[AppChat] 生成会话标题失败: ${e instanceof Error ? e.message : String(e)}`, "WARN")
  } finally {
    if (inflight.get(id) === token) inflight.delete(id)
  }
}
