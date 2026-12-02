import { describe, it, expect } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"

/**
 * 「叫停」的几个入口有没有真的走统一的 stopSessionByUser（流程本身的行为由 stop-session.test.ts 锁住）：
 * 任何一个入口自己调 stopSessionAgent，就会留下已投递给旧 Agent 的消息，被调度器当成掉线重投，刚停掉的活又被重做一遍。
 */

const read = (...p: string[]) => fs.readFileSync(path.resolve(__dirname, "..", ...p), "utf8").replace(/\r\n/g, "\n")
const dispatcherSrc = read("electron", "session-dispatcher.ts")
const managerSrc = read("electron", "daemon-manager.ts")

/** 从 startMarker 开始，到之后第一个 endMarker 为止 */
function sliceFrom(src: string, startMarker: string, endMarker: string): string {
  const start = src.indexOf(startMarker)
  expect(start, `找不到 ${startMarker}`).toBeGreaterThan(-1)
  const end = src.indexOf(endMarker, start + startMarker.length)
  expect(end, `${startMarker} 之后找不到 ${endMarker}`).toBeGreaterThan(start)
  return src.slice(start, end)
}

describe("stopSessionByUser 的真实接线", () => {
  it("队列读写、会话键归一、停 Agent 用的都是调度器里真实的那几个", () => {
    const body = sliceFrom(dispatcherSrc, "export function stopSessionByUser(", "\n}\n")
    expect(body).toContain("stopSessionFlow(sessionKey, {")
    expect(body).toMatch(/getQueue:\s*getQueueMessages\b/)
    expect(body).toMatch(/deleteMessage:\s*deleteQueueMessage\b/)
    expect(body).toMatch(/normalizeKey:\s*normalizeSessionKey\b/)
    expect(body).toMatch(/stopAgent:\s*stopSessionAgent\b/)
    expect(body).toMatch(/\},\s*opts\)/)
  })

  it("结束这一轮：通知 daemon 的 /turn-stopped，会话键放在 sessionKey 字段（daemon 端点读的就是这个名字）", () => {
    expect(dispatcherSrc).toMatch(/stopSessionFlow\(sessionKey, \{[\s\S]*?endTurn:\s*endTurnAfterStop\b/)
    const body = sliceFrom(dispatcherSrc, "async function endTurnAfterStop(", "\n}\n")
    expect(body).toContain("/turn-stopped")
    expect(body).toMatch(/\{ sessionKey \}/)
  })
})

describe("叫停入口", () => {
  it("/x、/stop 指令（飞书、应用内都走它）：走统一的叫停，不再自己清队列、停 Agent", () => {
    const body = sliceFrom(managerSrc, 'case "/x":', 'case "/f":')
    expect(body).toMatch(/await stopSessionByUser\(matchedKey, \{ clearQueue \}\)/)
    expect(body).not.toContain("stopSessionAgent")
    expect(body).not.toContain("clearSessionQueue")
  })

  it("/x、/stop 停成功的结果回复都走 replyStopped（受 quiet 控制），不直接 reply(true, ✅…)", () => {
    const body = sliceFrom(managerSrc, 'case "/x":', 'case "/f":')
    expect(body).toMatch(/const replyStopped = \(msg: string\) => \(claimed\.quiet \?/)
    expect(body).not.toMatch(/reply\(true, [^\n]*✅/)
  })

  it("桌面端会话列表、对话页的「停止」（agent:stop-session）：同一条路", () => {
    const body = sliceFrom(managerSrc, 'ipcMain.handle("agent:stop-session"', 'ipcMain.handle("agent:send-queued-now"')
    expect(body).toMatch(/await stopSessionByUser\(sessionKey, \{ clearQueue \}\)/)
    expect(body).not.toContain("stopSessionAgent")
    expect(body).not.toContain("clearSessionQueue")
  })

  it("/c stop <序号>：同一条路", () => {
    const body = sliceFrom(dispatcherSrc, 'if (sub === "stop") {', 'if (sub === "del"')
    expect(body).toMatch(/await stopSessionByUser\(entry\.sessionKey\)/)
    expect(body).not.toContain("stopSessionAgent")
  })
})
