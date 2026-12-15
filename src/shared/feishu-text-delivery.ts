/**
 * 飞书里 AI 发出的一段文字（发回复 / 出站正文）怎么送出去：并进当前回合的流式卡，还是单独发一条文本消息。
 *
 * 含真实 @ 标签（`<at user_id="ou_xxx">名字</at>`，代码块里的不算）的必须单独发一条文本消息：
 * - 飞书只在「创建一条消息」时才给被 @ 的人 / 机器人推事件。回合卡在回合开头就建好了，之后只是更新卡片内容，
 *   更新不产生新消息，卡里的 @ 对机器人不会触发任何事件，被 @ 的机器人什么也收不到。
 * - 就算机器人收到了卡片消息，也读不到卡里的字（飞书给它的是「请升级到最新版本客户端，以查看内容」）。
 * 单独发的文本消息，正文随消息一起到，被 @ 的机器人 / 人都能收到。
 *
 * 其余文字照旧并进流式卡。没有会话的发送、独立定时任务本来就不并卡，不在这里管。
 */

import { LarkSender } from "./lark-core.js"

export type FeishuTextDelivery = "merge-into-card" | "standalone-message"

export function planFeishuTextDelivery(text: string): FeishuTextDelivery {
  return LarkSender.containsAtTag(text) ? "standalone-message" : "merge-into-card"
}
