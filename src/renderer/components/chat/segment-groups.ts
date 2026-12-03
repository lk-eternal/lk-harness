import type { AppChatSegment, AppChatTool } from "../../../shared/app-chat-types"

/** 参与折叠的分段：思考和工具调用 */
export type ProcessSegment = Extract<AppChatSegment, { type: "thinking" | "tools" }>

export type SegmentBlock =
  | { kind: "single"; index: number; seg: AppChatSegment }
  /** 连续的多个思考/工具分段；segs[j] 对应原数组下标 start + j */
  | { kind: "group"; start: number; segs: ProcessSegment[] }

/** 连续的思考/工具分段至少这么多才折成一组；单个分段保持原样 */
const MIN_GROUP_SIZE = 2

function isProcess(seg: AppChatSegment): seg is ProcessSegment {
  return seg.type === "thinking" || seg.type === "tools"
}

/** 把 [from, to) 里连续的思考/工具分段归成一组，其余分段（回复、引用的记录）保持原位；下标是原数组的下标 */
function groupRange(segments: AppChatSegment[], from: number, to: number): SegmentBlock[] {
  const blocks: SegmentBlock[] = []
  let i = from
  while (i < to) {
    const seg = segments[i]
    if (!isProcess(seg)) {
      blocks.push({ kind: "single", index: i, seg })
      i++
      continue
    }
    const run: ProcessSegment[] = []
    for (let j = i; j < to; j++) {
      const s = segments[j]
      if (!isProcess(s)) break
      run.push(s)
    }
    if (run.length >= MIN_GROUP_SIZE) {
      blocks.push({ kind: "group", start: i, segs: run })
    } else {
      run.forEach((s, j) => blocks.push({ kind: "single", index: i + j, seg: s }))
    }
    i += run.length
  }
  return blocks
}

export function groupSegments(segments: AppChatSegment[]): SegmentBlock[] {
  return groupRange(segments, 0, segments.length)
}

/** 收口后折起来的分段：最后一个回复之前、夹着中间说明的思考/工具 */
export type FoldSegment = ProcessSegment | Extract<AppChatSegment, { type: "reply" }>

export type TurnBlock =
  | SegmentBlock
  /** 一段折起来的过程；blocks 是它里面按原规则分好的块，下标仍是原数组的下标 */
  | { kind: "fold"; start: number; segs: FoldSegment[]; blocks: SegmentBlock[] }

function isFoldable(seg: AppChatSegment): seg is FoldSegment {
  return isProcess(seg) || seg.type === "reply"
}

function lastReplyIndex(segments: AppChatSegment[]): number {
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i].type === "reply") return i
  }
  return -1
}

/**
 * 最后一个回复之前，要折起来的区间 [start, end)：连续的思考/工具/回复里，既有中间说明又有过程的才折。
 * 引用的记录（问题、图片、文件）不折，它把前后隔成不同的区间。
 * 只有思考/工具、或只有回复的区间不折：前者已经由 groupSegments 折成一行，后者是 AI 特意给出的正文。
 */
function findFolds(segments: AppChatSegment[]): Array<{ start: number; end: number }> {
  const lastReply = lastReplyIndex(segments)
  const folds: Array<{ start: number; end: number }> = []
  let i = 0
  while (i < lastReply) {
    if (!isFoldable(segments[i])) {
      i++
      continue
    }
    let end = i
    while (end < lastReply && isFoldable(segments[end])) end++
    const run = segments.slice(i, end)
    if (run.some((s) => s.type === "reply") && run.some(isProcess)) folds.push({ start: i, end })
    i = end
  }
  return folds
}

/**
 * 回合里要显示的块。settled（回合已收口、文字已显示完、不是被打断）时，最后一个回复之前夹着说明的过程折成一块，
 * 只留结论；没收口的回合要看过程，被打断的回合最后一段也不一定是结论，都不折
 */
export function layoutTurn(segments: AppChatSegment[], settled: boolean): TurnBlock[] {
  const blocks: TurnBlock[] = []
  let at = 0
  for (const fold of settled ? findFolds(segments) : []) {
    blocks.push(...groupRange(segments, at, fold.start))
    blocks.push({
      kind: "fold",
      start: fold.start,
      segs: segments.slice(fold.start, fold.end) as FoldSegment[],
      blocks: groupRange(segments, fold.start, fold.end),
    })
    at = fold.end
  }
  blocks.push(...groupRange(segments, at, segments.length))
  return blocks
}

export interface FoldSummary {
  thinkings: number
  toolCalls: number
  failed: number
  /** 中间说明的段数 */
  replies: number
}

export function summarizeFold(segs: FoldSegment[]): FoldSummary {
  const { thinkings, toolCalls, failed } = summarizeGroup(segs.filter(isProcess))
  return { thinkings, toolCalls, failed, replies: segs.filter((s) => s.type === "reply").length }
}

export interface GroupSummary {
  thinkings: number
  toolCalls: number
  failed: number
  /** 组内最后一次工具调用：折叠时展示的"最后一条具体的操作" */
  lastTool?: AppChatTool
  /** 组内最后一段思考的耗时；组里没有任何工具调用时用它兜底 */
  lastThinkingMs?: number
  /** 组内最后一个分段是思考（回合进行中意味着"正在思考"） */
  endsWithThinking: boolean
}

export function summarizeGroup(segs: ProcessSegment[]): GroupSummary {
  const summary: GroupSummary = { thinkings: 0, toolCalls: 0, failed: 0, endsWithThinking: false }
  for (const seg of segs) {
    if (seg.type === "thinking") {
      summary.thinkings++
      summary.lastThinkingMs = seg.ms
      continue
    }
    for (const tool of seg.tools) {
      summary.toolCalls++
      if (tool.status === "error") summary.failed++
      summary.lastTool = tool
    }
  }
  summary.endsWithThinking = segs.length > 0 && segs[segs.length - 1].type === "thinking"
  return summary
}
