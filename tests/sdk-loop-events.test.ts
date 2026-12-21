import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * 单次请求连续对话在 SDK 事件流和流式卡上的表现：真实的 executeSdkTurn / handleSdkEvent / 流式卡 + 假的 @cursor/sdk 与假的 daemon。
 * 要验证的是：等待命令的调用不进卡（running 和 completed 都不进）、模型等下一条期间的输出不进卡、
 * 一轮收口（settleSdkLoopTurn）把这一轮的卡封成最终帧、下一轮开新卡。
 */
const h = vi.hoisted(() => ({
  dir: "",
  create: vi.fn(),
  resume: vi.fn(),
  startWorker: vi.fn(),
  posts: [] as Array<Record<string, unknown>>,
  urls: [] as string[],
  cardSeq: 0,
}))

vi.mock("electron", async () => {
  const fs = await import("node:fs")
  const os = await import("node:os")
  const path = await import("node:path")
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "lk-sdk-loop-"))
  return {
    app: { getPath: () => h.dir, isPackaged: false, getAppPath: () => h.dir, getVersion: () => "0.0.0" },
    BrowserWindow: { getAllWindows: () => [] },
    ipcMain: { handle: vi.fn(), on: vi.fn() },
  }
})
vi.mock("@cursor/sdk", () => ({
  Agent: { resume: h.resume, create: h.create, listRuns: vi.fn(), getRun: vi.fn(), cancelRun: vi.fn() },
  Cursor: { models: { list: vi.fn(async () => []) } },
  JsonlLocalAgentStore: class {},
}))
vi.mock("../electron/ui-logger", () => ({
  pushUiLog: vi.fn(),
  broadcastLog: vi.fn(),
  broadcastSessionStatus: vi.fn(),
}))
vi.mock("../electron/config-store", () => ({
  getAgentResource: vi.fn(() => ({})),
  // 应用内会话：带流式卡，显示思考/工具
  resolveChannelForSession: vi.fn(() => ({ type: "app", showThinking: true, showThinkingOthers: true })),
}))
vi.mock("../electron/daemon-client", () => ({
  readLockFile: vi.fn(() => ({ port: 4321 })),
  httpPost: vi.fn(async (url: string, body: Record<string, unknown>) => {
    h.urls.push(String(url))
    if (!String(url).endsWith("/api/agent-stream-card")) return {}
    h.posts.push(body)
    if (body.action === "ensure") return { ok: true, cardId: `card-${++h.cardSeq}` }
    return { ok: true }
  }),
  notifySessionLaunched: vi.fn(async () => undefined),
}))
vi.mock("../electron/prompt-assembler", () => ({
  resolveDaemonPortForPrompt: vi.fn(() => undefined),
}))
vi.mock("../electron/sdk-session-worker", () => ({
  startSdkWorkerLoop: h.startWorker,
  isSdkWorkerActive: vi.fn(() => false),
  stopSdkWorker: vi.fn(async () => undefined),
}))

import {
  executeSdkTurn,
  launchSdkAgent,
  openStreamForSdkTurn,
  sdkLoopTurnEndsWithReply,
  settleSdkLoopTurn,
  type SdkSessionAgent,
} from "../electron/agent-sdk"
import { createLoopRun } from "../electron/sdk-loop-run"
import { LOOP_REPLY_TOOL, buildLoopWaitCommand } from "../src/shared/loop-protocol"
import { LOOP_MCP_KEY } from "../src/shared/harness-mcp-store"
import { initSessionModelStore } from "../src/shared/session-model-store"
import { getSessionRecord } from "../src/shared/session-overrides-store"

function fakeRun() {
  const queue: unknown[] = []
  let ended = false
  let wake: (() => void) | null = null
  const run = {
    status: "running" as string,
    durationMs: 12,
    result: "",
    cancel: vi.fn(async () => undefined),
    wait: vi.fn(async () => ({})),
    stream: async function* () {
      for (;;) {
        if (queue.length > 0) { yield queue.shift(); continue }
        if (ended) return
        await new Promise<void>((r) => { wake = r })
      }
    },
  }
  return {
    run,
    push(event: unknown) { queue.push(event); wake?.() },
    end(status: string) { run.status = status; ended = true; wake?.() },
  }
}

const WAIT_COMMAND = buildLoopWaitCommand(5123, "abc123", "win32")
const tool = (callId: string, name: string, status: "running" | "completed", args?: unknown) =>
  ({ type: "tool_call", call_id: callId, name, status, ...(args !== undefined ? { args } : {}) })
const text = (t: string) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } })
const status = (s: string) => ({ type: "status", status: s })
/** 发回复工具的调用事件：running 带参数，completed 带参数和结果（和真实事件一样） */
const replyCall = (callId: string, replyText: string, result: unknown = { status: "success", value: { content: [], isError: false } }) => {
  const args = { providerIdentifier: LOOP_MCP_KEY, toolName: LOOP_REPLY_TOOL, args: { text: replyText } }
  return [
    { type: "tool_call", call_id: callId, name: "mcp", status: "running", args },
    { type: "tool_call", call_id: callId, name: "mcp", status: "completed", args, result },
  ]
}

let seq = 0
let session: SdkSessionAgent
let agent: { agentId: string; close: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; getUsage: ReturnType<typeof vi.fn> }

const postsOf = (action: string) => h.posts.filter((p) => p.action === action)
const toolsInCard = () => session.streamAgg!.segments.flatMap((s) => (s.type === "tools" ? s.tools.map((t) => t.callId) : []))

beforeEach(async () => {
  process.env.CURSOR_RIPGREP_PATH = "stub"
  initSessionModelStore(h.dir)
  h.posts.length = 0
  h.urls.length = 0
  h.cardSeq = 0
  h.create.mockReset()
  h.resume.mockReset()
  h.startWorker.mockReset()
  h.startWorker.mockImplementation(() => new Promise<void>(() => {}))
  agent = {
    agentId: "agent-t", close: vi.fn(), send: vi.fn(),
    getUsage: vi.fn(async () => ({ usage: { totalTokens: 4240, inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 40, reasoningTokens: 50 } })),
  }
  h.create.mockResolvedValue(agent)

  seq += 1
  const r = await launchSdkAgent({
    sessionKey: `app_l${seq}|chat${seq}::${h.dir}`,
    chatType: "p2p",
    workspaceDir: h.dir,
    apiKey: "key",
    model: "grok-4.7",
    senderOpenId: "ou_x",
  })
  expect(r.ok).toBe(true)
  session = h.startWorker.mock.calls[0][0] as SdkSessionAgent
})

/** 接一个回合控制器到会话上（和 worker 做的一样），poll 一直挂着 */
function attachLoop() {
  const loop = createLoopRun({
    poll: () => new Promise(() => undefined),
    freshOf: async (m) => m,
    endTurn: async () => undefined,
    beginTurn: async () => ({ text: "", delivery: undefined }),
    turnEndsWithReply: () => sdkLoopTurnEndsWithReply(session),
    eventDrainMs: 0,
  })
  loop.begin({ messages: [{ messageId: "m1", text: "第一条" }], delivery: undefined })
  session.loop = loop
  return loop
}

describe("等待命令的调用不进卡", () => {
  it("running 靠命令里的路径认出来：不进卡，调用 id 被记下；completed 事件同样不进卡", async () => {
    const loop = attachLoop()
    const fr = fakeRun()
    agent.send.mockResolvedValueOnce(fr.run)
    const turn = executeSdkTurn(session, "第一条")
    await vi.waitFor(() => expect(agent.send).toHaveBeenCalled())

    fr.push(text("好的，已处理"))
    fr.push(tool("c-npm", "shell", "running", { command: "npm test" }))
    fr.push(tool("c-wait", "shell", "running", { command: WAIT_COMMAND }))
    await vi.waitFor(() => expect(loop.isCallHidden("c-wait")).toBe(true))
    fr.push(tool("c-wait", "shell", "completed", { command: WAIT_COMMAND }))
    fr.push(tool("c-npm", "shell", "completed", { command: "npm test" }))
    fr.push(status("FINISHED"))
    fr.end("finished")
    await turn

    expect(toolsInCard()).toEqual(["c-npm"]) // 普通工具照常进卡，等待命令不进
    expect(loop.isCallHidden("c-npm")).toBe(false)
  })

  it("completed 事件不带参数也藏得住：靠 running 时记下的调用 id", async () => {
    const loop = attachLoop()
    const fr = fakeRun()
    agent.send.mockResolvedValueOnce(fr.run)
    const turn = executeSdkTurn(session, "第一条")
    await vi.waitFor(() => expect(agent.send).toHaveBeenCalled())

    fr.push(tool("c-wait", "shell", "running", { command: WAIT_COMMAND }))
    await vi.waitFor(() => expect(loop.isCallHidden("c-wait")).toBe(true))
    fr.push(tool("c-wait", "shell", "completed")) // 没有 args
    fr.push(status("FINISHED"))
    fr.end("finished")
    await turn

    expect(toolsInCard()).toEqual([])
  })

  it("没有连续模式（session.loop 为空）：命令长得再像也和普通工具一样，不受影响", async () => {
    const fr = fakeRun()
    agent.send.mockResolvedValueOnce(fr.run)
    const turn = executeSdkTurn(session, "第一条")
    await vi.waitFor(() => expect(agent.send).toHaveBeenCalled())
    fr.push(tool("c-wait", "shell", "running", { command: WAIT_COMMAND }))
    fr.push(status("FINISHED"))
    fr.end("finished")
    await turn
    expect(toolsInCard()).toEqual(["c-wait"])
  })
})

describe("模型有没有输出，和回合收尾时「最近回复」的更新", () => {
  /** 事件流只认这几个成员的替身，可以控制 undelivered */
  function fakeLoopView(opts: { undelivered?: boolean } = {}) {
    const hidden = new Set<string>()
    const view = {
      waiting: false,
      inTurn: true,
      hideCall: vi.fn((id: string) => { hidden.add(id) }),
      isCallHidden: (id: string) => hidden.has(id),
      noteOutput: vi.fn(),
      undelivered: vi.fn(() => opts.undelivered ?? false),
    }
    session.loop = view
    return view
  }
  const touched = () => h.urls.some((u) => u.endsWith("/api/touch-session-reply"))

  async function runWith(events: unknown[]) {
    const fr = fakeRun()
    agent.send.mockResolvedValueOnce(fr.run)
    const turn = executeSdkTurn(session, "第一条")
    await vi.waitFor(() => expect(agent.send).toHaveBeenCalled())
    for (const e of events) fr.push(e)
    fr.push(status("FINISHED"))
    fr.end("finished")
    return turn
  }

  it("正文、思考、普通工具调用都算模型有输出", async () => {
    for (const events of [
      [text("你好")],
      [{ type: "thinking", text: "想一想" }],
      [tool("c1", "shell", "running", { command: "npm test" })],
    ]) {
      const view = fakeLoopView()
      await runWith(events)
      expect(view.noteOutput).toHaveBeenCalled()
    }
  })

  it("只有等待命令的调用（和状态事件）：不算输出", async () => {
    const view = fakeLoopView()
    await runWith([tool("c-wait", "shell", "running", { command: WAIT_COMMAND }), tool("c-wait", "shell", "completed")])
    expect(view.noteOutput).not.toHaveBeenCalled()
  })

  it("模型在等下一条期间的输出不算：那是对命令结果的复述，不是对新一轮的回应", async () => {
    const view = fakeLoopView()
    view.waiting = true
    await runWith([text("收到，继续等")])
    expect(view.noteOutput).not.toHaveBeenCalled()
  })

  it("run 正常结束：照常更新「最近回复」（daemon 据此不再重投）", async () => {
    fakeLoopView({ undelivered: false })
    await runWith([text("好的")])
    await vi.waitFor(() => expect(touched()).toBe(true))
  })

  it("run 结束时新一轮的消息没交到模型手里：不更新「最近回复」，daemon 才会重投这批消息", async () => {
    fakeLoopView({ undelivered: true })
    await runWith([])
    await new Promise((r) => setTimeout(r, 50))
    expect(touched()).toBe(false)
  })

  it("没有连续模式：照常更新「最近回复」，行为不变", async () => {
    await runWith([text("好的")])
    await vi.waitFor(() => expect(touched()).toBe(true))
  })
})

describe("这一轮有没有用发回复工具回复（sdkLoopTurnEndsWithReply）", () => {
  /** 把事件喂给事件流，停在等待命令的调用上（run 还在继续），然后看这一轮的卡 */
  async function untilWaitCall(events: unknown[]) {
    const loop = attachLoop()
    const fr = fakeRun()
    agent.send.mockResolvedValueOnce(fr.run)
    const turn = executeSdkTurn(session, "第一条")
    await vi.waitFor(() => expect(agent.send).toHaveBeenCalled())
    for (const e of events) fr.push(e)
    fr.push(tool("c-wait", "shell", "running", { command: WAIT_COMMAND }))
    await vi.waitFor(() => expect(loop.isCallHidden("c-wait")).toBe(true))
    return { fr, turn }
  }

  async function finish(fr: ReturnType<typeof fakeRun>, turn: Promise<unknown>) {
    fr.end("finished")
    await turn
  }

  it("干完活，用发回复工具发了结论：有回复", async () => {
    const { fr, turn } = await untilWaitCall([tool("c1", "shell", "running", { command: "npm test" }), tool("c1", "shell", "completed"), ...replyCall("r1", "测试通过")])
    expect(sdkLoopTurnEndsWithReply(session)).toBe(true)
    expect([...session.turnReplies!.values()]).toEqual(["测试通过"])
    await finish(fr, turn)
  })

  it("回复写在正文或思考里、没调用工具：没有回复，写得再完整也不算", async () => {
    const { fr, turn } = await untilWaitCall([
      tool("c1", "edit", "running", { path: "notes.md" }),
      tool("c1", "edit", "completed"),
      text("测试通过，已提测"),
      { type: "thinking", text: "MR 已建好并通知测试，dev 还没生效" },
    ])
    expect(sdkLoopTurnEndsWithReply(session)).toBe(false)
    await finish(fr, turn)
  })

  it("这一轮什么都没写：没有回复", async () => {
    const { fr, turn } = await untilWaitCall([])
    expect(sdkLoopTurnEndsWithReply(session)).toBe(false)
    await finish(fr, turn)
  })

  it("发回复工具还在执行（只有 running）或返回了错误：用户没收到，不算发过", async () => {
    const running = await untilWaitCall([replyCall("r1", "在途")[0]])
    expect(sdkLoopTurnEndsWithReply(session)).toBe(false)
    await finish(running.fr, running.turn)
  })

  it("发送失败（工具返回 isError）：不算发过", async () => {
    const { fr, turn } = await untilWaitCall(replyCall("r1", "没发出去", { status: "success", value: { isError: true, content: [] } }))
    expect(sdkLoopTurnEndsWithReply(session)).toBe(false)
    await finish(fr, turn)
  })

  it("分几次发：每次一份，按发出顺序都留着；同一次调用的事件重复到达只算一份", async () => {
    const { fr, turn } = await untilWaitCall([...replyCall("r1", "先说结论"), ...replyCall("r1", "先说结论"), tool("c1", "shell", "running", { command: "ls" }), ...replyCall("r2", "再补一句")])
    expect([...session.turnReplies!.values()]).toEqual(["先说结论", "再补一句"])
    await finish(fr, turn)
  })

  it("发回复的调用和别的工具调用一样进卡，不会被当成等待命令藏起来", async () => {
    const { fr, turn } = await untilWaitCall(replyCall("r1", "好的"))
    expect(toolsInCard()).toContain("r1")
    await finish(fr, turn)
  })

  it("新的一轮开始（openStreamForSdkTurn）：上一轮发过的回复清掉，不带到这一轮", async () => {
    const { fr, turn } = await untilWaitCall(replyCall("r1", "上一轮的回复"))
    expect(sdkLoopTurnEndsWithReply(session)).toBe(true)
    await finish(fr, turn)
    await settleSdkLoopTurn(session)
    openStreamForSdkTurn(session)
    expect(sdkLoopTurnEndsWithReply(session)).toBe(false)
  })

  it("没有流式卡的会话（微信）也能判断：发过回复就是有", async () => {
    session.streamAgg = null
    expect(sdkLoopTurnEndsWithReply(session)).toBe(false)
    session.turnReplies = new Map([["r1", "好的"]])
    expect(sdkLoopTurnEndsWithReply(session)).toBe(true)
  })

  it("没有连续模式（session.loop 为空）：发回复的调用不记，和普通工具一样", async () => {
    const fr = fakeRun()
    agent.send.mockResolvedValueOnce(fr.run)
    const turn = executeSdkTurn(session, "第一条")
    await vi.waitFor(() => expect(agent.send).toHaveBeenCalled())
    for (const e of replyCall("r1", "好的")) fr.push(e)
    fr.push(status("FINISHED"))
    fr.end("finished")
    await turn
    expect(session.turnReplies).toBeUndefined()
    expect(toolsInCard()).toContain("r1")
  })
})

describe("一轮收口和下一轮开卡", () => {
  async function runningTurn() {
    const loop = attachLoop()
    const fr = fakeRun()
    agent.send.mockResolvedValueOnce(fr.run)
    const turn = executeSdkTurn(session, "第一条")
    await vi.waitFor(() => expect(agent.send).toHaveBeenCalled())
    return { loop, fr, turn }
  }

  it("settleSdkLoopTurn：把这一轮的卡封成最终帧（只 finish 一次），返回这一轮的内容；run 还在继续", async () => {
    const { fr, turn } = await runningTurn()
    fr.push(text("这是第一轮的回复"))
    fr.push(tool("c-wait", "shell", "running", { command: WAIT_COMMAND }))
    await vi.waitFor(() => expect(session.loop!.isCallHidden("c-wait")).toBe(true))

    const segments = await settleSdkLoopTurn(session)

    expect(segments.some((s) => s.type === "reply" && s.text.includes("这是第一轮的回复"))).toBe(true)
    const finishes = postsOf("finish")
    expect(finishes).toHaveLength(1)
    expect(finishes[0]).toMatchObject({ card_id: "card-1", standby: true }) // 模型在等待命令里，run 还活着：卡的页脚标「保活中」
    expect(finishes[0].interrupted).toBeUndefined()
    expect(session.streamAgg?.finished).toBe(true)
    expect(session.run).not.toBeNull() // run 没结束

    fr.end("finished")
    await turn
  })

  it("run 还活着时收口也记账本用量：保活期间能看到截至当轮的累计，不等 run 结束", async () => {
    const { fr, turn } = await runningTurn()
    fr.push(text("第一轮回复"))
    await settleSdkLoopTurn(session)
    await vi.waitFor(() => expect(getSessionRecord(session.sessionKey)?.usage).toMatchObject({
      engine: "cursor",
      tokens: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 40 },
    }))
    expect(session.run).not.toBeNull() // run 还没结束，账本已经记上了
    fr.end("finished")
    await turn
  })

  it("收口后模型等下一条期间的输出不进卡、不发卡请求；下一轮开始（openStreamForSdkTurn）才开一张新卡", async () => {
    const { loop, fr, turn } = await runningTurn()
    for (const e of replyCall("r1", "第一轮回复")) fr.push(e)
    fr.push(tool("c-wait", "shell", "running", { command: WAIT_COMMAND }))
    await vi.waitFor(() => expect(loop.isCallHidden("c-wait")).toBe(true))
    // 控制器收口：先让它进入「等待」，再封卡（和 worker 里 endTurn 之后进入等待的顺序一致）
    await settleSdkLoopTurn(session)
    const loopPending = loop.wait(new AbortController().signal)
    await vi.waitFor(() => expect(loop.waiting).toBe(true))
    const before = h.posts.length

    // 等待期间：对命令结果的复述、收尾的话、别的工具，都不进卡
    fr.push(text("收到，继续等"))
    fr.push(tool("c-other", "shell", "running", { command: "echo hi" }))
    fr.push(tool("c-wait", "shell", "completed"))
    await new Promise((r) => setTimeout(r, 30))
    expect(h.posts.length).toBe(before)
    expect(session.streamAgg?.finished).toBe(true)

    // 下一轮开始：开新卡，模型的输出又进卡
    openStreamForSdkTurn(session)
    expect(session.streamAgg?.finished).toBeFalsy()
    expect(session.streamAgg?.segments).toEqual([])
    fr.end("finished")
    await turn
    void loopPending
  })

  it("这一轮全程没有任何输出（不建空卡）：收口只补一次无 cardId 的 finish（daemon 侧无卡时空操作）", async () => {
    const { fr, turn } = await runningTurn()
    const segments = await settleSdkLoopTurn(session)
    expect(segments).toEqual([])
    expect(postsOf("ensure")).toHaveLength(0)
    expect(postsOf("finish")).toHaveLength(1)
    expect(postsOf("finish")[0].card_id).toBeUndefined()
    expect(postsOf("finish")[0].standby).toBe(true) // daemon 侧可能经 MCP 合并持有这张卡，同样标「保活中」
    fr.end("finished")
    await turn
  })

  it("run 结束时模型还在等：没有多余的卡请求（上一轮的卡早就封了）", async () => {
    const { loop, fr, turn } = await runningTurn()
    for (const e of replyCall("r1", "第一轮回复")) fr.push(e)
    fr.push(tool("c-wait", "shell", "running", { command: WAIT_COMMAND }))
    await vi.waitFor(() => expect(loop.isCallHidden("c-wait")).toBe(true))
    await settleSdkLoopTurn(session)
    void loop.wait(new AbortController().signal)
    await vi.waitFor(() => expect(loop.waiting).toBe(true))
    const finishesBefore = postsOf("finish").length

    fr.push(status("FINISHED"))
    fr.end("finished")
    await turn

    expect(postsOf("finish")).toHaveLength(finishesBefore)
    expect(postsOf("ensure")).toHaveLength(1)
  })
})
