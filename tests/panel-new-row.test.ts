import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import PanelNewRow from "../src/renderer/components/PanelNewRow"

/** 设置页左列表「添加中」占位行：各面板共用一套；服务端渲染看 HTML 即可，不需要 DOM */
describe("PanelNewRow（添加状态占位行）", () => {
  it("显示标题，副标题缺省为「正在创建…」，带 aria-current（列表选中行滚动靠它找到这一行）", () => {
    const html = renderToStaticMarkup(createElement(PanelNewRow, { title: "新 Agent" }))
    expect(html).toContain("新 Agent")
    expect(html).toContain("正在创建…")
    expect(html).toContain('aria-current="true"')
  })

  it("是虚线边框的占位行，和已保存行的选中态区分开", () => {
    const html = renderToStaticMarkup(createElement(PanelNewRow, { title: "新规则" }))
    expect(html).toContain("border-dashed")
    expect(html).toContain("border-focus/60")
  })

  it("可传自定义副标题和行首图标", () => {
    const html = renderToStaticMarkup(
      createElement(PanelNewRow, {
        title: "日报推送",
        subtitle: "正在创建… · 0 9 * * *",
        icon: createElement("span", { "data-icon": "task" }),
      }),
    )
    expect(html).toContain("日报推送")
    expect(html).toContain("正在创建… · 0 9 * * *")
    expect(html).toContain('data-icon="task"')
    expect(html).not.toContain(">正在创建…<")
  })
})
