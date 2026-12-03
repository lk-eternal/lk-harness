import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerAgentOutboundTools } from "../src/daemon.js"
import { QuestionCard } from "../src/renderer/components/chat/ItemViews"
import type { AppChatQuestionItem } from "../src/shared/app-chat-types"

const OPTIONS = ["SUB_CHILD", "SUB_TEEN", "SUB_ADULT"]

describe("MCP send_question 工具", () => {
  const tool = () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerAgentOutboundTools(s, { taskResult: false })
    return (s as any)._registeredTools.send_question
  }

  it("multi_select 是可选的布尔参数；不传 = 单选", () => {
    const schema = tool().inputSchema
    const base = { text: "给哪些人开？", options: ["a", "b"] }
    expect(schema.safeParse(base).success).toBe(true)
    expect(schema.safeParse({ ...base, multi_select: true }).success).toBe(true)
    expect(schema.safeParse({ ...base, multi_select: false }).success).toBe(true)
    expect(schema.safeParse({ ...base, multi_select: "yes" }).success).toBe(false)
  })

  it("说明里告诉 Agent 怎么用多选、答案长什么样", () => {
    const t = tool()
    expect(t.description).toContain("multi_select")
    const desc = JSON.stringify(t.inputSchema.shape.multi_select.description ?? t.inputSchema.shape.multi_select._def?.description ?? "")
    expect(desc).toContain("、")
  })
})

describe("应用内多选题卡片", () => {
  const base: AppChatQuestionItem = {
    kind: "question", id: "q1", messageId: "q1", ts: 1, text: "给哪些人开？", options: OPTIONS, multi: true,
  }
  const render = (item: Partial<AppChatQuestionItem>) =>
    renderToStaticMarkup(createElement(QuestionCard, { item: { ...base, ...item }, onAnswer: vi.fn() }))
  const count = (html: string, re: RegExp) => (html.match(re) ?? []).length
  const checked = (html: string) => count(html, /aria-checked="true"/g)
  // 数 disabled 属性本身（提交按钮的 class 里也有 disabled: 前缀的样式，不能按子串数）
  const disabled = (html: string) => count(html, /\sdisabled=""/g)

  it("还没选：选项都是没勾的复选框，提交按钮灰着（没勾不能提交）", () => {
    const html = render({})
    expect(count(html, /role="checkbox"/g)).toBe(3)
    expect(checked(html)).toBe(0)
    // 3 个选项都能点，只有「提交」被禁用
    expect(disabled(html)).toBe(1)
    expect(html).toContain("提交")
    expect(html).toContain("可多选")
  })

  it("单选题不受影响：没有复选框、没有提交按钮", () => {
    const html = render({ multi: undefined })
    expect(count(html, /role="checkbox"/g)).toBe(0)
    expect(html).not.toContain("提交")
  })

  it("已提交、答案还在等（held：等 AI 说完 / 等其余问题）：已选的项打勾，仍可改勾，并提示还没交给 Agent", () => {
    const html = render({ answered: "SUB_CHILD、SUB_ADULT", held: true })
    expect(checked(html)).toBe(2)
    expect(html).toContain("等 AI 说完、问题都选完后一起提交")
    expect(html).toContain("更新选择")
    // 3 个选项仍可点；勾选没变，「更新选择」不可点
    expect(disabled(html)).toBe(1)
  })

  it("已交给 Agent：选项全部锁定、已选的项保持打勾，没有提交按钮", () => {
    const html = render({ answered: "SUB_TEEN、SUB_ADULT" })
    expect(checked(html)).toBe(2)
    expect(disabled(html)).toBe(3)
    expect(html).not.toContain("提交")
  })

  it("已关闭：锁定并显示关闭原因", () => {
    const html = render({ closedNote: "问题已关闭" })
    expect(checked(html)).toBe(0)
    expect(disabled(html)).toBe(3)
    expect(html).toContain("问题已关闭")
  })
})
