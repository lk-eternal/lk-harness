/**
 * Antigravity 宿主 worker 的登记处：谁在跑、在哪个阶段。
 * 单独成模块，让 agent-antigravity（会话与回合）和 antigravity-session-worker（poll 循环）
 * 不必互相静态引用就能查到对方的状态。
 */

export type AgyWorkerPhase = "listening" | "processing" | "stopping"

export interface AgyWorkerHandle {
  phase: AgyWorkerPhase
  abort: AbortController
  loopPromise: Promise<void>
  /** 回合进行中有人在等「队列有新消息」的通知（插话泵挂的钩子）；不在回合里时为空 */
  wake?: () => void
}

const workers = new Map<string, AgyWorkerHandle>()

export function registerAgyWorker(sessionKey: string, handle: AgyWorkerHandle): void {
  workers.set(sessionKey, handle)
}

/** 只摘自己：新 worker 已经顶替时，旧 worker 收尾不能把新的摘掉 */
export function unregisterAgyWorker(sessionKey: string, handle: AgyWorkerHandle): void {
  if (workers.get(sessionKey) === handle) workers.delete(sessionKey)
}

/**
 * 队列有新消息（daemon 的 queue-update 事件）：叫醒所有正在回合里的 worker 去领一次。
 * 事件只带路由键、不保证和 session key 一一对应，所以不过滤——每个回合里的 worker 多领一次空而已。
 */
export function wakeAgyWorkers(): void {
  for (const w of workers.values()) {
    try { w.wake?.() } catch { /* 通知不能影响事件循环 */ }
  }
}

export function isAgyWorkerActive(sessionKey: string): boolean {
  return workers.has(sessionKey)
}

export function getAgyWorkerPhase(sessionKey: string): AgyWorkerPhase | null {
  return workers.get(sessionKey)?.phase ?? null
}

export function listAgyWorkerPhases(): Map<string, AgyWorkerPhase> {
  const out = new Map<string, AgyWorkerPhase>()
  for (const [k, w] of workers) out.set(k, w.phase)
  return out
}

export async function stopAgyWorker(sessionKey: string): Promise<void> {
  const w = workers.get(sessionKey)
  if (!w) return
  w.phase = "stopping"
  w.abort.abort()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      w.loopPromise.catch(() => undefined),
      new Promise<void>((r) => { timer = setTimeout(r, 5000) }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function stopAllAgyWorkers(): Promise<void> {
  await Promise.all([...workers.keys()].map((k) => stopAgyWorker(k)))
}
