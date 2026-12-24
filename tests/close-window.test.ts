import * as fs from "node:fs"
import * as path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  closeHidesDockOrTaskbar,
  closeHidesToTray,
  isCloseWindowAction,
  trayOnlyCloseOption,
  trayOnlyCloseSupported,
} from "../src/shared/close-window"
import {
  hideDockAndTaskbar,
  hideMainWindowToTray,
  isDockOrTaskbarHidden,
  revealMainWindow,
  showDockAndTaskbar,
  type DockController,
  type RevealableWindow,
} from "../electron/close-window"

const ROOT = path.resolve(__dirname, "..")
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8")

function fakeDock(): DockController & { hide: ReturnType<typeof vi.fn>; show: ReturnType<typeof vi.fn> } {
  return { hide: vi.fn(), show: vi.fn() }
}

function fakeWindow(over: Partial<RevealableWindow> = {}): RevealableWindow & {
  hide: ReturnType<typeof vi.fn>
  setSkipTaskbar: ReturnType<typeof vi.fn>
  restore: ReturnType<typeof vi.fn>
  show: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
} {
  return {
    hide: vi.fn(),
    setSkipTaskbar: vi.fn(),
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn(),
    ...over,
  }
}

describe("关闭主窗口选项", () => {
  it("原有三个选项仍然合法，新增 trayOnly", () => {
    expect(isCloseWindowAction("ask")).toBe(true)
    expect(isCloseWindowAction("minimize")).toBe(true)
    expect(isCloseWindowAction("quit")).toBe(true)
    expect(isCloseWindowAction("trayOnly")).toBe(true)
    expect(isCloseWindowAction("hide")).toBe(false)
  })

  it("minimize 和 trayOnly 都会把窗口收到托盘；只有 trayOnly 藏程序坞 / 任务栏", () => {
    expect(closeHidesToTray("minimize")).toBe(true)
    expect(closeHidesToTray("trayOnly")).toBe(true)
    expect(closeHidesToTray("ask")).toBe(false)
    expect(closeHidesToTray("quit")).toBe(false)
    expect(closeHidesDockOrTaskbar("trayOnly")).toBe(true)
    expect(closeHidesDockOrTaskbar("minimize")).toBe(false)
  })

  it("设置文案按系统区分程序坞和任务栏", () => {
    expect(trayOnlyCloseOption("darwin").title).toBe("总是缩到托盘，并隐藏程序坞")
    expect(trayOnlyCloseOption("win32").title).toBe("总是缩到托盘，并隐藏任务栏")
  })

  it("只有 macOS / Windows 支持 trayOnly，其他平台不给出这个选项", () => {
    expect(trayOnlyCloseSupported("darwin")).toBe(true)
    expect(trayOnlyCloseSupported("win32")).toBe(true)
    expect(trayOnlyCloseSupported("linux")).toBe(false)
    expect(trayOnlyCloseSupported("")).toBe(false)
  })
})

describe("程序坞 / 任务栏显隐", () => {
  it("macOS：藏、露都走 dock，不碰任务栏接口", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideDockAndTaskbar("darwin", dock, win)
    expect(dock.hide).toHaveBeenCalledTimes(1)
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()
    showDockAndTaskbar("darwin", dock, win)
    expect(dock.show).toHaveBeenCalledTimes(1)
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()
  })

  it("Windows：藏、露都走 setSkipTaskbar", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideDockAndTaskbar("win32", dock, win)
    expect(win.setSkipTaskbar).toHaveBeenCalledWith(true)
    expect(dock.hide).not.toHaveBeenCalled()
    showDockAndTaskbar("win32", dock, win)
    expect(win.setSkipTaskbar).toHaveBeenCalledWith(false)
    expect(dock.show).not.toHaveBeenCalled()
  })

  it("Linux：Electron 无藏图标能力，藏、露都不做事", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideDockAndTaskbar("linux", dock, win)
    showDockAndTaskbar("linux", dock, win)
    expect(dock.hide).not.toHaveBeenCalled()
    expect(dock.show).not.toHaveBeenCalled()
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()
  })
})

describe("关窗与重新打开", () => {
  beforeEach(() => {
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "darwin", fakeDock())
    revealMainWindow(win, "darwin", fakeDock())
  })

  it("trayOnly：先藏窗口，再藏程序坞", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "darwin", dock)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(dock.hide).toHaveBeenCalledTimes(1)
    expect(isDockOrTaskbarHidden()).toBe(true)
  })

  it("minimize：只藏窗口，程序坞和任务栏保持原样", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "minimize", "darwin", dock)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(dock.hide).not.toHaveBeenCalled()
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()
    expect(isDockOrTaskbarHidden()).toBe(false)
  })

  it("trayOnly 之后从托盘打开：先恢复程序坞，再显示并聚焦窗口", () => {
    const dock = fakeDock()
    const win = fakeWindow({ isMinimized: () => true })
    hideMainWindowToTray(win, "trayOnly", "darwin", dock)
    revealMainWindow(win, "darwin", dock)
    expect(dock.show).toHaveBeenCalledTimes(1)
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
    expect(isDockOrTaskbarHidden()).toBe(false)
  })

  it("Windows：trayOnly 之后从托盘打开，任务栏图标回来", () => {
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "win32", fakeDock())
    expect(win.setSkipTaskbar).toHaveBeenCalledWith(true)
    revealMainWindow(win, "win32", fakeDock())
    expect(win.setSkipTaskbar).toHaveBeenCalledWith(false)
    expect(win.show).toHaveBeenCalledTimes(1)
  })

  it("普通最小化到托盘后再打开：不额外动程序坞 / 任务栏", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "minimize", "darwin", dock)
    revealMainWindow(win, "darwin", dock)
    expect(dock.show).not.toHaveBeenCalled()
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()
  })

  it("Linux 上 trayOnly 只藏窗口，不藏图标、也不记标记", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "linux", dock)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(dock.hide).not.toHaveBeenCalled()
    expect(win.setSkipTaskbar).not.toHaveBeenCalled()
    expect(isDockOrTaskbarHidden()).toBe(false)
  })

  it("窗口已销毁时不做事", () => {
    const win = fakeWindow({ isDestroyed: () => true })
    revealMainWindow(win, "darwin", fakeDock())
    expect(win.show).not.toHaveBeenCalled()
  })

  it("trayOnly 藏起后窗口被销毁：macOS 程序坞立即恢复、标记清掉", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "darwin", dock)
    expect(isDockOrTaskbarHidden()).toBe(true)
    const destroyed = fakeWindow({ isDestroyed: () => true })
    revealMainWindow(destroyed, "darwin", dock)
    expect(dock.show).toHaveBeenCalledTimes(1)
    expect(isDockOrTaskbarHidden()).toBe(false)
    expect(destroyed.show).not.toHaveBeenCalled()
  })

  it("trayOnly 藏起后窗口被销毁（Windows）：标记清掉，新窗口不再被误切任务栏", () => {
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "win32", fakeDock())
    expect(isDockOrTaskbarHidden()).toBe(true)
    const destroyed = fakeWindow({ isDestroyed: () => true })
    revealMainWindow(destroyed, "win32", fakeDock())
    expect(isDockOrTaskbarHidden()).toBe(false)
    const fresh = fakeWindow()
    revealMainWindow(fresh, "win32", fakeDock())
    expect(fresh.setSkipTaskbar).not.toHaveBeenCalled()
    expect(fresh.show).toHaveBeenCalledTimes(1)
  })
})

describe("接线：设置项顺序和重新打开入口", () => {
  it("设置页把新选项放在「总是最小化到托盘」下面、「总是退出应用」上面", () => {
    const settings = read("src/renderer/pages/Settings.tsx")
    const minimizeAt = settings.indexOf("总是最小化到托盘")
    const trayOnlyAt = settings.indexOf('v: "trayOnly"')
    const quitAt = settings.indexOf("总是退出应用")
    expect(minimizeAt).toBeGreaterThan(-1)
    expect(trayOnlyAt).toBeGreaterThan(minimizeAt)
    expect(quitAt).toBeGreaterThan(trayOnlyAt)
  })

  it("关窗、托盘、通知、二次启动、Dock 激活都走统一的隐藏 / 显示", () => {
    const main = read("electron/main.ts")
    const tray = read("electron/tray.ts")
    const notify = read("electron/app-chat-notify.ts")
    expect(main).toMatch(/hideMainWindowToTray/)
    expect(main).toMatch(/revealMainWindow/)
    expect(tray).toMatch(/revealMainWindow/)
    expect(notify).toMatch(/revealMainWindow/)
    expect(read("src/renderer/pages/Settings.tsx")).toMatch(/trayOnlyCloseSupported/)
  })
})
