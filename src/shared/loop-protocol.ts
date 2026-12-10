/**
 * 单次请求连续对话（loop 模式）的协议：模型自己执行一条等待命令来领下一条消息，一个 run 处理多条消息。
 *
 * 宿主在本机开一个小接口（路径见 LOOP_WAIT_PATH），模型用 Shell 前台执行 curl 去等；
 * 命令输出的开头是下面的标记，告诉模型这是新消息、没有新消息还是该结束了。
 * 提示词、命令、标记、识别「这是不是等待命令」都在这一处，宿主和测试共用。
 */

import { joinPromptBlocks } from "./prompt-markup.js"

/** 等待接口的路径：也是识别「这次工具调用是不是等待」的唯一依据，不要在别处另写 */
export const LOOP_WAIT_PATH = "/lk-loop/wait"

/** 命令输出的第一行：后面跟新消息的信封 */
export const LOOP_MESSAGES_MARK = "[lk-wait:messages]"
/** 命令输出的第一行：等到点还没有新消息，模型应立即再等 */
export const LOOP_TIMEOUT_MARK = "[lk-wait:timeout]"
/** 命令输出的第一行：本会话到此为止，模型不再调用任何工具、直接收尾 */
export const LOOP_END_MARK = "[lk-wait:end]"
/** 命令输出的第一行：这一轮最后一段不是写给用户的正文，宿主没有收口，模型补一段正文后再来等 */
export const LOOP_NO_REPLY_MARK = "[lk-wait:no-reply]"
/** 命令输出的第一行：等待通道失效（口令过期、run 已结束），模型不要重试 */
export const LOOP_ERROR_MARK = "[lk-wait:error]"

/**
 * 一次等待最多挂这么久，到点以 timeout 返回让模型再等。
 * 模型的 Shell 工具有自己的单次调用上限，挂得太久可能被它先掐断；10 分钟远小于已知跑通的 25 分钟。
 */
export const LOOP_WAIT_CAP_MS = 10 * 60 * 1000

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

/**
 * 每次投递末尾带的一句提醒：协议块只在 run 第一轮的开头给一次，轮数多了、上下文长了，模型回复完会忘了再等，
 * 白白多算一次请求。放在每次投递（第一轮的提示词、之后每条新消息的等待命令输出）的最末尾，离它写回复的地方最近。
 */
export const LOOP_REPLY_REMINDER = "（提醒：回复完后立即再运行同一条等待命令，不要结束本回合。）"

/** 每个 run 的第一轮提示词里给一次：怎么等、等到什么怎么办、什么时候收尾 */
export function buildLoopProtocolBlock(command: string): string {
  return joinPromptBlocks([
    "# 连续对话协议",
    "这个会话是长连接：回复完一条消息后不要结束本回合，而是等下一条。",
    [
      "回复完当前消息后，立刻用 Shell 工具在前台运行下面这条命令（不要放后台；block_until_ms 设成 86400000，它不是 curl 的超时，不要给 curl 加 --max-time）：",
      "",
      "```",
      command,
      "```",
    ].join("\n"),
    [
      "命令输出按第一行的标记处理：",
      `- \`${LOOP_MESSAGES_MARK}\`：后面是用户新发来的消息，格式和前面的消息一样。像平常一样处理、回复，回复完再运行同一条命令。`,
      `- \`${LOOP_TIMEOUT_MARK}\`：暂时没有新消息。不要输出任何文字，立即再运行同一条命令。`,
      `- \`${LOOP_NO_REPLY_MARK}\`：你这一轮最后没有写给用户的正文（写在思考里的用户看不到）。把要说的话写成正文，写完再运行同一条命令。`,
      `- \`${LOOP_END_MARK}\` 或 \`${LOOP_ERROR_MARK}\`：不要再运行任何命令，也不要输出任何文字，直接结束本回合。`,
    ].join("\n"),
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
      return `${LOOP_TIMEOUT_MARK}\n暂时没有新消息。不要输出任何文字，立即再运行同一条命令。`
    case "no-reply":
      return `${LOOP_NO_REPLY_MARK}\n这一轮最后一段不是写给用户的正文回复，用户看不到你写在思考里的内容。请把要对用户说的话写成正文；确实没有要说的，也写一句已处理。写完后立即再运行同一条命令。`
    case "end":
      return `${LOOP_END_MARK}\n${r.reason ? `${r.reason}。` : ""}本会话到此结束，不要再运行任何命令，也不要输出任何文字，直接结束本回合。`
    case "error":
      return `${LOOP_ERROR_MARK}\n${r.reason}。不要再运行任何命令，也不要输出任何文字，直接结束本回合。`
  }
}
