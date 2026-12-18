import { describe, expect, it, vi } from "vitest"
import { popupMenuTemplate } from "../electron/context-menu-items"
import { POPUP_MENU_LABEL_MAX, POPUP_MENU_MAX_ENTRIES, parsePopupEntries } from "../src/shared/popup-menu"
import { pickedItem, toPopupEntries, type ContextMenuItem } from "../src/renderer/popup-menu"

describe("parsePopupEntries：界面传来的菜单描述不可信，先整理", () => {
  it("合法的项原样保留，分隔线夹在中间", () => {
    const raw = [
      { type: "item", id: "0", label: "复制" },
      { type: "separator" },
      { type: "item", id: "2", label: "删除", enabled: false },
    ]
    expect(parsePopupEntries(raw)).toEqual(raw)
  })

  it("不是数组 / 空数组：什么都不弹", () => {
    for (const raw of [undefined, null, "x", 3, {}, []]) expect(parsePopupEntries(raw), String(raw)).toEqual([])
  })

  it("缺 id / label、类型不对、label 是空白的项丢掉", () => {
    const out = parsePopupEntries([
      { type: "item", label: "没有 id" },
      { type: "item", id: "1" },
      { type: "item", id: "2", label: "   " },
      { type: "item", id: 3, label: "id 不是字符串" },
      { type: "link", id: "4", label: "类型不认识" },
      null,
      "x",
      { type: "item", id: "ok", label: "留下" },
    ])
    expect(out).toEqual([{ type: "item", id: "ok", label: "留下" }])
  })

  it("开头、结尾的分隔线和连着的分隔线去掉", () => {
    const out = parsePopupEntries([
      { type: "separator" },
      { type: "item", id: "a", label: "A" },
      { type: "separator" },
      { type: "separator" },
      { type: "item", id: "b", label: "B" },
      { type: "separator" },
    ])
    expect(out.map((e) => (e.type === "separator" ? "-" : e.label))).toEqual(["A", "-", "B"])
  })

  it("只剩分隔线 = 空：不弹", () => {
    expect(parsePopupEntries([{ type: "separator" }, { type: "separator" }])).toEqual([])
  })

  it("重复的 id 只留第一个（点中哪项靠 id 认）", () => {
    const out = parsePopupEntries([
      { type: "item", id: "x", label: "第一个" },
      { type: "item", id: "x", label: "第二个" },
    ])
    expect(out).toEqual([{ type: "item", id: "x", label: "第一个" }])
  })

  it("过长的文字截断、过多的项截掉", () => {
    const long = "字".repeat(POPUP_MENU_LABEL_MAX + 30)
    const [first] = parsePopupEntries([{ type: "item", id: "a", label: long }])
    expect(first.type === "item" && first.label.length).toBe(POPUP_MENU_LABEL_MAX)
    expect(first.type === "item" && first.label.endsWith("…")).toBe(true)

    const many = Array.from({ length: POPUP_MENU_MAX_ENTRIES + 10 }, (_, i) => ({ type: "item", id: String(i), label: `项${i}` }))
    expect(parsePopupEntries(many)).toHaveLength(POPUP_MENU_MAX_ENTRIES)
  })

  it("enabled 只认 false；copyText 只认字符串（空串也算：复制一个空的是调用方的事）", () => {
    const out = parsePopupEntries([
      { type: "item", id: "a", label: "A", enabled: "no", copyText: 5 },
      { type: "item", id: "b", label: "B", enabled: false, copyText: "hi" },
    ])
    expect(out).toEqual([
      { type: "item", id: "a", label: "A" },
      { type: "item", id: "b", label: "B", enabled: false, copyText: "hi" },
    ])
  })
})

describe("popupMenuTemplate：描述 → Electron 菜单模板", () => {
  const click = (item: Electron.MenuItemConstructorOptions) => item.click?.({} as never, undefined, {} as never)

  it("项、分隔线、灰项", () => {
    const tpl = popupMenuTemplate(
      [{ type: "item", id: "a", label: "A" }, { type: "separator" }, { type: "item", id: "b", label: "B", enabled: false }],
      () => {},
      () => {},
    )
    expect(tpl.map((t) => (t.type === "separator" ? "-" : `${t.label}${t.enabled === false ? "(灰)" : ""}`))).toEqual(["A", "-", "B(灰)"])
  })

  it("点了某项：用它的 id 回传；带 copyText 的先写剪贴板再回传", () => {
    const calls: string[] = []
    const tpl = popupMenuTemplate(
      [{ type: "item", id: "plain", label: "普通" }, { type: "item", id: "copy", label: "复制", copyText: "要复制的字" }],
      (id) => calls.push(`pick:${id}`),
      (text) => calls.push(`clip:${text}`),
    )
    click(tpl[0])
    click(tpl[1])
    expect(calls).toEqual(["pick:plain", "clip:要复制的字", "pick:copy"])
  })

  it("没有 copyText 的项不碰剪贴板", () => {
    const write = vi.fn()
    const [item] = popupMenuTemplate([{ type: "item", id: "a", label: "A" }], () => {}, write)
    click(item)
    expect(write).not.toHaveBeenCalled()
  })
})

describe("界面侧：菜单项 ↔ 描述", () => {
  const items: ContextMenuItem[] = [
    { label: "复制", copyText: "abc" },
    "separator",
    { label: "做点事", onSelect: () => {} },
    { label: "灰的", onSelect: () => {}, disabled: true },
  ]

  it("toPopupEntries：id 是下标，灰项带 enabled:false，copyText 带过去", () => {
    expect(toPopupEntries(items)).toEqual([
      { type: "item", id: "0", label: "复制", copyText: "abc" },
      { type: "separator" },
      { type: "item", id: "2", label: "做点事" },
      { type: "item", id: "3", label: "灰的", enabled: false },
    ])
  })

  it("界面传出去的描述，主进程整理后一项不少（两头的格式对得上）", () => {
    const entries = toPopupEntries(items)
    expect(parsePopupEntries(entries)).toEqual(entries)
  })

  it("pickedItem：按 id 找回点中的项；没选 / id 对不上 / 分隔线 / 灰项都是 undefined", () => {
    expect(pickedItem(items, "0")).toBe(items[0])
    expect(pickedItem(items, "2")).toBe(items[2])
    expect(pickedItem(items, null)).toBeUndefined()
    expect(pickedItem(items, "1")).toBeUndefined()
    expect(pickedItem(items, "3")).toBeUndefined()
    expect(pickedItem(items, "99")).toBeUndefined()
    expect(pickedItem(items, "abc")).toBeUndefined()
  })
})
