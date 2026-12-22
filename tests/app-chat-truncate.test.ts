import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AppChat } from "../src/app-channel"
import type { AppChatEvent } from "../src/shared/app-chat-types"

const SESSION = "app_ch|app::D:\\ws\\a"

let dir: string
let events: AppChatEvent[]
let chat: AppChat

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-chat-truncate-"))
  events = []
  chat = new AppChat(dir, (e) => events.push(e))
})

afterEach(() => {
  chat.flush()
  fs.rmSync(dir, { recursive: true, force: true })
})

const todosSeg = (content: string) => [{ type: "todos", items: [{ content, status: "in_progress" }] }]

/** 走一轮真卡片：ensure 建卡 → 可选地在回合内发文件 → finish 收口，返回卡 id */
function finishedTurn(reply: string, extraSegs: unknown[] = [], inlineFile = false): string {
  const created = chat.streamCard(SESSION, "ensure", [{ type: "reply", text: reply }], {})
  if (inlineFile) chat.addFile(SESSION, "D:\\note.txt", true)
  const done = chat.streamCard(SESSION, "finish", [{ type: "reply", text: reply }, ...extraSegs], {})
  return done.cardId ?? created.cardId!
}

function seedTwoPairs() {
  chat.addUser(SESSION, "u1", "第一问")
  const a1 = finishedTurn("第一答", todosSeg("旧清单"))
  chat.addUser(SESSION, "u2", "第二问")
  const a2 = finishedTurn("第二答", todosSeg("新清单"), true)
  return { a1, a2 }
}

const kinds = () => chat.list(SESSION).map((i) => `${i.kind}:${i.id}`)

describe("planTruncate 的会话级闸", () => {
  it("有活卡（回合进行中）：拒绝", () => {
    chat.addUser(SESSION, "u1", "问")
    chat.streamCard(SESSION, "ensure", [{ type: "reply", text: "答中" }], {})
    expect(chat.planTruncate(SESSION, "u1", "delete")).toMatchObject({ ok: false, error: expect.stringContaining("正在处理") })
  })

  it("暂存区还有排队消息：拒绝", () => {
    chat.addUser(SESSION, "u1", "问")
    chat.addUser(SESSION, "u2", "排队", undefined, true)
    expect(chat.planTruncate(SESSION, "u1", "delete")).toMatchObject({ ok: false, error: expect.stringContaining("暂存区") })
  })
})

describe("truncateFrom：按计划截断", () => {
  it("重新回答带图的提问：要重发的原图留着，同一次截掉的别的图照常回收", () => {
    const paste = (name: string) => {
      const p = path.join(dir, name)
      fs.writeFileSync(p, "png")
      return chat.adoptImages(SESSION, [p])[0]
    }
    const asked = paste("asked.png")
    const later = paste("later.png")
    chat.addUser(SESSION, "u1", "", [asked])
    const a1 = finishedTurn("答")
    chat.addUser(SESSION, "u2", "再问", [later])
    const plan = chat.planTruncate(SESSION, a1, "regen")
    expect(plan.ok).toBe(true)
    if (!plan.ok) return

    chat.truncateFrom(SESSION, plan.plan.cutIndex, plan.plan.orphanIds, plan.plan.trigger?.images)

    expect(chat.list(SESSION)).toEqual([])
    expect(fs.existsSync(asked)).toBe(true)
    expect(fs.existsSync(later)).toBe(false)
  })

  it("删尾部含回合内联的文件记录，界面收到逐条 remove 事件，落盘后重启还在", () => {
    const { a2 } = seedTwoPairs()
    const plan = chat.planTruncate(SESSION, a2, "regen")
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    expect(plan.plan.trigger).toEqual({ text: "第二问" })

    events.length = 0
    const removed = chat.truncateFrom(SESSION, plan.plan.cutIndex, plan.plan.orphanIds)
    // u2、a2 卡、卡里引用的文件记录，一共 3 条
    expect(removed).toHaveLength(3)
    expect(chat.list(SESSION).map((i) => i.id)).toEqual(["u1", expect.any(String)])
    const removedEvents = events.filter((e) => e.type === "remove").map((e) => (e.type === "remove" ? e.itemId : ""))
    expect(removedEvents.sort()).toEqual([...removed].sort())

    chat.flush()
    const reloaded = new AppChat(dir, () => {})
    expect(reloaded.list(SESSION).map((i) => i.id)).toEqual(chat.list(SESSION).map((i) => i.id))
    reloaded.flush()
  })

  it("截掉的回合带任务清单时，保留区最近那份清单一并去掉（不复活成当前清单）", () => {
    seedTwoPairs()
    const plan = chat.planTruncate(SESSION, "u2", "delete")
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    chat.truncateFrom(SESSION, plan.plan.cutIndex, plan.plan.orphanIds)
    const kept = chat.list(SESSION)
    const todosLeft = kept.flatMap((i) => (i.kind === "assistant" ? i.segments.filter((s) => s.type === "todos") : []))
    expect(todosLeft).toEqual([])
  })

  it("截掉的部分没有任务清单时，保留区的清单不动", () => {
    chat.addUser(SESSION, "u1", "问")
    finishedTurn("答", todosSeg("保留我"))
    chat.addUser(SESSION, "u2", "再问")
    finishedTurn("再答")
    const plan = chat.planTruncate(SESSION, "u2", "delete")
    expect(plan.ok).toBe(true)
    if (!plan.ok) return
    chat.truncateFrom(SESSION, plan.plan.cutIndex, plan.plan.orphanIds)
    const kept = chat.list(SESSION)
    const todosLeft = kept.flatMap((i) => (i.kind === "assistant" ? i.segments.filter((s) => s.type === "todos") : []))
    expect(todosLeft).toHaveLength(1)
  })

  it("有活卡时 truncateFrom 抛错且不删任何东西", () => {
    seedTwoPairs()
    const before = kinds()
    chat.streamCard(SESSION, "ensure", [{ type: "reply", text: "新一轮" }], {})
    expect(() => chat.truncateFrom(SESSION, 0, [])).toThrow()
    // 只多了新回合的活卡，原有记录一条没少
    expect(kinds().filter((k) => !k.startsWith("assistant:"))).toEqual(before.filter((k) => !k.startsWith("assistant:")))
    expect(chat.list(SESSION).length).toBe(before.length + 1)
  })
})

describe("点选答案引出的回复点「重新回答」", () => {
  /** 打字提问 → 回复里出一道题 → 回合结束后点选，答案作为新消息交出 → 再回一轮 */
  function seedAnswered() {
    chat.addUser(SESSION, "u1", "第一问")
    finishedTurn("先问你一下")
    const q = chat.addQuestion(SESSION, "选哪个", ["A", "B"])
    expect(chat.answerQuestion(SESSION, q, "A")).toMatchObject({ ok: true, deliver: expect.any(String) })
    const record = chat.list(SESSION).find((i) => i.kind === "question")!
    const reply = finishedTurn("按 A 做完了")
    return { record, reply }
  }

  it("提问、上一条回复和问题记录都保留，只删这条回复并重交答案", () => {
    const { record, reply } = seedAnswered()
    const planned = chat.planTruncate(SESSION, reply, "regen")
    if (!planned.ok) throw new Error(planned.error)

    expect(planned.plan.removedCount).toBe(1)
    expect(planned.plan.trigger).toEqual({ text: "问题 1：选哪个\n回答：A", answerAnchorId: record.id })
    // 答案随重发进上下文，历史里不能再带一遍
    expect(planned.plan.retainedTurns.map((t) => t.text)).toEqual(["第一问", "先问你一下"])
  })

  it("删除这条回复仍只删它自己，答案进历史", () => {
    const { reply } = seedAnswered()
    const planned = chat.planTruncate(SESSION, reply, "delete")
    if (!planned.ok) throw new Error(planned.error)

    expect(planned.plan.removedCount).toBe(1)
    expect(planned.plan.retainedTurns.at(-1)?.text).toBe("问：选哪个\n答：A")
  })
})
