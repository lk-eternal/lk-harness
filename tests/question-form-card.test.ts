/**
 * 飞书题表单的卡片结构：一次提问的几道题是同一个表单、一个「提交」。
 *
 * 每道题：题干 + 每个选项一个勾选框 + 同一行的「跳过」（勾选框）和默认收起的「手动输入」；
 * 最底下一个「提交」。勾选、跳过、输入都在客户端本地，点提交才回调一次。
 * 只看生成出来的卡片 JSON；点提交之后的作答见 question-form-submit.test.ts。
 */
import { describe, expect, it, vi } from "vitest"
import { buildCardSegmentsFromPayload } from "../src/daemon.js"
import { LarkSender } from "../src/shared/lark-core.js"
import { checkerFieldName, manualFieldName, skipFieldName } from "../src/shared/question-multi.js"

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

function render(segments: Segment[]) {
  const segs = buildCardSegmentsFromPayload({ segments }, { finish: false, showThinking: true }, undefined, "sk1")
  const card = LarkSender.buildStreamingCardJson({ status: "streaming", segments: segs }) as { config: El; body: { elements: El[] } }
  return { segs, card, els: card.body.elements }
}

/** 一张卡里所有带 name 的交互组件（表单、勾选框、按钮、输入框）：飞书要求整张卡内唯一 */
const namesIn = (card: unknown) => ["form", "checker", "button", "input"].flatMap((t) => nodesIn(card, t).map((e) => e.name as string))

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

describe("流式卡里未决的题：一个表单、一个提交", () => {
  it("一道单选：根节点一个表单，表单里一个灰框面板，题干 + 选项勾选框 + 一行出口 + 提交 + 灰字提示", () => {
    const { els } = render([open("q1")])
    expect(els.map((e) => e.tag)).toEqual(["form"])
    expect(els[0].elements.map((e: El) => e.tag)).toEqual(["collapsible_panel"])
    const panel = els[0].elements[0]
    expect(panel).toMatchObject({ expanded: true })
    expect(panel.header.title.content).toBe("❓ 待选择")
    expect(panel.elements.map((e: El) => e.tag)).toEqual(["markdown", "checker", "checker", "checker", "column_set", "button", "markdown"])
    expect(panel.elements[0].content).toContain("q1 怎么选？")
    expect(panel.elements[0].content).toContain("单选")
    expect(panel.elements.at(-1)).toMatchObject({ tag: "markdown", text_size: "notation" })
    expect(panel.elements.at(-1).content).toContain("提交")
  })

  it("选项就是勾选框本身：文字是选项原文，没有字母，也没有选项按钮", () => {
    const { els } = render([open("q1")])
    const checkers = nodesIn(els, "checker")
    // 前三个是选项，最后一个是「跳过」
    expect(checkers.slice(0, 3).map((c) => c.text.content)).toEqual(OPTIONS)
    expect(checkers.every((c) => c.checked === false)).toBe(true)
    // 飞书客户端要求交互组件带 value，缺了点勾选时报 200340
    expect(checkers.every((c) => c.value && typeof c.value === "object")).toBe(true)
    // 整张卡里唯一的按钮是「提交」；没有字母按钮、没有可点的整行容器
    expect(nodesIn(els, "button").map((b) => b.text.content)).toEqual(["提交"])
    expect(nodesIn(els, "interactive_container")).toEqual([])
  })

  it("「跳过」和「手动输入」并排在同一行：左边灰字勾选框，右边默认收起的折叠面板，输入框没有自己的回调", () => {
    const { els, segs } = render([open("q1")])
    const prefix = (segs[0] as El).form.items[0].namePrefix
    const row = nodesIn(els, "column_set")[0]
    expect(row.columns).toHaveLength(2)

    const [skip] = nodesIn(row.columns[0], "checker")
    expect(skip.name).toBe(skipFieldName(prefix))
    expect(skip.text).toMatchObject({ content: "跳过", text_color: "grey" })

    const manual = row.columns[1].elements[0]
    expect(manual).toMatchObject({ tag: "collapsible_panel", expanded: false })
    expect(manual.header.title.content).toBe("没有合适的选项？手动输入")
    expect(manual.border).toBeUndefined()
    const [input] = nodesIn(manual.elements, "input")
    expect(input.name).toBe(manualFieldName(prefix))
    // 表单里的输入框没有自己的回调，值随「提交」一起回传
    expect(input.behaviors).toBeUndefined()
  })

  it("勾选框 name = 本题前缀 + 序号，服务端读勾选用同一个规则", () => {
    const { els, segs } = render([open("q1")])
    const prefix = (segs[0] as El).form.items[0].namePrefix
    expect(nodesIn(els, "checker").slice(0, 3).map((c) => c.name)).toEqual(OPTIONS.map((_, i) => checkerFieldName(prefix, i)))
  })

  it("提交按钮：提交型，回调值带会话、全部未决题的题块 ID", () => {
    const { els } = render([open("q1"), open("q2")])
    const [submit] = nodesIn(els, "button")
    expect(submit).toMatchObject({ type: "primary", form_action_type: "submit" })
    expect(submit.name).toBeTruthy()
    expect(submit.behaviors).toEqual([{ type: "callback", value: { kind: "question_form", sk: "sk1", blockIds: ["q1", "q2"] } }])
  })

  it("多选题的提示写「可多选」，单选写「单选」", () => {
    const { els } = render([open("q1", { multi: true }), open("q2")])
    const mds = nodesIn(els, "markdown").filter((m) => /怎么选/.test(m.content))
    expect(mds[0].content).toContain("可多选")
    expect(mds[1].content).toContain("单选")
  })

  it("多道题在同一个表单里：灰框面板标题写题数，题干带序号，题与题之间有分隔线，只有一个提交", () => {
    const { els } = render([open("q1"), open("q2", { multi: true }), open("q3")])
    expect(els.map((e) => e.tag)).toEqual(["form"])
    const panel = els[0].elements[0]
    expect(panel.header.title.content).toBe("❓ 3 道题待回答")
    const mds = nodesIn(panel.elements, "markdown").filter((m) => /怎么选/.test(m.content))
    expect(mds.map((m) => m.content.split("\n")[0])).toEqual(["**1.** q1 怎么选？", "**2.** q2 怎么选？", "**3.** q3 怎么选？"])
    expect(panel.elements.filter((e: El) => e.tag === "hr")).toHaveLength(2)
    expect(nodesIn(els, "button")).toHaveLength(1)
  })

  it("只有一道题时题干不带序号", () => {
    const { els } = render([open("q1")])
    expect(nodesIn(els, "markdown")[0].content.startsWith("q1 怎么选？")).toBe(true)
  })

  it("表单在卡片根节点，不被任何折叠面板包着（飞书规定表单容器只能放根节点）", () => {
    const { els } = render([open("q1"), open("q2")])
    expect(els.filter((e) => e.tag === "form")).toHaveLength(1)
    for (const panel of nodesIn(els, "collapsible_panel")) {
      expect(nodesIn(panel.elements, "form")).toEqual([])
    }
  })

  it("整张卡里 name 不重名；element_id 不重名、不超过 20 个字符", () => {
    const { card } = render([open("q1"), open("q2", { multi: true }), open("q3")])
    const names = namesIn(card.body.elements)
    expect(names.every(Boolean)).toBe(true)
    expect(new Set(names).size).toBe(names.length)
    const ids = elementIdsIn(card.body.elements)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.every((id) => id.length <= 20 && /^[A-Za-z][A-Za-z0-9_]*$/.test(id))).toBe(true)
  })

  it("有未决的题时卡片不再是流式输出状态（否则点不了）", () => {
    expect(render([open("q1")]).card.config.streaming_mode).toBe(false)
  })

  it("已答 / 已关闭的题夹在中间：表单画在第一道未决题的位置，其余未决题并进它，提交只带未决的题", () => {
    const { els } = render([
      open("q1", { answered: "方案甲" }),
      open("q2"),
      open("q3", { closedNote: "问题已关闭" }),
      open("q4"),
    ])
    expect(els.map((e) => e.tag)).toEqual(["collapsible_panel", "form", "collapsible_panel"])
    const [answered, form, closed] = els
    expect(answered.header.title.content).toBe("✅ 已作答")
    expect(closed.header.title.content).toBe("⌛ 问题已关闭")
    expect(form.elements[0].header.title.content).toBe("❓ 2 道题待回答")
    const [submit] = nodesIn(form, "button")
    expect(submit.behaviors[0].value.blockIds).toEqual(["q2", "q4"])
  })

  it("题都答完 / 关闭后：没有表单和勾选框，回到各自的灰框面板，答案写在灰字里", () => {
    const { els } = render([open("q1", { answered: "方案乙" }), open("q2", { closedNote: "问题已关闭" })])
    expect(nodesIn(els, "form")).toEqual([])
    expect(nodesIn(els, "checker")).toEqual([])
    expect(nodesIn(els, "button")).toEqual([])
    expect(els.map((e) => e.tag)).toEqual(["collapsible_panel", "collapsible_panel"])
    expect(els[0].elements.at(-1).content).toBe("✅ 已选择: **方案乙**")
  })
})

describe("独立题卡（不在流式卡里）", () => {
  const form = {
    items: [{ namePrefix: "qm", text: "选哪些？", options: ["甲", "乙"], multi: true }],
    submitValue: { kind: "question_form", sk: "sk1" },
  }
  const opts = { form, elementId: "qm", title: "会话A", footer: "<font color='grey'>勾选后点提交</font>" }

  it("会话横幅（灰字 + 细线）+ 表单 + 灰字提示：表单在根节点，没有灰框面板", () => {
    const card = LarkSender.buildQuestionFormCard(opts)
    expect(card.schema).toBe("2.0")
    expect(card.body.elements.map((e: El) => e.tag)).toEqual(["markdown", "hr", "form", "markdown"])
    const f = card.body.elements[2]
    expect(nodesIn(f, "collapsible_panel").map((p) => p.header.title.content)).toEqual(["没有合适的选项？手动输入"])
    expect(nodesIn(f, "checker").map((c) => c.name)).toEqual([checkerFieldName("qm", 0), checkerFieldName("qm", 1), skipFieldName("qm")])
    expect(nodesIn(f, "button").map((b) => b.behaviors[0].value)).toEqual([{ kind: "question_form", sk: "sk1" }])
    const names = namesIn(card)
    expect(new Set(names).size).toBe(names.length)
  })

  it("没有标题时不画标题条", () => {
    const card = LarkSender.buildQuestionFormCard({ ...opts, title: undefined })
    expect(card.body.elements.map((e: El) => e.tag)).toEqual(["form", "markdown"])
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

    it("群聊回复：走 reply，第一道题的题干带上消息前缀，返回新卡的 message_id", async () => {
      const { sent, sender } = setup()
      expect(await sender.sendQuestionFormCard(opts, "om_orig")).toBe("om_reply")
      expect(sent.map((s) => s.via)).toEqual(["reply"])
      expect(nodesIn(sent[0].card, "markdown").find((m) => /选哪些/.test(m.content))!.content).toContain("【前缀】选哪些？")
    })

    it("p2p 直发：走 create", async () => {
      const { sent, sender } = setup()
      expect(await sender.sendQuestionFormCard(opts, undefined, "oc_x")).toBe("om_create")
      expect(sent.map((s) => s.via)).toEqual(["create"])
    })
  })
})
