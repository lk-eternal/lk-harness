import { describe, it, expect, beforeEach, afterEach } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"
import * as os from "node:os"
import { LarkSender } from "../src/shared/lark-core.js"
import {
  initCarryoverStore,
  resetCarryoverStoreForTests,
  appendMirrorTurns,
  readMirrorTurns,
} from "../electron/carryover.js"
import { assembleTurnPrompt } from "../electron/prompt-assembler.js"

describe("引用卡片表格：发卡方真形态", () => {
  it("columns + 对象行 + 数组 cell 全量铺开", () => {
    const content = JSON.stringify({
      schema: "2.0",
      header: { title: { content: "Daily Slow SQL Report" } },
      body: {
        elements: [
          { tag: "markdown", content: "**Max Top 10**" },
          {
            tag: "table",
            columns: [
              { name: "trace_id", display_name: "trace_id" },
              { name: "db", display_name: "db" },
              { name: "avg_ms", display_name: "avg_ms" },
            ],
            rows: [
              { trace_id: "abc123", db: "scheduling", avg_ms: 812 },
              { trace_id: [{ text: "def456", color: "red" }], db: "scheduling", avg_ms: 640 },
            ],
          },
        ],
      },
    })
    const r = LarkSender.parseMessageContent("om_1", "interactive", content)
    expect(r.text).toContain("Daily Slow SQL Report")
    expect(r.text).toContain("**Max Top 10**")
    expect(r.text).toContain("trace_id | db | avg_ms")
    expect(r.text).toContain("abc123 | scheduling | 812")
    expect(r.text).toContain("def456 | scheduling | 640")
  })

  it("旧形态 header.titles + 数组行仍兼容", () => {
    const content = JSON.stringify({
      elements: [
        {
          tag: "table",
          header: { titles: [{ content: "a" }, { content: "b" }] },
          rows: [[{ content: "1" }, { content: "2" }]],
        },
      ],
    })
    const r = LarkSender.parseMessageContent("om_2", "interactive", content)
    expect(r.text).toContain("a | b")
    expect(r.text).toContain("1 | 2")
  })
})

describe("发送方归一：bot 不再判成 user", () => {
  it("app→bot", () => {
    expect(LarkSender.normalizeSender({ sender_type: "app", sender_id: { open_id: "ou_x" } }))
      .toEqual({ senderType: "bot", senderOpenId: "ou_x" })
  })
  it("缺字段但有 app_id 即 bot", () => {
    expect(LarkSender.normalizeSender({ sender_id: { app_id: "cli_x" } }))
      .toEqual({ senderType: "bot", senderOpenId: "cli_x" })
  })
  it("user 保持 user", () => {
    expect(LarkSender.normalizeSender({ sender_type: "user", sender_id: { open_id: "ou_u" } }))
      .toEqual({ senderType: "user", senderOpenId: "ou_u" })
  })
  it("open_bot_id 回落", () => {
    expect(LarkSender.normalizeSender({ sender_type: "app", sender_id: {}, open_bot_id: "ou_bot" }))
      .toEqual({ senderType: "bot", senderOpenId: "ou_bot" })
  })
})

describe("投递与镜像带引用", () => {
  let dataDir: string
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-quoted-"))
    initCarryoverStore(dataDir)
  })
  afterEach(() => {
    resetCarryoverStoreForTests()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })

  it("internal_ 队列 id 不写入 message 标签的 id", () => {
    const out = assembleTurnPrompt(
      [{ text: "任务正文", messageId: "internal_enqueue_1", meta: { senderType: "user", senderOpenId: "ou_u" } }],
      { meta: { chatType: "p2p" } },
    )
    expect(out).toContain('<message from="user" sender="ou_u">\n任务正文\n</message>')
    expect(out).not.toContain("internal_enqueue_1")
  })

  it("引用放在 message 标签里、正文之前，带被引用消息的 id、发送者类型、发送者标识", () => {
    const out = assembleTurnPrompt(
      [{
        text: "帮忙分析一下排课的慢sql",
        messageId: "om_new",
        meta: {
          senderType: "user",
          senderOpenId: "ou_u",
          quoted_message: { message_id: "om_q", sender_type: "bot", sender_open_id: "ou_bot", text: "慢sql表" },
        },
      }],
      { sessionKey: "sk" },
    )
    expect(out).toContain(
      '<message id="om_new" from="user" sender="ou_u">\n'
      + '<quote id="om_q" from="bot" sender="ou_bot">\n慢sql表\n</quote>\n'
      + "帮忙分析一下排课的慢sql\n"
      + "</message>",
    )
  })

  it("发送者和被引用者的姓名带在 message、quote 标签上；没有姓名就没有这一项", () => {
    const out = assembleTurnPrompt(
      [
        {
          text: "按你推荐的来",
          messageId: "om_a",
          meta: {
            senderType: "user",
            senderOpenId: "ou_a",
            senderName: "陈禄江",
            quoted_message: { message_id: "om_q", sender_type: "user", sender_open_id: "ou_q", sender_name: "李安", text: "方案 B" },
          },
        },
        { text: "好的", messageId: "om_b", meta: { senderType: "user", senderOpenId: "ou_b" } },
      ],
      { sessionKey: "sk" },
    )
    expect(out).toContain('<message id="om_a" from="user" sender="ou_a" name="陈禄江">\n<quote id="om_q" from="user" sender="ou_q" name="李安">')
    expect(out).toContain('<message id="om_b" from="user" sender="ou_b">\n好的\n</message>')
  })

  it("话题 ID 带在 message 标签上，被引用消息的发送时间带在 quote 标签上", () => {
    const out = assembleTurnPrompt(
      [{
        text: "按这个来",
        messageId: "om_a",
        meta: {
          senderType: "user",
          senderOpenId: "ou_a",
          threadId: "omt_1",
          quoted_message: { message_id: "om_q", sender_type: "user", sender_open_id: "ou_q", at: new Date(2026, 10, 25, 10, 5, 11).getTime(), text: "方案 B" },
        },
      }],
      { sessionKey: "sk" },
    )
    expect(out).toContain('<message id="om_a" from="user" sender="ou_a" thread="omt_1">\n<quote id="om_q" at="2026-11-25 10:05:11" from="user" sender="ou_q">')
  })

  it("mirror 往返保留引用", () => {
    appendMirrorTurns("sk", [
      {
        role: "user",
        text: "结合昨天那批一起看",
        quoted_message: { message_id: "om_q", sender_type: "bot", text: "旧表" },
      },
    ])
    expect(readMirrorTurns("sk")).toEqual([
      {
        role: "user",
        text: "结合昨天那批一起看",
        quoted_message: { message_id: "om_q", sender_type: "bot", text: "旧表" },
      },
    ])
  })
})
