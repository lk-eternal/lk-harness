import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"
import QueuedStrip from "../src/renderer/components/chat/QueuedStrip"
import type { AppChatUserItem } from "../src/shared/app-chat-types"

const queued = (id: string, text: string, images?: string[]): AppChatUserItem => ({
  kind: "user", id, ts: 1, text, queued: true, ...(images ? { images } : {}),
})

function render(items: AppChatUserItem[], renderImage?: (path: string, className: string) => unknown): string {
  return renderToStaticMarkup(createElement(QueuedStrip, {
    items,
    onEdit: vi.fn(async () => true),
    onRemove: vi.fn(async () => undefined),
    onSendNow: vi.fn(async () => "soft" as const),
    ...(renderImage ? { renderImage: renderImage as never } : {}),
  }))
}

const thumb = (path: string, className: string) => createElement("img", { "data-thumb": path, className })

describe("暂存区：排队消息里的图片", () => {
  it("传了 renderImage：每张图画成缩略图，不再只显示张数", () => {
    const html = render([queued("a", "看这两张", ["C:/img/1.png", "C:/img/2.png"])], thumb)
    expect((html.match(/data-thumb=/g) ?? []).length).toBe(2)
    expect(html).toContain('data-thumb="C:/img/1.png"')
    expect(html).toContain('data-thumb="C:/img/2.png"')
    expect(html).toContain("看这两张")
    // 原来的「🖼 2」张数小标记不再出现
    expect(html).not.toContain("bg-raised px-1 text-[11px]")
  })

  it("缩略图的尺寸交给 renderImage 的第二个参数（电脑 / 手机共用同一个尺寸）", () => {
    const seen: string[] = []
    render([queued("a", "x", ["p.png"])], (p, cls) => { seen.push(`${p}|${cls}`); return thumb(p, cls) })
    expect(seen).toEqual(["p.png|h-10 w-10"])
  })

  it("没传 renderImage：退回「图片 张数」小标记", () => {
    const html = render([queued("a", "看这两张", ["C:/img/1.png", "C:/img/2.png"])])
    expect(html).not.toContain("data-thumb")
    expect(html).toContain("bg-raised px-1 text-[11px]")
    expect(html).toContain(">2<")
  })

  it("只有图片没有文字：只画缩略图，不留一个空的文字行", () => {
    const html = render([queued("a", "", ["p.png"])], thumb)
    expect(html).toContain('data-thumb="p.png"')
    expect(html).not.toContain("line-clamp-2")
  })

  it("没有图片的消息不画缩略图区", () => {
    const html = render([queued("a", "只有文字"), queued("b", "带图", ["p.png"])], thumb)
    expect((html.match(/data-queued-images/g) ?? []).length).toBe(1)
    expect(html).toContain("只有文字")
  })

  it("每条消息各画各的图", () => {
    const html = render([queued("a", "甲", ["a1.png"]), queued("b", "乙", ["b1.png", "b2.png"])], thumb)
    const [, first = "", second = ""] = html.split("<li ")
    expect(first).toContain('data-thumb="a1.png"')
    expect(first).not.toContain("b1.png")
    expect(second).toContain('data-thumb="b1.png"')
    expect(second).toContain('data-thumb="b2.png"')
    expect(second).not.toContain("a1.png")
  })
})
