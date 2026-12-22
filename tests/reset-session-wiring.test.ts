import { describe, it, expect } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"

/**
 * 「重置」的几个入口有没有真的走统一的 resetSessionConversation（流程本身的行为由 reset-session.test.ts 锁住）：
 * 任何一个入口各自拼「停止 + 清上下文」，就会留下已投递给旧 Agent 的消息，被调度器当成掉线重投，重置本身也被重投。
 */

const read = (...p: string[]) => fs.readFileSync(path.resolve(__dirname, "..", ...p), "utf8").replace(/\r\n/g, "\n")
const dispatcherSrc = read("electron", "session-dispatcher.ts")
const managerSrc = read("electron", "daemon-manager.ts")
const sessionManagerSrc = read("electron", "session-manager.ts")
const daemonSrc = read("src", "daemon.ts")

/** 从 startMarker 开始，到下一个同级 case / 函数结尾为止 */
function sliceFrom(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker)
  expect(start, `找不到 ${startMarker}`).toBeGreaterThan(-1)
  const end = src.indexOf(endMarker, start + startMarker.length)
  expect(end, `${startMarker} 之后找不到 ${endMarker}`).toBeGreaterThan(start)
  return src.slice(start, end)
}

describe("resetSessionConversation 的真实接线", () => {
  it("队列读写、停 Agent、清上下文用的都是调度器里真实的那几个", () => {
    const body = sliceFrom(dispatcherSrc, "export function resetSessionConversation(", "\n}\n")
    expect(body).toContain("resetSessionFlow(sessionKey, {")
    expect(body).toMatch(/getQueue:\s*getQueueMessages\b/)
    expect(body).toMatch(/deleteMessage:\s*deleteQueueMessage\b/)
    expect(body).toMatch(/normalizeKey:\s*normalizeSessionKey\b/)
    expect(body).toMatch(/isRunning:\s*isSessionAgentRunning\b/)
    expect(body).toMatch(/stopAgent:\s*stopSessionAgent\b/)
    expect(body).toMatch(/resetContext:\s*resetAllSessionContext\b/)
  })

  it("重置收口走 daemon 的 session-closeout 接口：问题记录、飞书卡问题页和轮次都在 daemon 里，本进程够不到", () => {
    const body = sliceFrom(dispatcherSrc, "export function resetSessionConversation(", "\n}\n")
    expect(body).toMatch(/closeOutOnReset:/)
    expect(body).toContain("/api/app-chat/session-closeout")
    expect(body).toContain("readLockFile()")
  })

  it("重置清上下文时一并删会话标题：删了新会话提示词才会重新带起名提醒", () => {
    const controlSrc = read("electron", "agent-engine", "control.ts")
    const body = sliceFrom(controlSrc, "export function resetAllSessionContext(", "\n}\n")
    expect(body).toContain("removeAppChatTitle(sessionKey)")
  })
})

describe("重置入口", () => {
  it("/reset 指令（飞书、应用内、AI 的 manage_agent reset 都走它）：走统一的重置，不再自己停 Agent、清上下文", () => {
    const body = sliceFrom(managerSrc, 'case "/reset": {', 'case "/w":')
    expect(body).toMatch(/await resetSessionConversation\(sessionKey\)/)
    expect(body).not.toContain("stopSessionAgent")
    expect(body).not.toContain("resetAllSessionContext")
  })

  it("AI 的 manage_agent reset：daemon 只按调用者 sessionKey 入队，认不出调用者直接拒绝，不兜底到飞书主会话", () => {
    const body = sliceFrom(daemonSrc, 'if (action === "reset") {', "if (supportedActions.includes(action)) {")
    expect(body).toContain("invokerSessionKey")
    expect(body).toContain("pushCommandToQueue(\"/reset\"")
    expect(body).toContain("invokerSessionKey)")
    expect(body).not.toContain("adminChatId")
  })

  it("/reset 命令带了显式 sessionKey 时优先认它，不按 chat 重新解析", () => {
    const body = sliceFrom(managerSrc, 'case "/reset": {', 'case "/w":')
    expect(body).toMatch(/claimed\.sessionKey\?\.trim\(\) \|\|/)
  })

  it("会话管理页的「重置」：同一条路", () => {
    const body = sliceFrom(sessionManagerSrc, "export async function resetManagedSession(", "\n}\n")
    expect(body).toMatch(/await resetSessionConversation\(found\.session\.sessionKey\)/)
    expect(body).not.toContain("stopSessionAgent")
    expect(body).not.toContain("resetAllSessionContext")
  })

  it("daemon 的 session-closeout：关题只做记录收口不入队、强关飞书卡上开着的题、收尾轮次、撤保活标", () => {
    const body = sliceFrom(daemonSrc, 'if (pathname === "/api/app-chat/session-closeout") {', "const rt = appChannelOfSession(sessionKey)")
    expect(body).toContain("appChat.closeUndeliveredQuestions(sessionKey")
    expect(body).toContain("appChat.clearLatestTodosOnReset(sessionKey)")
    expect(body).toContain("questionWaits.cancel(sessionKey)")
    expect(body).toContain("expireOpenCardQuestionsForSession(sessionKey")
    expect(body).toContain("{ force: true }")
    expect(body).toContain("endQuestionRound(sessionKey)")
    expect(body).toContain("appChat.clearStandby(sessionKey)")
    expect(body).toContain("clearStandbyStreamCard(sessionKey)")
    expect(body).not.toContain("enqueueAppAnswers")
    expect(body).not.toContain("enqueueCardAnswers")
  })

  it("session-closeout 在「非应用内通道」guard 之前：放后面飞书会话会被 400 挡掉，收口根本执行不到", () => {
    const body = sliceFrom(daemonSrc, "async function handleAppChatApi(", "async function handleAdminApi(")
    const closeout = body.indexOf('pathname === "/api/app-chat/session-closeout"')
    const guard = body.indexOf('error: "会话不属于应用内对话通道"')
    expect(closeout).toBeGreaterThan(-1)
    expect(guard).toBeGreaterThan(-1)
    expect(closeout).toBeLessThan(guard)
  })

  it("session-closeout 的顺序：关题和强关飞书卡在收尾轮次之前（收尾轮次会把已答完的答案当汇总入队）", () => {
    const body = sliceFrom(daemonSrc, 'if (pathname === "/api/app-chat/session-closeout") {', 'if (pathname !== "/api/app-chat/send")')
    const endRound = body.indexOf("endQuestionRound(sessionKey)")
    expect(endRound).toBeGreaterThan(body.indexOf("closeUndeliveredQuestions(sessionKey"))
    expect(endRound).toBeGreaterThan(body.indexOf("expireOpenCardQuestionsForSession(sessionKey"))
  })
})
