import { dropSessionMessages, type DropSessionMessagesDeps } from "./reset-session"

/**
 * 用户主动叫停一个会话（/x、/c stop、会话列表的「停止」）：先丢消息，再停 Agent，最后结束这一轮。
 *
 * 队列对「已投递给 Agent、还没确认处理完」的消息（processing）是至少一次投递：Agent 掉线后，
 * 调度器看到它们还在就会拉起新 Agent 重投。叫停不是掉线；不丢的话，旧 Agent 一退出，
 * 调度器马上把正在做的那条重投给新 Agent，用户刚叫停的活又被重做一遍（原因同 reset-session.ts）。
 *
 * - 先丢再停：旧 Agent 一退出调度器就会看队列，停完再丢来不及。
 * - 默认只丢已投递的：还在排队、没投递的留着，停止之后由调度器拉起新 Agent 处理。
 * - clearQueue：连还在排队的也一起清（/x -c、桌面端对话页的停止）。
 * - 停完再结束这一轮：被叫停的 Agent 不会再挂 poll，没人确认这一轮，卡上没答的题就一直「等 AI 说完」，点了的答案永远交不出去。
 *   结束放在停之后：先结束的话，选完的答案会在旧 Agent 还没退出时就入队。
 *
 * 切模型、恢复默认、访客限制变更这类「停掉再按新配置接着做」的停止不走这里：它们就是要让新 Agent 把消息接着做。
 */

export interface StopSessionDeps extends DropSessionMessagesDeps {
  stopAgent(sessionKey: string): Promise<void>
  /** 通知 daemon 这一轮被叫停：问题轮次结束，选完的答案此时交出。daemon 不可达返回 false */
  endTurn(sessionKey: string): Promise<boolean>
}

export interface StopSessionResult {
  /** 丢掉了几条队列消息 */
  dropped: number
}

export async function stopSessionFlow(
  sessionKey: string,
  deps: StopSessionDeps,
  opts: { clearQueue?: boolean } = {},
): Promise<StopSessionResult> {
  const dropped = await dropSessionMessages(sessionKey, deps, opts.clearQueue ? "all" : "delivered")
  if (dropped > 0) {
    deps.log("INFO", `[${sessionKey}] 叫停：丢弃 ${dropped} 条消息${opts.clearQueue ? "（含排队中的）" : "（已投递给 Agent，不再重投）"}`)
  }
  await deps.stopAgent(sessionKey)
  if (!await deps.endTurn(sessionKey)) {
    deps.log("WARN", `[${sessionKey}] 叫停后没能通知 daemon 结束这一轮，卡上没答的题要等下一轮结束才能交出答案`)
  }
  return { dropped }
}
