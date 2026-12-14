/**
 * 飞书流式卡 × 连续对话的「发回复」工具：回合正常收口时，这一轮用工具回复过，卡上只留工具发的内容，
 * Agent 自己流出来的正文不再留；没用过工具、或回合被打断，照旧全留（兜底，不能让用户什么都看不到）。
 * 工具发的内容在 daemon 里是 mcpReplies（byTool），渲染时叠到 SDK 时间线上；Electron 送来的时间线不含它。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  agentStreamCards,
  buildCardSegmentsFromPayload,
  channels,
  finishAgentStreamCard,
} from "../src/daemon.js"

type El = Record<string, any>
type Payload = Parameters<typeof buildCardSegmentsFromPayload>[0]
type Seg = Payload["segments"][number]
type Opts = Parameters<typeof buildCardSegmentsFromPayload>[1]

const reply = (text: string): Seg => ({ type: "reply", text })
/** 其他 send 发出来的正文（系统通知等），不是发回复工具发的 */
const mcpReply = (text: string): Seg => ({ type: "reply", text, fromMcp: true })
/** 发回复工具发的 */
const toolReply = (text: string): Seg => ({ type: "reply", text, fromMcp: true, byReplyTool: true })
const tools = (): Seg => ({ type: "tools", tools: [{ name: "read", status: "completed" }] })
const thinking = (text: string): Seg => ({ type: "thinking", text })
const question = (answered?: string): Seg => ({ type: "question", blockId: "q1", text: "确认执行吗？", options: ["确认", "取消"], ...(answered ? { answered } : {}) })
const image = (): Seg => ({ type: "image", imageKey: "k", width: 1, height: 1 })

const settledHidden: Opts = { finish: true, showThinking: false, settled: true }
const settledShown: Opts = { finish: true, showThinking: true, hideThinkingOnFinish: false, settled: true }
const interrupted: Opts = { finish: true, showThinking: false }
const inRun: Opts = { finish: false, showThinking: false }

const run = (segments: Seg[], opts: Opts) => buildCardSegmentsFromPayload({ segments }, opts)
const replyTexts = (segs: ReturnType<typeof run>) => segs.filter((s) => s.type === "reply").map((s) => (s as { text: string }).text)
const kinds = (segs: ReturnType<typeof run>) => segs.map((s) => s.type)

describe("回合正常收口、这一轮用工具回复过：只留工具发的内容", () => {
  it("Agent 自己流出来的正文全部不留，工具发的一句不少", () => {
    const segs = run([reply("收到"), tools(), toolReply("结论：已处理"), tools(), reply("再补一句")], settledHidden)
    expect(replyTexts(segs)).toEqual(["结论：已处理"])
  })

  it("分几次发：每次都留，顺序不变", () => {
    const segs = run([reply("先看看"), toolReply("先说结论"), tools(), toolReply("再补一句"), reply("收尾")], settledHidden)
    expect(replyTexts(segs)).toEqual(["先说结论\n\n再补一句"])
  })

  it("思考打开：思考和工具过程照留（折起来），正文只剩工具发的", () => {
    const segs = run([thinking("想一想"), reply("收到"), tools(), toolReply("结论：已处理"), reply("再补一句")], settledShown)
    expect(kinds(segs)).toContain("thinking")
    expect(kinds(segs)).toContain("tools")
    expect(replyTexts(segs)).toEqual(["结论：已处理"])
  })

  it("其他 send 发的正文照留，和工具发的各自保留", () => {
    const segs = run([reply("收到"), mcpReply("已发送 payload.json"), tools(), toolReply("结论"), reply("收尾")], settledHidden)
    expect(replyTexts(segs)).toEqual(["已发送 payload.json\n\n结论"])
  })

  it("图片、问题记录留在原位", () => {
    const segs = run([tools(), question("确认"), reply("已确认，开始执行"), image(), toolReply("结论")], settledHidden)
    expect(kinds(segs)).toEqual(["question", "image", "reply"])
    expect(replyTexts(segs)).toEqual(["结论"])
  })

  it("工具发的是空白：不算回复过，Agent 的正文照旧按原规则留", () => {
    const segs = run([reply("说明"), tools(), reply("结论"), toolReply("  \n")], settledHidden)
    expect(replyTexts(segs)).toEqual(["结论"])
  })
})

describe("不满足条件：和以前完全一样", () => {
  it("进行中的帧：Agent 的正文和工具发的都在", () => {
    const segs = run([reply("收到"), tools(), toolReply("结论")], inRun)
    expect(replyTexts(segs).join("\n")).toContain("收到")
    expect(replyTexts(segs).join("\n")).toContain("结论")
  })

  it("被打断的收口（settled 为假）：Agent 的正文全部保留", () => {
    const segs = run([reply("收到"), tools(), toolReply("结论"), reply("没说完的话")], interrupted)
    const text = replyTexts(segs).join("\n")
    expect(text).toContain("收到")
    expect(text).toContain("结论")
    expect(text).toContain("没说完的话")
  })

  it("没用过工具回复（兜底）：Agent 的正文照旧显示", () => {
    const segs = run([reply("先看现状"), tools(), reply("结论")], settledHidden)
    expect(replyTexts(segs)).toEqual(["结论"])
    const shown = run([thinking("想"), reply("先看现状"), tools(), reply("结论")], settledShown)
    expect(replyTexts(shown).join("\n")).toContain("结论")
  })

  it("只有别的 send 发的正文、没有发回复工具：不触发，Agent 的结论照留", () => {
    const segs = run([reply("说明"), mcpReply("已发送 payload.json"), tools(), reply("结论")], settledHidden)
    expect(replyTexts(segs)).toEqual(["已发送 payload.json\n\n结论"])
  })
})

describe("daemon 收口：工具发的内容叠到时间线上，Agent 的正文被去掉", () => {
  const CHANNEL = "ch_reply_tool_test"
  const SESSION = `${CHANNEL}|oc_reply_tool_test::D:\\ws\\reply-tool-test`
  const CARD = "card_reply_tool_test"
  const puts: El[] = []
  const sender = {
    updateStreamingCard: vi.fn(async (_cardId: string, card: El) => {
      puts.push(card)
      return true
    }),
    streamCardElementContent: vi.fn(async () => true),
    closeStreamingCard: vi.fn(async () => true),
    replaceCardElement: vi.fn(async () => true),
  }
  const rt: any = {
    cfg: { id: CHANNEL, name: "reply-tool-test", type: "feishu", mainUserEnabled: false, mainUserChatId: "", workspaceDir: "" },
    sender,
    lastP2pChatId: null,
    bindArmed: false,
  }
  const ch: any = { type: "feishu", rt, chatId: "oc_reply_tool_test" }

  beforeEach(() => {
    puts.length = 0
    channels.set(CHANNEL, rt)
  })
  afterEach(() => {
    agentStreamCards.delete(SESSION)
    channels.delete(CHANNEL)
  })

  function cardWith(mcpReplies: Array<{ text: string; insertAt: number; byTool?: boolean }>): void {
    agentStreamCards.set(SESSION, {
      cardId: CARD, messageId: "om_reply_tool_test", sequence: 0, channelId: CHANNEL, showThinking: false,
      lastHash: "", lastSegments: [], mcpReplies, createdAt: Date.now(), inflight: Promise.resolve(),
      panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set(),
      questionBlocks: [],
    } as any)
  }
  const finalText = (): string => JSON.stringify(puts.at(-1)!.body.elements)

  it("工具的回复紧跟在 Agent 的话后面也不会并成一段：收口后只剩工具发的", async () => {
    // 发回复时卡上只有「收到，开始处理」一段，工具的回复挂在它后面
    cardWith([{ text: "结论：已处理", insertAt: 1, byTool: true }])

    await finishAgentStreamCard(SESSION, { segments: [reply("收到，开始处理")] }, ch, CARD)

    expect(finalText()).toContain("结论：已处理")
    expect(finalText()).not.toContain("收到，开始处理")
  })

  it("Agent 在回复前后还写了别的正文：都不留", async () => {
    cardWith([{ text: "结论：已处理", insertAt: 2, byTool: true }])

    await finishAgentStreamCard(SESSION, { segments: [reply("先看一下"), tools(), reply("回复之后又说了一句")] }, ch, CARD)

    expect(finalText()).toContain("结论：已处理")
    expect(finalText()).not.toContain("先看一下")
    expect(finalText()).not.toContain("回复之后又说了一句")
  })

  it("没调工具（兜底）：Agent 的结论照常显示", async () => {
    cardWith([])

    await finishAgentStreamCard(SESSION, { segments: [reply("先看一下"), tools(), reply("这是结论")] }, ch, CARD)

    expect(finalText()).toContain("这是结论")
  })

  it("其他 send 的正文（不是发回复工具）：不触发，Agent 的结论还在", async () => {
    cardWith([{ text: "系统通知一句", insertAt: 1 }])

    await finishAgentStreamCard(SESSION, { segments: [reply("先看一下"), tools(), reply("这是结论")] }, ch, CARD)

    expect(finalText()).toContain("系统通知一句")
    expect(finalText()).toContain("这是结论")
  })

  it("被打断的收口：Agent 流出来的正文全部保留", async () => {
    cardWith([{ text: "结论：已处理", insertAt: 1, byTool: true }])

    await finishAgentStreamCard(SESSION, { segments: [reply("先看一下"), tools(), reply("没说完")] }, ch, CARD, undefined, true)

    expect(finalText()).toContain("结论：已处理")
    expect(finalText()).toContain("先看一下")
    expect(finalText()).toContain("没说完")
  })
})
