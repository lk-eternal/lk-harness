/**
 * 飞书点选题的两个出口：灰字「跳过」和默认收起的「手动输入」。
 *
 * 规则：
 *   · 跳过 = 这道题的作答值是固定的 SKIP_ANSWER，汇总里交给 Agent 的是「用户选择跳过」；
 *   · 手动输入 = 用户写的文字就是这道题的回答，和点选项走同一条作答路径（单选用输入框回调，多选随「提交」一起回传，写了就以它为准）；
 *   · 流式卡、重启后的旧卡（卡不在内存里）、独立题卡三条作答路径都认；作答后卡片灰字、折叠面板标题、弹出的提示各自写明是哪一种。
 *
 * 卡片结构只看生成出来的 JSON；作答直接驱动 daemon 里真实的 handleCardAction，通道里挂假的飞书发送器，队列是真实的文件队列。
 */
import * as fs from "node:fs"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  // daemon 在导入时就读 APP_DATA_DIR，必须先于 import 设好
  const dir = (require("node:fs") as typeof import("node:fs")).mkdtempSync(
    (require("node:path") as typeof import("node:path")).join((require("node:os") as typeof import("node:os")).tmpdir(), "claw-q-escape-"),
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
import { checkerFieldName, manualFieldName } from "../src/shared/question-multi.js"

type El = Record<string, any>
const CH = "ch_escape_test"
const CHAT = `${CH}|oc_escape_test`
const SESSION = `${CHAT}::D:\\ws\\escape-test`
const SKIPPED = "[用户选择跳过，不想回答这道题]"

const SINGLE = { blockId: "q_single", text: "用哪个库？", options: ["A", "B"], no: 1 }
const MULTI = { blockId: "q_multi", text: "给哪些人开？", options: ["开发", "测试", "运维"], multi: true, no: 1 }

const sender = {
  replaceCardElement: vi.fn(async (..._a: unknown[]) => true),
  updateStreamingCard: vi.fn(async (..._a: unknown[]) => true),
  closeStreamingCard: vi.fn(async (..._a: unknown[]) => true),
  patchCard: vi.fn(async (..._a: unknown[]) => true),
  patchRawCard: vi.fn(async (..._a: unknown[]) => true),
}
const rt: any = {
  cfg: { id: CH, name: "escape-test", type: "feishu", mainUserEnabled: false, mainUserChatId: "", workspaceDir: "" },
  sender,
  lastP2pChatId: null,
  bindArmed: false,
}

let seq = 0
const queued = () => getQueueMessages().map((m) => m.preview)
const textOf = (x: unknown) => JSON.stringify(x)

/** 递归收集某个 tag 的所有节点 */
function nodesIn(node: unknown, tag: string, out: El[] = []): El[] {
  if (Array.isArray(node)) { node.forEach((n) => nodesIn(n, tag, out)); return out }
  if (node && typeof node === "object") {
    const el = node as El
    if (el.tag === tag) out.push(el)
    for (const v of Object.values(el)) nodesIn(v, tag, out)
  }
  return out
}

/** 题目在卡上的组件 ID（也是多选表单勾选框 name 的前缀）：取自真实渲染 */
function elementIdOf(blockId: string): string {
  const [seg] = buildCardSegmentsFromPayload(
    { segments: [{ type: "question", blockId, text: "x", options: ["a", "b"] }] },
    { finish: false, showThinking: false },
    undefined,
    SESSION,
  )
  if (seg.type !== "question" || !seg.elementId) throw new Error("没渲染出题目组件")
  return seg.elementId
}

/** 活卡（在内存里）+ 登记，和 /api/send-question 发出题之后的状态一致 */
function seedLiveCard(blocks: El[]): { messageId: string; state: any } {
  const messageId = `om_escape_live_${++seq}`
  const round = questionRounds.current(SESSION)
  const state: any = {
    cardId: `card_escape_live_${seq}`, messageId, sequence: 0, channelId: CH, showThinking: false,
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
  const messageId = `om_escape_restored_${++seq}`
  const cardId = `card_escape_restored_${seq}`
  cardQuestionMap.set(messageId, {
    text: blocks[blocks.length - 1].text, options: blocks[blocks.length - 1].options, sessionKey: SESSION, chatKey: CHAT,
    createdAt: Date.now(), isStreamCard: true, cardId, blocks: blocks.map((b) => ({ ...b })),
  } as any)
  return { messageId, cardId }
}

/** 独立题卡（不在流式卡里）的登记：回调里没有 blockId */
function seedStandalone(over: El = {}) {
  const messageId = `om_escape_standalone_${++seq}`
  cardQuestionMap.set(messageId, {
    text: "用哪个库？", displayBody: "用哪个库？\n\n**A.** A\n**B.** B", options: ["A", "B"], sessionKey: SESSION, chatKey: CHAT,
    createdAt: Date.now(), ...over,
  } as any)
  return messageId
}

const act = (messageId: string, value: El, extra: El = {}) =>
  handleCardAction(rt, { messageId, chatId: "oc_escape_test", value, operatorOpenId: "ou_escape_user", ...extra } as any) as Promise<El>
const skip = (messageId: string, blockId?: string) => act(messageId, { kind: "question_skip", sk: SESSION, blockId })
const typed = (messageId: string, text: string, blockId?: string) =>
  act(messageId, { kind: "question", sk: SESSION, blockId }, { inputValue: text })
const submitForm = (messageId: string, blockId: string, formValue: El, kind = "question_submit") =>
  act(messageId, { kind, sk: SESSION, blockId }, { formValue })

/** 最近一次整卡刷新里，某个组件 ID 对应的折叠面板 */
function panelOnLiveCard(elementId: string): El {
  const calls = sender.updateStreamingCard.mock.calls as unknown as [string, El][]
  const card = calls.at(-1)?.[1]
  const panel = nodesIn(card, "collapsible_panel").find((p) => p.element_id === elementId)
  if (!panel) throw new Error(`整卡里没有组件 ${elementId}`)
  return panel
}
const replaced = () => sender.replaceCardElement.mock.calls as unknown as [string, string, El, number][]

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

describe("卡片结构：流式卡里的未决题", () => {
  const render = (segments: El[]) => {
    const segs = buildCardSegmentsFromPayload({ segments: segments as any }, { finish: false, showThinking: true }, undefined, "sk1")
    const card = LarkSender.buildStreamingCardJson({ status: "streaming", segments: segs }) as { body: { elements: El[] } }
    return card.body.elements
  }
  const open = (over: El = {}) => ({ type: "question", blockId: "q1", text: "用哪个库？", options: ["A", "B"], ...over })

  it("单选：选项下面是灰字「跳过」（没有边框的可点容器）和默认收起的「手动输入」（嵌套的折叠面板里一个输入框）", () => {
    const els = render([open()])
    const panel = els.find((e) => e.tag === "collapsible_panel")!

    const [skipBox] = nodesIn(panel.elements, "interactive_container")
    expect(skipBox).toMatchObject({ has_border: false, behaviors: [{ type: "callback", value: { kind: "question_skip", sk: "sk1", blockId: "q1" } }] })
    expect(textOf(skipBox.elements)).toContain("grey")
    expect(textOf(skipBox.elements)).toContain("跳过")

    // 输入框在嵌套的折叠面板里，默认收起；点灰字标题才展开
    const manual = panel.elements.find((e: El) => e.tag === "collapsible_panel")!
    expect(manual.expanded).toBe(false)
    expect(manual.header.title.content).toBe("没有合适的选项？手动输入")
    expect(manual.border).toBeUndefined()
    const [input] = nodesIn(manual.elements, "input")
    // 输入框回车提交：回调值和选项按钮同一个 kind，但不带 opt，答案取输入框里的字
    expect(input.behaviors).toEqual([{ type: "callback", value: { kind: "question", sk: "sk1", blockId: "q1" } }])
    expect(input.name).toBeTruthy()
  })

  it("两个出口在选项之后、灰字提示之前", () => {
    const panel = render([open()]).find((e) => e.tag === "collapsible_panel")!
    const tags: string[] = panel.elements.map((e: El) => e.tag)
    const lastButtons = tags.lastIndexOf("column_set")
    expect(lastButtons).toBeGreaterThan(0)
    expect(tags.slice(lastButtons + 1)).toEqual(["interactive_container", "collapsible_panel", "markdown"])
  })

  it("多道题：element_id 不超过 20 个字符、整卡不重名，输入框 name 不重名", () => {
    const els = render([open({ blockId: "q1" }), open({ blockId: "q2", multi: true }), open({ blockId: "q3" })])
    const ids: string[] = []
    const walk = (x: unknown) => {
      if (Array.isArray(x)) return x.forEach(walk)
      if (x && typeof x === "object") {
        const el = x as El
        if (typeof el.element_id === "string") ids.push(el.element_id)
        Object.values(el).forEach(walk)
      }
    }
    walk(els)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids.every((id) => id.length <= 20 && /^[A-Za-z][A-Za-z0-9_]*$/.test(id))).toBe(true)
    const inputNames = nodesIn(els, "input").map((i) => i.name as string)
    expect(inputNames).toHaveLength(3)
    expect(new Set(inputNames).size).toBe(3)
  })

  it("答完 / 关闭后：两个出口都没有了", () => {
    for (const over of [{ answered: "A" }, { answered: SKIP_ANSWER }, { answered: "自己写的" }, { closedNote: "问题已关闭" }]) {
      const els = render([open(over)])
      expect(nodesIn(els, "interactive_container")).toEqual([])
      expect(nodesIn(els, "input")).toEqual([])
    }
  })

  it("作答后折叠面板标题和灰字：点选项 / 跳过 / 手动输入各写各的；用户的文字里有「已关闭」也不会被认成关闭", () => {
    const titleOf = (over: El) => render([open(over)]).find((e) => e.tag === "collapsible_panel")!.header.title.content
    const footerOf = (over: El) => {
      const panel = render([open(over)]).find((e) => e.tag === "collapsible_panel")!
      return panel.elements.at(-1).content
    }
    expect(titleOf({ answered: "A" })).toBe("✅ 已作答")
    expect(footerOf({ answered: "A" })).toBe("✅ 已选择: **A**")

    expect(titleOf({ answered: SKIP_ANSWER })).toBe("⏭️ 已跳过")
    expect(footerOf({ answered: SKIP_ANSWER })).toBe("⏭️ 已跳过")

    expect(titleOf({ answered: "都不合适，用 C 库" })).toBe("✅ 已作答")
    expect(footerOf({ answered: "都不合适，用 C 库" })).toBe("✅ 你的回答: 都不合适，用 C 库")
    expect(titleOf({ answered: "问题已关闭，别问了" })).toBe("✅ 已作答")

    expect(titleOf({ closedNote: "问题已关闭" })).toBe("⌛ 问题已关闭")
  })

  it("手动输入的文字压成一行、截短，免得把卡撑大", () => {
    const long = `第一行\n第二行${"字".repeat(500)}`
    const panel = render([open({ answered: long })]).find((e) => e.tag === "collapsible_panel")!
    const footer: string = panel.elements.at(-1).content
    expect(footer.startsWith("✅ 你的回答: 第一行 第二行")).toBe(true)
    expect(footer).not.toContain("\n")
    expect(footer.length).toBeLessThan(230)
    expect(footer.endsWith("…")).toBe(true)
  })

  it("多选：表单里多一个灰字「跳过」（提交型文字按钮）和默认收起的「手动输入」，输入框随提交一起回传", () => {
    const els = render([open({ multi: true, blockId: "q1" })])
    const form = els.find((e) => e.tag === "form")!
    const prefix = String(form.name).replace(/_form$/, "")
    const panel = form.elements[0]

    const buttons = nodesIn(panel.elements, "button")
    expect(buttons.map((b) => b.text.content)).toEqual(["提交", "跳过"])
    const skipBtn = buttons[1]
    expect(skipBtn).toMatchObject({
      type: "text", form_action_type: "submit",
      behaviors: [{ type: "callback", value: { kind: "question_skip", sk: "sk1", blockId: "q1" } }],
    })

    const manual = panel.elements.find((e: El) => e.tag === "collapsible_panel")!
    expect(manual.expanded).toBe(false)
    const [input] = nodesIn(manual.elements, "input")
    expect(input.name).toBe(manualFieldName(prefix))
    // 表单里的输入框没有自己的回调，值随「提交」按钮一起回传
    expect(input.behaviors).toBeUndefined()
    // 表单里不能放交互容器
    expect(nodesIn(form.elements, "interactive_container")).toEqual([])
    // 灰字提示还在最后
    expect(panel.elements.at(-1)).toMatchObject({ tag: "markdown", text_size: "notation" })
  })
})

describe("卡片结构：独立题卡（不在流式卡里）", () => {
  const escapes = {
    idPrefix: "qs",
    skipValue: { kind: "question_skip", sk: "sk1" },
    inputValue: { kind: "question", sk: "sk1" },
  }

  it("单选：题干 + 选项按钮 + 灰字「跳过」+ 默认收起的「手动输入」+ 灰字提示", () => {
    const card = LarkSender.buildQuestionCard({
      questionText: "用哪个库？",
      buttons: [{ label: "A", value: { kind: "question", opt: "x", sk: "sk1" }, type: "default" }],
      escapes,
      title: "会话A",
      footer: "<font color='grey'>请选择上方选项或直接输入</font>",
    })
    const els: El[] = card.body.elements
    const iSkip = els.findIndex((e) => e.tag === "interactive_container")
    expect(iSkip).toBeGreaterThan(0)
    expect(els[iSkip].behaviors).toEqual([{ type: "callback", value: { kind: "question_skip", sk: "sk1" } }])
    expect(els[iSkip - 1].tag).toBe("column_set")
    expect(els[iSkip + 1]).toMatchObject({ tag: "collapsible_panel", expanded: false })
    expect(els[iSkip + 2].tag).toBe("hr")
    expect(els[iSkip + 3].content).toContain("请选择上方选项")
    const [input] = nodesIn(els[iSkip + 1], "input")
    expect(input.behaviors).toEqual([{ type: "callback", value: { kind: "question", sk: "sk1" } }])
    expect(textOf(els)).toContain("会话A")
  })

  it("多选：表单带了 skipValue 才有出口；不带的老调用方保持原样", () => {
    const form = { namePrefix: "qm", labels: ["A. 甲", "B. 乙"], submitValue: { kind: "question_submit", sk: "sk1" } }
    const withEscapes = LarkSender.buildQuestionMultiCard({
      questionText: "选哪些？", form: { ...form, skipValue: { kind: "question_skip", sk: "sk1" } },
    })
    const f = withEscapes.body.elements.find((e: El) => e.tag === "form")
    expect(nodesIn(f, "button").map((b) => b.text.content)).toEqual(["提交", "跳过"])
    expect(nodesIn(f, "input").map((i) => i.name)).toEqual([manualFieldName("qm")])

    const plain = LarkSender.buildQuestionMultiCard({ questionText: "选哪些？", form })
    const pf = plain.body.elements.find((e: El) => e.tag === "form")
    expect(nodesIn(pf, "button").map((b) => b.text.content)).toEqual(["提交"])
    expect(nodesIn(pf, "input")).toEqual([])
  })
})

describe("流式卡里作答：单选", () => {
  it("点「跳过」：这道题记成跳过；卡上写明已跳过；提示里也是；没答完前不交给 Agent", async () => {
    const { messageId, state } = seedLiveCard([SINGLE])
    const r = await skip(messageId, "q_single")

    expect(r.toast).toMatchObject({ type: "success", content: "已跳过，AI 说完后一起提交" })
    expect(state.questionBlocks[0].answered).toBe(SKIP_ANSWER)
    const panel = panelOnLiveCard(elementIdOf("q_single"))
    expect(panel.header.title.content).toBe("⏭️ 已跳过")
    expect(panel.elements.at(-1).content).toBe("⏭️ 已跳过")
    expect(queued()).toEqual([])
  })

  it("手动输入：输入框里的字就是回答；提示写「已提交」", async () => {
    const { messageId, state } = seedLiveCard([SINGLE])
    const r = await typed(messageId, "  我想用 C 库  ", "q_single")

    expect(r.toast).toMatchObject({ type: "success", content: "已提交: 我想用 C 库，AI 说完后一起提交" })
    expect(state.questionBlocks[0].answered).toBe("我想用 C 库")
    const panel = panelOnLiveCard(elementIdOf("q_single"))
    expect(panel.header.title.content).toBe("✅ 已作答")
    expect(panel.elements.at(-1).content).toBe("✅ 你的回答: 我想用 C 库")
  })

  it("手动输入什么都没写：当作过期提示，题不动", async () => {
    const { messageId, state } = seedLiveCard([SINGLE])
    const r = await typed(messageId, "   ", "q_single")
    expect(r.toast).toMatchObject({ type: "warning" })
    expect(state.questionBlocks[0].answered).toBeUndefined()
  })

  it("Agent 正原地等：跳过算答完，调用拿到的汇总里写明跳过；这一轮结束不会再交第二遍", async () => {
    const { messageId } = seedLiveCard([SINGLE])
    const target = streamQuestionWaitTarget(SESSION, [1])!
    const waiting = questionWaits.wait(SESSION, target, 60_000)

    const r = await skip(messageId, "q_single")
    expect(r.toast).toMatchObject({ type: "success", content: "已全部选择，正在通知 Agent" })
    expect(await waiting).toEqual({ kind: "answered", text: `问题 1：用哪个库？\n${SKIPPED}` })
    expect(queued()).toEqual([])
  })

  it("两题一跳一答：汇总里跳过的题带标记，答了的题带回答", async () => {
    const { messageId } = seedLiveCard([SINGLE, { blockId: "q_two", text: "要不要加测试？", options: ["要", "不要"], no: 2 }])
    const target = streamQuestionWaitTarget(SESSION, [1, 2])!
    const waiting = questionWaits.wait(SESSION, target, 60_000)

    await skip(messageId, "q_single")
    await typed(messageId, "看情况", "q_two")
    expect(await waiting).toEqual({
      kind: "answered",
      text: `问题 1：用哪个库？\n${SKIPPED}\n\n问题 2：要不要加测试？\n回答：看情况`,
    })
  })
})

describe("流式卡里作答：多选", () => {
  const fields = (ticks: boolean[], manual?: string): El => {
    const prefix = elementIdOf("q_multi")
    return {
      ...Object.fromEntries(ticks.map((t, i) => [checkerFieldName(prefix, i), t])),
      ...(manual === undefined ? {} : { [manualFieldName(prefix)]: manual }),
    }
  }

  it("只勾选：照旧拼成「开发、运维」", async () => {
    const { messageId, state } = seedLiveCard([MULTI])
    await submitForm(messageId, "q_multi", fields([true, false, true], ""))
    expect(state.questionBlocks[0].answered).toBe("开发、运维")
  })

  it("手动输入写了字：以它为准，勾选忽略", async () => {
    const { messageId, state } = seedLiveCard([MULTI])
    const r = await submitForm(messageId, "q_multi", fields([true, false, false], "  只要产品  "))
    expect(state.questionBlocks[0].answered).toBe("只要产品")
    expect(r.toast.content).toContain("已提交: 只要产品")
    expect(panelOnLiveCard(elementIdOf("q_multi")).elements.at(-1).content).toBe("✅ 你的回答: 只要产品")
  })

  it("点表单里的「跳过」：不看勾选，这道题记成跳过", async () => {
    const { messageId, state } = seedLiveCard([MULTI])
    await submitForm(messageId, "q_multi", fields([true, true, false], "写了也不算"), "question_skip")
    expect(state.questionBlocks[0].answered).toBe(SKIP_ANSWER)
    expect(panelOnLiveCard(elementIdOf("q_multi")).header.title.content).toBe("⏭️ 已跳过")
  })

  it("什么都没勾、手动输入也是空：提示先勾选，题不动", async () => {
    const { messageId, state } = seedLiveCard([MULTI])
    const r = await submitForm(messageId, "q_multi", fields([false, false, false], "   "))
    expect(r.toast).toMatchObject({ type: "warning", content: "请先勾选至少一项" })
    expect(state.questionBlocks[0].answered).toBeUndefined()
  })
})

describe("重启后点旧卡（卡不在内存里）：只把这道题就地改掉", () => {
  it("跳过：这道题换成「已跳过」，答案交给 Agent 时写明跳过", async () => {
    const { messageId, cardId } = seedRestored([{ blockId: "q_single", text: "状态怎么样？", options: ["正常", "异常"] }])
    const r = await skip(messageId, "q_single")

    expect(r.toast).toMatchObject({ type: "success" })
    expect(r.card).toBeUndefined()
    expect(sender.updateStreamingCard).not.toHaveBeenCalled()
    expect(replaced()).toHaveLength(1)
    expect(replaced()[0][0]).toBe(cardId)
    expect(replaced()[0][2].header.title.content).toBe("⏭️ 已跳过")
    expect(textOf(replaced()[0][2])).toContain("⏭️ 已跳过")
    expect(nodesIn(replaced()[0][2], "interactive_container")).toEqual([])
    expect(queued()).toEqual([`问题 1：状态怎么样？\n${SKIPPED}`])
  })

  it("手动输入：这道题换成「你的回答」", async () => {
    const { messageId } = seedRestored([{ blockId: "q_single", text: "状态怎么样？", options: ["正常", "异常"] }])
    const r = await typed(messageId, "半正常", "q_single")

    expect(r.toast).toMatchObject({ type: "success" })
    expect(replaced()[0][2].header.title.content).toBe("✅ 已作答")
    expect(textOf(replaced()[0][2])).toContain("✅ 你的回答: 半正常")
    expect(queued()).toEqual(["问题 1：状态怎么样？\n回答：半正常"])
  })

  it("多选：手动输入写了字就以它为准；点表单里的跳过记成跳过", async () => {
    const prefix = elementIdOf("q_multi")
    const first = seedRestored([{ blockId: "q_multi", text: "给哪些人开？", options: ["开发", "测试", "运维"], multi: true }])
    await submitForm(first.messageId, "q_multi", { [checkerFieldName(prefix, 0)]: true, [manualFieldName(prefix)]: "只要产品" })
    expect(queued()).toEqual(["问题 1：给哪些人开？\n回答：只要产品"])

    clearAllQueueMessages()
    const second = seedRestored([{ blockId: "q_multi", text: "给哪些人开？", options: ["开发", "测试", "运维"], multi: true }])
    await submitForm(second.messageId, "q_multi", { [checkerFieldName(prefix, 0)]: true }, "question_skip")
    expect(queued()).toEqual([`问题 1：给哪些人开？\n${SKIPPED}`])
  })
})

describe("独立题卡：整卡换成一行作答结果，同时把答案交给 Agent", () => {
  it("跳过：卡上写明已跳过，交给 Agent 的汇总写明跳过", async () => {
    const messageId = seedStandalone()
    const r = await skip(messageId)

    expect(r.toast).toMatchObject({ type: "success", content: "已跳过" })
    expect(textOf(r.card)).toContain("⏭️ 已跳过")
    expect(cardQuestionMap.has(messageId)).toBe(false)
    expect(queued()).toEqual([`问题 1：用哪个库？\n${SKIPPED}`])
  })

  it("手动输入：卡上写明「你的回答」，交给 Agent 的是原文", async () => {
    const messageId = seedStandalone()
    const r = await typed(messageId, "都不是，用 D")

    expect(r.toast).toMatchObject({ type: "success", content: "已提交: 都不是，用 D" })
    expect(textOf(r.card)).toContain("✅ 你的回答: 都不是，用 D")
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：都不是，用 D"])
  })

  it("点选项照旧：提示「已选择」、卡上「已选择: **A**」", async () => {
    const messageId = seedStandalone()
    const r = await act(messageId, { kind: "question", opt: "A", sk: SESSION })
    expect(r.toast).toMatchObject({ content: "已选择: A" })
    expect(textOf(r.card)).toContain("✅ 已选择: **A**")
    expect(queued()).toEqual(["问题 1：用哪个库？\n回答：A"])
  })
})
