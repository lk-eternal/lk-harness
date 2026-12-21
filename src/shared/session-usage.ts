/**
 * 每会话用量：界面在输入框下方一行的口径，三种引擎各一份，如实标注数字的来源：
 * - antigravity：账号周额度剩余（agy usage 的桶），所有 agy 会话共用同一个数；
 * - cursor：本会话（SDK 账本）累计 tokens + 按量折算费用；官方接口没有剩余额度，不能装成剩余；
 * - llm：本应用累计的 tokens（供应商随响应报的 usage），费用按内置目录价估算，没有目录价就不显示钱。
 */

export interface SessionTokenUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning?: number
}

export interface AgyQuotaView {
  label: string
  remainingPercent: number
  resetTime?: string
}

export interface SessionUsageInfo {
  engine?: "cursor" | "llm" | "antigravity"
  tokens?: SessionTokenUsage
  /** 美分：Cursor 的按量折算（raw）或大模型按目录价的估算；拿不到价格时缺省 */
  costCents?: number
  /** antigravity 账号额度；主进程读取时附上，落盘的会话记录里不存这份 */
  agyQuota?: AgyQuotaView[]
  updatedAt: number
}

export function addTokenUsage(a: SessionTokenUsage | undefined, b: SessionTokenUsage): SessionTokenUsage {
  return {
    input: (a?.input ?? 0) + b.input,
    output: (a?.output ?? 0) + b.output,
    cacheRead: (a?.cacheRead ?? 0) + b.cacheRead,
    cacheWrite: (a?.cacheWrite ?? 0) + b.cacheWrite,
    reasoning: a?.reasoning == null && b.reasoning == null ? undefined : (a?.reasoning ?? 0) + (b?.reasoning ?? 0),
  }
}

/** 在已有用量上累加一次大模型的用量（无价格时 costCentsDelta 传 0，费用保持不显示） */
export function accumulateSessionUsage(current: SessionUsageInfo | undefined, engine: "llm", delta: SessionTokenUsage, costCentsDelta: number): SessionUsageInfo {
  const tokens = addTokenUsage(current?.tokens, delta)
  const costCents = costCentsDelta > 0 ? (current?.costCents ?? 0) + costCentsDelta : current?.costCents
  return { engine, tokens, ...(costCents ? { costCents } : {}), updatedAt: Date.now() }
}

function compactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  return String(Math.round(n))
}

function resetLabel(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return `${d.getMonth() + 1}月${d.getDate()}日重置`
}

/** 输入框下方那一行；没有任何数据返回 ""（界面不显示） */
export function formatSessionUsage(info: SessionUsageInfo | undefined): string {
  if (!info) return ""
  if (info.agyQuota?.length) {
    const head = info.agyQuota.map((b) => `${b.label} 剩${Math.round(b.remainingPercent)}%`).join(" · ")
    const reset = info.agyQuota[0]?.resetTime ? resetLabel(info.agyQuota[0].resetTime) : ""
    return reset ? `${head} · ${reset}` : head
  }
  if (info.tokens) {
    const total = info.tokens.input + info.tokens.output + info.tokens.cacheRead + info.tokens.cacheWrite
    if (total <= 0) return ""
    const cost = info.costCents && info.costCents > 0 ? ` · 约 $${(info.costCents / 100).toFixed(2)}` : ""
    return `本会话已用 ${compactCount(total)} tokens${cost}`
  }
  return ""
}
