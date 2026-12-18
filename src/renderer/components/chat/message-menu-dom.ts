/**
 * 聊天消息右键菜单里要从页面上读的几样东西。和 message-menu.ts 分开：那边是纯函数，这边要碰 DOM。
 */

/** 右键点在输入控件里（问题条里的手动输入框等）：交给原生菜单，它有撤销 / 粘贴 / 全选 */
export function isEditableTarget(el: Element): boolean {
  return el.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])") !== null
}

/** 右键位置附近选中的文字：选区和右键点的那个元素有重叠才算（别处选的字不该跑到这个位置的菜单里） */
export function selectionAt(el: Element): string {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return ""
  return sel.containsNode(el, true) ? sel.toString() : ""
}

/** 右键点在 http(s) 链接上时的链接地址 */
export function httpLinkAt(el: Element): string | undefined {
  const href = el.closest("a[href]")?.getAttribute("href") ?? ""
  return /^https?:\/\//i.test(href) ? href : undefined
}

/** 右键点的位置属于哪条记录：最外层的 data-item-id（回合卡里引用的图片、文件也有，但它们属于外面那个回合） */
export function entryItemId(el: Element): string | undefined {
  let found = el.closest("[data-item-id]")
  while (found?.parentElement) {
    const outer = found.parentElement.closest("[data-item-id]")
    if (!outer) break
    found = outer
  }
  return found?.getAttribute("data-item-id") ?? undefined
}
