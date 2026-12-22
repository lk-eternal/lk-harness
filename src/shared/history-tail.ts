// ── 历史轮次截尾：搬运/截断带入新会话时只带最近一尾，轮数与总字符双封顶 ──────
// 供应商搬运（electron/carryover）与聊天截断（chat-truncate）共用这一份，
// 免得两处上限不一致、同一份历史带入新会话时有两套标准。

export const HISTORY_TAIL_TURNS = 30;
export const HISTORY_TAIL_CHARS = 128 * 1024;

/**
 * 取最近 N 轮（总字符封顶，超了砍最旧的）。
 * 最新一轮无论多长都保留：它是当前上下文的起点，砍掉等于没带。
 */
export function takeHistoryTail<T extends { text: string }>(
  turns: readonly T[],
  maxTurns: number = HISTORY_TAIL_TURNS,
  maxChars: number = HISTORY_TAIL_CHARS,
): T[] {
  const tail = turns.slice(-maxTurns);
  let chars = 0;
  const out: T[] = [];
  for (let i = tail.length - 1; i >= 0; i--) {
    const t = tail[i];
    if (out.length > 0 && chars + t.text.length > maxChars) break;
    out.unshift(t);
    chars += t.text.length;
  }
  return out;
}
