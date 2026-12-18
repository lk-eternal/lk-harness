import { describe, expect, it, vi } from "vitest"
import type { MenuItemConstructorOptions } from "electron"
import { buildTextContextMenu, type ContextMenuActions, type ContextMenuTarget } from "../electron/context-menu-items"

const ALL_FLAGS = { canUndo: true, canRedo: true, canCut: true, canCopy: true, canPaste: true, canSelectAll: true }
const NO_FLAGS = { canUndo: false, canRedo: false, canCut: false, canCopy: false, canPaste: false, canSelectAll: false }

function target(patch: Partial<ContextMenuTarget>): ContextMenuTarget {
  return { isEditable: false, selectionText: "", linkURL: "", editFlags: NO_FLAGS, ...patch }
}

function actions(): ContextMenuActions {
  return { copyText: vi.fn(), openExternal: vi.fn() }
}

const labels = (items: MenuItemConstructorOptions[]) => items.map((i) => (i.type === "separator" ? "-" : i.label))

describe("buildTextContextMenu", () => {
  it("输入框：撤销 / 重做 / 剪切 / 复制 / 粘贴 / 全选", () => {
    const items = buildTextContextMenu(target({ isEditable: true, editFlags: ALL_FLAGS }), actions())
    expect(labels(items)).toEqual(["撤销", "重做", "-", "剪切", "复制", "粘贴", "-", "全选"])
    expect(items.filter((i) => i.type !== "separator").map((i) => i.role)).toEqual(["undo", "redo", "cut", "copy", "paste", "selectAll"])
  })

  it("输入框里能不能用，听 Chromium 给的 editFlags（没选中文字时剪切 / 复制是灰的）", () => {
    const items = buildTextContextMenu(
      target({ isEditable: true, editFlags: { ...NO_FLAGS, canPaste: true, canSelectAll: true } }),
      actions(),
    )
    const enabled = Object.fromEntries(items.filter((i) => i.type !== "separator").map((i) => [i.label, i.enabled]))
    expect(enabled).toEqual({ 撤销: false, 重做: false, 剪切: false, 复制: false, 粘贴: true, 全选: true })
  })

  it("不在输入框里选中了文字：只给复制", () => {
    const items = buildTextContextMenu(target({ selectionText: "hello", editFlags: ALL_FLAGS }), actions())
    expect(labels(items)).toEqual(["复制"])
    expect(items[0].role).toBe("copy")
  })

  it("既不是输入框、没选中文字、也不是链接：不弹菜单", () => {
    expect(buildTextContextMenu(target({}), actions())).toEqual([])
  })

  it("http 链接：打开 / 复制地址，各自调对应的动作", () => {
    const a = actions()
    const items = buildTextContextMenu(target({ linkURL: "https://example.com/a?b=1" }), a)
    expect(labels(items)).toEqual(["在系统浏览器中打开链接", "复制链接地址"])
    items[0].click?.({} as never, undefined, {} as never)
    items[1].click?.({} as never, undefined, {} as never)
    expect(a.openExternal).toHaveBeenCalledWith("https://example.com/a?b=1")
    expect(a.copyText).toHaveBeenCalledWith("https://example.com/a?b=1")
  })

  it("非 http 的链接（file:、javascript: 等）不给打开 / 复制项", () => {
    for (const linkURL of ["file:///C:/secret.txt", "javascript:alert(1)", "mailto:a@b.c"]) {
      expect(buildTextContextMenu(target({ linkURL }), actions()), linkURL).toEqual([])
    }
  })

  it("链接上又选中了文字：链接项在前，分隔线后是复制", () => {
    const items = buildTextContextMenu(target({ linkURL: "https://example.com", selectionText: "x", editFlags: ALL_FLAGS }), actions())
    expect(labels(items)).toEqual(["在系统浏览器中打开链接", "复制链接地址", "-", "复制"])
  })

  it("输入框里的链接（比如可编辑区里的超链接）：链接项在前，分隔线后是编辑项", () => {
    const items = buildTextContextMenu(target({ isEditable: true, linkURL: "https://example.com", editFlags: ALL_FLAGS }), actions())
    expect(labels(items).slice(0, 4)).toEqual(["在系统浏览器中打开链接", "复制链接地址", "-", "撤销"])
  })
})
