// ── 飞书问题卡的翻页：一次一题 ───────────────────────────────────────────
// 一次提问的几道题，卡上一次只显示一页。单选点选项、点「跳过」、手动输入框点发送，都是「这道题答完了」：
// 记下草稿，后面还有题就翻过去。多选的勾选只记下，离开本页（上一题 / 下一题 / 跳过 / 提交）才算答完。
// 草稿存在 daemon 里，任何一次整卡刷新都按草稿画回，选过的内容不会丢。

import { choosePick } from "./question-answer.js"
import type { QuestionPick } from "./question-answer.js"

/** 一道题在卡上的草稿：选了哪些选项、是否跳过、手动输入的文字，加上手动输入框是否展开 */
export interface QuestionPageDraft extends QuestionPick {
  manualOpen: boolean
}

export function emptyPageDraft(): QuestionPageDraft {
  return { picked: [], skip: false, manual: "", manualOpen: false }
}

interface PageQuestion {
  options: readonly string[]
  multi?: boolean
}

/**
 * 点一个选项：单选 = 选中它（点已选的仍是选中，回看时点同一项不会被取消）；多选 = 勾上或取消勾选。
 * 选了选项就不再是跳过，也不再有手动输入的文字。不在选项里的内容忽略。
 */
export function pickOption(question: PageQuestion, draft: QuestionPageDraft, option: string): QuestionPageDraft {
  if (!question.options.includes(option)) return draft
  const picked = question.multi ? choosePick(question, draft, option).picked : [option]
  return { ...draft, picked, skip: false, manual: "" }
}

/** 点「跳过」：这道题记为跳过，清掉选项和手动输入的文字，收起输入框 */
export function pickSkip(): QuestionPageDraft {
  return { picked: [], skip: true, manual: "", manualOpen: false }
}

/** 手动输入框点发送：写了字就以它为准，清掉选项和跳过；空的不记 */
export function pickManual(draft: QuestionPageDraft, text: string): QuestionPageDraft {
  const manual = text.trim()
  if (!manual) return draft
  return { picked: [], skip: false, manual, manualOpen: true }
}

/** 点「手动输入」：展开或收起输入框 */
export function toggleManualOpen(draft: QuestionPageDraft): QuestionPageDraft {
  return { ...draft, manualOpen: !draft.manualOpen }
}

/** 当前页的下标：游标指着的那道未决题；游标没设、或那道题已答完 / 关掉了，回到第一题 */
export function currentPageIndex(openIds: readonly string[], cursorId: string | undefined): number {
  const index = cursorId ? openIds.indexOf(cursorId) : -1
  return index < 0 ? 0 : index
}

/** 一页底部有哪些导航按钮 */
export interface PageNav {
  prev: boolean
  next: boolean
  submit: boolean
}

/**
 * 第一题只有「下一题」，中间的题有「上一题」和「下一题」，最后一题「上一题」加「提交」。
 * 只有一道题时没有上一题和下一题：单选点一下就交，不需要按钮；多选只有「提交」。
 */
export function pageNav(index: number, total: number, multi: boolean): PageNav {
  if (total <= 1) return { prev: false, next: false, submit: multi }
  const last = index >= total - 1
  return { prev: index > 0, next: !last, submit: last }
}

/** 一道题答完后卡上接着做什么：只有一道题就直接提交；后面还有题就翻过去；最后一题停留，等用户点「提交」 */
export type AfterAnswer = "submit" | "next" | "stay"

export function afterAnswer(index: number, total: number): AfterAnswer {
  if (total <= 1) return "submit"
  return index < total - 1 ? "next" : "stay"
}

/** 页上的一个控件被点了：动作和它带的参数（pick 的 i 是选项下标，say 的 text 是输入框里的字） */
export type PageAction =
  | { a: "pick"; i: number }
  | { a: "skip" }
  | { a: "man" }
  | { a: "say"; text: string }
  | { a: "prev" }
  | { a: "next" }
  | { a: "submit" }

/** 回调值里的动作；认不出的返回 undefined。say 的文字取输入框随回调带回的 input_value */
export function parsePageAction(value: { a?: unknown; i?: unknown }, inputValue?: string): PageAction | undefined {
  switch (value.a) {
    case "pick":
      return typeof value.i === "number" && Number.isInteger(value.i) && value.i >= 0 ? { a: "pick", i: value.i } : undefined
    case "say":
      return { a: "say", text: inputValue ?? "" }
    case "skip":
    case "man":
    case "prev":
    case "next":
    case "submit":
      return { a: value.a }
    default:
      return undefined
  }
}

/** 用户看到的一页：题 ID、选项、是否多选，和已记下的草稿（没动过 = 没有） */
export interface PageQuestionState extends PageQuestion {
  id: string
  draft?: QuestionPageDraft
}

/** 一次点击的结果 */
export interface PageClick {
  /** 当前页那道题改完后的草稿 */
  draft: QuestionPageDraft
  /** 之后翻到哪一页（题 ID） */
  cursorId: string
  /** 把用户看到的这几页按各自的草稿作答 */
  submit: boolean
  /** 页面要不要重画：多选勾一下客户端已经显示了，只记下就行；别的都要画 */
  redraw: boolean
}

/**
 * 点了页上的一个控件会怎样：草稿怎么改、翻到哪页、要不要提交、要不要重画。
 * questions 是用户看到的那几页（按顺序），currentId 是点的那一页的题；找不到这页（已答完 / 已关闭）返回 undefined。
 */
export function applyPageAction(
  questions: readonly PageQuestionState[],
  currentId: string,
  action: PageAction,
): PageClick | undefined {
  const index = questions.findIndex((q) => q.id === currentId)
  if (index < 0) return undefined
  const q = questions[index]
  const before = q.draft ?? emptyPageDraft()
  const stay: PageClick = { draft: before, cursorId: currentId, submit: false, redraw: true }
  const neighbor = (delta: 1 | -1): string => questions[index + delta]?.id ?? currentId
  const answered = (draft: QuestionPageDraft): PageClick => {
    const next = afterAnswer(index, questions.length)
    if (next === "submit") return { ...stay, draft, submit: true }
    return { ...stay, draft, cursorId: next === "next" ? neighbor(1) : currentId }
  }

  switch (action.a) {
    case "pick": {
      const option = q.options[action.i]
      if (option === undefined) return undefined
      const draft = pickOption(q, before, option)
      if (q.multi) return { draft, cursorId: currentId, submit: false, redraw: before.skip || before.manual !== "" }
      return answered(draft)
    }
    case "skip":
      return answered(pickSkip())
    case "say": {
      const draft = pickManual(before, action.text)
      return draft === before ? { ...stay, redraw: false } : answered(draft)
    }
    case "man":
      return { ...stay, draft: toggleManualOpen(before) }
    case "prev":
      return { ...stay, cursorId: neighbor(-1) }
    case "next":
      return { ...stay, cursorId: neighbor(1) }
    case "submit":
      return { ...stay, submit: true }
  }
}
