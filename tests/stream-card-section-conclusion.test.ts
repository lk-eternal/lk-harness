/**
 * 飞书流式卡，思考关闭时：过程不上卡；回合正常收口后，问题把回合隔成几段，每段只留最后一段回复。
 * 卡上内联的问题按「挂进来时已有几段」定位，所以 Electron 送来的时间线必须稳定，收口时的取舍在 daemon 渲染时做。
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
const mcpReply = (text: string): Seg => ({ type: "reply", text, fromMcp: true })
const tools = (): Seg => ({ type: "tools", tools: [{ name: "read", status: "completed" }] })
const todos = (): Seg => ({ type: "todos", items: [{ content: "第一项", status: "pending" }] })
const question = (answered?: string): Seg => ({ type: "question", blockId: "q1", text: "确认执行吗？", options: ["确认", "取消"], ...(answered ? { answered } : {}) })

const hidden: Opts = { finish: true, showThinking: false }
const settled: Opts = { ...hidden, settled: true }
const inRun: Opts = { finish: false, showThinking: false }

const run = (segments: Seg[], opts: Opts) => buildCardSegmentsFromPayload({ segments }, opts)
const replyTexts = (segs: ReturnType<typeof run>) => segs.filter((s) => s.type === "reply").map((s) => (s as { text: string }).text)
const kinds = (segs: ReturnType<typeof run>) => segs.map((s) => s.type)

describe("思考关闭：过程不上卡，隔着工具的正文并成一段", () => {
  it("进行中的帧：工具、任务清单不画，几段正文连成一段", () => {
    const segs = run([reply("先看现状"), tools(), todos(), reply("再确认一处"), tools(), reply("结论")], inRun)
    expect(kinds(segs)).toEqual(["reply"])
    expect(replyTexts(segs)).toEqual(["先看现状\n\n再确认一处\n\n结论"])
  })

  it("被打断的收口（settled 为假）：说明全部保留", () => {
    const segs = run([reply("先看现状"), tools(), reply("结论")], hidden)
    expect(replyTexts(segs)).toEqual(["先看现状\n\n结论"])
  })

  it("图片隔开的两段正文不合并", () => {
    const segs = run([reply("图前"), { type: "image", imageKey: "k", width: 1, height: 1 }, reply("图后")], inRun)
    expect(kinds(segs)).toEqual(["reply", "image", "reply"])
  })
})

describe("思考关闭、正常收口：每段只留最后一段回复", () => {
  it("没有问题：整个回合只留最后一段", () => {
    const segs = run([reply("先看现状"), tools(), reply("再确认一处"), tools(), reply("结论")], settled)
    expect(replyTexts(segs)).toEqual(["结论"])
  })

  it("问题把回合隔成两段：每段各留最后一段，问题记录夹在中间", () => {
    const segs = run(
      [reply("收到，生成 payload 并发送确认"), tools(), question("确认"), reply("已确认，开始执行"), tools(), reply("版本切换已完成")],
      settled,
    )
    expect(kinds(segs)).toEqual(["reply", "question", "reply"])
    expect(replyTexts(segs)).toEqual(["收到，生成 payload 并发送确认", "版本切换已完成"])
  })

  it("问题之前没有正文：只留问题之后的最后一段", () => {
    const segs = run([tools(), question("确认"), reply("说明"), reply("结论")], settled)
    expect(kinds(segs)).toEqual(["question", "reply"])
    expect(replyTexts(segs)).toEqual(["结论"])
  })

  it("send_text 发出来的正文不参与挑选，照常保留", () => {
    const segs = run([reply("说明"), mcpReply("已发送 payload.json"), tools(), reply("结论")], settled)
    expect(replyTexts(segs)).toEqual(["已发送 payload.json\n\n结论"])
  })

  it("最后一段是空白时，取它之前最后一段有内容的", () => {
    const segs = run([reply("说明"), tools(), reply("结论"), tools(), reply("  \n")], settled)
    expect(replyTexts(segs)).toEqual(["结论"])
  })

  it("一段正文也没有：照旧补占位，不凭空造内容", () => {
    const segs = run([tools()], settled)
    expect(kinds(segs)).toEqual(["reply"])
  })
})

describe("daemon 收口：问题记录留在它被问出来的位置", () => {
  const CHANNEL = "ch_section_test"
  const SESSION = `${CHANNEL}|oc_section_test::D:\\ws\\section-test`
  const CARD = "card_section_test"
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
    cfg: { id: CHANNEL, name: "section-test", type: "feishu", mainUserEnabled: false, mainUserChatId: "", workspaceDir: "" },
    sender,
    lastP2pChatId: null,
    bindArmed: false,
  }
  const ch: any = { type: "feishu", rt, chatId: "oc_section_test" }

  beforeEach(() => {
    puts.length = 0
    channels.set(CHANNEL, rt)
  })
  afterEach(() => {
    agentStreamCards.delete(SESSION)
    channels.delete(CHANNEL)
  })

  it("问题挂在「说明一」之后；收口后时间线整体变短，记录仍在说明一和结论之间", async () => {
    agentStreamCards.set(SESSION, {
      cardId: CARD, messageId: "om_section_test", sequence: 0, channelId: CHANNEL, showThinking: false,
      lastHash: "", lastSegments: [], mcpReplies: [], createdAt: Date.now(), inflight: Promise.resolve(),
      panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set(),
      // 问的时候卡上只有说明一，问题挂在第 1 段之后
      questionBlocks: [{ blockId: "q1", insertAt: 1, text: "确认执行吗？", options: ["确认", "取消"], answered: "确认" }],
    } as any)

    await finishAgentStreamCard(SESSION, {
      segments: [reply("说明一"), tools(), reply("已确认，开始执行"), tools(), reply("结论")],
    }, ch, CARD)

    const els: El[] = puts.at(-1)!.body.elements
    const text = JSON.stringify(els)
    expect(text).not.toContain("已确认，开始执行")
    const at = (needle: string) => text.indexOf(needle)
    expect(at("说明一")).toBeGreaterThanOrEqual(0)
    expect(at("确认执行吗？")).toBeGreaterThan(at("说明一"))
    expect(at("结论")).toBeGreaterThan(at("确认执行吗？"))
  })
})
