import { describe, expect, it } from "vitest"
import { planChatTruncate } from "../src/shared/chat-truncate"
import type { AppChatItem } from "../src/shared/app-chat-types"

const user = (id: string, text: string, extra: Record<string, unknown> = {}): AppChatItem =>
  ({ id, ts: 1, kind: "user", text, ...extra }) as AppChatItem

const assistant = (id: string, reply: string, extra: Record<string, unknown> = {}): AppChatItem =>
  ({ id, ts: 2, kind: "assistant", finished: true, segments: [{ type: "reply", text: reply }], ...extra }) as AppChatItem

describe("planChatTruncate：删除", () => {
  const items = [user("u1", "第一问"), assistant("a1", "第一答"), user("u2", "第二问"), assistant("a2", "第二答")]

  it("从锚点起截断：保留区轮次只到锚点之前", () => {
    const r = planChatTruncate(items, "u2", "delete")
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.cutIndex).toBe(2)
    expect(r.plan.removedCount).toBe(2)
    expect(r.plan.trigger).toBeUndefined()
    expect(r.plan.retainedTurns).toEqual([
      { role: "user", text: "第一问", at: 1 },
      { role: "assistant", text: "第一答", at: 2 },
    ])
    expect(r.plan.primingTurns).toEqual(r.plan.retainedTurns)
  })

  it("锚点不存在：拒绝", () => {
    const r = planChatTruncate(items, "nope", "delete")
    expect(r).toMatchObject({ ok: false })
  })

  it("排队中的用户消息：拒绝（走暂存区）", () => {
    const queued = [user("u1", "在忙", { queued: true })]
    expect(planChatTruncate(queued, "u1", "delete")).toMatchObject({ ok: false, error: expect.stringContaining("暂存区") })
  })

  it("没完成的 AI 回复：拒绝", () => {
    const live = [user("u1", "问"), assistant("a1", "答", { finished: false })]
    expect(planChatTruncate(live, "a1", "delete")).toMatchObject({ ok: false })
  })

  it("问题/图片/提示这类记录：拒绝在本处删除", () => {
    const withNotice = [user("u1", "问"), { id: "n1", ts: 3, kind: "notice", text: "提示" } as AppChatItem]
    expect(planChatTruncate(withNotice, "n1", "delete")).toMatchObject({ ok: false })
    const withImage = [user("u1", "问"), { id: "im1", ts: 3, kind: "image", path: "C:\\a.png" } as AppChatItem]
    expect(planChatTruncate(withImage, "im1", "delete")).toMatchObject({ ok: false })
  })

  it("还有没回答完的问题：整场拒绝", () => {
    const pending = [
      user("u1", "问"),
      { id: "q1", ts: 3, kind: "question", messageId: "q1", text: "选哪个", options: ["甲", "乙"] } as AppChatItem,
      assistant("a1", "答"),
    ]
    expect(planChatTruncate(pending, "u1", "delete")).toMatchObject({ ok: false, error: expect.stringContaining("问题") })
  })
})

describe("planChatTruncate：重新回答", () => {
  const items = [
    user("u1", "第一问"),
    assistant("a1", "第一答"),
    user("u2", "第二问", { images: ["D:\\shot.png"] }),
    assistant("a2", "第二答"),
    user("u3", "第三问"),
    assistant("a3", "第三答"),
  ]

  it("切点落在回复前最近的用户消息，trigger 带原文与图片", () => {
    const r = planChatTruncate(items, "a2", "regen")
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.cutIndex).toBe(2)
    expect(r.plan.removedCount).toBe(4)
    expect(r.plan.trigger).toEqual({ text: "第二问", images: ["D:\\shot.png"] })
    expect(r.plan.retainedTurns.map((t) => t.text)).toEqual(["第一问", "第一答"])
  })

  it("对用户消息点重新回答：拒绝", () => {
    expect(planChatTruncate(items, "u2", "regen")).toMatchObject({ ok: false })
  })

  it("回复前面没有用户消息：拒绝", () => {
    const lone = [assistant("a1", "答")]
    expect(planChatTruncate(lone, "a1", "regen")).toMatchObject({ ok: false, error: expect.stringContaining("找不到") })
  })
})

describe("planChatTruncate：保留轮次怎么拼", () => {
  it("用户图片走标记、回复多段合并、已交付问题进历史、提示不进", () => {
    const items: AppChatItem[] = [
      user("u1", "带图", { images: ["D:\\a.png"] }),
      {
        id: "a1", ts: 2, kind: "assistant", finished: true,
        segments: [
          { type: "thinking", text: "想想" },
          { type: "reply", text: "第一段" },
          { type: "tools", tools: [{ name: "x", status: "ok" }] },
          { type: "reply", text: "第二段" },
        ],
      },
      { id: "q1", ts: 4, kind: "question", messageId: "q1", text: "选哪个", options: ["甲"], answered: "甲" },
      { id: "n1", ts: 5, kind: "notice", text: "系统提示" },
      { id: "t1", ts: 6, kind: "text", text: "独立文本" },
      user("u2", "截掉我"),
      assistant("a2", "截掉的答"),
    ]
    const r = planChatTruncate(items, "u2", "delete")
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.retainedTurns).toEqual([
      { role: "user", text: "[图片已保存: D:\\a.png]\n带图", at: 1 },
      { role: "assistant", text: "第一段\n\n第二段", at: 2 },
      { role: "user", text: "问：选哪个\n答：甲", at: 4 },
      { role: "assistant", text: "独立文本", at: 6 },
    ])
  })

  it("带入新会话的历史截尾：最近 30 轮（与供应商搬运同一上限）", () => {
    const items: AppChatItem[] = []
    for (let i = 0; i < 25; i++) {
      items.push(user(`u${i}`, `问${i}`), assistant(`a${i}`, `答${i}`))
    }
    items.push(user("last", "删我"))
    const r = planChatTruncate(items, "last", "delete")
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.retainedTurns).toHaveLength(50)
    expect(r.plan.primingTurns).toHaveLength(30)
    expect(r.plan.primingTurns[0].text).toBe("问10")
    expect(r.plan.primingTurns.at(-1)?.text).toBe("答24")
  })

  it("孤儿内联记录：保留区里只被截断方引用过的算入删除数，还被保留方引用的不算", () => {
    const file = (id: string): AppChatItem => ({ id, ts: 3, kind: "file", path: `D:\\${id}.txt`, name: `${id}.txt` }) as AppChatItem
    const items: AppChatItem[] = [
      user("u1", "问1"),
      assistant("a1", "答1", { segments: [{ type: "reply", text: "答1" }, { type: "item", itemId: "f1" }] }),
      file("f1"),
      file("im1"),
      user("u2", "问2"),
      assistant("a2", "答2", { segments: [{ type: "reply", text: "答2" }, { type: "item", itemId: "im1" }, { type: "item", itemId: "f1" }] }),
    ]
    const r = planChatTruncate(items, "u2", "delete")
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.orphanIds).toEqual(["im1"])
    expect(r.plan.removedCount).toBe(3) // u2、a2 两条尾巴 + im1 一条孤儿
  })
})
