import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  showThinking: false,
  channelType: "app",
  posts: [] as Array<Record<string, unknown>>,
}))

vi.mock("../electron/config-store", () => ({
  resolveChannelForSession: () => ({
    id: "ch1",
    type: h.channelType,
    mainUserEnabled: false,
    showThinkingOthers: h.showThinking,
  }),
}))
vi.mock("../electron/daemon-client", () => ({
  readLockFile: () => ({ port: 1 }),
  httpPost: async (_url: string, body: Record<string, unknown>) => {
    h.posts.push(body)
    return { ok: true, cardId: "card-1" }
  },
}))
vi.mock("../electron/ui-logger", () => ({ pushUiLog: vi.fn() }))

import {
  buildStreamPayload,
  endStreamRound,
  flushStreamCard,
  isPayloadEmpty,
  newStreamAgg,
  type StreamAgg,
  type StreamCardHost,
} from "../electron/stream-card"

const SESSION = "ch1::chat1"

/** 一个回合：说明 → 工具 → 说明 → 工具 → 结论 */
function turn(): StreamAgg {
  const agg = newStreamAgg(true)
  agg.segments = [
    { type: "reply", text: "先看一下现状" },
    { type: "tools", tools: [{ callId: "1", name: "Read", status: "completed", summary: "a.ts" }] },
    { type: "reply", text: "再确认一处" },
    { type: "tools", tools: [{ callId: "2", name: "Grep", status: "completed", summary: "x" }] },
    { type: "reply", text: "结论：改这一处" },
  ]
  agg.ensured = true
  agg.cardId = "card-1"
  return agg
}

const replies = (payload: { segments: Array<{ type: string; text?: string }> }) =>
  payload.segments.filter((s) => s.type === "reply").map((s) => s.text)

beforeEach(() => {
  h.showThinking = false
  h.channelType = "app"
  h.posts = []
})

describe("思考关闭：最终帧只留最后一段回复", () => {
  it("正常收口的最终帧只有最后一段", () => {
    expect(replies(buildStreamPayload(turn(), SESSION, { settled: true }))).toEqual(["结论：改这一处"])
  })

  it("进行中的帧不裁：中间的说明照常展示（隔着的几段合并成一段）", () => {
    expect(replies(buildStreamPayload(turn(), SESSION))).toEqual(["先看一下现状\n\n再确认一处\n\n结论：改这一处"])
  })

  it("最后一段是空白时，取它之前最后一段有内容的", () => {
    const agg = turn()
    agg.segments.push({ type: "tools", tools: [{ callId: "3", name: "memory_save", status: "completed", summary: "" }] })
    agg.segments.push({ type: "reply", text: "  \n" })
    expect(replies(buildStreamPayload(agg, SESSION, { settled: true }))).toEqual(["结论：改这一处"])
  })

  it("结论之后又调了工具：结论仍是最后一段回复，工具不出现", () => {
    const agg = turn()
    agg.segments.push({ type: "tools", tools: [{ callId: "3", name: "memory_save", status: "completed", summary: "" }] })
    const payload = buildStreamPayload(agg, SESSION, { settled: true })
    expect(payload.segments).toEqual([{ type: "reply", text: "结论：改这一处" }])
  })

  it("一段回复也没有：最终帧是空的，不凭空造内容", () => {
    const agg = newStreamAgg(true)
    agg.segments = [{ type: "tools", tools: [{ callId: "1", name: "Read", status: "completed", summary: "" }] }]
    expect(buildStreamPayload(agg, SESSION, { settled: true }).segments).toEqual([])
  })
})

describe("思考开启：不裁剪", () => {
  it("最终帧里每一段回复都在，工具也在", () => {
    h.showThinking = true
    const payload = buildStreamPayload(turn(), SESSION, { settled: true })
    expect(replies(payload)).toEqual(["先看一下现状", "再确认一处", "结论：改这一处"])
    expect(payload.segments.filter((s) => s.type === "tools")).toHaveLength(2)
  })
})

describe("飞书卡：时间线原样送给 daemon，隐藏过程和只留结论在那边做", () => {
  beforeEach(() => {
    h.channelType = "feishu"
  })

  it("思考关闭：工具照样在，几段回复各自成段，收口帧和进行中的帧一样", () => {
    const settled = buildStreamPayload(turn(), SESSION, { settled: true })
    expect(settled).toEqual(buildStreamPayload(turn(), SESSION))
    expect(settled.segments.map((s) => s.type)).toEqual(["reply", "tools", "reply", "tools", "reply"])
    expect(replies(settled)).toEqual(["先看一下现状", "再确认一处", "结论：改这一处"])
  })

  it("收口（flush finish）送出的最终帧一段不少", async () => {
    const agg = turn()
    await flushStreamCard({ sessionKey: SESSION, streamAgg: agg }, true)
    const post = h.posts.find((p) => p.action === "finish")!
    expect(replies({ segments: post.segments as never })).toEqual(["先看一下现状", "再确认一处", "结论：改这一处"])
  })

  it("只有工具、没有正文的载荷：思考关闭时算空，不为它建卡", () => {
    const agg = newStreamAgg(true)
    agg.segments = [{ type: "tools", tools: [{ callId: "1", name: "Read", status: "completed", summary: "" }] }]
    const payload = buildStreamPayload(agg, SESSION)
    expect(payload.segments).toHaveLength(1)
    expect(isPayloadEmpty(payload, SESSION)).toBe(true)
    agg.segments.push({ type: "reply", text: "开始" })
    expect(isPayloadEmpty(buildStreamPayload(agg, SESSION), SESSION)).toBe(false)
  })

  it("思考开启：只有工具的载荷不算空", () => {
    h.showThinking = true
    const agg = newStreamAgg(true)
    agg.segments = [{ type: "tools", tools: [{ callId: "1", name: "Read", status: "completed", summary: "" }] }]
    expect(isPayloadEmpty(buildStreamPayload(agg, SESSION), SESSION)).toBe(false)
  })
})

describe("收口路径：谁传 settled", () => {
  const hostOf = (agg: StreamAgg): StreamCardHost => ({ sessionKey: SESSION, streamAgg: agg })
  const finishPost = () => h.posts.find((p) => p.action === "finish")

  it("正常收口（flush finish）：只留最后一段", async () => {
    const agg = turn()
    await flushStreamCard(hostOf(agg), true)
    expect(replies({ segments: finishPost()!.segments as never })).toEqual(["结论：改这一处"])
  })

  it("被中断的收口：保留全部，并带 interrupted", async () => {
    const agg = turn()
    await flushStreamCard(hostOf(agg), true, { interrupted: true })
    const post = finishPost()!
    expect(replies({ segments: post.segments as never })).toEqual(["先看一下现状\n\n再确认一处\n\n结论：改这一处"])
    expect(post.interrupted).toBe(true)
  })

  it("下一回合开始时补收口的卡（endStreamRound）：只留最后一段", async () => {
    const agg = turn()
    endStreamRound(hostOf(agg))
    await agg.inflight
    expect(replies({ segments: finishPost()!.segments as never })).toEqual(["结论：改这一处"])
  })
})
