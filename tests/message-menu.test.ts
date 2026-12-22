import { describe, expect, it, vi } from "vitest"
import type { AppChatItem } from "../src/shared/app-chat-types"
import { assistantReplyText } from "../src/shared/app-chat-types"
import type { ContextMenuItem } from "../src/renderer/popup-menu"
import { buildMessageMenu, itemCopyText, searchQueryOf, type MessageMenuActions } from "../src/renderer/components/chat/message-menu"

const labels = (items: ContextMenuItem[]) => items.map((i) => (i === "separator" ? "-" : i.label))
const actions = (): MessageMenuActions => ({ searchText: vi.fn(), openLink: vi.fn() })
const run = (item: ContextMenuItem) => {
  if (item !== "separator") item.onSelect?.()
}

describe("assistantReplyText", () => {
  it("只取回复段（不含思考、工具），段间空一行", () => {
    expect(assistantReplyText([
      { type: "thinking", text: "想一想" },
      { type: "reply", text: "第一段" },
      { type: "tools", tools: [] },
      { type: "reply", text: "第二段" },
      { type: "item", itemId: "x" },
    ])).toBe("第一段\n\n第二段")
  })
  it("没有回复段：空串", () => {
    expect(assistantReplyText([{ type: "thinking", text: "想" }])).toBe("")
  })
})

describe("itemCopyText：「复制整条消息」复制什么", () => {
  const base = { id: "1", ts: 1 }
  it("用户消息、系统文字取 text；AI 取回复段；其它没有", () => {
    expect(itemCopyText({ ...base, kind: "user", text: "你好" } as AppChatItem)).toBe("你好")
    expect(itemCopyText({ ...base, kind: "text", text: "系统说" } as AppChatItem)).toBe("系统说")
    expect(itemCopyText({ ...base, kind: "assistant", finished: true, segments: [{ type: "reply", text: "答复" }] } as AppChatItem)).toBe("答复")
    expect(itemCopyText({ ...base, kind: "image", path: "C:\\a.png" } as AppChatItem)).toBe("")
    expect(itemCopyText({ ...base, kind: "file", path: "C:\\a.txt", name: "a.txt" } as unknown as AppChatItem)).toBe("")
  })
})

describe("searchQueryOf：选中的文字 → 搜索词", () => {
  it("换行、连续空白折成一个空格，去首尾", () => {
    expect(searchQueryOf("  foo\n\n  bar\tbaz  ")).toBe("foo bar baz")
  })
  it("太长的截断到 100 字", () => {
    expect(searchQueryOf("字".repeat(300))).toHaveLength(100)
  })
  it("全是空白：空串", () => {
    expect(searchQueryOf(" \n\t ")).toBe("")
  })
})

describe("buildMessageMenu：聊天消息上的右键菜单", () => {
  it("什么都没有（没选字、不是链接、消息没文字）：空，不拦截右键", () => {
    expect(buildMessageMenu({ selection: "", messageText: "" }, actions())).toEqual([])
    expect(buildMessageMenu({ selection: "  \n ", messageText: "" }, actions())).toEqual([])
  })

  it("只有消息文字：复制整条消息", () => {
    const items = buildMessageMenu({ selection: "", messageText: "全文" }, actions())
    expect(labels(items)).toEqual(["复制整条消息"])
    expect(items[0]).toMatchObject({ copyText: "全文" })
  })

  it("选中了文字：复制（原样，不折空白）、在本会话中搜索「词」，再分隔线、复制整条消息", () => {
    const a = actions()
    const items = buildMessageMenu({ selection: "foo\nbar", messageText: "全文" }, a)
    expect(labels(items)).toEqual(["复制", "在本会话中搜索「foo bar」", "-", "复制整条消息"])
    expect(items[0]).toMatchObject({ copyText: "foo\nbar" })
    run(items[1])
    expect(a.searchText).toHaveBeenCalledWith("foo bar")
  })

  it("菜单里的搜索词太长只显示前 20 字，搜的还是完整的词", () => {
    const a = actions()
    const text = "甲".repeat(50)
    const items = buildMessageMenu({ selection: text, messageText: "" }, a)
    expect(labels(items)[1]).toBe(`在本会话中搜索「${"甲".repeat(20)}…」`)
    run(items[1])
    expect(a.searchText).toHaveBeenCalledWith(text)
  })

  it("没有搜索条的地方不给搜索项", () => {
    const items = buildMessageMenu({ selection: "abc", messageText: "" }, { openLink: vi.fn() })
    expect(labels(items)).toEqual(["复制"])
  })

  it("http 链接：打开 / 复制地址", () => {
    const a = actions()
    const items = buildMessageMenu({ selection: "", linkUrl: "https://example.com/x", messageText: "" }, a)
    expect(labels(items)).toEqual(["在系统浏览器中打开链接", "复制链接地址"])
    run(items[0])
    expect(a.openLink).toHaveBeenCalledWith("https://example.com/x")
    expect(items[1]).toMatchObject({ copyText: "https://example.com/x" })
  })

  it("非 http 的链接（file:、javascript:）不给", () => {
    for (const linkUrl of ["file:///C:/x", "javascript:alert(1)", "mailto:a@b.c"]) {
      expect(buildMessageMenu({ selection: "", linkUrl, messageText: "" }, actions()), linkUrl).toEqual([])
    }
  })

  it("三组都有：选中文字 | 链接 | 整条消息，组间各一条分隔线", () => {
    const items = buildMessageMenu({ selection: "x", linkUrl: "https://a.com", messageText: "全文" }, actions())
    expect(labels(items)).toEqual(["复制", "在本会话中搜索「x」", "-", "在系统浏览器中打开链接", "复制链接地址", "-", "复制整条消息"])
  })

  it("可删的消息：重新回答 + 删除这条消息，点了按 id 回调", () => {
    const a = { ...actions(), deleteItem: vi.fn(), regenItem: vi.fn() }
    const items = buildMessageMenu(
      { selection: "", messageText: "全文", itemAction: { id: "a1", canRegen: true } },
      a,
    )
    expect(labels(items)).toEqual(["复制整条消息", "-", "重新回答", "删除这条消息"])
    run(items[2])
    expect(a.regenItem).toHaveBeenCalledWith("a1")
    run(items[3])
    expect(a.deleteItem).toHaveBeenCalledWith("a1")
  })

  it("用户消息（不可重答）：只有删除；自定义重答文案（从这里重新回答）原样用", () => {
    const a = { ...actions(), deleteItem: vi.fn(), regenItem: vi.fn() }
    const userItems = buildMessageMenu(
      { selection: "", messageText: "", itemAction: { id: "u1", canRegen: false } },
      a,
    )
    expect(labels(userItems)).toEqual(["删除这条消息"])

    const midItems = buildMessageMenu(
      { selection: "", messageText: "", itemAction: { id: "a0", canRegen: true, regenLabel: "从这里重新回答" } },
      a,
    )
    expect(labels(midItems)).toEqual(["从这里重新回答", "删除这条消息"])
  })

  it("调用方没接删除/重答回调时不给这两项", () => {
    const items = buildMessageMenu(
      { selection: "", messageText: "全文", itemAction: { id: "a1", canRegen: true } },
      actions(),
    )
    expect(labels(items)).toEqual(["复制整条消息"])
  })
})
