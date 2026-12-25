import * as fs from "node:fs"
import * as path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  closeHidesDock,
  closeHidesToTray,
  isCloseWindowAction,
  trayOnlyCloseSupported,
} from "../src/shared/close-window"
import {
  hideDock,
  hideMainWindowToTray,
  isDockHidden,
  revealMainWindow,
  showDock,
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
  restore: ReturnType<typeof vi.fn>
  show: ReturnType<typeof vi.fn>
  focus: ReturnType<typeof vi.fn>
} {
  return {
    hide: vi.fn(),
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

  it("minimize 和 trayOnly 都会把窗口收到托盘；只有 trayOnly 藏程序坞", () => {
    expect(closeHidesToTray("minimize")).toBe(true)
    expect(closeHidesToTray("trayOnly")).toBe(true)
    expect(closeHidesToTray("ask")).toBe(false)
    expect(closeHidesToTray("quit")).toBe(false)
    expect(closeHidesDock("trayOnly")).toBe(true)
    expect(closeHidesDock("minimize")).toBe(false)
  })

  it("只有 macOS 支持 trayOnly，Windows 等平台不给出这个选项", () => {
    expect(trayOnlyCloseSupported("darwin")).toBe(true)
    expect(trayOnlyCloseSupported("win32")).toBe(false)
    expect(trayOnlyCloseSupported("linux")).toBe(false)
    expect(trayOnlyCloseSupported("")).toBe(false)
  })
})

describe("程序坞显隐", () => {
  it("藏、露都走 dock", () => {
    const dock = fakeDock()
    hideDock(dock)
    expect(dock.hide).toHaveBeenCalledTimes(1)
    showDock(dock)
    expect(dock.show).toHaveBeenCalledTimes(1)
  })
})

describe("关窗与重新打开", () => {
  beforeEach(() => {
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "darwin", fakeDock())
    revealMainWindow(win, fakeDock())
  })

  it("trayOnly（macOS）：先藏窗口，再藏程序坞", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "darwin", dock)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(dock.hide).toHaveBeenCalledTimes(1)
    expect(isDockHidden()).toBe(true)
  })

  it("minimize：只藏窗口，程序坞保持原样", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "minimize", "darwin", dock)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(dock.hide).not.toHaveBeenCalled()
    expect(isDockHidden()).toBe(false)
  })

  it("trayOnly 之后从托盘打开：先恢复程序坞，再显示并聚焦窗口", () => {
    const dock = fakeDock()
    const win = fakeWindow({ isMinimized: () => true })
    hideMainWindowToTray(win, "trayOnly", "darwin", dock)
    revealMainWindow(win, dock)
    expect(dock.show).toHaveBeenCalledTimes(1)
    expect(win.restore).toHaveBeenCalledTimes(1)
    expect(win.show).toHaveBeenCalledTimes(1)
    expect(win.focus).toHaveBeenCalledTimes(1)
    expect(isDockHidden()).toBe(false)
  })

  it("非 macOS 上 trayOnly 降级为普通最小化：只藏窗口，不动程序坞、不记标记", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "win32", dock)
    expect(win.hide).toHaveBeenCalledTimes(1)
    expect(dock.hide).not.toHaveBeenCalled()
    expect(isDockHidden()).toBe(false)
    revealMainWindow(win, dock)
    expect(dock.show).not.toHaveBeenCalled()
    expect(win.show).toHaveBeenCalledTimes(1)
  })

  it("普通最小化到托盘后再打开：不额外动程序坞", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "minimize", "darwin", dock)
    revealMainWindow(win, dock)
    expect(dock.show).not.toHaveBeenCalled()
  })

  it("窗口已销毁时不做事", () => {
    const win = fakeWindow({ isDestroyed: () => true })
    revealMainWindow(win, fakeDock())
    expect(win.show).not.toHaveBeenCalled()
  })

  it("trayOnly 藏起后窗口被销毁：程序坞立即恢复、标记清掉", () => {
    const dock = fakeDock()
    const win = fakeWindow()
    hideMainWindowToTray(win, "trayOnly", "darwin", dock)
    expect(isDockHidden()).toBe(true)
    const destroyed = fakeWindow({ isDestroyed: () => true })
    revealMainWindow(destroyed, dock)
    expect(dock.show).toHaveBeenCalledTimes(1)
    expect(isDockHidden()).toBe(false)
    expect(destroyed.show).not.toHaveBeenCalled()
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

  it("关窗弹窗在受支持平台多给 trayOnly 选项，配置变化广播同步设置页", () => {
    const modal = read("src/renderer/components/CloseWindowModal.tsx")
    expect(modal).toMatch(/trayOnlyCloseSupported/)
    expect(modal).toMatch(/缩到托盘并隐藏程序坞/)
    expect(modal).toMatch(/send\("trayOnly"\)/)
    const main = read("electron/main.ts")
    expect(main).toMatch(/payload\.action === "trayOnly"/)
    // 写入点在 config-store 广播，preload 转发，设置页订阅——弹窗选「不再提醒」后单选框实时跟上
    expect(read("electron/config-store.ts")).toMatch(/config:close-window-action/)
    expect(read("electron/preload.ts")).toMatch(/onCloseWindowActionChange/)
    expect(read("src/renderer/pages/Settings.tsx")).toMatch(/onCloseWindowActionChange/)
  })
})
