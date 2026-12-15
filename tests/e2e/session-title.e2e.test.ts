/**
 * 端到端（真实 daemon 进程 + 真实 MCP 调用）：AI 自己给会话起标题（set_session_title）。
 *
 * 标题只有 Electron 主进程能写，daemon 通过 /api/queue-events 通知它：app-chat-title 事件带 ifAbsent，
 * 主进程只在会话还没有标题时才写。这里验的是 daemon 这一半：
 * 应用内的普通会话发事件；项目会话、不认识的会话不发；标题为空报错。
 *
 * 用 `npm run test:e2e` 运行；不在默认的 `npm test` 里。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { startIsolatedDaemon, waitFor, type IsolatedDaemon } from "../helpers/isolated-daemon"

let d: IsolatedDaemon
let ac: AbortController
let events: Array<Record<string, any>>

beforeEach(async () => {
  d = await startIsolatedDaemon()
  ac = new AbortController()
  events = []
  const res = await fetch(`${d.base}/api/queue-events`, { signal: ac.signal })
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  void (async () => {
    let buf = ""
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split("\n")
        buf = lines.pop() ?? ""
        for (const line of lines) if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)))
      }
    } catch { /* 测试结束时 abort */ }
  })()
})
afterEach(async () => {
  ac.abort()
  await d?.stop()
})

/** Agent 调 set_session_title（真实 MCP 请求）：返回工具结果的文字 */
async function setTitle(sessionKey: string, title: unknown): Promise<string> {
  const res = await fetch(d.base + "/mcp-interactive", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Harness-Session-Key": sessionKey },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "set_session_title", arguments: { title } } }),
  })
  const raw = await res.text()
  const line = raw.split("\n").find((l) => l.startsWith("data:"))
  const r = JSON.parse(line ? line.slice(5).trim() : raw)
  return r.result.content[0].text as string
}

const titleEvents = () => events.filter((e) => e.type === "app-chat-title")
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe("set_session_title", () => {
  it("应用内普通会话：发出 ifAbsent 的标题事件，会话键和标题都对", async () => {
    expect(await setTitle(d.sessionKey, "查昨天的日志")).toContain("标题已记下")
    expect(await waitFor(() => titleEvents().length > 0)).toBe(true)
    expect(titleEvents()).toHaveLength(1)
    expect(titleEvents()[0]).toMatchObject({ type: "app-chat-title", sessionKey: d.sessionKey, title: "查昨天的日志", ifAbsent: true })
  })

  it("标题太长：daemon 先截到 60 个字（主进程再截到 30）", async () => {
    await setTitle(d.sessionKey, "长".repeat(100))
    expect(await waitFor(() => titleEvents().length > 0)).toBe(true)
    expect(Array.from(titleEvents()[0].title as string)).toHaveLength(60)
  })

  it("项目会话：不需要标题，不发事件", async () => {
    const projectKey = d.sessionKey.replace(/::.*$/, "::project_abc123")
    expect(await setTitle(projectKey, "项目标题")).toContain("项目名")
    await sleep(300)
    expect(titleEvents()).toEqual([])
  })

  it("不认识的会话（不是应用内通道）：不发事件，告诉 AI 不用起", async () => {
    expect(await setTitle("ch_gone|oc_chat", "标题")).toContain("只有应用内对话")
    await sleep(300)
    expect(titleEvents()).toEqual([])
  })

  it("标题是空白：报错，不发事件", async () => {
    expect(await setTitle(d.sessionKey, "   ")).toContain("标题不能为空")
    await sleep(300)
    expect(titleEvents()).toEqual([])
  })
})
