/**
 * 单次请求连续对话（loop 模式）的协议：模型自己执行一条等待命令来领下一条消息，一个 run 处理多条消息。
 *
 * 宿主在本机开一个小接口（路径见 LOOP_WAIT_PATH），模型用 Shell 前台执行 curl 去等；
 * 命令输出的开头是下面的标记，告诉模型这是新消息、没有新消息还是该结束了。
 * 提示词、命令、标记、识别「这是不是等待命令」都在这一处，宿主和测试共用。
 */

import { LOOP_MCP_KEY } from "./harness-mcp-store.js"
import { joinPromptBlocks } from "./prompt-markup.js"

/** 发回复的工具名（挂在 LOOP_MCP_KEY 这个内置 MCP 下）：连续对话里用户只看得到它发出的内容 */
export const LOOP_REPLY_TOOL = "send_reply"

/** 等待接口的路径：也是识别「这次工具调用是不是等待」的唯一依据，不要在别处另写 */
export const LOOP_WAIT_PATH = "/lk-loop/wait"

/** 命令输出的第一行：后面跟新消息的信封 */
export const LOOP_MESSAGES_MARK = "[lk-wait:messages]"
/** 命令输出的第一行：等到点还没有新消息，模型应立即再等 */
export const LOOP_TIMEOUT_MARK = "[lk-wait:timeout]"
/** 命令输出的第一行：本会话到此为止，模型不再调用任何工具、直接收尾 */
export const LOOP_END_MARK = "[lk-wait:end]"
/** 命令输出的第一行：这一轮没有调用发回复工具，宿主没有收口，模型补发回复后再来等 */
export const LOOP_NO_REPLY_MARK = "[lk-wait:no-reply]"
/** 命令输出的第一行：等待通道失效（口令过期、run 已结束），模型不要重试 */
export const LOOP_ERROR_MARK = "[lk-wait:error]"

/**
 * 一次等待最多挂这么久，到点以 timeout 返回让模型再等。
 * 模型的 Shell 工具有自己的单次调用上限，挂得太久可能被它先掐断；25 分钟是 Cursor Claw 在用的值，
 * 等待次数越少，Cursor 判「重复调用」的机会越少。本应用里单次等待到 25 分钟还没实测过。
 */
export const LOOP_WAIT_CAP_MS = 25 * 60 * 1000

/** 等待命令被 Cursor 判成「重复调用」时给模型的说明：这是误报，等待本来就要反复运行，不能因此收尾 */
const LOOP_REPEAT_NOTICE = "如果系统提示你在重复调用同一条命令、陷入循环，这是误报：等待命令本来就要反复运行。忽略它，继续运行同一条命令，不要因此停下、结束回合或总结。"

/** 模型要执行的等待命令。Windows 的 PowerShell 里 curl 是 Invoke-WebRequest 的别名，必须写 curl.exe */
export function buildLoopWaitCommand(port: number, token: string, platform: NodeJS.Platform = process.platform): string {
  const exe = platform === "win32" ? "curl.exe" : "curl"
  return `${exe} -s "http://127.0.0.1:${port}${LOOP_WAIT_PATH}?token=${token}"`
}

/** 某个工具调用的参数是不是在执行等待命令：只看 command 字段，不序列化整个参数（长文本里碰巧出现路径字样会误判） */
export function isLoopWaitInvocation(args: unknown): boolean {
  if (!args || typeof args !== "object") return false
  const command = (args as Record<string, unknown>).command
  return typeof command === "string" && command.includes(LOOP_WAIT_PATH)
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined
}

/**
 * 一次工具调用要是「发回复」且发成功了，返回发出去的回复正文；别的工具、没发成功、正文是空的，返回 undefined。
 * 事件里的 MCP 调用：args = { providerIdentifier: MCP 名, toolName, args: 工具自己的参数 }。
 * 只认调用结束的事件：发送失败时工具返回错误，这时用户没收到，不能算发过。
 */
export function loopReplyOfToolCall(call: { status: string; args?: unknown; result?: unknown }): string | undefined {
  if (call.status !== "completed") return undefined
  const outer = asRecord(call.args)
  if (outer?.providerIdentifier !== LOOP_MCP_KEY || outer.toolName !== LOOP_REPLY_TOOL) return undefined
  const result = asRecord(call.result)
  if (result && (result.status !== "success" || asRecord(result.value)?.isError === true)) return undefined
  const text = asRecord(outer.args)?.text
  return typeof text === "string" && text.trim() ? text.trim() : undefined
}

/**
 * 每次投递末尾带的一句提醒：协议块只在 run 第一轮的开头给一次，轮数多了、上下文长了，模型回复完会忘了再等，
 * 白白多算一次请求。放在每次投递（第一轮的提示词、之后每条新消息的等待命令输出）的最末尾，离它写回复的地方最近。
 */
export const LOOP_REPLY_REMINDER = `（提醒：回复要用 ${LOOP_REPLY_TOOL} 发出；发完立即再运行同一条等待命令，不要结束本回合。）`

/** 每个 run 的第一轮提示词里给一次：怎么等、等到什么怎么办、什么时候收尾 */
export function buildLoopProtocolBlock(command: string): string {
  return joinPromptBlocks([
    "# 连续对话协议",
    "这个会话是长连接：回复完一条消息后不要结束本回合，而是等下一条。",
    [
      `**回复用户只有一种办法：调用 MCP \`${LOOP_MCP_KEY}\` 的 \`${LOOP_REPLY_TOOL}\` 工具。** 你写在正文、思考里的文字，用户一个字都看不到，只有这个工具发出的内容会展示给用户。`,
      `每处理完一条消息，都要调用一次 ${LOOP_REPLY_TOOL}，把要对用户说的结论、分析发出去（Markdown）；没什么要说的，也发一句简短的「已处理」。可以分几次发，每次追加一段。`,
      `原本要「写成本轮最后一段正文」的结论（比如 send_question 说明里提到的），在这里都改用 ${LOOP_REPLY_TOOL} 发。图片、文件、选择题照常用 send_image、send_file、send_question。`,
    ].join("\n"),
    [
      "发完回复后，立刻用 Shell 工具在前台运行下面这条命令（不要放后台；block_until_ms 设成 86400000，它不是 curl 的超时，不要给 curl 加 --max-time）：",
      "",
      "```",
      command,
      "```",
    ].join("\n"),
    [
      "命令输出按第一行的标记处理：",
      `- \`${LOOP_MESSAGES_MARK}\`：后面是用户新发来的消息，格式和前面的消息一样。像平常一样处理，用 ${LOOP_REPLY_TOOL} 回复，发完再运行同一条命令。`,
      `- \`${LOOP_TIMEOUT_MARK}\`：暂时没有新消息。不要输出任何文字，立即再运行同一条命令。`,
      `- \`${LOOP_NO_REPLY_MARK}\`：你这一轮没有调用 ${LOOP_REPLY_TOOL}，用户什么都没收到。调用它把要说的话发出去，发完再运行同一条命令。`,
      `- \`${LOOP_END_MARK}\` 或 \`${LOOP_ERROR_MARK}\`：不要再运行任何命令，也不要输出任何文字，直接结束本回合。`,
    ].join("\n"),
    `${LOOP_REPEAT_NOTICE}只有第一行是 \`${LOOP_END_MARK}\` 或 \`${LOOP_ERROR_MARK}\` 才收尾。`,
    "这条命令是应用和用户之间的通道，不是你的工作内容：不要向用户解释它，不要复述它的输出，等待期间不要做别的事。命令里的地址和口令只对本次有效，以这一条为准，之前出现过的同类命令已经失效。",
  ])
}

export type LoopWaitResult =
  | { kind: "messages"; text: string }
  | { kind: "timeout" }
  | { kind: "no-reply" }
  | { kind: "end"; reason?: string }
  | { kind: "error"; reason: string }

/** 等待接口的响应正文：第一行标记，后面是给模型的内容 */
export function formatLoopWaitResponse(r: LoopWaitResult): string {
  switch (r.kind) {
    case "messages":
      return `${LOOP_MESSAGES_MARK}\n${r.text}\n\n${LOOP_REPLY_REMINDER}`
    case "timeout":
      return `${LOOP_TIMEOUT_MARK}\n暂时没有新消息。不要输出任何文字，立即再运行同一条命令。${LOOP_REPEAT_NOTICE}`
    case "no-reply":
      return `${LOOP_NO_REPLY_MARK}\n这一轮你没有调用 ${LOOP_REPLY_TOOL}，用户什么都没收到：写在正文、思考里的内容他都看不到。请调用 MCP \`${LOOP_MCP_KEY}\` 的 ${LOOP_REPLY_TOOL} 工具，把要对用户说的话发出去；确实没有要说的，也发一句已处理。发完后立即再运行同一条命令。`
    case "end":
      return `${LOOP_END_MARK}\n${r.reason ? `${r.reason}。` : ""}本会话到此结束，不要再运行任何命令，也不要输出任何文字，直接结束本回合。`
    case "error":
      return `${LOOP_ERROR_MARK}\n${r.reason}。不要再运行任何命令，也不要输出任何文字，直接结束本回合。`
  }
}
