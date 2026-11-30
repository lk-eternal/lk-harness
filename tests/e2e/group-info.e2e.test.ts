/**
 * 端到端（真实 daemon 进程）：/api/group-info 接通了——按聊天键找到通道，通道不是飞书（或没连上）时如实说取不到，不报错。
 * 取到群信息的各种情况在 tests/group-info.test.ts（那里能给假的飞书客户端）。
 * 用 `npm run test:e2e` 运行；不在默认的 `npm test` 里。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { startIsolatedDaemon, type IsolatedDaemon } from "../helpers/isolated-daemon"

let d: IsolatedDaemon

beforeEach(async () => { d = await startIsolatedDaemon() })
afterEach(async () => { await d?.stop() })

describe("POST /api/group-info", () => {
  it("聊天键里的通道不是飞书：ok=false 带原因", async () => {
    const r = await d.post("/api/group-info", { chatId: "ch_test|oc_g1" })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("不是飞书通道")
  })

  it("没有这个通道、没带聊天键：同样 ok=false，不报错", async () => {
    expect((await d.post("/api/group-info", { chatId: "ch_gone|oc_g1" })).ok).toBe(false)
    expect((await d.post("/api/group-info", {})).ok).toBe(false)
  })
})
