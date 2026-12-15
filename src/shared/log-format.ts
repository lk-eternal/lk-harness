/**
 * 日志全文落盘；UI 展示时将 sessionKey 替换为友好标签（项目名/会话名）。
 * 匹配必须带 ch_ 前缀，避免误替换路径中的 oc_ 片段。
 */

/** sessionKey 在日志行中的形态（须 ch_ 开头，避免误匹配路径内 oc_） */
const SESSION_KEY_IN_LOG_RE =
  /ch_[a-zA-Z0-9]+\|[^|\s]+(?:::(?:project_[a-f0-9]+|temp_[^\s\]]+|[A-Za-z]:[^\s\]]*))?/g

/** 从完整 sessionKey 生成 UI 短标签（无项目名/页签信息时的兜底） */
export function shortenSessionKeyForUi(sessionKey: string): string {
  const sk = sessionKey.trim()
  const proj = sk.match(/::project_([a-f0-9]+)/i)
  if (proj) return `📦 ${proj[1].slice(0, 8)}`

  const sep = sk.indexOf("::")
  if (sep >= 0) {
    const suffix = sk.slice(sep + 2)
    if (/[\\/]/.test(suffix)) {
      const base = suffix.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || suffix
      return `📂 ${base}`
    }
    if (suffix.startsWith("temp_")) return `⏳ temp:${suffix.slice(5, 13)}`
  }

  const chatPart = sk.includes("|") ? sk.slice(sk.indexOf("|") + 1) : sk
  const chat = (chatPart.split("::")[0] || chatPart).slice(0, 14)
  return chat
}

/** 日志里 `[taskId]` 形态（UUID 或含连字符的 slug，避免误匹配 [SDK]/[Agent]） */
const BRACKETED_TASK_SESSION_RE =
  /\[([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z][a-z0-9]*(?:-[a-z0-9-]+)+)\]/gi

/** 日志 UI 展示：sessionKey → 友好标签，其它内容（含完整路径）不动 */
export function formatLogLineForUi(
  line: string,
  resolveLabel?: (sessionKey: string) => string | undefined,
): string {
  const replaceTaskBracket = (s: string) =>
    s.replace(BRACKETED_TASK_SESSION_RE, (full, id: string) => {
      const label = resolveLabel?.(id)
      if (!label) return full
      return `[${label}]`
    })

  // Prompt / worker 回合日志含 session_key 与长 result，不可做缩短替换
  // （System Prompt：Pi 引擎启动/恢复/变更时的 system prompt 全文，协议里同样带 sessionKey 形态的文字）
  if (/(?:启动|恢复|worker 回合) Prompt:|System Prompt:/.test(line) || /worker 回合结束/.test(line)) return replaceTaskBracket(line)

  const withChatKeys = line.replace(
    SESSION_KEY_IN_LOG_RE,
    (sk) => resolveLabel?.(sk) || shortenSessionKeyForUi(sk),
  )
  return replaceTaskBracket(withChatKeys)
}

const LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}) \[(\w+)\] (\w+) (.*)$/

/** 与主进程 escapeLogContentSingleLine 对应：展示时把 ⏎ 标记还原为换行 */
export function displayLogMessageBody(msg: string): string {
  return msg.replace(/⏎/g, "\n")
}

/** 界面上一行日志的样子：标准格式的拆成 时间 / 进程 / 级别 / 正文，其它的整行当正文 */
export type LogLineView =
  | { kind: "plain"; text: string }
  | { kind: "entry"; ts: string; proc: string; level: string; body: string }

/** 日志行在界面上实际显示的内容（sessionKey 已换成标签、⏎ 已还原成换行） */
export function parseLogLineForUi(
  line: string,
  resolveLabel?: (sessionKey: string) => string | undefined,
): LogLineView {
  const view = formatLogLineForUi(line, resolveLabel)
  const m = LOG_LINE_RE.exec(view)
  if (!m) return { kind: "plain", text: displayLogMessageBody(view) }
  return { kind: "entry", ts: m[1], proc: m[2], level: m[3], body: displayLogMessageBody(m[4]) }
}

/** 界面上高亮搜索词时分别去找的几段文字；命中条数、上一条/下一条必须和它一致，否则高亮了却数不到 */
export function logLineSegments(view: LogLineView): string[] {
  return view.kind === "plain" ? [view.text] : [view.ts, `[${view.proc}]`, view.level, view.body]
}

/**
 * 这一行在界面上有没有命中搜索词（大小写不敏感）。
 * 按界面上显示的文字找，不是按磁盘上的原始行：日志框把会话键换成了「📦 项目名」之类的标签，
 * 用户搜的是眼睛看到的字，原始行里没有它。
 */
export function logLineMatches(
  line: string,
  query: string,
  resolveLabel?: (sessionKey: string) => string | undefined,
): boolean {
  const q = query.toLowerCase()
  if (!q) return false
  return logLineSegments(parseLogLineForUi(line, resolveLabel)).some((s) => s.toLowerCase().includes(q))
}

/** 将 Dashboard sessionTabs 的 label/kind 转成紧凑标签（图标 + 名，不含分支） */
export function cardLabelFromSessionTab(tab: {
  kind: string
  label: string
}): string {
  if (tab.kind === "project") {
    const name = tab.label.split(" · ")[0]?.trim() || tab.label
    return `📦 ${name}`
  }
  if (tab.kind === "main" || tab.kind === "dir") {
    const name = tab.label.replace("（主）", "").split(" · ")[0]?.trim() || tab.label
    return `📂 ${name}`
  }
  if (tab.kind === "temp") return `⏳ ${tab.label}`
  if (tab.kind === "task") return tab.label.startsWith("⏰") ? tab.label : `⏰ ${tab.label}`
  return tab.label
}
