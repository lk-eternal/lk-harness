import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { ImageActions } from "../src/renderer/components/chat/ItemViews"
import { closeLightbox, lightboxStore, openLightbox } from "../src/renderer/components/chat/lightbox-store"
import { LIGHTBOX_ICON_SIZE, LIGHTBOX_TOOL_BUTTON } from "../src/renderer/components/chat/ImageLightbox"

/** 图片的「复制 / 另存为」：缩略图上悬浮的是小按钮；放进放大查看器时要和查看器自己的缩放、关闭按钮一样大 */

const render = (large?: boolean) => renderToStaticMarkup(createElement(ImageActions, { path: "C:/x/a.png", large }))
const buttons = (html: string) => [...html.matchAll(/<button\b[^>]*>.*?<\/button>/g)].map((m) => m[0])
const classOf = (button: string) => /class="([^"]*)"/.exec(button)?.[1]
const iconWidth = (button: string) => /<svg[^>]*\swidth="(\d+)"/.exec(button)?.[1]

describe("ImageActions", () => {
  it("放大查看器里（large）：两个按钮的样式和图标大小，与查看器自己的工具按钮是同一份", () => {
    const bs = buttons(render(true))
    expect(bs).toHaveLength(2)
    for (const b of bs) {
      expect(classOf(b)).toBe(LIGHTBOX_TOOL_BUTTON)
      expect(iconWidth(b)).toBe(String(LIGHTBOX_ICON_SIZE))
    }
  })

  it("查看器里按钮之间的间距和旁边的关闭按钮一致（gap-2）", () => {
    expect(render(true)).toContain('<div class="flex gap-2">')
  })

  it("缩略图上悬浮的（默认）：仍是小按钮，没被放大", () => {
    const bs = buttons(render())
    expect(bs).toHaveLength(2)
    for (const b of bs) {
      expect(classOf(b)).toContain("p-1 ")
      expect(classOf(b)).not.toContain("rounded-full")
      expect(iconWidth(b)).toBe("12")
    }
    expect(render()).toContain('<div class="flex gap-1">')
  })

  it("两种场景都是「复制图片」「另存为」，顺序不变", () => {
    for (const large of [true, false]) {
      const bs = buttons(render(large))
      expect(bs[0]).toContain('title="复制图片"')
      expect(bs[1]).toContain('title="另存为"')
    }
  })

  it("查看器的按钮形状：圆形、p-2.5、图标 18", () => {
    expect(LIGHTBOX_TOOL_BUTTON).toContain("rounded-full")
    expect(LIGHTBOX_TOOL_BUTTON).toContain("p-2.5")
    expect(LIGHTBOX_ICON_SIZE).toBe(18)
  })
})

describe("lightbox-store（全局图片查看器的打开状态）", () => {
  it("打开后能读到请求，订阅者被通知；关闭后清空", () => {
    closeLightbox()
    const seen: string[] = []
    const unsub = lightboxStore.subscribe(() => seen.push(lightboxStore.get()?.path ?? lightboxStore.get()?.src ?? "none"))
    openLightbox({ path: "C:/x/a.png" })
    expect(lightboxStore.get()).toEqual({ path: "C:/x/a.png" })
    closeLightbox()
    expect(lightboxStore.get()).toBeNull()
    expect(seen).toEqual(["C:/x/a.png", "none"])
    unsub()
    openLightbox({ src: "blob:x" })
    expect(seen).toEqual(["C:/x/a.png", "none"])
    closeLightbox()
  })

  it("关闭时触发打开者留下的 onClose，且只触发一次；没打开时关闭不触发", () => {
    let calls = 0
    closeLightbox()
    openLightbox({ src: "blob:y", onClose: () => { calls++ } })
    closeLightbox()
    closeLightbox()
    expect(calls).toBe(1)
  })

  it("还没关又打开另一张：替换为新请求，旧请求的 onClose 不触发", () => {
    let calls = 0
    openLightbox({ src: "blob:1", onClose: () => { calls++ } })
    openLightbox({ src: "blob:2" })
    expect(lightboxStore.get()?.src).toBe("blob:2")
    closeLightbox()
    expect(calls).toBe(0)
    expect(lightboxStore.get()).toBeNull()
  })
})
