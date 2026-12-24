import { describe, it, expect } from "vitest"
import { LarkSender } from "../src/shared/lark-core.js"

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function allButtons(node: any, out: any[] = []): any[] {
  if (Array.isArray(node)) {
    for (const n of node) allButtons(n, out)
  } else if (node && typeof node === "object") {
    if (node.tag === "button") out.push(node)
    for (const v of Object.values(node)) allButtons(v, out)
  }
  return out
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function dismissButtons(card: any): any[] {
  return allButtons(card.body.elements).filter((b) =>
    (b.behaviors ?? []).some((x: { value?: { kind?: string } }) => x.value?.kind === "dismiss"))
}

describe("卡片关闭", () => {
  it("offerDismiss 为 true 时关闭是首行右侧的 tiny 小叉，横幅在同一行左边", () => {
    const card = LarkSender.buildCard("正文", { title: "标题" }, [
      { label: "操作", value: { kind: "cmd", cmd: "/p" } },
    ], undefined, undefined, undefined, true)
    const dismiss = dismissButtons(card)
    expect(dismiss).toHaveLength(1)
    expect(dismiss[0]).toMatchObject({
      type: "text", size: "tiny",
      icon: { tag: "standard_icon", token: "close_outlined", color: "grey" },
      hover_tips: { tag: "plain_text", content: "关闭" },
    })
    expect(JSON.stringify(card)).not.toContain("✕ 关闭")
    const first = card.body.elements[0]
    expect(first.tag).toBe("column_set")
    expect(first.columns[0].elements[0].content).toContain("标题")
    expect(first.columns[1].elements[0]).toBe(dismiss[0])
    expect(card.body.elements[1]).toEqual({ tag: "hr" })
  })

  it("sections 模式同样把关闭放在首行右侧", () => {
    const card = LarkSender.buildCard("ignored", { title: "标题" }, undefined, undefined, undefined, [
      { text: "段1", buttons: [{ label: "A", value: { kind: "cmd", cmd: "/a" } }] },
      { text: "段2", buttons: [{ label: "B", value: { kind: "cmd", cmd: "/b" } }] },
    ], true)
    expect(dismissButtons(card)).toHaveLength(1)
    expect(JSON.stringify(card)).not.toContain("✕ 关闭")
  })

  it("没有标题但有小叉时左侧补「会话」横幅，小叉在同一行右边", () => {
    const card = LarkSender.buildCard("正文", undefined, [
      { label: "操作", value: { kind: "cmd", cmd: "/p" } },
    ], undefined, undefined, undefined, true)
    const dismiss = dismissButtons(card)
    expect(dismiss).toHaveLength(1)
    const first = card.body.elements[0]
    expect(first.tag).toBe("column_set")
    expect(first.columns[0].elements[0].content).toContain("会话")
    expect(first.columns[1].elements[0]).toBe(dismiss[0])
    expect(card.body.elements[1]).toEqual({ tag: "hr" })
  })

  it("无 Agent 菜单的普通卡片不含关闭按钮", () => {
    const card = LarkSender.buildCard("这是一段超过10字的正文内容", { title: "项目 lk-harness", subtitle: "分支 main" })
    const json = JSON.stringify(card)
    expect(json).not.toContain("✕ 关闭")
    expect(json).not.toContain('"kind":"dismiss"')
    expect(json).not.toContain("close_outlined")
  })

  it("buildDismissedCard 展示已关闭文案", () => {
    const card = LarkSender.buildDismissedCard()
    const json = JSON.stringify(card)
    expect(json).toContain("菜单已关闭")
    expect(json).not.toContain("✕ 关闭")
  })

  it("无按钮时 offerDismiss 仍有小叉", () => {
    const card = LarkSender.buildCard("无 按钮正文", { title: "仅标题", subtitle: "副标题" }, undefined, undefined, undefined, undefined, true)
    expect(dismissButtons(card)).toHaveLength(1)
    expect(card.body.elements[0].tag).toBe("column_set")
  })

  it("fitButtonsWithDismiss 给小叉留一个名额，遵守20按钮上限", () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      label: `btn${i}`,
      value: { kind: "cmd", cmd: `/x ${i}` },
    }))
    const fitted = LarkSender.fitButtonsWithDismiss(many)
    expect(fitted).toHaveLength(19)
    expect(fitted[18]?.label).toBe("btn18")
  })

  it("专用卡同样：小叉在正文首行右侧，全卡只有一个", () => {
    const cards = [
      LarkSender.buildProjectNewFormCard({ repoRoots: ["D:/repo"] }),
      LarkSender.buildProjectNewAddRepoCard({}),
      LarkSender.buildRepoSetupFormCard({}),
      LarkSender.buildSetupFieldFormCard({ form: "worktree" }),
      LarkSender.buildSetupFieldFormCard({ form: "gitlab" }),
    ]
    for (const card of cards) {
      const first = card.body.elements[0]
      expect(first).toMatchObject({ tag: "column_set", horizontal_align: "right" })
      expect(first.columns[0].elements[0].icon.token).toBe("close_outlined")
      expect(dismissButtons(card)).toHaveLength(1)
      expect(JSON.stringify(card)).not.toContain("✕ 关闭")
    }
  })

  it("选需求卡：按钮再多也裁到19个操作按钮，加小叉共20个", () => {
    const items = Array.from({ length: 25 }, (_, i) => ({ pickId: String(i), label: `需求${i}` }))
    const card = LarkSender.buildProjectNewFeishuPickCard({ items })
    expect(allButtons(card.body.elements)).toHaveLength(20)
    expect(dismissButtons(card)).toHaveLength(1)
    expect(card.body.elements[0].tag).toBe("column_set")
  })
})
