/**
 * 飞书题表单的「提交」：一次提问的几道题是同一个表单、一个提交，点提交才回调一次，
 * 每道题的作答（勾选 / 跳过 / 手动输入，没动的按跳过）一次读出来。
 *
 * 直接驱动 daemon 里真实的 handleCardAction（kind=question_form），通道里挂假的飞书发送器，队列是真实的文件队列。
 * 三种卡：内存里的流式卡、重启后内存里没有的流式卡（按登记就地改）、独立题卡（回调里没有题块 ID）。
 * 卡片结构见 question-form-card.test.ts；发在这个改版之前的旧卡的回调见 question-multi-card-action / question-escapes-feishu。
 */
import * as fs from "node:fs"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  // daemon 在导入时就读 APP_DATA_DIR，必须先于 import 设好
  const dir = (require("node:fs") as typeof import("node:fs")).mkdtempSync(
    (require("node:path") as typeof import("node:path")).join((require("node:os") as typeof import("node:os")).tmpdir(), "claw-q-form-"),
  )
  process.env.APP_DATA_DIR = dir
  return { dir }
})

import {
  agentStreamCards, buildCardSegmentsFromPayload, cardQuestionMap, channels, handleCardAction,
  questionRounds, questionWaits, rememberStreamCardQuestion, streamQuestionWaitTarget,
} from "../src/daemon.js"
import { clearAllQueueMessages, getQueueMessages, initFileQueue } from "../src/file-queue.js"
import { SKIP_ANSWER } from "../src/shared/question-answer.js"
import { checkerFieldName, manualFieldName, skipFieldName } from "../src/shared/question-multi.js"

type El = Record<string, any>
const CH = "ch_form_test"
const CHAT = `${CH}|oc_form_test`
const SESSION = `${CHAT}::D:\\ws\\form-test`
const SKIPPED = "[用户选择跳过，不想回答这道题]"
const OPTS = ["甲", "乙", "丙"]

const Q1 = { blockId: "q1", text: "用哪个库？", options: OPTS, no: 1 }
const Q2 = { blockId: "q2", text: "给哪些人开？", options: OPTS, multi: true, no: 2 }
const Q3 = { blockId: "q3", text: "要不要加测试？", options: ["要", "不要"], no: 3 }

const sender = {
  replaceCardElement: vi.fn(async (..._a: unknown[]) => true),
  updateStreamingCard: vi.fn(async (..._a: unknown[]) => true),
  closeStreamingCard: vi.fn(async (..._a: unknown[]) => true),
  patchCard: vi.fn(async (..._a: unknown[]) => true),
  patchRawCard: vi.fn(async (..._a: unknown[]) => true),
}
const rt: any = {
  cfg: { id: CH, name: "form-test", type: "feishu", mainUserEnabled: false, mainUserChatId: "", workspaceDir: "" },
  sender,
  lastP2pChatId: null,
  bindArmed: false,
}

let seq = 0
const queued = () => getQueueMessages().map((m) => m.preview)
const textOf = (x: unknown) => JSON.stringify(x)
const refreshes = () => sender.updateStreamingCard.mock.calls.length

function countTag(card: unknown, tag: string): number {
  let n = 0
  const walk = (x: unknown) => {
    if (Array.isArray(x)) return x.forEach(walk)
    if (x && typeof x === "object") {
      const el = x as El
      if (el.tag === tag) n++
      Object.values(el).forEach(walk)
    }
  }
  walk(card)
  return n
}

/** 题在卡上的组件 ID（也是表单勾选框 name 的前缀）：取自真实渲染，和客户端实际回传的字段名同源 */
function prefixOf(blockId: string): string {
  const [seg] = buildCardSegmentsFromPayload(
    { segments: [{ type: "question", blockId, text: "x", options: OPTS }] },
    { finish: false, showThinking: false },
    undefined,
    SESSION,
  )
  if (seg.type !== "question" || !seg.form) throw new Error("没渲染出表单")
  return seg.form.items[0].namePrefix
}

/** 一道题在提交时飞书回传的表单值：每个选项的勾选、跳过的勾选、手动输入框里的字 */
function fieldsOf(prefix: string, options: readonly string[], pick: { checked?: string[]; skip?: boolean; manual?: string } = {}): El {
  return {
    ...Object.fromEntries(options.map((o, i) => [checkerFieldName(prefix, i), (pick.checked ?? []).includes(o)])),
    [skipFieldName(prefix)]: !!pick.skip,
    [manualFieldName(prefix)]: pick.manual ?? "",
  }
}
const fieldsOfBlock = (b: { blockId: string; options: readonly string[] }, pick?: Parameters<typeof fieldsOf>[2]) =>
  fieldsOf(prefixOf(b.blockId), b.options, pick)

/** 活卡（在内存里）+ 登记，和 /api/send-question 发出题之后的状态一致 */
function seedLiveCard(blocks: El[]): { messageId: string; state: any } {
  const messageId = `om_form_live_${++seq}`
  const round = questionRounds.current(SESSION)
  const state: any = {
    cardId: `card_form_live_${seq}`, messageId, sequence: 0, channelId: CH, showThinking: false,
    lastHash: "", lastSegments: [], mcpReplies: [], createdAt: Date.now(), inflight: Promise.resolve(),
    panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set(),
    questionBlocks: blocks.map((b, i) => ({ insertAt: i, round, ...b })),
  }
  agentStreamCards.set(SESSION, state)
  const last = blocks[blocks.length - 1]
  rememberStreamCardQuestion(state, { text: last.text, options: last.options, sessionKey: SESSION, chatKey: CHAT, createdAt: Date.now() })
  return { messageId, state }
}

/** 重启后登记里的样子：有卡号、各题快照；内存里没有这张卡 */
function seedRestored(blocks: El[]) {
  const messageId = `om_form_restored_${++seq}`
  const cardId = `card_form_restored_${seq}`
  const last = blocks[blocks.length - 1]
  cardQuestionMap.set(messageId, {
    text: last.text, options: last.options, sessionKey: SESSION, chatKey: CHAT,
    createdAt: Date.now(), isStreamCard: true, cardId, blocks: blocks.map((b) => ({ ...b })),
  } as any)
  return { messageId, cardId }
}

/** 独立题卡（不在流式卡里）的登记：回调里没有 blockId */
function seedStandalone(over: El = {}) {
  const messageId = `om_form_standalone_${++seq}`
  cardQuestionMap.set(messageId, {
    text: "用哪个库？", displayBody: "用哪个库？\n\n**A.** 甲\n**B.** 乙", options: OPTS, sessionKey: SESSION, chatKey: CHAT,
    createdAt: Date.now(), ...over,
  } as any)
  return messageId
}

/** 点提交：回调值就是卡上提交按钮带的那份 */
const submit = (messageId: string, blockIds: string[] | undefined, formValue: El | undefined, extra: El = {}) =>
  handleCardAction(rt, {
    messageId, chatId: "oc_form_test", operatorOpenId: "ou_form_user", formValue,
    value: { kind: "question_form", sk: SESSION, ...(blockIds ? { blockIds } : {}) },
    ...extra,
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

describe("流式卡：提交表单", () => {
  it("两道题一次提交：一道勾选、一道没动（按跳过）；整卡只刷一次，答案各记各的", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1, { checked: ["乙"] }), ...fieldsOfBlock(Q2) })

    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual(["乙", SKIP_ANSWER])
    expect(r.toast).toMatchObject({ type: "success" })
    expect(r.toast.content).toContain("已提交 2 道题")
    expect(refreshes()).toBe(1)
    // 卡片换成已作答的样子：没有表单和勾选框
    expect(r.card.type).toBe("raw")
    expect(countTag(r.card.data, "form")).toBe(0)
    expect(countTag(r.card.data, "checker")).toBe(0)
    expect(textOf(r.card.data)).toContain("已选择: **乙**")
    expect(textOf(r.card.data)).toContain("已跳过")
  })

  it("这一轮还没结束：答案只记在题上，等 AI 说完后一起交给 Agent", async () => {
    const { messageId } = seedLiveCard([Q1, Q2])
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1, { checked: ["甲"] }), ...fieldsOfBlock(Q2, { checked: ["乙", "丙"] }) })
    expect(r.toast.content).toBe("已提交 2 道题，AI 说完后一起提交")
    expect(queued()).toEqual([])
  })

  it("单选题勾一项、多选题勾几项：多选的答案按选项顺序用「、」连起来", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1, { checked: ["丙"] }), ...fieldsOfBlock(Q2, { checked: ["丙", "甲"] }) })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual(["丙", "甲、丙"])
  })

  it("手动输入写了字：以它为准，同一题的勾选忽略", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    const r = await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲"], manual: "  都不合适，用 D 库  " }))
    expect(state.questionBlocks[0].answered).toBe("都不合适，用 D 库")
    expect(r.toast.content).toBe("已提交，AI 说完后一起提交")
    expect(textOf(r.card.data)).toContain("你的回答: 都不合适，用 D 库")
  })

  it("勾了「跳过」：这道题记成跳过", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    await submit(messageId, ["q1"], fieldsOfBlock(Q1, { skip: true }))
    expect(state.questionBlocks[0].answered).toBe(SKIP_ANSWER)
  })

  it("什么都没动就提交：整张表单按跳过处理，照样提交", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1), ...fieldsOfBlock(Q2) })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([SKIP_ANSWER, SKIP_ANSWER])
    expect(r.toast).toMatchObject({ type: "success" })
  })

  it("飞书把勾选回传成字符串 \"true\" / \"false\" 也认", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    const f = fieldsOfBlock(Q1, { checked: ["乙"] })
    await submit(messageId, ["q1"], Object.fromEntries(Object.entries(f).map(([k, v]) => [k, typeof v === "boolean" ? String(v) : v])))
    expect(state.questionBlocks[0].answered).toBe("乙")
  })

  it("Agent 正原地等：一次提交把整批题交给那次调用，汇总里有答案也有跳过；这一轮结束不会再交第二遍", async () => {
    const { messageId } = seedLiveCard([Q1, Q2, Q3])
    const waiting = questionWaits.wait(SESSION, streamQuestionWaitTarget(SESSION, [1, 2, 3])!, 60_000)

    const r = await submit(messageId, ["q1", "q2", "q3"], {
      ...fieldsOfBlock(Q1, { checked: ["乙"] }), ...fieldsOfBlock(Q2), ...fieldsOfBlock(Q3, { manual: "看情况" }),
    })
    expect(r.toast.content).toBe("已提交 3 道题，正在通知 Agent")
    expect(await waiting).toEqual({
      kind: "answered",
      text: `问题 1：用哪个库？\n回答：乙\n\n问题 2：给哪些人开？\n${SKIPPED}\n\n问题 3：要不要加测试？\n回答：看情况`,
    })
    expect(queued()).toEqual([])
  })

  it("Agent 正原地等：提交只答了一部分题（另一道还开着）时继续等，剩下的答完才放走", async () => {
    const { messageId } = seedLiveCard([Q1, Q2])
    let outcome: unknown
    void questionWaits.wait(SESSION, streamQuestionWaitTarget(SESSION, [1, 2])!, 60_000).then((o) => { outcome = o })

    const first = await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲"] }))
    expect(first.toast.content).toBe("已提交，AI 说完后一起提交")
    await new Promise((r) => setTimeout(r, 20))
    expect(outcome).toBeUndefined()

    const second = await submit(messageId, ["q2"], fieldsOfBlock(Q2, { checked: ["乙"] }))
    expect(second.toast.content).toBe("已提交，正在通知 Agent")
    await new Promise((r) => setTimeout(r, 20))
    expect(outcome).toEqual({ kind: "answered", text: "问题 1：用哪个库？\n回答：甲\n\n问题 2：给哪些人开？\n回答：乙" })
  })
})

describe("流式卡：勾法不对就整张不提交", () => {
  it("单选题勾了两项：提示重选，所有题都不动、不刷卡；多道题时提示是第几题", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    const r = await submit(messageId, ["q1", "q2"], {
      ...fieldsOfBlock(Q1, { checked: ["甲", "乙"] }), ...fieldsOfBlock(Q2, { checked: ["丙"] }),
    })
    expect(r.toast).toMatchObject({ type: "warning", content: "第 1 题：这是单选题，只能勾一项" })
    expect(r.card).toBeUndefined()
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined])
    expect(refreshes()).toBe(0)
  })

  it("「跳过」和选项一起勾：提示只能选一个，题不动", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1), ...fieldsOfBlock(Q2, { checked: ["甲"], skip: true }) })
    expect(r.toast).toMatchObject({ type: "warning", content: "第 2 题：「跳过」和选项只能选一个" })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined])
  })

  it("只有一道题时提示里不带题号", async () => {
    const { messageId } = seedLiveCard([Q1])
    const r = await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲", "乙"] }))
    expect(r.toast.content).toBe("这是单选题，只能勾一项")
  })

  it("改正之后再提交就成功：之前的失败不占着提交名额", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲", "乙"] }))
    const r = await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["乙"] }))
    expect(r.toast).toMatchObject({ type: "success" })
    expect(state.questionBlocks[0].answered).toBe("乙")
  })

  it("手动输入写了字时，勾法不对也不拦（以文字为准）", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲", "乙"], skip: true, manual: "自己写" }))
    expect(state.questionBlocks[0].answered).toBe("自己写")
  })
})

describe("流式卡：没读到表单内容 / 过期 / 重复", () => {
  it("提交里没有表单值（没回传 / 空表单）：提示改用文字回复，不当成「全部跳过」", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    for (const fv of [undefined, {}]) {
      const r = await submit(messageId, ["q1", "q2"], fv)
      expect(r.toast).toMatchObject({ type: "warning" })
      expect(r.toast.content).toContain("没读到勾选内容")
    }
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined])
    expect(refreshes()).toBe(0)
  })

  it("这批题都已经答过 / 关闭 / 不在卡里：提示已过期，不动卡", async () => {
    const { messageId } = seedLiveCard([{ ...Q1, answered: "甲" }, { ...Q2, closedNote: "问题已关闭" }])
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1), ...fieldsOfBlock(Q2) })
    expect(r.toast).toMatchObject({ type: "warning", content: "该问题已过期，请直接发消息告知选择" })
    expect(refreshes()).toBe(0)

    const again = await submit(messageId, ["不存在"], fieldsOfBlock(Q1))
    expect(again.toast).toMatchObject({ type: "warning" })
    expect(refreshes()).toBe(0)
  })

  it("提交里的题只认还开着的：别的题（后加的、已答的、已关闭的）原样不动", async () => {
    // 表单渲染时只有 q1 q2；之后 q3 才加进卡里，q2 又被关了
    const { messageId, state } = seedLiveCard([Q1, { ...Q2, closedNote: "问题已关闭" }, Q3])
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1, { checked: ["丙"] }), ...fieldsOfBlock(Q2, { checked: ["甲"] }) })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual(["丙", undefined, undefined])
    expect(r.toast.content).toBe("已提交，AI 说完后一起提交")
    // q3 还开着：新的表单只带它
    expect(countTag(r.card.data, "form")).toBe(1)
    expect(textOf(r.card.data)).toContain('"blockIds":["q3"]')
  })

  it("同时点两次提交：只作答一次，另一次提示已提交；整卡只刷一次", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    const fv = fieldsOfBlock(Q1, { checked: ["甲"] })
    const [a, b] = await Promise.all([submit(messageId, ["q1"], fv), submit(messageId, ["q1"], fv)])
    expect([a.toast.type, b.toast.type].sort()).toEqual(["info", "success"])
    expect(state.questionBlocks[0].answered).toBe("甲")
    expect(refreshes()).toBe(1)
  })

  it("作答之后再提交一次：提示已过期，答案不被改写", async () => {
    const { messageId, state } = seedLiveCard([Q1])
    await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲"] }))
    const r = await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["乙"] }))
    expect(r.toast).toMatchObject({ type: "warning" })
    expect(state.questionBlocks[0].answered).toBe("甲")
  })

  it("刷卡失败：答案不留在题上，提示重试；重试能成功", async () => {
    const { messageId, state } = seedLiveCard([Q1, Q2])
    sender.updateStreamingCard.mockResolvedValueOnce(false)
    const fv = { ...fieldsOfBlock(Q1, { checked: ["甲"] }), ...fieldsOfBlock(Q2, { checked: ["乙"] }) }

    const failed = await submit(messageId, ["q1", "q2"], fv)
    expect(failed.toast).toMatchObject({ type: "warning", content: "更新失败，请重试" })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined])

    const retry = await submit(messageId, ["q1", "q2"], fv)
    expect(retry.toast).toMatchObject({ type: "success" })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual(["甲", "乙"])
  })
})

describe("流式卡：群里别人的题", () => {
  const OWNER = "ou_form_owner"

  it("题是问另一位成员的：别人提交只提示，不改卡、不入队", async () => {
    const { messageId, state } = seedLiveCard([{ ...Q1, owner: OWNER }])
    const r = await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲"] }))
    expect(r.toast).toMatchObject({ type: "warning", content: "这道题是问另一位成员的，请让他本人选择" })
    expect(state.questionBlocks[0].answered).toBeUndefined()
    expect(refreshes()).toBe(0)
  })

  it("被问的人本人提交：正常作答", async () => {
    const { messageId, state } = seedLiveCard([{ ...Q1, owner: OWNER }])
    await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲"] }), { operatorOpenId: OWNER })
    expect(state.questionBlocks[0].answered).toBe("甲")
  })

  it("表单里只要有一道题不是问他的，整张都不收（不会替别人作答）", async () => {
    const { messageId, state } = seedLiveCard([Q1, { ...Q2, owner: OWNER }])
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1, { checked: ["甲"] }), ...fieldsOfBlock(Q2, { checked: ["乙"] }) })
    expect(r.toast).toMatchObject({ type: "warning" })
    expect(state.questionBlocks.map((b: El) => b.answered)).toEqual([undefined, undefined])
  })
})

describe("重启后点表单（卡不在内存里）：只把表单就地换成已作答", () => {
  const blocksOf = (...qs: El[]) => qs.map(({ no: _no, ...q }) => q)

  it("两道题：整个表单换成一个「已作答」面板，每题写明回答；这一轮结束了就把答案交给 Agent", async () => {
    const { messageId, cardId } = seedRestored(blocksOf(Q1, Q2))
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1, { checked: ["乙"] }), ...fieldsOfBlock(Q2) })

    expect(r.toast).toMatchObject({ type: "success", content: "已提交 2 道题，正在通知 Agent" })
    expect(r.card).toBeUndefined()
    expect(refreshes()).toBe(0)
    expect(sender.replaceCardElement).toHaveBeenCalledTimes(1)
    const [id, elementId, element] = sender.replaceCardElement.mock.calls[0] as unknown as [string, string, El]
    expect(id).toBe(cardId)
    expect(elementId).toBe(prefixOf("q1"))
    expect(element.header.title.content).toBe("✅ 已作答 · 2 题")
    expect(textOf(element)).toContain("已选择: **乙**")
    expect(textOf(element)).toContain("已跳过")
    expect(countTag(element, "form") + countTag(element, "checker") + countTag(element, "button")).toBe(0)
    expect(queued()).toEqual([`问题 1：用哪个库？\n回答：乙\n\n问题 2：给哪些人开？\n${SKIPPED}`])
  })

  it("一道题：换成和活卡上作答后一样的面板", async () => {
    const { messageId } = seedRestored(blocksOf(Q1))
    await submit(messageId, ["q1"], fieldsOfBlock(Q1, { manual: "半正常" }))
    const [, , element] = sender.replaceCardElement.mock.calls[0] as unknown as [string, string, El]
    expect(element.header.title.content).toBe("✅ 已作答")
    expect(textOf(element)).toContain("你的回答: 半正常")
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：半正常"])
  })

  it("勾法不对：整张不提交，不换卡、不入队", async () => {
    const { messageId } = seedRestored(blocksOf(Q1, Q2))
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1, { checked: ["甲", "乙"] }), ...fieldsOfBlock(Q2) })
    expect(r.toast).toMatchObject({ type: "warning", content: "第 1 题：这是单选题，只能勾一项" })
    expect(sender.replaceCardElement).not.toHaveBeenCalled()
    expect(queued()).toEqual([])
  })

  it("换卡失败：答案不留在登记里，提示重试；重试能成功", async () => {
    const { messageId } = seedRestored(blocksOf(Q1))
    sender.replaceCardElement.mockResolvedValueOnce(false)
    const fv = fieldsOfBlock(Q1, { checked: ["甲"] })
    const failed = await submit(messageId, ["q1"], fv)
    expect(failed.toast).toMatchObject({ type: "warning", content: "更新失败，请重试" })
    expect(cardQuestionMap.get(messageId)!.blocks![0].answered).toBeUndefined()
    expect(queued()).toEqual([])

    const retry = await submit(messageId, ["q1"], fv)
    expect(retry.toast).toMatchObject({ type: "success" })
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：甲"])
  })

  it("登记里这批题已经答过 / 关闭：提示已过期，不换卡", async () => {
    const { messageId } = seedRestored([{ ...blocksOf(Q1)[0], answered: "甲" }, { ...blocksOf(Q2)[0], closedNote: "问题已关闭" }])
    const r = await submit(messageId, ["q1", "q2"], { ...fieldsOfBlock(Q1), ...fieldsOfBlock(Q2) })
    expect(r.toast).toMatchObject({ type: "warning", content: "该问题已过期，请直接发消息告知选择" })
    expect(sender.replaceCardElement).not.toHaveBeenCalled()
  })

  it("登记里没有这张卡：提示已过期", async () => {
    const r = await submit("om_form_unknown", ["q1"], fieldsOfBlock(Q1))
    expect(r.toast).toMatchObject({ type: "warning", content: "该问题已过期，请直接发消息告知选择" })
  })

  it("同会话已经有一张新卡（里面的题和旧卡不同）：点旧卡的表单只改旧卡，不会把新卡上的题顺手答掉", async () => {
    const { state } = seedLiveCard([{ ...Q3, blockId: "q_new" }])
    const { messageId } = seedRestored(blocksOf(Q1))
    const r = await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲"] }))
    expect(r.toast).toMatchObject({ type: "success" })
    expect(state.questionBlocks[0].answered).toBeUndefined()
    expect(refreshes()).toBe(0)
    expect(sender.replaceCardElement).toHaveBeenCalledTimes(1)
  })

  it("题是问另一位成员的：别人提交只提示，不换卡", async () => {
    const { messageId } = seedRestored([{ ...blocksOf(Q1)[0], owner: "ou_form_owner" }])
    const r = await submit(messageId, ["q1"], fieldsOfBlock(Q1, { checked: ["甲"] }))
    expect(r.toast).toMatchObject({ type: "warning", content: "这道题是问另一位成员的，请让他本人选择" })
    expect(sender.replaceCardElement).not.toHaveBeenCalled()
  })
})

describe("独立题卡：提交表单（回调里没有题块 ID）", () => {
  const standaloneFields = (pick?: Parameters<typeof fieldsOf>[2]) => fieldsOf("qm", OPTS, pick)

  it("单选勾一项：整卡换成一行作答结果，答案交给 Agent，登记撤掉", async () => {
    const messageId = seedStandalone()
    const r = await submit(messageId, undefined, standaloneFields({ checked: ["乙"] }))
    expect(r.toast).toMatchObject({ type: "success", content: "已选择: 乙" })
    expect(textOf(r.card.data)).toContain("已选择: **乙**")
    expect(cardQuestionMap.has(messageId)).toBe(false)
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：乙"])
  })

  it("多选勾几项：按选项顺序用「、」连起来", async () => {
    const messageId = seedStandalone({ multi: true })
    await submit(messageId, undefined, standaloneFields({ checked: ["丙", "甲"] }))
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：甲、丙"])
  })

  it("手动输入 / 跳过 / 什么都没动（按跳过）", async () => {
    await submit(seedStandalone(), undefined, standaloneFields({ manual: "用 D" }))
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：用 D"])

    clearAllQueueMessages()
    await submit(seedStandalone(), undefined, standaloneFields({ skip: true }))
    expect(queued()).toEqual([`问题 1：用哪个库？\n${SKIPPED}`])

    clearAllQueueMessages()
    const r = await submit(seedStandalone(), undefined, standaloneFields())
    expect(r.toast).toMatchObject({ type: "success", content: "已跳过" })
    expect(queued()).toEqual([`问题 1：用哪个库？\n${SKIPPED}`])
  })

  it("单选勾了两项：提示重选，登记还在、不入队", async () => {
    const messageId = seedStandalone()
    const r = await submit(messageId, undefined, standaloneFields({ checked: ["甲", "乙"] }))
    expect(r.toast).toMatchObject({ type: "warning", content: "这是单选题，只能勾一项" })
    expect(cardQuestionMap.has(messageId)).toBe(true)
    expect(queued()).toEqual([])
  })

  it("没带表单内容：提示改用文字回复，登记还在", async () => {
    const messageId = seedStandalone()
    const r = await submit(messageId, undefined, undefined)
    expect(r.toast.content).toContain("没读到勾选内容")
    expect(cardQuestionMap.has(messageId)).toBe(true)
  })

  it("登记已经没有了 / 登记的是流式卡的题：提示已过期", async () => {
    const gone = await submit("om_form_gone", undefined, standaloneFields({ checked: ["甲"] }))
    expect(gone.toast).toMatchObject({ type: "warning", content: "该问题已过期，请直接发消息告知选择" })

    const streamCard = seedStandalone({ isStreamCard: true })
    const r = await submit(streamCard, undefined, standaloneFields({ checked: ["甲"] }))
    expect(r.toast).toMatchObject({ type: "warning" })
    expect(queued()).toEqual([])
  })

  it("连点两次提交：只入队一次（第二次登记已撤，提示已过期）", async () => {
    const messageId = seedStandalone()
    const fv = standaloneFields({ checked: ["甲"] })
    const toasts = (await Promise.all([submit(messageId, undefined, fv), submit(messageId, undefined, fv)])).map((r) => r.toast.type)
    expect(toasts.sort()).toEqual(["success", "warning"])
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：甲"])
  })
})
