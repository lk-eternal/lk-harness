/**
 * 回合里文字逐字显示的进度算法：
 *   1. 按顺序推进：进度落在某个文字段中间就截到那里，后面的分段先不出现；
 *   2. 没有文字的分段（工具、引用的记录）要等前面的文字显示完才出现；
 *   3. 速度随积压加快：整块文字一次到达也能在两秒内追平，稳定流入时落后不超过 0.3 秒。
 */
import { describe, expect, it } from "vitest"
import type { AppChatSegment } from "../src/shared/app-chat-types"
import { advanceTyping, sliceSegmentsAt, totalTextLength } from "../src/renderer/components/chat/typed-segments"

const thinking = (text: string): AppChatSegment => ({ type: "thinking", text, ms: 100 })
const reply = (text: string): AppChatSegment => ({ type: "reply", text })
const tools: AppChatSegment = { type: "tools", tools: [{ name: "read", status: "done" }] }
const inline: AppChatSegment = { type: "item", itemId: "q1" }
const todos: AppChatSegment = { type: "todos", items: [{ content: "读代码", status: "pending" }] }

describe("totalTextLength", () => {
  it("只数思考和回复的字数，工具、引用的记录、任务清单不算", () => {
    expect(totalTextLength([thinking("abc"), tools, reply("de"), inline, todos])).toBe(5)
  })

  it("没有任何文字：0", () => {
    expect(totalTextLength([tools, inline])).toBe(0)
  })
})

describe("sliceSegmentsAt：按进度截出要显示的分段", () => {
  it("进度为 0：文字段不出现，前面没有文字的分段先出现", () => {
    expect(sliceSegmentsAt([tools, thinking("abc"), reply("de")], 0)).toEqual([tools])
  })

  it("进度落在文字段中间：截到那里，保留其余字段，后面的分段不出现", () => {
    expect(sliceSegmentsAt([thinking("abcd"), tools, reply("xy")], 2)).toEqual([{ type: "thinking", text: "ab", ms: 100 }])
  })

  it("前一段刚好显示完：没有文字的分段出现，下一个文字段还没开始就不出现", () => {
    expect(sliceSegmentsAt([thinking("ab"), tools, reply("xy")], 2)).toEqual([thinking("ab"), tools])
  })

  it("继续往下一个文字段里走", () => {
    expect(sliceSegmentsAt([thinking("ab"), tools, reply("xy")], 3)).toEqual([thinking("ab"), tools, reply("x")])
  })

  it("按顺序推进，不会同时显示两段文字", () => {
    expect(sliceSegmentsAt([thinking("aaaa"), reply("bbbb")], 3)).toEqual([{ type: "thinking", text: "aaa", ms: 100 }])
  })

  it("进度到总长或超过：原样返回全部", () => {
    const segs = [thinking("ab"), tools, reply("xy"), inline]
    expect(sliceSegmentsAt(segs, 4)).toEqual(segs)
    expect(sliceSegmentsAt(segs, 99)).toEqual(segs)
  })

  it("进度是小数：向下取整", () => {
    expect(sliceSegmentsAt([reply("abcd")], 2.9)).toEqual([reply("ab")])
  })

  it("空文字的分段原样出现，不卡住后面的分段", () => {
    expect(sliceSegmentsAt([reply(""), tools], 0)).toEqual([reply(""), tools])
  })

  it("不把代理对（emoji）拆成半个", () => {
    expect(sliceSegmentsAt([reply("a😀b")], 2)).toEqual([reply("a😀")])
  })

  it("不改入参", () => {
    const segs = [thinking("abcd"), reply("xy")]
    const before = JSON.stringify(segs)
    sliceSegmentsAt(segs, 2)
    expect(JSON.stringify(segs)).toBe(before)
  })
})

const FRAME_MS = 1000 / 60

/** 一整块文字一次到达，逐帧追赶，返回追平花了多少毫秒 */
function msToCatchUp(total: number): number {
  let shown = 0
  let frames = 0
  while (shown < total && frames < 100_000) {
    shown = advanceTyping(shown, total, FRAME_MS)
    frames++
  }
  return frames * FRAME_MS
}

describe("advanceTyping：速度随积压加快", () => {
  it("没有积压：停在总长；进度超过总长也收回到总长", () => {
    expect(advanceTyping(10, 10, FRAME_MS)).toBe(10)
    expect(advanceTyping(12, 10, FRAME_MS)).toBe(10)
  })

  it("积压很小：速度接近基础速度，每秒约 100 字", () => {
    expect(advanceTyping(0, 5, 10)).toBeCloseTo(1.025, 3)
  })

  it("不会超过总长", () => {
    expect(advanceTyping(0, 3, 60_000)).toBe(3)
  })

  it("积压越大，同样时间前进得越多", () => {
    const small = advanceTyping(0, 20, FRAME_MS)
    const large = advanceTyping(0, 2000, FRAME_MS)
    expect(large).toBeGreaterThan(small)
  })

  it("整块文字一次到达：200 字 1 秒内、500 字 1.5 秒内、2000 字 2 秒内追平", () => {
    expect(msToCatchUp(200)).toBeLessThan(1000)
    expect(msToCatchUp(500)).toBeLessThan(1500)
    expect(msToCatchUp(2000)).toBeLessThan(2000)
  })

  it("每秒稳定流入 200 字：落后不超过 0.3 秒（60 字）", () => {
    const perFrame = (200 * FRAME_MS) / 1000
    let total = 0
    let shown = 0
    let worst = 0
    for (let frame = 0; frame < 300; frame++) {
      total += perFrame
      shown = advanceTyping(shown, total, FRAME_MS)
      if (frame > 60) worst = Math.max(worst, total - shown)
    }
    expect(worst).toBeLessThan(60)
  })
})
