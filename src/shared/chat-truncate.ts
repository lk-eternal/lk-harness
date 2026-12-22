// ── 应用内对话的「删除 / 重新回答」截断计划（纯函数，daemon 与测试共用）────
// 删除 = 从锚点起截断；重新回答 = 从锚点回复前最近的用户消息起截断并把原文重发。
// 截断同时要重置 Agent 上下文：保留部分的历史轮次由调用方带进新会话（搬运块），
// 本文件只算「保留哪些轮次」和「将删多少」，不碰引擎。
import {
  assistantReplyText,
  pendingQuestions,
  type AppChatItem,
  type AppChatQuestionItem,
} from "./app-chat-types.js";
import { takeHistoryTail } from "./history-tail.js";
import { formatQuestionBatchSummary } from "./question-summary.js";

export type ChatTruncateMode = "delete" | "regen";

/** 保留部分的一轮对话原文（搬运块与镜像重建共用；at 是消息时间/回合完成时间） */
export interface RetainedTurn {
  role: "user" | "assistant";
  text: string;
  at?: number;
}

export interface ChatTruncatePlan {
  /** items[cutIndex..] 连同 orphanIds 一起删除 */
  cutIndex: number;
  /** 界面上一共删多少条（尾部 + 只被删掉的回复引用过的内联记录） */
  removedCount: number;
  /** 保留区里只被截断部分引用、截完会失去归属的内联记录 id */
  orphanIds: string[];
  /** 保留区的全部对话轮次（镜像重建用全量） */
  retainedTurns: RetainedTurn[];
  /** 带进新会话的历史（retainedTurns 的最近一尾，已按搬运上限截尾） */
  primingTurns: RetainedTurn[];
  /** regen 时要重新发出去的内容；带 answerAnchorId 的是点选答案，问题记录保留、不补用户气泡 */
  trigger?: { text: string; images?: string[]; answerAnchorId?: string };
}

export type ChatTruncatePlanResult =
  | { ok: true; plan: ChatTruncatePlan }
  | { ok: false; error: string };

function fail(error: string): ChatTruncatePlanResult {
  return { ok: false, error };
}

/** 用户消息的轮次正文：图片走「[图片已保存: 路径]」标记，和正式发送时拼给 Agent 的口径一致 */
function userTurnText(item: Extract<AppChatItem, { kind: "user" }>): string {
  const parts = [...(item.images ?? []).map((p) => `[图片已保存: ${p}]`), item.text].filter(Boolean);
  return parts.join("\n");
}

/** 当作一条新消息交给过 Agent 的点选答案 */
function isSentAnswer(item: AppChatItem): item is AppChatQuestionItem {
  return item.kind === "question" && !!item.sentAsMessage;
}

/** 引出一轮回复的记录：打字发出的消息，或当作新消息交出去的点选答案 */
function isTurnTrigger(item: AppChatItem): boolean {
  return (item.kind === "user" && !item.queued) || isSentAnswer(item);
}

/** 保留区 → 对话轮次：用户原文、每轮回复正文、已交付的问题答案；图片/文件/提示记录不进轮次 */
function buildRetainedTurns(kept: readonly AppChatItem[]): RetainedTurn[] {
  const turns: RetainedTurn[] = [];
  for (const item of kept) {
    switch (item.kind) {
      case "user": {
        if (item.queued) break;
        const text = userTurnText(item);
        if (text) turns.push({ role: "user", text, at: item.ts });
        break;
      }
      case "assistant": {
        const text = assistantReplyText(item.segments);
        if (text) turns.push({ role: "assistant", text, at: item.finishedAt ?? item.ts });
        break;
      }
      case "text": {
        if (item.text) turns.push({ role: "assistant", text: item.text, at: item.ts });
        break;
      }
      case "question": {
        // 已交付的（answered 且不 held）：题干和答案一起进历史；没交出的由整体校验拦掉
        if (item.answered && !item.held) turns.push({ role: "user", text: `问：${item.text}\n答：${item.answered}`, at: item.ts });
        break;
      }
      default:
        break;
    }
  }
  return turns;
}

/** 截断部分引用过的内联记录；保留部分还在引用的不算孤儿（删了引用方也会在列表里现身） */
function orphanIdsOf(kept: readonly AppChatItem[], removed: readonly AppChatItem[]): string[] {
  const refsOf = (items: readonly AppChatItem[]): Set<string> => {
    const refs = new Set<string>();
    for (const item of items) {
      if (item.kind !== "assistant") continue;
      for (const seg of item.segments) if (seg.type === "item") refs.add(seg.itemId);
    }
    return refs;
  };
  const keptRefs = refsOf(kept);
  const removedRefs = refsOf(removed);
  return kept
    .filter((item) => item.kind !== "assistant" && removedRefs.has(item.id) && !keptRefs.has(item.id))
    .map((item) => item.id);
}

/**
 * 对 anchorId 这条算截断计划。锚点只认已投递的用户消息与已完成的 AI 回复；
 * 会话忙/排队这两道闸在调用方（daemon 侧），这里再拦未答完的问题与未完成的回复。
 */
export function planChatTruncate(
  items: readonly AppChatItem[],
  anchorId: string,
  mode: ChatTruncateMode,
): ChatTruncatePlanResult {
  const idx = items.findIndex((i) => i.id === anchorId);
  if (idx < 0) return fail("这条消息已经不存在了");
  const anchor = items[idx];
  if (anchor.kind === "user" && anchor.queued) return fail("排队中的消息请在上方暂存区里删除");

  if (pendingQuestions(items).length > 0) return fail("还有没回答完的问题，先答掉再操作");

  let cutIndex: number;
  // 进历史的截止位置：要重交的答案记录虽然保留，但会随重发再进一次上下文
  let historyEnd: number;
  let trigger: ChatTruncatePlan["trigger"];
  if (mode === "regen") {
    if (anchor.kind !== "assistant") return fail("只能对 AI 的回复点重新回答");
    if (!anchor.finished) return fail("这条回复还没完成，等它结束再操作");
    let at = idx - 1;
    while (at >= 0 && !isTurnTrigger(items[at])) at--;
    const source = items[at];
    if (!source) return fail("这条回复前面找不到你发的消息，无法重新回答");
    if (source.kind === "user") {
      cutIndex = historyEnd = at;
      trigger = { text: source.text, ...(source.images?.length ? { images: [...source.images] } : {}) };
    } else {
      // 同时交出去的好几组答案紧挨着，一起重交
      historyEnd = at;
      while (historyEnd > 0 && isSentAnswer(items[historyEnd - 1])) historyEnd--;
      cutIndex = at + 1;
      const answers = items.slice(historyEnd, cutIndex).filter(isSentAnswer);
      trigger = { text: formatQuestionBatchSummary(answers), answerAnchorId: source.id };
    }
  } else {
    if (anchor.kind === "assistant" && !anchor.finished) return fail("这条回复还没完成，等它结束再操作");
    if (anchor.kind !== "user" && anchor.kind !== "assistant") return fail("这类记录不在这里删除");
    cutIndex = historyEnd = idx;
  }

  const kept = items.slice(0, cutIndex);
  const orphans = orphanIdsOf(kept, items.slice(cutIndex));
  const retainedTurns = buildRetainedTurns(items.slice(0, historyEnd));
  return {
    ok: true,
    plan: {
      cutIndex,
      removedCount: items.length - cutIndex + orphans.length,
      orphanIds: orphans,
      retainedTurns,
      primingTurns: takeHistoryTail(retainedTurns),
      ...(trigger ? { trigger } : {}),
    },
  };
}
