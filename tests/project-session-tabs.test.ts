import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as http from "node:http"
import * as os from "node:os"
import * as path from "node:path"
import { LOCK_FILE_NAME } from "../src/shared/constants"
import { makeChatKey } from "../src/shared/channel-types"
import type { Project, ProjectBinding } from "../src/shared/project-types"

/**
 * 工作台会话树里的项目会话：项目接入了几个通道 / 群，就在每个通道下各列一条，空闲的也列（要在界面上换模型）。
 * 以前只列「接入了通道主聊天」的项目，只接了专属群的项目、被可切换清单前 8 条截掉的项目，空闲时都看不到。
 * 真实的 config-store + project-store + session-dispatcher 会话树；只顶掉落盘的 electron-store、electron、假 daemon 和运行中的引擎。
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
vi.mock("../electron/agent-engine/factory", async (orig) => {
  const actual = await orig<typeof import("../electron/agent-engine/factory")>()
  const engine = { listSessions: () => [], isRunning: () => false, setIdleHandler: () => {} }
  return { ...actual, getAllAgentEngines: () => [engine] as never }
})

const APP = "ch_app"
const FS = "ch_fs"
/** 没开主用户的飞书通道：只有项目专属群 */
const FS_NOMAIN = "ch_fs_nomain"
const APP_CHAT = makeChatKey(APP, "app_main")
const FS_CHAT = makeChatKey(FS, "ou_main")
const GROUP_A = makeChatKey(FS, "oc_group_a")
const GROUP_B = makeChatKey(FS, "oc_group_b")
const GROUP_NOMAIN = makeChatKey(FS_NOMAIN, "oc_group_c")

// 项目 id 必须是十六进制（会话键里的 ::project_<id> 靠它认）
const ONLY_GROUP = "aaaa11112222"
const BOTH = "bbbb33334444"
const NO_BINDING = "cccc55556666"
const ARCHIVED_GROUP = "dddd77778888"
const NOMAIN_GROUP = "eeee9999aaaa"

const sk = (chat: string, id: string) => `${chat}::project_${id}`

let server: http.Server

beforeEach(async () => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "project-session-tabs-"))
  server = http.createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify(req.url === "/api/active-sessions" ? { sessions: {} } : { ok: true }))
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

function channel(id: string, type: "app" | "feishu", main: boolean) {
  return {
    id, name: id, enabled: true, type, agentResourceId: "", model: "auto", modelParams: "",
    othersModel: "", othersModelParams: "", allowOthers: false, digitalIdentity: "", workspaceDir: "",
    mainUserEnabled: main, mainUserChatId: main ? (type === "app" ? "app_main" : "ou_main") : "",
  }
}

function project(id: string, name: string, bindings: ProjectBinding[], over: Partial<Project> = {}): Project {
  return { id, name, goal: "", worktreePath: path.join(os.tmpdir(), id), createdAt: 1, updatedAt: 1, bindings, ...over }
}

async function boot() {
  vi.resetModules()
  const overrides = await import("../src/shared/session-overrides-store")
  overrides.initSessionOverridesStore(userData)
  const config = await import("../electron/config-store")
  config.saveConfig({
    channels: [channel(APP, "app", true), channel(FS, "feishu", true), channel(FS_NOMAIN, "feishu", false)] as never,
    favWorkspacesMigrated: true,
  })
  const store = await import("../src/shared/project-store")
  store.initProjectStore(userData)
  store.saveProject(project(ONLY_GROUP, "只接了群", [{ kind: "group", channelId: FS, chatKey: GROUP_A }]))
  store.saveProject(project(BOTH, "主聊天加群", [
    { kind: "main", channelId: APP },
    { kind: "main", channelId: FS },
    { kind: "group", channelId: FS, chatKey: GROUP_B },
  ]))
  store.saveProject(project(NO_BINDING, "没接入任何入口", []))
  store.saveProject(project(ARCHIVED_GROUP, "归档的群项目", [{ kind: "group", channelId: FS, chatKey: GROUP_A }], { archivedAt: 5 }))
  store.saveProject(project(NOMAIN_GROUP, "没开主用户的通道里的群", [{ kind: "group", channelId: FS_NOMAIN, chatKey: GROUP_NOMAIN }]))
  const dispatcher = await import("../electron/session-dispatcher")
  dispatcher.initSessionDispatcher()
  const tabsOf = async (channelId: string) => {
    const tree = await dispatcher.listDashboardTree()
    expect(tree.error, "会话树报错（没读到 daemon 锁文件）").toBeUndefined()
    return tree.channels.find((c) => c.channelId === channelId)!.mainTabs
  }
  return { tabsOf, store }
}

describe("工作台会话树：项目会话列在它接入的每个通道下面", () => {
  it("只接了专属群的项目：空闲时也列在群所属的通道下，类型是项目、不能激活（入口是群，主聊天里切不过去）", async () => {
    const { tabsOf } = await boot()
    const tab = (await tabsOf(FS)).find((t) => t.sessionKey === sk(GROUP_A, ONLY_GROUP))
    expect(tab).toMatchObject({ kind: "project", label: "只接了群", running: false, current: false, removable: true, activatable: false })
  })

  it("项目接入了几个通道，就在每个通道下各有一条：主聊天会话键各用各通道的主聊天", async () => {
    const { tabsOf } = await boot()
    const app = (await tabsOf(APP)).filter((t) => t.kind === "project").map((t) => t.sessionKey)
    expect(app).toEqual([sk(APP_CHAT, BOTH)])
    const fsKeys = (await tabsOf(FS)).filter((t) => t.sessionKey.includes(`project_${BOTH}`)).map((t) => t.sessionKey).sort()
    expect(fsKeys).toEqual([sk(FS_CHAT, BOTH), sk(GROUP_B, BOTH)].sort())
  })

  it("主聊天的项目会话照旧能激活（没有 activatable 字段）；同一项目在一个通道下有主聊天和群两条时，群的那条带后缀分清", async () => {
    const { tabsOf } = await boot()
    const tabs = await tabsOf(FS)
    const main = tabs.find((t) => t.sessionKey === sk(FS_CHAT, BOTH))!
    const group = tabs.find((t) => t.sessionKey === sk(GROUP_B, BOTH))!
    expect(main.label).toBe("主聊天加群")
    expect(main).not.toHaveProperty("activatable")
    expect(group.label).toBe("主聊天加群（专属群）")
    expect(group.activatable).toBe(false)
  })

  it("没接入任何入口的项目：哪个通道下都没有（只在设置页里看得到）", async () => {
    const { tabsOf } = await boot()
    for (const c of [APP, FS, FS_NOMAIN]) {
      expect((await tabsOf(c)).map((t) => t.sessionKey).filter((k) => k.includes(`project_${NO_BINDING}`))).toEqual([])
    }
  })

  it("群所属的通道没开主用户（没有主聊天）：主聊天的会话列不出来，群里的项目会话照列", async () => {
    const { tabsOf } = await boot()
    const tabs = await tabsOf(FS_NOMAIN)
    expect(tabs.map((t) => t.sessionKey)).toEqual([sk(GROUP_NOMAIN, NOMAIN_GROUP)])
    expect(tabs[0]).toMatchObject({ kind: "project", activatable: false })
  })

  it("归档的项目还在列表里，标上 archived", async () => {
    const { tabsOf } = await boot()
    const tab = (await tabsOf(FS)).find((t) => t.sessionKey === sk(GROUP_A, ARCHIVED_GROUP))
    expect(tab).toMatchObject({ kind: "project", archived: true, activatable: false })
  })

  it("项目会话不串通道：飞书的群项目不会出现在应用内通道下", async () => {
    const { tabsOf } = await boot()
    const appKeys = (await tabsOf(APP)).map((t) => t.sessionKey)
    expect(appKeys.some((k) => k.includes("oc_group_a") || k.includes("oc_group_b"))).toBe(false)
  })

  it("通道换了主用户：主聊天的项目会话跟着现在的主聊天走，不列入口上记的旧会话键", async () => {
    const { tabsOf, store } = await boot()
    const p = store.getProject(BOTH)!
    p.bindings = [{ kind: "main", channelId: FS, sessionKey: sk(makeChatKey(FS, "ou_old_main"), BOTH) }]
    store.saveProject(p)
    const keys = (await tabsOf(FS)).map((t) => t.sessionKey).filter((k) => k.includes(`project_${BOTH}`))
    expect(keys).toEqual([sk(FS_CHAT, BOTH)])
  })

  it("已删项目留在路由表里的登记不进会话列表（不再冒出只剩项目 id 当名字、删不掉的幽灵行）；项目还在的照列", async () => {
    const { tabsOf } = await boot()
    const entries = await import("../src/shared/session-entry-paths")
    const GONE = "ffff00001111"
    const routing = entries.globalRoutingPath(userData)
    fs.mkdirSync(path.dirname(routing), { recursive: true })
    fs.writeFileSync(routing, JSON.stringify({
      // NO_BINDING 项目还在（只是没接入任何入口），它在路由表里的登记照旧列出；GONE 项目已经没了
      sessionToChat: { [sk(FS_CHAT, GONE)]: FS_CHAT, [sk(FS_CHAT, NO_BINDING)]: FS_CHAT },
    }))
    const keys = (await tabsOf(FS)).map((t) => t.sessionKey)
    expect(keys).not.toContain(sk(FS_CHAT, GONE))
    expect(keys).toContain(sk(FS_CHAT, NO_BINDING))
  })

  it("可切换清单只截前 8 条：项目多了也不丢（工作台按入口补全）", async () => {
    const { tabsOf, store } = await boot()
    const ids = Array.from({ length: 10 }, (_, i) => `f${i}0000000000a`.slice(0, 12))
    for (const id of ids) store.saveProject(project(id, `项目${id}`, [{ kind: "main", channelId: APP }]))
    const keys = (await tabsOf(APP)).filter((t) => t.kind === "project").map((t) => t.sessionKey)
    for (const id of ids) expect(keys).toContain(sk(APP_CHAT, id))
  })
})
