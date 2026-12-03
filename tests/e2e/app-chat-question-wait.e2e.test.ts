/**
 * 端到端（真实 daemon 进程 + 真实 MCP 调用）：阻塞式提问。
 *
 * send_question 发完题默认原地等用户作答：这批题答完，答案就是这次工具调用的返回，Agent 不用结束这一轮；
 * 等不到（超时、用户改发消息、这一轮结束、调用方断开）就退回原来的做法——答案在这一轮结束后作为一条消息交给 Agent。
 * 关键是两条路径恰好只走一条：答案不能丢，也不能两边都送。
 *
 * 用 `npm run test:e2e` 运行；不在默认的 `npm test` 里。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { startIsolatedDaemon, waitFor, type ChatItem, type IsolatedDaemon } from "../helpers/isolated-daemon"
import { SKIP_ANSWER } from "../../src/shared/question-answer"

let d: IsolatedDaemon

beforeEach(async () => {
  d = await startIsolatedDaemon()
  expect((await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, text: "开始" })).ok).toBe(true)
  expect(((await d.poll()).messages ?? []).map((m) => m.text)).toEqual(["开始"])
  expect((await d.card("ensure")).ok).toBe(true)
  await d.post("/api/confirm-claimed", { session_key: d.sessionKey })
})
afterEach(async () => { await d?.stop() })

/** Agent 调 send_question（真实 MCP 请求）：返回工具结果的文字；会一直挂到等待结束 */
async function sendQuestion(args: Record<string, unknown>, signal?: AbortSignal, extraHeaders: Record<string, string> = {}): Promise<string> {
  const res = await fetch(d.base + "/mcp-interactive", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Harness-Session-Key": d.sessionKey, ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_question", arguments: args } }),
    signal,
  })
  const raw = await res.text()
  const line = raw.split("\n").find((l) => l.startsWith("data:"))
  const r = JSON.parse(line ? line.slice(5).trim() : raw)
  return r.result.content[0].text as string
}

/** 发起调用但不等结果：返回结果 promise 和「是否已有结果」的探针 */
function startAsking(args: Record<string, unknown>, signal?: AbortSignal, extraHeaders?: Record<string, string>): { result: Promise<string>; settled: () => boolean } {
  let done = false
  const result = sendQuestion(args, signal, extraHeaders).finally(() => { done = true })
  result.catch(() => undefined)
  return { result, settled: () => done }
}

const questions = async (): Promise<ChatItem[]> => (await d.history()).filter((i) => i.kind === "question")
/** 等第 n 道题出现在聊天里（Agent 的调用已经发出题、正在等） */
const questionAt = async (n: number): Promise<ChatItem> => {
  expect(await waitFor(async () => (await questions()).length >= n), `第 ${n} 道题没出现`).toBe(true)
  return (await questions())[n - 1]
}
const pick = (questionId: string, option: string) =>
  d.post("/api/app-chat/send", { sessionKey: d.sessionKey, questionId, option })
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Agent 说完这一轮、进入阻塞 poll：领取到的消息文本（领取后确认已处理） */
const polled = async () => {
  const texts = ((await d.waitPoll()).messages ?? []).map((m) => m.text)
  await d.post("/api/confirm-claimed", { session_key: d.sessionKey })
  return texts
}

describe("答完：答案作为这次调用的返回", () => {
  it("单题：点选后调用立刻返回带题干的答案；这一轮结束时不会再作为消息交第二遍", async () => {
    const ask = startAsking({ text: "用哪个库？", options: ["A", "B"] })
    const q = await questionAt(1)
    expect(ask.settled()).toBe(false)

    expect((await pick(q.id, "B")).ok).toBe(true)
    const text = await ask.result
    expect(text).toContain("题号 1")
    expect(text).toContain("问题 1：用哪个库？\n回答：B")
    expect(text).toContain("不会再作为新消息发来")

    // 已交付：没有「等待」标记，锁定不能再改；结束这一轮后队列里没有这份答案
    expect((await questions())[0].held).toBeUndefined()
    expect((await pick(q.id, "A")).ok).toBe(false)
    expect(await polled()).toEqual([])
  })

  it("多题：一次发三道，最后一道答完才返回，汇总里每题的题干和回答都在", async () => {
    const ask = startAsking({
      questions: [
        { text: "用哪个库？", options: ["A", "B"] },
        { text: "给哪些人开？", options: ["甲", "乙", "丙"], multi_select: true },
        { text: "什么时候发？", options: ["今天", "明天"] },
      ],
    })
    const q1 = await questionAt(1)
    const q2 = await questionAt(2)
    const q3 = await questionAt(3)

    await pick(q1.id, "B")
    await pick(q2.id, "甲、丙")
    await sleep(300)
    expect(ask.settled()).toBe(false)

    await pick(q3.id, "明天")
    const text = await ask.result
    expect(text).toContain("题号 1、2、3")
    expect(text).toContain("问题 1：用哪个库？\n回答：B\n\n问题 2：给哪些人开？\n回答：甲、丙\n\n问题 3：什么时候发？\n回答：明天")
    expect(await polled()).toEqual([])
  })

  it("同一轮里连着发两批：第一批答完不影响第二批，第二批照样阻塞、各自结算", async () => {
    const first = startAsking({ text: "第一批", options: ["是", "否"] })
    const q1 = await questionAt(1)
    await pick(q1.id, "是")
    expect(await first.result).toContain("问题 1：第一批\n回答：是")

    const second = startAsking({ text: "第二批", options: ["是", "否"] })
    const q2 = await questionAt(2)
    expect(second.settled()).toBe(false)
    await pick(q2.id, "否")
    const text = await second.result
    expect(text).toContain("第二批\n回答：否")
    // 第一批的答案不会混进第二批
    expect(text).not.toContain("第一批")
    expect(await polled()).toEqual([])
  })
})

describe("等不到答案：退回原来的做法", () => {
  it("超时：返回「没有答完」和进度，什么都不消费；已选的答案留着，这一轮结束后照旧作为一条消息交出", async () => {
    const ask = startAsking({
      questions: [{ text: "用哪个库？", options: ["A", "B"] }, { text: "要不要加测试？", options: ["要", "不要"] }],
      wait_seconds: 2,
    })
    const q1 = await questionAt(1)
    const q2 = await questionAt(2)
    await pick(q1.id, "A")

    const text = await ask.result
    expect(text).toContain("2 秒内没有答完")
    expect(text).toContain("已答 1/2")
    expect(text).toContain("仍然有效")
    expect((await questions())[0]).toMatchObject({ answered: "A", held: true })

    // 用户晚一点答完第二道；Agent 已经结束这一轮：答案作为一条消息交出
    expect(await polled()).toEqual([])
    // 超时前两道题都挂在回合卡里；回合卡收口后 Agent 又说了一句话，落在它们后面
    expect((await d.history()).find((i) => i.kind === "assistant")?.segments?.filter((s) => s.type === "item").map((s) => s.itemId)).toEqual([q1.id, q2.id])
    await d.card("finish")
    expect((await d.post("/api/send-text", { text: "后来的一句话", session_key: d.sessionKey })).ok).toBe(true)

    expect((await pick(q2.id, "要")).ok).toBe(true)
    expect(await polled()).toEqual(["问题 1：用哪个库？\n回答：A\n\n问题 2：要不要加测试？\n回答：要"])

    // 答案是现在才给的：整组（含超时前已选的那道）作为新消息落在聊天最后，渲染不变；回合卡里不再引用
    const history = await d.history()
    expect(history.map((i) => i.kind)).toEqual(["user", "assistant", "text", "question", "question"])
    expect(history.slice(-2).map((i) => [i.text, i.answered, i.held])).toEqual([["用哪个库？", "A", undefined], ["要不要加测试？", "要", undefined]])
    expect(history.some((i) => i.id === q1.id || i.id === q2.id)).toBe(false)
    expect(history.find((i) => i.kind === "assistant")?.segments?.some((s) => s.type === "item")).toBe(false)
  })

  it("wait_seconds=0：发完就返回，答案走原来的路径（这一轮结束、题都选完才交出）", async () => {
    const text = await sendQuestion({ text: "用哪个库？", options: ["A", "B"], wait_seconds: 0 })
    expect(text).toBe("问题已发送，题号 1")
    const q = await questionAt(1)
    await pick(q.id, "B")
    expect((await questions())[0]).toMatchObject({ answered: "B", held: true })
    expect(await polled()).toEqual(["问题 1：用哪个库？\n回答：B"])
  })

  it("用户没点选、直接打字：调用拿到已选的答案和被关掉的题；他的新消息在下一轮交给 Agent，汇总不会再发一遍", async () => {
    const ask = startAsking({
      questions: [{ text: "用哪个库？", options: ["A", "B"] }, { text: "要不要加测试？", options: ["要", "不要"] }],
    })
    const q1 = await questionAt(1)
    const q2 = await questionAt(2)
    await pick(q1.id, "A")
    expect(ask.settled()).toBe(false)

    expect((await d.post("/api/app-chat/send", { sessionKey: d.sessionKey, text: "第二个我想先聊聊" })).ok).toBe(true)
    const text = await ask.result
    expect(text).toContain("没有点选")
    expect(text).toContain("问题 1：用哪个库？\n回答：A")
    expect(text).toContain("问题 2：要不要加测试？\n[用户未作答, 系统已自动关闭]")
    expect(text).toContain("没答的题已经关闭")

    expect((await questions())[0].held).toBeUndefined()
    expect((await questions())[1]).toMatchObject({ closedNote: "问题已关闭" })
    expect((await pick(q2.id, "要")).ok).toBe(false)
    expect(await polled()).toEqual(["第二个我想先聊聊"])
  })

  it("这一轮被结束（叫停 / 确认完成）：等待作废，题不动；之后选的答案按原来的路径交出，不丢", async () => {
    const ask = startAsking({ text: "用哪个库？", options: ["A", "B"] })
    const q = await questionAt(1)

    await d.post("/api/confirm-claimed", { session_key: d.sessionKey })
    const text = await ask.result
    expect(text).toContain("等待已取消")
    expect((await questions())[0].closedNote).toBeUndefined()

    expect((await pick(q.id, "B")).ok).toBe(true)
    expect(await polled()).toEqual(["问题 1：用哪个库？\n回答：B"])
  })

  it("调用方断开（引擎放弃这次调用）：等待作废，之后选的答案不被幽灵等待吞掉", async () => {
    const abort = new AbortController()
    const ask = startAsking({ text: "用哪个库？", options: ["A", "B"] }, abort.signal)
    const q = await questionAt(1)

    abort.abort()
    await expect(ask.result).rejects.toThrow()
    // daemon 侧要等连接关闭的事件传到才会撤掉登记
    await sleep(500)

    expect((await pick(q.id, "B")).ok).toBe(true)
    expect(await polled()).toEqual(["问题 1：用哪个库？\n回答：B"])
  })
})

describe("跳过和手动输入", () => {
  it("一批三道：一道跳过、一道手动输入、一道点选；答完才返回，汇总里跳过有标记、手动输入原样带回", async () => {
    const ask = startAsking({
      questions: [
        { text: "用哪个库？", options: ["A", "B"] },
        { text: "给哪些人开？", options: ["甲", "乙"], multi_select: true },
        { text: "什么时候发？", options: ["今天", "明天"] },
      ],
    })
    const q1 = await questionAt(1)
    const q2 = await questionAt(2)
    const q3 = await questionAt(3)

    expect((await pick(q1.id, "都不合适，用 C 库")).ok).toBe(true)
    expect((await pick(q2.id, SKIP_ANSWER)).ok).toBe(true)
    await sleep(300)
    expect(ask.settled()).toBe(false)
    // 已作答（含跳过）的题在聊天记录里照常带答案，界面据此显示「你的回答 / 已跳过」
    expect((await questions()).slice(0, 2)).toMatchObject([
      { answered: "都不合适，用 C 库", held: true },
      { answered: SKIP_ANSWER, held: true },
    ])

    await pick(q3.id, "明天")
    const text = await ask.result
    expect(text).toContain("问题 1：用哪个库？\n回答：都不合适，用 C 库")
    expect(text).toContain("问题 2：给哪些人开？\n[用户选择跳过，不想回答这道题]")
    expect(text).toContain("问题 3：什么时候发？\n回答：明天")
    expect(await polled()).toEqual([])
  })

  it("全部跳过也算答完：调用立刻返回，不会一直等", async () => {
    const ask = startAsking({ text: "用哪个库？", options: ["A", "B"] })
    const q = await questionAt(1)
    await pick(q.id, SKIP_ANSWER)
    expect(await ask.result).toContain("问题 1：用哪个库？\n[用户选择跳过，不想回答这道题]")
    expect(await polled()).toEqual([])
  })

  it("不等（wait_seconds=0）：跳过的答案走原来的路径，这一轮结束后作为一条消息交出", async () => {
    await sendQuestion({ text: "用哪个库？", options: ["A", "B"], wait_seconds: 0 })
    const q = await questionAt(1)
    await pick(q.id, SKIP_ANSWER)
    expect(await polled()).toEqual(["问题 1：用哪个库？\n[用户选择跳过，不想回答这道题]"])
  })

  it("跳过的题不能再改：已交付后再点 → 失败", async () => {
    const ask = startAsking({ text: "用哪个库？", options: ["A", "B"] })
    const q = await questionAt(1)
    await pick(q.id, SKIP_ANSWER)
    await ask.result
    expect((await pick(q.id, "A")).ok).toBe(false)
  })
})

describe("参数", () => {
  it("text / options 和 questions 同时给：报错，什么都不发", async () => {
    const text = await sendQuestion({ text: "x", options: ["A"], questions: [{ text: "y", options: ["B"] }] })
    expect(text).toContain("[send_failed]")
    expect(text).toContain("二选一")
    expect(await questions()).toEqual([])
  })

  it("一道题都不给：报错", async () => {
    const text = await sendQuestion({})
    expect(text).toContain("[send_failed]")
    expect(await questions()).toEqual([])
  })

  it("等待秒数超过上限：收到上限，调用照常发出并等待", async () => {
    const ask = startAsking({ text: "用哪个库？", options: ["A", "B"], wait_seconds: 99999 })
    const q = await questionAt(1)
    await pick(q.id, "A")
    expect(await ask.result).toContain("回答：A")
  })

  it("调用方声明了更短的单次调用超时：等待收紧到声明值减 10 秒的余量，超大的 wait_seconds 也不例外", async () => {
    // 声明 12 秒 → 预算 2 秒；不收紧的话会一直等到 240 秒，测试会超时
    const started = Date.now()
    const text = await sendQuestion({ text: "用哪个库？", options: ["A", "B"], wait_seconds: 99999 }, undefined, { "X-Harness-Request-Timeout-Ms": "12000" })
    expect(text).toContain("2 秒内没有答完")
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it("调用方的声明比较宽（Pi 的 5 分钟）：答完照样立刻返回", async () => {
    const ask = startAsking({ text: "用哪个库？", options: ["A", "B"] }, undefined, { "X-Harness-Request-Timeout-Ms": "300000" })
    const q = await questionAt(1)
    await pick(q.id, "B")
    expect(await ask.result).toContain("回答：B")
  })
})
