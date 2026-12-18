import type { MenuItemConstructorOptions } from "electron"
import type { PopupMenuEntry } from "../src/shared/popup-menu"
import { isHttpUrl } from "../src/shared/preview-url"

/**
 * 把界面描述的菜单（见 shared/popup-menu）变成 Electron 的菜单模板：
 * 点了某项，带 copyText 的先写剪贴板，再用它的 id 调 pick
 */
export function popupMenuTemplate(
  entries: PopupMenuEntry[],
  pick: (id: string) => void,
  writeClipboard: (text: string) => void,
): MenuItemConstructorOptions[] {
  return entries.map((e): MenuItemConstructorOptions => {
    if (e.type === "separator") return { type: "separator" }
    return {
      label: e.label,
      enabled: e.enabled !== false,
      click: () => {
        if (e.copyText !== undefined) writeClipboard(e.copyText)
        pick(e.id)
      },
    }
  })
}

/** 右键位置的信息：只取要用到的几项（electron 的 ContextMenuParams 的子集，测试里可以直接构造） */
export interface ContextMenuTarget {
  isEditable: boolean
  selectionText: string
  linkURL: string
  editFlags: {
    canUndo: boolean
    canRedo: boolean
    canCut: boolean
    canCopy: boolean
    canPaste: boolean
    canSelectAll: boolean
  }
}

export interface ContextMenuActions {
  copyText(text: string): void
  openExternal(url: string): void
}

/**
 * 主窗口里「没有自己菜单」的地方的右键菜单：输入框给编辑项，选中了文字给复制，链接给打开 / 复制地址。
 * 都不是就返回空：不弹菜单。
 * 编辑项用 role（复制粘贴走系统通道，输入框里的撤销栈也是它管），能不能用由 Chromium 给的 editFlags 决定。
 */
export function buildTextContextMenu(target: ContextMenuTarget, actions: ContextMenuActions): MenuItemConstructorOptions[] {
  const items: MenuItemConstructorOptions[] = []
  const flags = target.editFlags

  if (isHttpUrl(target.linkURL)) {
    const link = target.linkURL
    items.push(
      { label: "在系统浏览器中打开链接", click: () => actions.openExternal(link) },
      { label: "复制链接地址", click: () => actions.copyText(link) },
    )
  }

  if (target.isEditable) {
    if (items.length > 0) items.push({ type: "separator" })
    items.push(
      { role: "undo", label: "撤销", enabled: flags.canUndo },
      { role: "redo", label: "重做", enabled: flags.canRedo },
      { type: "separator" },
      { role: "cut", label: "剪切", enabled: flags.canCut },
      { role: "copy", label: "复制", enabled: flags.canCopy },
      { role: "paste", label: "粘贴", enabled: flags.canPaste },
      { type: "separator" },
      { role: "selectAll", label: "全选", enabled: flags.canSelectAll },
    )
  } else if (target.selectionText) {
    if (items.length > 0) items.push({ type: "separator" })
    items.push({ role: "copy", label: "复制", enabled: flags.canCopy })
  }

  return items
}
