import { describe, expect, it } from "vitest"
import { findTurnFolds, formatFoldCounts, type TurnSegmentKind } from "../src/shared/turn-fold"

const P: TurnSegmentKind = "process"
const R: TurnSegmentKind = "reply"
const O: TurnSegmentKind = "other"

describe("findTurnFolds", () => {
  it("没有分段、没有回复时不折", () => {
    expect(findTurnFolds([])).toEqual([])
    expect(findTurnFolds([P, P, P])).toEqual([])
  })

  it("最后一个回复是结论：它之前夹着说明的过程折成一块，结论不在里面", () => {
    expect(findTurnFolds([P, P, R, P, R])).toEqual([{ start: 0, end: 4 }])
  })

  it("只有一个回复：没有中间说明，不折", () => {
    expect(findTurnFolds([P, P, P, R])).toEqual([])
  })

  it("结论之后的内容不参与折叠", () => {
    expect(findTurnFolds([P, R, P, R, P])).toEqual([{ start: 0, end: 3 }])
  })

  it("其余内容（问题、图片、文件）把前后隔成各自的区间", () => {
    expect(findTurnFolds([P, R, O, P, R, P, R])).toEqual([
      { start: 0, end: 2 },
      { start: 3, end: 6 },
    ])
  })

  it("只有回复的区间不折：AI 特意给出的正文夹在记录之间", () => {
    expect(findTurnFolds([R, O, R])).toEqual([])
  })

  it("只有过程的区间不折", () => {
    expect(findTurnFolds([R, O, P, P, R])).toEqual([])
  })

  it("全部是回复（没有过程）时不折", () => {
    expect(findTurnFolds([R, R, R])).toEqual([])
  })
})

describe("formatFoldCounts", () => {
  it("思考、工具、说明都有时用 · 连起来", () => {
    expect(formatFoldCounts({ thinkings: 2, toolCalls: 3, replies: 2 })).toBe("思考 2 · 工具 3 · 说明 2 段")
  })

  it("数量为 0 的项不出现", () => {
    expect(formatFoldCounts({ thinkings: 0, toolCalls: 4, replies: 1 })).toBe("工具 4 · 说明 1 段")
    expect(formatFoldCounts({ thinkings: 0, toolCalls: 0, replies: 0 })).toBe("")
  })
})
