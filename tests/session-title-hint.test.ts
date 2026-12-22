/**
 * 会话标题让 AI 自己起（所有引擎统一，宿主不再单独花一次请求生成）：新会话没有标题时，每一轮提示词带一句起标题的提醒；
 * 起好后、用户改过名后不再带；项目会话、飞书、独立定时任务、访客都不带。
 * 走真实的提示词组装 + 真实的标题存取（临时数据目录），只桩掉 Electron / 配置 / daemon。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const h = vi.hoisted(() => ({
  userData: "",
  tasks: [] as unknown[],
  channels: {
    ch_fs: { id: "ch_fs", type: "feishu" },
    ch_app: { id: "ch_app", type: "app" },
  } as Record<string, { id: string; type: string }>,
}))

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd(), getPath: () => h.userData },
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock("../electron/config-store", () => ({
  getConfig: () => ({ digitalIdentity: "", daemonPort: 19528, channels: [] }),
  getChannel: (id?: string) => (id ? h.channels[id] : undefined),
}))
vi.mock("../electron/daemon-client", () => ({ readLockFile: () => null }))
vi.mock("../electron/cron-scheduler", () => ({ readTasksFromFile: () => h.tasks }))
vi.mock("../electron/ui-logger", () => ({ broadcastLog: () => {} }))

type Assembler = typeof import("../electron/prompt-assembler.js")
type Store = typeof import("../electron/app-chat-title-store.js")
let asm: Assembler
let store: Store

const APP = "ch_app|app_main::D:\\work\\a"
const MSGS = [{ text: "帮我查一下昨天的日志", messageId: "m1" }]

beforeEach(async () => {
  h.userData = fs.mkdtempSync(path.join(os.tmpdir(), "session-title-hint-"))
  h.tasks = []
  vi.resetModules()
  asm = await import("../electron/prompt-assembler.js")
  store = await import("../electron/app-chat-title-store.js")
})
afterEach(() => {
  fs.rmSync(h.userData, { recursive: true, force: true })
})

describe("sessionTitleHint：哪些会话的这一轮要提醒起标题", () => {
  it("应用内对话的新会话、还没有标题：带提醒，点明工具名、字数和不用告诉用户", () => {
    const hint = asm.sessionTitleHint({ sessionKey: APP })
    expect(hint).toBe(asm.SESSION_TITLE_HINT)
    expect(hint).toContain("set_session_title")
    expect(hint).toContain("16 个字")
    expect(hint).toContain("不用告诉用户")
  })

  it("已经有标题：不再带（AI 起好了、或用户手动改过名）", () => {
    expect(store.setAppChatTitleIfAbsent(APP, "查日志")).toBe(true)
    expect(asm.sessionTitleHint({ sessionKey: APP })).toBe("")
  })

  it("用户手动改名后同样不带", () => {
    store.renameAppChatTitle(APP, "我的名字")
    expect(asm.sessionTitleHint({ sessionKey: APP })).toBe("")
  })

  it("清空记录（标题被删）后又要提醒", () => {
    store.renameAppChatTitle(APP, "旧标题")
    expect(asm.sessionTitleHint({ sessionKey: APP })).toBe("")
    store.removeAppChatTitle(APP)
    expect(asm.sessionTitleHint({ sessionKey: APP })).toBe(asm.SESSION_TITLE_HINT)
  })

  it("项目会话：名字就是项目名，不带", () => {
    expect(asm.sessionTitleHint({ sessionKey: "ch_app|app_main::project_abc123" })).toBe("")
  })

  it("飞书会话、没有会话键、通道已删：不带", () => {
    expect(asm.sessionTitleHint({ sessionKey: "ch_fs|oc_main" })).toBe("")
    expect(asm.sessionTitleHint({})).toBe("")
    expect(asm.sessionTitleHint({ sessionKey: "ch_gone|app_main::D:\\work\\a" })).toBe("")
  })

  it("访客会话：它没有这个工具，不带", () => {
    expect(asm.sessionTitleHint({ sessionKey: APP, visitor: { skillAllow: [] } as never })).toBe("")
  })
})

describe("SDK 一轮的提示词里提醒放哪", () => {
  it("没标题时放在信封之后；有标题的提示词和不带提醒时完全一样", () => {
    const withHint = asm.assembleSdkWorkerTurnPrompt(MSGS, { sessionKey: APP })
    expect(withHint.endsWith(`</turn>\n\n${asm.SESSION_TITLE_HINT}`)).toBe(true)

    store.setAppChatTitleIfAbsent(APP, "查日志")
    const titled = asm.assembleSdkWorkerTurnPrompt(MSGS, { sessionKey: APP })
    expect(titled).not.toContain("set_session_title")
    expect(withHint.replace(`\n\n${asm.SESSION_TITLE_HINT}`, "")).toBe(titled)
  })

  it("连续对话：提醒在信封之后、等待提醒之前（等待提醒仍是最末一句）", () => {
    const LOOP = "[连续对话协议]"
    const p = asm.assembleSdkWorkerTurnPrompt(MSGS, { sessionKey: APP }, { loopProtocol: LOOP })
    const hintAt = p.indexOf(asm.SESSION_TITLE_HINT)
    expect(hintAt).toBeGreaterThan(p.indexOf("</turn>"))
    expect(hintAt).toBeLessThan(p.indexOf("（提醒：回复要用"))
    expect(p.endsWith("不要结束本回合。）")).toBe(true)
  })

  it("Pi 引擎的 assembleTurnPrompt 也带（所有引擎统一由会话内 AI 起标题，不再走宿主补全）", () => {
    const p = asm.assembleTurnPrompt(MSGS, { sessionKey: APP })
    expect(p.endsWith(`</turn>\n\n${asm.SESSION_TITLE_HINT}`)).toBe(true)
    expect(store.setAppChatTitleIfAbsent(APP, "查日志")).toBe(true)
    expect(asm.assembleTurnPrompt(MSGS, { sessionKey: APP })).not.toContain("set_session_title")
  })
})

describe("setAppChatTitleIfAbsent：只在没有标题时写", () => {
  it("第一次写入，之后（包括别的来源）不覆盖", () => {
    expect(store.setAppChatTitleIfAbsent(APP, "第一个")).toBe(true)
    expect(store.setAppChatTitleIfAbsent(APP, "第二个")).toBe(false)
    expect(Object.values(store.getAppChatTitles())).toEqual(["第一个"])
  })

  it("用户先改了名：AI 起的标题不覆盖", () => {
    store.renameAppChatTitle(APP, "用户起的名")
    expect(store.setAppChatTitleIfAbsent(APP, "AI 起的名")).toBe(false)
    expect(Object.values(store.getAppChatTitles())).toEqual(["用户起的名"])
  })

  it("整理成标题：去掉两头的引号和标点，只取第一行，最多 30 个字", () => {
    store.setAppChatTitleIfAbsent(APP, "「查昨天的日志」。\n多余的第二行")
    expect(Object.values(store.getAppChatTitles())).toEqual(["查昨天的日志"])
    store.removeAppChatTitle(APP)
    store.setAppChatTitleIfAbsent(APP, "长".repeat(50))
    expect(Array.from(Object.values(store.getAppChatTitles())[0]!)).toHaveLength(30)
  })

  it("空标题、全是标点的标题：不写", () => {
    expect(store.setAppChatTitleIfAbsent(APP, "   ")).toBe(false)
    expect(store.setAppChatTitleIfAbsent(APP, "。。。")).toBe(false)
    expect(store.getAppChatTitles()).toEqual({})
  })

  it("项目会话：不写，也不产生标题文件", () => {
    expect(store.setAppChatTitleIfAbsent("ch_app|app_main::project_abc123", "不该有")).toBe(false)
    expect(fs.existsSync(path.join(h.userData, "app-chat-titles.json"))).toBe(false)
  })

  it("写进文件，重新加载后还在", async () => {
    store.setAppChatTitleIfAbsent(APP, "查日志")
    vi.resetModules()
    const again = await import("../electron/app-chat-title-store.js")
    expect(Object.values(again.getAppChatTitles())).toEqual(["查日志"])
  })
})
