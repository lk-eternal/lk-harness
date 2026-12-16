import {
  launchSdkAgent,
  stopSdkSession,
  stopAllSdkSessions,
  isSdkSessionRunning,
  listSdkModels,
  checkSdkApiKey,
  getSdkSessionList,
  getSdkSessionCount,
  switchSdkSessionModel,
  resetSdkSessionContext,
  exportSdkTranscript,
  setSdkIdleHandler,
  sdkFailCooldownRemaining,
  clearSdkFailStreak,
  clearAllSdkFailStreaks,
  hasResumableSdkSession,
  getSdkSessionDiagnostics,
  getResumableSummary,
  completeSdkText,
} from "../agent-sdk"
import { interruptSdkWorkerTurn } from "../sdk-session-worker"
import type { AgentEngine, AgentLaunchParams } from "./types"

export const cursorSdkEngine: AgentEngine = {
  kind: "cursor-sdk",
  runtimeId: "sdk",

  async launch(p: AgentLaunchParams) {
    return launchSdkAgent({
      sessionKey: p.sessionKey,
      chatType: p.chatType,
      meta: p.meta,
      workspaceDir: p.workspaceDir,
      useMainWorkspace: p.useMainWorkspace,
      digitalIdentityOverride: p.digitalIdentityOverride,
      senderOpenId: p.senderOpenId,
      chatName: p.chatName,
      taskMessage: p.taskMessage,
      historyTurns: p.historyTurns,
      notifySessionKey: p.notifySessionKey,
      apiKey: p.resource.apiKey ?? "",
      resourceId: p.resource.id,
      model: p.model,
      modelParams: p.modelParams,
      keepSession: p.keepSession,
      persistentPoll: p.persistentPoll,
      singleRun: p.singleRun,
      singleRunIdleMin: p.singleRunIdleMin,
      newSession: p.newSession,
      pendingMessageIds: p.pendingMessageIds,
      includeAdmin: p.includeAdmin,
      visitor: p.visitor,
    })
  },

  isRunning: isSdkSessionRunning,
  stop: stopSdkSession,
  stopAll: stopAllSdkSessions,

  async interruptTurn(sessionKey) {
    const r = await interruptSdkWorkerTurn(sessionKey)
    // 还没有 worker，但 SDK 在拉起中（Resume/Create 进行中）：排队的消息由它起来后的第一次轮询领走
    if (r === "not-running" && isSdkSessionRunning(sessionKey)) return "launching"
    return r
  },

  listSessions() {
    return getSdkSessionList().map((s) => ({
      sessionKey: s.sessionKey,
      runtimeId: "sdk" as const,
      startedAt: s.startedAt,
      lastActivityAt: s.lastActivityAt,
      chatType: s.chatType,
      chatName: s.chatName,
      workspaceDir: s.workspaceDir,
      senderOpenId: s.senderOpenId,
      model: s.model,
      modelParams: s.modelParams,
      ...(s.resourceId ? { resourceId: s.resourceId } : {}),
      agentId: s.agentId,
    }))
  },

  getSessionCount: getSdkSessionCount,
  switchSessionModel: switchSdkSessionModel,
  resetSessionContext: resetSdkSessionContext,
  exportTranscript: exportSdkTranscript,
  setIdleHandler: setSdkIdleHandler,
  failCooldownRemaining: sdkFailCooldownRemaining,
  clearFailStreak: clearSdkFailStreak,
  clearAllFailStreaks: clearAllSdkFailStreaks,
  hasResumableSession: hasResumableSdkSession,

  async listModels(resource, channel, effModel, effParams) {
    const r = await listSdkModels(resource.apiKey ?? "", effModel ?? channel?.model, effParams ?? channel?.modelParams)
    if (!r.ok) return { ok: false, error: r.error || "获取模型列表失败" }
    return { ok: true, models: r.models }
  },

  async checkCredentials(resource) {
    return checkSdkApiKey(resource.apiKey ?? "")
  },

  complete: (p) => completeSdkText(p.resource.apiKey ?? "", p.model, p.prompt),

  getSessionDiagnostics: getSdkSessionDiagnostics,
  getResumableSummary,
}
