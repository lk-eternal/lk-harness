/**
 * 翻页版飞书问题卡（一次一题）上的点击：页上每个控件都回调（kind=qp），选了什么记在 daemon 的草稿里，
 * 点选 / 跳过 / 手动输入发送算「这道题答完了」，后面还有题就翻过去，最后一题答完就把用户看到的几页一起作答（多选勾选只记下，点「提交」才交）。
 *
 * 直接驱动 daemon 里真实的 handleCardAction，通道里挂假的飞书发送器，队列是真实的文件队列。
 * 三种卡：内存里的流式卡、重启后内存里没有的流式卡（按登记就地改）、独立题卡（回调里没有题块 ID）。
 * 卡片结构见 question-page-card.test.ts；翻页的纯规则见 question-page.test.ts。
 */
import * as fs from "node:fs"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  // daemon 在导入时就读 APP_DATA_DIR，必须先于 import 设好
  const dir = (require("node:fs") as typeof import("node:fs")).mkdtempSync(
    (require("node:path") as typeof import("node:path")).join((require("node:os") as typeof import("node:os")).tmpdir(), "claw-q-page-"),
  )
  process.env.APP_DATA_DIR = dir
  return { dir }
})

import {
  agentStreamCards, buildCardSegmentsFromPayload, cardQuestionMap, channels, handleCardAction,
  questionRounds, questionWaits, rememberStreamCardQuestion, streamQuestionWaitTarget,
} from "../src/daemon.js"
import { clearAllQueueMessages, getQueueMessages, initFileQueue } from "../src/file-queue.js"
import { LarkSender } from "../src/shared/lark-core.js"
import { SKIP_ANSWER } from "../src/shared/question-answer.js"

type El = Record<string, any>
const CH = "ch_page_test"
const CHAT = `${CH}|oc_page_test`
const SESSION = `${CHAT}::D:\\ws\\page-test`
const SKIPPED = "[用户选择跳过，不想回答这道题]"
const EXPIRED = { type: "warning", content: "该问题已过期，请直接发消息告知选择" }
const WAIT_SUFFIX = "，AI 说完后一起提交"

const Q1 = { blockId: "q1", text: "用哪个库？", options: ["甲", "乙", "丙"], no: 1 }
const Q2 = { blockId: "q2", text: "给哪些人开？", options: ["开发", "测试", "运维"], multi: true, no: 2 }
const Q3 = { blockId: "q3", text: "要不要加测试？", options: ["要", "不要"], no: 3 }

const sender = {
  replaceCardElement: vi.fn(async (..._a: unknown[]) => true),
  updateStreamingCard: vi.fn(async (..._a: unknown[]) => true),
  closeStreamingCard: vi.fn(async (..._a: unknown[]) => true),
  patchCard: vi.fn(async (..._a: unknown[]) => true),
  patchRawCard: vi.fn(async (..._a: unknown[]) => true),
}
const rt: any = {
  cfg: { id: CH, name: "page-test", type: "feishu", mainUserEnabled: false, mainUserChatId: "", workspaceDir: "" },
  sender,
  lastP2pChatId: null,
  bindArmed: false,
}

let seq = 0
const queued = () => getQueueMessages().map((m) => m.preview)
const textOf = (x: unknown) => JSON.stringify(x)
const refreshes = () => sender.updateStreamingCard.mock.calls.length
const replaced = () => sender.replaceCardElement.mock.calls as unknown as [string, string, El, number][]

function nodesIn(node: unknown, tag: string, out: El[] = []): El[] {
  if (Array.isArray(node)) { node.forEach((n) => nodesIn(n, tag, out)); return out }
  if (node && typeof node === "object") {
    const el = node as El
    if (el.tag === tag) out.push(el)
    for (const v of Object.values(el)) nodesIn(v, tag, out)
  }
  return out
}
/** 一张卡上蓝底（选中）的字母按钮 */
const chosenLetters = (card: unknown) => nodesIn(card, "button").filter((b) => b.type === "primary_filled").map((b) => b.text.content)

/** 活卡（在内存里）+ 登记，和 /api/send-question 发出题之后的状态一致 */
function seedLiveCard(blocks: El[]): { messageId: string; state: any } {
  const messageId = `om_page_live_${++seq}`
  const round = questionRounds.current(SESSION)
  const state: any = {
    cardId: `card_page_live_${seq}`, messageId, sequence: 0, channelId: CH, showThinking: false,
    lastHash: "", lastSegments: [], mcpReplies: [], createdAt: Date.now(), inflight: Promise.resolve(),
    panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set(),
    questionBlocks: blocks.map((b, i) => ({ insertAt: i, round, ...b })),
  }
  agentStreamCards.set(SESSION, state)
  const last = blocks[blocks.length - 1]
  rememberStreamCardQuestion(state, { text: last.text, options: last.options, sessionKey: SESSION, chatKey: CHAT, createdAt: Date.now() })
  return { messageId, state }
}

/** 重启后登记里的样子：翻页版的卡，有卡号、各题快照；内存里没有这张卡 */
function seedRestored(blocks: El[], over: El = {}) {
  const messageId = `om_page_restored_${++seq}`
  const cardId = `card_page_restored_${seq}`
  const last = blocks[blocks.length - 1]
  cardQuestionMap.set(messageId, {
    text: last.text, options: last.options, sessionKey: SESSION, chatKey: CHAT,
    createdAt: Date.now(), isStreamCard: true, paged: true, cardId, blocks: blocks.map(({ no: _no, ...b }) => ({ ...b })), ...over,
  } as any)
  return { messageId, cardId }
}

/** 独立题卡（不在流式卡里）的登记：回调里没有 blockId */
function seedStandalone(over: El = {}) {
  const messageId = `om_page_standalone_${++seq}`
  cardQuestionMap.set(messageId, {
    text: "用哪个库？", displayBody: "用哪个库？\n\n**A.** 甲\n**B.** 乙\n**C.** 丙", options: ["甲", "乙", "丙"], sessionKey: SESSION, chatKey: CHAT,
    createdAt: Date.now(), paged: true, ...over,
  } as any)
  return messageId
}

/** 点页上的一个控件：回调值和卡上控件带的那份一样（会话、这页的题块 ID、渲染时的未决题数、动作、选项下标） */
const qp = (messageId: string, a: string, o: { b?: string; n?: number; i?: number } = {}, extra: El = {}) =>
  handleCardAction(rt, {
    messageId, chatId: "oc_page_test", operatorOpenId: "ou_page_user",
    value: { kind: "qp", sk: SESSION, ...o, a }, ...extra,
  } as any) as Promise<El>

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
  channels.delete(CH)
})

describe("流式卡：单选", () => {
  it("只有一道题：点选项就提交，答案是选项原文；整卡刷一次，回调里回整卡（一行记录）", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    const r = await qp(messageId, "pick", { b: "q1", n: 1, i: 1 })

    expect(state.questionBlocks[0].answered).toBe("乙")
    expect(r.toast).toMatchObject({ type: "success", content: `已提交${WAIT_SUFFIX}` })
    expect(refreshes()).toBe(1)
    expect(r.card.type).toBe("raw")
    expect(textOf(r.card.data)).toContain("　→　乙")
    // 页没了：没有字母按钮、勾选框、输入框（运行中的卡上还有一个「停止」按钮，那个不是页上的）
    expect(nodesIn(r.card.data, "column_set").filter((c) => c.element_id === "q_page")).toEqual([])
    expect(chosenLetters(r.card.data)).toEqual([])
    expect(nodesIn(r.card.data, "checker")).toEqual([])
    expect(nodesIn(r.card.data, "input")).toEqual([])
    expect(queued()).toEqual([])
  })

  it("多道题：点选项只记草稿并翻到下一题；整卡刷一次，回调里回整卡，卡上画的是下一页", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    const r = await qp(messageId, "pick", { b: "q1", n: 2, i: 2 })

    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined])
    expect(state.questionBlocks[0].draft.picked).toEqual(["丙"])
    expect(state.questionCursor).toBe("q3")
    expect(r.toast).toBeUndefined()
    expect(refreshes()).toBe(1)
    expect(textOf(r.card.data)).toContain("2/2")
    expect(textOf(r.card.data)).toContain("要不要加测试？")
    expect(queued()).toEqual([])
  })

  it("最后一题点选项：直接把几题一起交，不用再点提交，卡上换成一个带边框的记录（两道题合在一个框里）", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    await qp(messageId, "pick", { b: "q1", n: 2, i: 0 })
    const done = await qp(messageId, "pick", { b: "q3", n: 2, i: 1 })

    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual(["甲", "不要"])
    expect(chosenLetters(done.card.data)).toEqual([])
    const records = nodesIn(done.card.data, "interactive_container").filter((c) => c.has_border === true)
    expect(records).toHaveLength(1)
    expect(records[0].elements).toHaveLength(2)
    expect(done.toast).toMatchObject({ type: "success", content: `已提交 2 道题${WAIT_SUFFIX}` })
    expect(textOf(done.card.data)).toContain("　→　甲")
    expect(textOf(done.card.data)).toContain("　→　不要")
  })

  it("上一题 / 下一题：只移动游标，回到上一页时选过的还在", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    await qp(messageId, "pick", { b: "q1", n: 2, i: 0 })
    expect(state.questionCursor).toBe("q3")

    const back = await qp(messageId, "prev", { b: "q3", n: 2 })
    expect(state.questionCursor).toBe("q1")
    expect(textOf(back.card.data)).toContain("1/2")
    expect(chosenLetters(back.card.data)).toEqual(["A"])

    const forward = await qp(messageId, "next", { b: "q1", n: 2 })
    expect(state.questionCursor).toBe("q3")
    expect(textOf(forward.card.data)).toContain("2/2")
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined])
  })

  it("回看时改选另一项：草稿换成新的，再往后翻", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    await qp(messageId, "pick", { b: "q1", n: 2, i: 0 })
    await qp(messageId, "prev", { b: "q3", n: 2 })
    await qp(messageId, "pick", { b: "q1", n: 2, i: 2 })
    expect(state.questionBlocks[0].draft.picked).toEqual(["丙"])
    expect(state.questionCursor).toBe("q3")
  })

  it("点「跳过」：记为跳过并翻页；提交时没碰过的题也按跳过", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    await qp(messageId, "skip", { b: "q1", n: 2 })
    expect(state.questionBlocks[0].draft.skip).toBe(true)
    expect(state.questionCursor).toBe("q3")

    await qp(messageId, "submit", { b: "q3", n: 2 })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([SKIP_ANSWER, SKIP_ANSWER])
  })

  it("点「手动输入」：展开输入框，不翻页；再点收起", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    const open = await qp(messageId, "man", { b: "q1", n: 2 })
    expect(state.questionBlocks[0].draft.manualOpen).toBe(true)
    expect(state.questionCursor).toBe("q1")
    expect(nodesIn(open.card.data, "input")).toHaveLength(1)

    const closed = await qp(messageId, "man", { b: "q1", n: 2 })
    expect(state.questionBlocks[0].draft.manualOpen).toBe(false)
    expect(nodesIn(closed.card.data, "input")).toEqual([])
  })

  it("输入框发送文字：文字就是回答，和点选项一样翻页；发送空内容什么都不做", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    const empty = await qp(messageId, "say", { b: "q1", n: 2 }, { inputValue: "   " })
    expect(empty).toEqual({})
    expect(refreshes()).toBe(0)
    expect(state.questionBlocks[0].answered).toBeUndefined()
    expect(state.questionCursor).toBe("q1")

    await qp(messageId, "say", { b: "q1", n: 2 }, { inputValue: "  都不合适，用 D 库  " })
    expect(state.questionBlocks[0].draft).toMatchObject({ manual: "都不合适，用 D 库", picked: [], skip: false })
    expect(state.questionCursor).toBe("q3")

    await qp(messageId, "submit", { b: "q3", n: 2 })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual(["都不合适，用 D 库", SKIP_ANSWER])
  })

  it("只有一道题时输入框发送文字：直接提交", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    const r = await qp(messageId, "say", { b: "q1", n: 1 }, { inputValue: "半正常" })
    expect(state.questionBlocks[0].answered).toBe("半正常")
    expect(r.toast).toMatchObject({ type: "success" })
  })
})

describe("流式卡：多选", () => {
  it("勾选只记草稿：不翻页、不刷卡、回调里什么都不回（客户端自己已经勾上了）；再点一次取消", async () => {
    const { messageId, state } = seedLiveCard([Q2])
    expect(await qp(messageId, "pick", { b: "q2", n: 1, i: 0 })).toEqual({})
    expect(await qp(messageId, "pick", { b: "q2", n: 1, i: 2 })).toEqual({})
    expect(state.questionBlocks[0].draft.picked).toEqual(["开发", "运维"])
    expect(await qp(messageId, "pick", { b: "q2", n: 1, i: 0 })).toEqual({})
    expect(state.questionBlocks[0].draft.picked).toEqual(["运维"])
    expect(refreshes()).toBe(0)
    expect(state.questionBlocks[0].answered).toBeUndefined()
  })

  it("勾选记下的草稿同步进登记：重启后翻页版的卡还能按它画回", async () => {
    const { messageId } = seedLiveCard([Q2])
    await qp(messageId, "pick", { b: "q2", n: 1, i: 1 })
    expect(cardQuestionMap.get(messageId)!.blocks![0].draft).toMatchObject({ picked: ["测试"] })
  })

  it("先点了「跳过」又去勾选：要重画，把「跳过」的高亮去掉", async () => {
    const { messageId, state } = seedLiveCard([Q2, Q3])
    await qp(messageId, "skip", { b: "q2", n: 2 })
    await qp(messageId, "prev", { b: "q3", n: 2 })
    sender.updateStreamingCard.mockClear()

    const r = await qp(messageId, "pick", { b: "q2", n: 2, i: 0 })
    expect(state.questionBlocks[0].draft).toMatchObject({ picked: ["开发"], skip: false })
    expect(refreshes()).toBe(1)
    expect(r.card.type).toBe("raw")
    expect(nodesIn(r.card.data, "button").filter((b) => b.type === "primary_text")).toEqual([])
  })

  it("多选提交：答案按题目顺序用「、」连起来；什么都没勾就按跳过", async () => {
    const { messageId, state } = seedLiveCard([Q2])
    await qp(messageId, "pick", { b: "q2", n: 1, i: 2 })
    await qp(messageId, "pick", { b: "q2", n: 1, i: 0 })
    await qp(messageId, "submit", { b: "q2", n: 1 })
    expect(state.questionBlocks[0].answered).toBe("开发、运维")

    const second = seedLiveCard([{ ...Q2, blockId: "q2b" }])
    await qp(second.messageId, "submit", { b: "q2b", n: 1 })
    expect(second.state.questionBlocks[0].answered).toBe(SKIP_ANSWER)
  })

  it("多选翻页离开本页：勾选已经记下，回来还在", async () => {
    const { messageId, state } = seedLiveCard([Q2, Q3])
    await qp(messageId, "pick", { b: "q2", n: 2, i: 1 })
    await qp(messageId, "next", { b: "q2", n: 2 })
    const back = await qp(messageId, "prev", { b: "q3", n: 2 })
    expect(state.questionBlocks[0].draft.picked).toEqual(["测试"])
    expect(nodesIn(back.card.data, "checker").map((c) => c.checked)).toEqual([false, true, false])
  })

  it("勾了选项再用输入框发送文字：以文字为准，勾选清掉", async () => {
    const { messageId, state } = seedLiveCard([Q2])
    await qp(messageId, "pick", { b: "q2", n: 1, i: 0 })
    await qp(messageId, "say", { b: "q2", n: 1 }, { inputValue: "只要产品" })
    expect(state.questionBlocks[0].answered).toBe("只要产品")
  })
})

describe("流式卡：交给 Agent", () => {
  it("一次提交把整批题的答案交出去：Agent 正原地等就作为那次调用的结果，汇总里有答案也有跳过；这一轮结束不会再交第二遍", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2, Q3])
    const waiting = questionWaits.wait(SESSION, streamQuestionWaitTarget(SESSION, [1, 2, 3])!, 60_000)

    await qp(messageId, "pick", { b: "q1", n: 3, i: 1 })
    await qp(messageId, "pick", { b: "q2", n: 3, i: 0 })
    await qp(messageId, "next", { b: "q2", n: 3 })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined, undefined])

    // 最后一题用输入框发送文字：这一下就把三题一起交出去
    const r = await qp(messageId, "say", { b: "q3", n: 3 }, { inputValue: "看情况" })
    expect(r.toast).toMatchObject({ type: "success", content: "已提交 3 道题，正在通知 Agent" })
    expect(await waiting).toEqual({
      kind: "answered",
      text: `问题 1：用哪个库？\n回答：乙\n\n问题 2：给哪些人开？\n回答：开发\n\n问题 3：要不要加测试？\n回答：看情况`,
    })
    expect(queued()).toEqual([])
  })

  it("提交只答用户看到的几页：渲染之后才发出的题不会被顺手当成跳过，卡上接着画它", async () => {
    // 页是只有 q1 时渲染的（n=1），点之后 q3 才加进卡里
    const { messageId, state } = seedLiveCard([Q1, Q3])
    const r = await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })

    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual(["甲", undefined])
    expect(r.toast.content).toBe(`已提交${WAIT_SUFFIX}`)
    expect(textOf(r.card.data)).toContain("要不要加测试？")
    expect(textOf(r.card.data)).toContain('"b":"q3","n":1')
  })

  it("Agent 正原地等：这批题没答完时继续等，剩下的答完才放走", async () => {
    const { messageId } = seedLiveCard([Q1, Q3])
    let outcome: unknown
    void questionWaits.wait(SESSION, streamQuestionWaitTarget(SESSION, [1, 3])!, 60_000).then((o) => { outcome = o })

    await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })
    await new Promise((r) => setTimeout(r, 20))
    expect(outcome).toBeUndefined()

    const last = await qp(messageId, "pick", { b: "q3", n: 1, i: 1 })
    expect(last.toast.content).toBe("已提交，正在通知 Agent")
    await new Promise((r) => setTimeout(r, 20))
    expect(outcome).toEqual({ kind: "answered", text: "问题 1：用哪个库？\n回答：甲\n\n问题 2：要不要加测试？\n回答：不要" })
  })
})

describe("流式卡：过期 / 重复 / 失败", () => {
  it("点的那页的题已经答过、关闭、不在卡里：提示已过期，不动卡", async () => {
    const { messageId } = seedLiveCard([{ ...Q1, answered: "甲" }, { ...Q3, closedNote: "问题已关闭" }])
    expect((await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })).toast).toMatchObject(EXPIRED)
    expect((await qp(messageId, "submit", { b: "q3", n: 1 })).toast).toMatchObject(EXPIRED)
    expect((await qp(messageId, "submit", { b: "不存在", n: 1 })).toast).toMatchObject(EXPIRED)
    expect(refreshes()).toBe(0)
  })

  it("选项下标越界、不认识的动作：当作过期，不动卡", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    expect((await qp(messageId, "pick", { b: "q1", n: 1, i: 9 })).toast).toMatchObject(EXPIRED)
    expect((await qp(messageId, "pick", { b: "q1", n: 1 })).toast).toMatchObject(EXPIRED)
    expect((await qp(messageId, "drop", { b: "q1", n: 1 })).toast).toMatchObject(EXPIRED)
    expect(refreshes()).toBe(0)
    expect(state.questionBlocks[0].draft).toBeUndefined()
  })

  it("作答之后再提交一次：提示已过期，答案不被改写", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })
    const r = await qp(messageId, "pick", { b: "q1", n: 1, i: 1 })
    expect(r.toast).toMatchObject({ type: "warning" })
    expect(state.questionBlocks[0].answered).toBe("甲")
  })

  it("同时点两次：只作答一次，另一次提示已提交；整卡只刷一次", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    const [a, b] = await Promise.all([
      qp(messageId, "pick", { b: "q1", n: 1, i: 0 }),
      qp(messageId, "pick", { b: "q1", n: 1, i: 0 }),
    ])
    expect([a.toast.type, b.toast.type].sort()).toEqual(["info", "success"])
    expect(state.questionBlocks[0].answered).toBe("甲")
    expect(refreshes()).toBe(1)
  })

  it("提交时刷卡失败：答案不留在题上，提示重试；草稿还在，重试能成功", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    await qp(messageId, "pick", { b: "q1", n: 2, i: 0 })
    sender.updateStreamingCard.mockResolvedValueOnce(false)

    const failed = await qp(messageId, "pick", { b: "q3", n: 2, i: 1 })
    expect(failed.toast).toMatchObject({ type: "warning", content: "更新失败，请重试" })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined])
    expect(state.questionBlocks[1].draft.picked).toEqual(["不要"])

    const retry = await qp(messageId, "submit", { b: "q3", n: 2 })
    expect(retry.toast).toMatchObject({ type: "success" })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual(["甲", "不要"])
  })

  it("回调不等整卡刷新：服务端的卡还没刷完，回调就带着新卡面返回", async () => {
    const { messageId } = seedLiveCard([Q1, Q3])
    let finishRefresh: () => void = () => {}
    sender.updateStreamingCard.mockImplementationOnce(() => new Promise<boolean>((resolve) => { finishRefresh = () => resolve(true) }))
    const r = await qp(messageId, "man", { b: "q1", n: 2 })
    expect(r.card).toBeDefined()
    await vi.waitFor(() => expect(refreshes()).toBe(1))
    finishRefresh()
  })

  it("翻页时整卡补刷失败：回调照样带回新卡面，草稿和游标已经记下，不提示失败，下一次操作照常画", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    sender.updateStreamingCard.mockResolvedValueOnce(false)
    const r = await qp(messageId, "pick", { b: "q1", n: 2, i: 1 })
    expect(r.toast).toBeUndefined()
    expect(r.card).toBeDefined()
    await vi.waitFor(() => expect(refreshes()).toBe(1))
    expect(state.questionBlocks[0].draft.picked).toEqual(["乙"])

    const next = await qp(messageId, "prev", { b: "q3", n: 2 })
    expect(chosenLetters(next.card.data)).toEqual(["B"])
  })

  it("点击后、画卡前卡已经收口（内存里没有活卡了）：翻页提示更新失败，不补刷", async () => {
    const { messageId } = seedLiveCard([Q1, Q3])
    const hit = agentStreamCards.get(SESSION)!
    // 点击时活卡还在（认得出这张卡），排进链里的画卡任务执行前已经被摘掉
    const pending = qp(messageId, "next", { b: "q1", n: 2 })
    agentStreamCards.delete(SESSION)
    const r = await pending
    expect(r.toast).toMatchObject({ type: "warning" })
    expect(hit.questionBlocks[0].answered).toBeUndefined()
    expect(refreshes()).toBe(0)
  })
})

describe("流式卡：群里别人的题", () => {
  const OWNER = "ou_page_owner"

  it("题是问另一位成员的：别人点只提示，草稿不记、不刷卡、不入队", async () => {
    const { messageId, state } = seedLiveCard([{ ...Q1, owner: OWNER }])
    const r = await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })
    expect(r.toast).toMatchObject({ type: "warning", content: "这道题是问另一位成员的，请让他本人选择" })
    expect(state.questionBlocks[0].draft).toBeUndefined()
    expect(state.questionBlocks[0].answered).toBeUndefined()
    expect(refreshes()).toBe(0)
  })

  it("被问的人本人点：正常作答", async () => {
    const { messageId, state } = seedLiveCard([{ ...Q1, owner: OWNER }])
    await qp(messageId, "pick", { b: "q1", n: 1, i: 0 }, { operatorOpenId: OWNER })
    expect(state.questionBlocks[0].answered).toBe("甲")
  })

  it("用户看到的几页里只要有一道不是问他的，整张都不收（不会替别人作答）", async () => {
    const { messageId, state } = seedLiveCard([Q1, { ...Q3, owner: OWNER }])
    const r = await qp(messageId, "next", { b: "q1", n: 2 })
    expect(r.toast).toMatchObject({ type: "warning" })
    expect(state.questionCursor).toBeUndefined()
  })
})

describe("流式卡：回调值取自真实渲染出的卡面", () => {
  it("卡上字母按钮带的值，原样点过去就生效（会话、题块 ID、未决题数、选项下标都对得上）", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q3])
    const segs = buildCardSegmentsFromPayload(
      { segments: state.questionBlocks.map((b: El) => ({ type: "question", ...b })) },
      { finish: false, showThinking: false },
      undefined,
      SESSION,
    )
    const card = LarkSender.buildStreamingCardJson({ status: "streaming", segments: segs })
    const button = nodesIn(card, "button").find((b) => b.text.content === "B")!
    const r = await handleCardAction(rt, { messageId, chatId: "oc_page_test", operatorOpenId: "ou_page_user", value: button.behaviors[0].value } as any) as El

    expect(r.toast).toBeUndefined()
    expect(state.questionBlocks[0].draft.picked).toEqual(["乙"])
    expect(state.questionCursor).toBe("q3")
  })
})

describe("重启后点翻页版的卡（卡不在内存里）：草稿记在登记里，只就地改那一页", () => {
  it("翻页：只把页（固定组件 ID q_page）就地重画，不整卡刷新；游标记在登记里", async () => {
    const { messageId, cardId } = seedRestored([Q1, Q3])
    const r = await qp(messageId, "next", { b: "q1", n: 2 })

    expect(r).toEqual({})
    expect(refreshes()).toBe(0)
    expect(replaced()).toHaveLength(1)
    const [id, elementId, element, sequence] = replaced()[0]
    expect([id, elementId]).toEqual([cardId, "q_page"])
    expect(element.element_id).toBe("q_page")
    expect(textOf(element)).toContain("2/2")
    expect(textOf(element)).toContain("要不要加测试？")
    // 不能小于重启前运行中用的计数器（从 0 起，到不了秒级时间戳这个量级）
    expect(sequence).toBeGreaterThan(1_000_000_000)
    expect(cardQuestionMap.get(messageId)!.cursor).toBe("q3")
  })

  it("单选点选项：草稿记在登记里，翻到下一页，页上选中的那个字母是蓝底（回看时也在）", async () => {
    const { messageId } = seedRestored([Q1, Q3])
    await qp(messageId, "pick", { b: "q1", n: 2, i: 1 })
    expect(cardQuestionMap.get(messageId)!.blocks![0].draft).toMatchObject({ picked: ["乙"] })
    expect(queued()).toEqual([])

    await qp(messageId, "prev", { b: "q3", n: 2 })
    expect(chosenLetters(replaced().at(-1)![2])).toEqual(["B"])
  })

  it("多选勾选：只记进登记，不发任何请求", async () => {
    const { messageId } = seedRestored([Q2])
    const r = await qp(messageId, "pick", { b: "q2", n: 1, i: 2 })
    expect(r).toEqual({})
    expect(sender.replaceCardElement).not.toHaveBeenCalled()
    expect(cardQuestionMap.get(messageId)!.blocks![0].draft).toMatchObject({ picked: ["运维"] })
  })

  it("提交：整页换成各题的记录（一个带边框的框、一题一行），把答案交给 Agent，登记摘掉", async () => {
    const { messageId, cardId } = seedRestored([Q1, Q3])
    await qp(messageId, "pick", { b: "q1", n: 2, i: 0 })
    sender.replaceCardElement.mockClear()

    const r = await qp(messageId, "pick", { b: "q3", n: 2, i: 1 })
    expect(r.toast).toMatchObject({ type: "success", content: "已提交 2 道题，正在通知 Agent" })
    expect(r.card).toBeUndefined()
    expect(refreshes()).toBe(0)
    expect(replaced()).toHaveLength(1)
    const [id, elementId, element] = replaced()[0]
    expect([id, elementId]).toEqual([cardId, "q_page"])
    expect(element).toMatchObject({
      tag: "interactive_container",
      element_id: "q_page",
      has_border: true,
      elements: [
        { text: { content: "<font color='grey'>用哪个库？</font>　→　甲" } },
        { text: { content: "<font color='grey'>要不要加测试？</font>　→　不要" } },
      ],
    })
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：甲\n\n问题 2：要不要加测试？\n回答：不要"])
    expect(cardQuestionMap.has(messageId)).toBe(false)
  })

  it("跳过 / 输入框发送文字：和活卡一样记草稿、翻页，最后一题发送文字就提交", async () => {
    const { messageId } = seedRestored([Q1, Q3])
    await qp(messageId, "skip", { b: "q1", n: 2 })
    await qp(messageId, "say", { b: "q3", n: 2 }, { inputValue: "看情况" })
    expect(queued()).toEqual([`问题 1：用哪个库？\n${SKIPPED}\n\n问题 2：要不要加测试？\n回答：看情况`])
  })

  it("只有一道题：点选项直接提交", async () => {
    const { messageId } = seedRestored([Q1])
    const r = await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })
    expect(r.toast).toMatchObject({ type: "success", content: "已提交，正在通知 Agent" })
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：甲"])
  })

  it("换卡失败：翻页提示重试；提交时答案不留在登记里，草稿还在，重试能成功", async () => {
    const { messageId } = seedRestored([Q1])
    sender.replaceCardElement.mockResolvedValueOnce(false)
    const failed = await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })
    expect(failed.toast).toMatchObject({ type: "warning", content: "更新失败，请重试" })
    expect(queued()).toEqual([])
    expect(cardQuestionMap.get(messageId)!.blocks![0].answered).toBeUndefined()
    expect(cardQuestionMap.get(messageId)!.blocks![0].draft).toMatchObject({ picked: ["甲"] })

    const retry = await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })
    expect(retry.toast).toMatchObject({ type: "success" })
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：甲"])

    const second = seedRestored([Q1, Q3])
    sender.replaceCardElement.mockResolvedValueOnce(false)
    const pageFailed = await qp(second.messageId, "next", { b: "q1", n: 2 })
    expect(pageFailed.toast).toMatchObject({ type: "warning", content: "更新失败，请重试" })
  })

  it("登记里这批题已经答过 / 关闭、登记里没有这张卡、登记是旧版（没有翻页版标记）、没有卡号：提示已过期，不换卡", async () => {
    const answered = seedRestored([{ ...Q1, answered: "甲" }, { ...Q3, closedNote: "问题已关闭" }])
    expect((await qp(answered.messageId, "pick", { b: "q1", n: 1, i: 0 })).toast).toMatchObject(EXPIRED)
    expect((await qp("om_page_unknown", "pick", { b: "q1", n: 1, i: 0 })).toast).toMatchObject(EXPIRED)
    const legacy = seedRestored([Q1], { paged: undefined })
    expect((await qp(legacy.messageId, "pick", { b: "q1", n: 1, i: 0 })).toast).toMatchObject(EXPIRED)
    const noCard = seedRestored([Q1], { cardId: undefined })
    expect((await qp(noCard.messageId, "pick", { b: "q1", n: 1, i: 0 })).toast).toMatchObject(EXPIRED)
    expect(sender.replaceCardElement).not.toHaveBeenCalled()
    expect(queued()).toEqual([])
  })

  it("同会话已经有一张新卡（里面的题和旧卡不同）：点旧卡只改旧卡，不会把新卡上的题顺手答掉", async () => {
    const { state } = seedLiveCard([{ ...Q3, blockId: "q_new" }])
    const { messageId } = seedRestored([Q1, Q2])
    const r = await qp(messageId, "next", { b: "q1", n: 2 })
    expect(r).toEqual({})
    expect(state.questionBlocks[0].answered).toBeUndefined()
    expect(state.questionBlocks[0].draft).toBeUndefined()
    expect(refreshes()).toBe(0)
    expect(replaced()).toHaveLength(1)
  })

  it("题是问另一位成员的：别人点只提示，草稿不记、不换卡", async () => {
    const { messageId } = seedRestored([{ ...Q1, owner: "ou_page_owner" }])
    const r = await qp(messageId, "pick", { b: "q1", n: 1, i: 0 })
    expect(r.toast).toMatchObject({ type: "warning", content: "这道题是问另一位成员的，请让他本人选择" })
    expect(cardQuestionMap.get(messageId)!.blocks![0].draft).toBeUndefined()
    expect(sender.replaceCardElement).not.toHaveBeenCalled()
  })

  it("同时点两次提交：只作答一次（答案先记在登记上再换卡，第二次已经看到这题答过了，提示已过期）", async () => {
    const { messageId } = seedRestored([Q1])
    const [a, b] = await Promise.all([
      qp(messageId, "pick", { b: "q1", n: 1, i: 0 }),
      qp(messageId, "pick", { b: "q1", n: 1, i: 0 }),
    ])
    expect([a.toast.type, b.toast.type].sort()).toEqual(["success", "warning"])
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：甲"])
    expect(replaced()).toHaveLength(1)
  })
})

describe("独立题卡（只有一道题，回调里没有题块 ID）", () => {
  it("单选点选项：直接提交，整卡换成一行作答结果，答案交给 Agent，登记撤掉", async () => {
    const messageId = seedStandalone()
    const r = await qp(messageId, "pick", { i: 1 })
    expect(r.toast).toMatchObject({ type: "success", content: "已选择: 乙" })
    expect(textOf(r.card.data)).toContain("✅ 已选择: **乙**")
    expect(cardQuestionMap.has(messageId)).toBe(false)
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：乙"])
  })

  it("跳过：直接提交，答案写明跳过", async () => {
    const messageId = seedStandalone()
    const r = await qp(messageId, "skip")
    expect(r.toast).toMatchObject({ type: "success", content: "已跳过" })
    expect(queued()).toEqual([`问题 1：用哪个库？\n${SKIPPED}`])
  })

  it("多选：勾选只记草稿，什么都不回；点提交才把勾选项按题目顺序用「、」连起来交出", async () => {
    const messageId = seedStandalone({ multi: true, options: ["开发", "测试", "运维"], text: "给哪些人开？" })
    expect(await qp(messageId, "pick", { i: 2 })).toEqual({})
    expect(await qp(messageId, "pick", { i: 0 })).toEqual({})
    expect(cardQuestionMap.get(messageId)!.draft).toMatchObject({ picked: ["开发", "运维"] })
    expect(queued()).toEqual([])

    await qp(messageId, "submit")
    expect(queued()).toEqual(["问题 1：给哪些人开？\n回答：开发、运维"])
    expect(cardQuestionMap.has(messageId)).toBe(false)
  })

  it("多选什么都没勾就提交：按跳过", async () => {
    const messageId = seedStandalone({ multi: true })
    await qp(messageId, "submit")
    expect(queued()).toEqual([`问题 1：用哪个库？\n${SKIPPED}`])
  })

  it("点「手动输入」：回调里换一张带输入框的新卡（保留会话横幅），草稿记在登记上；输入框发送文字就提交", async () => {
    const messageId = seedStandalone({ title: "会话A" })
    const open = await qp(messageId, "man")
    expect(open.toast).toBeUndefined()
    expect(open.card.type).toBe("raw")
    expect(nodesIn(open.card.data, "input")).toHaveLength(1)
    expect(textOf(open.card.data)).toContain("会话A")
    expect(cardQuestionMap.get(messageId)!.draft?.manualOpen).toBe(true)
    expect(queued()).toEqual([])

    const sent = await qp(messageId, "say", {}, { inputValue: "都不是，用 D" })
    expect(sent.toast).toMatchObject({ type: "success", content: "已提交: 都不是，用 D" })
    expect(textOf(sent.card.data)).toContain("✅ 你的回答: 都不是，用 D")
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：都不是，用 D"])
  })

  it("输入框发送空内容：什么都不做，登记还在", async () => {
    const messageId = seedStandalone()
    const r = await qp(messageId, "say", {}, { inputValue: "  " })
    expect(r).toEqual({})
    expect(cardQuestionMap.has(messageId)).toBe(true)
    expect(queued()).toEqual([])
  })

  it("多选先点了「手动输入」展开，再去勾选：重画的卡里勾选框按草稿勾上、输入框还开着", async () => {
    const messageId = seedStandalone({ multi: true, options: ["开发", "测试", "运维"] })
    await qp(messageId, "man")
    expect(await qp(messageId, "pick", { i: 1 })).toEqual({})
    const again = await qp(messageId, "man")
    expect(cardQuestionMap.get(messageId)!.draft).toMatchObject({ picked: ["测试"], manualOpen: false })
    expect(nodesIn(again.card.data, "checker").map((c) => c.checked)).toEqual([false, true, false])
    expect(nodesIn(again.card.data, "input")).toEqual([])
  })

  it("登记已经没有了 / 登记的是流式卡的题 / 登记是旧版（没有翻页版标记）：提示已过期", async () => {
    expect((await qp("om_page_gone", "pick", { i: 0 })).toast).toMatchObject(EXPIRED)
    expect((await qp(seedStandalone({ isStreamCard: true }), "pick", { i: 0 })).toast).toMatchObject(EXPIRED)
    expect((await qp(seedStandalone({ paged: undefined }), "pick", { i: 0 })).toast).toMatchObject(EXPIRED)
    expect((await qp(seedStandalone(), "pick", { i: 9 })).toast).toMatchObject(EXPIRED)
    expect(queued()).toEqual([])
  })

  it("连点两次提交：只入队一次（第二次登记已撤，提示已过期）", async () => {
    const messageId = seedStandalone()
    const toasts = (await Promise.all([qp(messageId, "pick", { i: 0 }), qp(messageId, "pick", { i: 0 })])).map((r) => r.toast.type)
    expect(toasts.sort()).toEqual(["success", "warning"])
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：甲"])
  })
})
