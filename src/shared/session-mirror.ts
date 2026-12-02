// ── 会话镜像：每个会话一份 mirror.jsonl，逐回合记「用户原文 + 助手正文」─────────────
// 会话滚动、切供应商时，最近几轮从这里整块搬进新账本（<history>）；history_search / history_read 在这里查更早的。
// 保留量（下面的 MIRROR_KEEP_TURNS）和搬运窗口（carryover.ts 的 CARRYOVER_TURNS）是两回事：存得多，搬得少。
// Electron 写、daemon 读，两个进程各自按 root 读写同一个文件，这里没有进程内状态；写入是整读整写，写入方只有 Electron 一个。

import * as fs from "node:fs"
import * as path from "node:path"
import { sessionMirrorPath } from "./session-entry-paths.js"

/** 最多留最近这么多轮 */
export const MIRROR_KEEP_TURNS = 1000
/** 文件体积封顶（字节），和轮数上限谁先到谁生效 */
export const MIRROR_MAX_BYTES = 6 * 1024 * 1024

export interface MirrorQuote {
  message_id: string
  sender_type: string
  sender_open_id?: string
  sender_name?: string
  /** 被引用消息的发送时间（毫秒） */
  at?: number
  text: string
}

export interface MirrorTurn {
  role: "user" | "assistant"
  text: string
  /** 发生时间（毫秒）：用户轮是消息的发送时间，助手轮是回合结束的时间；老文件里的老行没有 */
  at?: number
  quoted_message?: MirrorQuote
  /** 用户轮的发送者 */
  sender_open_id?: string
  sender_name?: string
}

/**
 * 一行记录。n 是会话内单调递增的序号：截掉最旧的行以后，其余行的序号不变，查询时用它定位。
 * 老文件的行没有序号，读取时从 1 起按行补，下一次写入就固化下来。
 */
export interface MirrorRow {
  n: number
  turn: MirrorTurn
}

function isTime(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v > 0
}

function isSeq(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0
}

function parseLine(line: string): { n?: number; turn: MirrorTurn } | undefined {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!raw || typeof raw !== "object") return undefined
  const v = raw as Record<string, unknown>
  if ((v.role !== "user" && v.role !== "assistant") || !nonEmptyString(v.text)) return undefined
  const quote = v.quoted_message && typeof v.quoted_message === "object" ? (v.quoted_message as MirrorQuote) : undefined
  return {
    ...(isSeq(v.n) ? { n: v.n } : {}),
    turn: {
      role: v.role,
      text: v.text.trim(),
      ...(isTime(v.at) ? { at: v.at } : {}),
      ...(quote ? { quoted_message: quote } : {}),
      ...(nonEmptyString(v.sender_open_id) ? { sender_open_id: v.sender_open_id } : {}),
      ...(nonEmptyString(v.sender_name) ? { sender_name: v.sender_name } : {}),
    },
  }
}

/** 没有镜像、读不出来、坏行都当没有；序号不递增的行（手改过的文件）按上一行接着数 */
export function readMirrorRows(root: string, sessionKey: string): MirrorRow[] {
  let raw: string
  try {
    raw = fs.readFileSync(sessionMirrorPath(root, sessionKey), "utf8")
  } catch {
    return []
  }
  const rows: MirrorRow[] = []
  let last = 0
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue
    const parsed = parseLine(line)
    if (!parsed) continue
    const n = parsed.n !== undefined && parsed.n > last ? parsed.n : last + 1
    rows.push({ n, turn: parsed.turn })
    last = n
  }
  return rows
}

/** 追加几轮：正文为空的跳过；没带时间的记当前时间；超出轮数或体积上限就砍最旧的 */
export function appendMirrorRows(root: string, sessionKey: string, turns: readonly MirrorTurn[]): void {
  const fresh = turns.filter((t) => t.text?.trim())
  if (fresh.length === 0) return
  const now = Date.now()
  const rows = readMirrorRows(root, sessionKey)
  let n = rows.at(-1)?.n ?? 0
  for (const t of fresh) rows.push({ n: ++n, turn: { ...t, text: t.text.trim(), at: t.at ?? now } })

  const lines = rows.slice(-MIRROR_KEEP_TURNS).map((r) => JSON.stringify({ n: r.n, ...r.turn }))
  let bytes = 0
  let from = lines.length
  while (from > 0) {
    const size = Buffer.byteLength(lines[from - 1], "utf8") + 1
    if (bytes + size > MIRROR_MAX_BYTES) break
    bytes += size
    from--
  }

  const file = sessionMirrorPath(root, sessionKey)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, lines.slice(from).map((l) => `${l}\n`).join(""), "utf8")
  fs.renameSync(tmp, file)
}

/** 只删文件，不为会话建目录 */
export function clearMirrorFile(root: string, sessionKey: string): void {
  fs.rmSync(sessionMirrorPath(root, sessionKey), { force: true })
}
