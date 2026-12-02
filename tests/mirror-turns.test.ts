import { describe, expect, it } from "vitest"
import { mirrorUserTurns } from "../electron/mirror-turns.js"

describe("mirrorUserTurns", () => {
  it("原文、发送时间、发送者、引用都带上", () => {
    const quote = { message_id: "om_q", sender_type: "user", text: "旧消息" }
    expect(
      mirrorUserTurns([
        { text: "你好", messageId: "om_1", timestamp: 1_700_000_000_000, meta: { senderOpenId: "ou_a", senderName: "李安", quoted_message: quote } },
      ]),
    ).toEqual([
      { role: "user", text: "你好", at: 1_700_000_000_000, sender_open_id: "ou_a", sender_name: "李安", quoted_message: quote },
    ])
  })

  it("只有正文的消息：只记正文，没有的字段不出现", () => {
    expect(mirrorUserTurns([{ text: "只有正文", messageId: "m1" }])).toEqual([{ role: "user", text: "只有正文" }])
  })

  it("一批多条：逐条一个用户轮，顺序不变", () => {
    const turns = mirrorUserTurns([
      { text: "一", meta: { senderName: "李安" } },
      { text: "二", meta: { senderName: "陈禄江" } },
    ])
    expect(turns.map((t) => [t.text, t.sender_name])).toEqual([["一", "李安"], ["二", "陈禄江"]])
  })
})
