// ── 回合收口后的过程折叠：飞书流式卡和应用内聊天共用 ─────────────────────────
// 哪些分段折起来、折叠头怎么写，只在这里定；两端各自只管把折起来的内容画出来。

/** 折叠规则只看分段的三种身份：过程（思考、工具）、回复、其余（问题、图片、文件等交付给用户的内容） */
export type TurnSegmentKind = "process" | "reply" | "other"

export interface FoldRange {
  /** 起点，含 */
  start: number
  /** 终点，不含 */
  end: number
}

/**
 * 回合收口后要折起来的区间：最后一个回复是结论，它之前连续的过程/回复里，既有中间说明又有过程的才折。
 * 其余（问题、图片、文件）不折，它把前后隔成不同的区间。
 * 只有过程、或只有回复的区间不折：前者本来就折成一行，后者是 AI 特意给出的正文。
 */
export function findTurnFolds(kinds: readonly TurnSegmentKind[]): FoldRange[] {
  const lastReply = kinds.lastIndexOf("reply")
  const folds: FoldRange[] = []
  let i = 0
  while (i < lastReply) {
    if (kinds[i] === "other") {
      i++
      continue
    }
    let end = i
    while (end < lastReply && kinds[end] !== "other") end++
    const run = kinds.slice(i, end)
    if (run.includes("reply") && run.includes("process")) folds.push({ start: i, end })
    i = end
  }
  return folds
}

export interface FoldCounts {
  thinkings: number
  toolCalls: number
  /** 中间说明的段数 */
  replies: number
}

/** 折叠头里的数量部分：「思考 2 · 工具 3 · 说明 2 段」，为 0 的项不出现 */
export function formatFoldCounts(counts: FoldCounts): string {
  return [
    counts.thinkings > 0 ? `思考 ${counts.thinkings}` : "",
    counts.toolCalls > 0 ? `工具 ${counts.toolCalls}` : "",
    counts.replies > 0 ? `说明 ${counts.replies} 段` : "",
  ].filter(Boolean).join(" · ")
}
