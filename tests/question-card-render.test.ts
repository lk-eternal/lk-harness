import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { QuestionCard } from "../src/renderer/components/chat/ItemViews"
import type { AppChatQuestionItem } from "../src/shared/app-chat-types"
import type { QuestionPageDraft } from "../src/shared/question-page"

const base: AppChatQuestionItem = {
  kind: "question", id: "q1", messageId: "q1", ts: 1, text: "用哪个库？", options: ["A", "B", "C"],
}
const blank: QuestionPageDraft = { picked: [], skip: false, manual: "", manualOpen: false }

const render = (item: Partial<AppChatQuestionItem> = {}, pick: Partial<QuestionPageDraft> = {}, error?: string) =>
  renderToStaticMarkup(createElement(QuestionCard, { item: { ...base, ...item }, pick: { ...blank, ...pick }, error, onAction: vi.fn(), onType: vi.fn() }))

const checkboxes = (html: string) => (html.match(/role="checkbox"/g) ?? []).length
const radios = (html: string) => (html.match(/role="radio"/g) ?? []).length
const checked = (html: string) => (html.match(/aria-checked="true"/g) ?? []).length

describe("QuestionCard：待答的一道题", () => {
  it("多选：每个选项一个方框勾选框；没有序号", () => {
    const html = render({ multi: true })
    expect(checkboxes(html)).toBe(3)
    expect(html.match(/rounded-sm/g)).toHaveLength(3)
    expect(radios(html)).toBe(0)
    expect(html).toContain('role="group"')
    expect(checked(html)).toBe(0)
    expect(html).not.toMatch(/>\d+\.</)
  })

  it("单选：每个选项一个圆圈单选钮（同一组），整张卡没有方框；没有序号", () => {
    const html = render()
    expect(radios(html)).toBe(3)
    expect(checkboxes(html)).toBe(0)
    expect(html).not.toContain("rounded-sm")
    expect(html).toContain('role="radiogroup"')
    expect(html.match(/rounded-full/g)).toHaveLength(3)
    expect(checked(html)).toBe(0)
    expect(html).not.toMatch(/>\d+\.</)
  })

  it("题干和选项原文都画出来，提示写明单选 / 可多选", () => {
    const single = render()
    expect(single).toContain("用哪个库？")
    for (const o of base.options) expect(single).toContain(`>${o}<`)
    expect(single).toContain(">单选<")
    expect(render({ multi: true })).toContain(">可多选<")
  })

  it("卡片里没有自己的提交按钮：只有选项、「跳过」和「手动输入」", () => {
    const html = render({ multi: true })
    expect(html).not.toContain("提交")
    expect(html.match(/<button/g)).toHaveLength(5)
  })

  it("草稿里选着的选项显示为已选：多选是对勾，单选是圆点", () => {
    expect(checked(render({}, { picked: ["B"] }))).toBe(1)
    expect(checked(render({ multi: true }, { picked: ["A", "C"] }))).toBe(2)
    expect(render({ multi: true }, { picked: ["A"] })).toContain("lucide-check")
    expect(render({}, { picked: ["B"] })).not.toContain("lucide-check")
  })

  it("单选题勾了多项也照画（提交时才校验）", () => {
    expect(checked(render({}, { picked: ["A", "B"] }))).toBe(2)
  })

  it("选项都能点，没有禁用的按钮", () => {
    expect(render({ multi: true }, { picked: ["A"] })).not.toMatch(/<button[^>]*disabled/)
  })
})

describe("QuestionCard 的两个出口：跳过、手动输入", () => {
  it("同一行：灰色小字的「跳过」和「手动输入」文字按钮，前面没有方框，输入框默认不展示", () => {
    const html = render()
    expect(html).toContain(">没有合适的选项？手动输入<")
    expect(html).toContain("跳过")
    expect(html).not.toContain("<textarea")
    expect(html).toContain('aria-expanded="false"')
    const row = html.slice(html.indexOf("跳过") - 400)
    expect(row.indexOf("跳过")).toBeLessThan(row.indexOf("手动输入"))
    expect(html).toContain("text-fg-faint")
  })

  it("选了「跳过」：跳过文字高亮，选项都没选；没选时不高亮", () => {
    const html = render({}, { skip: true })
    expect(checked(html)).toBe(0)
    expect(html).toMatch(/aria-pressed="true"[^>]*>跳过</)
    expect(render()).toMatch(/aria-pressed="false"[^>]*>跳过</)
  })

  it("手动输入框里有字：自动展开，字显示在里面", () => {
    const html = render({}, { manual: "都不是，我想用 D" })
    expect(html).toContain("<textarea")
    expect(html).toContain("都不是，我想用 D")
    expect(html).toContain('aria-expanded="true"')
  })

  it("点开「手动输入」：输入框展开，没有提示语", () => {
    const html = render({}, { manualOpen: true })
    expect(html).toContain("<textarea")
    expect(html).toContain('aria-expanded="true"')
    expect(html).not.toContain("placeholder")
  })

  it("输入框右边有发送图标：没写字点不了，写了字能点", () => {
    expect(render({}, { manualOpen: true })).toMatch(/<button[^>]*aria-label="发送"[^>]*disabled=""/)
    expect(render({}, { manualOpen: true, manual: "  " })).toMatch(/<button[^>]*aria-label="发送"[^>]*disabled=""/)
    expect(render({}, { manualOpen: true, manual: "自己写" })).not.toMatch(/<button[^>]*aria-label="发送"[^>]*disabled=""/)
  })

  it("输入框没展开：没有发送图标", () => {
    expect(render()).not.toContain('aria-label="发送"')
  })
})

describe("QuestionCard：已提交、还在等着交给 Agent 的题", () => {
  it("写明已提交，可以改了再提交", () => {
    const html = render({ answered: "B", held: true }, { picked: ["B"] })
    expect(html).toContain("已提交，等 AI 说完、问题都选完后一起交给 Agent")
    expect(checked(html)).toBe(1)
  })

  it("还没提交的题没有这句提示", () => {
    expect(render()).not.toContain("已提交")
  })
})

describe("QuestionCard：提交时的提示", () => {
  it("勾法有问题：红字写明原因，题干和选项照常", () => {
    const html = render({}, { picked: ["A", "B"] }, "这是单选题，只能勾一项")
    expect(html).toContain('role="alert"')
    expect(html).toContain("text-danger")
    expect(html).toContain("这是单选题，只能勾一项")
    expect(html).toContain("用哪个库？")
  })

  it("没问题时没有提示", () => {
    expect(render()).not.toContain('role="alert"')
  })
})
