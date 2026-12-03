import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { QuestionCard } from "../src/renderer/components/chat/ItemViews"
import type { AppChatQuestionItem } from "../src/shared/app-chat-types"
import { SKIP_ANSWER } from "../src/shared/question-answer"

const base: AppChatQuestionItem = {
  kind: "question", id: "q1", messageId: "q1", ts: 1, text: "用哪个库？", options: ["A", "B", "C"],
}

const render = (item: Partial<AppChatQuestionItem>) =>
  renderToStaticMarkup(createElement(QuestionCard, { item: { ...base, ...item }, onAnswer: vi.fn() }))

/** 渲染出来被禁用的按钮数 */
const disabledCount = (html: string) => (html.match(/<button[^>]*disabled/g) ?? []).length
const buttonCount = (html: string) => (html.match(/<button/g) ?? []).length

describe("QuestionCard 的几种状态", () => {
  it("还没选：选项都能点，没有提示", () => {
    const html = render({})
    // 3 个选项 + 灰字的「跳过」「手动输入」
    expect(buttonCount(html)).toBe(5)
    expect(disabledCount(html)).toBe(0)
    expect(html).not.toContain("一起提交")
  })

  it("已选、答案还在等（held：等 AI 说完 / 等其余问题）：选项仍能点（可以改选），并提示还没交给 Agent", () => {
    const html = render({ answered: "B", held: true })
    expect(disabledCount(html)).toBe(0)
    expect(html).toContain("等 AI 说完、问题都选完后一起提交")
    // 选中的那个有对勾
    expect(html).toContain("lucide-check")
  })

  it("已交给 Agent（answered 且没有 held）：全部锁定，没有等待提示", () => {
    const html = render({ answered: "B" })
    expect(buttonCount(html)).toBe(3)
    expect(disabledCount(html)).toBe(3)
    expect(html).not.toContain("一起提交")
  })

  it("旧记录没有 held 字段，等同已交给 Agent", () => {
    expect(disabledCount(render({ answered: "A" }))).toBe(3)
  })

  it("已关闭：锁定并显示关闭原因", () => {
    const html = render({ closedNote: "问题已关闭" })
    expect(disabledCount(html)).toBe(3)
    expect(html).toContain("问题已关闭")
  })

  it("选了、等其余问题的期间被关闭：锁定，且不再提示等待", () => {
    const html = render({ answered: "A", held: true, closedNote: "问题已关闭" })
    expect(disabledCount(html)).toBe(3)
    expect(html).not.toContain("一起提交")
  })
})

describe("QuestionCard 的两个出口：跳过、手动输入", () => {
  it("还没选：灰色小字的「跳过」「手动输入」，输入框默认不展示", () => {
    const html = render({})
    expect(html).toContain(">跳过<")
    expect(html).toContain(">没有合适的选项？手动输入<")
    expect(html).not.toContain("<input")
    expect(html).toContain('aria-expanded="false"')
    // 灰色小字、没有边框：「跳过」不带边框 / 背景样式，和选项按钮区分开
    const skip = html.match(/<button[^>]*>跳过<\/button>/)?.[0] ?? ""
    expect(skip).not.toBe("")
    expect(skip).not.toMatch(/border|bg-/)
    expect(html).toContain("text-fg-faint")
  })

  it("已选、答案还在等：还能改主意，出口仍在", () => {
    const html = render({ answered: "B", held: true })
    expect(html).toContain(">跳过<")
    expect(html).toContain(">没有合适的选项？手动输入<")
  })

  it("已交给 Agent / 已关闭：出口消失", () => {
    for (const item of [{ answered: "B" }, { closedNote: "问题已关闭" }, { answered: "A", held: true, closedNote: "问题已关闭" }]) {
      const html = render(item)
      expect(html).not.toContain(">跳过<")
      expect(html).not.toContain("手动输入")
    }
  })

  it("答案是跳过：写明已跳过，没有选项被高亮", () => {
    const html = render({ answered: SKIP_ANSWER })
    expect(html).toContain("已跳过")
    expect(html).not.toContain("lucide-check")
  })

  it("答案是自己输入的文字（不在选项里）：显示出来，没有选项被高亮", () => {
    const html = render({ answered: "都不是，我想用 D", held: true })
    expect(html).toContain("你的回答：都不是，我想用 D")
    expect(html).not.toContain("lucide-check")
  })

  it("答案是点选项得来的：不显示「你的回答」", () => {
    const html = render({ answered: "B", held: true })
    expect(html).not.toContain("你的回答")
    expect(html).not.toContain("已跳过")
  })
})

describe("多选 QuestionCard 的两个出口", () => {
  const multi = { multi: true, options: ["甲", "乙", "丙"] }
  const checked = (html: string) => (html.match(/aria-checked="true"/g) ?? []).length

  it("未提交：勾选框之外有「跳过」「手动输入」，输入框默认不展示", () => {
    const html = render(multi)
    expect(html).toContain(">跳过<")
    expect(html).toContain(">没有合适的选项？手动输入<")
    expect(html).not.toContain("<input")
  })

  it("点选项提交的答案还原成勾选", () => {
    expect(checked(render({ ...multi, answered: "甲、丙", held: true }))).toBe(2)
  })

  it("自己输入的文字不会被当成勾选（哪怕文字里碰巧含选项）：显示成「你的回答」", () => {
    const html = render({ ...multi, answered: "甲 加上别的", held: true })
    expect(checked(html)).toBe(0)
    expect(html).toContain("你的回答：甲 加上别的")
  })

  it("跳过：没有勾选，写明已跳过", () => {
    const html = render({ ...multi, answered: SKIP_ANSWER, held: true })
    expect(checked(html)).toBe(0)
    expect(html).toContain("已跳过")
  })

  it("已交给 Agent：出口消失", () => {
    const html = render({ ...multi, answered: "甲" })
    expect(html).not.toContain(">跳过<")
  })
})
