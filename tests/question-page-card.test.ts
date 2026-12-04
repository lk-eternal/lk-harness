/**
 * 飞书问题卡的卡片结构：一次提问的几道题一次一页。
 *
 * 单选：题干后面列出选项全文，按钮只写字母；多选：勾选框直接写选项全文；
 * 每页有同一行的「跳过」「手动输入」（黑字文字按钮），手动输入点开才有输入框；多道题时按位置有「上一题」「下一题」「提交」。
 * 只看生成出来的卡片 JSON；点击之后怎么记、怎么翻页见 question-page-action.test.ts。
 */
import { describe, expect, it, vi } from "vitest"
import { buildCardSegmentsFromPayload } from "../src/daemon.js"
import { LarkSender } from "../src/shared/lark-core.js"
import { SKIP_ANSWER } from "../src/shared/question-answer.js"
import { emptyPageDraft, pickSkip } from "../src/shared/question-page.js"

type El = Record<string, any>
type Segment = Parameters<typeof buildCardSegmentsFromPayload>[0]["segments"][number]

const OPTIONS = ["方案甲", "方案乙", "方案丙"]
const open = (blockId: string, over: El = {}): Segment =>
  ({ type: "question", blockId, text: `${blockId} 怎么选？`, options: OPTIONS, ...over }) as Segment

/** 递归收集卡片里某个 tag 的所有节点 */
function nodesIn(node: unknown, tag: string, out: El[] = []): El[] {
  if (Array.isArray(node)) { node.forEach((n) => nodesIn(n, tag, out)); return out }
  if (node && typeof node === "object") {
    const el = node as El
    if (el.tag === tag) out.push(el)
    for (const v of Object.values(el)) nodesIn(v, tag, out)
  }
  return out
}

function render(segments: Segment[], cursor?: string) {
  const segs = buildCardSegmentsFromPayload({ segments, questionCursor: cursor }, { finish: false, showThinking: true }, undefined, "sk1")
  const card = LarkSender.buildStreamingCardJson({ status: "streaming", segments: segs }) as { config: El; body: { elements: El[] } }
  return { segs, card, els: card.body.elements }
}

/** 整张卡里所有 element_id */
function elementIdsIn(card: unknown): string[] {
  const ids: string[] = []
  const walk = (x: unknown) => {
    if (Array.isArray(x)) return x.forEach(walk)
    if (x && typeof x === "object") {
      const el = x as El
      if (typeof el.element_id === "string") ids.push(el.element_id)
      Object.values(el).forEach(walk)
    }
  }
  walk(card)
  return ids
}

/** 页（根节点上的灰框面板）和它里面从上到下的组件 */
const pageOf = (els: El[]) => els.find((e) => e.element_id === "q_page")!
const innerOf = (els: El[]) => pageOf(els).elements as El[]
/** 记录的灰框：标题一行、默认收起，展开后是各题的完整一行 */
const recordHeader = (el: El) => el.header.title.content as string
const recordLines = (el: El) => el.elements[0].content as string
const byId = (els: El[], suffix: string) => innerOf(els).find((e) => e.element_id === `q_page_${suffix}`)
const buttonLabels = (node: unknown) => nodesIn(node, "button").map((b) => b.text.content)

describe("流式卡里未决的题：一页一道", () => {
  it("一道单选：根节点一个灰框展开的页，里面是题干、一行字母按钮、一行跳过 / 手动输入，没有导航、没有提示语", () => {
    const { els } = render([open("q1")])
    expect(els.map((e) => e.tag)).toEqual(["collapsible_panel"])
    expect(els[0]).toMatchObject({ expanded: true, border: { color: "grey", corner_radius: "5px" } })
    expect(recordHeader(els[0])).toBe("❓ 待选择")
    expect(innerOf(els).map((e) => e.element_id)).toEqual(["q_page_t", "q_page_o", "q_page_r"])
    expect(nodesIn(els, "markdown")).toHaveLength(1)
    expect(nodesIn(els, "form")).toEqual([])
    expect(nodesIn(els, "checker")).toEqual([])
  })

  it("单选：选项全文接在题干后面，按钮只写字母", () => {
    const { els } = render([open("q1")])
    const stem = byId(els, "t")!.content as string
    expect(stem).toContain("q1 怎么选？")
    expect(stem).toContain("**A.** 方案甲")
    expect(stem).toContain("**B.** 方案乙")
    expect(stem).toContain("**C.** 方案丙")
    expect(buttonLabels(byId(els, "o"))).toEqual(["A", "B", "C"])
  })

  it("单选的字母按钮排在一个会自动换行的行里，回调值带会话、这页的题块 ID、未决题数、选项下标", () => {
    const { els } = render([open("q1"), open("q2")])
    const row = byId(els, "o")!
    expect(row).toMatchObject({ tag: "column_set", flex_mode: "flow" })
    const buttons = nodesIn(row, "button")
    expect(buttons.map((b) => b.behaviors)).toEqual([0, 1, 2].map((i) => [
      { type: "callback", value: { kind: "qp", sk: "sk1", b: "q1", n: 2, a: "pick", i } },
    ]))
  })

  it("单选：草稿里选了的那个字母是蓝底，其余是默认样式", () => {
    const { els } = render([open("q1", { draft: { ...emptyPageDraft(), picked: ["方案乙"] } })])
    expect(nodesIn(byId(els, "o"), "button").map((b) => b.type)).toEqual(["default", "primary_filled", "default"])
  })

  it("一道多选：勾选框直接写选项全文，题干里不重复列选项，没有字母按钮，有提交", () => {
    const { els } = render([open("q1", { multi: true })])
    expect(innerOf(els).map((e) => e.element_id)).toEqual(["q_page_t", "q_page_c0", "q_page_c1", "q_page_c2", "q_page_r", "q_page_n"])
    expect(byId(els, "t")!.content).toBe("q1 怎么选？")
    expect(nodesIn(els, "checker").map((c) => c.text.content)).toEqual(OPTIONS)
    expect(buttonLabels(byId(els, "r"))).toEqual(["跳过", "手动输入"])
    expect(buttonLabels(byId(els, "n"))).toEqual(["提交"])
  })

  it("多选：勾选框按草稿勾上；每个勾选框都带回调（飞书客户端要求交互组件带回调值，缺了点勾选时报 200340）", () => {
    const { els } = render([open("q1", { multi: true, draft: { ...emptyPageDraft(), picked: ["方案甲", "方案丙"] } })])
    const checkers = nodesIn(els, "checker")
    expect(checkers.map((c) => c.checked)).toEqual([true, false, true])
    expect(checkers.map((c) => c.behaviors)).toEqual([0, 1, 2].map((i) => [
      { type: "callback", value: { kind: "qp", sk: "sk1", b: "q1", n: 1, a: "pick", i } },
    ]))
  })

  it("「跳过」和「手动输入」在同一行：黑字文字按钮，点了跳过 / 展开了输入框的那个高亮", () => {
    const plain = render([open("q1")])
    const row = byId(plain.els, "r")!
    expect(row.columns).toHaveLength(2)
    const [skip, manual] = nodesIn(row, "button")
    expect([skip.text.content, manual.text.content]).toEqual(["跳过", "手动输入"])
    expect([skip.type, manual.type]).toEqual(["text", "text"])
    expect(skip.behaviors[0].value).toMatchObject({ kind: "qp", a: "skip" })
    expect(manual.behaviors[0].value).toMatchObject({ kind: "qp", a: "man" })

    const skipped = render([open("q1", { draft: pickSkip() })])
    expect(nodesIn(byId(skipped.els, "r"), "button").map((b) => b.type)).toEqual(["primary_text", "text"])
    const opened = render([open("q1", { draft: { ...emptyPageDraft(), manualOpen: true } })])
    expect(nodesIn(byId(opened.els, "r"), "button").map((b) => b.type)).toEqual(["text", "primary_text"])
  })

  it("手动输入点开才有输入框：多行、没有提示语，用飞书自带的发送图标回调；已发送的文字回显在里面", () => {
    expect(nodesIn(render([open("q1")]).els, "input")).toEqual([])

    const { els } = render([open("q1", { draft: { picked: [], skip: false, manual: "我的回答", manualOpen: true } })])
    const [input] = nodesIn(els, "input")
    expect(input).toMatchObject({ input_type: "multiline_text", default_value: "我的回答" })
    expect(input.behaviors).toEqual([{ type: "callback", value: { kind: "qp", sk: "sk1", b: "q1", n: 1, a: "say" } }])
    // 题干之外没有任何说明文字，输入框后面也没有「确定」按钮
    expect(nodesIn(els, "markdown")).toHaveLength(1)
    expect(buttonLabels(els)).not.toContain("确定")
    // 没写过字时输入框是空的
    const blank = render([open("q1", { draft: { ...emptyPageDraft(), manualOpen: true } })])
    expect(nodesIn(blank.els, "input")[0].default_value).toBeUndefined()
  })

  it("只有一道题：单选没有导航按钮（点一下就交），多选只有提交", () => {
    expect(nodesIn(render([open("q1")]).els, "button").map((b) => b.text.content)).toEqual(["A", "B", "C", "跳过", "手动输入"])
    expect(buttonLabels(byId(render([open("q1", { multi: true })]).els, "n"))).toEqual(["提交"])
  })

  it("多道题：第一题只有下一题，中间有上一题和下一题，最后一题上一题加提交", () => {
    const blocks = [open("q1"), open("q2", { multi: true }), open("q3")]
    expect(buttonLabels(byId(render(blocks).els, "n"))).toEqual(["下一题"])
    expect(buttonLabels(byId(render(blocks, "q2").els, "n"))).toEqual(["上一题", "下一题"])
    expect(buttonLabels(byId(render(blocks, "q3").els, "n"))).toEqual(["上一题", "提交"])
  })

  it("手动输入框展开时没有上一题 / 下一题 / 提交（输入框的字只有点发送图标才回传，点这些按钮会丢字），收起后又有", () => {
    const pageWith = (manualOpen: boolean) =>
      render([open("q1"), open("q2", { multi: true, draft: { ...emptyPageDraft(), manualOpen } }), open("q3")], "q2").els
    expect(byId(pageWith(true), "n")).toBeUndefined()
    expect(nodesIn(pageWith(true), "input")).toHaveLength(1)
    expect(buttonLabels(byId(pageWith(false), "n"))).toEqual(["上一题", "下一题"])
  })

  it("导航按钮的回调值：动作、会话、这页的题块 ID、未决题数；提交是主按钮", () => {
    const { els } = render([open("q1"), open("q2")], "q2")
    const [prev, submit] = nodesIn(byId(els, "n"), "button")
    expect(prev.behaviors).toEqual([{ type: "callback", value: { kind: "qp", sk: "sk1", b: "q2", n: 2, a: "prev" } }])
    expect(submit).toMatchObject({ type: "primary" })
    expect(submit.behaviors[0].value).toMatchObject({ a: "submit", b: "q2", n: 2 })
  })

  it("多道题：题干前有灰色页码 i/n，翻到哪页画哪页；只有一道题没有页码", () => {
    const blocks = [open("q1"), open("q2"), open("q3")]
    expect(byId(render(blocks).els, "t")!.content).toContain("<font color='grey'>1/3</font>　q1 怎么选？")
    expect(byId(render(blocks, "q3").els, "t")!.content).toContain("<font color='grey'>3/3</font>　q3 怎么选？")
    expect(byId(render([open("q1")]).els, "t")!.content.startsWith("q1 怎么选？")).toBe(true)
  })

  it("游标指着的题已经答完 / 不存在：回到第一道未决题", () => {
    const { els } = render([open("q1", { answered: "方案甲" }), open("q2"), open("q3")], "q1")
    expect(byId(els, "t")!.content).toContain("q2 怎么选？")
  })

  it("有未决的题时卡片不再是流式输出状态（否则点不了）", () => {
    expect(render([open("q1")]).card.config.streaming_mode).toBe(false)
  })
})

describe("已答 / 已关闭的题：原位一个灰框记录", () => {
  it("已答、已关闭的题夹在中间：页画在第一道未决题的位置，其余未决题并进页，已答 / 已关闭的各留一个灰框", () => {
    const { els } = render([
      open("q1", { answered: "方案甲" }),
      open("q2"),
      open("q3", { closedNote: "问题已关闭" }),
      open("q4"),
    ])
    expect(els.map((e) => e.tag)).toEqual(["collapsible_panel", "collapsible_panel", "collapsible_panel"])
    const [answered, page, closed] = els
    expect(recordHeader(answered)).toBe("q1 怎么选？　→　方案甲")
    expect(recordLines(answered)).toBe("<font color='grey'>q1 怎么选？</font>　→　方案甲")
    expect(recordHeader(closed)).toBe("q3 怎么选？　→　问题已关闭")
    expect(recordLines(closed)).toBe("<font color='grey'>q3 怎么选？</font>　→　问题已关闭")
    expect(page.element_id).toBe("q_page")
    // 页里只有两道未决题：页码 1/2，回调值里 n=2
    expect(nodesIn(page, "markdown")[0].content).toContain("1/2")
    expect(nodesIn(page, "button")[0].behaviors[0].value).toMatchObject({ b: "q2", n: 2 })
  })

  it("题都答完 / 关闭后：没有页，没有任何交互组件，紧挨着的几题合成一个默认收起的灰框，标题只写题数，展开一题一行", () => {
    const { els } = render([open("q1", { answered: "方案乙" }), open("q2", { closedNote: "问题已关闭" }), open("q3", { answered: SKIP_ANSWER })])
    for (const tag of ["button", "checker", "input", "form", "column_set"]) expect(nodesIn(els, tag)).toEqual([])
    expect(els).toHaveLength(1)
    expect(els[0]).toMatchObject({ tag: "collapsible_panel", expanded: false, border: { color: "grey", corner_radius: "5px" } })
    expect(recordHeader(els[0])).toBe("3 道题")
    expect(recordLines(els[0])).toBe([
      "<font color='grey'>q1 怎么选？</font>　→　方案乙",
      "<font color='grey'>q2 怎么选？</font>　→　问题已关闭",
      "<font color='grey'>q3 怎么选？</font>　→　已跳过",
    ].join("\n"))
  })

  it("只有一道题答完：标题是「题干 → 回答」", () => {
    const { els } = render([open("q1", { answered: "方案乙" })])
    expect(els).toHaveLength(1)
    expect(recordHeader(els[0])).toBe("q1 怎么选？　→　方案乙")
  })

  it("跳过的题写「已跳过」；标题和展开后的内容都压成一行并截短，标题更短", () => {
    const skipped = render([open("q1", { answered: SKIP_ANSWER })])
    expect(recordHeader(skipped.els[0])).toContain("→　已跳过")
    expect(recordLines(skipped.els[0])).toContain("→　已跳过")

    const long = render([open("q1", { text: `第一行\n${"很长的题干".repeat(20)}`, answered: `${"答".repeat(300)}` })])
    const header = recordHeader(long.els[0])
    const lines = recordLines(long.els[0])
    for (const text of [header, lines]) {
      expect(text).not.toContain("\n")
      expect(text).toContain("…")
    }
    expect(header.length).toBeLessThan(80)
    expect(lines.length).toBeLessThan(300)
  })
})

describe("整张卡的组件 ID", () => {
  it("element_id 不重名、不超过 20 个字符，name 不重名", () => {
    const { card } = render([
      open("q1", { answered: "方案甲" }),
      open("q2", { multi: true, draft: { ...emptyPageDraft(), manualOpen: true } }),
      open("q3"),
    ], "q2")
    const ids = elementIdsIn(card.body.elements)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.every((id) => id.length <= 20 && /^[A-Za-z][A-Za-z0-9_]*$/.test(id))).toBe(true)
    const names = ["checker", "input"].flatMap((t) => nodesIn(card.body.elements, t).map((e) => e.name as string))
    expect(names.every(Boolean)).toBe(true)
    expect(new Set(names).size).toBe(names.length)
  })

  it("页的组件 ID 固定：重启后靠它就地替换，不管翻到哪页、展开没展开输入框", () => {
    const blocks = [open("q1"), open("q2")]
    expect(pageOf(render(blocks).els).element_id).toBe("q_page")
    expect(pageOf(render(blocks, "q2").els).element_id).toBe("q_page")
    expect(pageOf(render([open("q1", { draft: { ...emptyPageDraft(), manualOpen: true } })]).els).element_id).toBe("q_page")
  })
})

describe("独立题卡（不在流式卡里）", () => {
  const page = {
    elementId: "q_page",
    body: "选哪些？",
    multi: true,
    options: [{ label: "甲", picked: false }, { label: "乙", picked: true }],
    skipped: false,
    manualOpen: false,
    manual: "",
    nav: { prev: false, next: false, submit: true },
    action: { kind: "qp", sk: "sk1" },
  }

  it("会话横幅（灰字 + 细线）+ 一页：页是根节点上的灰框", () => {
    const card = LarkSender.buildQuestionPageCard({ page, title: "会话A" })
    expect(card.schema).toBe("2.0")
    expect(card.body.elements.map((e: El) => e.tag)).toEqual(["markdown", "hr", "collapsible_panel"])
    expect(card.body.elements[2].element_id).toBe("q_page")
    expect(nodesIn(card, "checker").map((c) => [c.text.content, c.checked])).toEqual([["甲", false], ["乙", true]])
  })

  it("没有标题时不画标题条", () => {
    const card = LarkSender.buildQuestionPageCard({ page, title: undefined })
    expect(card.body.elements.map((e: El) => e.tag)).toEqual(["collapsible_panel"])
  })

  describe("发送", () => {
    const setup = () => {
      const sent: Array<{ via: string; card: El }> = []
      const client = {
        im: {
          message: {
            reply: vi.fn(async ({ data }: El) => { sent.push({ via: "reply", card: JSON.parse(data.content) }); return { code: 0, data: { message_id: "om_reply" } } }),
            create: vi.fn(async ({ data }: El) => { sent.push({ via: "create", card: JSON.parse(data.content) }); return { data: { message_id: "om_create" } } }),
          },
        },
      }
      const sender = new LarkSender({ client: client as any, chatId: "oc_main", messagePrefix: "【前缀】", log: () => {} })
      return { sent, sender }
    }

    it("群聊回复：走 reply，题干带上消息前缀，返回新卡的 message_id", async () => {
      const { sent, sender } = setup()
      expect(await sender.sendQuestionPageCard({ page }, "om_orig")).toBe("om_reply")
      expect(sent.map((s) => s.via)).toEqual(["reply"])
      expect(nodesIn(sent[0].card, "markdown")[0].content).toBe("【前缀】选哪些？")
    })

    it("p2p 直发：走 create", async () => {
      const { sent, sender } = setup()
      expect(await sender.sendQuestionPageCard({ page }, undefined, "oc_x")).toBe("om_create")
      expect(sent.map((s) => s.via)).toEqual(["create"])
    })
  })
})
