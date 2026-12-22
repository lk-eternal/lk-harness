/**
 * 端到端（真实 daemon 进程 + 真实 HTTP 接口）：删除/重新回答的计划与截断。
 *
 * 覆盖接口接线（计划只算不改、执行截断、重新回答把原消息重新入队）与会话级闸
 * （回合进行中拒绝）。引擎上下文重置与搬运在 Electron 主进程，那部分由单测覆盖。
 *
 * 用 `npm run test:e2e` 运行；不在默认的 `npm test` 里。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"
import { startIsolatedDaemon, type IsolatedDaemon } from "../helpers/isolated-daemon"

let d: IsolatedDaemon

beforeEach(async () => { d = await startIsolatedDaemon() })
afterEach(async () => { await d?.stop() })

/** 一轮：发消息 → Agent 领取 → 建卡 → 以 reply 收口 → 确认领取（真实 worker 的收尾步），返回卡 id */
async function turn(text: string, reply: string): Promise<string> {
  expect((await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, text })).ok).toBe(true)
  await d.poll()
  const card = await d.card("ensure")
  const done = await d.card("finish", { segments: [{ type: "reply", text: reply }] })
  await d.post("/api/confirm-claimed", { session_key: d.sessionKey })
  return done.cardId ?? card.cardId
}

describe("截断计划与执行（daemon 接口）", () => {
  it("计划只算不改：条数、保留轮次、重答的原消息都对，计划后记录不变", async () => {
    await turn("第一问", "第一答")
    const a2 = await turn("第二问", "第二答")
    const before = await d.history()

    const del = await d.post("/api/app-chat/truncate-plan", { sessionKey: d.sessionKey, anchorId: (await d.users())[1].id, mode: "delete" })
    expect(del.ok).toBe(true)
    expect(del.removedCount).toBe(2)
    expect(del.primingCount).toBe(2)
    expect(del.retainedTurns.map((t: { text: string }) => t.text)).toEqual(["第一问", "第一答"])

    const regen = await d.post("/api/app-chat/truncate-plan", { sessionKey: d.sessionKey, anchorId: a2, mode: "regen" })
    expect(regen.ok).toBe(true)
    expect(regen.trigger).toEqual({ text: "第二问" })

    expect(await d.history()).toEqual(before)
  })

  it("执行删除：锚点及之后从记录里消失", async () => {
    await turn("第一问", "第一答")
    await turn("第二问", "第二答")
    const u2 = (await d.users())[1]

    const applied = await d.post("/api/app-chat/truncate-apply", { sessionKey: d.sessionKey, anchorId: u2.id, mode: "delete" })
    expect(applied.ok).toBe(true)
    expect(applied.removedCount).toBe(2)

    const items = await d.history()
    expect(items.map((i) => i.kind)).toEqual(["user", "assistant"])
    expect((await d.users()).map((u) => u.text)).toEqual(["第一问"])
  })

  it("执行重新回答：截断后返回原消息，重新发出去 Agent 领到的正是它", async () => {
    await turn("第一问", "第一答")
    const a2 = await turn("第二问", "第二答")

    const applied = await d.post("/api/app-chat/truncate-apply", { sessionKey: d.sessionKey, anchorId: a2, mode: "regen" })
    expect(applied.ok).toBe(true)
    expect(applied.trigger).toEqual({ text: "第二问" })
    // 截断已生效：第二问与它的回复都不在了；真正把原消息重新发出去是 Electron 编排层的事
    expect((await d.users()).map((u) => u.text)).toEqual(["第一问"])

    // 编排层就是这样做的：拿 trigger 走正常发送接口
    expect((await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, text: applied.trigger.text })).ok).toBe(true)
    const got = (await d.poll()).messages
    expect(got?.map((m) => m.text)).toEqual(["第二问"])
    const users = await d.users()
    expect(users.map((u) => u.text)).toEqual(["第一问", "第二问"])
  })

  it("重新回答带图的提问：原图还在，重新发出去 Agent 领到图", async () => {
    const png = path.join(d.dataDir, "asked.png")
    fs.writeFileSync(png, "png")
    const sent = await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, text: "看图", images: [png] })
    await d.poll()
    await d.card("ensure")
    const done = await d.card("finish", { segments: [{ type: "reply", text: "看到了" }] })
    await d.post("/api/confirm-claimed", { session_key: d.sessionKey })

    const applied = await d.post("/api/app-chat/truncate-apply", { sessionKey: d.sessionKey, anchorId: done.cardId, mode: "regen" })
    const image = sent.adoptedImages[png]
    expect(applied.trigger).toEqual({ text: "看图", images: [image] })
    expect(fs.existsSync(image)).toBe(true)

    expect((await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, ...applied.trigger })).ok).toBe(true)
    expect((await d.poll()).messages?.map((m) => m.text)).toEqual([`[图片已保存: ${image}]
看图`])
  })

  it("重新回答点选答案引出的回复：问题记录保留，答案由 daemon 重交，不多出用户气泡", async () => {
    await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, text: "第一问" })
    await d.poll()
    await d.card("ensure")
    const asked = await d.post("/api/send-question", { text: "用哪个库？", options: ["A", "B"], session_key: d.sessionKey })
    await d.card("finish", { segments: [{ type: "reply", text: "先问你一下" }] })
    await d.post("/api/confirm-claimed", { session_key: d.sessionKey })
    await d.waitPoll()
    await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, questionId: asked.message_id, option: "B" })
    const answer = "问题 1：用哪个库？\n回答：B"
    expect((await d.waitPoll()).messages?.map((m) => m.text)).toEqual([answer])
    await d.card("ensure")
    const done = await d.card("finish", { segments: [{ type: "reply", text: "按 B 做完了" }] })
    await d.post("/api/confirm-claimed", { session_key: d.sessionKey })
    const before = await d.history()

    const applied = await d.post("/api/app-chat/truncate-apply", { sessionKey: d.sessionKey, anchorId: done.cardId, mode: "regen" })
    expect(applied).toEqual({ ok: true, removedCount: 1 })
    expect(await d.history()).toEqual(before.slice(0, -1))
    expect((await d.poll()).messages?.map((m) => m.text)).toEqual([answer])
  })

  it("回合进行中：计划直接拒绝", async () => {
    await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, text: "第一问" })
    await d.poll()
    await d.card("ensure")
    const u1 = (await d.users())[0]
    const plan = await d.post("/api/app-chat/truncate-plan", { sessionKey: d.sessionKey, anchorId: u1.id, mode: "delete" })
    expect(plan.ok).toBe(false)
    expect(plan.error).toContain("正在处理")
  })
})
