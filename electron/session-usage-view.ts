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
 * Antigravity 的账号额度单独缓存：有缓存时过期只后台刷新、立刻返回旧值；
 * 冷缓存（重启后首次读）没有旧值可返，等在途的首次拉取完成再返回，避免界面等下一轮轮询才有数。
 * 显示哪家的数按会话当前供应商类型判，记录里别家残留数一律不返回。
 */

const AGY_QUOTA_TTL_MS = 5 * 60_000

let agyCache: { buckets: AgyQuotaBucket[]; fetchedAt: number } | null = null
let agyInflight: Promise<void> | null = null

export function resetSessionUsageCacheForTests(): void {
  agyCache = null
  agyInflight = null
}

/** 大模型每条助手消息都会报 usage：累加进本会话记录 */
export function recordLlmSessionUsage(sessionKey: string, delta: SessionTokenUsage): void {
  try {
    const current = getSessionRecord(sessionKey)?.usage
    patchSessionRecord(sessionKey, { usage: accumulateSessionUsage(current, "llm", delta) })
  } catch {
    // 用量只是展示，记失败不影响回合
  }
}

/** Cursor 的 getUsage 给的是整本账本的累计数：整份替换，不累加 */
export function setCursorSessionUsage(sessionKey: string, tokens: SessionTokenUsage): void {
  try {
    patchSessionRecord(sessionKey, { usage: { engine: "cursor", tokens, updatedAt: Date.now() } })
  } catch {
    // 用量只是展示，记失败不影响回合
  }
}

/**
 * 引擎归属按会话**当前供应商**判，不按记录里存的 engine 判：
 * 切换供应商没清干净（或主进程没重启上新代码）时记录里会留着别家的数，
 * 按存量判就会把旧供应商的用量当成现在的显示出来（切到 antigravity 还显示 cursor 的数）。
 */
function currentResource(resourceId: string | undefined): ReturnType<typeof getAgentResource> | undefined {
  try {
    return getAgentResource(resourceId)
  } catch {
    return undefined
  }
}

function refreshAgyQuotaIfStale(): Promise<void> {
  if (agyCache && Date.now() - agyCache.fetchedAt < AGY_QUOTA_TTL_MS) return Promise.resolve()
  if (agyInflight) return agyInflight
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
  return agyInflight
}

export async function getSessionUsageView(sessionKey: string): Promise<SessionUsageInfo | undefined> {
  let base: SessionUsageInfo | undefined
  let resource: ReturnType<typeof getAgentResource> | undefined
  let resourceType: string | undefined
  try {
    const rec = getSessionRecord(sessionKey)
    base = rec?.usage
    resource = currentResource(rec?.resourceId)
    resourceType = resource?.type
  } catch {
    return undefined
  }
  // 记录引擎和当前供应商对不上 = 别家残留数，不显示（写入侧切换清用量是双保险，这里兜底）
  const expectedEngine =
    resourceType === "antigravity" ? "antigravity"
    : resourceType === "sdk" ? "cursor"
    : resourceType === "llm-builtin" || resourceType === "llm-custom" ? "llm"
    : undefined
  if (expectedEngine && base?.engine !== expectedEngine) base = undefined
  if (resourceType !== "antigravity") return base
  // 额度桶是座席登录账号的数：当前会话不是座席登录（api-key/gcp）就不显示，
  // 别家的（login 资源拉进全局缓存的）桶也不能贴上来
  if (planAgyAuth(resource ?? {}).mode !== "login") return undefined
  // 冷缓存没有旧值可返：等首次拉取完成（内部自带超时）；有旧缓存则照旧先返旧值、后台刷新
  if (!agyCache) await refreshAgyQuotaIfStale()
  else void refreshAgyQuotaIfStale()
  const quota = agyCache?.buckets.map((b) => ({
    label: b.group || b.name || "额度",
    remainingPercent: b.remainingFraction * 100,
    ...(b.resetTime ? { resetTime: b.resetTime } : {}),
  }))
  if (quota?.length) {
    return { ...(base ?? { updatedAt: agyCache?.fetchedAt ?? 0 }), engine: "antigravity", agyQuota: quota }
  }
  // antigravity 且额度桶拉不到（api-key/gcp 模式）→ 空行，不回落任何残留数
  return undefined
}

export async function getSessionUsages(sessionKeys: string[]): Promise<Record<string, SessionUsageInfo>> {
  const out: Record<string, SessionUsageInfo> = {}
  for (const key of sessionKeys) {
    const view = await getSessionUsageView(key)
    if (view) out[key] = view
  }
  return out
}
