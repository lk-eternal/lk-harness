import { app } from "electron"
import {
  initSessionOverridesStore,
  patchSessionRecord,
  getSessionRecord,
  clearSessionRecordFields,
} from "../src/shared/session-overrides-store.js"

// agy 的会话内容存在 agy 自己的目录里（~/.gemini/antigravity-cli 一带）；会话记录里只留两样：
// agySessionId（session/resume 用）和最近一次流式卡 cardId（重启后恢复前收口孤儿卡）。

function ensureStore(): void {
  initSessionOverridesStore(process.env.APP_DATA_DIR?.trim() || app.getPath("userData"))
}

export function getAgySessionId(sessionKey: string): string | undefined {
  ensureStore()
  return getSessionRecord(sessionKey)?.agySessionId || undefined
}

export function setAgySessionId(sessionKey: string, agySessionId: string): void {
  ensureStore()
  if (getSessionRecord(sessionKey)?.agySessionId === agySessionId) return
  patchSessionRecord(sessionKey, { agySessionId })
}

export function getAgyStreamCardId(sessionKey: string): string | undefined {
  ensureStore()
  return getSessionRecord(sessionKey)?.streamCardId || undefined
}

export function patchAgyStreamCard(sessionKey: string, streamCardId: string | undefined, opts?: { onlyIf?: string }): void {
  ensureStore()
  const e = getSessionRecord(sessionKey)
  // 清除必须带期望值：延迟 finish 的清理不能抹掉新回合刚记录的新卡
  if (opts?.onlyIf && e?.streamCardId !== opts.onlyIf) return
  if (e?.streamCardId === streamCardId) return
  patchSessionRecord(sessionKey, { streamCardId })
}

/** 忘掉 agy 会话（重置上下文、换账本、切供应商搬运后全新起）；agy 目录里的旧会话文件不管 */
export function forgetAgySession(sessionKey: string): void {
  ensureStore()
  clearSessionRecordFields(sessionKey, ["agySessionId", "streamCardId"])
}
