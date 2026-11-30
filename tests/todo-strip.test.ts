import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import type { AppChatItem, AppChatTodo } from "../src/shared/app-chat-types"
import TodoStrip from "../src/renderer/components/chat/TodoStrip"

const todo = (content: string, status: string): AppChatTodo => ({ content, status })
const turnWith = (todos: AppChatTodo[]): AppChatItem => ({ id: "a1", kind: "assistant", ts: 1, segments: [{ type: "todos", items: todos }], finished: false })
const render = (items: AppChatItem[]) => renderToStaticMarkup(createElement(TodoStrip, { items }))
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()

describe("TodoStrip", () => {
  it("折叠时只显示进度和当前这一条，其余条目不出现", () => {
    const t = text(render([turnWith([todo("读代码", "completed"), todo("改渲染", "in_progress"), todo("跑测试", "pending")])]))
    expect(t).toContain("1/3")
    expect(t).toContain("改渲染")
    expect(t).not.toContain("读代码")
    expect(t).not.toContain("跑测试")
  })

  it("没有进行中的，显示第一条没开始的", () => {
    const t = text(render([turnWith([todo("读代码", "completed"), todo("改渲染", "pending")])]))
    expect(t).toContain("1/2")
    expect(t).toContain("改渲染")
  })

  it("全部完成或取消后不显示", () => {
    expect(render([turnWith([todo("读代码", "completed"), todo("跑测试", "cancelled")])])).toBe("")
  })

  it("没有清单时不显示", () => {
    expect(render([])).toBe("")
  })
})
