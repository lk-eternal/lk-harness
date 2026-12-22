import type { PopupMenuEntry } from "../shared/popup-menu"

/**
 * 右键菜单的一项：
 * copyText：点了就把这段文字写进剪贴板（由主进程写）；onSelect：点了之后界面要做的事，两者可以都有
 */
export type ContextMenuItem =
  | "separator"
  | { label: string; onSelect?: () => void; copyText?: string; disabled?: boolean }

/** 菜单项 → 主进程认的描述；项的 id 就是它在数组里的下标 */
export function toPopupEntries(items: ContextMenuItem[]): PopupMenuEntry[] {
  return items.map((it, i): PopupMenuEntry => (
    it === "separator"
      ? { type: "separator" }
      : {
          type: "item",
          id: String(i),
          label: it.label,
          ...(it.disabled ? { enabled: false } : {}),
          ...(it.copyText !== undefined ? { copyText: it.copyText } : {}),
        }
  ))
}

/** 主进程回传的 id 对应的菜单项；没选（null）、id 对不上、选的是灰着的项都返回 undefined */
export function pickedItem(items: ContextMenuItem[], id: string | null): Exclude<ContextMenuItem, "separator"> | undefined {
  if (id === null) return undefined
  const it = items[Number(id)]
  return it && it !== "separator" && !it.disabled ? it : undefined
}

/**
 * 在鼠标位置弹一个原生右键菜单（深浅色跟随应用主题）；点中哪项就执行哪项，点外面 / Esc 什么都不做。
 * targets 是菜单作用的那几块：菜单开着时描边（样式见 index.css 的 data-menu-target），关掉就撤
 */
export async function popupMenu(items: ContextMenuItem[], targets: Element[]): Promise<void> {
  if (items.length === 0) return
  for (const el of targets) el.setAttribute("data-menu-target", "")
  let id: string | null
  try {
    id = await window.electronAPI.popupMenu(toPopupEntries(items))
  } finally {
    for (const el of targets) el.removeAttribute("data-menu-target")
  }
  pickedItem(items, id)?.onSelect?.()
}
