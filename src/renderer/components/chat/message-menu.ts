import { assistantReplyText, type AppChatItem } from "../../../shared/app-chat-types"
import { isHttpUrl } from "../../../shared/preview-url"
import type { ContextMenuItem } from "../../popup-menu"

/** 一条记录「复制整条消息」复制的文字：用户消息、AI 的回复（不含思考和工具）、系统文字；其它（问题、图片、文件、提示）没有 */
export function itemCopyText(item: AppChatItem): string {
  switch (item.kind) {
    case "user":
    case "text":
      return item.text
    case "assistant":
      return assistantReplyText(item.segments)
    default:
      return ""
  }
}

/** 搜索词最长多少字、菜单项里最多显示多少字 */
const SEARCH_QUERY_MAX = 100
const SEARCH_LABEL_MAX = 20

/** 选中的文字变成搜索词：换行和连续空白折成一个空格（搜索按空白拆词，每个词都要命中），太长的截断 */
export function searchQueryOf(selection: string): string {
  return selection.replace(/\s+/g, " ").trim().slice(0, SEARCH_QUERY_MAX).trim()
}

function searchLabel(query: string): string {
  const shown = query.length > SEARCH_LABEL_MAX ? `${query.slice(0, SEARCH_LABEL_MAX)}…` : query
  return `在本会话中搜索「${shown}」`
}

export interface MessageMenuTarget {
  /** 右键位置附近选中的文字（没选中为空） */
  selection: string
  /** 右键点在链接上时的链接地址 */
  linkUrl?: string
  /** 这条消息「复制整条消息」要复制的文字；没有可复制的就是空 */
  messageText: string
  /** 这条是可删除/重新回答的已投递消息（用户消息或已完成的 AI 回复）时给出；canRegen=false 时只有删除 */
  itemAction?: { id: string; canRegen: boolean; regenLabel?: string }
}

export interface MessageMenuActions {
  /** 没有搜索条的地方不给「搜索」项 */
  searchText?(query: string): void
  openLink(url: string): void
  /** 删除这条消息（截断语义由调用方处理） */
  deleteItem?(id: string): void
  /** 对这条 AI 回复重新回答 */
  regenItem?(id: string): void
}

/**
 * 聊天消息上的右键菜单。几组，有哪组出哪组，组间用分隔线：
 * 选中了文字 → 复制、在本会话中搜索；点在 http 链接上 → 打开、复制地址；这条消息有文字 → 复制整条消息；
 * 这条是可删的已投递消息 → 重新回答（仅 AI 回复）、删除这条消息。
 * 一项都没有返回空：不拦截右键，交给原生菜单。
 */
export function buildMessageMenu(target: MessageMenuTarget, actions: MessageMenuActions): ContextMenuItem[] {
  const groups: ContextMenuItem[][] = []

  const query = searchQueryOf(target.selection)
  if (query) {
    const group: ContextMenuItem[] = [{ label: "复制", copyText: target.selection }]
    const search = actions.searchText
    if (search) group.push({ label: searchLabel(query), onSelect: () => search(query) })
    groups.push(group)
  }

  const link = target.linkUrl
  if (link && isHttpUrl(link)) {
    groups.push([
      { label: "在系统浏览器中打开链接", onSelect: () => actions.openLink(link) },
      { label: "复制链接地址", copyText: link },
    ])
  }

  if (target.messageText) {
    groups.push([{ label: "复制整条消息", copyText: target.messageText }])
  }

  const act = target.itemAction
  if (act && (actions.deleteItem || actions.regenItem)) {
    const group: ContextMenuItem[] = []
    if (act.canRegen && actions.regenItem) {
      const regenItem = actions.regenItem
      group.push({ label: act.regenLabel ?? "重新回答", onSelect: () => regenItem(act.id) })
    }
    if (actions.deleteItem) {
      const deleteItem = actions.deleteItem
      group.push({ label: "删除这条消息", onSelect: () => deleteItem(act.id) })
    }
    if (group.length > 0) groups.push(group)
  }

  return groups.flatMap((g, i) => (i === 0 ? g : ["separator" as const, ...g]))
}
