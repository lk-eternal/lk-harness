import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

/**
 * 会话摘要标题的生成入口：
 * - Pi 等其他引擎：普通会话照常用引擎补全生成；
 * - Cursor SDK 引擎：不再单独花一次请求，AI 自己调 set_session_title 起名，到点没起才用第一条消息的开头兜底；
 * - 项目会话任何引擎都不起（它的名字就是项目名）。
 * 真实的 app-chat-title + 真实的标题文件（临时数据目录）；只把 electron、通道配置、引擎、日志顶掉。
 * 引擎的 complete 记着被调了几次——项目会话、SDK 会话一次都不该调，那是白花的一次模型调用。
 */

let userData = ""
let engineKind = "llm"
const complete = vi.fn(async () => ({ ok: true as const, text: "查日志" }))

vi.mock("electron", () => ({
  app: { getPath: () => userData },
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock("../electron/config-store", () => ({
  getChannel: (id: string) => (id ? { id, type: "app", agentResourceId: "r1", model: "m1" } : undefined),
  getAgentResource: () => ({ id: "r1", type: "llm-custom", name: "r1" }),
}))
vi.mock("../electron/agent-engine", () => ({
  getAgentEngine: () => ({ kind: engineKind, complete }),
}))
vi.mock("../electron/ui-logger", () => ({ broadcastLog: () => {} }))

type Title = typeof import("../electron/app-chat-title")
async function load(): Promise<Title> {
  vi.resetModules()
  return await import("../electron/app-chat-title")
}

const DIR = "ch_app|chat::D:\\work\\a"
const PROJECT = "ch_app|chat::project_abc123"

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "app-chat-title-"))
  engineKind = "llm"
  complete.mockClear()
})
afterEach(() => {
  vi.useRealTimers()
  fs.rmSync(userData, { recursive: true, force: true })
})

describe("ensureAppChatTitle：谁会生成摘要标题", () => {
  it("普通会话：取第一条消息生成标题并存下来", async () => {
    const title = await load()
    const load1 = vi.fn(async () => "帮我查一下昨天的日志")
    await title.ensureAppChatTitle(DIR, load1)
    expect(load1).toHaveBeenCalledTimes(1)
    expect(complete).toHaveBeenCalledTimes(1)
    expect(Object.values(title.getAppChatTitles())).toEqual(["查日志"])
  })

  it("项目会话：不取第一条消息、不调模型、不存标题", async () => {
    const title = await load()
    const load1 = vi.fn(async () => "帮我整理一下需求")
    await title.ensureAppChatTitle(PROJECT, load1)
    expect(load1).not.toHaveBeenCalled()
    expect(complete).not.toHaveBeenCalled()
    expect(title.getAppChatTitles()).toEqual({})
    expect(fs.existsSync(path.join(userData, "app-chat-titles.json"))).toBe(false)
  })

  it("项目会话不生成不影响同一时间的普通会话", async () => {
    const title = await load()
    await Promise.all([
      title.ensureAppChatTitle(PROJECT, async () => "项目里的第一句"),
      title.ensureAppChatTitle(DIR, async () => "普通会话的第一句"),
    ])
    expect(complete).toHaveBeenCalledTimes(1)
    expect(Object.keys(title.getAppChatTitles())).toHaveLength(1)
  })
})

describe("Cursor SDK 引擎：标题让 AI 自己起，不单独花一次请求", () => {
  beforeEach(() => {
    engineKind = "cursor-sdk"
    vi.useFakeTimers()
  })

  it("一次模型调用都不发；等不到 AI 起标题，到点用第一条消息的开头兜底", async () => {
    const title = await load()
    const done = title.ensureAppChatTitle(DIR, async () => "帮我查一下昨天的日志")
    await vi.advanceTimersByTimeAsync(title.SDK_TITLE_FALLBACK_MS - 1000)
    expect(title.getAppChatTitles()).toEqual({})
    await vi.advanceTimersByTimeAsync(2000)
    await done
    expect(complete).not.toHaveBeenCalled()
    expect(Object.values(title.getAppChatTitles())).toEqual(["帮我查一下昨天的日志"])
  })

  it("AI 在这之前自己起了标题：保留 AI 的，兜底不覆盖", async () => {
    const title = await load()
    const done = title.ensureAppChatTitle(DIR, async () => "帮我查一下昨天的日志")
    await vi.advanceTimersByTimeAsync(5000)
    expect(title.setAppChatTitleIfAbsent(DIR, "查日志")).toBe(true)
    await vi.advanceTimersByTimeAsync(title.SDK_TITLE_FALLBACK_MS)
    await done
    expect(Object.values(title.getAppChatTitles())).toEqual(["查日志"])
    expect(complete).not.toHaveBeenCalled()
  })

  it("等的时候用户手动改了名：兜底作废，用户的名字不动", async () => {
    const title = await load()
    const done = title.ensureAppChatTitle(DIR, async () => "帮我查一下昨天的日志")
    await vi.advanceTimersByTimeAsync(5000)
    title.renameAppChatTitle(DIR, "我的名字")
    await vi.advanceTimersByTimeAsync(title.SDK_TITLE_FALLBACK_MS)
    await done
    expect(Object.values(title.getAppChatTitles())).toEqual(["我的名字"])
  })

  it("等的时候清空了记录：兜底作废，不会把旧的第一句又写回去", async () => {
    const title = await load()
    const done = title.ensureAppChatTitle(DIR, async () => "帮我查一下昨天的日志")
    await vi.advanceTimersByTimeAsync(5000)
    title.removeAppChatTitle(DIR)
    await vi.advanceTimersByTimeAsync(title.SDK_TITLE_FALLBACK_MS)
    await done
    expect(title.getAppChatTitles()).toEqual({})
  })

  it("等的时候又发了消息：不会另起一份等待", async () => {
    const title = await load()
    const load1 = vi.fn(async () => "第一句")
    const first = title.ensureAppChatTitle(DIR, load1)
    await vi.advanceTimersByTimeAsync(1000)
    await title.ensureAppChatTitle(DIR, load1)
    expect(load1).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(title.SDK_TITLE_FALLBACK_MS)
    await first
    expect(Object.values(title.getAppChatTitles())).toEqual(["第一句"])
  })

  it("项目会话：不等待、不存标题", async () => {
    const title = await load()
    const load1 = vi.fn(async () => "项目里的第一句")
    await title.ensureAppChatTitle(PROJECT, load1)
    expect(load1).not.toHaveBeenCalled()
    expect(title.getAppChatTitles()).toEqual({})
  })
})

describe("fallbackTitle：兜底标题", () => {
  it("取第一行；跳过 [图片已保存: …] 这样的附件占位行", async () => {
    const title = await load()
    expect(title.fallbackTitle("[图片已保存: C:\\a\\b.png]\n那断线重连后有没有额外算次数")).toBe("那断线重连后有没有额外算次数")
    expect(title.fallbackTitle("\n\n第一行\n第二行")).toBe("第一行")
  })

  it("超过 16 个字截断加省略号；空消息得空串（不写标题）", async () => {
    const title = await load()
    expect(title.fallbackTitle("一二三四五六七八九十一二三四五六七八")).toBe("一二三四五六七八九十一二三四五六…")
    expect(title.fallbackTitle("")).toBe("")
  })
})
