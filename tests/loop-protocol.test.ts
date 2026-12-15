import { describe, expect, it } from "vitest"
import {
  LOOP_END_MARK,
  LOOP_ERROR_MARK,
  LOOP_MESSAGES_MARK,
  LOOP_NO_REPLY_MARK,
  LOOP_REPLY_REMINDER,
  LOOP_REPLY_TOOL,
  LOOP_TIMEOUT_MARK,
  LOOP_WAIT_CAP_MS,
  LOOP_WAIT_PATH,
  buildLoopProtocolBlock,
  buildLoopWaitCommand,
  formatLoopWaitResponse,
  isLoopWaitInvocation,
  loopReplyOfToolCall,
} from "../src/shared/loop-protocol"
import { LOOP_MCP_KEY } from "../src/shared/harness-mcp-store"
import { POLL_BLOCK_TIMEOUT_MS } from "../src/shared/poll-protocol"

describe("等待命令", () => {
  it("Windows 用 curl.exe（PowerShell 里 curl 是 Invoke-WebRequest 的别名），其余用 curl", () => {
    expect(buildLoopWaitCommand(5123, "abc", "win32")).toBe(`curl.exe -s "http://127.0.0.1:5123${LOOP_WAIT_PATH}?token=abc"`)
    expect(buildLoopWaitCommand(5123, "abc", "darwin")).toBe(`curl -s "http://127.0.0.1:5123${LOOP_WAIT_PATH}?token=abc"`)
    expect(buildLoopWaitCommand(5123, "abc", "linux").startsWith("curl -s ")).toBe(true)
  })

  it("命令里没有 PowerShell 和 sh 都要转义的字符（& | ; 空格之外）：口令是十六进制，地址是回环", () => {
    const cmd = buildLoopWaitCommand(51801, "0123456789abcdef0123456789abcdef", "win32")
    const url = cmd.slice(cmd.indexOf('"') + 1, cmd.lastIndexOf('"'))
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[a-z/-]+\?token=[0-9a-f]+$/)
  })
})

describe("识别等待调用", () => {
  it("只看 command 字段：执行的是等待命令才算", () => {
    const command = buildLoopWaitCommand(5123, "abc", "win32")
    expect(isLoopWaitInvocation({ command })).toBe(true)
    expect(isLoopWaitInvocation({ command: `${command}; echo done` })).toBe(true)
  })

  it("别的命令、别的字段里碰巧出现路径字样、没有参数，都不算", () => {
    expect(isLoopWaitInvocation({ command: "npm test" })).toBe(false)
    expect(isLoopWaitInvocation({ text: `请看 ${LOOP_WAIT_PATH} 这个接口` })).toBe(false)
    expect(isLoopWaitInvocation({ command: 42 })).toBe(false)
    expect(isLoopWaitInvocation(undefined)).toBe(false)
    expect(isLoopWaitInvocation(null)).toBe(false)
    expect(isLoopWaitInvocation("curl " + LOOP_WAIT_PATH)).toBe(false)
  })
})

describe("提示词", () => {
  const command = buildLoopWaitCommand(5123, "abc", "win32")
  const block = buildLoopProtocolBlock(command)

  it("带上这次的命令，说明前台执行和阻塞时长", () => {
    expect(block).toContain(command)
    expect(block).toContain("block_until_ms")
    expect(block).toContain("86400000")
    expect(block).toContain("前台")
  })

  it("五种标记都交代了怎么办", () => {
    for (const mark of [LOOP_MESSAGES_MARK, LOOP_TIMEOUT_MARK, LOOP_NO_REPLY_MARK, LOOP_END_MARK, LOOP_ERROR_MARK]) {
      expect(block).toContain(mark)
    }
  })

  it("说明命令只对本次有效，旧命令失效", () => {
    expect(block).toContain("只对本次有效")
    expect(block).toContain("已经失效")
  })

  it("说明回复只能用发回复工具：点名 MCP 和工具，正文、思考里的字用户看不到，没什么说的也发一句，结论改用它发", () => {
    expect(block).toContain(LOOP_MCP_KEY)
    expect(block).toContain(LOOP_REPLY_TOOL)
    expect(block).toContain("一个字都看不到")
    expect(block).toContain("已处理")
    expect(block).toContain("send_question")
  })

  it("引 Cursor 提醒的原话，说清它对等待命令不适用、停下的后果，只有 end / error 才收尾", () => {
    expect(block).toContain("Your messages have been flagged as looping")
    expect(block).toContain("不适用")
    expect(block).toContain("不要因此停下")
    expect(block).toContain("新开一次请求")
    expect(block).toContain(`只有第一行是 \`${LOOP_END_MARK}\` 或 \`${LOOP_ERROR_MARK}\` 才收尾`)
  })

  it("发回复排在等待命令之前：先发回复，再去等", () => {
    expect(block.indexOf(LOOP_REPLY_TOOL)).toBeLessThan(block.indexOf(command))
  })
})

describe("识别发回复调用", () => {
  const sent = (text: unknown, extra: Record<string, unknown> = {}) => ({
    status: "completed",
    args: { providerIdentifier: LOOP_MCP_KEY, toolName: LOOP_REPLY_TOOL, args: { text } },
    result: { status: "success", value: { content: [{ text: { text: "回复已发送" } }], isError: false } },
    ...extra,
  })

  it("发成功的发回复调用：返回发出去的正文（去掉首尾空白）", () => {
    expect(loopReplyOfToolCall(sent("  已处理\n"))).toBe("已处理")
  })

  it("还在执行（running）的不算：这时用户还没收到", () => {
    expect(loopReplyOfToolCall(sent("在途", { status: "running" }))).toBeUndefined()
    expect(loopReplyOfToolCall(sent("出错", { status: "error" }))).toBeUndefined()
  })

  it("工具返回了错误（发送失败）：不算发过", () => {
    expect(loopReplyOfToolCall(sent("没发出去", { result: { status: "success", value: { isError: true, content: [] } } }))).toBeUndefined()
    expect(loopReplyOfToolCall(sent("没发出去", { result: { status: "error" } }))).toBeUndefined()
  })

  it("结束事件没带结果也算成功（status 已经是 completed）", () => {
    expect(loopReplyOfToolCall(sent("好的", { result: undefined }))).toBe("好的")
  })

  it("别的 MCP、别的工具、没有正文、参数不对，都不算", () => {
    expect(loopReplyOfToolCall({ status: "completed", args: { providerIdentifier: "lk-harness", toolName: LOOP_REPLY_TOOL, args: { text: "x" } } })).toBeUndefined()
    expect(loopReplyOfToolCall({ status: "completed", args: { providerIdentifier: LOOP_MCP_KEY, toolName: "send_image", args: { text: "x" } } })).toBeUndefined()
    expect(loopReplyOfToolCall(sent(""))).toBeUndefined()
    expect(loopReplyOfToolCall(sent("   "))).toBeUndefined()
    expect(loopReplyOfToolCall(sent(42))).toBeUndefined()
    expect(loopReplyOfToolCall({ status: "completed" })).toBeUndefined()
    expect(loopReplyOfToolCall({ status: "completed", args: "send_reply" })).toBeUndefined()
  })
})

describe("响应正文", () => {
  it("新消息：第一行标记，后面原样是信封，最末尾是回复完要再等的提醒", () => {
    const text = '<turn chat="p2p">\n<message id="om_1">你好</message>\n</turn>'
    const out = formatLoopWaitResponse({ kind: "messages", text })
    expect(out.split("\n")[0]).toBe(LOOP_MESSAGES_MARK)
    expect(out.slice(LOOP_MESSAGES_MARK.length + 1)).toBe(`${text}\n\n${LOOP_REPLY_REMINDER}`)
    expect(out.endsWith(LOOP_REPLY_REMINDER)).toBe(true)
  })

  it("提醒说清楚：回复完立即再运行同一条等待命令，不要结束本回合", () => {
    expect(LOOP_REPLY_REMINDER).toContain("立即再运行同一条等待命令")
    expect(LOOP_REPLY_REMINDER).toContain("不要结束本回合")
  })

  const timeout = (count: number, minutes: number) => formatLoopWaitResponse({ kind: "timeout", count, waitedMs: minutes * 60_000 })

  it("超时：让模型立即再等，且不要输出", () => {
    const out = timeout(1, 24)
    expect(out.split("\n")[0]).toBe(LOOP_TIMEOUT_MARK)
    expect(out).toContain("立即再运行同一条命令")
    expect(out).toContain("不要输出任何文字")
  })

  it("超时：带上第几次、已经等了多久，每次的正文都不一样", () => {
    expect(timeout(3, 72)).toContain("这是第 3 次等待超时，已经等了 72 分钟")
    expect(new Set([timeout(1, 24), timeout(2, 48), timeout(3, 72)]).size).toBe(3)
  })

  it("超时：引 Cursor「重复调用」提醒的原话，说它对等待命令不适用，不要因此收尾", () => {
    const out = timeout(2, 48)
    expect(out).toContain("Your messages have been flagged as looping")
    expect(out).toContain("不适用")
    expect(out).toContain("不要因此停下")
    expect(out).toContain("新开一次请求")
  })

  it("没有发回复：说清楚正文、思考里的内容用户看不到，要调用发回复工具，发完再等", () => {
    const out = formatLoopWaitResponse({ kind: "no-reply" })
    expect(out.split("\n")[0]).toBe(LOOP_NO_REPLY_MARK)
    expect(out).toContain("没有调用 send_reply")
    expect(out).toContain("都看不到")
    expect(out).toContain(LOOP_MCP_KEY)
    expect(out).toContain("再运行同一条命令")
  })

  it("结束：带原因时原因在前，并让模型直接收尾", () => {
    const out = formatLoopWaitResponse({ kind: "end", reason: "空闲太久" })
    expect(out.split("\n")[0]).toBe(LOOP_END_MARK)
    expect(out).toContain("空闲太久。")
    expect(out).toContain("直接结束本回合")
    expect(formatLoopWaitResponse({ kind: "end" })).not.toContain("。本会话到此结束")
  })

  it("失效：说明原因，不让模型重试", () => {
    const out = formatLoopWaitResponse({ kind: "error", reason: "口令无效" })
    expect(out.split("\n")[0]).toBe(LOOP_ERROR_MARK)
    expect(out).toContain("口令无效。")
    expect(out).toContain("不要再运行任何命令")
  })

  const resumed = (count: number, ms: number) => formatLoopWaitResponse({ kind: "resumed", count, waitedMs: ms })

  it("连接恢复后的立即返回：第一行复用 timeout 标记（老提示词也认得），让模型不输出、立即再等", () => {
    const out = resumed(1, 80_000)
    expect(out.split("\n")[0]).toBe(LOOP_TIMEOUT_MARK)
    expect(out).toContain("连接刚恢复")
    expect(out).toContain("立即再运行同一条命令")
    expect(out).toContain("不要输出任何文字")
    expect(out).toContain("Your messages have been flagged as looping")
  })

  it("连接恢复后的立即返回：带上第几次、安静了多久（不足一分钟按秒），每次的正文都不一样", () => {
    expect(resumed(2, 20_000)).toContain("第 2 次")
    expect(resumed(2, 20_000)).toContain("已经 20 秒")
    expect(resumed(3, 9 * 60_000)).toContain("已经 9 分钟")
    expect(new Set([resumed(1, 20_000), resumed(2, 20_000), resumed(2, 9 * 60_000)]).size).toBe(3)
  })

  it("每种响应的第一行互不相同，模型和宿主都靠它区分", () => {
    const firstLines = [
      formatLoopWaitResponse({ kind: "messages", text: "x" }),
      formatLoopWaitResponse({ kind: "timeout", count: 1, waitedMs: 0 }),
      formatLoopWaitResponse({ kind: "no-reply" }),
      formatLoopWaitResponse({ kind: "end" }),
      formatLoopWaitResponse({ kind: "error", reason: "y" }),
    ].map((s) => s.split("\n")[0])
    expect(new Set(firstLines).size).toBe(5)
  })
})

describe("单次等待上限", () => {
  it("24 分钟：等待按 4 分钟一段检查，取整数倍实际就是这个值；最接近 Cursor Claw 的 25 分钟", () => {
    expect(LOOP_WAIT_CAP_MS).toBe(24 * 60 * 1000)
    expect(LOOP_WAIT_CAP_MS % POLL_BLOCK_TIMEOUT_MS).toBe(0)
  })
})
