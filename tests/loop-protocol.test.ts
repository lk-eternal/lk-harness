import { describe, expect, it } from "vitest"
import {
  LOOP_END_MARK,
  LOOP_ERROR_MARK,
  LOOP_MESSAGES_MARK,
  LOOP_NO_REPLY_MARK,
  LOOP_REPLY_REMINDER,
  LOOP_TIMEOUT_MARK,
  LOOP_WAIT_CAP_MS,
  LOOP_WAIT_PATH,
  buildLoopProtocolBlock,
  buildLoopWaitCommand,
  formatLoopWaitResponse,
  isLoopWaitInvocation,
} from "../src/shared/loop-protocol"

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

  it("超时：让模型立即再等，且不要输出", () => {
    const out = formatLoopWaitResponse({ kind: "timeout" })
    expect(out.split("\n")[0]).toBe(LOOP_TIMEOUT_MARK)
    expect(out).toContain("立即再运行同一条命令")
    expect(out).toContain("不要输出任何文字")
  })

  it("没有正文回复：说清楚思考里的内容用户看不到，要写成正文，写完再等", () => {
    const out = formatLoopWaitResponse({ kind: "no-reply" })
    expect(out.split("\n")[0]).toBe(LOOP_NO_REPLY_MARK)
    expect(out).toContain("用户看不到")
    expect(out).toContain("写成正文")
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

  it("每种响应的第一行互不相同，模型和宿主都靠它区分", () => {
    const firstLines = [
      formatLoopWaitResponse({ kind: "messages", text: "x" }),
      formatLoopWaitResponse({ kind: "timeout" }),
      formatLoopWaitResponse({ kind: "no-reply" }),
      formatLoopWaitResponse({ kind: "end" }),
      formatLoopWaitResponse({ kind: "error", reason: "y" }),
    ].map((s) => s.split("\n")[0])
    expect(new Set(firstLines).size).toBe(5)
  })
})

describe("单次等待上限", () => {
  it("小于已知跑通过的 25 分钟", () => {
    expect(LOOP_WAIT_CAP_MS).toBeLessThan(25 * 60 * 1000)
    expect(LOOP_WAIT_CAP_MS).toBeGreaterThan(0)
  })
})
