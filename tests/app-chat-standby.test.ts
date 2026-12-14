import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AppChat } from "../src/app-channel"
import type { AppChatAssistantItem, AppChatEvent } from "../src/shared/app-chat-types"

/**
 * 单次请求连续对话里，回合卡收口时 run 还活着：卡上标 standby（页脚写「保活中」）。
 * 下一轮开始或 run 结束时由 clearStandby 撤掉；重启后一律清掉。
 */
const SESSION = "app_ch|app::D:\\ws\\a"
const OTHER = "app_ch|app::D:\\ws\\b"

let dir: string
let events: AppChatEvent[]
let chat: AppChat

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-chat-standby-"))
  events = []
  chat = new AppChat(dir, (e) => events.push(e))
})

afterEach(() => {
  chat.flush()
  fs.rmSync(dir, { recursive: true, force: true })
})

const cardsOf = (c: AppChat, sessionKey = SESSION): AppChatAssistantItem[] =>
  c.list(sessionKey).filter((i): i is AppChatAssistantItem => i.kind === "assistant")

const turn = (sessionKey: string, opts: { standby?: boolean; interrupted?: boolean } = {}) => {
  chat.streamCard(sessionKey, "ensure", [{ type: "reply", text: "回复" }], {})
  chat.streamCard(sessionKey, "finish", [{ type: "reply", text: "回复" }], opts)
}

describe("收口时 run 还活着：卡标保活中", () => {
  it("finish 带 standby：这张卡标保活中", () => {
    turn(SESSION, { standby: true })
    expect(cardsOf(chat)[0].standby).toBe(true)
  })

  it("finish 没带 standby（一轮一个 run、run 自己结束的收口）：不标", () => {
    turn(SESSION)
    expect(cardsOf(chat)[0].standby).toBeUndefined()
  })

  it("被中断的回合不标，即使带了 standby", () => {
    turn(SESSION, { standby: true, interrupted: true })
    expect(cardsOf(chat)[0].standby).toBeUndefined()
    expect(cardsOf(chat)[0].interrupted).toBe(true)
  })
})

describe("clearStandby：run 不再等下一条了", () => {
  it("撤掉标记，卡的其它内容不动，并通知界面刷新这一条", () => {
    turn(SESSION, { standby: true })
    const before = cardsOf(chat)[0]
    events.length = 0

    chat.clearStandby(SESSION)

    const after = cardsOf(chat)[0]
    expect(after.standby).toBeUndefined()
    expect(after.finished).toBe(true)
    expect(after.segments).toEqual(before.segments)
    expect(after.finishedAt).toBe(before.finishedAt)
    expect(events.filter((e) => e.type === "item")).toHaveLength(1)
  })

  it("没有标着保活中的卡：什么都不发生，不重复通知界面", () => {
    turn(SESSION)
    events.length = 0

    chat.clearStandby(SESSION)

    expect(events).toHaveLength(0)
  })

  it("只管这个会话，别的会话的保活中不受影响", () => {
    turn(SESSION, { standby: true })
    turn(OTHER, { standby: true })

    chat.clearStandby(SESSION)

    expect(cardsOf(chat, SESSION)[0].standby).toBeUndefined()
    expect(cardsOf(chat, OTHER)[0].standby).toBe(true)
  })
})

describe("重启", () => {
  it("落盘的保活中不会带到下一次启动：应用重启后没有 run 在等", () => {
    turn(SESSION, { standby: true })
    chat.flush()

    const restarted = new AppChat(dir, () => undefined)

    const card = cardsOf(restarted)[0]
    expect(card.finished).toBe(true)
    expect(card.standby).toBeUndefined()
  })
})
