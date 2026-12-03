import type { AppChatQuestionItem } from "../../../shared/app-chat-types"
import { answerKind, pickFromAnswer, resolveAnswer, type QuestionPick } from "../../../shared/question-answer"

/**
 * 问题条当前显示哪一道。
 * 用户翻到的那道还在待答里就是它；否则（还没翻过、或翻到的那道已交出）取第一道没答的，全答了取第一道。
 */
export function currentQuestion(pending: readonly AppChatQuestionItem[], pickedId: string | undefined): AppChatQuestionItem | undefined {
  return pending.find((q) => q.id === pickedId) ?? pending.find((q) => !q.answered) ?? pending[0]
}

/**
 * 问题条里一道待答题的草稿。base 是写下它时这道题已有的作答值：
 * 作答值变了（提交后更新、另一端改了），草稿作废，重新从作答值还原。
 */
export interface QuestionDraft extends QuestionPick {
  base: string | undefined
}
export type QuestionDrafts = Readonly<Record<string, QuestionDraft>>

/** 这道题现在的草稿：用户改过且作答值没变就是改的那份，否则从已有的作答值还原（没作答是空白） */
export function draftOf(drafts: QuestionDrafts, q: AppChatQuestionItem): QuestionPick {
  const draft = drafts[q.id]
  return draft && draft.base === q.answered ? draft : pickFromAnswer(q, q.answered)
}

/** 改这道题草稿的一部分 */
export function editDraft(drafts: QuestionDrafts, q: AppChatQuestionItem, change: Partial<QuestionPick>): QuestionDrafts {
  return { ...drafts, [q.id]: { ...draftOf(drafts, q), ...change, base: q.answered } }
}

/** 草稿里有没有动过：勾了选项、勾了跳过、或写了字 */
export function isFilled(pick: QuestionPick): boolean {
  return pick.picked.length > 0 || pick.skip || pick.manual.trim() !== ""
}

/** 一次提交要交出去的答案（messageId 是作答时路由用的题 ID） */
export type SubmitPlan =
  | { ok: true; answers: Array<{ messageId: string; answer: string }> }
  | { ok: false; errors: Record<string, string>; firstId: string }

/**
 * 把所有待答题的草稿算成一次提交：没动的题按跳过，作答值和已有的一样的不重复交。
 * 任何一道题勾法自相矛盾就整批不交，errors 按题 ID 给出要提示的话，firstId 是第一道有问题的题。
 */
export function planSubmit(pending: readonly AppChatQuestionItem[], drafts: QuestionDrafts): SubmitPlan {
  const errors: Record<string, string> = {}
  const answers: Array<{ messageId: string; answer: string }> = []
  for (const q of pending) {
    const r = resolveAnswer(q, draftOf(drafts, q))
    if (!r.ok) errors[q.id] = r.reason
    else if (r.answer !== q.answered) answers.push({ messageId: q.messageId, answer: r.answer })
  }
  const firstId = pending.find((q) => q.id in errors)?.id
  return firstId === undefined ? { ok: true, answers } : { ok: false, errors, firstId }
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
