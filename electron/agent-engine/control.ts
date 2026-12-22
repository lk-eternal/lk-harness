import type { AgentResource } from "../../src/shared/channel-types"
import type { PollPhaseEventPayload } from "../stream-card"
import { resolveSessionChatName } from "../session-chat-name"
import type { AgentEngine, AgentSessionDiagnostics, AgentSessionInfo, TranscriptTurn } from "./types"
import { app } from "electron"
import { getAgentEngine, getAllAgentEngines, agentEngineKind } from "./factory"
import { appendMirrorTurns, clearMirror, clearSessionCarryover, initCarryoverStore, readMirrorTurns, setMirrorWatermark, stashCarryover } from "../carryover.js"
import { clearSessionMemory } from "../../src/shared/session-memory.js"
import { removeAppChatTitle } from "../app-chat-title-store"
// 静态导入、不要改回动态 import：打包时 Rollup 曾只按另一个「全 null 字面量」调用点
// 把 applySessionProviderSwitch 折叠成只清空，切供应商就成了点了没反应（源码测试测不出来）
import { applySessionProviderSwitch, initSessionModelStore } from "../../src/shared/session-model-store.js"
import { clearSessionRecordFields } from "../../src/shared/session-overrides-store.js"

export type ListedAgentSession = AgentSessionInfo & { pid: number; source: AgentSessionInfo["runtimeId"] }

/** 账本身份：LLM 全通用一个账本；SDK、Antigravity 每个供应商（账号）独立账本 */
function ledgerOf(resource: AgentResource): string {
  const kind = agentEngineKind(resource)
  if (kind === "llm") return "llm"
  return kind === "antigravity" ? `agy:${resource.id}` : `sdk:${resource.id}`
}

/** 老待搬运块兼容：供应商 id 自带前后缀（sdk_<hex> | llm_<hex> | agy_<hex>） */
function ledgerKeyOfId(resourceId: string): string {
  if (resourceId.startsWith("sdk_")) return `sdk:${resourceId}`
  if (resourceId.startsWith("agy_")) return `agy:${resourceId}`
  return "llm"
}

/** 合并各引擎会话列表；同 sessionKey 时 LLM 优先（与旧逻辑一致） */
export function listAllAgentSessions(): ListedAgentSession[] {
  const rawList = getAllAgentEngines().flatMap((e) =>
    e.listSessions().map((s) => ({ ...s, pid: 0, source: s.runtimeId })),
  )
  const byKey = new Map<string, ListedAgentSession>()
  for (const s of rawList) {
    const prev = byKey.get(s.sessionKey)
    if (!prev || s.source === "llm") byKey.set(s.sessionKey, s)
  }
  return [...byKey.values()].map((s) => ({
    ...s,
    chatName: resolveSessionChatName(s.sessionKey, s.chatName, s.senderOpenId),
  }))
}

export function activeAgentSessionCount(): number {
  return getAllAgentEngines().reduce((n, e) => n + e.getSessionCount(), 0)
}

export function handleAgentPollPhase(
  sessionKey: string,
  phase: "start" | "end",
  payload: PollPhaseEventPayload,
): void {
  for (const e of getAllAgentEngines()) {
    e.handlePollPhaseEvent?.(sessionKey, phase, payload)
  }
}

/** 引擎各清自己的账本与 resume；镜像、待搬运块、会话记忆是引擎无关的会话级历史，在这里统一清。
 *  会话标题也算会话级残留：重置后是全新会话，旧标题留着会让新会话既不重新起标题、提示词里也不再带起名提醒，
 *  所以一并删掉，下一条消息重新起（手动改过名也会删——手动名和自动标题同存一处，分不出来）。
 *  每会话用量同理清零：留着会把旧会话的 tokens 算进新会话（Antigravity 的账号额度不归会话管，不受影响） */
export function resetAllSessionContext(sessionKey: string): void {
  for (const e of getAllAgentEngines()) {
    e.resetSessionContext(sessionKey)
  }
  initCarryoverStore(app.getPath("userData"))
  clearMirror(sessionKey)
  clearSessionCarryover(sessionKey)
  clearSessionMemory(app.getPath("userData"), sessionKey)
  removeAppChatTitle(sessionKey)
  try {
    initSessionModelStore(app.getPath("userData"))
    clearSessionRecordFields(sessionKey, ["usage"])
  } catch { /* 用量清不掉最多显示旧数，不挡重置 */ }
}

/**
 * 删除/重新回答的上下文重置：与 resetAllSessionContext 同源（各引擎清账本与 resume），
 * 但不删镜像、标题、记忆、用量——同一场对话继续，镜像按保留轮次重建（截掉的内容不能再被
 * 历史搜索或冷启动翻回来），水位同步到新长度；保留历史的最近一尾写成待搬运块，
 * 下次拉起时由现成的搬运机制带进新会话首轮。
 */
export function resetTruncateSessionContext(
  sessionKey: string,
  retainedTurns: readonly TranscriptTurn[],
  primingTurns: readonly TranscriptTurn[],
): void {
  for (const e of getAllAgentEngines()) {
    e.resetSessionContext(sessionKey)
  }
  initCarryoverStore(app.getPath("userData"))
  clearSessionCarryover(sessionKey)
  clearMirror(sessionKey)
  if (retainedTurns.length > 0) appendMirrorTurns(sessionKey, [...retainedTurns])
  setMirrorWatermark(sessionKey, readMirrorTurns(sessionKey).length)
  if (primingTurns.length > 0) {
    stashCarryover(sessionKey, {
      turns: primingTurns.length,
      fromLabel: "截断前",
      toLabel: "截断后",
      history: [...primingTurns],
    })
  }
}

export function clearAllAgentFailStreaks(): void {
  for (const e of getAllAgentEngines()) {
    e.clearAllFailStreaks()
  }
}

export function clearAgentFailStreaks(sessionKey: string): void {
  for (const e of getAllAgentEngines()) {
    e.clearFailStreak(sessionKey)
  }
}

export function agentFailCooldownRemaining(sessionKey: string): number {
  let max = 0
  for (const e of getAllAgentEngines()) {
    max = Math.max(max, e.failCooldownRemaining(sessionKey))
  }
  return max
}

export function setAllAgentIdleHandlers(fn: (sessionKey: string) => void): void {
  for (const e of getAllAgentEngines()) {
    e.setIdleHandler(fn)
  }
}

export async function switchAgentSessionModel(
  resource: AgentResource,
  sessionKey: string,
  model: string,
  modelParams?: string,
): Promise<{ ok: boolean; deferred?: boolean; error?: string }> {
  return getAgentEngine(resource).switchSessionModel(sessionKey, model, modelParams, resource.id)
}

/** 会话级切推理档：仅 LLM 引擎支持；写覆盖 + 停进程，下条懒拉起 */
export async function switchAgentSessionReasoning(
  resource: AgentResource,
  sessionKey: string,
  level: string,
): Promise<{ ok: boolean; deferred?: boolean; error?: string }> {
  const fn = getAgentEngine(resource).switchSessionReasoning
  if (!fn) return { ok: false, error: "当前供应商不支持切换推理档" }
  return fn(sessionKey, level)
}

/**
 * 会话级切供应商：同账本直续；跨账本（含 SDK↔SDK 不同账号）导出 mirror 搬运，
 * 目标家账本在下次 launch 时清空（见 session-dispatcher newSession）；旧家账本保留。
 */
export async function switchAgentSessionProvider(
  sessionKey: string,
  currentResource: AgentResource,
  targetResource: AgentResource,
  opts?: { model?: string; modelParams?: string },
): Promise<{ ok: boolean; sameLedger: boolean; turns: number; fromLabel: string; toLabel: string; error?: string }> {
  const { stashCarryover, initCarryoverStore, readMirrorTurns, takeLastTurns, peekCarryover, consumeCarryover } = await import("../carryover.js")
  initSessionModelStore(app.getPath("userData"))
  initCarryoverStore(app.getPath("userData"))

  // 换了供应商账号就是新账本：旧用量清掉，不让新引擎沿用旧数（大模型累加会把旧供应商的 tokens 混进来）。
  // 同一供应商内换模型不走这里（switchAgentSessionModel），账本没变，累计数保留。
  if (targetResource.id !== currentResource.id) {
    try { clearSessionRecordFields(sessionKey, ["usage"]) } catch { /* 清不掉最多显示旧数 */ }
  }

  const fromLabel = currentResource.name || currentResource.id
  const toLabel = targetResource.name || targetResource.id
  const fromLedger = ledgerOf(currentResource)
  const toLedger = ledgerOf(targetResource)
  let sameLedger = fromLedger === toLedger

  if (targetResource.id === currentResource.id) {
    applySessionProviderSwitch(sessionKey, {
      resourceId: null,
      model: opts?.model?.trim()
        ? { model: opts.model.trim(), modelParams: opts.modelParams ?? "", resourceId: targetResource.id }
        : null,
    })
  } else {
    applySessionProviderSwitch(sessionKey, {
      resourceId: targetResource.id,
      model: opts?.model?.trim()
        ? { model: opts.model.trim(), modelParams: opts.modelParams ?? "", resourceId: targetResource.id }
        : null,
    })
  }

  let turns = 0
  if (!sameLedger) {
    // 切出后一次都没在新家拉起过（待搬运块还在）就回来=零聊天回原：视同从未离开，丢块直续
    try {
      const pending = peekCarryover(sessionKey)
      const pendingFrom = pending?.fromLedger ?? (pending?.fromResourceId ? ledgerKeyOfId(pending.fromResourceId) : undefined)
      if (pending && pendingFrom !== undefined && pendingFrom === toLedger) {
        consumeCarryover(sessionKey)
        sameLedger = true
      }
    } catch { /* 无待搬运则正常搬 */ }
  }
  if (!sameLedger) {
    // 跨账本：写待搬运（可无 history），下次在新家 launch 时 newSession + 清目标账本
    try {
      const full = takeLastTurns(readMirrorTurns(sessionKey))
      turns = full.length
      stashCarryover(sessionKey, {
        history: full,
        turns: full.length,
        fromLabel,
        toLabel,
        fromLedger,
        toLedger,
        fromResourceId: currentResource.id,
        toResourceId: targetResource.id,
      })
    } catch { /* 抄件读不到则仍尝试空块 */ }
    // 真换账本才忘掉旧 resume 映射；视同直续时保留，下次仍可续上
    if (!sameLedger) {
      try {
        const { forgetResumable } = await import("../agent-sdk.js")
        forgetResumable(sessionKey)
      } catch { /* 旧家无映射则无事可做 */ }
      try {
        const { forgetPiResumable } = await import("../pi-resume-store.js")
        forgetPiResumable(sessionKey)
      } catch { /* 同上 */ }
    }
  }

  try {
    const live = findEngineForSession(sessionKey)
    if (live) await live.stop(sessionKey)
  } catch { /* 停失败不阻断，下次拉起覆盖 */ }
  return { ok: true, sameLedger, turns, fromLabel, toLabel }
}

export function findLiveSessionKey(chatId: string): string | undefined {
  for (const e of getAllAgentEngines()) {
    const hit = e.listSessions().find(
      (s) => s.sessionKey === chatId || s.sessionKey.startsWith(`${chatId}::`),
    )
    if (hit) return hit.sessionKey
  }
  return undefined
}

export function hasResumableAgentSession(sessionKey: string): boolean {
  return getAllAgentEngines().some((e) => e.hasResumableSession(sessionKey))
}

export function isAgentSessionRunningOrResumable(sessionKey: string, resource: AgentResource): boolean {
  const engine = getAgentEngine(resource)
  return engine.isRunning(sessionKey) || engine.hasResumableSession(sessionKey)
}

export function getAgentSessionDiagnostics(sessionKey: string): AgentSessionDiagnostics {
  for (const e of getAllAgentEngines()) {
    const d = e.getSessionDiagnostics?.(sessionKey)
    if (d) return d
  }
  return { running: false }
}

export function getAgentResumableSummary(): { sessionKey: string; agentId: string; workspaceDir: string; updatedAt: number }[] {
  const out: { sessionKey: string; agentId: string; workspaceDir: string; updatedAt: number }[] = []
  for (const e of getAllAgentEngines()) {
    if (e.getResumableSummary) out.push(...e.getResumableSummary())
  }
  return out
}

export function findEngineForSession(sessionKey: string): AgentEngine | undefined {
  return getAllAgentEngines().find(
    (e) => e.isRunning(sessionKey) || e.listSessions().some((s) => s.sessionKey === sessionKey),
  )
}

export async function warmupAgentModels(
  resource: AgentResource,
  channel?: import("../../src/shared/channel-types").MessageChannel,
  effModel?: string,
  effParams?: string,
): Promise<void> {
  await getAgentEngine(resource).listModels?.(resource, channel, effModel, effParams).catch(() => undefined)
}
