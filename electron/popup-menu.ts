import { BrowserWindow, Menu, clipboard, ipcMain } from "electron"
import { parsePopupEntries } from "../src/shared/popup-menu"
import { popupMenuTemplate } from "./context-menu-items"

/** 菜单关闭后等多久还没收到点击就当「没选」：不同系统里点击和关闭回调的先后不一样，留一点余地 */
const CLOSE_GRACE_MS = 50

/** 界面请求弹原生菜单：返回点中的项的 id；点了菜单外面 / 按 Esc 关掉，返回 null */
export function initPopupMenu(): void {
  ipcMain.handle("ui:popup-menu", (event, raw: unknown) => new Promise<string | null>((resolve) => {
    const entries = parsePopupEntries(raw)
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || entries.length === 0) {
      resolve(null)
      return
    }
    const menu = Menu.buildFromTemplate(popupMenuTemplate(entries, resolve, (text) => clipboard.writeText(text)))
    menu.popup({ window: win, callback: () => { setTimeout(() => resolve(null), CLOSE_GRACE_MS) } })
  }))
}
