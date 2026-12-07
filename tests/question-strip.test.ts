import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import ChatItemList from "../src/renderer/components/chat/ChatItemList"
import QuestionStrip from "../src/renderer/components/chat/QuestionStrip"
import { QuestionRecord } from "../src/renderer/components/chat/ItemViews"
import {
  clickStrip, currentQuestion, draftOf, editDraft, isFilled, planSubmit, questionRecordParts, typeManual, type QuestionDrafts,
} from "../src/renderer/components/chat/question-strip"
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
})

describe("问题条的草稿：勾选、跳过、输入只改本地，提交前随便改", () => {
  const multi = (id: string, over: Partial<AppChatQuestionItem> = {}) => q(id, { multi: true, options: ["甲", "乙", "丙"], ...over })
  const none: QuestionDrafts = {}

  it("没改过：没作答的题是空白，已提交的题从已有的作答值还原", () => {
    expect(draftOf(none, q("a"))).toEqual({ picked: [], skip: false, manual: "", manualOpen: false })
    expect(draftOf(none, held("a"))).toEqual({ picked: ["甲"], skip: false, manual: "", manualOpen: false })
    expect(draftOf(none, q("a", { answered: SKIP_ANSWER, held: true }))).toMatchObject({ skip: true })
    // 自己写的回答还原出来，输入框是开着的
    expect(draftOf(none, q("a", { answered: "都不是", held: true }))).toMatchObject({ manual: "都不是", manualOpen: true })
  })

  it("改一部分：其余保持，各题的草稿互不影响", () => {
    const d1 = editDraft(none, multi("a"), { picked: ["甲", "丙"] })
    const d2 = editDraft(d1, multi("a"), { manual: "补一句" })
    expect(draftOf(d2, multi("a"))).toMatchObject({ picked: ["甲", "丙"], skip: false, manual: "补一句" })
    expect(draftOf(d2, multi("b"))).toEqual({ picked: [], skip: false, manual: "", manualOpen: false })
  })

  it("作答值变了（提交后更新、另一端改了）：之前的草稿作废，从新的作答值还原", () => {
    const drafts = editDraft(none, multi("a"), { picked: ["乙"] })
    expect(draftOf(drafts, multi("a")).picked).toEqual(["乙"])
    // 提交后这道题有了作答值（等 AI 说完、还没交出）：显示的是提交的内容
    expect(draftOf(drafts, multi("a", { answered: "甲、丙", held: true })).picked).toEqual(["甲", "丙"])
  })

  it("改已提交的题：改的是还原出来的那份，其余保留", () => {
    const item = multi("a", { answered: "甲、丙", held: true })
    const drafts = editDraft(none, item, { skip: false, picked: ["甲"] })
    expect(draftOf(drafts, item)).toMatchObject({ picked: ["甲"], skip: false, manual: "" })
  })

  it("在手动输入框里敲字：已选的选项和跳过当场清掉，文字原样记下（不去掉两端空白）", () => {
    const picked = editDraft(none, multi("a"), { picked: ["甲", "丙"], manualOpen: true })
    expect(draftOf(typeManual(picked, multi("a"), "补一"), multi("a"))).toMatchObject({ picked: [], skip: false, manual: "补一", manualOpen: true })
    const skipped = editDraft(none, q("a"), { skip: true, manualOpen: true })
    expect(draftOf(typeManual(skipped, q("a"), "写点 "), q("a"))).toMatchObject({ skip: false, manual: "写点 " })
  })

  it("敲的全是空白：不算敲了字，已选的保留", () => {
    const picked = editDraft(none, q("a"), { picked: ["甲"], manualOpen: true })
    expect(draftOf(typeManual(picked, q("a"), "  "), q("a"))).toMatchObject({ picked: ["甲"], manual: "  " })
  })

  it("isFilled：勾了选项、勾了跳过、写了字都算动过；空白和纯空白字符不算", () => {
    expect(isFilled({ picked: [], skip: false, manual: "" })).toBe(false)
    expect(isFilled({ picked: [], skip: false, manual: "  \n" })).toBe(false)
    expect(isFilled({ picked: ["甲"], skip: false, manual: "" })).toBe(true)
    expect(isFilled({ picked: [], skip: true, manual: "" })).toBe(true)
    expect(isFilled({ picked: [], skip: false, manual: "写了" })).toBe(true)
  })
})

describe("问题条的点击：规则和飞书问题卡是同一份", () => {
  const multi = (id: string) => q(id, { multi: true, options: ["甲", "乙", "丙"] })
  const pick = (i: number) => ({ a: "pick" as const, i })
  const a = q("a")
  const three = [a, q("b"), q("c")]

  it("单选点选项：记下这题的选择，翻到下一题，还不提交", () => {
    const click = clickStrip(three, {}, "a", pick(1))
    expect(click).toMatchObject({ cursorId: "b", submit: false })
    expect(draftOf(click!.drafts, a)).toMatchObject({ picked: ["乙"], skip: false })
  })

  it("点「跳过」：这题记为跳过，翻到下一题", () => {
    const click = clickStrip(three, {}, "a", { a: "skip" })
    expect(click).toMatchObject({ cursorId: "b", submit: false })
    expect(draftOf(click!.drafts, a)).toMatchObject({ picked: [], skip: true })
  })

  it("手动输入发送：文字（去掉两端空白）记下并翻页；空的不记也不翻页", () => {
    const sent = clickStrip(three, {}, "a", { a: "say", text: "  自己写  " })
    expect(sent).toMatchObject({ cursorId: "b", submit: false })
    expect(draftOf(sent!.drafts, a)).toMatchObject({ manual: "自己写", manualOpen: true })
    const blank = clickStrip(three, {}, "a", { a: "say", text: "  " })
    expect(blank).toMatchObject({ cursorId: "a", submit: false })
    expect(draftOf(blank!.drafts, a)).toEqual(draftOf({}, a))
  })

  it("最后一题：单选点选项、点跳过、手动输入发送都直接提交，停在这题", () => {
    expect(clickStrip(three, {}, "c", pick(0))).toMatchObject({ cursorId: "c", submit: true })
    expect(clickStrip(three, {}, "c", { a: "skip" })).toMatchObject({ cursorId: "c", submit: true })
    expect(clickStrip(three, {}, "c", { a: "say", text: "自己写" })).toMatchObject({ cursorId: "c", submit: true })
  })

  it("只有一道单选题：点一下就提交", () => {
    expect(clickStrip([a], {}, "a", pick(0))).toMatchObject({ cursorId: "a", submit: true })
  })

  it("多选勾选：只记下，不翻页不提交；再点同一项取消", () => {
    const m = multi("a")
    const pending = [m, q("b")]
    const first = clickStrip(pending, {}, "a", pick(0))
    expect(first).toMatchObject({ cursorId: "a", submit: false })
    const second = clickStrip(pending, first!.drafts, "a", pick(2))
    expect(second).toMatchObject({ cursorId: "a", submit: false })
    expect(draftOf(second!.drafts, m).picked).toEqual(["甲", "丙"])
    expect(draftOf(clickStrip(pending, second!.drafts, "a", pick(0))!.drafts, m).picked).toEqual(["丙"])
  })

  it("上一题 / 下一题只动当前题，不提交；到头了停在原地", () => {
    expect(clickStrip(three, {}, "b", { a: "prev" })).toMatchObject({ cursorId: "a", submit: false })
    expect(clickStrip(three, {}, "b", { a: "next" })).toMatchObject({ cursorId: "c", submit: false })
    expect(clickStrip(three, {}, "a", { a: "prev" })?.cursorId).toBe("a")
    expect(clickStrip(three, {}, "c", { a: "next" })?.cursorId).toBe("c")
  })

  it("点「提交」：要提交，停在这题，勾选保留", () => {
    const m = multi("a")
    const drafts = clickStrip([m], {}, "a", pick(1))!.drafts
    const click = clickStrip([m], drafts, "a", { a: "submit" })
    expect(click).toMatchObject({ cursorId: "a", submit: true })
    expect(draftOf(click!.drafts, m).picked).toEqual(["乙"])
  })

  it("回看已选的单选题再点同一项：仍是选中，不会被取消", () => {
    const first = clickStrip(three, {}, "a", pick(0))!
    const again = clickStrip(three, first.drafts, "a", pick(0))!
    expect(draftOf(again.drafts, a).picked).toEqual(["甲"])
  })

  it("点的那题不在待答里（已交出、已关闭）：什么都不做", () => {
    expect(clickStrip(three, {}, "gone", pick(0))).toBeUndefined()
  })
})

describe("问题条的提交计划：一次交出所有待答题", () => {
  const plan = (pending: AppChatQuestionItem[], drafts: QuestionDrafts = {}) => planSubmit(pending, drafts)

  it("勾了的按勾选交，没动的按跳过交，每题一条，用题的 messageId 路由", () => {
    const a = q("a", { messageId: "msg_a" })
    const b = q("b", { messageId: "msg_b", multi: true, options: ["甲", "乙", "丙"] })
    const c = q("c", { messageId: "msg_c" })
    let drafts = editDraft({}, a, { picked: ["乙"] })
    drafts = editDraft(drafts, b, { picked: ["丙", "甲"] })
    expect(plan([a, b, c], drafts)).toEqual({
      ok: true,
      answers: [
        { messageId: "msg_a", answer: "乙" },
        { messageId: "msg_b", answer: "甲、丙" },
        { messageId: "msg_c", answer: SKIP_ANSWER },
      ],
    })
  })

  it("手动输入写了字以它为准；勾了「跳过」交跳过", () => {
    const a = q("a")
    const b = q("b")
    let drafts = editDraft({}, a, { picked: ["甲"], manual: "  自己写  " })
    drafts = editDraft(drafts, b, { skip: true })
    expect(plan([a, b], drafts)).toEqual({
      ok: true,
      answers: [{ messageId: "a", answer: "自己写" }, { messageId: "b", answer: SKIP_ANSWER }],
    })
  })

  it("已提交、没改的题不重复交；改了的才交", () => {
    const a = held("a")
    const b = q("b", { answered: "乙", held: true })
    expect(plan([a, b])).toEqual({ ok: true, answers: [] })
    expect(plan([a, b], editDraft({}, b, { picked: ["甲"] }))).toEqual({ ok: true, answers: [{ messageId: "b", answer: "甲" }] })
  })

  it("任何一道勾法自相矛盾就整批不交：按题 ID 给提示，firstId 是排在最前面的那道", () => {
    const a = q("a")
    const b = q("b")
    const c = q("c")
    let drafts = editDraft({}, a, { picked: ["甲"] })
    drafts = editDraft(drafts, b, { picked: ["甲", "乙"] })
    drafts = editDraft(drafts, c, { picked: ["甲"], skip: true })
    expect(plan([a, b, c], drafts)).toEqual({
      ok: false,
      errors: { b: "这是单选题，只能勾一项", c: "「跳过」和选项只能选一个" },
      firstId: "b",
    })
  })

  it("没有待答的题：什么都不交", () => {
    expect(plan([])).toEqual({ ok: true, answers: [] })
  })
})

describe("问题条渲染", () => {
  const render = (items: AppChatItem[]) => renderToStaticMarkup(createElement(QuestionStrip, { items, onAnswer: vi.fn() }))

  it("没有待回答的题：什么都不画", () => {
    expect(render([])).toBe("")
    expect(render([delivered("a"), closed("b")])).toBe("")
  })

  it("只有一道单选：画出题干和选项，没有「第几题」，也没有翻页和提交按钮（点一下就交）", () => {
    const html = render([q("a")])
    expect(html).toContain("题目a")
    expect(html).toContain("甲")
    expect(html).not.toContain("题</span>")
    for (const label of ["上一题", "下一题", "提交", "更新选择"]) expect(html).not.toContain(`>${label}<`)
  })

  it("已交出的题不进问题条", () => {
    const html = render([delivered("a"), q("b")])
    expect(html).toContain("题目b")
    expect(html).not.toContain("题目a")
  })

  it("多道：显示「第 2/3 题」和已选数，当前是第一道没答的", () => {
    const html = render([held("a"), q("b"), q("c")])
    expect(html).toContain("第 2/3 题")
    expect(html).toContain("已选 1")
  })

  it("翻页按钮同飞书：第一题只有「下一题」，中间「上一题」「下一题」，最后「上一题」「提交」", () => {
    const labels = (html: string) => ["上一题", "下一题", "提交"].filter((label) => html.includes(`>${label}<`))
    expect(labels(render([q("a"), q("b"), q("c")]))).toEqual(["下一题"])
    expect(labels(render([held("a"), q("b"), q("c")]))).toEqual(["上一题", "下一题"])
    expect(labels(render([held("a"), held("b"), q("c")]))).toEqual(["上一题", "提交"])
  })

  it("翻页按钮在题目下面，不在右上角；没有常驻的说明文字", () => {
    const html = render([q("a"), q("b"), q("c")])
    expect(html.lastIndexOf(">下一题<")).toBeGreaterThan(html.lastIndexOf("题目c"))
    expect(html).not.toContain('title="上一题"')
    expect(html).not.toContain("提交前可随意修改")
  })

  it("单选题的选项是单选钮；「跳过」是文字按钮，不是勾选框", () => {
    const html = render([q("a"), q("b"), q("c")])
    expect(html.match(/role="radio"/g)).toHaveLength(6)
    expect(html).not.toContain('role="checkbox"')
  })

  it("只有一道多选：只有「提交」，没选也能提交（按跳过）；已提交的叫「更新选择」，没改过点不了", () => {
    const multi = (over: Partial<AppChatQuestionItem> = {}) => q("a", { multi: true, options: ["甲", "乙", "丙"], ...over })
    const fresh = render([multi()])
    expect(fresh).toContain(">提交<")
    expect(fresh).not.toContain(">上一题<")
    expect(fresh).not.toMatch(/<button[^>]*disabled=""[^>]*>提交</)
    const waiting = render([multi({ answered: "甲", held: true })])
    expect(waiting).toContain(">更新选择<")
    expect(waiting).toMatch(/<button[^>]*disabled=""[^>]*>更新选择</)
    expect(waiting).not.toContain(">提交<")
  })

  it("有题已提交、有题还没选：按钮还叫「提交」，能点", () => {
    const html = render([held("a"), q("b")])
    expect(html).toContain(">提交<")
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>提交</)
  })

  it("待答的题都渲染着，只藏起非当前的（翻走再翻回来，勾了一半的多选不丢）", () => {
    const html = render([held("a"), q("b"), q("c")])
    for (const id of ["a", "b", "c"]) expect(html).toContain(`题目${id}`)
    expect(html.match(/class="hidden"/g)).toHaveLength(2)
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

      it("独立的、已答完的问题在流里是靠右气泡里的记录", () => {
        const html = render([delivered("a")])
        expect(html).toContain("题目a")
        expect(html).toContain("乙")
        expect(html).toContain("rounded-tr-sm")
        expect(html).toContain('data-user-item="a"')
        expect(html).toContain('title="复制"')
        expect(html).not.toContain("role=\"checkbox\"")
      })

      it("同一轮问的、相邻的已答完问题在同一个气泡里；不同轮、没记轮次的各是各的气泡", () => {
        const bubbles = (items: AppChatItem[]) => render(items).match(/rounded-tr-sm/g)?.length ?? 0
        expect(bubbles([delivered("a"), delivered("b")].map((i) => ({ ...i, round: "r1" })))).toBe(1)
        expect(bubbles([{ ...delivered("a"), round: "r1" }, { ...delivered("b"), round: "r2" }])).toBe(2)
        expect(bubbles([delivered("a"), delivered("b")])).toBe(2)
        const split: AppChatItem[] = [{ ...delivered("a"), round: "r1" }, { kind: "text", id: "t", ts: 1, text: "中间一句" }, { ...delivered("b"), round: "r1" }]
        expect(bubbles(split)).toBe(2)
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
        expect(html).not.toContain("rounded-tr-sm")
        expect(html.indexOf("先问你几个问题")).toBeLessThan(html.indexOf("题目a"))
        expect(html.indexOf("题目a")).toBeLessThan(html.indexOf("答完我继续"))
      })
    })
  }
})
