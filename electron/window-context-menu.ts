import { Menu, clipboard, shell, type BrowserWindow } from "electron"
import { buildTextContextMenu } from "./context-menu-items"

/** 给窗口装上右键菜单（输入框、选中的文字、链接）。页面自己处理了右键（preventDefault）的地方不会走到这里 */
export function installWindowContextMenu(win: BrowserWindow): void {
  win.webContents.on("context-menu", (_event, params) => {
    const items = buildTextContextMenu(params, {
      copyText: (text) => clipboard.writeText(text),
      openExternal: (url) => void shell.openExternal(url),
    })
    if (items.length === 0) return
    Menu.buildFromTemplate(items).popup({ window: win })
  })
}
