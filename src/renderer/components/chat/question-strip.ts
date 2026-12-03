import type { AppChatQuestionItem } from "../../../shared/app-chat-types"
import { answerKind } from "../../../shared/question-answer"

/**
 * 问题条当前显示哪一道。
 * 用户翻到的那道还在待答里就是它；否则（还没翻过、或翻到的那道已交出）取第一道没答的，全答了取第一道。
 */
export function currentQuestion(pending: readonly AppChatQuestionItem[], pickedId: string | undefined): AppChatQuestionItem | undefined {
  return pending.find((q) => q.id === pickedId) ?? pending.find((q) => !q.answered) ?? pending[0]
}

/**
 * 答完 answeredId 这一道之后要跳到哪一道：排在它后面的第一道没答的，后面没有就从头找；
 * 一道没答的都没有返回 undefined（留在原地）。刚答的这一道此时在 props 里还是没答，所以候选里不能有它
 */
export function nextUnanswered(pending: readonly AppChatQuestionItem[], answeredId: string): AppChatQuestionItem | undefined {
  const at = pending.findIndex((q) => q.id === answeredId)
  const others = [...pending.slice(at + 1), ...pending.slice(0, Math.max(at, 0))]
  return others.find((q) => !q.answered)
}

/** 上一道（delta=-1）/ 下一道（delta=1）；到头了返回 undefined，不绕圈 */
export function neighborQuestion(pending: readonly AppChatQuestionItem[], currentId: string, delta: 1 | -1): AppChatQuestionItem | undefined {
  const at = pending.findIndex((q) => q.id === currentId)
  return at < 0 ? undefined : pending[at + delta]
}

/** 聊天流里那一行只读记录的两半：题干（取第一行、去掉加粗和代码标记）和回答 */
export function questionRecordParts(item: AppChatQuestionItem): { title: string; answer: string } {
  const firstLine = item.text.split("\n").find((line) => line.trim()) ?? ""
  const title = firstLine.replace(/\*\*|`/g, "").replace(/^[#>\-\s]+/, "").trim()
  if (!item.answered) return { title, answer: item.closedNote ?? "" }
  return { title, answer: answerKind(item.answered, item.options, !!item.multi) === "skip" ? "已跳过" : item.answered }
}
