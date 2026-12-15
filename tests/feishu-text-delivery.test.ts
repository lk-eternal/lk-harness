import { describe, expect, it } from "vitest"
import { planFeishuTextDelivery } from "../src/shared/feishu-text-delivery.js"
import { LarkSender } from "../src/shared/lark-core.js"

/**
 * 含真实 @ 的正文单独发一条文本消息（被 @ 的机器人才收得到事件和正文），其余并进流式卡。
 * 起因：连续对话里 AI 用发回复工具 @ 另一个机器人，正文并进了回合开头就建好的卡，对方机器人什么也没收到。
 */
describe("planFeishuTextDelivery", () => {
  it("含真实 @ 标签：单独发文本消息（@ 机器人、@ 人都一样）", () => {
    expect(planFeishuTextDelivery('<at user_id="ou_bot">盘古-开天</at> 麻烦帮我造几个学员')).toBe("standalone-message")
    expect(planFeishuTextDelivery('结论如下。\n\n请 <at user_id="ou_x">小王</at> 确认')).toBe("standalone-message")
  })

  it("没有 @：照旧并进流式卡", () => {
    expect(planFeishuTextDelivery("已处理")).toBe("merge-into-card")
    expect(planFeishuTextDelivery("")).toBe("merge-into-card")
  })

  it("代码块、行内代码里的 at 语法只是示例，不算 @：并进卡", () => {
    expect(planFeishuTextDelivery('用法：`<at user_id="ou_x">名字</at>`')).toBe("merge-into-card")
    expect(planFeishuTextDelivery('示例：\n```\n<at user_id="ou_x">名字</at>\n```')).toBe("merge-into-card")
  })

  it("卡内语法 <at id=…> 不是真实 @ 标签：并进卡（那是卡片自己的显示语法）", () => {
    expect(planFeishuTextDelivery("<at id=ou_x>名字</at> 你好")).toBe("merge-into-card")
  })

  it("和 LarkSender 的判断一致：判为独立消息的，formatForSend 一定发 text 消息（真实 mention）", () => {
    const text = '<at user_id="ou_bot">盘古-开天</at> 请看'
    expect(planFeishuTextDelivery(text)).toBe("standalone-message")
    const sender = Object.create(LarkSender.prototype) as { formatForSend: (t: string) => { msgType: string; content: string } }
    const out = (sender as any).formatForSend.call({ messagePrefix: "" }, text)
    expect(out.msgType).toBe("text")
    expect(JSON.parse(out.content).text).toContain('<at user_id="ou_bot">盘古-开天</at>')
  })
})
