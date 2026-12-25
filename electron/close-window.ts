import { closeHidesDock, trayOnlyCloseSupported, type CloseWindowAction } from "../src/shared/close-window"

export type { CloseWindowAction }

export interface DockController {
  hide(): unknown
  show(): unknown
}

export interface HideableWindow {
  hide(): void
}

export interface RevealableWindow {
  isDestroyed(): boolean
  isMinimized(): boolean
  restore(): void
  show(): void
  focus(): void
}

/** 上次 trayOnly 关窗后程序坞是否还藏着（仅 macOS 会置位）。重新打开窗口时恢复。 */
let dockHidden = false

export function isDockHidden(): boolean {
  return dockHidden
}

/** macOS 藏程序坞图标；其他平台 trayOnly 不藏任何图标，调用方按普通最小化处理 */
export function hideDock(dock: DockController | undefined): void {
  dock?.hide()
}

/** 窗口重新出现时，程序坞图标一起回来 */
export function showDock(dock: DockController | undefined): void {
  dock?.show()
}

export function hideMainWindowToTray(
  win: HideableWindow,
  action: CloseWindowAction | string | undefined,
  platform: NodeJS.Platform,
  dock: DockController | undefined,
): void {
  win.hide()
  if (closeHidesDock(action) && trayOnlyCloseSupported(platform)) {
    hideDock(dock)
    dockHidden = true
  }
}

export function revealMainWindow(
  win: RevealableWindow | null | undefined,
  dock: DockController | undefined,
): void {
  if (!win || win.isDestroyed()) {
    // 窗口没了也要恢复程序坞并清标记，别把图标永远藏着
    if (dockHidden) {
      showDock(dock)
      dockHidden = false
    }
    return
  }
  if (dockHidden) {
    showDock(dock)
    dockHidden = false
  }
  if (win.isMinimized()) {
    win.restore()
  }
  win.show()
  win.focus()
}
