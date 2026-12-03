// ── 点选提问的另外两种回答 ───────────────────────────────────────────────
// 除了点选项，用户还能：
//   · 跳过：不想回答这道题。作答值固定是 SKIP_ANSWER，交给 Agent 时汇总里写明「用户选择跳过」。
//   · 手动输入：没有合适的选项，自己写一句。作答值就是用户写的文字，和点选项走同一条路径。
// 飞书卡片、应用内对话（桌面端和手机端）共用这里的约定。

import { joinChoices, readFormChoices, readFormManual, readFormSkip, splitChoices } from "./question-multi.js"

/** 「跳过」这道题的作答值：显示出来也读得懂，用户自己输入这串字也只会被当成跳过，无害 */
export const SKIP_ANSWER = "[已跳过]"

/** 汇总里交给 Agent 的跳过标记：只带题干，说明是用户不想答，不是系统关的，也不是漏答——Agent 不要再追问这道题 */
export const SKIPPED_QUESTION_MARK = "[用户选择跳过，不想回答这道题]"

/** 卡片上两个出口的文案：灰色小字，不抢选项的位置 */
export const QUESTION_SKIP_LABEL = "跳过"
export const QUESTION_MANUAL_LABEL = "没有合适的选项？手动输入"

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

/** 飞书题表单里一道题读出来的结果：conflict = 勾法自相矛盾，要用户重选 */
export type FormAnswer =
  | { ok: true; answer: string }
  | { ok: false; reason: string }

/**
 * 从飞书表单提交值读出一道题的作答：
 *   · 手动输入框里写了字：以它为准，勾选和「跳过」忽略；
 *   · 勾了「跳过」或什么都没动：跳过；
 *   · 勾了选项：按题目顺序拼成答案。
 * 「跳过」和选项一起勾、单选题勾了多项，都算自相矛盾，不替用户猜。
 * 这次提交有没有带表单内容（旧客户端不回传），由调用方先判断：这里读不到的勾选都当没勾。
 */
export function readFormAnswer(
  question: { options: readonly string[]; multi?: boolean },
  formValue: Readonly<Record<string, unknown>> | undefined,
  prefix: string,
): FormAnswer {
  const manual = readFormManual(formValue, prefix)
  if (manual) return { ok: true, answer: manual }
  const picked = readFormChoices(question.options, formValue, prefix) ?? []
  if (readFormSkip(formValue, prefix) && picked.length > 0) return { ok: false, reason: "「跳过」和选项只能选一个" }
  if (!question.multi && picked.length > 1) return { ok: false, reason: "这是单选题，只能勾一项" }
  return { ok: true, answer: picked.length === 0 ? SKIP_ANSWER : joinChoices(question.options, picked) }
}
