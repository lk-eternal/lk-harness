import { describe, expect, it } from "vitest"
import type { AppChatSegment } from "../src/shared/app-chat-types"
import { groupSegments, layoutTurn, summarizeFold, summarizeGroup, type FoldSegment, type ProcessSegment } from "../src/renderer/components/chat/segment-groups"

const thinking = (ms?: number): AppChatSegment => ({ type: "thinking", text: "...", ms })
const tools = (...names: string[]): AppChatSegment => ({
  type: "tools",
  tools: names.map((name) => ({ name, status: "done", summary: `${name} 的参数` })),
})
const reply = (text = "好的"): AppChatSegment => ({ type: "reply", text })
const todos = (): AppChatSegment => ({ type: "todos", items: [{ content: "a", status: "pending" }] })

describe("groupSegments", () => {
  it("没有分段时没有块", () => {
    expect(groupSegments([])).toEqual([])
  })

  it("连续的思考和工具折成一组，下标对得上原数组", () => {
    const segs = [thinking(1000), tools("read"), thinking(2000), tools("grep"), reply()]
    const blocks = groupSegments(segs)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toEqual({ kind: "group", start: 0, segs: segs.slice(0, 4) })
    expect(blocks[1]).toEqual({ kind: "single", index: 4, seg: segs[4] })
  })

  it("单个思考或单个工具块不折叠", () => {
    const segs = [thinking(), reply(), tools("read"), reply()]
    expect(groupSegments(segs).map((b) => b.kind)).toEqual(["single", "single", "single", "single"])
  })

  it("回复和任务清单把前后的过程隔成不同的组", () => {
    const segs = [thinking(), tools("read"), reply("中间说明"), tools("grep"), thinking(), todos(), tools("shell")]
    const blocks = groupSegments(segs)
    expect(blocks.map((b) => b.kind)).toEqual(["group", "single", "group", "single", "single"])
    const second = blocks[2]
    expect(second.kind === "group" && second.start).toBe(3)
    expect(blocks[3]).toMatchObject({ kind: "single", index: 5 })
    expect(blocks[4]).toMatchObject({ kind: "single", index: 6 })
  })

  it("回合进行中追加分段，已有的组起点不变（组件靠它保持展开状态）", () => {
    const base = [thinking(), tools("read")]
    const before = groupSegments(base)[0]
    const after = groupSegments([...base, thinking(), tools("grep")])[0]
    expect(before.kind === "group" && before.start).toBe(0)
    expect(after.kind === "group" && after.start).toBe(0)
    expect(after.kind === "group" && after.segs).toHaveLength(4)
  })

  it("单个分段在追加后升级为组时，原来的分段并入组里", () => {
    expect(groupSegments([thinking()]).map((b) => b.kind)).toEqual(["single"])
    expect(groupSegments([thinking(), tools("read")]).map((b) => b.kind)).toEqual(["group"])
  })
})

describe("summarizeGroup", () => {
  const run = (...segs: AppChatSegment[]) => segs as ProcessSegment[]

  it("统计思考次数、工具调用次数和失败数", () => {
    const s = summarizeGroup(run(
      thinking(),
      { type: "tools", tools: [{ name: "read", status: "done" }, { name: "grep", status: "error" }] },
      thinking(),
      tools("shell"),
    ))
    expect(s).toMatchObject({ thinkings: 2, toolCalls: 3, failed: 1 })
  })

  it("最后一条操作取最后一次工具调用，哪怕后面还跟着思考", () => {
    const s = summarizeGroup(run(tools("read", "grep"), thinking(500), tools("glob"), thinking(800)))
    expect(s.lastTool?.name).toBe("glob")
    expect(s.endsWithThinking).toBe(true)
  })

  it("同一个工具块里有多项调用时取最后一项", () => {
    const s = summarizeGroup(run(thinking(), tools("read", "grep")))
    expect(s.lastTool?.name).toBe("grep")
    expect(s.endsWithThinking).toBe(false)
  })

  it("只有思考时没有工具，记下最后一段思考的耗时", () => {
    const s = summarizeGroup(run(thinking(1200), thinking(3400)))
    expect(s.lastTool).toBeUndefined()
    expect(s.lastThinkingMs).toBe(3400)
    expect(s.toolCalls).toBe(0)
  })

  it("空的工具块不会产生最后一条操作", () => {
    const s = summarizeGroup(run(thinking(), { type: "tools", tools: [] }))
    expect(s.lastTool).toBeUndefined()
    expect(s.toolCalls).toBe(0)
  })
})

describe("layoutTurn", () => {
  const item = (itemId: string): AppChatSegment => ({ type: "item", itemId })
  const kinds = (segs: AppChatSegment[], settled = true) => layoutTurn(segs, settled).map((b) => b.kind)

  it("没收口时不折：和 groupSegments 一样", () => {
    const segs = [thinking(), tools("a"), reply("中间"), tools("b"), reply("结论")]
    expect(layoutTurn(segs, false)).toEqual(groupSegments(segs))
  })

  it("收口后：最后一个回复之前夹着说明的过程折成一块，最后一个回复原样留着", () => {
    const segs = [thinking(), tools("a"), reply("中间"), tools("b"), reply("结论")]
    const blocks = layoutTurn(segs, true)
    expect(blocks.map((b) => b.kind)).toEqual(["fold", "single"])
    expect(blocks[0]).toMatchObject({ kind: "fold", start: 0 })
    expect(blocks[0].kind === "fold" && blocks[0].segs).toEqual(segs.slice(0, 4))
    expect(blocks[1]).toMatchObject({ kind: "single", index: 4 })
  })

  it("折叠块里的子块仍按原规则分组，下标是原数组的下标", () => {
    const segs = [thinking(), tools("a"), reply("中间"), tools("b"), thinking(), reply("结论")]
    const fold = layoutTurn(segs, true)[0]
    expect(fold.kind === "fold" && fold.blocks.map((b) => b.kind)).toEqual(["group", "single", "group"])
    const last = fold.kind === "fold" ? fold.blocks[2] : undefined
    expect(last).toMatchObject({ kind: "group", start: 3 })
  })

  it("只有一个回复：没有中间说明，不折", () => {
    const segs = [thinking(), tools("a"), thinking(), tools("b"), reply("结论")]
    expect(kinds(segs)).toEqual(["group", "single"])
  })

  it("没有回复：不折", () => {
    expect(kinds([thinking(), tools("a"), thinking(), tools("b")])).toEqual(["group"])
  })

  it("结论后面还有工具：结论和它后面的内容照常显示", () => {
    const segs = [tools("a"), reply("中间"), tools("b"), reply("结论"), tools("memory_save")]
    const blocks = layoutTurn(segs, true)
    expect(blocks.map((b) => b.kind)).toEqual(["fold", "single", "single"])
    expect(blocks[2]).toMatchObject({ kind: "single", index: 4 })
  })

  it("引用的记录不折，它把前后隔成各自的区间", () => {
    const segs = [tools("a"), reply("中间"), item("q1"), tools("b"), reply("也是中间"), tools("c"), reply("结论")]
    const blocks = layoutTurn(segs, true)
    expect(blocks.map((b) => b.kind)).toEqual(["fold", "single", "fold", "single"])
    expect(blocks[1]).toMatchObject({ kind: "single", index: 2 })
    expect(blocks[2]).toMatchObject({ kind: "fold", start: 3 })
  })

  it("只有回复的区间不折：AI 特意给出的正文夹在记录之间", () => {
    const segs = [reply("前面的话"), item("img"), reply("后面的话")]
    expect(kinds(segs)).toEqual(["single", "single", "single"])
  })

  it("只有过程的区间不折成一块，仍由原来的分组折成一行", () => {
    const segs = [reply("开头"), item("img"), thinking(), tools("a"), reply("结论")]
    expect(kinds(segs)).toEqual(["single", "single", "group", "single"])
  })
})

describe("summarizeFold", () => {
  const fold = (...segs: AppChatSegment[]) => segs as FoldSegment[]

  it("统计思考、工具调用、失败数和中间说明的段数", () => {
    const s = summarizeFold(fold(
      thinking(),
      { type: "tools", tools: [{ name: "read", status: "done" }, { name: "grep", status: "error" }] },
      reply("一"),
      thinking(),
      reply("二"),
    ))
    expect(s).toEqual({ thinkings: 2, toolCalls: 2, failed: 1, replies: 2 })
  })
})
