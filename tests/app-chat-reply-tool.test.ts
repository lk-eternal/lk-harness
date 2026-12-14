/**
 * 应用内对话 × 连续对话的「发回复」工具：回合正常收口时，这一轮用工具回复过，回合卡只留工具发的内容，
 * Agent 自己流出来的正文不再留（思考、工具过程、问题、图片、文件照留）；没用过工具、或回合被打断，照旧全留。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AppChat } from "../src/app-channel"
import {
  hasReplyToolBlock,
  overlayInlineBlocks,
  type AppChatAssistantItem,
  type AppChatInlineBlock,
  type AppChatSegment,
} from "../src/shared/app-chat-types"

const SESSION = "app_ch|app::D:\\ws\\reply-tool"
const ROUND = "r1"

let dir: string
let chat: AppChat

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-chat-reply-tool-"))
  chat = new AppChat(dir, () => {})
})

afterEach(() => {
  chat.flush()
  fs.rmSync(dir, { recursive: true, force: true })
})

const reply = (text: string): AppChatSegment => ({ type: "reply", text })
const toolReply = (text: string): AppChatSegment => ({ type: "reply", text, viaTool: true })
const tools = (name: string): AppChatSegment => ({ type: "tools", tools: [{ name, status: "done" }] })
const thinking = (text: string): AppChatSegment => ({ type: "thinking", text })
const ref = (itemId: string): AppChatSegment => ({ type: "item", itemId })

const card = (): AppChatAssistantItem => {
  const hit = chat.list(SESSION).filter((i): i is AppChatAssistantItem => i.kind === "assistant").at(-1)
  if (!hit) throw new Error("no assistant card")
  return hit
}

describe("overlayInlineBlocks：dropStreamedReplies 去掉流式输出里的正文，内联块仍在原来的相对位置", () => {
  const streamed = [tools("a"), reply("x"), tools("b"), reply("y")]

  it("正文去掉，其余段落照留；内联块按留下的段数重新定位", () => {
    const blocks: AppChatInlineBlock[] = [
      { insertAt: 2, segment: toolReply("结论") }, // 挂在 tools a、正文 x 之后、tools b 之前
      { insertAt: 4, segment: ref("q1") }, // 挂在末尾
    ]
    const out = overlayInlineBlocks(streamed, blocks, { dropStreamedReplies: true })
    expect(out).toEqual([tools("a"), toolReply("结论"), tools("b"), ref("q1")])
  })

  it("内联块自己的回复（不管是不是工具发的）不会被当成流式输出去掉", () => {
    const out = overlayInlineBlocks(streamed, [{ insertAt: 1, segment: reply("别人发的") }, { insertAt: 3, segment: toolReply("结论") }], { dropStreamedReplies: true })
    expect(out).toEqual([tools("a"), reply("别人发的"), tools("b"), toolReply("结论")])
  })

  it("位置超出段数时排到末尾；同一位置的多块保持到达顺序", () => {
    const out = overlayInlineBlocks(streamed, [
      { insertAt: 9, segment: toolReply("后") },
      { insertAt: 1, segment: toolReply("先说") },
      { insertAt: 1, segment: toolReply("再说") },
    ], { dropStreamedReplies: true })
    expect(out).toEqual([tools("a"), toolReply("先说"), toolReply("再说"), tools("b"), toolReply("后")])
  })

  it("不带这个选项：和原来完全一样，正文都在", () => {
    const out = overlayInlineBlocks(streamed, [{ insertAt: 2, segment: toolReply("结论") }])
    expect(out).toEqual([tools("a"), reply("x"), toolReply("结论"), tools("b"), reply("y")])
  })

  it("hasReplyToolBlock：只认工具发的回复", () => {
    expect(hasReplyToolBlock([{ insertAt: 0, segment: toolReply("a") }])).toBe(true)
    expect(hasReplyToolBlock([{ insertAt: 0, segment: reply("a") }, { insertAt: 0, segment: ref("q") }])).toBe(false)
    expect(hasReplyToolBlock([])).toBe(false)
  })
})

describe("回合卡：用工具回复过的回合，正常收口只留工具发的内容", () => {
  it("进行中两样都能看到，收口后 Agent 自己的正文去掉，思考和工具过程留着", () => {
    chat.streamCard(SESSION, "ensure", [thinking("想一想"), reply("收到，开始处理")], {})
    chat.addText(SESSION, "结论：已处理", true, true)
    expect(card().segments).toEqual([thinking("想一想"), reply("收到，开始处理"), toolReply("结论：已处理")])

    chat.streamCard(SESSION, "update", [thinking("想一想"), reply("收到，开始处理"), tools("读文件"), reply("回复之后又说了一句")], {})
    expect(card().segments).toEqual([thinking("想一想"), reply("收到，开始处理"), toolReply("结论：已处理"), tools("读文件"), reply("回复之后又说了一句")])

    const r = chat.streamCard(SESSION, "finish", [thinking("想一想"), reply("收到，开始处理"), tools("读文件"), reply("回复之后又说了一句")], {})
    expect(card().segments).toEqual([thinking("想一想"), toolReply("结论：已处理"), tools("读文件")])
    expect(card().finished).toBe(true)
    expect(r.hasReply).toBe(true)
  })

  it("分几次发：每次一段，按发出时的位置都留", () => {
    chat.streamCard(SESSION, "ensure", [tools("a")], {})
    chat.addText(SESSION, "先说结论", true, true)
    chat.streamCard(SESSION, "update", [tools("a"), reply("中间的话"), tools("b")], {})
    chat.addText(SESSION, "再补一句", true, true)

    chat.streamCard(SESSION, "finish", [tools("a"), reply("中间的话"), tools("b"), reply("尾巴")], {})
    expect(card().segments).toEqual([tools("a"), toolReply("先说结论"), tools("b"), toolReply("再补一句")])
  })

  it("问题、图片、文件的引用留在原位，只去掉正文", () => {
    chat.streamCard(SESSION, "ensure", [tools("a")], {})
    const q = chat.addQuestion(SESSION, "选哪个？", ["A", "B"], false, ROUND, 1)
    chat.streamCard(SESSION, "update", [tools("a"), reply("等你选")], {})
    chat.addText(SESSION, "结论", true, true)

    chat.streamCard(SESSION, "finish", [tools("a"), reply("等你选"), reply("收尾")], {})
    expect(card().segments).toEqual([tools("a"), ref(q), toolReply("结论")])
  })

  it("被打断的收口：Agent 流出来的正文全部保留", () => {
    chat.streamCard(SESSION, "ensure", [reply("收到")], {})
    chat.addText(SESSION, "结论", true, true)

    chat.streamCard(SESSION, "finish", [reply("收到"), tools("a"), reply("没说完")], { interrupted: true })
    expect(card().segments).toEqual([reply("收到"), toolReply("结论"), tools("a"), reply("没说完")])
    expect(card().interrupted).toBe(true)
  })

  it("没调工具（兜底）：Agent 的正文照常显示", () => {
    chat.streamCard(SESSION, "ensure", [tools("a")], {})
    chat.streamCard(SESSION, "finish", [tools("a"), reply("这是结论")], {})
    expect(card().segments).toEqual([tools("a"), reply("这是结论")])
  })

  it("别的来源回合中发的文字（不是发回复工具）：不触发，Agent 的正文照留", () => {
    chat.streamCard(SESSION, "ensure", [tools("a")], {})
    chat.addText(SESSION, "系统通知一句", true)
    chat.streamCard(SESSION, "finish", [tools("a"), reply("这是结论")], {})
    expect(card().segments).toEqual([tools("a"), reply("系统通知一句"), reply("这是结论")])
  })

  it("没有回合卡时工具发的回复：落成独立文本记录，用户照样收到", () => {
    chat.addText(SESSION, "没人在干活", true, true)
    expect(chat.list(SESSION).filter((i) => i.kind === "text").map((i) => (i as { text: string }).text)).toEqual(["没人在干活"])
  })

  it("下一回合是新卡：不继承上一回合的工具回复标记", () => {
    chat.streamCard(SESSION, "ensure", [tools("a")], {})
    chat.addText(SESSION, "第一轮结论", true, true)
    chat.streamCard(SESSION, "finish", [tools("a"), reply("第一轮的话")], {})

    chat.streamCard(SESSION, "ensure", [tools("b")], {})
    chat.streamCard(SESSION, "finish", [tools("b"), reply("第二轮的话，没调工具")], {})
    expect(card().segments).toEqual([tools("b"), reply("第二轮的话，没调工具")])
  })
})
