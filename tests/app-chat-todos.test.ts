import { describe, expect, it } from "vitest"
import type { AppChatItem, AppChatSegment, AppChatTodo } from "../src/shared/app-chat-types"
import { currentTodo, hasOpenTodos, latestTodos } from "../src/shared/app-chat-todos"

const todo = (content: string, status: string): AppChatTodo => ({ content, status })
const turn = (id: string, segments: AppChatSegment[]): AppChatItem => ({ id, kind: "assistant", ts: 1, segments, finished: true })
const user: AppChatItem = { id: "u", kind: "user", ts: 1, text: "你好" }

describe("latestTodos", () => {
  it("取最近一个带清单的回合里的清单", () => {
    const older = [todo("旧", "completed")]
    const newer = [todo("新", "in_progress")]
    const items = [
      turn("a1", [{ type: "todos", items: older }]),
      user,
      turn("a2", [{ type: "reply", text: "好" }]),
      turn("a3", [{ type: "todos", items: newer }, { type: "reply", text: "继续" }]),
    ]
    expect(latestTodos(items)).toEqual(newer)
  })

  it("最近的回合没碰清单时，沿用更早回合留下的", () => {
    const list = [todo("做 A", "pending")]
    const items = [turn("a1", [{ type: "todos", items: list }]), user, turn("a2", [{ type: "reply", text: "好" }])]
    expect(latestTodos(items)).toEqual(list)
  })

  it("整段对话都没有清单就是空", () => {
    expect(latestTodos([user, turn("a1", [{ type: "reply", text: "好" }])])).toEqual([])
    expect(latestTodos([])).toEqual([])
  })
})

describe("hasOpenTodos", () => {
  it("有进行中或没开始的就是还没做完", () => {
    expect(hasOpenTodos([todo("a", "completed"), todo("b", "in_progress")])).toBe(true)
    expect(hasOpenTodos([todo("a", "completed"), todo("b", "pending")])).toBe(true)
  })

  it("全部完成或取消，以及空清单，都不算没做完", () => {
    expect(hasOpenTodos([todo("a", "completed"), todo("b", "cancelled")])).toBe(false)
    expect(hasOpenTodos([])).toBe(false)
  })
})

describe("currentTodo", () => {
  it("进行中的优先，哪怕前面还有没开始的", () => {
    const list = [todo("a", "pending"), todo("b", "in_progress"), todo("c", "in_progress")]
    expect(currentTodo(list)?.content).toBe("b")
  })

  it("没有进行中的，取第一条没开始的", () => {
    const list = [todo("a", "completed"), todo("b", "pending"), todo("c", "pending")]
    expect(currentTodo(list)?.content).toBe("b")
  })

  it("全部做完就没有当前这一条", () => {
    expect(currentTodo([todo("a", "completed"), todo("b", "cancelled")])).toBeUndefined()
  })
})
