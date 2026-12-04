import type { AppChatQuestionItem } from "../../../shared/app-chat-types"
import { pickFromAnswer, resolveAnswer, type QuestionPick } from "../../../shared/question-answer"
import { applyPageAction, type PageAction, type QuestionPageDraft } from "../../../shared/question-page"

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
 * 草稿的形状和飞书问题卡的一样（含手动输入框是否展开），点击规则也共用（见 clickStrip）。
 */
export interface QuestionDraft extends QuestionPageDraft {
  base: string | undefined
}
export type QuestionDrafts = Readonly<Record<string, QuestionDraft>>

/** 这道题现在的草稿：用户改过且作答值没变就是改的那份，否则从已有的作答值还原（没作答是空白；自己写的回答还原后输入框是开着的） */
export function draftOf(drafts: QuestionDrafts, q: AppChatQuestionItem): QuestionPageDraft {
  const draft = drafts[q.id]
  if (draft && draft.base === q.answered) return draft
  const pick = pickFromAnswer(q, q.answered)
  return { ...pick, manualOpen: pick.manual !== "" }
}

/** 改这道题草稿的一部分 */
export function editDraft(drafts: QuestionDrafts, q: AppChatQuestionItem, change: Partial<QuestionPageDraft>): QuestionDrafts {
  return { ...drafts, [q.id]: { ...draftOf(drafts, q), ...change, base: q.answered } }
}

/**
 * 在手动输入框里敲字：敲了字就以它为准，已选的选项和跳过当场清掉（和点发送一样的规则，只是还没算答完，所以不翻页）。
 * 全是空白不算敲了字，已选的保留，否则误敲一个空格就会让这题按跳过交出。
 */
export function typeManual(drafts: QuestionDrafts, q: AppChatQuestionItem, text: string): QuestionDrafts {
  return editDraft(drafts, q, text.trim() === "" ? { manual: text } : { picked: [], skip: false, manual: text })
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

/** 点了问题条里的一个控件之后：新的草稿、翻到哪一题、要不要提交 */
export interface StripClick {
  drafts: QuestionDrafts
  cursorId: string
  submit: boolean
}

/**
 * 点问题条里的一个控件会怎样：单选点选项、点「跳过」、手动输入发送都算这道题答完，后面还有题就翻过去，最后一题直接提交；
 * 多选勾选只记下。规则和飞书问题卡是同一份（applyPageAction），两端不会各走各的。
 * currentId 是点的那一题；它不在待答里（已交出、已关闭）返回 undefined。
 */
export function clickStrip(
  pending: readonly AppChatQuestionItem[],
  drafts: QuestionDrafts,
  currentId: string,
  action: PageAction,
): StripClick | undefined {
  const current = pending.find((q) => q.id === currentId)
  const pages = pending.map((q) => ({ id: q.id, options: q.options, multi: q.multi, draft: draftOf(drafts, q) }))
  const click = applyPageAction(pages, currentId, action)
  if (!current || !click) return undefined
  return { drafts: editDraft(drafts, current, click.draft), cursorId: click.cursorId, submit: click.submit }
}

export { questionRecordParts } from "../../../shared/question-answer"
