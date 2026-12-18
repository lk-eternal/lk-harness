import { describe, expect, it, vi } from "vitest"
import type { ContextMenuItem } from "../src/renderer/popup-menu"
import { buildSessionRowMenu, type SessionRowMenuActions, type SessionRowMenuState } from "../src/renderer/components/chat/session-row-menu"

const labels = (items: ContextMenuItem[]) => items.map((i) => (i === "separator" ? "-" : i.label))
const find = (items: ContextMenuItem[], label: string) => items.find((i) => i !== "separator" && i.label === label)

function actions(): SessionRowMenuActions {
  return { togglePin: vi.fn(), rename: vi.fn(), toggleArchive: vi.fn(), stop: vi.fn(), clear: vi.fn(), openDir: vi.fn(), remove: vi.fn() }
}
const state = (patch: Partial<SessionRowMenuState> = {}): SessionRowMenuState => ({
  name: "会话一", pinned: false, isProject: false, archived: false, working: false, deletable: true, ...patch,
})

describe("buildSessionRowMenu：会话栏一行的右键菜单", () => {
  it("普通会话（没在干活、没有目录）：置顶 / 重命名 | 清空 | 复制会话名 | 删除会话", () => {
    expect(labels(buildSessionRowMenu(state(), actions()))).toEqual([
      "置顶会话", "重命名", "-", "清空本会话记录", "-", "复制会话名", "-", "删除会话",
    ])
  })

  it("已置顶：「取消置顶」", () => {
    expect(labels(buildSessionRowMenu(state({ pinned: true }), actions()))[0]).toBe("取消置顶")
  })

  it("项目行：有归档（已归档的是「取消归档」），删除叫「删除项目」", () => {
    const active = labels(buildSessionRowMenu(state({ isProject: true }), actions()))
    expect(active).toContain("归档项目")
    expect(active).toContain("删除项目")
    expect(active).not.toContain("删除会话")
    expect(labels(buildSessionRowMenu(state({ isProject: true, archived: true }), actions()))).toContain("取消归档")
  })

  it("会话行没有归档", () => {
    const out = labels(buildSessionRowMenu(state(), actions()))
    expect(out).not.toContain("归档项目")
    expect(out).not.toContain("取消归档")
  })

  it("只有在干活的会话才有「停止」，排在清空前面", () => {
    expect(labels(buildSessionRowMenu(state(), actions()))).not.toContain("停止")
    const out = labels(buildSessionRowMenu(state({ working: true }), actions()))
    expect(out.indexOf("停止")).toBeGreaterThan(-1)
    expect(out.indexOf("停止")).toBeLessThan(out.indexOf("清空本会话记录"))
  })

  it("有目录才有「在文件管理器中打开目录」，点了带上这个目录", () => {
    expect(labels(buildSessionRowMenu(state(), actions()))).not.toContain("在文件管理器中打开目录")
    const a = actions()
    const items = buildSessionRowMenu(state({ dir: "D:\\work\\proj" }), a)
    const open = find(items, "在文件管理器中打开目录")
    expect(open).toBeDefined()
    if (open && open !== "separator") open.onSelect?.()
    expect(a.openDir).toHaveBeenCalledWith("D:\\work\\proj")
  })

  it("不能删的行（比如通道的主会话）没有删除项，也不留多余的分隔线", () => {
    const out = labels(buildSessionRowMenu(state({ deletable: false }), actions()))
    expect(out).toEqual(["置顶会话", "重命名", "-", "清空本会话记录", "-", "复制会话名"])
  })

  it("复制会话名：由主进程写剪贴板，复制的是会话名", () => {
    const item = find(buildSessionRowMenu(state({ name: "我的会话" }), actions()), "复制会话名")
    expect(item).toMatchObject({ copyText: "我的会话" })
  })

  it("每个菜单项点了调的是各自的动作", () => {
    const a = actions()
    const items = buildSessionRowMenu(state({ isProject: true, working: true, dir: "D:\\x" }), a)
    const click = (label: string) => {
      const it = find(items, label)
      if (it && it !== "separator") it.onSelect?.()
    }
    click("置顶会话")
    click("重命名")
    click("归档项目")
    click("停止")
    click("清空本会话记录")
    click("删除项目")
    expect(a.togglePin).toHaveBeenCalledTimes(1)
    expect(a.rename).toHaveBeenCalledTimes(1)
    expect(a.toggleArchive).toHaveBeenCalledTimes(1)
    expect(a.stop).toHaveBeenCalledTimes(1)
    expect(a.clear).toHaveBeenCalledTimes(1)
    expect(a.remove).toHaveBeenCalledTimes(1)
  })
})
