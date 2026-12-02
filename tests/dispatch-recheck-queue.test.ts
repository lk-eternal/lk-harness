import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { LOCK_FILE_NAME } from "../src/shared/constants"

/**
 * 调度拉起前重读队列：真实的 config-store + session-dispatcher，假 daemon 按次数返回队列。
 *
 * 事故（12-02 17:42）：巡检任务的会话回合刚结束、消息已确认，账本滚动期间主进程被同步文件操作卡住，
 * 调度拿着确认之前读到的队列快照，在 worker 退出后立刻拉起了一个没有消息可处理的 Agent，
 * 拉起时恰好网络失败，用户收到一张「Agent 启动失败，消息仍在队列」的卡。
 */

let userData = ""
let disk: Record<string, unknown> = {}
vi.mock("electron-store", () => ({
  default: class {
    constructor(opts: { defaults?: Record<string, unknown> }) {
      disk = structuredClone(opts.defaults ?? {})
    }
    get store() { return disk }
    set(patch: Record<string, unknown>) { Object.assign(disk, structuredClone(patch)) }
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

const engine = {
  listSessions: () => [],
  isRunning: () => false,
  failCooldownRemaining: () => 0,
  hasResumableSession: () => false,
  stop: vi.fn(async () => {}),
  setIdleHandler: () => {},
}
vi.mock("../electron/agent-engine/factory", async (orig) => {
  const actual = await orig<typeof import("../electron/agent-engine/factory")>()
  return { ...actual, getAllAgentEngines: () => [engine] as never }
})

const CH = "ch_f"
const WS = "D:\\ws\\recheck-main"
const SK = `${CH}|oc_main::${WS}`

type Chats = Array<{ sessionKey: string; chatType: string; hasPending?: boolean }>
let server: http.Server
let chatsBySnapshot: Chats[] = []
let chatIdsRequests = 0

beforeEach(async () => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "dispatch-recheck-"))
  chatsBySnapshot = []
  chatIdsRequests = 0
  server = http.createServer((req, res) => {
    req.on("data", () => {})
    req.on("end", () => {
      res.setHeader("content-type", "application/json")
      if (req.url === "/queue") return void res.end(JSON.stringify({ messages: [] }))
      if (req.url === "/queue-chat-ids") {
        const i = Math.min(chatIdsRequests, chatsBySnapshot.length - 1)
        chatIdsRequests++
        return void res.end(JSON.stringify({ chats: chatsBySnapshot[i] ?? [] }))
      }
      res.end(JSON.stringify({ ok: true, sessions: {} }))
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

async function boot() {
  vi.resetModules()
  const overrides = await import("../src/shared/session-overrides-store")
  overrides.initSessionOverridesStore(userData)
  const projects = await import("../src/shared/project-store")
  projects.initProjectStore(userData)
  const config = await import("../electron/config-store")
  config.saveConfig({
    channels: [{
      id: CH, name: "飞书", enabled: true, type: "feishu", agentResourceId: "", model: "auto", modelParams: "",
      othersModel: "", othersModelParams: "", mainUserEnabled: true, mainUserChatId: "oc_main",
      allowOthers: false, digitalIdentity: "", workspaceDir: WS,
    }] as never,
  })
  const dispatcher = await import("../electron/session-dispatcher")
  dispatcher.initSessionDispatcher()
  const logger = await import("../electron/ui-logger")
  logger.clearLogBuffer()
  return { dispatcher, logs: () => logger.getLogBuffer().join("\n") }
}

describe("调度拉起前重读队列", () => {
  it("快照里有这个会话、重读时队列已空：放弃拉起，不起 Agent", async () => {
    const { dispatcher, logs } = await boot()
    chatsBySnapshot = [
      [{ sessionKey: SK, chatType: "p2p", hasPending: false }],
      [],
    ]

    await dispatcher.dispatchSessionAgents()

    expect(chatIdsRequests).toBe(2)
    expect(logs()).toContain("拉起前重读队列已空，放弃本次拉起")
    expect(logs()).not.toContain("正在启动Agent")
  })

  it("重读时队列里仍有这个会话的消息：照常拉起", async () => {
    const { dispatcher, logs } = await boot()
    const still: Chats = [{ sessionKey: SK, chatType: "p2p", hasPending: true }]
    chatsBySnapshot = [still, still]

    await dispatcher.dispatchSessionAgents()

    expect(chatIdsRequests).toBe(2)
    expect(logs()).toContain("正在启动Agent")
    expect(logs()).not.toContain("放弃本次拉起")
  })

  it("重读时队列里只剩别的会话的消息：这个会话照样放弃（按会话键判断，不是看队列空不空）", async () => {
    const { dispatcher, logs } = await boot()
    chatsBySnapshot = [
      [{ sessionKey: SK, chatType: "p2p", hasPending: false }],
      [{ sessionKey: `${CH}|oc_other::${WS}`, chatType: "p2p", hasPending: true }],
    ]

    await dispatcher.dispatchSessionAgents()

    expect(logs()).toContain(`[Agent] ${SK} 拉起前重读队列已空`)
    expect(logs()).not.toContain("正在启动Agent")
  })
})
