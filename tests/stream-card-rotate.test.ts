import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  channelType: "app",
  posts: [] as Array<Record<string, unknown>>,
  finishGate: null as Promise<void> | null,
}))

vi.mock("../electron/config-store", () => ({
  resolveChannelForSession: () => ({
    id: "ch1",
    type: h.channelType,
    mainUserEnabled: false,
    showThinkingOthers: true,
  }),
}))
vi.mock("../electron/daemon-client", () => ({
  readLockFile: () => ({ port: 1 }),
  httpPost: async (_url: string, body: Record<string, unknown>) => {
    h.posts.push(body)
    if (body.action === "finish" && h.finishGate) await h.finishGate
    return { ok: true, cardId: (body.card_id as string | undefined) ?? `card-${h.posts.length}` }
  },
}))
vi.mock("../electron/ui-logger", () => ({ pushUiLog: vi.fn() }))

import { flushStreamCard, newStreamAgg, rotateStreamCard, type StreamCardHost } from "../electron/stream-card"

const SESSION = "ch1::chat1"
const actions = () => h.posts.map((p) => p.action)
const tick = () => new Promise<void>((r) => setTimeout(r, 20))

function hostWithCard(): StreamCardHost {
  const agg = newStreamAgg(true)
  agg.segments = [{ type: "reply", text: "插话前的回复" }]
  agg.ensured = true
  agg.cardId = "card-old"
  return { sessionKey: SESSION, streamAgg: agg }
}

beforeEach(() => {
  h.channelType = "app"
  h.posts = []
  h.finishGate = null
})

describe("回合中途换卡 rotateStreamCard", () => {
  it("已建卡：旧卡收口、换上新队列，返回 true", async () => {
    const host = hostWithCard()
    const old = host.streamAgg!
    expect(rotateStreamCard(host)).toBe(true)
    expect(host.streamAgg).not.toBe(old)
    expect(host.streamAgg!.finished).toBe(false)
    expect(old.finished).toBe(true)
    await tick()
    expect(actions()).toEqual(["finish"])
    expect(h.posts[0].card_id).toBe("card-old")
  })

  it("新队列的首个 ensure 等旧卡 finish 落定后才发，且出生晚于旧卡收口", async () => {
    let release!: () => void
    h.finishGate = new Promise<void>((r) => { release = r })
    const host = hostWithCard()
    rotateStreamCard(host)
    const next = host.streamAgg!
    next.bornAt = 1000
    next.segments = [{ type: "reply", text: "插话后的回复" }]
    next.dirty = true

    const flushed = flushStreamCard(host, false)
    await tick()
    expect(actions()).toEqual(["finish"])

    release()
    await flushed
    expect(actions()).toEqual(["finish", "ensure", "update"])
    expect(h.posts[1].queue_born_at as number).toBeGreaterThan(1000)
  })

  it("还没建卡：没有可收口的，返回 false，不发 finish，照样换新队列", async () => {
    const agg = newStreamAgg(true)
    const host: StreamCardHost = { sessionKey: SESSION, streamAgg: agg }
    expect(rotateStreamCard(host)).toBe(false)
    expect(host.streamAgg).not.toBe(agg)
    await tick()
    expect(h.posts).toEqual([])
  })

  it("通道不带流式卡：没有队列可换，返回 false", async () => {
    h.channelType = "wechat"
    const host: StreamCardHost = { sessionKey: SESSION, streamAgg: null }
    expect(rotateStreamCard(host)).toBe(false)
    expect(host.streamAgg).toBeNull()
    expect(h.posts).toEqual([])
  })
})
