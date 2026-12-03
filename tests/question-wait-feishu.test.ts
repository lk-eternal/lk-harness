/**
 * 飞书流式卡里的阻塞式提问：Agent 发完题原地等，用户在卡上点选 / 打字时答案怎么交给那次调用。
 *
 * 规则：
 *   · 这批题都答完：答案作为那次调用的结果交走，这批题标成已交付——这一轮结束时不会再作为消息交第二遍。
 *   · 到点没答完：什么都不消费，答案照旧等这一轮结束再交。
 *   · 用户打字：已选的标成已交付，没选的关掉；汇总回给那次调用，用户的消息排队等下一轮。别人（群里管不了这批题的人）打字不碰。
 *   · 同一张卡上前后发的几批题各是各的：前一批已交付的答案不会混进后一批。
 *
 * 直接驱动 daemon 里真实的 handleCardAction / pushMessage / endQuestionRound，通道里挂假的飞书发送器，队列是真实的文件队列。
 */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  // daemon 在导入时就读 APP_DATA_DIR，必须先于 import 设好
  const dir = (require("node:fs") as typeof import("node:fs")).mkdtempSync(
    (require("node:path") as typeof import("node:path")).join((require("node:os") as typeof import("node:os")).tmpdir(), "claw-q-wait-"),
  )
  process.env.APP_DATA_DIR = dir
  return { dir }
})

import {
  activeSessionMap, agentStreamCards, cardQuestionMap, channels, endQuestionRound, handleCardAction,
  pushMessage, questionRounds, questionWaits, rememberStreamCardQuestion, streamQuestionWaitTarget,
} from "../src/daemon.js"
import { clearAllQueueMessages, getQueueMessages, initFileQueue } from "../src/file-queue.js"
import type { WaitOutcome } from "../src/shared/question-wait.js"

type El = Record<string, any>
const CH = "ch_wait_test"
const CHAT = `${CH}|oc_wait_test`
const SESSION = `${CHAT}::D:\\ws\\wait-test`

const sender = {
  replaceCardElement: vi.fn(async (..._a: unknown[]) => true),
  updateStreamingCard: vi.fn(async (..._a: unknown[]) => true),
  closeStreamingCard: vi.fn(async (..._a: unknown[]) => true),
  patchCard: vi.fn(async (..._a: unknown[]) => true),
  patchRawCard: vi.fn(async (..._a: unknown[]) => true),
}
const rt: any = {
  cfg: { id: CH, name: "wait-test", type: "feishu", mainUserEnabled: false, mainUserChatId: "", workspaceDir: "" },
  sender,
  lastP2pChatId: null,
  bindArmed: false,
}

const Q1 = { blockId: "q_one", text: "用哪个库？", options: ["A", "B"], no: 1 }
const Q2 = { blockId: "q_two", text: "要不要加测试？", options: ["要", "不要"], no: 2 }

let seq = 0
const queued = () => getQueueMessages().map((m) => m.preview)

/** 活卡（在内存里）+ 登记，和 /api/send-question 发出题之后的状态一致；题都记在当前这一轮 */
function seedLiveCard(blocks: El[]): { messageId: string; state: any } {
  const messageId = `om_wait_live_${++seq}`
  const round = questionRounds.current(SESSION)
  const state: any = {
    cardId: `card_wait_live_${seq}`, messageId, sequence: 0, channelId: CH, showThinking: false,
    lastHash: "", lastSegments: [], mcpReplies: [], createdAt: Date.now(), inflight: Promise.resolve(),
    panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set(),
    questionBlocks: blocks.map((b, i) => ({ insertAt: i, round, ...b })),
  }
  agentStreamCards.set(SESSION, state)
  const last = blocks[blocks.length - 1]
  rememberStreamCardQuestion(state, { text: last.text, options: last.options, sessionKey: SESSION, chatKey: CHAT, createdAt: Date.now() })
  return { messageId, state }
}

const pick = (messageId: string, blockId: string, opt: string, operator = "ou_wait_user") =>
  handleCardAction(rt, { messageId, chatId: "oc_wait_test", value: { kind: "question", opt, sk: SESSION, blockId }, operatorOpenId: operator } as any) as Promise<El>

/** 用户在飞书里打字（群聊 + 当前会话指针，消息会路由到 SESSION） */
function typeText(text: string, who = "ou_wait_user") {
  activeSessionMap.set(CHAT, SESSION)
  pushMessage(text, `om_wait_typed_${++seq}`, CHAT, "group", who)
}

/** Agent 发完这批题开始等：返回结果 promise 和「是否已结算」的探针 */
function startWaiting(nos: number[], timeoutMs = 60_000) {
  const target = streamQuestionWaitTarget(SESSION, nos)
  if (!target) throw new Error("没有等待目标")
  let outcome: WaitOutcome | undefined
  const result = questionWaits.wait(SESSION, target, timeoutMs).then((o) => { outcome = o; return o })
  return { result, outcome: () => outcome }
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

beforeAll(() => { initFileQueue() })
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }) })
beforeEach(() => {
  clearAllQueueMessages()
  for (const f of Object.values(sender)) f.mockClear()
  channels.set(CH, rt)
  questionRounds.end(SESSION)
  questionRounds.setOwner(SESSION, undefined)
})
afterEach(() => {
  questionWaits.cancel(SESSION)
  agentStreamCards.delete(SESSION)
  cardQuestionMap.clear()
  activeSessionMap.delete(CHAT)
  channels.delete(CH)
})

describe("答完：答案作为那次调用的结果", () => {
  it("单题：点选后调用拿到带题干的答案，提示「正在通知 Agent」；这一轮结束时不会再交第二遍", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    const waiting = startWaiting([1])

    const r = await pick(messageId, "q_one", "B")
    expect(r.toast).toMatchObject({ type: "success", content: "已全部选择，正在通知 Agent" })
    expect(await waiting.result).toEqual({ kind: "answered", text: "问题 1：用哪个库？\n回答：B" })
    expect(queued()).toEqual([])
    expect(state.questionBlocks[0]).toMatchObject({ answered: "B", delivered: true })

    endQuestionRound(SESSION)
    expect(queued()).toEqual([])
  })

  it("两题：只答一题时不结算、提示等其余的；答完最后一题才结算，汇总里两题都在", async () => {
    const { messageId } = seedLiveCard([Q1, Q2])
    const waiting = startWaiting([1, 2])

    const first = await pick(messageId, "q_one", "B")
    expect(first.toast.content).toBe("已选择: B，AI 说完后一起提交")
    await flush()
    expect(waiting.outcome()).toBeUndefined()

    const last = await pick(messageId, "q_two", "要")
    expect(last.toast.content).toBe("已全部选择，正在通知 Agent")
    expect(await waiting.result).toEqual({ kind: "answered", text: "问题 1：用哪个库？\n回答：B\n\n问题 2：要不要加测试？\n回答：要" })
    expect(queued()).toEqual([])
    endQuestionRound(SESSION)
    expect(queued()).toEqual([])
  })

  it("交付状态随登记存盘：重启后靠它知道这批题已经交走", async () => {
    const { messageId } = seedLiveCard([Q1])
    const waiting = startWaiting([1])
    await pick(messageId, "q_one", "A")
    await waiting.result
    expect(cardQuestionMap.get(messageId)?.blocks?.[0]).toMatchObject({ answered: "A", delivered: true })
  })
})

describe("同一张卡上前后发的几批题", () => {
  it("前一批已交走：后一批超时、这一轮结束时只交后一批，不把前一批的答案再交一遍", async () => {
    const { messageId } = seedLiveCard([Q1, Q2])
    const first = startWaiting([1])
    await pick(messageId, "q_one", "B")
    await first.result

    const second = startWaiting([2], 30)
    expect(await second.result).toMatchObject({ kind: "timeout", answered: 0, total: 1 })
    await pick(messageId, "q_two", "要")
    endQuestionRound(SESSION)

    expect(queued()).toEqual(["问题 1：要不要加测试？\n回答：要"])
  })

  it("前一批已交走：后一批没答完用户就打字，只处理后一批", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    const first = startWaiting([1])
    await pick(messageId, "q_one", "B")
    await first.result

    const second = startWaiting([2])
    typeText("我自己说吧")
    expect(await second.result).toEqual({ kind: "typed", text: "问题 1：要不要加测试？\n[用户未作答, 系统已自动关闭]" })
    expect(state.questionBlocks[0].delivered).toBe(true)
    expect(state.questionBlocks[0].closedNote).toBeUndefined()
    expect(state.questionBlocks[1].closedNote).toBe("问题已关闭")
    expect(queued()).toEqual(["我自己说吧"])
  })
})

describe("等不到答案：退回原来的做法", () => {
  it("到点没答完：什么都不消费，已选的答案留着；这一轮结束、题选完后照旧作为一条消息交出", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    const waiting = startWaiting([1, 2], 30)
    await pick(messageId, "q_one", "B")

    expect(await waiting.result).toEqual({ kind: "timeout", answered: 1, total: 2 })
    expect(state.questionBlocks[0].delivered).toBeUndefined()
    expect(queued()).toEqual([])

    await pick(messageId, "q_two", "要")
    expect(queued()).toEqual([])
    endQuestionRound(SESSION)
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：B\n\n问题 2：要不要加测试？\n回答：要"])
  })

  it("这一轮被结束：等待作废，题和已选的答案原样留着，照旧交出", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    const waiting = startWaiting([1])
    endQuestionRound(SESSION)

    expect(await waiting.result).toEqual({ kind: "cancelled" })
    expect(state.questionBlocks[0].closedNote).toBeUndefined()
    expect(state.questionBlocks[0].delivered).toBeUndefined()

    // 一轮结束之后才点选：没有人在等，答案照旧立刻作为消息交出
    const r = await pick(messageId, "q_one", "A")
    expect(r.toast.content).toBe("已全部选择，正在通知 Agent")
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：A"])
  })
})

describe("用户打字", () => {
  it("已选的答案连同被关掉的题回给那次调用；卡上没选的题收起；用户的消息排队等下一轮，汇总不会再作为消息发一遍", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    const waiting = startWaiting([1, 2])
    await pick(messageId, "q_one", "A")

    typeText("第二个我想先聊聊")
    expect(await waiting.result).toEqual({
      kind: "typed",
      text: "问题 1：用哪个库？\n回答：A\n\n问题 2：要不要加测试？\n[用户未作答, 系统已自动关闭]",
    })
    expect(state.questionBlocks[0]).toMatchObject({ answered: "A", delivered: true })
    expect(state.questionBlocks[1].closedNote).toBe("问题已关闭")
    expect(queued()).toEqual(["第二个我想先聊聊"])

    // 卡跟着刷新：没选的题在卡上收起来
    await vi.waitFor(() => expect(sender.updateStreamingCard).toHaveBeenCalled())

    endQuestionRound(SESSION)
    expect(queued()).toEqual(["第二个我想先聊聊"])
  })

  it("群里别人（管不了这批题的人）打字：不碰题，继续等", async () => {
    questionRounds.setOwner(SESSION, "ou_owner")
    const { messageId, state } = seedLiveCard([{ ...Q1, owner: "ou_owner" }])
    const waiting = startWaiting([1])

    typeText("路过", "ou_stranger")
    await flush()
    expect(waiting.outcome()).toBeUndefined()
    expect(state.questionBlocks[0].closedNote).toBeUndefined()

    await pick(messageId, "q_one", "A", "ou_owner")
    expect(await waiting.result).toMatchObject({ kind: "answered" })
  })
})

describe("等待目标：题不在这一轮的活卡里就等不了", () => {
  it("题号不存在", () => {
    seedLiveCard([Q1])
    expect(streamQuestionWaitTarget(SESSION, [1, 2])).toBeUndefined()
  })

  it("没有活卡", () => {
    expect(streamQuestionWaitTarget(SESSION, [1])).toBeUndefined()
  })

  it("题记在别的一轮（旧一轮的卡）", () => {
    seedLiveCard([Q1])
    questionRounds.end(SESSION)
    expect(streamQuestionWaitTarget(SESSION, [1])).toBeUndefined()
  })
})
