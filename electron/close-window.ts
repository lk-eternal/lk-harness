import { closeHidesDockOrTaskbar, type CloseWindowAction } from "../src/shared/close-window"

export type { CloseWindowAction }

export interface DockController {
  hide(): unknown
  show(): unknown
}

export interface SkipTaskbarWindow {
  setSkipTaskbar(skip: boolean): void
}

export interface HideableWindow extends SkipTaskbarWindow {
  hide(): void
}

export interface RevealableWindow extends SkipTaskbarWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
}

/** 上次 trayOnly 关窗后，程序坞 / 任务栏是否还藏着。重新打开窗口时才恢复。 */
let dockOrTaskbarHidden = false

export function isDockOrTaskbarHidden(): boolean {
  return dockOrTaskbarHidden
}

/** macOS 藏程序坞；Windows / Linux 让窗口不出现在任务栏 */
export function hideDockAndTaskbar(
  platform: NodeJS.Platform,
  dock: DockController | undefined,
  win: SkipTaskbarWindow,
): void {
  if (platform === "darwin") {
    dock?.hide()
    return
  }
  win.setSkipTaskbar(true)
}

/** 窗口重新出现时，程序坞 / 任务栏图标一起回来 */
export function showDockAndTaskbar(
  platform: NodeJS.Platform,
  dock: DockController | undefined,
  win: SkipTaskbarWindow,
): void {
  if (platform === "darwin") {
    dock?.show()
    return
  }
  win.setSkipTaskbar(false)
}

export function hideMainWindowToTray(
  win: HideableWindow,
  action: CloseWindowAction | string | undefined,
  platform: NodeJS.Platform,
  dock: DockController | undefined,
): void {
  win.hide()
  if (closeHidesDockOrTaskbar(action)) {
    hideDockAndTaskbar(platform, dock, win)
    dockOrTaskbarHidden = true
  }
}

export function revealMainWindow(
  win: RevealableWindow | null | undefined,
  platform: NodeJS.Platform,
  dock: DockController | undefined,
): void {
  if (!win || win.isDestroyed()) {
    return
  }
  if (dockOrTaskbarHidden) {
    showDockAndTaskbar(platform, dock, win)
    dockOrTaskbarHidden = false
  }
  if (win.isMinimized()) {
    win.restore()
  }
  win.show()
  win.focus()
}
