/** 引用消息：拉被引用消息时带上它的发送时间（飞书返回毫秒时间戳字符串） */
import { describe, expect, it, vi } from "vitest"
import { LarkSender } from "../src/shared/lark-core"

function senderWith(item: Record<string, unknown>) {
  const get = vi.fn(async () => ({ data: { items: [item] } }))
  return new LarkSender({ client: { im: { message: { get } } } as never, chatId: "oc_main", messagePrefix: "", log: () => {} })
}

const textItem = (extra: Record<string, unknown> = {}) => ({
  msg_type: "text",
  body: { content: JSON.stringify({ text: "方案 B" }) },
  sender: { sender_type: "user", sender_id: { open_id: "ou_q" } },
  ...extra,
})

describe("fetchQuotedMessage：被引用消息的发送时间", () => {
  it("create_time 是毫秒时间戳字符串：转成数字带在 at 上", async () => {
    const quoted = await senderWith(textItem({ create_time: "1795831511000" })).fetchQuotedMessage("om_q")
    expect(quoted).toEqual({ message_id: "om_q", sender_type: "user", sender_open_id: "ou_q", at: 1795831511000, text: "方案 B" })
  })

  it.each([[undefined], [""], ["abc"], ["0"]])("create_time 是 %j：没有 at，其余照常", async (createTime) => {
    const quoted = await senderWith(textItem({ create_time: createTime })).fetchQuotedMessage("om_q")
    expect(quoted).toEqual({ message_id: "om_q", sender_type: "user", sender_open_id: "ou_q", text: "方案 B" })
  })
})
