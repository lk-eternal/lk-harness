/**
 * 群会话第一轮给 AI 的群信息：群名、群成员、机器人自己、主用户。
 * 只给项目的专属群会话（项目的主聊天是私聊，没有群）。名单向 daemon 要，飞书只有它连着；
 * 取不到就不给，不挡这一轮。
 */
import { chatIdFromSessionKey, parseChatKey } from "../src/shared/channel-types.js"
import type { GroupInfoReply } from "../src/shared/group-info.js"
import { getProject } from "../src/shared/project-store.js"
import { projectGroupChatMatches, projectIdFromSessionKey } from "../src/shared/project-types.js"
import type { EnvelopeGroup } from "../src/shared/turn-envelope.js"
import { httpPost, readLockFile } from "./daemon-client"
import type { PromptAssemblyContext } from "./prompt-assembler"
import { broadcastLog } from "./ui-logger"

const GROUP_INFO_TIMEOUT_MS = 10_000

/** 项目专属群会话的群信息；不是这种会话、或取不到，返回 undefined。不抛出 */
export async function groupForFirstTurn(ctx: PromptAssemblyContext): Promise<EnvelopeGroup | undefined> {
  const sessionKey = ctx.sessionKey
  if (!sessionKey) return undefined
  const chatKey = chatIdFromSessionKey(sessionKey)
  try {
    const projectId = projectIdFromSessionKey(sessionKey)
    const project = projectId ? getProject(projectId) : undefined
    if (!project || !projectGroupChatMatches(project, chatKey)) return undefined

    const lock = readLockFile()
    if (!lock?.port) return undefined
    const reply = (await httpPost(`http://127.0.0.1:${lock.port}/api/group-info`, { chatId: chatKey }, GROUP_INFO_TIMEOUT_MS)) as GroupInfoReply | null
    if (!reply?.ok) {
      broadcastLog(`[Agent] 群信息没取到，这一轮不带 (${chatKey}): ${reply?.error ?? "daemon 没有回复"}`, "WARN")
      return undefined
    }
    return {
      id: parseChatKey(chatKey).chatId,
      name: reply.name,
      at: Date.now(),
      self: reply.bot,
      mainUser: reply.mainUser,
      members: reply.members ?? [],
    }
  } catch (e: unknown) {
    broadcastLog(`[Agent] 群信息没取到，这一轮不带 (${chatKey}): ${e instanceof Error ? e.message : String(e)}`, "WARN")
    return undefined
  }
}
