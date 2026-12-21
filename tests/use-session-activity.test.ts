import { describe, expect, it } from "vitest"
import { applyItem, type Entry } from "../src/renderer/components/chat/useSessionActivity"
import type { AppChatItem } from "../src/shared/app-chat-types"

/**
 * 未读绿点的判定：只有「亲眼看着它从活卡收口」的回合才算未读。
 * 老卡的事后改动（闲置 30 分钟保活结束时撤「保活中」标记、Resume 补发收口）不是新回复，
 * 以前会冒出凭空的未读绿点。
 */

const base: Entry = { sessionKey: "k", awaiting: false, unread: false }
const turn = (id: string, finished: boolean): AppChatItem => ({ kind: "assistant", id, ts: 1, segments: [], finished })
const text = (id: string): AppChatItem => ({ kind: "text", id, ts: 1, text: "独立消息" })

describe("回合收口算不算未读", () => {
  it("看着它活过、没看着它收口：未读，活卡记录清掉", () => {
    const live = applyItem(base, turn("a1", false), false)
    expect(live).toMatchObject({ liveCardId: "a1", unread: false })
    const done = applyItem(live, turn("a1", true), false)
    expect(done).toMatchObject({ liveCardId: undefined, unread: true })
  })

  it("看着它收口（正在看这个会话）：不算未读", () => {
    const live = applyItem(base, turn("a1", false), true)
    expect(applyItem(live, turn("a1", true), true).unread).toBe(false)
  })

  it("老卡的事后更新（从没见过它活着）：不亮绿点", () => {
    const updated = applyItem(base, turn("a0", true), false)
    expect(updated.unread).toBe(false)
    expect(updated.liveCardId).toBeUndefined()
  })

  it("老卡更新插进来时不误清正在跑的那张卡：它之后收口仍能算未读", () => {
    const live = applyItem(base, turn("a1", false), false)
    const afterOld = applyItem(live, turn("a0", true), false)
    expect(afterOld).toMatchObject({ liveCardId: "a1", unread: false })
    expect(applyItem(afterOld, turn("a1", true), false).unread).toBe(true)
  })

  it("同一张卡重复收到收口事件（Resume 补发）：第二次不再触发，第一次已置的未读不被清回滚", () => {
    const live = applyItem(base, turn("a1", false), false)
    const done = applyItem(live, turn("a1", true), false)
    expect(done.unread).toBe(true)
    const again = applyItem(done, turn("a1", true), false)
    expect(again.unread).toBe(true)
    expect(again.liveCardId).toBeUndefined()
  })

  it("独立文字消息照旧算未读（它没有活卡阶段）", () => {
    expect(applyItem(base, text("t1"), false).unread).toBe(true)
    expect(applyItem(base, text("t1"), true).unread).toBe(false)
  })

  it("用户消息只置等待回应，不直接亮绿点", () => {
    const user: AppChatItem = { kind: "user", id: "u1", ts: 1, text: "你好" }
    expect(applyItem(base, user, false)).toMatchObject({ awaiting: true, unread: false })
  })
})
