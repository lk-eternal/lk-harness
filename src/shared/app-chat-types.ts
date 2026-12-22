// ── 应用内对话通道：聊天条目与事件（Daemon / Electron / 渲染层共用）──────────────

import { normalizeSessionKey, workspaceDirFromSessionKey } from "./channel-types.js";
import { isTempChatWorkspace } from "./temp-workspace.js";
import { projectIdOfSessionKey } from "./project-app-types.js";
import type { ChatSearchHit } from "./app-chat-search.js";
import type { SessionGroupStates } from "./session-groups.js";

export interface AppChatTool {
  name: string;
  status: string;
  summary?: string;
  ms?: number;
}

export interface AppChatTodo {
  content: string;
  status: string;
}

/** 流式卡时间线分段（与 Electron 流式聚合的载荷同形，去掉飞书专有字段） */
export type AppChatSegment =
  | { type: "thinking"; text: string; ms?: number }
  | { type: "tools"; tools: AppChatTool[] }
  /** viaTool：连续对话里「发回复」工具发的；回合正常收口时，有它就只留它，Agent 自己流出来的正文不再留（见 overlayInlineBlocks） */
  | { type: "reply"; text: string; viaTool?: boolean }
  | { type: "todos"; items: AppChatTodo[] }
  /** 引用一条独立记录（问题、图片、文件）：Agent 在回合中途发的，就显示在它发的那个位置，而不是排到会话末尾 */
  | { type: "item"; itemId: string };

/** 指令回执里的可点击项：点击等于发送 cmd */
export interface AppChatButton {
  label: string;
  cmd: string;
  section?: string;
}

interface AppChatItemBase {
  id: string;
  ts: number;
}

export interface AppChatUserItem extends AppChatItemBase {
  kind: "user";
  text: string;
  /** 本地图片绝对路径 */
  images?: string[];
  /**
   * 排队中：Agent 正在干活时发出、还没投递给 Agent 的消息。
   * 界面把它放在输入框上方的暂存区（可编辑/删除/立即发送），不进聊天流；投递后该字段清掉，才按原位置进入聊天流。
   */
  queued?: boolean;
}

/** 一个回合的流式输出；segments 每次更新整体替换 */
export interface AppChatAssistantItem extends AppChatItemBase {
  kind: "assistant";
  segments: AppChatSegment[];
  finished: boolean;
  /** 回合收口的时间戳；耗时 = finishedAt - ts。收口前和重启时被判定结束的旧记录没有 */
  finishedAt?: number;
  modelLabel?: string;
  /** 回合没跑完就被收口（用户停止、切模型、重置、应用退出、worker 异常结束） */
  interrupted?: boolean;
  /**
   * 单次请求连续对话里收口时 run 还活着在等下一条：页脚标「连续对话中」（带结束保活小钮），用户接着回复会并进这个 run、不新开请求。
   * 下一轮开始或 run 结束时撤掉，所以只有会话里最新的一条回复会有；重启后一律清掉
   */
  standby?: boolean;
}

/** send_text 等独立文本消息 */
export interface AppChatTextItem extends AppChatItemBase {
  kind: "text";
  text: string;
}

export interface AppChatQuestionItem extends AppChatItemBase {
  kind: "question";
  /** 同 id；回答时按它路由回原会话 */
  messageId: string;
  text: string;
  options: string[];
  /** 多选题：可勾选多项后点提交；answered 是勾选项按题目顺序用「、」连成的一条（见 question-multi） */
  multi?: boolean;
  /** 用户选的选项（多选题是勾选项连成的答案） */
  answered?: string;
  /**
   * 已选，但还没交给 Agent：问这道题的那一轮结束、且这一轮的题都选完，才一起交出去。
   * 此时可以改选；交出去之后清掉这个标记，选择才锁定。没有这个字段的旧记录一律视为已交出。
   */
  held?: boolean;
  /** 答案是当作一条新消息交给 Agent 的：对它引出的回复点「重新回答」时，记录保留、只把答案重交一次 */
  sentAsMessage?: boolean;
  /** 问这道题时 Agent 所在的那一轮（见 question-round）。旧记录没有，视为这一轮早已结束 */
  round?: string;
  /** 这道题在它那一轮里的题号：Agent 凭它撤回这道题（见 question-withdraw）。旧记录和不参与轮次的题没有 */
  no?: number;
  closedNote?: string;
}

export interface AppChatImageItem extends AppChatItemBase {
  kind: "image";
  path: string;
}

export interface AppChatFileItem extends AppChatItemBase {
  kind: "file";
  path: string;
  name: string;
}

export interface AppChatNoticeItem extends AppChatItemBase {
  kind: "notice";
  text: string;
  /** 折叠着的全文：text 只是标题行，点「展开全文」才显示（交给 Agent 的长消息，如定时任务结果、项目步骤提示词） */
  detail?: string;
  buttons?: AppChatButton[];
}

export type AppChatItem =
  | AppChatUserItem
  | AppChatAssistantItem
  | AppChatTextItem
  | AppChatQuestionItem
  | AppChatImageItem
  | AppChatFileItem
  | AppChatNoticeItem;

export type AppChatEvent =
  | { type: "item"; sessionKey: string; item: AppChatItem }
  /** 某条记录被移除（暂存区里删除了排队消息） */
  | { type: "remove"; sessionKey: string; itemId: string }
  | { type: "clear"; sessionKey?: string; channelId?: string };

/** 暂存区里的消息：排队中、还没投递给 Agent 的用户消息 */
export function isQueuedUserItem(item: AppChatItem): item is AppChatUserItem {
  return item.kind === "user" && item.queued === true;
}

/** 聊天流里要显示的条目：排队中的消息只出现在暂存区 */
export function chatStreamItems(items: AppChatItem[]): AppChatItem[] {
  return items.some(isQueuedUserItem) ? items.filter((it) => !isQueuedUserItem(it)) : items;
}

/** 被回合卡引用的记录 id：它们显示在卡里的引用位置，不再在聊天流里单独出现 */
export function inlinedItemIds(items: readonly AppChatItem[]): Set<string> {
  const ids = new Set<string>();
  for (const it of items) {
    if (it.kind !== "assistant") continue;
    for (const seg of it.segments) if (seg.type === "item") ids.add(seg.itemId);
  }
  return ids;
}

/** 一个回合里 AI 的回复文字（不含思考、工具）：各段回复之间空一行。「复制回复」和右键「复制整条消息」都用它 */
export function assistantReplyText(segments: readonly AppChatSegment[]): string {
  return segments.flatMap((s) => (s.type === "reply" ? [s.text] : [])).join("\n\n");
}

/** 聊天流里的一个位置：一条记录，或同一轮问的几道相邻的问题（答案晚到时整组一起落在流末尾，见 AppChannel.relocateToEnd） */
export type AppChatStreamEntry =
  | { kind: "item"; item: AppChatItem }
  | { kind: "questions"; items: AppChatQuestionItem[] };

/**
 * 聊天流里要画的位置：回合卡里引用的记录（画在卡里）和待回答的问题（画在输入框上方）不在流里；
 * 剩下的，相邻、同一轮问的问题并成一组，没记轮次的旧记录各占一个位置
 */
export function streamEntries(items: readonly AppChatItem[]): AppChatStreamEntry[] {
  const inlined = inlinedItemIds(items);
  const inStream = items.filter((it) => !inlined.has(it.id) && !isUndeliveredQuestion(it));
  const entries: AppChatStreamEntry[] = [];
  for (const item of inStream) {
    if (item.kind !== "question") {
      entries.push({ kind: "item", item });
      continue;
    }
    const last = entries[entries.length - 1];
    if (last?.kind === "questions" && item.round !== undefined && last.items[0].round === item.round) last.items.push(item);
    else entries.push({ kind: "questions", items: [item] });
  }
  return entries;
}

/** 还没交给 Agent 的问题：没选的，和已选但在等这一轮结束、或等其余问题的；已交出、已关闭的不算 */
export function isUndeliveredQuestion(item: AppChatItem): item is AppChatQuestionItem {
  return item.kind === "question" && !item.closedNote && (!item.answered || item.held === true);
}

/** 待回答的问题（按记录顺序）：画在输入框上方的问题条里，不在聊天流里出现 */
export function pendingQuestions(items: readonly AppChatItem[]): AppChatQuestionItem[] {
  return items.filter(isUndeliveredQuestion);
}

/** 回合卡里内联进去的一块；insertAt 是它挂进来时流式输出已有的段数，块就插在那个位置 */
export interface AppChatInlineBlock {
  insertAt: number;
  segment: AppChatSegment;
}

/** 内联块里有没有「发回复」工具发的回复 */
export function hasReplyToolBlock(blocks: readonly AppChatInlineBlock[]): boolean {
  return blocks.some((b) => b.segment.type === "reply" && b.segment.viaTool === true);
}

/**
 * 把内联块按位置叠到流式输出的段落上。流式输出每次整体替换，内联块要在每次替换后重新叠一遍才不会丢。
 * dropStreamedReplies：流式输出里 Agent 自己写的正文不要了（用「发回复」工具回复过的回合收口时），其余段落（思考、工具…）照留；
 * 内联块的位置按留下的段数重新算，仍落在原来的相对位置。
 */
export function overlayInlineBlocks(
  streamed: readonly AppChatSegment[],
  blocks: readonly AppChatInlineBlock[],
  opts: { dropStreamedReplies?: boolean } = {},
): AppChatSegment[] {
  let base = streamed.slice();
  // keptBefore[i] = 流式输出前 i 段里留下几段
  let keptBefore: number[] | undefined;
  if (opts.dropStreamedReplies) {
    base = [];
    keptBefore = [0];
    for (const seg of streamed) {
      if (seg.type !== "reply") base.push(seg);
      keptBefore.push(base.length);
    }
  }
  const out = base.slice();
  let offset = 0;
  for (const block of [...blocks].sort((a, b) => a.insertAt - b.insertAt)) {
    const at = keptBefore ? keptBefore[Math.min(block.insertAt, streamed.length)] : block.insertAt;
    out.splice(Math.min(at + offset, out.length), 0, block.segment);
    offset++;
  }
  return out;
}

/**
 * 新记录在列表里的落点：自尾部向前跳过 ts 比它大的记录。
 * 记录几乎总是按时间到达，落点就是末尾；唯一的例外是回合卡——它到 Agent 第一段输出时才创建，
 * 而这时暂存区里可能已经排了消息，卡的 ts 取在这些消息之前（见 AppChat.streamCard），让它落在它们前面。
 * 服务端落盘、桌面端、手机端都用这一条规则，顺序才不会各算各的。
 */
export function chatItemInsertIndex(items: readonly AppChatItem[], ts: number): number {
  let at = items.length;
  while (at > 0 && items[at - 1].ts > ts) at--;
  return at;
}

/** 把一批记录并入列表（不改原数组）：同 id 的原位替换（流式快照、状态变更），新的按 ts 就位 */
export function upsertChatItems(prev: readonly AppChatItem[], incoming: readonly AppChatItem[]): AppChatItem[] {
  if (incoming.length === 0) return prev as AppChatItem[];
  const next = prev.slice();
  for (const item of incoming) {
    let at = next.length - 1;
    while (at >= 0 && next[at].id !== item.id) at--;
    if (at >= 0) next[at] = item;
    else next.splice(chatItemInsertIndex(next, item.ts), 0, item);
  }
  return next;
}

/** 界面 → 主进程的发送载荷：普通消息，或对某个问题的选择（questionId + option） */
export interface AppChatSendPayload {
  sessionKey: string;
  text?: string;
  /** 本地图片绝对路径（由 saveImage 落盘得到） */
  images?: string[];
  questionId?: string;
  option?: string;
}

export interface AppChatResult {
  ok: boolean;
  error?: string;
  items?: AppChatItem[];
  /** 历史分页：返回的这一页之前还有更早的记录（见 app-chat-history-page.ts）；整段历史时没有这个字段 */
  hasMore?: boolean;
  /** search：命中，最新的在前（见 app-chat-search.ts） */
  hits?: ChatSearchHit[];
  /** search：命中多于上限，只给了最新的那些 */
  capped?: boolean;
  /** references-path：这个路径是不是出现在该会话的记录里 */
  owned?: boolean;
  bytes?: number;
  /** 会话最近一条记录的时间戳，键为 appChatSessionId；没有记录的会话不出现 */
  times?: Record<string, number>;
  /** 新建的临时会话的会话键 */
  sessionKey?: string;
  /** 置顶 / 取消置顶之后最新的置顶列表（appChatSessionId，先置顶的在前） */
  pins?: string[];
  /** 改了会话列表某一类的折叠 / 展开之后，各类最新的状态 */
  sessionGroups?: SessionGroupStates;
  /** send：发送时带的图片路径 → 收进会话目录后消息里记的路径（手机端据此把本机已有的图当作这条消息里的图，不用再下载）；被丢掉的图不在里面 */
  adoptedImages?: Record<string, string>;
  /** session-closeout：重置时关掉的未交付问题数 */
  closed?: number;
  /** session-closeout：重置时取消的任务清单未完成项数 */
  todosClosed?: number;
  /** truncate-plan：这次截断将删的界面记录条数（尾部 + 孤儿内联记录） */
  removedCount?: number;
  /** truncate-plan：截断后带进新会话的历史轮次数（已按搬运上限截尾） */
  primingCount?: number;
}

/**
 * 对话页会话列表要显示的 tab：定时任务自己的会话（kind=task）不是对话会话，
 * 它的内容在任务执行里，进对话页只会显示成空会话，所以不列。
 */
export function visibleChatTabs<T extends { kind: string }>(tabs: readonly T[]): T[] {
  return tabs.filter((t) => t.kind !== "task");
}

/** 会话在存储与比对里的统一标识：路径分隔符与大小写归一（Windows 路径混写不分裂） */
export function appChatSessionId(sessionKey: string): string {
  const normalized = normalizeSessionKey(sessionKey) || sessionKey;
  return normalized.replace(/[\\/]+/g, "/").toLowerCase();
}

/**
 * 应用内会话的工作目录（给用户看的那个）：用户给会话选的目录（boundDir）优先；
 * 否则是会话键里的目录，但临时会话键里的目录只是它自己的临时文件夹，对用户不可见，视为没有指定目录。
 */
export function appChatSessionDir(sessionKey: string, boundDir?: string): string | undefined {
  if (boundDir) return boundDir;
  const dir = workspaceDirFromSessionKey(sessionKey);
  return isTempChatWorkspace(dir) ? undefined : dir;
}

/** 两个目录路径是不是同一个：分隔符、末尾斜杠、大小写都不算区别（Windows 路径混写不分裂） */
export function sameChatDir(a: string | undefined, b: string | undefined): boolean {
  if (!a || !b) return false;
  const norm = (d: string) => d.replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
  return norm(a) === norm(b);
}

/**
 * 在会话里选目录会发生什么：还没开始的临时会话可以直接改它的目录（true）；
 * 已经开始的（SDK 续聊要求 cwd 不变）、或键里带真实目录的（目录就是会话身份）不能改，只能用该目录新开一个会话（false）。
 */
export function canRebindSessionDir(sessionKey: string, started: boolean): boolean {
  return !started && isTempChatWorkspace(workspaceDirFromSessionKey(sessionKey));
}

/** 在会话里选了一个目录之后要做什么（桌面端和手机端共用这一条规则） */
export type DirChoice = "same" | "rebind" | "new-session";

/** 已经是这个目录：什么都不做；会话还能改目录：改它；否则（已经开始、或目录是会话身份）：用该目录新开一个会话 */
export function planDirChoice(opts: {
  sessionKey: string;
  started: boolean;
  currentDir: string | undefined;
  chosen: string;
}): DirChoice {
  if (sameChatDir(opts.chosen, opts.currentDir)) return "same";
  return canRebindSessionDir(opts.sessionKey, opts.started) ? "rebind" : "new-session";
}

export interface ChatDirOption {
  name: string;
  dir: string;
}

/**
 * 目录菜单：通道里各会话在用的目录，去重后一个目录一项。
 * 目录不是会话的身份——同一个目录可以有多个会话，菜单里仍只列一次；还没选目录的临时会话不贡献选项。
 */
export function chatDirOptions<T extends { kind: string; sessionKey: string }>(
  tabs: readonly T[],
  boundDirOf: (tab: T) => string | undefined,
): ChatDirOption[] {
  const dirs: string[] = [];
  for (const t of tabs) {
    if (t.kind !== "main" && t.kind !== "dir") continue;
    const dir = appChatSessionDir(t.sessionKey, boundDirOf(t));
    if (dir && !dirs.some((d) => sameChatDir(d, dir))) dirs.push(dir);
  }
  return dirs.map((dir) => ({ name: dir.split(/[\\/]/).filter(Boolean).pop() ?? dir, dir }));
}

/**
 * 应用内会话在界面上叫什么（对话页的会话列表、工作台的会话清单共用这一条规则）：
 * 项目会话永远叫项目名（fallback），不看摘要标题：项目本身就是名字，摘要出来的标题反而盖掉它；
 * 其它会话：摘要标题（或手动改的名字）优先；还没有时，选了目录的会话显示目录名，没选目录的临时会话叫「新会话」，
 * 其它显示键里的目录名（不带「（主）」和分支）；
 * 连目录都取不到（定时任务这类不是目录的会话）就用 fallback。
 */
export function appChatSessionName(
  sessionKey: string,
  titles: Readonly<Record<string, string>>,
  fallback?: string,
  boundDir?: string,
): string | undefined {
  if (projectIdOfSessionKey(sessionKey)) return fallback;
  const title = titles[appChatSessionId(sessionKey)];
  if (title) return title;
  const dir = boundDir || workspaceDirFromSessionKey(sessionKey);
  if (!boundDir && isTempChatWorkspace(dir)) return "新会话";
  return dir?.split(/[\\/]/).filter(Boolean).pop() ?? fallback;
}
