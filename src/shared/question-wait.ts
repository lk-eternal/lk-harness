// ── 阻塞式提问：Agent 发完题后原地等用户作答 ─────────────────────────────
// send_question 默认发完题就等：用户把这批题答完，答案作为这次工具调用的结果直接回给 Agent，Agent 接着干活，
// 不用结束这一轮。等不到（超时、用户改发了新消息、这一轮被叫停）就退回原来的做法：
//   · 超时：什么都不消费，题仍然有效，答案仍按原来的规矩（暂存、这一轮结束、题都选完）作为下一条消息交给 Agent
//   · 用户打字：已选的答案连同被关掉的题汇总回给 Agent，新消息排在后面交给它
//   · 叫停 / 结束：直接放弃等待
//   · 用户关卡：点掉卡片小叉就立即结算，只告知已关闭，不带别的指令
// 本文件只管「等」：计时、恰好一次地结算、按会话找到等待的人。题存在哪（应用内记录 / 飞书卡片）、
// 怎么判定答完了、怎么标记已交付，由各通道通过 WaitTarget 告诉它。

import { normalizeSessionKey } from "./channel-types.js";

/** 等待时长：Agent 不传就用默认值；上限受调用方引擎的单次工具调用超时限制（见 questionWaitBudgetMs），不能无限等 */
export const QUESTION_WAIT_DEFAULT_SECONDS = 180;
export const QUESTION_WAIT_MAX_SECONDS = 240;

/**
 * MCP 客户端库默认的单次请求超时。没有声明放宽过的调用方一律按它算：
 * Cursor SDK 引擎的 MCP 客户端用的就是这个默认值，配置里没有可调的项，实测 60 秒就放弃一次调用。
 */
export const MCP_DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

/** 一次调用的总时间里留给发题和回包的余量 */
const REQUEST_SAFETY_MARGIN_MS = 10_000;

/**
 * 这次 send_question 调用（发题 + 等待）最多能挂多久：调用方声明的单次请求超时（没声明按 MCP_DEFAULT_REQUEST_TIMEOUT_MS）减去余量。
 * 超过它，引擎先放弃这次调用，Agent 看到的是协议错误而不是「题仍然有效」的说明。
 */
export function questionWaitBudgetMs(clientRequestTimeoutMs?: number): number {
  return Math.max(0, (clientRequestTimeoutMs ?? MCP_DEFAULT_REQUEST_TIMEOUT_MS) - REQUEST_SAFETY_MARGIN_MS);
}

/** 把 Agent 传的等待秒数收拢到允许范围（最长 QUESTION_WAIT_MAX_SECONDS，且不超过调用预算）；不是数字用默认值；0 = 不等 */
export function clampWaitSeconds(raw: unknown, budgetMs: number): number {
  const ceiling = Math.min(QUESTION_WAIT_MAX_SECONDS, Math.floor(budgetMs / 1000));
  const wanted = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : QUESTION_WAIT_DEFAULT_SECONDS;
  return Math.min(ceiling, Math.max(0, wanted));
}

/** 引擎侧 MCP 客户端对一次工具调用的超时：要比最长等待再多留一分钟（发题本身也要时间），否则等到一半客户端先放弃 */
export const QUESTION_WAIT_REQUEST_TIMEOUT_MS = (QUESTION_WAIT_MAX_SECONDS + 60) * 1000;

/** 一次最多发几道题：再多用户看不过来，卡片也撑不住 */
export const MAX_QUESTIONS_PER_CALL = 8;

/** Agent 传的一道题 */
export interface QuestionInput {
  text: string;
  options: string[];
  multi_select?: boolean;
}

/**
 * send_question 的入参收拢成一批题：单题写法（text + options）和多题写法（questions）二选一。
 * 选项去空白、去空项、最多 10 个；多选至少要 2 个选项才成立。
 */
export function normalizeQuestionInputs(args: {
  text?: string;
  options?: string[];
  multi_select?: boolean;
  questions?: QuestionInput[];
}): { ok: true; questions: QuestionInput[] } | { ok: false; error: string } {
  const hasSingle = args.text !== undefined || args.options !== undefined;
  if (hasSingle && args.questions !== undefined) return { ok: false, error: "text / options 和 questions 二选一：只问一道用 text + options，问多道用 questions" };
  const raw: QuestionInput[] = args.questions !== undefined
    ? args.questions
    : [{ text: args.text ?? "", options: args.options ?? [], ...(args.multi_select !== undefined ? { multi_select: args.multi_select } : {}) }];
  if (raw.length === 0) return { ok: false, error: "questions 至少要有一道题" };
  if (raw.length > MAX_QUESTIONS_PER_CALL) return { ok: false, error: `一次最多发 ${MAX_QUESTIONS_PER_CALL} 道题，现在有 ${raw.length} 道` };
  const questions: QuestionInput[] = [];
  for (const [i, q] of raw.entries()) {
    const label = raw.length > 1 ? `第 ${i + 1} 道题` : "题目";
    const text = q.text?.trim() ?? "";
    const options = (q.options ?? []).map((o) => String(o).trim()).filter(Boolean).slice(0, 10);
    if (!text) return { ok: false, error: `${label}缺少 text` };
    if (options.length === 0) return { ok: false, error: `${label}缺少 options` };
    questions.push({ text, options, ...(q.multi_select === true ? { multi_select: true } : {}) });
  }
  return { ok: true, questions };
}

/** 发出的题给 Agent 的回执：题号放在一起，微信降级的单独说明 */
export function formatSentQuestions(nos: readonly number[], degraded: boolean): string {
  const sent = degraded ? "问题已发送（微信文本降级）" : "问题已发送";
  return nos.length === 0 ? sent : `${sent}，题号 ${nos.join("、")}`;
}

/** 想等但等不了（独立定时任务、微信没有点选卡、题已不在这一轮）：照旧发完就返回，告诉 Agent 答案怎么到 */
export function formatNotWaitable(reason: string): string {
  return `这次不能原地等答案（${reason}）。答案要等你结束本轮、且本轮的题都选完，才作为一条消息交给你；请用一句话说明在等用户选择，然后结束本轮。`;
}

export type WaitOutcome =
  /** 这批题都答完了：答案已经在这里，不会再作为消息交给 Agent */
  | { kind: "answered"; text: string }
  /** 到点没答完：什么都没消费 */
  | { kind: "timeout" }
  /** 用户没点选、直接打字发了新消息：text 是已选的答案和被关掉的题（没有就不带） */
  | { kind: "typed"; text?: string }
  /** 用户把卡关掉了：没有作答，text 是要转达的一句关闭说明（没有就用缺省句） */
  | { kind: "dismissed"; text?: string }
  /** 这一轮结束 / 被叫停 / 调用方断开：等待作废 */
  | { kind: "cancelled" };

/** 判断一道题的归属人是不是归打字的人管 */
export type OwnerFilter = (owner: string | undefined) => boolean;

/**
 * 一批被等待的题。三个方法都是同步的：「是否答完」和「标记已交付」必须在同一个同步段里做完，
 * 才能保证答案恰好交付一次（要么走工具结果，要么走原来的消息，不会两边都送）。
 */
export interface WaitTarget {
  /** 可选标识：notifyDismissed 按它只结算对应那一批（同一会话同时等两张表时不误关另一张） */
  tag?: string;
  /** 都答完了：把这批题标记为已交付并返回汇总文本；没答完什么都不动、返回 undefined */
  takeIfComplete(): string | undefined;
  /**
   * 用户打字：已选的标记为已交付，没选的关掉，返回汇总（可能没有内容）。
   * 这个人管不了这批题（群里别人的题）、或这批题已经没有待处理的，返回 undefined，等待继续。
   */
  closeOnTyped(mayClose: OwnerFilter): { text?: string } | undefined;
  /**
   * 用户关卡：标记关掉并返回一句关闭说明。不支持这一路的目标不实现，等待继续。
   * 这个人管不了这批题、或这批题已经没有待处理的，返回 undefined，等待继续。
   */
  closeOnDismiss?(mayClose: OwnerFilter): { text?: string } | undefined;
}

interface Waiter {
  target: WaitTarget;
  settle(outcome: WaitOutcome): void;
}

export class QuestionWaits {
  private readonly bySession = new Map<string, Set<Waiter>>();

  private key(sessionKey: string): string {
    return normalizeSessionKey(sessionKey) || sessionKey;
  }

  /** 这个会话有没有 Agent 正在原地等答案 */
  has(sessionKey: string): boolean {
    return (this.bySession.get(this.key(sessionKey))?.size ?? 0) > 0;
  }

  /**
   * 开始等：返回结算结果。登记时就已经答完的（用户比 Agent 的调用还快）立刻结算。
   * signal 触发（调用方断开）按 cancelled 结算。
   */
  wait(sessionKey: string, target: WaitTarget, timeoutMs: number, signal?: AbortSignal): Promise<WaitOutcome> {
    return new Promise((resolve) => {
      const done = target.takeIfComplete();
      if (done !== undefined) {
        resolve({ kind: "answered", text: done });
        return;
      }
      const key = this.key(sessionKey);
      let settled = false;
      const waiter: Waiter = {
        target,
        settle: (outcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const set = this.bySession.get(key);
          set?.delete(waiter);
          if (set?.size === 0) this.bySession.delete(key);
          resolve(outcome);
        },
      };
      const timer = setTimeout(() => waiter.settle({ kind: "timeout" }), timeoutMs);
      const onAbort = () => waiter.settle({ kind: "cancelled" });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      let set = this.bySession.get(key);
      if (!set) {
        set = new Set();
        this.bySession.set(key, set);
      }
      set.add(waiter);
    });
  }

  /** 有题被作答了：这个会话里已经答完的批次交付给等着的工具调用。返回是否有批次因此结算 */
  notifyAnswered(sessionKey: string): boolean {
    let any = false;
    for (const waiter of [...(this.bySession.get(this.key(sessionKey)) ?? [])]) {
      const text = waiter.target.takeIfComplete();
      if (text === undefined) continue;
      waiter.settle({ kind: "answered", text });
      any = true;
    }
    return any;
  }

  /** 用户直接打字发了消息：等着的批次按「被用户的话代替」结算 */
  notifyTyped(sessionKey: string, mayClose: OwnerFilter): void {
    for (const waiter of [...(this.bySession.get(this.key(sessionKey)) ?? [])]) {
      const closed = waiter.target.closeOnTyped(mayClose);
      if (closed) waiter.settle({ kind: "typed", ...(closed.text ? { text: closed.text } : {}) });
    }
  }

  /** 用户关掉卡片上的叉：等着的那一批（给了 tag 只结算 tag 对上的那批）按关闭结算 */
  notifyDismissed(sessionKey: string, mayClose: OwnerFilter, tag?: string): void {
    for (const waiter of [...(this.bySession.get(this.key(sessionKey)) ?? [])]) {
      if (tag !== undefined && waiter.target.tag !== tag) continue;
      const closed = waiter.target.closeOnDismiss?.(mayClose);
      if (closed) waiter.settle({ kind: "dismissed", ...(closed.text ? { text: closed.text } : {}) });
    }
  }

  /** 这一轮结束了（正常收口、被叫停）：这个会话里所有等待作废 */
  cancel(sessionKey: string): void {
    for (const waiter of [...(this.bySession.get(this.key(sessionKey)) ?? [])]) waiter.settle({ kind: "cancelled" });
  }
}

/** 一批已答完的题交给 Agent 看的文字（工具结果）：题干和回答在一起，和下一条消息里的汇总同一个格式 */
function answeredText(summary: string): string {
  return `用户已作答：\n\n${summary}\n\n这些答案已经在这里交给你，不会再作为新消息发来，请继续往下做。`;
}

/** 等待结果写给 Agent 看的话 */
export function formatWaitOutcome(outcome: WaitOutcome, waitSeconds: number): string {
  switch (outcome.kind) {
    case "answered":
      return answeredText(outcome.text);
    case "timeout":
      return `用户 ${waitSeconds} 秒内没有答完。这些题仍然有效：要等本轮的题都选完、且你结束本轮后，答案才会作为一条消息交给你，答了一部分的也不会先交给你。`
        + "现在请用一句话说明在等用户选择，然后结束本轮；不要重复发题，也不要撤回。";
    case "typed":
      return [
        "用户没有点选，而是直接发了新消息；新消息会在你结束本轮后交给你。",
        outcome.text ? `题目的情况：\n\n${outcome.text}\n\n没答的题已经关闭。` : "",
        "请根据现有信息尽快收尾、结束本轮，不要再追问这些题。",
      ].filter(Boolean).join("\n\n");
    case "dismissed":
      return outcome.text ?? "用户关闭了表单。";
    case "cancelled":
      return "等待已取消（本轮已经结束，或被用户叫停）。";
  }
}
