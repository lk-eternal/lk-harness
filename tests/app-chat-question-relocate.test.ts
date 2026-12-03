import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AppChat } from "../src/app-channel"
import { QuestionRounds } from "../src/shared/question-round"
import type { AppChatAssistantItem, AppChatEvent, AppChatItem, AppChatQuestionItem, AppChatSegment } from "../src/shared/app-chat-types"

// 用户在回合结束之后才答完（比如阻塞式提问超时了），答案作为一条新消息交给 Agent：
// 这几行问答也跟着落在聊天流末尾，而不是留在当初问到的位置。其余几条交出路径（原地消费、用户打字带走）位置不变。

const SESSION = "app_ch|app::D:\\ws\\relocate"
const ASKED_AT = Date.parse("2026-12-03T10:00:00Z")
const ANSWERED_AT = ASKED_AT + 5 * 60_000

let dir: string
let rounds: QuestionRounds
let events: AppChatEvent[]
let chat: AppChat

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(ASKED_AT)
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-chat-question-relocate-"))
  rounds = new QuestionRounds()
  events = []
  chat = new AppChat(dir, (e) => events.push(e), (sessionKey, round) => rounds.isEnded(sessionKey, round))
})

afterEach(() => {
  chat.flush()
  vi.useRealTimers()
  fs.rmSync(dir, { recursive: true, force: true })
})

const reply = (text: string): AppChatSegment => ({ type: "reply", text })
const ref = (itemId: string): AppChatSegment => ({ type: "item", itemId })

/** Agent 在当前这一轮里发一道题（有回合卡就挂进卡里） */
const ask = (no: number, options = ["是", "否"]) => chat.addQuestion(SESSION, `第 ${no} 题`, options, false, rounds.current(SESSION), no)
const items = (): AppChatItem[] => chat.list(SESSION)
const records = (): AppChatQuestionItem[] => items().filter((i): i is AppChatQuestionItem => i.kind === "question")
const card = (): AppChatAssistantItem => items().find((i): i is AppChatAssistantItem => i.kind === "assistant")!
const refsInCard = (): string[] => card().segments.flatMap((s) => (s.type === "item" ? [s.itemId] : []))

/** 回合卡里挂着三道题：先发了前两道，说了句话，再发第三道 */
function askThreeInCard(): [string, string, string] {
  chat.streamCard(SESSION, "ensure", [reply("先问几个问题")], {})
  const q1 = ask(1)
  const q2 = ask(2)
  chat.streamCard(SESSION, "update", [reply("先问几个问题"), reply("再补一个")], {})
  const q3 = ask(3)
  return [q1, q2, q3]
}

describe("回合结束后才答完：这组问答落在聊天流末尾", () => {
  it("超时后补答：答完最后一题，整组（含超时前已选的）都挪到末尾，回合卡里不再引用", () => {
    const [q1, q2, q3] = askThreeInCard()
    chat.answerQuestion(SESSION, q1, "是")
    chat.answerQuestion(SESSION, q2, "否")
    chat.streamCard(SESSION, "finish", [reply("先问几个问题"), reply("再补一个"), reply("等你选")], {})
    rounds.end(SESSION)
    // Agent 的这一轮已经过去，后面又有别的记录
    chat.addNotice(SESSION, "后来的一条提示")
    expect(refsInCard()).toEqual([q1, q2, q3])

    vi.setSystemTime(ANSWERED_AT)
    const answered = chat.answerQuestion(SESSION, q3, "是")
    expect(answered).toEqual({ ok: true, deliver: "问题 1：第 1 题\n回答：是\n\n问题 2：第 2 题\n回答：否\n\n问题 3：第 3 题\n回答：是" })

    // 卡里不再引用；旧记录没了；三题在最后一条提示之后、按题序落在末尾
    expect(refsInCard()).toEqual([])
    expect(items().some((i) => [q1, q2, q3].includes(i.id))).toBe(false)
    expect(items().map((i) => i.kind)).toEqual(["assistant", "notice", "question", "question", "question"])
    expect(records().map((r) => [r.text, r.answered, r.no])).toEqual([["第 1 题", "是", 1], ["第 2 题", "否", 2], ["第 3 题", "是", 3]])
    // 渲染要的字段：新 id（messageId 同 id）、答完不再带等待标记、整组同一时间、保留轮次
    for (const r of records()) {
      expect(r.id).toMatch(/^app_q_/)
      expect(r.messageId).toBe(r.id)
      expect(r.held).toBeUndefined()
      expect(r.ts).toBe(ANSWERED_AT)
      expect(r.round).toBeDefined()
    }
    expect(new Set(records().map((r) => r.id)).size).toBe(3)
    // 已锁定：新旧 id 都不能再改
    for (const id of [q1, q2, q3, ...records().map((r) => r.id)]) expect(chat.answerQuestion(SESSION, id, "否")).toEqual({ ok: false })
  })

  it("回合卡的其余内容原样保留，只少了对问题的引用", () => {
    const [q1, q2, q3] = askThreeInCard()
    chat.answerQuestion(SESSION, q1, "是")
    chat.answerQuestion(SESSION, q2, "是")
    chat.streamCard(SESSION, "finish", [reply("先问几个问题"), reply("再补一个")], {})
    rounds.end(SESSION)
    expect(card().segments).toEqual([reply("先问几个问题"), ref(q1), ref(q2), reply("再补一个"), ref(q3)])

    chat.answerQuestion(SESSION, q3, "是")
    expect(card().segments).toEqual([reply("先问几个问题"), reply("再补一个")])
    expect(card().finished).toBe(true)
  })

  it("答完时这一轮还在跑、之后才结束：到这一轮结束取出答案时才挪", () => {
    const [q1, q2, q3] = askThreeInCard()
    for (const id of [q1, q2, q3]) chat.answerQuestion(SESSION, id, "是")
    // 都选完了，但这一轮还在：只是记下，位置不动
    expect(records().map((r) => [r.id, r.held])).toEqual([[q1, true], [q2, true], [q3, true]])
    expect(refsInCard()).toEqual([q1, q2, q3])

    chat.streamCard(SESSION, "finish", [reply("先问几个问题")], {})
    rounds.end(SESSION)
    vi.setSystemTime(ANSWERED_AT)
    const ready = chat.takeReadyAnswers(SESSION)

    // 路由用的 anchorId 仍是提问时登记过的旧 id
    expect(ready).toHaveLength(1)
    expect(ready[0].anchorId).toBe(q1)
    expect(refsInCard()).toEqual([])
    expect(records().map((r) => [r.text, r.answered, r.held, r.ts])).toEqual([
      ["第 1 题", "是", undefined, ANSWERED_AT],
      ["第 2 题", "是", undefined, ANSWERED_AT],
      ["第 3 题", "是", undefined, ANSWERED_AT],
    ])
    expect(chat.takeReadyAnswers(SESSION)).toEqual([])
  })

  it("回合卡还没收口时挪走：之后的流式更新不会把引用叠回来", () => {
    const [q1, q2, q3] = askThreeInCard()
    for (const id of [q1, q2, q3]) chat.answerQuestion(SESSION, id, "是")
    rounds.end(SESSION)
    expect(chat.takeReadyAnswers(SESSION)).toHaveLength(1)
    expect(refsInCard()).toEqual([])

    // 活卡继续流式输出（整体替换流式段落）：内联块已清掉，引用不会再出现
    chat.streamCard(SESSION, "update", [reply("先问几个问题"), reply("再补一个"), reply("继续干活")], {})
    expect(refsInCard()).toEqual([])
    expect(card().segments.map((s) => s.type)).toEqual(["reply", "reply", "reply"])
    chat.streamCard(SESSION, "finish", [reply("先问几个问题"), reply("再补一个"), reply("继续干活"), reply("完")], {})
    expect(refsInCard()).toEqual([])
    expect(records()).toHaveLength(3)
  })

  it("别的问题的引用不受影响：撤回关掉的题仍留在卡里原位", () => {
    const [q1, q2, q3] = askThreeInCard()
    expect(chat.withdrawQuestions(SESSION, rounds.current(SESSION), [2], "Agent 已撤回")).toEqual([{ no: 2, outcome: "withdrawn" }])
    chat.answerQuestion(SESSION, q1, "是")
    chat.streamCard(SESSION, "finish", [reply("先问几个问题"), reply("再补一个")], {})
    rounds.end(SESSION)

    chat.answerQuestion(SESSION, q3, "否")
    expect(refsInCard()).toEqual([q2])
    expect(items().find((i) => i.id === q2)).toMatchObject({ closedNote: "Agent 已撤回" })
    expect(records().filter((r) => !r.closedNote).map((r) => r.text)).toEqual(["第 1 题", "第 3 题"])
  })

  it("交给界面的事件顺序：先更新回合卡（去引用）、再删旧记录、最后落新记录", () => {
    chat.streamCard(SESSION, "ensure", [reply("等你选")], {})
    const [q1, q2] = [ask(1), ask(2)]
    chat.streamCard(SESSION, "finish", [reply("等你选")], {})
    rounds.end(SESSION)
    chat.answerQuestion(SESSION, q1, "是")
    events.length = 0

    chat.answerQuestion(SESSION, q2, "否")
    const trace = events.map((e) => (e.type === "item" ? `item:${e.item.kind}` : e.type === "remove" ? `remove:${e.itemId === q1 ? "q1" : e.itemId === q2 ? "q2" : "?"}` : e.type))
    // 第一条是答题本身发出的选择变化（q2 先记下），之后才是挪动
    expect(trace).toEqual(["item:question", "item:assistant", "remove:q1", "remove:q2", "item:question", "item:question"])
    const added = events.filter((e) => e.type === "item" && e.item.kind === "question").slice(-2).map((e) => (e.type === "item" ? e.item.id : ""))
    expect(added).toEqual(records().map((r) => r.id))
  })

  it("没有回合卡的独立问题（没挂进卡里）：同样落到末尾", () => {
    const standalone = chat.addQuestion(SESSION, "独立的题", ["是", "否"])
    chat.addNotice(SESSION, "后来的一条提示")
    vi.setSystemTime(ANSWERED_AT)
    expect(chat.answerQuestion(SESSION, standalone, "是")).toEqual({ ok: true, deliver: "问题 1：独立的题\n回答：是" })
    expect(items().map((i) => i.kind)).toEqual(["notice", "question"])
    expect(records()[0]).toMatchObject({ text: "独立的题", answered: "是", ts: ANSWERED_AT })
  })

  it("重开后顺序和内容都还在（新记录随历史落盘）", () => {
    const [q1, q2, q3] = askThreeInCard()
    chat.answerQuestion(SESSION, q1, "是")
    chat.answerQuestion(SESSION, q2, "否")
    chat.streamCard(SESSION, "finish", [reply("先问几个问题"), reply("再补一个")], {})
    rounds.end(SESSION)
    chat.answerQuestion(SESSION, q3, "是")
    chat.flush()

    const reopened = new AppChat(dir, () => {})
    const list = reopened.list(SESSION)
    expect(list.map((i) => i.kind)).toEqual(["assistant", "question", "question", "question"])
    expect(list.slice(1).map((i) => (i as AppChatQuestionItem).text)).toEqual(["第 1 题", "第 2 题", "第 3 题"])
    expect(list.some((i) => [q1, q2, q3].includes(i.id))).toBe(false)
    expect((list[0] as AppChatAssistantItem).segments.some((s) => s.type === "item")).toBe(false)
  })
})

describe("不是「作为消息交出」的路径：位置不变", () => {
  it("没答完：已选的只是记下，题和卡里的引用都不动", () => {
    const [q1, q2, q3] = askThreeInCard()
    chat.answerQuestion(SESSION, q1, "是")
    chat.streamCard(SESSION, "finish", [reply("先问几个问题"), reply("再补一个")], {})
    rounds.end(SESSION)
    chat.answerQuestion(SESSION, q2, "是")

    expect(chat.takeReadyAnswers(SESSION)).toEqual([])
    expect(refsInCard()).toEqual([q1, q2, q3])
    expect(records().map((r) => r.id)).toEqual([q1, q2, q3])
    expect(records().map((r) => r.ts)).toEqual([ASKED_AT, ASKED_AT, ASKED_AT])
  })

  it("阻塞等待里答完被原地消费（作为工具返回交出）：题留在原位、不换 id，回合卡里的引用保留", () => {
    chat.streamCard(SESSION, "ensure", [reply("问你两个")], {})
    const [q1, q2] = [ask(1), ask(2)]
    const target = chat.waitTarget(SESSION, rounds.current(SESSION), [1, 2])!
    chat.answerQuestion(SESSION, q1, "是")
    chat.answerQuestion(SESSION, q2, "否")
    vi.setSystemTime(ANSWERED_AT)

    expect(target.takeIfComplete()).toBe("问题 1：第 1 题\n回答：是\n\n问题 2：第 2 题\n回答：否")
    expect(refsInCard()).toEqual([q1, q2])
    expect(records().map((r) => [r.id, r.answered, r.held, r.ts])).toEqual([[q1, "是", undefined, ASKED_AT], [q2, "否", undefined, ASKED_AT]])
  })

  it("用户打字顺带带走：已选的留在原位（去掉等待标记）、没选的就地标成已关闭", () => {
    chat.streamCard(SESSION, "ensure", [reply("等你选")], {})
    const [q1, q2] = [ask(1), ask(2)]
    chat.streamCard(SESSION, "finish", [reply("等你选")], {})
    rounds.end(SESSION)
    chat.answerQuestion(SESSION, q1, "是")
    vi.setSystemTime(ANSWERED_AT)

    expect(chat.closeEndedQuestions(SESSION, "问题已关闭")).toBeDefined()
    expect(refsInCard()).toEqual([q1, q2])
    expect(records().map((r) => [r.id, r.answered, r.held, r.closedNote, r.ts])).toEqual([
      [q1, "是", undefined, undefined, ASKED_AT],
      [q2, undefined, undefined, "问题已关闭", ASKED_AT],
    ])
  })
})
