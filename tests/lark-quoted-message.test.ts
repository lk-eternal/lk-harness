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

describe("fetchQuotedMessage：被引用消息里的 @ 不再丢", () => {
  const SELF = "ou_self"
  const mentionsItem = (mentions: unknown[], text = "@_user_1 你让 @_user_2 给你造吧") => ({
    msg_type: "text",
    body: { content: JSON.stringify({ text }) },
    sender: { sender_type: "user", sender_id: { open_id: "ou_q" } },
    mentions,
  })
  const mentions = [
    { key: "@_user_1", id: SELF, id_type: "open_id", name: "安若流年" },
    { key: "@_user_2", id: "ou_pangu", id_type: "open_id", name: "盘古-开天" },
  ]

  it("文本引用：用消息自带的 mentions 还原，@ 自己标「你自己」，别人带 open_id（之前整段删掉，只剩「你让给你造吧」）", async () => {
    const quoted = await senderWith(mentionsItem(mentions)).fetchQuotedMessage("om_q", SELF)
    expect(quoted?.text).toBe("@安若流年(你自己) 你让 @盘古-开天(open_id=ou_pangu) 给你造吧")
  })

  it("不知道自己是谁（没传 selfOpenId）：@ 自己当普通人写成名字 + open_id", async () => {
    const quoted = await senderWith(mentionsItem(mentions)).fetchQuotedMessage("om_q")
    expect(quoted?.text).toBe("@安若流年(open_id=ou_self) 你让 @盘古-开天(open_id=ou_pangu) 给你造吧")
  })

  it("接口没返回 mentions：占位符照旧清掉，不留 @_user_N", async () => {
    const quoted = await senderWith(mentionsItem([])).fetchQuotedMessage("om_q", SELF)
    expect(quoted?.text).toBe("你让 给你造吧")
  })

  it("引用的是其他机器人的卡片：<at id=…></at> 对到 mentions，不留空标签", async () => {
    const card = {
      msg_type: "interactive",
      body: { content: JSON.stringify({ schema: "2.0", body: { elements: [{ tag: "markdown", content: "<at id=ou_foreign></at> 请补充信息" }] } }) },
      sender: { sender_type: "app", sender_id: { open_id: "ou_pangu" } },
      mentions: [{ key: "@_user_1", id: SELF, id_type: "open_id", name: "安若流年" }],
    }
    const quoted = await senderWith(card).fetchQuotedMessage("om_q", SELF)
    expect(quoted?.text).toBe("@安若流年(你自己) 请补充信息")
  })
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
