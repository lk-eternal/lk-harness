/**
 * 飞书问题卡翻页的纯逻辑：草稿怎么改、一页有哪些导航按钮、答完一题接着做什么。
 */
import { describe, expect, it } from "vitest"
import { SKIP_ANSWER, draftAnswer } from "../src/shared/question-answer.js"
import {
  afterAnswer,
  applyPageAction,
  currentPageIndex,
  emptyPageDraft,
  pageNav,
  parsePageAction,
  pickManual,
  pickOption,
  pickSkip,
  toggleManualOpen,
  type QuestionPageDraft,
} from "../src/shared/question-page.js"

const OPTIONS = ["甲", "乙", "丙"]
const single = { options: OPTIONS }
const multi = { options: OPTIONS, multi: true }

describe("pickOption", () => {
  it("单选：选中这一项，换一项就替换", () => {
    const a = pickOption(single, emptyPageDraft(), "乙")
    expect(a.picked).toEqual(["乙"])
    expect(pickOption(single, a, "丙").picked).toEqual(["丙"])
  })

  it("单选：回看时再点已选的那项，仍是选中，不会被取消", () => {
    const a = pickOption(single, emptyPageDraft(), "乙")
    expect(pickOption(single, a, "乙").picked).toEqual(["乙"])
  })

  it("多选：点一下勾上、再点取消，结果总按题目里选项的顺序", () => {
    let d = pickOption(multi, emptyPageDraft(), "丙")
    d = pickOption(multi, d, "甲")
    expect(d.picked).toEqual(["甲", "丙"])
    expect(pickOption(multi, d, "丙").picked).toEqual(["甲"])
  })

  it("选了选项就不再是跳过，手动输入的文字也清掉", () => {
    const d = { ...emptyPageDraft(), skip: true, manual: "自己写的" }
    const next = pickOption(single, d, "甲")
    expect(next.skip).toBe(false)
    expect(next.manual).toBe("")
  })

  it("不在选项里的内容忽略，草稿原样返回", () => {
    const d = emptyPageDraft()
    expect(pickOption(single, d, "丁")).toBe(d)
  })
})

describe("pickSkip / pickManual / toggleManualOpen", () => {
  it("跳过：清掉选项和手动输入，收起输入框", () => {
    expect(pickSkip()).toEqual({ picked: [], skip: true, manual: "", manualOpen: false })
  })

  it("手动输入发送：清掉选项和跳过，文字去掉两端空白，输入框保持展开", () => {
    const d = { picked: ["甲"], skip: true, manual: "", manualOpen: true }
    expect(pickManual(d, "  我的回答\n")).toEqual({ picked: [], skip: false, manual: "我的回答", manualOpen: true })
  })

  it("手动输入发送：空的和只有空白的不记，草稿原样返回", () => {
    const d = { ...emptyPageDraft(), picked: ["甲"] }
    expect(pickManual(d, "")).toBe(d)
    expect(pickManual(d, "  \n ")).toBe(d)
  })

  it("点「手动输入」：展开和收起来回切，别的字段不动", () => {
    const d = { ...emptyPageDraft(), picked: ["乙"] }
    const opened = toggleManualOpen(d)
    expect(opened).toEqual({ ...d, manualOpen: true })
    expect(toggleManualOpen(opened)).toEqual(d)
  })

  it("不管怎么点选项和跳过：不会出现「选项和跳过一起」，单选也不会出现多项", () => {
    const actions = [...OPTIONS, "跳过"]
    const walk = (question: { options: readonly string[]; multi?: boolean }, draft: QuestionPageDraft, depth: number) => {
      expect(draft.skip && draft.picked.length > 0).toBe(false)
      if (!question.multi) expect(draft.picked.length).toBeLessThanOrEqual(1)
      if (depth === 0) return
      for (const action of actions) walk(question, action === "跳过" ? pickSkip() : pickOption(question, draft, action), depth - 1)
    }
    walk(single, emptyPageDraft(), 5)
    walk(multi, emptyPageDraft(), 5)
  })
})

describe("draftAnswer", () => {
  it("什么都没动：跳过", () => {
    expect(draftAnswer(single, emptyPageDraft())).toBe(SKIP_ANSWER)
  })

  it("点了跳过：跳过", () => {
    expect(draftAnswer(single, pickSkip())).toBe(SKIP_ANSWER)
  })

  it("手动输入优先", () => {
    expect(draftAnswer(single, pickManual(emptyPageDraft(), "都不对"))).toBe("都不对")
  })

  it("单选：选项文字；多选：按题目顺序用「、」连起来", () => {
    expect(draftAnswer(single, pickOption(single, emptyPageDraft(), "乙"))).toBe("乙")
    let d = pickOption(multi, emptyPageDraft(), "丙")
    d = pickOption(multi, d, "甲")
    expect(draftAnswer(multi, d)).toBe("甲、丙")
  })
})

describe("currentPageIndex", () => {
  const ids = ["a", "b", "c"]

  it("游标指着哪题就是哪一页", () => {
    expect(currentPageIndex(ids, "b")).toBe(1)
  })

  it("游标没设、或那道题已经答完 / 关掉了：回到第一题", () => {
    expect(currentPageIndex(ids, undefined)).toBe(0)
    expect(currentPageIndex(ids, "x")).toBe(0)
  })
})

describe("pageNav", () => {
  it("只有一道题：单选没有按钮，多选只有提交", () => {
    expect(pageNav(0, 1, false)).toEqual({ prev: false, next: false, submit: false })
    expect(pageNav(0, 1, true)).toEqual({ prev: false, next: false, submit: true })
  })

  it("多道题：第一题只有下一题，中间有上一题和下一题，最后一题上一题加提交", () => {
    expect(pageNav(0, 3, false)).toEqual({ prev: false, next: true, submit: false })
    expect(pageNav(1, 3, true)).toEqual({ prev: true, next: true, submit: false })
    expect(pageNav(2, 3, false)).toEqual({ prev: true, next: false, submit: true })
  })

  it("两道题：第一题下一题，第二题上一题加提交", () => {
    expect(pageNav(0, 2, true)).toEqual({ prev: false, next: true, submit: false })
    expect(pageNav(1, 2, true)).toEqual({ prev: true, next: false, submit: true })
  })
})

describe("afterAnswer", () => {
  it("只有一道题：直接提交", () => {
    expect(afterAnswer(0, 1)).toBe("submit")
  })

  it("后面还有题：翻到下一题；最后一题：直接提交", () => {
    expect(afterAnswer(0, 3)).toBe("next")
    expect(afterAnswer(1, 3)).toBe("next")
    expect(afterAnswer(2, 3)).toBe("submit")
  })
})

describe("parsePageAction", () => {
  it("选项：带下标；输入框发送：文字取 input_value，没带就是空串", () => {
    expect(parsePageAction({ a: "pick", i: 2 })).toEqual({ a: "pick", i: 2 })
    expect(parsePageAction({ a: "say" }, "你好")).toEqual({ a: "say", text: "你好" })
    expect(parsePageAction({ a: "say" })).toEqual({ a: "say", text: "" })
  })

  it("跳过、手动输入、上一题、下一题、提交：直接认", () => {
    for (const a of ["skip", "man", "prev", "next", "submit"] as const) {
      expect(parsePageAction({ a })).toEqual({ a })
    }
  })

  it("认不出的动作、选项下标不是非负整数：不处理", () => {
    expect(parsePageAction({})).toBeUndefined()
    expect(parsePageAction({ a: "drop" })).toBeUndefined()
    expect(parsePageAction({ a: "pick" })).toBeUndefined()
    expect(parsePageAction({ a: "pick", i: -1 })).toBeUndefined()
    expect(parsePageAction({ a: "pick", i: 1.5 })).toBeUndefined()
    expect(parsePageAction({ a: "pick", i: "1" })).toBeUndefined()
  })
})

describe("applyPageAction", () => {
  const page = (id: string, multiple = false, draft?: ReturnType<typeof emptyPageDraft>) => ({
    id,
    options: OPTIONS,
    multi: multiple,
    draft,
  })
  const three = [page("a"), page("b", true), page("c")]

  it("单选点选项：记下，后面还有题就翻到下一页，不提交", () => {
    const r = applyPageAction(three, "a", { a: "pick", i: 1 })
    expect(r?.draft.picked).toEqual(["乙"])
    expect(r).toMatchObject({ cursorId: "b", submit: false, redraw: true })
  })

  it("单选点选项：只有一道题，直接提交", () => {
    const r = applyPageAction([page("a")], "a", { a: "pick", i: 0 })
    expect(r?.draft.picked).toEqual(["甲"])
    expect(r).toMatchObject({ cursorId: "a", submit: true })
  })

  it("单选点选项：最后一题记下后直接提交", () => {
    const r = applyPageAction(three, "c", { a: "pick", i: 2 })
    expect(r?.draft.picked).toEqual(["丙"])
    expect(r).toMatchObject({ cursorId: "c", submit: true })
  })

  it("跳过：和单选一样，记下后翻页 / 提交；最后一题跳过也提交", () => {
    expect(applyPageAction(three, "a", { a: "skip" })).toMatchObject({ cursorId: "b", submit: false })
    expect(applyPageAction([page("a", true)], "a", { a: "skip" })).toMatchObject({ submit: true })
    expect(applyPageAction(three, "c", { a: "skip" })).toMatchObject({ cursorId: "c", submit: true })
    expect(applyPageAction(three, "a", { a: "skip" })?.draft.skip).toBe(true)
  })

  it("多选点选项：只记下，不翻页、不提交、不重画（客户端已经显示勾上了）", () => {
    const r = applyPageAction(three, "b", { a: "pick", i: 0 })
    expect(r?.draft.picked).toEqual(["甲"])
    expect(r).toMatchObject({ cursorId: "b", submit: false, redraw: false })
  })

  it("多选点选项：最后一题也只记下，不提交（勾几个要用户自己点提交）", () => {
    const r = applyPageAction([page("a"), page("b", true)], "b", { a: "pick", i: 0 })
    expect(r).toMatchObject({ cursorId: "b", submit: false, redraw: false })
  })

  it("多选点选项：之前点过跳过或有手动输入的文字，要重画，把「跳过」高亮和输入框内容去掉", () => {
    const skipped = [page("b", true, pickSkip())]
    expect(applyPageAction(skipped, "b", { a: "pick", i: 0 })).toMatchObject({ redraw: true })
    const typed = [page("b", true, pickManual(emptyPageDraft(), "自己写"))]
    const r = applyPageAction(typed, "b", { a: "pick", i: 0 })
    expect(r).toMatchObject({ redraw: true })
    expect(r?.draft.manual).toBe("")
  })

  it("手动输入发送：记下后和单选一样翻页 / 提交；最后一题发送也提交，不管它是单选还是多选", () => {
    const r = applyPageAction(three, "a", { a: "say", text: " 我的回答 " })
    expect(r?.draft).toMatchObject({ manual: "我的回答", picked: [], skip: false })
    expect(r).toMatchObject({ cursorId: "b", submit: false, redraw: true })
    expect(applyPageAction([page("a")], "a", { a: "say", text: "好" })).toMatchObject({ submit: true })
    expect(applyPageAction(three, "c", { a: "say", text: "好" })).toMatchObject({ cursorId: "c", submit: true })
    expect(applyPageAction([page("a"), page("b", true)], "b", { a: "say", text: "好" })).toMatchObject({ submit: true })
  })

  it("手动输入发送空内容：什么都不变，不翻页、不重画", () => {
    const r = applyPageAction(three, "a", { a: "say", text: "  " })
    expect(r).toMatchObject({ cursorId: "a", submit: false, redraw: false })
    expect(r?.draft).toEqual(emptyPageDraft())
  })

  it("点「手动输入」：展开 / 收起输入框，不翻页", () => {
    const opened = applyPageAction(three, "a", { a: "man" })
    expect(opened?.draft.manualOpen).toBe(true)
    expect(opened).toMatchObject({ cursorId: "a", submit: false, redraw: true })
    const closed = applyPageAction([page("a", false, opened?.draft)], "a", { a: "man" })
    expect(closed?.draft.manualOpen).toBe(false)
  })

  it("上一题 / 下一题：只移动游标，当前页草稿原样保留；走到头不动", () => {
    const picked = pickOption(multi, emptyPageDraft(), "乙")
    const pages = [page("a"), page("b", true, picked), page("c")]
    const prev = applyPageAction(pages, "b", { a: "prev" })
    expect(prev).toMatchObject({ cursorId: "a", submit: false, redraw: true })
    expect(prev?.draft).toEqual(picked)
    expect(applyPageAction(pages, "b", { a: "next" })).toMatchObject({ cursorId: "c" })
    expect(applyPageAction(pages, "a", { a: "prev" })).toMatchObject({ cursorId: "a" })
    expect(applyPageAction(pages, "c", { a: "next" })).toMatchObject({ cursorId: "c" })
  })

  it("提交：要提交，草稿不变，停在当前页", () => {
    const r = applyPageAction(three, "c", { a: "submit" })
    expect(r).toMatchObject({ cursorId: "c", submit: true })
    expect(r?.draft).toEqual(emptyPageDraft())
  })

  it("点的那页不在用户看到的题里、或选项下标越界：不处理", () => {
    expect(applyPageAction(three, "x", { a: "next" })).toBeUndefined()
    expect(applyPageAction(three, "a", { a: "pick", i: 9 })).toBeUndefined()
  })

  it("不改传入的草稿", () => {
    const d = pickOption(multi, emptyPageDraft(), "甲")
    const snapshot = structuredClone(d)
    applyPageAction([page("b", true, d)], "b", { a: "pick", i: 1 })
    applyPageAction([page("b", true, d)], "b", { a: "skip" })
    expect(d).toEqual(snapshot)
  })
})
