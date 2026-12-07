import { describe, it, expect } from "vitest"
import { LarkSender } from "../src/shared/lark-core.js"
import { buildCardSegmentsFromPayload } from "../src/daemon.js"

type El = Record<string, any>
type Payload = Parameters<typeof buildCardSegmentsFromPayload>[0]
type Seg = Payload["segments"][number]
type Opts = Parameters<typeof buildCardSegmentsFromPayload>[1]

const think = (text = "想一想"): Seg => ({ type: "thinking", text, ms: 1200 })
const tools = (...specs: Array<[string, string?]>): Seg => ({
  type: "tools",
  tools: specs.map(([name, status]) => ({ name, status: status ?? "completed", summary: `${name} 的参数` })),
})
const reply = (text: string): Seg => ({ type: "reply", text })
const todos = (): Seg => ({ type: "todos", items: [{ content: "第一项", status: "pending" }] })
const image = (): Seg => ({ type: "image", imageKey: "img_k", width: 100, height: 80 })

/** 收口帧：不隐藏过程（hideThinkingOnFinish 关）、正常收口 */
const settledOpts: Opts = { finish: true, showThinking: true, hideThinkingOnFinish: false, settled: true }

function segsOf(segments: Seg[], opts: Opts) {
  return buildCardSegmentsFromPayload({ segments }, opts)
}

function cardElements(segments: ReturnType<typeof segsOf>): El[] {
  const card = LarkSender.buildStreamingCardJson({ status: "completed", segments }) as { body: { elements: El[] } }
  return card.body.elements
}

const titleOf = (p: El): string => p.header.title.content
const idOf = (e: El): string => String(e.element_id)

function panelDepth(node: unknown): number {
  if (Array.isArray(node)) return Math.max(0, ...node.map(panelDepth))
  if (node && typeof node === "object") {
    const rec = node as El
    const inner = Math.max(0, ...Object.values(rec).map(panelDepth))
    return rec.tag === "collapsible_panel" ? 1 + inner : inner
  }
  return 0
}

describe("飞书流式卡：回合收口后折叠过程", () => {
  it("结论之前夹着说明的过程折进一个面板，结论留在外面", () => {
    const els = cardElements(segsOf(
      [think(), tools(["shell"]), reply("先看看日志"), tools(["Read"], ["Grep"]), reply("这是结论")],
      settledOpts,
    ))
    expect(els.map((e) => e.tag)).toEqual(["collapsible_panel", "markdown"])
    const fold = els[0]
    expect(idOf(fold)).toMatch(/^fold_/)
    expect(fold.expanded).toBe(false)
    expect(titleOf(fold)).toBe("⚙️ 过程 · 思考 1 · 工具 3 · 说明 1 段")
    expect(els[1].content).toBe("这是结论")
    expect(els[1].element_id).toBe(LarkSender.STREAM_REPLY_ID)
  })

  it("面板里是原样的思考、工具面板和中间说明，不再套折叠组，面板嵌套不超过两层", () => {
    const els = cardElements(segsOf(
      [think("a"), tools(["shell"]), think("b"), tools(["Read"]), reply("中间说明"), tools(["Grep"]), reply("结论")],
      settledOpts,
    ))
    const fold = els[0]
    expect(fold.elements.map((e: El) => (e.tag === "collapsible_panel" ? idOf(e).split("_")[0] : e.tag))).toEqual([
      "think", "tool", "think", "tool", "markdown", "tool",
    ])
    expect(JSON.stringify(fold.elements)).toContain("中间说明")
    expect(panelDepth(els)).toBe(2)
  })

  it("工具有失败时折叠头带失败数", () => {
    const els = cardElements(segsOf(
      [tools(["shell", "error"], ["Read"]), reply("说明"), reply("结论")],
      settledOpts,
    ))
    expect(titleOf(els[0])).toBe("⚙️ 过程 · 工具 2 · 说明 1 段 · ⚠️ 1 失败")
  })

  it("问题、图片把折叠隔成各自的区间，每个区间一个面板", () => {
    const els = cardElements(segsOf(
      [think(), tools(["a"]), reply("说明一"), image(), tools(["b"]), reply("说明二"), tools(["c"]), reply("结论")],
      settledOpts,
    ))
    expect(els.map((e) => e.tag)).toEqual(["collapsible_panel", "img", "collapsible_panel", "markdown"])
    expect(idOf(els[0])).not.toBe(idOf(els[2]))
    expect(titleOf(els[0])).toBe("⚙️ 过程 · 思考 1 · 工具 1 · 说明 1 段")
    expect(titleOf(els[2])).toBe("⚙️ 过程 · 工具 2 · 说明 1 段")
  })

  it("任务清单算过程，一起折进面板", () => {
    const els = cardElements(segsOf([todos(), reply("说明"), tools(["a"]), reply("结论")], settledOpts))
    expect(els.map((e) => e.tag)).toEqual(["collapsible_panel", "markdown"])
    expect(JSON.stringify(els[0].elements)).toContain("第一项")
  })

  it("折叠里的面板默认都收起，不按「最后两个展开」处理", () => {
    const segs = segsOf([think(), tools(["a"]), reply("说明"), tools(["b"]), reply("结论")], settledOpts)
    for (const s of segs) {
      if (s.type === "thinking" || s.type === "tools") expect(s.expanded).toBe(false)
    }
  })

  it("只有一个回复（没有中间说明）：不折，仍是原来的过程组加结论", () => {
    const els = cardElements(segsOf([think(), tools(["a"]), reply("结论")], settledOpts))
    expect(els.map((e) => idOf(e).split("_")[0])).toEqual(["grp", "reply"])
  })

  it("要折的区间放不进体积上限时，截断的是正文本身，仍留在折叠面板里", () => {
    const huge = "说".repeat(15000)
    const segs = segsOf([think(), tools(["a"]), reply(huge), tools(["b"]), reply("结论")], settledOpts)
    const els = cardElements(segs)
    expect(els.map((e) => e.tag)).toEqual(["collapsible_panel", "markdown"])
    expect(els[1].content).toBe("结论")
    expect(JSON.stringify(els[0].elements)).toContain("说说说")
  })
})

describe("daemon 生成卡片分段：什么时候折", () => {
  it("没收口（进行中）不折", () => {
    const segs = segsOf([think(), tools(["a"]), reply("说明"), tools(["b"]), reply("结论")], { ...settledOpts, finish: false, settled: false })
    expect(segs.some((s) => "fold" in s && s.fold)).toBe(false)
  })

  it("被打断的回合不折，说明原样留着", () => {
    const segs = segsOf([think(), tools(["a"]), reply("说明"), tools(["b"]), reply("结论")], { ...settledOpts, settled: false })
    expect(segs.some((s) => "fold" in s && s.fold)).toBe(false)
    expect(segs.filter((s) => s.type === "reply")).toHaveLength(2)
  })

  it("展示思考过程关闭时不折", () => {
    const segs = segsOf([tools(["a"]), reply("说明"), tools(["b"]), reply("结论")], { ...settledOpts, showThinking: false })
    expect(segs.some((s) => "fold" in s && s.fold)).toBe(false)
  })

  it("同一个折叠的成员共用同一份汇总", () => {
    const segs = segsOf([think(), tools(["a"]), reply("说明"), reply("结论")], settledOpts)
    const members = segs.flatMap((s) => ("fold" in s && s.fold ? [s.fold] : []))
    expect(members).toHaveLength(3)
    expect(new Set(members).size).toBe(1)
    expect(members[0]).toMatchObject({ thinkings: 1, toolCalls: 1, failed: 0, replies: 1 })
  })

  it("回复后隐藏思考开着（默认）：折叠区间里的中间说明和过程一起不留，只剩结论", () => {
    const segs = segsOf(
      [think(), tools(["a"]), reply("先看看日志"), tools(["b"]), reply("这是结论")],
      { finish: true, showThinking: true, settled: true },
    )
    expect(segs).toEqual([{ type: "reply", text: "这是结论" }])
  })

  it("回复后隐藏思考开着，但回合被打断：说明照旧保留", () => {
    const segs = segsOf(
      [think(), tools(["a"]), reply("先看看日志"), tools(["b"]), reply("这是结论")],
      { finish: true, showThinking: true, settled: false },
    )
    expect(segs.filter((s) => s.type === "reply").map((s) => (s as { text: string }).text)).toEqual(["先看看日志", "这是结论"])
  })

  it("回复后隐藏思考开着：折叠区间之外的回复仍保留（被图片隔开的各自区间）", () => {
    const segs = segsOf(
      [reply("图前的话"), image(), tools(["a"]), reply("说明"), reply("结论")],
      { finish: true, showThinking: true, settled: true },
    )
    expect(segs.filter((s) => s.type === "reply").map((s) => (s as { text: string }).text)).toEqual(["图前的话", "结论"])
    expect(segs.some((s) => s.type === "image")).toBe(true)
  })
})
