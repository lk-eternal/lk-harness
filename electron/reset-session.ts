import type { QueuedMessageRef } from "./send-queued-now"

/**
 * 重置会话（/reset、AI 调 manage_agent 的 reset、会话管理页的「重置」）：
 * 停掉 Agent、丢掉它的上下文，下条消息起一个全新会话。
 *
 * 重置之前要先把「已投递给旧 Agent、还没确认处理完」的消息（队列里 processing 那种）丢掉：
 * 这类消息是「至少一次投递」的保险——Agent 掉线后，调度器看到它们还在就会重新拉起 Agent 重投。
 * 重置是用户（或 Agent 自己）主动叫停的，不是掉线。不丢的话，新 Agent 一起来就领到同一批消息：
 * 「重置一下会话」被当成新活再执行一遍、再重置、再被重投……一直循环，用户新发的消息也被卷进去一起重投。
 *
 * 三个顺序上的要求：
 * - 先丢再停：旧 Agent 一退出，调度器马上就会看队列，停完再丢就来不及了；
 * - 只丢已投递的：还在排队、没投递的（pending）是重置之后才该处理的，留着，新会话会领到；
 * - 关未交付的问题放在停完之后：旧 Agent 没停时它还能继续发新题，先关会被漏过；停完再关，
 *   并只做记录收口、不向新 Agent 投递——已选的答案是旧会话的，不能在新会话第一条消息时被当成汇总交出。
 *   同一步顺带取消最近任务清单的未完成项：任务条是渲染时从（保留的）聊天记录里推出来的，不清掉新会话还挂着旧清单。
 *   飞书卡上还开着的题、提问轮次、「保活中」标记也在这一步收口（都在 daemon 里，顺序由它的收口接口定死：
 *   关题必须在收尾轮次之前，收尾轮次会把已答完的题当汇总入队）。
 *   标题是同一类残留：在清上下文时一并删掉（见 resetAllSessionContext），这样新会话重新起标题、
 *   提示词里也会重新带上「给新会话起个标题」的提醒；不在本文件里另开一步。
 */

/** 丢队列消息只用到这几个：读队列、删一条、会话键归一、记日志 */
export interface DropSessionMessagesDeps {
  getQueue(): Promise<QueuedMessageRef[]>
  /** 删掉一条队列消息；删成功返回 true */
  deleteMessage(fileId: string): Promise<boolean>
  normalizeKey(sessionKey: string | undefined): string
  log(level: "INFO" | "WARN", msg: string): void
}

export interface ResetSessionDeps extends DropSessionMessagesDeps {
  isRunning(sessionKey: string): boolean
  stopAgent(sessionKey: string): Promise<void>
  /** 清 resume、账本、镜像和待搬运块 */
  resetContext(sessionKey: string): void
  /**
   * 重置收口：关掉这个会话还没交给 Agent 的问题，并取消最近任务清单里没做完的项
   *（应用内聊天记录在 daemon 里，Electron 够不到，只能走它的接口）。
   * 返回各自处理了几条。没接的入口（测试、非应用内通道）不传，就跳过这步。
   */
  closeOutOnReset?(sessionKey: string): Promise<{ questions: number; todos: number }>
}

export interface ResetSessionResult {
  /** 重置时有 Agent 在跑，已被停掉 */
  stopped: boolean
  /** 丢掉了几条「已投递、没确认」的旧消息 */
  dropped: number
  /** 关掉了几条还没交给 Agent 的问题（接了 closeOutOnReset 才有） */
  closedQuestions: number
  /** 取消了几项最近任务清单里没做完的活（同上） */
  clearedTodos: number
}

/** 丢哪些：delivered = 已投递给 Agent、还没确认的（processing）；all = 连还在排队的（pending）也算 */
export type DropScope = "delivered" | "all"

/**
 * 丢掉这个会话在队列里的消息，返回丢掉几条。重置和叫停（stop-session.ts）共用。
 * 读队列失败（daemon 不可达等）当作没有，不挡住后面的停止 / 重置；某一条没删掉不挡住别的，残留的最多让调度器再重投一次。
 */
export async function dropSessionMessages(sessionKey: string, deps: DropSessionMessagesDeps, scope: DropScope): Promise<number> {
  const target = deps.normalizeKey(sessionKey) || sessionKey
  let queue: QueuedMessageRef[]
  try {
    queue = await deps.getQueue()
  } catch (e: unknown) {
    deps.log("WARN", `[${sessionKey}] 读不到队列，旧消息没能清掉: ${e instanceof Error ? e.message : String(e)}`)
    return 0
  }
  let dropped = 0
  for (const m of queue) {
    if ((deps.normalizeKey(m.sessionKey) || m.sessionKey) !== target) continue
    if (scope === "delivered" && m.status !== "processing") continue
    try {
      if (await deps.deleteMessage(m.fileId)) dropped++
    } catch { /* 这一条没删掉不挡住别的 */ }
  }
  return dropped
}

export async function resetSessionFlow(sessionKey: string, deps: ResetSessionDeps): Promise<ResetSessionResult> {
  const dropped = await dropSessionMessages(sessionKey, deps, "delivered")
  if (dropped > 0) deps.log("INFO", `[${sessionKey}] 重置：丢弃 ${dropped} 条已投递给旧 Agent 的消息，不再重投`)

  const stopped = deps.isRunning(sessionKey)
  if (stopped) await deps.stopAgent(sessionKey)
  deps.resetContext(sessionKey)
  // 重置收口要同丢消息一样不挡重置：关不掉最多是问题条还留着（下一条消息会被收口交出）、
  // 任务条还挂着，不能因为它失败就把整个重置卡住——上下文已经清了
  let closedQuestions = 0
  let clearedTodos = 0
  if (deps.closeOutOnReset) {
    try {
      const r = await deps.closeOutOnReset(sessionKey)
      closedQuestions = r.questions
      clearedTodos = r.todos
    } catch (e: unknown) {
      deps.log("WARN", `[${sessionKey}] 重置：收口旧会话残留（未交付问题/任务清单）失败: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (closedQuestions > 0) deps.log("INFO", `[${sessionKey}] 重置：关闭 ${closedQuestions} 条未交付给旧 Agent 的问题`)
    if (clearedTodos > 0) deps.log("INFO", `[${sessionKey}] 重置：取消任务清单中 ${clearedTodos} 项没做完的活`)
  }
  return { stopped, dropped, closedQuestions, clearedTodos }
}
