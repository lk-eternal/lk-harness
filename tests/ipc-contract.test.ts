import { describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"

/**
 * preload 暴露给界面的每个 IPC 通道，主进程都得有对应的 handler；界面类型声明里也得有对应的方法。
 * 少了任何一处，调用要么永远挂着（invoke 没有 handler 会抛 "No handler registered"），要么 TS 通过不了。
 * 这类接线没法靠单测覆盖业务逻辑，至少把「名字对得上」钉住。
 */

const ROOT = path.resolve(__dirname, "..")
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8")

function electronSources(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (full.endsWith(".ts")) out.push(full)
    }
  }
  walk(path.join(ROOT, "electron"))
  return out
}

const preload = read("electron/preload.ts")
const invoked = [...preload.matchAll(/ipcRenderer\.(?:invoke|sendSync)\(\s*"([^"]+)"/g)].map((m) => m[1])
const handled = new Set(
  electronSources().flatMap((f) => [...fs.readFileSync(f, "utf8").matchAll(/ipcMain\.(?:handle|on)\(\s*"([^"]+)"/g)].map((m) => m[1])),
)

describe("IPC 接线", () => {
  it("preload 里调用的每个通道，主进程都注册了 handler", () => {
    expect(invoked.length).toBeGreaterThan(100)
    expect(invoked.filter((c) => !handled.has(c))).toEqual([])
  })

  it("对话页「这个会话的定时」和删会话前的任务名单：三个方法在 preload / 主进程 / 界面类型里都有，且各调各的通道", () => {
    const envDts = read("src/renderer/env.d.ts")
    const expectChannel: Record<string, string> = {
      getSessionSchedules: "scheduled-tasks:for-session",
      deleteScheduledTask: "scheduled-tasks:delete",
      listTasksBoundToDelete: "scheduled-tasks:bound-to-delete",
    }
    for (const [method, channel] of Object.entries(expectChannel)) {
      expect(envDts, `env.d.ts 缺 ${method}`).toMatch(new RegExp(`\\b${method}\\(`))
      expect(handled.has(channel), `主进程没注册 ${channel}`).toBe(true)
      const start = preload.indexOf(`\n  ${method}: `)
      expect(start, `preload 缺 ${method}`).toBeGreaterThan(-1)
      const rest = preload.slice(start + 1)
      const next = rest.slice(1).search(/\n  \w+: /)
      const block = next < 0 ? rest : rest.slice(0, next + 1)
      expect([...block.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]), method).toEqual([channel])
    }
  })

  it("定时任务运行记录：读取方法在 preload / 主进程 / 界面类型里都有，且调的是 scheduled-tasks:get-runs", () => {
    const envDts = read("src/renderer/env.d.ts")
    expect(envDts, "env.d.ts 缺 getScheduledTaskRuns").toMatch(/\bgetScheduledTaskRuns\(/)
    expect(handled.has("scheduled-tasks:get-runs"), "主进程没注册 scheduled-tasks:get-runs").toBe(true)
    const start = preload.indexOf("\n  getScheduledTaskRuns: ")
    expect(start, "preload 缺 getScheduledTaskRuns").toBeGreaterThan(-1)
    const rest = preload.slice(start + 1)
    const next = rest.slice(1).search(/\n  \w+: /)
    const block = next < 0 ? rest : rest.slice(0, next + 1)
    expect([...block.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1])).toEqual(["scheduled-tasks:get-runs"])
  })

  it("右键菜单：popupMenu 在 preload / 主进程 / 界面类型里都有，调的是 ui:popup-menu", () => {
    const envDts = read("src/renderer/env.d.ts")
    expect(envDts, "env.d.ts 缺 popupMenu").toMatch(/\bpopupMenu\(/)
    expect(handled.has("ui:popup-menu"), "主进程没注册 ui:popup-menu").toBe(true)
    const start = preload.indexOf("\n  popupMenu: ")
    expect(start, "preload 缺 popupMenu").toBeGreaterThan(-1)
    const rest = preload.slice(start + 1)
    const next = rest.slice(1).search(/\n  \w+: /)
    const block = next < 0 ? rest : rest.slice(0, next + 1)
    expect([...block.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1])).toEqual(["ui:popup-menu"])
  })

  it("会话管理页的 9 个通道：preload 和主进程一一对应", () => {
    const pre = invoked.filter((c) => c.startsWith("session-manager:")).sort()
    const main = [...handled].filter((c) => c.startsWith("session-manager:")).sort()
    expect(pre).toEqual([
      "session-manager:channel-impact-clear",
      "session-manager:channel-impact-preview",
      "session-manager:channel-impact-stop",
      "session-manager:cleanup-preview",
      "session-manager:cleanup-run",
      "session-manager:delete",
      "session-manager:list",
      "session-manager:reset",
      "session-manager:restore-default",
    ])
    expect(main).toEqual(pre)
  })

  it("会话管理页的方法在 preload 和界面类型声明里都有，且名字一致", () => {
    const envDts = read("src/renderer/env.d.ts")
    for (const name of ["listManagedSessions", "restoreSessionDefault", "resetManagedSession", "deleteManagedSession", "previewSessionCleanup", "runSessionCleanup", "previewChannelModelImpact", "clearOthersModelOverrides", "stopOthersFollowingDefault"]) {
      expect(preload, `preload 缺 ${name}`).toMatch(new RegExp(`\\b${name}:\\s*\\(`))
      expect(envDts, `env.d.ts 缺 ${name}`).toMatch(new RegExp(`\\b${name}\\(`))
    }
  })

  it("每个会话管理页方法调用的是它对应的通道（不是串了线）", () => {
    const expectChannel: Record<string, string> = {
      listManagedSessions: "session-manager:list",
      restoreSessionDefault: "session-manager:restore-default",
      resetManagedSession: "session-manager:reset",
      deleteManagedSession: "session-manager:delete",
      previewSessionCleanup: "session-manager:cleanup-preview",
      runSessionCleanup: "session-manager:cleanup-run",
      previewChannelModelImpact: "session-manager:channel-impact-preview",
      clearOthersModelOverrides: "session-manager:channel-impact-clear",
      stopOthersFollowingDefault: "session-manager:channel-impact-stop",
    }
    for (const [method, channel] of Object.entries(expectChannel)) {
      // 取这个方法自己的那一段（到下一个顶层属性为止），再看它调用的通道
      const start = preload.indexOf(`\n  ${method}: `)
      expect(start, `preload 缺 ${method}`).toBeGreaterThan(-1)
      const rest = preload.slice(start + 1)
      const next = rest.slice(1).search(/\n  \w+: /)
      const block = next < 0 ? rest : rest.slice(0, next + 1)
      expect([...block.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]), method).toEqual([channel])
    }
  })

  it("回复完成通知：界面 → 主进程（send）和主进程 → 界面（推送）的通道名两头对得上，界面类型里也有", () => {
    const envDts = read("src/renderer/env.d.ts")
    // 界面告诉主进程用户正看着哪个会话：preload 用 send，主进程用 ipcMain.on 接
    expect(preload).toMatch(/appChatViewing:[^\n]*ipcRenderer\.send\("app-chat:viewing"/)
    expect(handled.has("app-chat:viewing"), "主进程没接 app-chat:viewing").toBe(true)
    // 点通知后主进程推给界面要打开的会话：主进程 webContents.send，preload 订阅同一个通道
    expect(preload).toMatch(/ipcRenderer\.on\("app-chat:open-session"/)
    expect(read("electron/app-chat-notify.ts")).toMatch(/webContents\.send\("app-chat:open-session"/)
    for (const method of ["appChatViewing", "onAppChatOpenSession"]) {
      expect(envDts, `env.d.ts 缺 ${method}`).toMatch(new RegExp(`\\b${method}\\(`))
    }
  })

  it("会话切分支：读/切两个 invoke 通道和一个「分支变了」推送通道，三头（preload / 主进程 / 界面类型）对得上", () => {
    const envDts = read("src/renderer/env.d.ts")
    const expectChannel: Record<string, string> = {
      appChatListBranches: "app-chat:list-branches",
      appChatSwitchBranch: "app-chat:switch-branch",
    }
    for (const [method, channel] of Object.entries(expectChannel)) {
      expect(envDts, `env.d.ts 缺 ${method}`).toMatch(new RegExp(`\\b${method}\\(`))
      expect(handled.has(channel), `主进程没注册 ${channel}`).toBe(true)
      const start = preload.indexOf(`\n  ${method}: `)
      expect(start, `preload 缺 ${method}`).toBeGreaterThan(-1)
      const rest = preload.slice(start + 1)
      const next = rest.slice(1).search(/\n  \w+: /)
      const block = next < 0 ? rest : rest.slice(0, next + 1)
      expect([...block.matchAll(/ipcRenderer\.invoke\("([^"]+)"/g)].map((m) => m[1]), method).toEqual([channel])
    }
    // 主进程推、preload 订阅同一个通道；订阅返回取消函数（界面 effect 清理要用）
    expect(read("electron/app-chat.ts")).toMatch(/webContents\.send\("app-chat:branch-changed"/)
    const start = preload.indexOf("\n  onAppChatBranchChanged: ")
    expect(start, "preload 缺 onAppChatBranchChanged").toBeGreaterThan(-1)
    const block = preload.slice(start, start + 400)
    expect(block).toMatch(/ipcRenderer\.on\("app-chat:branch-changed"/)
    expect(block).toMatch(/removeListener\("app-chat:branch-changed"/)
    expect(envDts, "env.d.ts 缺 onAppChatBranchChanged").toMatch(/\bonAppChatBranchChanged\(/)
  })
})
