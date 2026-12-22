import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { LOCK_FILE_NAME } from "../src/shared/constants"

/**
 * 删除 / 重新回答时的忙闲判断：真实的 config-store + session-dispatcher，假引擎、假 daemon。
 * 回复完 Agent 进程仍挂着等下一条，「进程在跑」不等于「会话忙」。
 */

let userData = ""
vi.mock("electron-store", () => ({
  default: class {
    store: Record<string, unknown>
    constructor(opts: { defaults?: Record<string, unknown> }) { this.store = structuredClone(opts.defaults ?? {}) }
    set(patch: Record<string, unknown>) { Object.assign(this.store, structuredClone(patch)) }
  },
}))
vi.mock("electron", () => ({
  app: { getPath: () => userData, getVersion: () => "0", isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {}, on: () => {} },
  shell: {},
  dialog: {},
  safeStorage: { isEncryptionAvailable: () => false },
}))

let agentAlive = false
let inTurn = false
const steps: string[] = []

vi.mock("../electron/session-turn", () => ({ isSessionInTurn: async () => inTurn }))
const engine = {
  listSessions: () => [],
  isRunning: () => agentAlive,
  stop: async () => { steps.push("stop"); agentAlive = false },
  resetSessionContext: () => { steps.push("reset") },
  setIdleHandler: () => {},
}
vi.mock("../electron/agent-engine/factory", async (orig) => {
  const actual = await orig<typeof import("../electron/agent-engine/factory")>()
  return { ...actual, getAllAgentEngines: () => [engine] as never }
})

const SK = "ch_app|app::D:\\ws\\truncate"
let server: http.Server

beforeEach(async () => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "truncate-idle-"))
  agentAlive = false
  inTurn = false
  steps.length = 0
  server = http.createServer((req, res) => {
    req.on("data", () => {})
    req.on("end", () => {
      res.setHeader("content-type", "application/json")
      if (req.url === "/queue") return void res.end(JSON.stringify({ messages: [] }))
      if (req.url === "/api/app-chat/truncate-apply") steps.push("apply")
      res.end(JSON.stringify({ ok: true, removedCount: 2 }))
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const { port } = server.address() as { port: number }
  fs.writeFileSync(path.join(userData, LOCK_FILE_NAME), JSON.stringify({ pid: 1, port, version: "test" }))
})

afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()))
  fs.rmSync(userData, { recursive: true, force: true })
})

async function truncate() {
  vi.resetModules()
  const { truncateAppChatConversation } = await import("../electron/session-dispatcher")
  return truncateAppChatConversation(SK, "u1", "delete")
}

describe("删除 / 重新回答：只在真正回复时拦截", () => {
  it("回复完还挂着的 Agent：先停掉，再清上下文、截界面记录", async () => {
    agentAlive = true
    expect(await truncate()).toEqual({ ok: true, removedCount: 2 })
    expect(steps).toEqual(["stop", "reset", "apply"])
  })

  it("回合进行中：拒绝，什么都不动", async () => {
    agentAlive = true
    inTurn = true
    expect(await truncate()).toMatchObject({ ok: false, error: expect.stringContaining("正在处理") })
    expect(steps).toEqual([])
  })

  it("没有 Agent 在跑：直接截断", async () => {
    expect(await truncate()).toMatchObject({ ok: true })
    expect(steps).toEqual(["reset", "apply"])
  })
})
