import { afterEach, describe, expect, it } from "vitest"
import { registerLoopWait, stopLoopWaitServer } from "../electron/loop-wait-server"
import { LOOP_END_MARK, LOOP_ERROR_MARK, LOOP_MESSAGES_MARK, LOOP_TIMEOUT_MARK, LOOP_WAIT_PATH } from "../src/shared/loop-protocol"

afterEach(async () => {
  await stopLoopWaitServer()
})

const url = (port: number, token: string) => `http://127.0.0.1:${port}${LOOP_WAIT_PATH}?token=${token}`

describe("单次请求的等待接口", () => {
  it("口令对应的处理函数返回什么，正文第一行就是对应的标记", async () => {
    const reg = await registerLoopWait(async () => ({ kind: "messages", text: "<turn>你好</turn>" }))
    const res = await fetch(url(reg.port, reg.token))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("text/plain")
    const body = await res.text()
    expect(body.split("\n")[0]).toBe(LOOP_MESSAGES_MARK)
    expect(body).toContain("<turn>你好</turn>")
    reg.dispose()
  })

  it("timeout / end 同理", async () => {
    const t = await registerLoopWait(async () => ({ kind: "timeout", count: 1, waitedMs: 0 }))
    expect((await (await fetch(url(t.port, t.token))).text()).split("\n")[0]).toBe(LOOP_TIMEOUT_MARK)
    const e = await registerLoopWait(async () => ({ kind: "end", reason: "收尾" }))
    expect((await (await fetch(url(e.port, e.token))).text()).split("\n")[0]).toBe(LOOP_END_MARK)
  })

  it("口令不对、已注销：200 + error 标记，不是 404（模型读正文，不读状态码）", async () => {
    const reg = await registerLoopWait(async () => ({ kind: "timeout", count: 1, waitedMs: 0 }))
    const bad = await fetch(url(reg.port, "nope"))
    expect(bad.status).toBe(200)
    expect((await bad.text()).split("\n")[0]).toBe(LOOP_ERROR_MARK)

    reg.dispose()
    const gone = await fetch(url(reg.port, reg.token))
    expect((await gone.text()).split("\n")[0]).toBe(LOOP_ERROR_MARK)
  })

  it("处理函数抛错：error 标记 + 原因", async () => {
    const reg = await registerLoopWait(async () => { throw new Error("内部故障") })
    const body = await (await fetch(url(reg.port, reg.token))).text()
    expect(body.split("\n")[0]).toBe(LOOP_ERROR_MARK)
    expect(body).toContain("内部故障")
  })

  it("别的路径和方法一律不理", async () => {
    const reg = await registerLoopWait(async () => ({ kind: "timeout", count: 1, waitedMs: 0 }))
    expect((await fetch(`http://127.0.0.1:${reg.port}/other?token=${reg.token}`)).status).toBe(404)
    expect((await fetch(url(reg.port, reg.token), { method: "POST" })).status).toBe(404)
  })

  it("每个 run 一个口令，互不串", async () => {
    const a = await registerLoopWait(async () => ({ kind: "end", reason: "a" }))
    const b = await registerLoopWait(async () => ({ kind: "end", reason: "b" }))
    expect(a.port).toBe(b.port)
    expect(a.token).not.toBe(b.token)
    expect(await (await fetch(url(a.port, a.token))).text()).toContain("a")
    expect(await (await fetch(url(b.port, b.token))).text()).toContain("b")
  })

  it("客户端断开（curl 被杀）：传给处理函数的 signal 随之中止", async () => {
    let seen: AbortSignal | undefined
    let aborted!: () => void
    const abortedSeen = new Promise<void>((r) => { aborted = r })
    const reg = await registerLoopWait((signal) => {
      seen = signal
      signal.addEventListener("abort", () => aborted(), { once: true })
      return new Promise(() => undefined) // 一直挂着
    })
    const ac = new AbortController()
    const req = fetch(url(reg.port, reg.token), { signal: ac.signal }).catch(() => undefined)
    await new Promise((r) => setTimeout(r, 50))
    expect(seen?.aborted).toBe(false)
    ac.abort()
    await req
    await abortedSeen
    expect(seen?.aborted).toBe(true)
  })

  it("可以挂很久再返回（不会被默认的请求超时掐掉）", async () => {
    const reg = await registerLoopWait(() => new Promise((resolve) => setTimeout(() => resolve({ kind: "timeout", count: 1, waitedMs: 0 }), 300)))
    const started = Date.now()
    const body = await (await fetch(url(reg.port, reg.token))).text()
    expect(Date.now() - started).toBeGreaterThanOrEqual(250)
    expect(body.split("\n")[0]).toBe(LOOP_TIMEOUT_MARK)
  })
})
