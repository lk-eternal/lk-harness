/**
 * 端到端（真实 daemon 进程）：单次请求连续对话里的「发回复」工具（/mcp-loop 的 send_reply）。
 *
 * 不手写地址和请求头，而是用挂载配置（buildBuiltinMcpServers）生成的，和真实 Agent 发出的请求一致：
 * 只有开着连续对话的会话才会挂上这个端点；调用后回复走 /api/send-text，应用内并进回合卡发出时的位置。
 * 用 `npm run test:e2e` 运行；不在默认的 `npm test` 里。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { LOOP_MCP_KEY, buildBuiltinMcpServers } from "../../src/shared/harness-mcp-store"
import { startIsolatedDaemon, type IsolatedDaemon } from "../helpers/isolated-daemon"

let d: IsolatedDaemon

beforeEach(async () => {
  d = await startIsolatedDaemon()
  // 发送接口只认已经注册过的会话：真实使用里总是用户先说了话
  await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, text: "开始" })
  await d.poll()
})
afterEach(async () => { await d?.stop() })

const turnSegments = async () => (await d.history()).find((i) => i.kind === "assistant")?.segments
const textItems = async () => (await d.history()).filter((i) => i.kind === "text")

/** 像 Agent 一样调 send_reply：返回 MCP 的 result（含 isError） */
async function sendReplyAsAgent(args: Record<string, unknown>, sessionKey = d.sessionKey): Promise<{ isError?: boolean; text: string }> {
  const port = Number(new URL(d.base).port)
  const entry = buildBuiltinMcpServers(port, false, "interactive", false, sessionKey, true)[LOOP_MCP_KEY] as {
    url: string
    headers: Record<string, string>
  }
  const res = await fetch(entry.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...entry.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_reply", arguments: args } }),
  })
  const raw = await res.text()
  const line = raw.split("\n").find((l) => l.startsWith("data:"))
  const payload = JSON.parse(line ? line.slice(5).trim() : raw)
  if (payload.error) throw new Error(`MCP 错误: ${JSON.stringify(payload.error)}`)
  return { isError: payload.result.isError, text: (payload.result.content as Array<{ text: string }>).map((c) => c.text).join("\n") }
}

describe("send_reply（/mcp-loop）", () => {
  it("有回合卡：回复并进卡里发出时的位置，成为一段回复；后续流式更新不会冲掉", async () => {
    await d.card("ensure")
    const r = await sendReplyAsAgent({ text: "结论：已处理" })
    expect(r).toEqual({ text: "回复已发送" })
    expect(r.isError).toBeUndefined()
    expect(await turnSegments()).toEqual([{ type: "reply", text: "处理中" }, { type: "reply", text: "结论：已处理", viaTool: true }])
    expect(await textItems()).toEqual([])

    await d.card("update", { segments: [{ type: "reply", text: "处理中" }, { type: "reply", text: "接着说" }] })
    expect((await turnSegments())?.map((s) => (s as { text?: string }).text)).toEqual(["处理中", "结论：已处理", "接着说"])
  })

  it("没有回合卡：落成独立文本记录，用户照样收到", async () => {
    const r = await sendReplyAsAgent({ text: "没人在干活" })
    expect(r).toEqual({ text: "回复已发送" })
    expect((await textItems()).map((i) => i.text)).toEqual(["没人在干活"])
  })

  it("分几次发：每次追加一段，都留在卡里", async () => {
    await d.card("ensure")
    await sendReplyAsAgent({ text: "先说结论" })
    await sendReplyAsAgent({ text: "再补一句" })
    expect((await turnSegments())?.map((s) => (s as { text?: string }).text)).toEqual(["处理中", "先说结论", "再补一句"])
  })

  it("没有调用者会话：发不出去，带 isError 返回（宿主据此不算发过回复）", async () => {
    const port = Number(new URL(d.base).port)
    const res = await fetch(`http://127.0.0.1:${port}/mcp-loop`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_reply", arguments: { text: "没人收" } } }),
    })
    const raw = await res.text()
    const line = raw.split("\n").find((l) => l.startsWith("data:"))
    const payload = JSON.parse(line ? line.slice(5).trim() : raw)
    expect(payload.result.isError).toBe(true)
    expect(payload.result.content[0].text).toContain("send_failed")
    expect(await textItems()).toEqual([])
  })

  it("回合收口：这一轮用 send_reply 回复过，卡里只留它发的内容，Agent 自己的正文不留", async () => {
    await d.card("ensure")
    await sendReplyAsAgent({ text: "结论：已处理" })
    const r = await d.card("finish", { segments: [{ type: "reply", text: "处理中" }, { type: "tools", tools: [{ name: "read", status: "done" }] }, { type: "reply", text: "回复之后又说了一句" }] })
    expect(r.ok).toBe(true)
    // 回复是卡上只有「处理中」一段时发的，留在它所在的位置（在后来的工具之前）
    expect(await turnSegments()).toEqual([
      { type: "reply", text: "结论：已处理", viaTool: true },
      { type: "tools", tools: [{ name: "read", status: "done" }] },
    ])
  })

  it("回合收口：这一轮没调 send_reply（兜底），Agent 的正文照常显示", async () => {
    await d.card("ensure")
    await d.card("finish", { segments: [{ type: "reply", text: "处理中" }, { type: "reply", text: "这是结论" }] })
    expect(await turnSegments()).toEqual([{ type: "reply", text: "处理中" }, { type: "reply", text: "这是结论" }])
  })

  it("回合被打断：Agent 流出来的正文全部保留", async () => {
    await d.card("ensure")
    await sendReplyAsAgent({ text: "结论：已处理" })
    await d.card("finish", { segments: [{ type: "reply", text: "处理中" }, { type: "reply", text: "没说完" }], interrupted: true })
    expect((await turnSegments())?.map((s) => (s as { text?: string }).text)).toEqual(["处理中", "结论：已处理", "没说完"])
  })

  it("正文是空的：参数校验直接拒掉，不发空消息", async () => {
    const r = await sendReplyAsAgent({ text: "" }).catch((e: Error) => ({ isError: true, text: e.message }))
    expect(r.isError).toBe(true)
    expect(await textItems()).toEqual([])
  })
})
