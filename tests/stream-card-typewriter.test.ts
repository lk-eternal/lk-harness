/**
 * 飞书流式卡的打字机：
 *   1. 整卡什么时候开流式：时间线末尾是正文（正在写）才开；末尾是工具、思考，或卡上有问题块时关，右键、转发才可用。
 *      停止按钮不再关流式（流式期间按钮能点）。
 *   2. 增量推送：正文变长且以卡上现有正文为前缀时，整卡覆盖之前先把完整新正文推给 reply_md，这一段才会逐字出现；
 *      其余情况不推，整卡覆盖本来就带完整正文，推送失败也不用补救。
 *
 * 直接驱动 daemon 里真实的 update/finish，通道里挂假的飞书发送器；只伪造 Date，其余定时器保持真实。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  agentStreamCards,
  channels,
  finishAgentStreamCard,
  tickStreamCardFooters,
  updateAgentStreamCard,
} from "../src/daemon.js"
import { LarkSender } from "../src/shared/lark-core.js"

type El = Record<string, any>
const CHANNEL = "ch_typewriter_test"
const CHAT = `${CHANNEL}|oc_typewriter_test`
const SESSION = `${CHAT}::D:\\ws\\typewriter-test`
const CARD = "card_typewriter_test"
const BASE_MS = Date.parse("2026-12-02T03:00:00Z")

/** 发送器收到的调用，按先后记下来：断言「先推送、后整卡覆盖」 */
const calls: string[] = []
const puts: El[] = []
const pushes: Array<{ content: string; seq: number }> = []
const sender = {
  updateStreamingCard: vi.fn(async (_cardId: string, card: El, seq?: number) => {
    calls.push(`put:${seq}`)
    puts.push(card)
    return true
  }),
  streamCardElementContent: vi.fn(async (_cardId: string, content: string, seq: number) => {
    calls.push(`push:${seq}`)
    pushes.push({ content, seq })
    return true
  }),
  closeStreamingCard: vi.fn(async (_cardId: string, seq?: number) => {
    calls.push(`close:${seq}`)
    return true
  }),
  replaceCardElement: vi.fn(async () => true),
}
const rt: any = {
  // 展示思考过程开着：卡上才有工具、才有「末尾是工具」这一档；关着时过程不上卡
  cfg: { id: CHANNEL, name: "typewriter-test", type: "feishu", mainUserEnabled: false, mainUserChatId: "", workspaceDir: "", showThinkingOthers: true },
  sender,
  lastP2pChatId: null,
  bindArmed: false,
}
const ch: any = { type: "feishu", rt, chatId: "oc_typewriter_test" }

const reply = (text: string) => ({ type: "reply" as const, text })
const tools = () => ({ type: "tools" as const, tools: [{ name: "read", status: "done" }] })
const frame = (...segments: Array<ReturnType<typeof reply> | ReturnType<typeof tools>>) =>
  updateAgentStreamCard(SESSION, { segments }, ch, CARD)
const lastPut = (): El => puts.at(-1)!
const replyMdOf = (card: El): El | undefined => card.body.elements.find((el: El) => el.element_id === "reply_md")

function seedCard() {
  const state: any = {
    cardId: CARD, messageId: "om_typewriter_test", sequence: 0, channelId: CHANNEL, showThinking: false,
    lastHash: "", lastSegments: [], mcpReplies: [], createdAt: Date.now(), inflight: Promise.resolve(),
    panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set(), questionBlocks: [],
  }
  agentStreamCards.set(SESSION, state)
  return state
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(BASE_MS)
  calls.length = 0
  puts.length = 0
  pushes.length = 0
  sender.updateStreamingCard.mockClear()
  sender.streamCardElementContent.mockReset().mockImplementation(async (_cardId: string, content: string, seq: number) => {
    calls.push(`push:${seq}`)
    pushes.push({ content, seq })
    return true
  })
  sender.closeStreamingCard.mockClear()
  channels.set(CHANNEL, rt)
})
afterEach(() => {
  vi.useRealTimers()
  agentStreamCards.delete(SESSION)
  channels.delete(CHANNEL)
})

describe("整卡什么时候开流式", () => {
  const build = (segments: any[], extra: Record<string, unknown> = {}) =>
    LarkSender.buildStreamingCardJson({ status: "streaming", segments, ...extra }) as El

  it("时间线末尾是正文：开流式，并带上打字机参数", () => {
    const card = build([reply("正在写")])
    expect(card.config.streaming_mode).toBe(true)
    expect(card.config.streaming_config).toEqual({
      print_frequency_ms: { default: 30 },
      print_step: { default: 2 },
      print_strategy: "fast",
    })
  })

  it("末尾是工具：关流式，也不带打字机参数", () => {
    const card = build([reply("先说一句"), { type: "tools", steps: [{ title: "read", status: "success" }] }])
    expect(card.config.streaming_mode).toBe(false)
    expect(card.config.streaming_config).toBeUndefined()
  })

  it("工具之后又写新的一段正文：重新开流式，打字机目标是最新这段", () => {
    const card = build([
      reply("第一段"),
      { type: "tools", steps: [{ title: "read", status: "success" }] },
      reply("第二段"),
    ])
    expect(card.config.streaming_mode).toBe(true)
    expect(replyMdOf(card)?.content).toBe("第二段")
  })

  it("卡上有问题块（不管答没答过）：关流式，正文不再是 reply_md", () => {
    const card = build([reply("请选择"), { type: "question", records: { elementId: "q_rec", rows: [{ title: "选哪个", answer: "A" }] } }])
    expect(card.config.streaming_mode).toBe(false)
    expect(replyMdOf(card)).toBeUndefined()
  })

  it("带停止按钮的运行中卡：照样开流式（流式期间按钮能点）", () => {
    const card = build([reply("正在写")], { stopValue: { kind: "stop_turn" } })
    expect(card.config.streaming_mode).toBe(true)
  })

  it("收口后的卡：关流式", () => {
    const card = LarkSender.buildStreamingCardJson({ status: "completed", segments: [reply("写完了")] }) as El
    expect(card.config.streaming_mode).toBe(false)
  })

  it("readTypewriterTarget：读出这一帧是否流式和 reply_md 的正文；卡上没有 reply_md 时正文为空", () => {
    expect(LarkSender.readTypewriterTarget(build([reply("正在写")]))).toEqual({ streaming: true, replyText: "正在写" })
    expect(LarkSender.readTypewriterTarget(build([{ type: "tools", steps: [{ title: "read", status: "success" }] }])))
      .toEqual({ streaming: false, replyText: undefined })
  })
})

describe("增量推送给 reply_md", () => {
  it("第一块正文随整卡覆盖上屏，不推送；之后变长：先推完整新正文，再整卡覆盖，序号严格递增", async () => {
    seedCard()
    await frame(reply("你好"))
    expect(pushes).toHaveLength(0)
    expect(replyMdOf(lastPut())?.content).toBe("你好")

    await frame(reply("你好，世界"))
    expect(pushes).toEqual([{ content: "你好，世界", seq: 2 }])
    expect(calls).toEqual(["put:1", "push:2", "put:3"])
    expect(replyMdOf(lastPut())?.content).toBe("你好，世界")
  })

  it("正文没变（只是页脚走表）：不推送", async () => {
    seedCard()
    await frame(reply("你好"))
    vi.setSystemTime(Date.now() + 6_000)
    tickStreamCardFooters()
    for (let i = 0; i < 50 && puts.length < 2; i++) await new Promise((r) => setTimeout(r, 0))
    expect(puts).toHaveLength(2)
    expect(pushes).toHaveLength(0)
  })

  it("前缀变了（不是在原文后面追加）：不推送，整段随整卡覆盖上屏", async () => {
    seedCard()
    await frame(reply("你好呀"))
    await frame(reply("完全不同的另一句话"))
    expect(pushes).toHaveLength(0)
    expect(replyMdOf(lastPut())?.content).toBe("完全不同的另一句话")
  })

  it("上一帧卡不在流式（末尾是工具）：再写正文时不推送；之后的增量才推", async () => {
    const state = seedCard()
    await frame(tools())
    expect(state.streamingOn).toBe(false)

    await frame(tools(), reply("新的一段"))
    expect(pushes).toHaveLength(0)
    expect(state.streamingOn).toBe(true)

    await frame(tools(), reply("新的一段继续写"))
    expect(pushes).toEqual([{ content: "新的一段继续写", seq: 3 }])
  })

  it("末尾从正文变成工具：这一帧关流式，不推送", async () => {
    const state = seedCard()
    await frame(reply("先说一句"))
    await frame(reply("先说一句，再查一下"), tools())
    expect(pushes).toHaveLength(0)
    expect(lastPut().config.streaming_mode).toBe(false)
    expect(state.streamingOn).toBe(false)
  })

  it("推送失败：整卡覆盖照常发出且带完整正文，卡上正文以整卡覆盖为准", async () => {
    const state = seedCard()
    await frame(reply("你好"))
    sender.streamCardElementContent.mockImplementationOnce(async () => false)
    await frame(reply("你好，世界"))
    expect(replyMdOf(lastPut())?.content).toBe("你好，世界")
    expect(state.replyOnCard).toBe("你好，世界")

    await frame(reply("你好，世界！"))
    expect(pushes).toEqual([{ content: "你好，世界！", seq: 4 }])
  })

  it("收口：先关流式再整卡覆盖，不再推送；整卡不是流式", async () => {
    const state = seedCard()
    await frame(reply("你好"))
    await frame(reply("你好，世界"))
    pushes.length = 0
    calls.length = 0

    await finishAgentStreamCard(SESSION, { segments: [reply("你好，世界，再见")] }, ch, CARD)
    expect(pushes).toHaveLength(0)
    expect(calls).toEqual(["close:4", "put:5"])
    expect(lastPut().config.streaming_mode).toBe(false)
    expect(replyMdOf(lastPut())?.content).toBe("你好，世界，再见")
    expect(state.streamingOn).toBe(false)
  })
})
