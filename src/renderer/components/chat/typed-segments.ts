import type { AppChatSegment } from "../../../shared/app-chat-types"

/** 积压很少时每秒显示多少字 */
export const BASE_CHARS_PER_SEC = 90
/** 积压的追赶时间常数：积压越多速度越快，大段文字约这么多秒追平大半 */
export const CATCHUP_SECONDS = 0.4

type TextSegment = Extract<AppChatSegment, { type: "thinking" | "reply" }>

/** 只有思考和回复有文字；工具、引用的记录、任务清单没有，不参与进度 */
function isText(seg: AppChatSegment): seg is TextSegment {
  return seg.type === "thinking" || seg.type === "reply"
}

export function totalTextLength(segments: readonly AppChatSegment[]): number {
  let total = 0
  for (const seg of segments) if (isText(seg)) total += seg.text.length
  return total
}

/** 进度往前走一帧：速度 = 基础速度 + 积压 / 时间常数，整块文字一次到达也能在两秒内追平 */
export function advanceTyping(shown: number, total: number, elapsedMs: number): number {
  const backlog = total - shown
  if (backlog <= 0) return total
  const charsPerSec = BASE_CHARS_PER_SEC + backlog / CATCHUP_SECONDS
  return Math.min(total, shown + (charsPerSec * elapsedMs) / 1000)
}

/** 截到 count 个字；不把一个代理对（emoji 等）拆成半个 */
function cutText(text: string, count: number): string {
  const lastCode = text.charCodeAt(count - 1)
  const isHighSurrogate = lastCode >= 0xd800 && lastCode <= 0xdbff
  return text.slice(0, isHighSurrogate ? count + 1 : count)
}

/**
 * 按进度截出要显示的分段，顺序推进：进度落在某个文字段中间就截到那里，后面的分段先不出现；
 * 还没轮到的文字段整段不出现。前面的文字都显示完了，没有文字的分段（工具、引用的记录）才出现
 */
export function sliceSegmentsAt(segments: readonly AppChatSegment[], shown: number): AppChatSegment[] {
  const out: AppChatSegment[] = []
  let used = 0
  for (const seg of segments) {
    if (!isText(seg) || seg.text.length === 0) {
      out.push(seg)
      continue
    }
    const left = Math.floor(shown) - used
    if (left <= 0) break
    if (left >= seg.text.length) {
      out.push(seg)
      used += seg.text.length
      continue
    }
    out.push({ ...seg, text: cutText(seg.text, left) })
    break
  }
  return out
}
