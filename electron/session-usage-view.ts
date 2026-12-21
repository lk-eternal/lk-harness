import { getConfig, getAgentResource } from "./config-store"
import { agyUsage, locateAgy } from "./agy-cli"
import { planAgyAuth, type AgyQuotaBucket } from "./agy-acp-map"
import { getSessionRecord, patchSessionRecord } from "../src/shared/session-overrides-store.js"
import {
  accumulateSessionUsage,
  type SessionTokenUsage,
  type SessionUsageInfo,
} from "../src/shared/session-usage.js"

/**
 * 用量视图的服务端：每会话记录里存 usage（cursor/llm 回合结束时写入），
 * Antigravity 的账号额度单独缓存、读取时发现过期就后台刷新一份（不让界面等 agy 进程）。
 */

const AGY_QUOTA_TTL_MS = 5 * 60_000

let agyCache: { buckets: AgyQuotaBucket[]; fetchedAt: number } | null = null
let agyInflight: Promise<void> | null = null

export function resetSessionUsageCacheForTests(): void {
  agyCache = null
  agyInflight = null
}

/** 大模型每条助手消息都会报 usage：累加进本会话记录（费用只有目录价算得出时才带） */
export function recordLlmSessionUsage(sessionKey: string, delta: SessionTokenUsage, costCentsDelta: number): void {
  try {
    const current = getSessionRecord(sessionKey)?.usage
    patchSessionRecord(sessionKey, { usage: accumulateSessionUsage(current, "llm", delta, costCentsDelta) })
  } catch {
    // 用量只是展示，记失败不影响回合
  }
}

/** Cursor 的 getUsage 给的是整本账本的累计数：整份替换，不累加 */
export function setCursorSessionUsage(sessionKey: string, tokens: SessionTokenUsage, costCents: number | undefined): void {
  try {
    patchSessionRecord(sessionKey, {
      usage: {
        engine: "cursor",
        tokens,
        ...(costCents && costCents > 0 ? { costCents } : {}),
        updatedAt: Date.now(),
      },
    })
  } catch {
    // 用量只是展示，记失败不影响回合
  }
}

function sessionIsAntigravity(sessionKey: string): boolean {
  const rec = getSessionRecord(sessionKey)
  const engine = rec?.usage?.engine
  if (engine === "antigravity") return true
  if (engine === "cursor" || engine === "llm") return false
  try {
    return getAgentResource(rec?.resourceId).type === "antigravity"
  } catch {
    return false
  }
}

function refreshAgyQuotaIfStale(): void {
  if (agyCache && Date.now() - agyCache.fetchedAt < AGY_QUOTA_TTL_MS) return
  if (agyInflight) return
  agyInflight = (async () => {
    try {
      const resources = getConfig().agentResources ?? []
      const resource = resources.find((r) => r.type === "antigravity" && planAgyAuth(r).mode === "login")
        ?? resources.find((r) => r.type === "antigravity")
      if (!resource || planAgyAuth(resource).mode !== "login") return
      const found = await locateAgy(resource.cliPath, process.env)
      if (!found.ok) return
      const usage = await agyUsage(found.bin, process.env)
      if (usage.ok && usage.buckets.length) agyCache = { buckets: usage.buckets, fetchedAt: Date.now() }
    } catch {
      // 拉不到额度就不显示这一行，不影响会话
    } finally {
      agyInflight = null
    }
  })()
}

export function getSessionUsageView(sessionKey: string): SessionUsageInfo | undefined {
  let base: SessionUsageInfo | undefined
  try {
    base = getSessionRecord(sessionKey)?.usage
    if (!sessionIsAntigravity(sessionKey)) return base
  } catch {
    return undefined
  }
  refreshAgyQuotaIfStale()
  const quota = agyCache?.buckets.map((b) => ({
    label: b.group || b.name || "额度",
    remainingPercent: b.remainingFraction * 100,
    ...(b.resetTime ? { resetTime: b.resetTime } : {}),
  }))
  if (quota?.length) {
    return { ...(base ?? { updatedAt: agyCache?.fetchedAt ?? 0 }), engine: "antigravity", agyQuota: quota }
  }
  return base
}

export function getSessionUsages(sessionKeys: string[]): Record<string, SessionUsageInfo> {
  const out: Record<string, SessionUsageInfo> = {}
  for (const key of sessionKeys) {
    const view = getSessionUsageView(key)
    if (view) out[key] = view
  }
  return out
}
