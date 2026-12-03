import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import ChatItemList from "../src/renderer/components/chat/ChatItemList"
import QuestionStrip from "../src/renderer/components/chat/QuestionStrip"
import { QuestionRecord } from "../src/renderer/components/chat/ItemViews"
import { currentQuestion, neighborQuestion, nextUnanswered, questionRecordParts } from "../src/renderer/components/chat/question-strip"
import MobileItemList from "../src/mobile/MobileItems"
import { SKIP_ANSWER } from "../src/shared/question-answer"
import { isUndeliveredQuestion, pendingQuestions, type AppChatItem, type AppChatQuestionItem, type AppChatSegment } from "../src/shared/app-chat-types"

const q = (id: string, over: Partial<AppChatQuestionItem> = {}): AppChatQuestionItem => ({
  kind: "question", id, ts: 1, messageId: id, text: `题目${id}`, options: ["甲", "乙"], ...over,
})
/** 已选、还没交给 Agent（等其余题）：仍算待回答 */
const held = (id: string): AppChatQuestionItem => q(id, { answered: "甲", held: true })
/** 已交出：不再待回答 */
const delivered = (id: string): AppChatQuestionItem => q(id, { answered: "乙" })
const closed = (id: string): AppChatQuestionItem => q(id, { closedNote: "问题已关闭" })

describe("待回答的问题", () => {
  it("没选的、已选但还没交出的算待回答；已交出、已关闭的不算", () => {
    expect(isUndeliveredQuestion(q("a"))).toBe(true)
    expect(isUndeliveredQuestion(held("a"))).toBe(true)
    expect(isUndeliveredQuestion(delivered("a"))).toBe(false)
    expect(isUndeliveredQuestion(closed("a"))).toBe(false)
    expect(isUndeliveredQuestion({ ...held("a"), closedNote: "问题已关闭" })).toBe(false)
  })

  it("不是问题的记录不算", () => {
    expect(isUndeliveredQuestion({ kind: "text", id: "t", ts: 1, text: "x" })).toBe(false)
  })

  it("pendingQuestions 只取待回答的，保持记录顺序", () => {
    const items: AppChatItem[] = [q("a"), delivered("b"), { kind: "text", id: "t", ts: 1, text: "x" }, held("c"), closed("d")]
    expect(pendingQuestions(items).map((i) => i.id)).toEqual(["a", "c"])
  })
})

describe("问题条：当前题和翻页", () => {
  const pending = [held("a"), q("b"), q("c")]

  it("翻到的那道还在待答里：就是它", () => {
    expect(currentQuestion(pending, "c")?.id).toBe("c")
    expect(currentQuestion(pending, "a")?.id).toBe("a")
  })

  it("没翻过、或翻到的那道已经交出：取第一道没答的", () => {
    expect(currentQuestion(pending, undefined)?.id).toBe("b")
    expect(currentQuestion(pending, "gone")?.id).toBe("b")
  })

  it("全答完了取第一道；没有待答的返回 undefined", () => {
    expect(currentQuestion([held("a"), held("b")], undefined)?.id).toBe("a")
    expect(currentQuestion([], undefined)).toBeUndefined()
  })

  it("答完一道跳到它后面第一道没答的", () => {
    expect(nextUnanswered(pending, "b")?.id).toBe("c")
    expect(nextUnanswered([q("a"), q("b"), q("c")], "a")?.id).toBe("b")
  })

  it("后面没有没答的就从头找；刚答的这一道在 props 里还是没答，不能又跳回它自己", () => {
    expect(nextUnanswered([q("a"), q("b"), held("c")], "c")?.id).toBe("a")
    expect(nextUnanswered([q("a")], "a")).toBeUndefined()
  })

  it("一道没答的都没有：留在原地", () => {
    expect(nextUnanswered([held("a"), q("b")], "b")).toBeUndefined()
  })

  it("上一题 / 下一题：到头了不绕圈", () => {
    expect(neighborQuestion(pending, "b", -1)?.id).toBe("a")
    expect(neighborQuestion(pending, "b", 1)?.id).toBe("c")
    expect(neighborQuestion(pending, "a", -1)).toBeUndefined()
    expect(neighborQuestion(pending, "c", 1)).toBeUndefined()
    expect(neighborQuestion(pending, "none", 1)).toBeUndefined()
  })
})

describe("问题条渲染", () => {
  const render = (items: AppChatItem[]) => renderToStaticMarkup(createElement(QuestionStrip, { items, onAnswer: vi.fn() }))

  it("没有待回答的题：什么都不画", () => {
    expect(render([])).toBe("")
    expect(render([delivered("a"), closed("b")])).toBe("")
  })

  it("只有一道：画出题干和选项，没有「第几题」和翻页按钮", () => {
    const html = render([q("a")])
    expect(html).toContain("题目a")
    expect(html).toContain("甲")
    expect(html).not.toContain("题</span>")
    expect(html).not.toContain('title="上一题"')
  })

  it("已交出的题不进问题条", () => {
    const html = render([delivered("a"), q("b")])
    expect(html).toContain("题目b")
    expect(html).not.toContain("题目a")
  })

  it("多道：显示「第 2/3 题」和已答数，当前是第一道没答的", () => {
    const html = render([held("a"), q("b"), q("c")])
    expect(html).toContain("第 2/3 题")
    expect(html).toContain("已答 1")
  })

  it("待答的题都渲染着，只藏起非当前的（翻走再翻回来，勾了一半的多选不丢）", () => {
    const html = render([held("a"), q("b"), q("c")])
    for (const id of ["a", "b", "c"]) expect(html).toContain(`题目${id}`)
    expect(html.match(/class="hidden"/g)).toHaveLength(2)
  })

  it("翻页按钮：在第一道时上一题禁用，在中间两个都可用", () => {
    const first = render([q("a"), q("b")])
    expect(first).toMatch(/title="上一题"[^>]*disabled=""/)
    expect(first).not.toMatch(/title="下一题"[^>]*disabled=""/)
    const middle = render([held("a"), q("b"), q("c")])
    expect(middle).not.toMatch(/title="上一题"[^>]*disabled=""/)
    expect(middle).not.toMatch(/title="下一题"[^>]*disabled=""/)
  })
})

describe("聊天流里的问题记录", () => {
  const record = (item: AppChatQuestionItem) => renderToStaticMarkup(createElement(QuestionRecord, { item }))

  it("点选的回答：一行里有题干和回答", () => {
    const html = record(delivered("a"))
    expect(html).toContain("题目a")
    expect(html).toContain("乙")
  })

  it("跳过显示成「已跳过」，不露出内部的作答值", () => {
    const html = record(q("a", { answered: SKIP_ANSWER }))
    expect(html).toContain("已跳过")
    expect(html).not.toContain(SKIP_ANSWER)
  })

  it("手动输入的回答原样显示", () => {
    expect(record(q("a", { answered: "都不是，我想换个思路" }))).toContain("都不是，我想换个思路")
  })

  it("被关闭、没答的：显示关闭说明", () => {
    expect(record(closed("a"))).toContain("问题已关闭")
  })

  it("题干取第一行，去掉加粗和代码标记", () => {
    const parts = questionRecordParts(q("a", { text: "\n**需求 1**：选 `A` 还是 B？\n第二行说明", answered: "甲" }))
    expect(parts).toEqual({ title: "需求 1：选 A 还是 B？", answer: "甲" })
  })

  const assistant = (segments: AppChatSegment[]): AppChatItem => ({ kind: "assistant", id: "as1", ts: 2, finished: true, segments })
  const listProps = { loading: false, hasMore: false, loadingEarlier: false, onLoadEarlier: () => {}, busy: false, onCommand: () => {} }
  const desktop = (items: AppChatItem[]) => renderToStaticMarkup(createElement(ChatItemList, { items, ...listProps }))
  const mobile = (items: AppChatItem[]) => renderToStaticMarkup(createElement(MobileItemList, {
    items, ...listProps, sessionKey: "chan::demo", baseUrl: "http://x", token: "t",
  }))

  for (const [name, render] of [["电脑端", desktop], ["手机端", mobile]] as const) {
    describe(name, () => {
      it("独立的待回答问题不在流里出现", () => {
        const html = render([{ kind: "user", id: "u1", ts: 1, text: "你好" }, q("a")])
        expect(html).toContain("你好")
        expect(html).not.toContain("题目a")
      })

      it("独立的、已答完的问题在流里是一行记录", () => {
        const html = render([delivered("a")])
        expect(html).toContain("题目a")
        expect(html).toContain("乙")
        expect(html).not.toContain("role=\"checkbox\"")
      })

      it("回合卡里引用的待回答问题不画，前后的回复照常", () => {
        const html = render([
          assistant([{ type: "reply", text: "先问你几个问题" }, { type: "item", itemId: "a" }, { type: "reply", text: "答完我继续" }]),
          q("a"),
        ])
        expect(html).toContain("先问你几个问题")
        expect(html).toContain("答完我继续")
        expect(html).not.toContain("题目a")
      })

      it("回合卡里引用的、已答完的问题留在原位置，是一行记录", () => {
        const html = render([
          assistant([{ type: "reply", text: "先问你几个问题" }, { type: "item", itemId: "a" }, { type: "reply", text: "答完我继续" }]),
          delivered("a"),
        ])
        expect(html).toContain("题目a")
        expect(html.indexOf("先问你几个问题")).toBeLessThan(html.indexOf("题目a"))
        expect(html.indexOf("题目a")).toBeLessThan(html.indexOf("答完我继续"))
      })
    })
  }
})
