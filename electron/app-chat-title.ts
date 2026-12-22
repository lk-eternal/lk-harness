// ── 应用内对话：会话摘要标题 ─────────────────────────────────────────
// 会话起了标题后存在本机 JSON 里，对话页拿它当会话名（存取见 app-chat-title-store）。
// 标题由会话内的 AI 自己起：还没有标题时，每轮提示词末尾会提醒它调用 set_session_title
//（见 prompt-assembler 的 sessionTitleHint，所有引擎统一）。
// 宿主不再单独花一次请求生成标题，也不再用第一条消息的开头兜底；
// AI 一直不起就一直提醒，界面继续显示目录名，用户也可以手动改名。
// 清空记录 / 删除会话时一并清掉，下一条消息会重新提醒 AI 起。

export {
  getAppChatTitles,
  hasAppChatTitle,
  removeAppChatChannelTitles,
  removeAppChatTitle,
  renameAppChatTitle,
  setAppChatTitleIfAbsent,
  subscribeAppChatTitles,
} from "./app-chat-title-store"
