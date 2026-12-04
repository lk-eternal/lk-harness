// ── 点选提问的另外两种回答 ───────────────────────────────────────────────
// 除了点选项，用户还能：
//   · 跳过：不想回答这道题。作答值固定是 SKIP_ANSWER，交给 Agent 时汇总里写明「用户选择跳过」。
//   · 手动输入：没有合适的选项，自己写一句。作答值就是用户写的文字，和点选项走同一条路径。
// 飞书卡片、应用内对话（桌面端和手机端）共用这里的约定。

import { joinChoices, readFormChoices, readFormManual, readFormSkip, splitChoices, toggleChoice } from "./question-multi.js"

/** 「跳过」这道题的作答值：显示出来也读得懂，用户自己输入这串字也只会被当成跳过，无害 */
export const SKIP_ANSWER = "[已跳过]"

/** 汇总里交给 Agent 的跳过标记：只带题干，说明是用户不想答，不是系统关的，也不是漏答——Agent 不要再追问这道题 */
export const SKIPPED_QUESTION_MARK = "[用户选择跳过，不想回答这道题]"

/** 卡片上两个出口的文案：灰色小字，不抢选项的位置 */
export const QUESTION_SKIP_LABEL = "跳过"
export const QUESTION_MANUAL_LABEL = "没有合适的选项？手动输入"
/** 飞书卡上和「跳过」并排的文字按钮，位置窄，用短的 */
export const QUESTION_MANUAL_SHORT_LABEL = "手动输入"

export function isSkipAnswer(answer: string | undefined): boolean {
  return answer === SKIP_ANSWER
}

/** 一个作答值是点选项得来的、跳过、还是用户自己输入的（不在选项里） */
export type AnswerKind = "option" | "skip" | "custom"

export function answerKind(answer: string, options: readonly string[], multi: boolean): AnswerKind {
  if (isSkipAnswer(answer)) return "skip"
  if (multi) {
    const picked = splitChoices(answer, options)
    return picked.length > 0 && joinChoices(options, picked) === answer ? "option" : "custom"
  }
  return options.includes(answer) ? "option" : "custom"
}

/** 一道题在提交前的草稿：勾了哪些选项、有没有勾「跳过」、手动输入框里写了什么 */
export interface QuestionPick {
  picked: readonly string[]
  skip: boolean
  manual: string
}

/**
 * 点一个选项后的草稿：单选 = 选中它（替换原来选的，再点一次取消）；多选 = 勾上或取消勾选。
 * 选了选项就不再是「跳过」；不在选项里的内容忽略。
 */
export function choosePick(question: { options: readonly string[]; multi?: boolean }, pick: QuestionPick, option: string): QuestionPick {
  if (!question.options.includes(option)) return pick
  const picked = question.multi
    ? toggleChoice(question.options, pick.picked, option)
    : pick.picked.includes(option) ? [] : [option]
  return { ...pick, picked, skip: false }
}

/** 点「跳过」后的草稿：勾上就清掉已选的选项（两者互斥），再点取消 */
export function toggleSkip(pick: QuestionPick): QuestionPick {
  return pick.skip ? { ...pick, skip: false } : { ...pick, picked: [], skip: true }
}

/** 草稿读出来的结果：ok:false = 勾法自相矛盾，要用户重选 */
export type FormAnswer =
  | { ok: true; answer: string }
  | { ok: false; reason: string }

/**
 * 一道题的草稿算出作答值，飞书表单和应用内问题条共用：
 *   · 手动输入框里写了字：以它为准，勾选和「跳过」忽略；
 *   · 勾了「跳过」或什么都没动：跳过；
 *   · 勾了选项：按题目顺序拼成答案。
 * 「跳过」和选项一起勾、单选题勾了多项，都算自相矛盾，不替用户猜。
 */
export function resolveAnswer(question: { options: readonly string[]; multi?: boolean }, pick: QuestionPick): FormAnswer {
  if (!pick.manual.trim()) {
    if (pick.skip && pick.picked.length > 0) return { ok: false, reason: "「跳过」和选项只能选一个" }
    if (!question.multi && pick.picked.length > 1) return { ok: false, reason: "这是单选题，只能勾一项" }
  }
  return { ok: true, answer: draftAnswer(question, pick) }
}

/** 草稿的作答值，不检查勾法冲突（草稿由 pickOption / pickSkip / pickManual 维护，三者互斥）：手动输入优先；什么都没选 = 跳过 */
export function draftAnswer(question: { options: readonly string[]; multi?: boolean }, pick: QuestionPick): string {
  const manual = pick.manual.trim()
  if (manual) return manual
  return pick.picked.length === 0 ? SKIP_ANSWER : joinChoices(question.options, pick.picked)
}

/**
 * 从飞书表单提交值读出一道题的作答（规则见 resolveAnswer）。
 * 这次提交有没有带表单内容（旧客户端不回传），由调用方先判断：这里读不到的勾选都当没勾。
 */
export function readFormAnswer(
  question: { options: readonly string[]; multi?: boolean },
  formValue: Readonly<Record<string, unknown>> | undefined,
  prefix: string,
): FormAnswer {
  return resolveAnswer(question, {
    picked: readFormChoices(question.options, formValue, prefix) ?? [],
    skip: readFormSkip(formValue, prefix),
    manual: readFormManual(formValue, prefix),
  })
}

/** 一个已有的作答值还原成草稿：点选项的还原成勾选，跳过还原成勾了「跳过」，自己写的还原成手动输入框里的字 */
export function pickFromAnswer(question: { options: readonly string[]; multi?: boolean }, answer: string | undefined): QuestionPick {
  if (!answer) return { picked: [], skip: false, manual: "" }
  const kind = answerKind(answer, question.options, !!question.multi)
  if (kind === "skip") return { picked: [], skip: true, manual: "" }
  if (kind === "custom") return { picked: [], skip: false, manual: answer }
  return { picked: question.multi ? splitChoices(answer, question.options) : [answer], skip: false, manual: "" }
}

/** 一道题答完（或被关闭）后留下的一行记录的两半：题干（取第一行、去掉加粗和代码标记）和回答。应用内聊天流和飞书卡共用 */
export function questionRecordParts(q: {
  text: string
  options: readonly string[]
  multi?: boolean
  answered?: string
  closedNote?: string
}): { title: string; answer: string } {
  const firstLine = q.text.split("\n").find((line) => line.trim()) ?? ""
  const title = firstLine.replace(/\*\*|`/g, "").replace(/^[#>\-\s]+/, "").trim()
  if (!q.answered) return { title, answer: q.closedNote ?? "" }
  return { title, answer: answerKind(q.answered, q.options, !!q.multi) === "skip" ? "已跳过" : q.answered }
}
