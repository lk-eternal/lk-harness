import type { AgentEngine, AgentLaunchParams } from "./types"
import type { AgentResource, MessageChannel } from "../../src/shared/channel-types"
import {
  launchAgyAgent,
  stopAgySession,
  stopAllAgySessions,
  isAgySessionRunning,
  interruptAgyTurn,
  listAgyModels,
  verifyAgyResource,
  installAgyCliForSettings,
  loginAgyForSettings,
  getAgySessionList,
  getAgySessionCount,
  switchAgySessionModel,
  resetAgySessionContext,
  exportAgyTranscript,
  handleAgyPollPhaseEvent,
  setAgyIdleHandler,
  agyFailCooldownRemaining,
  clearAgyFailStreak,
  clearAllAgyFailStreaks,
  hasPersistedAgySession,
} from "../agent-antigravity"
import { cancelAgyLogin } from "../agy-installer"

/**
 * Antigravity（本机 agy，ACP）引擎。登录态在 agy 自己的目录里，没有 API Key；
 * 推理档在模型 id 里（gemini-4-hydrogen-low/medium/high/xhigh），所以不提供单独的切推理档。
 * 没有一次性文本补全（complete）：会话标题走 AI 自己调 set_session_title，和 Cursor SDK 引擎一样。
 */
export const antigravityEngine: AgentEngine = {
  kind: "antigravity" as const,
  runtimeId: "agy" as const,

  async launch(p: AgentLaunchParams) {
    return launchAgyAgent({
      sessionKey: p.sessionKey,
      chatType: p.chatType,
      meta: p.meta,
      workspaceDir: p.workspaceDir,
      resource: p.resource,
      model: p.model,
      modelParams: p.modelParams,
      useMainWorkspace: p.useMainWorkspace,
      digitalIdentityOverride: p.digitalIdentityOverride,
      senderOpenId: p.senderOpenId,
      chatName: p.chatName,
      taskMessage: p.taskMessage,
      historyTurns: p.historyTurns,
      notifySessionKey: p.notifySessionKey,
      keepSession: p.keepSession,
      persistentPoll: p.persistentPoll,
      pendingMessageIds: p.pendingMessageIds,
      channelId: p.channelId,
      includeAdmin: p.includeAdmin,
      visitor: p.visitor,
      newSession: p.newSession,
    })
  },

  isRunning: isAgySessionRunning,
  stop: stopAgySession,
  stopAll: stopAllAgySessions,
  interruptTurn: interruptAgyTurn,

  listSessions() {
    return getAgySessionList().map((s) => ({
      sessionKey: s.sessionKey,
      runtimeId: "agy" as const,
      startedAt: s.startedAt,
      lastActivityAt: s.lastActivityAt,
      chatType: s.chatType,
      chatName: s.chatName,
      workspaceDir: s.workspaceDir,
      senderOpenId: s.senderOpenId,
      model: s.model,
      modelParams: s.modelParams,
      ...(s.resourceId ? { resourceId: s.resourceId } : {}),
      workerPhase: s.workerPhase,
    }))
  },

  getSessionCount: getAgySessionCount,
  switchSessionModel: switchAgySessionModel,
  resetSessionContext: resetAgySessionContext,
  exportTranscript: exportAgyTranscript,
  handlePollPhaseEvent: handleAgyPollPhaseEvent,
  setIdleHandler: setAgyIdleHandler,
  failCooldownRemaining: agyFailCooldownRemaining,
  clearFailStreak: clearAgyFailStreak,
  clearAllFailStreaks: clearAllAgyFailStreaks,
  hasResumableSession: hasPersistedAgySession,

  async listModels(resource: AgentResource, channel?: MessageChannel, effModel?: string) {
    const r = await listAgyModels(resource, effModel ?? channel?.model)
    if (!r.ok) return { ok: false, error: r.error || "获取模型列表失败" }
    return { ok: true, models: r.models }
  },

  async checkCredentials(resource: AgentResource) {
    return verifyAgyResource(resource)
  },

  installCli: installAgyCliForSettings,
  loginCli: loginAgyForSettings,
  cancelLogin: cancelAgyLogin,
}
