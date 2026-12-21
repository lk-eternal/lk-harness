import { afterEach, describe, expect, it, vi } from "vitest"
import {
  cacheMobileImageDataUrl,
  fetchMobileImageDataUrl,
  peekMobileImageDataUrl,
  watchMobileImageDataUrl,
} from "../src/mobile/api"

const BASE = "http://192.168.1.5:19529"
const TOKEN = "bearer-token"

/** 把 fetch 换成假实现，并记录调用次数 */
function stubFetch(dataUrl?: string) {
  const fn = vi.fn(async () => {
    if (dataUrl === undefined) throw new Error("不该发请求")
    return new Response(JSON.stringify({ ok: true, dataUrl }), { status: 200, headers: { "content-type": "application/json" } })
  })
  vi.stubGlobal("fetch", fn)
  return fn
}

afterEach(() => { vi.unstubAllGlobals() })

describe("手机端图片缓存：刚发出去的图手机上本来就有", () => {
  it("登记之后能读到；缓存键带着电脑端地址，换了地址读不到", () => {
    cacheMobileImageDataUrl(BASE, "/s/a.png", "data:image/png;base64,AAA")
    expect(peekMobileImageDataUrl(BASE, "/s/a.png")).toBe("data:image/png;base64,AAA")
    expect(peekMobileImageDataUrl("http://10.0.0.2:19529", "/s/a.png")).toBeUndefined()
    expect(peekMobileImageDataUrl(BASE, "/s/never.png")).toBeUndefined()
  })

  it("登记之后气泡取图不再向电脑端发请求", async () => {
    const fetchSpy = stubFetch()
    cacheMobileImageDataUrl(BASE, "/s/b.png", "data:image/png;base64,BBB")
    expect(await fetchMobileImageDataUrl(BASE, TOKEN, "/s/b.png", "sess")).toBe("data:image/png;base64,BBB")
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("下载过的图也进缓存：第二次不再请求", async () => {
    const fetchSpy = stubFetch("data:image/png;base64,CCC")
    expect(await fetchMobileImageDataUrl(BASE, TOKEN, "/s/c.png")).toBe("data:image/png;base64,CCC")
    expect(await fetchMobileImageDataUrl(BASE, TOKEN, "/s/c.png")).toBe("data:image/png;base64,CCC")
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it("等这张图的人在登记时收到；取消之后收不到，别的路径也不通知", () => {
    const waiting = vi.fn()
    const cancelled = vi.fn()
    const other = vi.fn()
    watchMobileImageDataUrl(BASE, "/s/d.png", waiting)
    watchMobileImageDataUrl(BASE, "/s/d.png", cancelled)()
    watchMobileImageDataUrl(BASE, "/s/other.png", other)

    cacheMobileImageDataUrl(BASE, "/s/d.png", "data:image/png;base64,DDD")

    expect(waiting).toHaveBeenCalledWith("data:image/png;base64,DDD")
    expect(cancelled).not.toHaveBeenCalled()
    expect(other).not.toHaveBeenCalled()
  })

  it("缩略图和原图分开存、分开请求：URL 带 w，互不命中", async () => {
    const seen: string[] = []
    const fn = vi.fn(async (url: unknown) => {
      const u = String(url)
      seen.push(u)
      const dataUrl = u.includes("w=640") ? "data:image/jpeg;base64,THUMB" : "data:image/png;base64,FULL"
      return new Response(JSON.stringify({ ok: true, dataUrl }), { status: 200, headers: { "content-type": "application/json" } })
    })
    vi.stubGlobal("fetch", fn)
    expect(await fetchMobileImageDataUrl(BASE, TOKEN, "/s/e.png", "sess", { maxWidth: 640 })).toBe("data:image/jpeg;base64,THUMB")
    expect(seen[0]).toContain("w=640")
    expect(peekMobileImageDataUrl(BASE, "/s/e.png")).toBeUndefined()
    expect(peekMobileImageDataUrl(BASE, "/s/e.png", 640)).toBe("data:image/jpeg;base64,THUMB")
    expect(await fetchMobileImageDataUrl(BASE, TOKEN, "/s/e.png", "sess")).toBe("data:image/png;base64,FULL")
    expect(fn).toHaveBeenCalledTimes(2)
    expect(await fetchMobileImageDataUrl(BASE, TOKEN, "/s/e.png", "sess", { maxWidth: 640 })).toBe("data:image/jpeg;base64,THUMB")
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it("最多留 36 张，超出时淘汰最早的", () => {
    for (let i = 0; i < 37; i++) cacheMobileImageDataUrl(BASE, `/s/cap-${i}.png`, `data:image/png;base64,${i}`)
    expect(peekMobileImageDataUrl(BASE, "/s/cap-0.png")).toBeUndefined()
    expect(peekMobileImageDataUrl(BASE, "/s/cap-36.png")).toBe("data:image/png;base64,36")
  })
})
