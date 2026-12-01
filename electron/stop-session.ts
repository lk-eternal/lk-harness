import { dropSessionMessages, type DropSessionMessagesDeps } from "./reset-session"

/**
 * 用户主动叫停一个会话（/x、/c stop、会话列表的「停止」）：先丢消息，再停 Agent。
 *
 * 队列对「已投递给 Agent、还没确认处理完」的消息（processing）是至少一次投递：Agent 掉线后，
 * 调度器看到它们还在就会拉起新 Agent 重投。叫停不是掉线；不丢的话，旧 Agent 一退出，
 * 调度器马上把正在做的那条重投给新 Agent，用户刚叫停的活又被重做一遍（原因同 reset-session.ts）。
 *
 * - 先丢再停：旧 Agent 一退出调度器就会看队列，停完再丢来不及。
 * - 默认只丢已投递的：还在排队、没投递的留着，停止之后由调度器拉起新 Agent 处理。
 * - clearQueue：连还在排队的也一起清（/x -c、桌面端对话页的停止）。
 *
 * 切模型、恢复默认、访客限制变更这类「停掉再按新配置接着做」的停止不走这里：它们就是要让新 Agent 把消息接着做。
 */

export interface StopSessionDeps extends DropSessionMessagesDeps {
  stopAgent(sessionKey: string): Promise<void>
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
  return { dropped }
}
