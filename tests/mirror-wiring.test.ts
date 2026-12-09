import { describe, it, expect } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"

/**
 * 两个 worker 记镜像时，用户轮有没有走 mirrorUserTurns（它做了什么由 mirror-turns.test.ts 锁住）：
 * 哪一处自己手写，就会漏掉发送者和发送时间，群会话的历史里又分不清谁说的。
 */

const read = (...p: string[]) => fs.readFileSync(path.resolve(__dirname, "..", ...p), "utf8").replace(/\r\n/g, "\n")
const count = (src: string, part: string) => src.split(part).length - 1

describe("worker 记镜像的用户轮", () => {
  it("SDK worker：一处记镜像（recordMirror，一轮一个 run 和单次请求连续对话的每一轮都走它），用户轮走 mirrorUserTurns", () => {
    const src = read("electron", "sdk-session-worker.ts")
    expect(count(src, "appendMirrorTurns(")).toBe(1)
    expect(count(src, "mirrorUserTurns(messages)")).toBe(1)
    expect(src).not.toContain('role: "user" as const')
  })

  it("Pi worker：两处记镜像（空回复兜底、正常回合），用户轮都走 mirrorUserTurns", () => {
    const src = read("electron", "llm-session-worker.ts")
    expect(count(src, "appendMirrorTurns(")).toBe(2)
    expect(count(src, "mirrorUserTurns(fresh)")).toBe(2)
    expect(src).not.toContain('role: "user" as const')
  })
})
