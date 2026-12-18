/**
 * 界面请主进程弹的原生菜单（右键菜单）：菜单项一项一项描述，用户点了哪项，用项的 id 回传。
 * 原生菜单的样子、深浅色、键盘操作都由系统给，界面只管说「有哪几项」。
 */
export type PopupMenuEntry =
  | { type: "separator" }
  | {
      type: "item"
      id: string
      label: string
      enabled?: boolean
      /** 点这项就把这段文字写进系统剪贴板（主进程直接写：菜单刚关、窗口焦点还没回来时，界面自己写剪贴板会被拒） */
      copyText?: string
    }

/** 一个菜单最多多少项、一项的文字最长多少：界面传来的数据不可信，超出的截掉 */
export const POPUP_MENU_MAX_ENTRIES = 40
export const POPUP_MENU_LABEL_MAX = 80

/**
 * 整理界面传来的菜单描述：不合法的项丢掉、过长的文字截断；
 * 开头、结尾的分隔线和连着的多条分隔线去掉（菜单里不该出现空白的一段）。
 * 一项都不剩就返回空数组：不弹菜单。
 */
export function parsePopupEntries(raw: unknown): PopupMenuEntry[] {
  if (!Array.isArray(raw)) return []
  const out: PopupMenuEntry[] = []
  const ids = new Set<string>()
  for (const e of raw.slice(0, POPUP_MENU_MAX_ENTRIES)) {
    if (typeof e !== "object" || e === null) continue
    const entry = e as Record<string, unknown>
    if (entry.type === "separator") {
      if (out.length > 0 && out[out.length - 1].type !== "separator") out.push({ type: "separator" })
      continue
    }
    if (entry.type !== "item" || typeof entry.id !== "string" || typeof entry.label !== "string") continue
    const label = entry.label.trim()
    if (!label || ids.has(entry.id)) continue
    ids.add(entry.id)
    out.push({
      type: "item",
      id: entry.id,
      label: label.length > POPUP_MENU_LABEL_MAX ? `${label.slice(0, POPUP_MENU_LABEL_MAX - 1)}…` : label,
      ...(entry.enabled === false ? { enabled: false } : {}),
      ...(typeof entry.copyText === "string" ? { copyText: entry.copyText } : {}),
    })
  }
  while (out.length > 0 && out[out.length - 1].type === "separator") out.pop()
  return out
}
