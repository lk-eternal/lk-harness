import { bindCardAtTags, resolveMentionTags } from "./lark-mentions.js";
import { DEFAULT_NODE_GROUP_ID, encodeRepoPairOption } from "./project-types.js";
import { QUESTION_MANUAL_SHORT_LABEL, QUESTION_SKIP_LABEL } from "./question-answer.js";
import type { PageNav } from "./question-page.js";
import { RepeatLogGate } from "./stream-card-failure.js";
import type { ImageSize } from "./image-size.js";
import type { TurnFooterPart, TurnFooterStatus } from "./turn-footer.js";
import { formatFoldCounts, type FoldCounts } from "./turn-fold.js";
import { displayGenericFormValues, type GenericFormSpec } from "./generic-form.js";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as Lark from "@larksuiteoapi/node-sdk";

const UTF8 = new TextEncoder();

// ── 媒体缓存目录（飞书/微信下载的图片、文件、语音共用）─────

export const MEDIA_CACHE_DIR = path.join(os.tmpdir(), "lk-harness-images");

/** 清理媒体缓存中 mtime 超过 maxAgeMs 的旧文件，返回删除数量（避免临时文件无限堆积） */
export function cleanupMediaCache(maxAgeMs: number): number {
  let removed = 0;
  try {
    if (!fs.existsSync(MEDIA_CACHE_DIR)) return 0;
    const now = Date.now();
    for (const name of fs.readdirSync(MEDIA_CACHE_DIR)) {
      const full = path.join(MEDIA_CACHE_DIR, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && now - st.mtimeMs > maxAgeMs) { fs.unlinkSync(full); removed++; }
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return removed;
}

// ── 代理环境变量清理 ─────────────────────────────────────

const PROXY_KEYS = [
  "HTTP_PROXY", "http_proxy",
  "HTTPS_PROXY", "https_proxy",
  "ALL_PROXY", "all_proxy",
  "NODE_USE_ENV_PROXY",
];

export function stripProxyEnv(): string[] {
  const removed: string[] = [];
  for (const key of PROXY_KEYS) {
    if (process.env[key]) {
      removed.push(key);
      delete process.env[key];
    }
  }
  return removed;
}

// ── 时间戳 ───────────────────────────────────────────────

export function localTimestamp(): string {
  const d = new Date();
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const pad3 = (n: number) => String(n).padStart(3, "0");
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`;
}

// ── Lark Client 工厂 ────────────────────────────────────

const SILENT_LOGGER = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  trace: () => {},
};

/**
 * 飞书 HTTP 请求的无响应超时（socket 空闲这么久就中止）。SDK 默认的 axios 实例不设超时：
 * 连接半死（本地连接不断、对端不再回）时请求永远不返回，而卡片操作按会话串行排队，
 * 一个永不返回的请求会让该会话此后所有卡片操作都排在它后面。
 */
const LARK_HTTP_TIMEOUT_MS = 30_000;

export function createLarkClient(appId: string, appSecret: string): Lark.Client {
  // Client 和换 token 的请求共用 SDK 的默认实例：超时设在这个实例上才能全部覆盖，自建实例会丢掉 SDK 挂在它上面的响应拦截器
  Lark.defaultHttpInstance.defaults.timeout = LARK_HTTP_TIMEOUT_MS;
  return new Lark.Client({
    appId,
    appSecret,
    appType: Lark.AppType.SelfBuild,
    domain: Lark.Domain.Feishu,
    loggerLevel: Lark.LoggerLevel.error,
    logger: SILENT_LOGGER,
  });
}

// ── 飞书错误码 ───────────────────────────────────────────

/** 回复一条已被撤回的消息时返回（HTTP 400）。官方：The message is recalled. */
export const LARK_ERR_MESSAGE_RECALLED = 230011;

/**
 * 取飞书的业务错误码。SDK 对 HTTP 非 2xx 抛的是 axios 错误：自带的 code 是字符串（ERR_BAD_REQUEST），
 * 飞书的业务码在 response.data.code；响应体直接带 code（HTTP 200）时也认。
 */
export function larkBizCode(x: unknown): number | undefined {
  const o = x as { response?: { data?: { code?: unknown } }; code?: unknown } | null | undefined;
  const c = o?.response?.data?.code ?? o?.code;
  return typeof c === "number" ? c : undefined;
}

/** 日志用：axios 的 message 只有「status code 400」，这里补上飞书返回的业务码和说明，否则看不出为什么失败 */
export function describeLarkError(e: unknown): string {
  const base = String((e as { message?: unknown } | null | undefined)?.message ?? e);
  const data = (e as { response?: { data?: { code?: unknown; msg?: unknown } } } | null | undefined)?.response?.data;
  if (typeof data?.code !== "number") return base;
  return `${base} (code=${data.code}${data.msg ? ` msg=${String(data.msg).slice(0, 200)}` : ""})`;
}

// ── 飞书发送 ─────────────────────────────────────────────

export interface CardButton {
  label: string;
  /** 回传交互数据，card.action.trigger 回调中原样返回 */
  value: unknown;
  type?: "primary" | "default" | "danger";
  /** 分组标题：与上一按钮不同时，在该按钮前插入 markdown 分段 */
  section?: string;
}

/** 问题卡一页里的一个选项：label 是控件上的文字（单选是字母，选项全文在题干里；多选是选项全文） */
export interface QuestionPageOption {
  label: string;
  picked: boolean;
}

/**
 * 问题卡的一页（一次一题）：题干 + 选项 + 「跳过」「手动输入」+ 导航按钮。
 * 整页是一个根节点，流式卡整卡刷新、重启后就地替换这一页都靠 elementId 定位它。
 * 点哪个控件都回调，回调值是 action 加上 a（动作）和 i（选项下标）；选了什么存在 daemon 的草稿里，页面按草稿画。
 */
export interface QuestionPageView {
  /** 整页的组件 ID：各控件的 ID 在它后面接后缀，整张卡内唯一，每个不超过飞书的 20 字符上限 */
  elementId: string;
  /** 题干 markdown：单选题已带上 A. B. C. 的选项文字，多道题时前面已带「第几题 / 共几题」 */
  body: string;
  multi: boolean;
  options: QuestionPageOption[];
  /** 这道题记为跳过 */
  skipped: boolean;
  manualOpen: boolean;
  /** 手动输入框里的字（草稿） */
  manual: string;
  nav: PageNav;
  /** 回调值的公共部分，各控件在它上面加 a（动作）和 i（选项下标） */
  action: Record<string, unknown>;
}

/** 流式卡里的问题段：卡上未决的题合成的一页，或紧挨着的几道已答完 / 已关闭的题合成的一个灰框记录（一题一行） */
export type StreamQuestionSegment =
  | { type: "question"; page: QuestionPageView }
  | { type: "question"; records: { elementId: string; rows: Array<{ title: string; answer: string }> } };

/** 卡片标题：字符串，或主标题 + 副标题（分支等小字） */
export type CardTitle = string | { title: string; subtitle?: string };

export interface CardInput {
  placeholder: string;
  /** 回传交互数据，用户提交输入时随 input_value 一起返回 */
  value: unknown;
}

/**
 * 流式卡里一段连续的思考/工具块（≥2 个）：折成一个面板，折叠时只有一行汇总。
 * 汇总在裁剪（只留最近 N 段，段内每类最近 N 块）之前按整段统计，所以数字只增不减，不会随组内旧块被丢而回退。
 */
export interface StreamProcessRun {
  /** 取首个成员的 panelId，没有就用它在时间线里的下标；拼进 element_id */
  id: string;
  thinkings: number;
  toolCalls: number;
  failed: number;
  /** 整段里最后一次工具调用：折叠时展示的「最后一条具体的操作」 */
  lastTool?: { title: string; status: string; detail?: string };
  /** 最后一个成员是思考（卡还在流式且这一组在末尾时，意味着「思考中…」） */
  endsWithThinking: boolean;
}

/**
 * 回合收口后折起来的一段过程（见 shared/turn-fold）：思考、工具、中间说明、任务清单挂同一个 fold 的成员折进同一个面板。
 * 汇总在裁剪之前按整段统计，由调用方给出，这里只负责画。
 */
export interface StreamFold extends FoldCounts {
  /** 拼进 element_id；同一次回合里不重复 */
  id: string;
  failed: number;
}

/** buildProcessRuns 用到的最小分段形状；真正的分段类型更宽，这里只读需要的字段 */
interface ProcessSegmentLike {
  type: string;
  panelId?: string;
  steps?: Array<{ title: string; status: string; detail?: string }>;
  /** 工具步骤被截断前的真实调用数 / 失败数；缺省按 steps 数 */
  stats?: { calls: number; failed: number };
}

export interface LarkSenderOptions {
  client: Lark.Client;
  chatId: string;
  messagePrefix: string;
  log: (level: string, ...args: unknown[]) => void;
}

export class LarkSender {
  private client: Lark.Client;
  private messagePrefix: string;
  private log: (level: string, ...args: unknown[]) => void;
  /** 应用未开通 cardkit:card:write：检测到 99991672 后置位，流式卡整体降级普通消息，不再白撞 API */
  private cardkitDenied = false;

  chatId: string | null = null;

  /**
   * 回复某条用户消息时发现它已被撤回（230011）。撤回事件（im.message.recalled_v1）要在开发者后台单独订阅，
   * 没订阅就收不到；回复失败是不依赖订阅的另一条线索，调用方据此走和撤回事件同一套处理。
   */
  onReplyTargetRecalled?: (messageId: string, chatId?: string) => void;

  constructor(opts: LarkSenderOptions) {
    this.client = opts.client;
    this.messagePrefix = opts.messagePrefix;
    this.log = opts.log;
    if (opts.chatId) this.chatId = opts.chatId;
  }

  isCardkitDenied(): boolean {
    return this.cardkitDenied;
  }

  private markCardkitDeniedIfPermissionError(codeOrMsg: unknown): boolean {
    const s = String(codeOrMsg ?? "");
    if (s.includes("99991672") || s.includes("cardkit:card:write")) {
      if (!this.cardkitDenied) {
        this.cardkitDenied = true;
        this.log("WARN", "应用未开通 cardkit:card:write 权限，流式卡片已降级为普通消息（开通权限并重启后恢复）");
      }
      return true;
    }
    return false;
  }

  /** 发送方归一（事件与引用抓取共用单源）：app→bot；缺字段时看 sender_id 有 app 标识无 open_id 即 bot */
  static normalizeSender(senderObj: any): { senderType: "user" | "bot"; senderOpenId?: string } {
    const raw = senderObj?.sender_type;
    const sid = senderObj?.sender_id ?? {};
    const openId: string | undefined = sid.open_id ?? senderObj?.open_bot_id;
    const appId: string | undefined = sid.app_id ?? senderObj?.app_id;
    if (raw === "app") return { senderType: "bot", senderOpenId: openId ?? appId };
    if (raw === "user") return { senderType: "user", senderOpenId: openId };
    if (!openId && appId) return { senderType: "bot", senderOpenId: appId };
    return { senderType: "user", senderOpenId: openId };
  }

  /**
   * 被引用的消息。正文里的 @ 用这条消息自带的 mentions 还原（`@名字(open_id=…)`，@ 自己标「你自己」），
   * 之前整个删掉，引用里「@A 你让 @B 给你造吧」到 Agent 手里只剩「你让给你造吧」。
   * selfOpenId：当前机器人自己的 open_id，用来标「你自己」；不传就不标。
   */
  async fetchQuotedMessage(messageId: string, selfOpenId?: string): Promise<QuotedMessage | null> {
    try {
      const res = await this.client.im.message.get({
        path: { message_id: messageId },
        params: { card_msg_content_type: "user_card_content" } as any,
      });
      const item = (res as any)?.data?.items?.[0];
      const content = item?.body?.content;
      if (!content) return null;
      const msgType: string = item?.msg_type ?? "text";
      const result = await this.processIncomingMessage(messageId, msgType, content);
      const text = result ? LarkSender.resolveFetchedMentions(result, item?.mentions, selfOpenId) || null : null;
      if (!text) return null;
      const { senderType, senderOpenId } = LarkSender.normalizeSender(item?.sender);
      const sentAt = Number(item?.create_time);
      return {
        message_id: messageId,
        sender_type: senderType,
        ...(senderOpenId ? { sender_open_id: senderOpenId } : {}),
        ...(sentAt > 0 ? { at: sentAt } : {}),
        text,
      };
    } catch (e: any) {
      this.log("DEBUG", `拉取引用消息失败 (${messageId}): ${e?.message ?? e}`);
      return null;
    }
  }

  /**
   * 拉回来的消息正文里 @ 的还原：卡片里的 `<at id=…>` 先对到 mentions，再统一把占位符换成可读形式；
   * 没配上的占位符照旧清掉（连带后面的一个空白）。mentions 用接口返回的原样结构（id 是字符串）。
   */
  private static resolveFetchedMentions(text: string, rawMentions: unknown, selfOpenId?: string): string {
    const mentions: LarkMention[] = (Array.isArray(rawMentions) ? rawMentions : []).map((m: any) => ({
      key: m?.key ?? "",
      id: typeof m?.id === "string" ? m.id : m?.id?.open_id ?? "",
      name: m?.name ?? "",
    }));
    const bound = bindCardAtTags(text, mentions);
    // 没有 mentions 可还原：和改动前一样，占位符连带后面一个空白清掉
    const resolved = mentions.length ? resolveMentionTags(bound, mentions, selfOpenId, { keepSelf: true }) : bound;
    return resolved.replace(/@_user_\d+\s?/g, "").trim();
  }

  /**
   * 群成员 open_id → 姓名。接口不返回机器人；大群只取前 500 人，没取到的人不带姓名。
   * 失败返回 null（不抛出），由调用方决定多久后再试。
   */
  async fetchChatMemberNames(chatId: string): Promise<Record<string, string> | null> {
    const names: Record<string, string> = {};
    const hint = "（需开通读取群成员的权限，且机器人在群里）";
    try {
      let pageToken: string | undefined;
      for (let page = 0; page < 5; page++) {
        const res: any = await this.client.im.chatMembers.get({
          path: { chat_id: chatId },
          params: { member_id_type: "open_id", page_size: 100, ...(pageToken ? { page_token: pageToken } : {}) },
        });
        if (res?.code) {
          this.log("WARN", `拉取群成员失败 (${chatId}): code=${res.code} ${res.msg ?? ""}${hint}`);
          return null;
        }
        for (const m of res?.data?.items ?? []) {
          if (m?.member_id && m?.name) names[m.member_id] = m.name;
        }
        pageToken = res?.data?.has_more ? res.data.page_token : undefined;
        if (!pageToken) break;
      }
      return names;
    } catch (e: any) {
      this.log("WARN", `拉取群成员失败 (${chatId}): ${e?.response?.data?.msg ?? e?.message ?? e}${hint}`);
      return null;
    }
  }

  async fetchMessageContent(messageId: string): Promise<string | null> {
    try {
      const res = await this.client.im.message.get({
        path: { message_id: messageId },
        params: { card_msg_content_type: "user_card_content" } as any,
      });
      const item = (res as any)?.data?.items?.[0];
      const content = item?.body?.content;
      if (!content) return null;
      const msgType: string = item?.msg_type ?? "text";
      this.log("DEBUG", `fetchMessageContent(${messageId}) type=${msgType} content=${content.substring(0, 200)}`);
      const result = await this.processIncomingMessage(messageId, msgType, content);
      // 引用消息无 mentions 上下文，清理残留的 @ 占位符
      return result ? result.replace(/@_user_\d+\s?/g, "").trim() || null : null;
    } catch (e: any) {
      this.log("DEBUG", `拉取消息内容失败 (${messageId}): ${e?.message ?? e}`);
      return null;
    }
  }

  /** 剥离代码块/行内代码：at 语法在引用示例里不算真实 mention（判空与抽取共用，单源）。
   * 文本中含 `<at user_id="ou_xxx">` 标签时需用 text 消息发送才能产生真实 mention（触发被 @ 机器人的事件推送），否则技术讨论消息会被误降级为纯文本。 */
  private static stripCodeBlocks(text: string): string {
    return text.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
  }

  /** 抽取真实 at 标签（跳过代码块/行内代码）；判空用 containsAtTag */
  static extractAtTags(text: string): string[] {
    const stripped = LarkSender.stripCodeBlocks(text);
    return stripped.match(/<at\s+user_id="[^"]+"[^>]*>[^<]*<\/at>/gi) ?? [];
  }

  static containsAtTag(text: string): boolean {
    return LarkSender.extractAtTags(text).length > 0;
  }

  /** IM→卡片语法直转：`<at user_id="ou_xxx">名</at>` → `<at id=ou_xxx>名</at>`，卡内即蓝可点又推 @ 角标 */
  static stripAtTagsForCardDisplay(text: string): string {
    return text.replace(/<at\s+user_id="([^"]+)"[^>]*>([^<]*)<\/at>/gi, "<at id=$1>$2</at>");
  }

  private formatForSend(text: string, title?: CardTitle, offerDismiss = false, footer?: string): { content: string; msgType: string } {
    const fullText = `${this.messagePrefix}${text}`;
    if (LarkSender.containsAtTag(fullText)) {
      // 含 @ 的走纯文本消息（卡片里的 @ 语法在这条路上不生效），没有页脚的位置
      return { content: JSON.stringify({ text: fullText }), msgType: "text" };
    }
    const card = LarkSender.buildCard(fullText, title, undefined, undefined, undefined, undefined, offerDismiss);
    return { content: JSON.stringify(LarkSender.withNotationFooter(card, footer)), msgType: "interactive" };
  }

  /**
   * 卡片末尾加一行小字页脚：分隔线 + notation 小字，和流式卡收口页脚（模型 · 耗时）同款样式。
   * 空白页脚不加，原样返回同一个卡片对象。
   */
  static withNotationFooter(card: any, footer?: string): any {
    const foot = footer?.replace(/^\s+|\s+$/gu, "");
    if (!foot) return card;
    card.body.elements.push({ tag: "hr" }, { tag: "markdown", content: foot, text_size: "notation" });
    return card;
  }

  /** 按显示宽度计数（CJK/emoji 算 2，半角算 1）；.length 会低估中文导致窄屏按钮文字被截为 "..." */
  private static displayWidth(s: string): number {
    let w = 0;
    for (const ch of s) w += (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    return w;
  }

  private static normalizeCardTitle(title?: CardTitle): { title?: string; subtitle?: string } {
    if (!title) return {};
    if (typeof title === "string") return { title };
    return { title: title.title, subtitle: title.subtitle };
  }

  static readonly CARD_DISMISSED_MD = "<font color='grey'>菜单已关闭</font>";
  static readonly CARD_BUTTON_BUDGET = 20;

  static isDismissedCardText(text: string): boolean {
    return text.includes("菜单已关闭");
  }

  /** 关闭小叉：与页脚停止按钮同款（tiny 纯图标按钮），只放在卡片首行右侧，不进操作按钮行。value 缺省只有 kind；有登记要认领的卡（如表单）带上自己的 id，回调才找得到登记 */
  static dismissButtonElement(value?: Record<string, unknown>): Record<string, unknown> {
    return {
      tag: "button", type: "text", size: "tiny",
      icon: { tag: "standard_icon", token: "close_outlined", color: "grey" },
      hover_tips: { tag: "plain_text", content: "关闭" },
      behaviors: [{ type: "callback", value: value ?? { kind: "dismiss" } }],
    };
  }

  /** 卡片首行：左列放原有内容（如会话横幅），右上角放关闭小叉；没有左列内容时整行右对齐 */
  static dismissTopRowElement(leftElements?: Record<string, unknown>[], dismissValue?: Record<string, unknown>): Record<string, unknown> {
    const buttonColumn = { tag: "column", width: "auto", vertical_align: "center", elements: [LarkSender.dismissButtonElement(dismissValue)] };
    if (!leftElements?.length) {
      return { tag: "column_set", horizontal_align: "right", flex_mode: "none", horizontal_spacing: "8px", columns: [buttonColumn] };
    }
    return {
      tag: "column_set", flex_mode: "none", horizontal_spacing: "8px",
      columns: [
        { tag: "column", width: "weighted", weight: 1, vertical_align: "center", elements: leftElements },
        buttonColumn,
      ],
    };
  }

  /** 关闭小叉也占一个按钮名额（飞书单卡按钮上限 20）：操作按钮超上限时从末尾裁 */
  static fitButtonsWithDismiss(buttons: CardButton[]): CardButton[] {
    const budget = LarkSender.CARD_BUTTON_BUDGET - 1;
    return buttons.length > budget ? buttons.slice(0, budget) : buttons;
  }

  static buildDismissedCard(): Record<string, unknown> {
    return LarkSender.buildCard(LarkSender.CARD_DISMISSED_MD);
  }

  /** 正文分段：每段 markdown 后紧跟该段按钮（用于 /s 等「标题+信息+按钮」同区） */
  static appendButtonRows(elements: any[], buttons: CardButton[], opts?: { showSection?: boolean; singleCol?: boolean }): void {
    if (!buttons.length) return;
    const groups: { section?: string; items: CardButton[] }[] = [];
    for (const b of buttons) {
      const last = groups[groups.length - 1];
      if (!last || last.section !== b.section) groups.push({ section: b.section, items: [b] });
      else last.items.push(b);
    }
    const toButton = (b: CardButton) => ({
      tag: "button",
      text: { tag: "plain_text", content: b.label.slice(0, 100) },
      type: b.type ?? "primary",
      width: "default",
      behaviors: [{ type: "callback", value: b.value }],
    });
    const leftRow = (row: CardButton[]) => ({
      tag: "column_set",
      horizontal_align: "left",
      horizontal_spacing: "8px",
      columns: row.map((b) => ({
        tag: "column", width: "auto", elements: [toButton(b)],
      })),
    });
    for (const g of groups) {
      if (opts?.showSection !== false && g.section) {
        elements.push({ tag: "markdown", content: `**${g.section}**` });
      }
      if (opts?.singleCol) {
        for (const b of g.items) elements.push(leftRow([b]));
        continue;
      }
      const maxPerRow = (w: number) => (w <= 6 ? 3 : w <= 12 ? 2 : 1);
      let row: CardButton[] = [];
      const flush = () => {
        if (row.length) { elements.push(leftRow(row)); row = []; }
      };
      for (const b of g.items) {
        const tryRow = [...row, b];
        const limit = Math.min(...tryRow.map((x) => maxPerRow(LarkSender.displayWidth(x.label))));
        if (row.length > 0 && tryRow.length > limit) flush();
        row.push(b);
      }
      flush();
    }
  }

  /**
   * 构造 schema 2.0 markdown 卡片。
   * sections 优先：每段正文后紧跟该段按钮（不再把所有按钮堆到卡片底部）。
   */
  static buildCard(
    text: string,
    title?: CardTitle,
    buttons?: CardButton[],
    input?: CardInput,
    footer?: string,
    sections?: { text: string; buttons?: CardButton[] }[],
    offerDismiss = false,
  ): any {
    let cardButtons = buttons;
    let cardSections = sections;
    const showDismiss = offerDismiss && !input && !LarkSender.isDismissedCardText(text);
    if (showDismiss) {
      if (cardSections?.length) {
        cardSections = cardSections.map((s, i, arr) => i === arr.length - 1 && s.buttons?.length
          ? { ...s, buttons: LarkSender.fitButtonsWithDismiss(s.buttons) }
          : s);
      } else if (cardButtons?.length) {
        cardButtons = LarkSender.fitButtonsWithDismiss(cardButtons);
      }
    }
    const elements: any[] = [];
    let questionMd = "";
    if (cardSections && cardSections.length > 0) {
      for (let i = 0; i < cardSections.length; i++) {
        const sec = cardSections[i];
        const md = sec.text.replace(/\s+$/u, "");
        if (md) elements.push({ tag: "markdown", content: md });
        if (sec.buttons?.length) LarkSender.appendButtonRows(elements, sec.buttons, { showSection: false });
        if (i < cardSections.length - 1) elements.push({ tag: "hr" });
      }
    } else {
      questionMd = text.replace(/\s+$/u, "");
    }
    const btns = cardSections?.length ? [] : (cardButtons ?? []);
    const foot = footer?.replace(/^\s+|\s+$/gu, "");
    if (cardSections?.length) {
      if (foot) elements.push({ tag: "markdown", content: foot });
    } else if (questionMd || btns.length || foot) {
      if (questionMd && elements.length > 0) elements.push({ tag: "hr" });
      if (questionMd) elements.push({ tag: "markdown", content: questionMd });
      if (btns.length > 0) {
        LarkSender.appendButtonRows(elements, btns, { singleCol: !!input });
        if (foot) elements.push({ tag: "hr" });
      } else if (questionMd && foot) {
        elements.push({ tag: "hr" });
      }
      if (foot) elements.push({ tag: "markdown", content: foot });
      if (input) {
        elements.push({
          tag: "input",
          name: "custom_input",
          input_type: "multiline_text",
          width: "fill",
          rows: 1,
          auto_resize: true,
          max_rows: 8,
          placeholder: { tag: "plain_text", content: input.placeholder.slice(0, 100) },
          label_position: "top",
          behaviors: [{ type: "callback", value: input.value }],
        });
      }
    }
    const card: any = {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      body: { horizontal_align: "left", elements },
    };
    // 有小叉必有标题：无真实标题时左侧补固定横幅「会话」占位（与主私聊现有兜底同词，不泄露会话信息），小叉不再独占首行
    const effectiveTitle = LarkSender.normalizeCardTitle(title).title ? title : showDismiss ? { title: "会话" } : undefined;
    if (effectiveTitle) {
      const banner = LarkSender.buildSessionBannerElements(effectiveTitle);
      if (showDismiss) {
        elements.unshift(LarkSender.dismissTopRowElement([banner[0]!]), { tag: "hr" });
      } else {
        elements.unshift(...banner);
      }
    }
    return card;
  }

  /** 创建项目 · 从飞书项目选择需求 */
  static buildProjectNewFeishuPickCard(opts: {
    items: Array<{ pickId: string; label: string }>
    worktreeRoot?: string
  }): any {
    const wt = opts.worktreeRoot || ""
    const elements: any[] = [
      {
        tag: "markdown",
        content: `已拉取 **${opts.items.length}** 条进行中的飞书需求，请选择一项预填表单，或手动填写。`,
      },
    ]
    const buttons: CardButton[] = opts.items.slice(0, 45).map((item) => ({
      label: item.label,
      value: { kind: "project_new_feishu_pick", pickId: item.pickId, worktreeRoot: wt },
      type: "default" as const,
    }))
    buttons.push({
      label: "以上都不是，手动填写",
      value: { kind: "project_new_feishu_manual", worktreeRoot: wt },
      type: "primary" as const,
    })
    elements.unshift(LarkSender.dismissTopRowElement());
    LarkSender.appendButtonRows(
      elements,
      LarkSender.fitButtonsWithDismiss([
        ...buttons,
        { label: "← 返回菜单", value: { kind: "cmd", cmd: "/p menu --back" }, type: "default" },
      ]),
      { singleCol: true },
    )
    return {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: { tag: "plain_text", content: "创建项目 · 选择飞书需求" },
        template: "orange",
      },
      body: { horizontal_align: "left", elements },
    }
  }

  /** 项目创建大表单（一次提交；代码仓库/流程组可空） */
  static buildProjectNewFormCard(opts: {
    title?: string
    repoProfiles?: { path: string; baseBranch: string; testBranch?: string; developBranch?: string }[]
    /** @deprecated 兼容旧调用 */
    repoRoots?: string[]
    worktreeRoot?: string
    nodeGroups?: { id: string; name: string }[]
    defaults?: Record<string, string>
  }): any {
    type Profile = { path: string; baseBranch: string; testBranch?: string; developBranch?: string }
    const profiles: Profile[] = (opts.repoProfiles && opts.repoProfiles.length)
      ? opts.repoProfiles
      : (opts.repoRoots || []).map((p) => ({ path: p, baseBranch: "main" }))
    const def = opts.defaults ?? {}
    const defaultGroupName = opts.nodeGroups?.find((g) => g.id === DEFAULT_NODE_GROUP_ID)?.name
      || opts.nodeGroups?.[0]?.name
      || "开发"
    const elements: any[] = []

    const field = (name: string, label: string | null, placeholder: string, required?: boolean, defaultValue?: string) => {
      const dv = defaultValue ?? def[name]
      const el: any = {
        tag: "input",
        name,
        required: !!required,
        placeholder: { tag: "plain_text", content: placeholder.replace(/\\/g, "/").slice(0, 100) },
        label_position: "top",
        width: "fill",
      }
      if (label) {
        el.label = { tag: "plain_text", content: label }
      }
      if (dv) el.default_value = dv.replace(/\\/g, "/")
      return el
    }

    const formElements: any[] = [
      field("name", "项目名称", "例如 login", true),
    ]

    const groups = opts.nodeGroups || []
    if (groups.length > 0) {
      formElements.push({ tag: "markdown", content: "流程组（可多选）" })
      formElements.push({
        tag: "multi_select_static",
        name: "group_ids",
        required: false,
        width: "fill",
        placeholder: { tag: "plain_text", content: `不选则默认「${defaultGroupName.slice(0, 20)}」` },
        options: groups.slice(0, 20).map((g) => ({
          text: { tag: "plain_text", content: g.name.slice(0, 30) },
          value: g.id,
        })),
      })
    }

    const chatModeSelect = [
      { tag: "markdown", content: "会话模式" },
      {
        tag: "select_static",
        name: "chatMode",
        required: false,
        width: "fill",
        placeholder: { tag: "plain_text", content: "默认「独立群」：自动建群并在群里协作" },
        options: [
          { text: { tag: "plain_text", content: "独立群（推荐）：自动建项目群" }, value: "group" },
          { text: { tag: "plain_text", content: "绑定已有群：手动填 oc_ 并拉机器人入群" }, value: "bind" },
          { text: { tag: "plain_text", content: "当前会话：沿用现有单聊模式" }, value: "inline" },
        ],
      },
      field("existingGroupChatId", null, "绑定已有群时填写群 chat_id（oc_… 或 ch_|oc_）", false),
    ]

    const encode = encodeRepoPairOption
    const labelOf = (rp: string, b: string, t?: string, d?: string) => {
      const remote = /^(https?:\/\/|ssh:\/\/|git@)/i.test(rp.trim())
      const norm = rp.replace(/\\/g, "/").replace(/\/+$/, "")
      const name = (norm.split("/").pop() || norm).replace(/\.git$/i, "")
      return [`${remote ? "☁ " : ""}${name}`, b || "main", t || "", d || ""].filter((x) => !!x).join(" · ").slice(0, 100)
    }

    if (profiles.length > 0) {
      formElements.push({ tag: "markdown", content: "代码仓库·分支（可多选）" })
      formElements.push({
        tag: "multi_select_static",
        name: "repoPairs",
        required: false,
        width: "fill",
        placeholder: { tag: "plain_text", content: "点此选择代码仓库·分支（可多选，可空）" },
        options: profiles.slice(0, 50).map((pr) => ({
          text: { tag: "plain_text", content: labelOf(pr.path, pr.baseBranch, pr.testBranch, pr.developBranch) },
          value: encode(pr.path, pr.baseBranch, pr.testBranch, pr.developBranch),
        })),
      })
      formElements.push(field("featureBranch", "新建分支名", "可空，默认 feature/yyMMdd-名；只在模板的工作分支是「新建分支」时用；已存在则复用"))
    } else {
      formElements.push({
        tag: "button",
        name: "add_repo",
        text: { tag: "plain_text", content: "添加代码仓库" },
        type: "default",
        width: "fill",
        behaviors: [{
          type: "callback",
          value: { kind: "project_new_open_add_repo", worktreeRoot: opts.worktreeRoot || "" },
        }],
      })
    }

    formElements.push(
      field("worktreeRoot", "项目目录存放位置（将在此目录下以项目名称新建项目目录）", "勾了「克隆副本」的代码仓库会克隆到这里；不克隆仓库时仅建项目目录", false, opts.worktreeRoot || undefined),
      field("storyUrl", "项目链接", "例如飞书项目链接"),
      field("relatedDocs", "相关文档", "例如产品文档或技术文档，多个逗号分割"),
      ...chatModeSelect,
      {
        tag: "button",
        name: "submit",
        text: { tag: "plain_text", content: "创建项目" },
        type: "primary",
        form_action_type: "submit",
        behaviors: [{
          type: "callback",
          value: {
            kind: "project_new_form",
            worktreeRoot: opts.worktreeRoot || "",
            groupId: "",
            groupIds: [],
            workspaceType: "worktree",
          },
        }],
      },
    )

    elements.push({ tag: "form", name: "project_new", elements: formElements })
    elements.unshift(LarkSender.dismissTopRowElement());
    LarkSender.appendButtonRows(elements, [
      { label: "← 返回菜单", value: { kind: "cmd", cmd: "/p menu --back" }, type: "default" },
    ])

    return {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: { tag: "plain_text", content: opts.title || "创建项目" },
        template: "orange",
      },
      body: { horizontal_align: "left", elements },
    }
  }

  /** 创建项目 · 添加代码仓库子页 */
  static buildProjectNewAddRepoCard(opts?: { worktreeRoot?: string; defaults?: Record<string, string> }): any {
    const def = opts?.defaults ?? {}
    const field = (name: string, label: string, placeholder: string, required?: boolean) => {
      const el: any = {
        tag: "input",
        name,
        required: !!required,
        placeholder: { tag: "plain_text", content: placeholder.replace(/\\/g, "/").slice(0, 100) },
        label: { tag: "plain_text", content: label },
        label_position: "top",
        width: "fill",
      }
      if (def[name]) el.default_value = def[name].replace(/\\/g, "/")
      return el
    }
    const elements: any[] = [{
      tag: "form",
      name: "project_new_add_repo",
      elements: [
        field("repoPathCustom", "代码仓库路径", "本地绝对路径或远程地址（https/git@）", true),
        field("baseBranchCustom", "基线分支", "例如 main", true),
        field("testBranchCustom", "测试分支", "可空，例如 test"),
        field("developBranchCustom", "开发分支", "可空，例如 develop"),
        {
          tag: "button",
          name: "confirm_add_repo",
          text: { tag: "plain_text", content: "确认添加" },
          type: "primary",
          form_action_type: "submit",
          behaviors: [{
            type: "callback",
            value: { kind: "project_new_add_repo_confirm", worktreeRoot: opts?.worktreeRoot || "" },
          }],
        },
      ],
    }]
    elements.unshift(LarkSender.dismissTopRowElement());
    LarkSender.appendButtonRows(elements, [
      { label: "← 返回", value: { kind: "project_new_back_main", worktreeRoot: opts?.worktreeRoot || "" }, type: "default" },
    ])
    return {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: { tag: "plain_text", content: "添加代码仓库" },
        template: "orange",
      },
      body: { horizontal_align: "left", elements },
    }
  }

  /** /p setup 添加代码仓库表单：路径+基线+测试+开发一次填完提交 */
  static buildRepoSetupFormCard(opts?: { title?: string; prefix?: string }): any {
    const field = (name: string, placeholder: string, required?: boolean) => ({
      tag: "input",
      name,
      required: !!required,
      placeholder: { tag: "plain_text", content: placeholder.slice(0, 100) },
      label_position: "top",
      width: "fill",
    })
    const elements: any[] = [
      { tag: "markdown", content: `${opts?.prefix || ""}一次填完提交；红 * 为必填。基线分支是新建分支的切出起点。` },
      {
        tag: "form",
        name: "repo_setup",
        elements: [
          field("repoPath", "代码仓库本地路径或远程地址（https/git@）", true),
          field("baseBranch", "基线分支，例如 main", true),
          field("testBranch", "测试分支，可空"),
          field("developBranch", "开发分支，可空"),
          {
            tag: "button",
            name: "submit",
            text: { tag: "plain_text", content: "保存代码仓库" },
            type: "primary",
            form_action_type: "submit",
            behaviors: [{ type: "callback", value: { kind: "repo_setup_form" } }],
          },
        ],
      },
    ]
    elements.unshift(LarkSender.dismissTopRowElement());
    LarkSender.appendButtonRows(elements, [
      { label: "← 返回 setup", value: { kind: "cmd", cmd: "/p setup" }, type: "default" },
    ])
    return {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: { tag: "plain_text", content: opts?.title || "添加代码仓库" },
        template: "orange",
      },
      body: { horizontal_align: "left", elements },
    }
  }

  /**
   * 通用表单卡（send_form）：按字段表一次渲染全部字段，一个提交按钮收回整表。
   * 回调值只带 formId 和会话键；字段表和归属人以 daemon 的登记为准，不信回调里带回来的任何字段描述。
   */
  static buildGenericFormCard(spec: GenericFormSpec, formId: string, sessionKey?: string): any {
    const formElements: any[] = []
    for (const field of spec.fields) {
      if (field.type === "text") {
        const el: any = {
          tag: "input",
          name: field.key,
          required: !!field.required,
          label_position: "top",
          width: "fill",
          label: { tag: "plain_text", content: field.label },
        }
        if (field.placeholder) el.placeholder = { tag: "plain_text", content: field.placeholder }
        if (field.default) el.default_value = field.default
        if (field.multiline) {
          el.input_type = "multiline_text"
          el.rows = 3
          el.auto_resize = true
          el.max_rows = 8
        }
        formElements.push(el)
      } else {
        // 下拉组件没有自带 label、飞书不会给它挂必填星号，标签行手拼红星；文本框带 label 由飞书原生挂星，不走这里
        formElements.push({ tag: "markdown", content: field.required ? `${field.label}<font color='red'>*</font>` : field.label })
        formElements.push({
          tag: field.type === "select" ? "select_static" : "multi_select_static",
          name: field.key,
          required: !!field.required,
          width: "fill",
          ...(field.placeholder ? { placeholder: { tag: "plain_text", content: field.placeholder } } : {}),
          options: (field.options ?? []).map((o) => ({
            text: { tag: "plain_text", content: o.label },
            value: o.value,
          })),
        })
      }
    }
    formElements.push({
      tag: "button",
      name: "submit",
      text: { tag: "plain_text", content: spec.submitLabel || "提交" },
      type: "primary",
      width: "fill",
      form_action_type: "submit",
      behaviors: [{
        type: "callback",
        value: { kind: "generic_form", formId, ...(sessionKey ? { sk: sessionKey } : {}) },
      }],
    })
    // 标题用我们自己的会话横幅样式（灰字一行 + 细线），不用飞书的彩色 header；小叉与横幅同一行，回调带 formId 让点叉能认领登记
    const banner = LarkSender.buildSessionBannerElements(spec.title);
    const elements: any[] = [
      LarkSender.dismissTopRowElement([banner[0]!], { kind: "dismiss", formId }),
      { tag: "hr" },
      { tag: "form", name: "generic_form", elements: formElements },
    ];
    return {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      body: { horizontal_align: "left", elements },
    }
  }

  /** 通用表单提交后的卡面：和待填卡同一套横幅标题，逐项一行定格 + 已提交标记，不再可填 */
  static buildGenericFormSubmittedCard(spec: GenericFormSpec, values: Record<string, string | string[]>): any {
    const lines = displayGenericFormValues(spec, values).map(({ field, display }) => `- ${field.label}：${display}`)
    return {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      body: {
        horizontal_align: "left",
        elements: [
          ...LarkSender.buildSessionBannerElements(spec.title),
          { tag: "markdown", content: [...lines, "", "✅ 已提交"].join("\n") },
        ],
      },
    }
  }

  /** 发独立的通用表单卡；返回值约定同 sendCardWithButtons（null = 已回复成功但无 message_id，不得再直发） */
  async sendGenericFormCard(
    spec: GenericFormSpec,
    formId: string,
    sessionKey: string | undefined,
    replyMessageId?: string,
    chatId?: string,
  ): Promise<string | null | undefined> {
    return this.sendInteractiveCard(LarkSender.buildGenericFormCard(spec, formId, sessionKey), replyMessageId, chatId);
  }

  /** patch 任意卡片 JSON（单卡多视图导航用：原卡在 总览↔表单 间跳转） */
  async patchRawCard(messageId: string, card: any): Promise<boolean> {
    if (!messageId || messageId.startsWith("internal_")) return false
    try {
      const res = await this.client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      })
      const code = (res as any)?.code
      if (code !== undefined && code !== 0) {
        this.log("WARN", `卡片视图切换失败 code=${code} (${messageId})`)
        return false
      }
      return true
    } catch (e: any) {
      this.log("WARN", `卡片视图切换异常 (${messageId}): ${e?.message ?? e}`)
      return false
    }
  }

  /** /p setup 单字段表单：worktree 目录 / GitLab 配置（卡内输入框，提交回调保存，原卡回总览） */
  static buildSetupFieldFormCard(opts: {
    form: "worktree" | "gitlab"
    worktreeRoot?: string
    gitlabHost?: string
    tokenMasked?: string
  }): any {
    const field = (name: string, label: string, placeholder: string, required?: boolean, defaultValue?: string) => {
      const el: any = {
        tag: "input",
        name,
        required: !!required,
        label: { tag: "plain_text", content: label },
        placeholder: { tag: "plain_text", content: placeholder.slice(0, 100) },
        label_position: "top",
        width: "fill",
      }
      if (defaultValue) el.default_value = defaultValue.replace(/\\/g, "/")
      return el
    }
    const isWorktree = opts.form === "worktree"
    const formElements: any[] = isWorktree
      ? [
        field("worktreeRoot", "项目目录存放位置", "绝对路径，例如 D:/claw-projects", true, opts.worktreeRoot),
        {
          tag: "button", name: "submit", text: { tag: "plain_text", content: "保存" }, type: "primary",
          form_action_type: "submit",
          behaviors: [{ type: "callback", value: { kind: "setup_worktree_form" } }],
        },
      ]
      : [
        Object.assign(field("gitlabToken", "GitLab Token", `当前 ${opts.tokenMasked || "（未设置）"}；留空保持不变`), { input_type: "password" }),
        field("gitlabHost", "GitLab Host", `当前 ${opts.gitlabHost || "默认从 origin 推断"}；留空保持不变，填 clear 清空`),
        {
          tag: "button", name: "submit", text: { tag: "plain_text", content: "保存" }, type: "primary",
          form_action_type: "submit",
          behaviors: [{ type: "callback", value: { kind: "setup_gitlab_form" } }],
        },
      ]
    const elements: any[] = [
      { tag: "markdown", content: isWorktree ? "项目 worktree 将在此目录下创建；不存在会自动创建。" : "保存后立即生效；Token 仅用于开提测 MR。" },
      { tag: "form", name: `setup_${opts.form}`, elements: formElements },
    ]
    elements.unshift(LarkSender.dismissTopRowElement());
    LarkSender.appendButtonRows(elements, [
      { label: "← 返回 setup", value: { kind: "cmd", cmd: "/p setup" }, type: "default" },
    ])
    return {
      schema: "2.0",
      config: { update_multi: true, width_mode: "fill" },
      header: {
        title: { tag: "plain_text", content: isWorktree ? "设置工作区目录" : "设置 GitLab" },
        template: "orange",
      },
      body: { horizontal_align: "left", elements },
    }
  }
  async sendInteractiveCard(card: any, replyMessageId?: string, chatId?: string): Promise<string | null | undefined> {
    const content = JSON.stringify(card)
    if (replyMessageId && !replyMessageId.startsWith("internal_")) {
      try {
        const res = await this.client.im.message.reply({
          path: { message_id: replyMessageId },
          data: { content, msg_type: "interactive" },
        })
        const code = (res as any)?.code
        const mid = ((res as any)?.data?.message_id ?? (res as any)?.message_id) as string | undefined
        if (code !== undefined && code !== 0) {
          this.log("WARN", `交互卡片回复失败 code=${code}`)
          return undefined
        }
        return mid ?? null
      } catch (e: any) {
        this.log("WARN", `交互卡片回复失败: ${e?.message ?? e}${e?.response?.data ? " " + JSON.stringify(e.response.data).slice(0, 500) : ""}`)
        return undefined
      }
    }
    const target = chatId || this.chatId
    if (!target) return undefined
    try {
      const res = await this.client.im.message.create({
        params: { receive_id_type: "chat_id" },
        data: { receive_id: target, content, msg_type: "interactive" },
      })
      return ((res as any)?.data?.message_id ?? (res as any)?.message_id) as string | undefined
    } catch (e: any) {
      this.log("WARN", `交互卡片发送失败: ${e?.message ?? e}${e?.response?.data ? " " + JSON.stringify(e.response.data).slice(0, 500) : ""}`)
      return undefined
    }
  }

  /** Hermes 流式卡：思考折叠面板（≤20 字符） */
  static readonly STREAM_THINK_ID = "think_panel";
  /** Hermes 流式卡：工具折叠面板（≤20 字符） */
  static readonly STREAM_TOOL_ID = "tool_panel";
  /** Hermes 流式卡：回复 markdown（仅此组件走 stream content 打字机） */
  static readonly STREAM_REPLY_ID = "reply_md";
  /**
   * 打字机上屏参数：每 30ms 出 2 个字。fast 策略下新文本到达时，没打完的旧文本立刻上屏，积压不会越攒越多，
   * 排在打字后面的更新（页脚、工具面板、收口）延迟有上限。飞书要求流式期间参数保持不变，所以是常量。
   */
  static readonly STREAM_PRINT_CONFIG = {
    print_frequency_ms: { default: 30 },
    print_step: { default: 2 },
    print_strategy: "fast",
  } as const;
  /** 流式卡：未决问题题干（与 reply_md 分离，避免并卡 Duplicate ID） */
  static readonly STREAM_QUESTION_ID = "question_md";
  /** 流式卡：回合页脚（≤20 字符）；孤儿卡收口时要按这个 id 单独把它改写成「已中断」 */
  static readonly TURN_FOOTER_ID = "turn_footer";

  /**
   * 回合页脚元素。整卡构建和单独改写都从这里取，免得两处各写一份形状。
   * 页脚始终是一个分栏行：飞书不许把组件换成别的类型，孤儿卡收口时单独替换页脚，新旧必须是同一种组件。
   * 带不带停止按钮只是多一列；stopValue 是点按钮时回传给 daemon 的数据。
   */
  static turnFooterElement(content: string, opts?: { stopValue?: Record<string, unknown>; stopHoverText?: string }): Record<string, unknown> {
    const columns: Record<string, unknown>[] = [{
      tag: "column", width: "weighted", weight: 1, vertical_align: "center",
      elements: [{ tag: "markdown", content, text_size: "notation" }],
    }];
    if (opts?.stopValue) {
      columns.push({
        tag: "column", width: "auto", vertical_align: "center",
        elements: [{
          tag: "button", type: "text", size: "tiny",
          icon: { tag: "standard_icon", token: "stop_outlined", color: "grey" },
          hover_tips: { tag: "plain_text", content: opts.stopHoverText ?? "停止" },
          behaviors: [{ type: "callback", value: opts.stopValue }],
        }],
      });
    }
    return { tag: "column_set", element_id: LarkSender.TURN_FOOTER_ID, flex_mode: "none", horizontal_spacing: "8px", columns };
  }

  private static readonly TURN_STATUS_COLOR: Record<TurnFooterStatus, string> = {
    running: "turquoise",
    interrupted: "orange",
    standby: "green",
  };

  /**
   * 把共享的页脚项拼成飞书 notation 小字。运行中用青绿（与工具「运行中」同色），已中断用橙色，连续对话中用绿色；
   * 完成时间只写 HH:mm（静态文字，按本机时区，不带今天/昨天）。
   */
  static turnFooterMarkdown(parts: TurnFooterPart[]): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    return parts
      .map((p) => {
        switch (p.kind) {
          case "model":
          case "elapsed":
            return p.text;
          case "status":
            return `<font color='${LarkSender.TURN_STATUS_COLOR[p.status]}'>${p.text}</font>`;
          case "time": {
            const d = new Date(p.ts);
            return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
          }
        }
      })
      .join(" · ");
  }
  /** @deprecated 使用 STREAM_REPLY_ID */
  static readonly STREAM_ELEMENT_ID = "reply_md";

  /** 构建 Thought 折叠面板（对齐 hermes builder.py：plain_text + notation 灰字） */
  static buildThinkPanelElement(
    content: string,
    opts?: { title?: string; expanded?: boolean; elementId?: string },
  ): Record<string, unknown> {
    const el: Record<string, unknown> = {
      tag: "collapsible_panel",
      element_id: opts?.elementId || LarkSender.STREAM_THINK_ID,
      expanded: opts?.expanded ?? false,
      header: {
        title: {
          tag: "plain_text",
          content: opts?.title || "💭 思考中…",
          text_color: "grey",
          text_size: "notation",
        },
        vertical_align: "center",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px", color: "grey" },
        icon_position: "right",
        icon_expanded_angle: -180,
      },
      border: { color: "grey", corner_radius: "5px" },
      vertical_spacing: "8px",
      padding: "8px 8px 8px 8px",
      elements: [{
        tag: "markdown",
        content: content || "_（暂无）_",
        text_size: "notation",
      }],
    };
    return el;
  }

  /**
   * MCP/内置工具名 → 飞书卡片标题（下划线在 lark_md 中会被吞，先拆词）。
   * plain：用在 plain_text 里（不解析 markdown），保留 `*` `_` 原样，工具名才完整
   */
  static formatToolStepTitle(raw: string, opts?: { plain?: boolean }): string {
    const clean = (s: string) => (opts?.plain ? s : s.replace(/[*_`]/g, ""))
    const name = (raw || "tool").trim()
    if (name.includes(" · ")) return clean(name)
    const knownServers = ["lk-harness-admin", "lk-harness", "cursor-claw", "cursor-claw-admin"]
    for (const srv of knownServers.sort((a, b) => b.length - a.length)) {
      const prefix = `${srv}_`
      if (name.startsWith(prefix)) {
        return clean(`${srv} · ${name.slice(prefix.length)}`)
      }
    }
    const idx = name.indexOf("_")
    if (idx > 0 && idx < name.length - 1) {
      return clean(`${name.slice(0, idx)} · ${name.slice(idx + 1)}`)
    }
    return clean(name)
  }

  /** 单步工具行：div + standard_icon + lark_md（对齐 hermes _build_tool_step_*） */
  static buildToolStepElements(step: {
    title: string;
    status: string;
    detail?: string;
    icon?: string;
  }): Record<string, unknown>[] {
    const info =
      step.status === "running" ? { label: "Running", color: "turquoise" }
      : step.status === "error" ? { label: "Failed", color: "red" }
      : { label: "Succeeded", color: "green" };
    const title = LarkSender.formatToolStepTitle(step.title);
    const elements: Record<string, unknown>[] = [{
      tag: "div",
      icon: {
        tag: "standard_icon",
        token: step.icon || "setting-inter_outlined",
        color: "grey",
      },
      text: {
        tag: "lark_md",
        content: `**${title}** · <font color='${info.color}'>${info.label}</font>`,
        text_size: "notation",
      },
    }];
    const detail = step.detail?.trim();
    if (detail) {
      elements.push({
        tag: "div",
        margin: "0px 0px 0px 22px",
        text: {
          tag: "plain_text",
          content: detail.length > 200 ? `${detail.slice(0, 200)}…` : detail,
          text_color: "grey",
          text_size: "notation",
        },
      });
    }
    return elements;
  }

  /** 任务清单状态 → 素雅 outlined 图标（全灰，不用彩色 emoji；token 已实卡验证） */
  private static readonly TODO_STATUS_ICON: Record<string, string> = {
    completed: "done_outlined",
    in_progress: "time_outlined",
    pending: "more_outlined",
    cancelled: "close_outlined",
  };

  /** 任务清单折叠面板：与工具块同款样式（collapsible_panel + 灰色 outlined 图标行） */
  static buildTodoPanelElement(
    items: Array<{ content: string; status: string }>,
    opts?: { expanded?: boolean; elementId?: string },
  ): Record<string, unknown> {
    const done = items.filter((t) => t.status === "completed").length;
    const rows: Record<string, unknown>[] = items.map((t) => {
      const text = (t.content || "").replace(/[*_`~]/g, "");
      const content = t.status === "completed" || t.status === "cancelled"
        ? `~~${text}~~`
        : t.status === "in_progress" ? `**${text}**` : text;
      return {
        tag: "div",
        icon: {
          tag: "standard_icon",
          token: LarkSender.TODO_STATUS_ICON[t.status] || LarkSender.TODO_STATUS_ICON.pending,
          color: "grey",
        },
        text: { tag: "lark_md", content, text_size: "notation" },
      };
    });
    return {
      tag: "collapsible_panel",
      element_id: opts?.elementId || "todo_panel",
      expanded: opts?.expanded ?? true,
      header: {
        title: {
          tag: "plain_text",
          content: `📋 任务清单 · ${done}/${items.length}`,
          text_color: "grey",
          text_size: "notation",
        },
        vertical_align: "center",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px", color: "grey" },
        icon_position: "right",
        icon_expanded_angle: -180,
      },
      border: { color: "grey", corner_radius: "5px" },
      vertical_spacing: "4px",
      padding: "8px 8px 8px 8px",
      elements: rows.length ? rows : [{ tag: "markdown", content: "_（暂无）_", text_size: "notation" }],
    };
  }

  /**
   * 构建工具折叠面板。
   * steps 传结构化步骤（推荐）；传 string 时降级为整段 markdown（兼容旧调用）。
   */
  static buildToolPanelElement(
    steps: Array<{ title: string; status: string; detail?: string; icon?: string }> | string,
    opts?: { title?: string; expanded?: boolean; elementId?: string },
  ): Record<string, unknown> {
    let elements: Record<string, unknown>[];
    if (typeof steps === "string") {
      elements = [{ tag: "markdown", content: steps || "_（暂无）_", text_size: "notation" }];
    } else if (!steps.length) {
      elements = [{ tag: "markdown", content: "_（暂无）_", text_size: "notation" }];
    } else {
      elements = steps.flatMap((s) => LarkSender.buildToolStepElements(s));
    }
    const el: Record<string, unknown> = {
      tag: "collapsible_panel",
      element_id: opts?.elementId || LarkSender.STREAM_TOOL_ID,
      expanded: opts?.expanded ?? true,
      header: {
        title: {
          tag: "plain_text",
          content: opts?.title || "🛠️ 工具执行 · 0 步",
          text_color: "grey",
          text_size: "notation",
        },
        vertical_align: "center",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px", color: "grey" },
        icon_position: "right",
        icon_expanded_angle: -180,
      },
      border: { color: "grey", corner_radius: "5px" },
      vertical_spacing: "4px",
      padding: "8px 8px 8px 8px",
      elements,
    };
    return el;
  }
  /** 会话横幅（目录/项目 + 分支）：灰字一行加细线；send 消息卡和流式卡共用 */
  static buildSessionBannerElements(title: CardTitle, elementId = "session_bar"): Record<string, unknown>[] {
    const { title: titleText, subtitle } = LarkSender.normalizeCardTitle(title);
    const t = (titleText || "会话").slice(0, 100);
    const sub = subtitle ? subtitle.slice(0, 100) : undefined;
    const oneLine = sub && LarkSender.displayWidth(t) + LarkSender.displayWidth(sub) + 3 <= 36;
    const lines = sub ? (oneLine ? [`**${t}** · ${sub}`] : [`**${t}**`, sub]) : [`**${t}**`];
    const content = lines.map((line) => `<font color='grey'>${line}</font>`).join("\n");
    return [{ tag: "markdown", element_id: elementId, content, text_size: "notation" }, { tag: "hr" }];
  }

  /** 流式卡内联图片的最大显示宽度；以及飞书 img 组件 size 单边的取值上限 */
  private static readonly INLINE_IMAGE_MAX_WIDTH = 280;
  private static readonly CARD_IMAGE_MAX_SIDE = 1000;

  /**
   * 流式卡：内联图片（imageKey 来自 uploadImage，original 是原图宽高）。
   * size 按原图宽高比等比缩小（宽不超过 280px，小图不放大）：比例一致时飞书不会裁剪，点击仍可放大看原图。
   * 2.0 的 img 没有「最大宽度、保持比例」的字段（custom_width / compact_width 是历史属性，会被拒），所以由这里算好
   */
  static buildImageElement(imageKey: string, original: ImageSize): Record<string, unknown> {
    const scale = Math.min(
      1,
      LarkSender.INLINE_IMAGE_MAX_WIDTH / original.width,
      LarkSender.CARD_IMAGE_MAX_SIDE / original.height,
    );
    const width = Math.max(1, Math.round(original.width * scale));
    const height = Math.max(1, Math.round(original.height * scale));
    return {
      tag: "img",
      img_key: imageKey,
      alt: { tag: "plain_text", content: "图片" },
      scale_type: "crop_center",
      size: `${width}px ${height}px`,
    };
  }

  /** 流式卡：未决/已收口问题区（collapsible_panel 灰框） */
  static buildQuestionBlockElement(opts: {
    questionText: string;
    buttons?: CardButton[];
    input?: CardInput;
    footer?: string;
    elementId?: string;
    expanded?: boolean;
    headerTitle?: string;
  }): Record<string, unknown> {
    const panelId = opts.elementId ?? "question_block";
    const innerMdId = `${panelId}_md`.slice(0, 20);
    const inner: Record<string, unknown>[] = [
      { tag: "markdown", content: opts.questionText, element_id: innerMdId },
    ];
    if (opts.buttons?.length) {
      LarkSender.appendButtonRows(inner, opts.buttons, { singleCol: !!opts.input });
    }
    if (opts.input) {
      inner.push({
        tag: "input",
        name: "custom_input",
        input_type: "multiline_text",
        width: "fill",
        rows: 1,
        auto_resize: true,
        max_rows: 8,
        placeholder: { tag: "plain_text", content: opts.input.placeholder.slice(0, 100) },
        label_position: "top",
        behaviors: [{ type: "callback", value: opts.input.value }],
      });
    }
    const foot = opts.footer?.replace(/^\s+|\s+$/gu, "");
    if (foot) {
      inner.push({ tag: "markdown", content: foot, text_size: "notation" });
    }
    // 跳过、手动输入的回答带用户自己的文字，先按开头的标记认，免得文字里碰巧有「已关闭」之类被认错
    const headerTitle = opts.headerTitle
      ?? (foot?.startsWith("⏭️") ? "⏭️ 已跳过"
        : foot?.startsWith("✅") || foot?.includes("已选择") ? "✅ 已作答"
          : foot?.includes("已关闭") || foot?.includes("⌛") ? "⌛ 已关闭"
            : "❓ 待选择");
    return LarkSender.buildQuestionPanel(panelId, headerTitle, inner, opts.expanded ?? true);
  }

  /** 问题区的灰框折叠面板：旧版题块、待答的页、答完的记录共用，边框和标题样式只此一份 */
  private static buildQuestionPanel(
    panelId: string,
    headerTitle: string,
    inner: Record<string, unknown>[],
    expanded: boolean,
  ): Record<string, unknown> {
    return {
      tag: "collapsible_panel",
      element_id: panelId,
      expanded,
      header: {
        title: {
          tag: "plain_text",
          content: headerTitle,
          text_color: "grey",
          text_size: "notation",
        },
        vertical_align: "center",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px", color: "grey" },
        icon_position: "right",
        icon_expanded_angle: -180,
      },
      border: { color: "grey", corner_radius: "5px" },
      vertical_spacing: "8px",
      padding: "8px 8px 8px 8px",
      elements: inner,
    };
  }

  /**
   * 问题卡的一页（一次一题）：题干、选项、「跳过」「手动输入」、导航按钮，整页包在一个灰框折叠面板里，是一个根节点。
   * 单选：选项文字在题干里，按钮只写字母，选中的蓝底；多选：勾选框直接写选项全文。
   * 点哪个控件都回调（回调值见 QuestionPageView.action），不用表单，所以输入框带飞书自带的发送图标，点它才回传文字。
   */
  static buildQuestionPageElement(view: QuestionPageView): Record<string, unknown> {
    const eid = view.elementId;
    const on = (a: string, i?: number) => [{ type: "callback", value: { ...view.action, a, ...(i === undefined ? {} : { i }) } }];
    const rowOf = (id: string, items: Record<string, unknown>[], spacing: string, flex: "none" | "flow") => ({
      tag: "column_set",
      element_id: id,
      flex_mode: flex,
      horizontal_spacing: spacing,
      columns: items.map((item) => ({ tag: "column", width: "auto", elements: [item] })),
    });
    const textButton = (suffix: string, label: string, a: string, active: boolean) => ({
      tag: "button",
      element_id: `${eid}_${suffix}`,
      type: active ? "primary_text" : "text",
      size: "small",
      text: { tag: "plain_text", content: label },
      behaviors: on(a),
    });
    const navButton = (suffix: string, label: string, a: string, type: "default" | "primary") => ({
      tag: "button",
      element_id: `${eid}_${suffix}`,
      type,
      size: "small",
      text: { tag: "plain_text", content: label },
      behaviors: on(a),
    });

    const elements: Record<string, unknown>[] = [{ tag: "markdown", element_id: `${eid}_t`, content: view.body }];
    if (view.multi) {
      view.options.forEach((o, i) => elements.push({
        tag: "checker",
        element_id: `${eid}_c${i}`,
        name: `${eid}_c${i}`,
        checked: o.picked,
        text: { tag: "plain_text", content: o.label },
        behaviors: on("pick", i),
      }));
    } else {
      elements.push(rowOf(`${eid}_o`, view.options.map((o, i) => ({
        tag: "button",
        element_id: `${eid}_b${i}`,
        type: o.picked ? "primary_filled" : "default",
        text: { tag: "plain_text", content: o.label },
        behaviors: on("pick", i),
      })), "8px", "flow"));
    }
    elements.push(rowOf(`${eid}_r`, [
      textButton("s", QUESTION_SKIP_LABEL, "skip", view.skipped),
      textButton("m", QUESTION_MANUAL_SHORT_LABEL, "man", view.manualOpen),
    ], "16px", "none"));
    if (view.manualOpen) {
      elements.push({
        tag: "input",
        element_id: `${eid}_i`,
        name: `${eid}_i`,
        input_type: "multiline_text",
        width: "fill",
        rows: 1,
        auto_resize: true,
        max_rows: 8,
        ...(view.manual ? { default_value: view.manual } : {}),
        placeholder: { tag: "plain_text", content: "输入你的回答" },
        behaviors: on("say"),
      });
    }
    // 输入框展开时不放翻页和提交：输入框里的字只有点它的发送图标才会回传，点这些按钮服务端读不到，字会丢
    const nav = view.manualOpen ? undefined : view.nav;
    const navButtons: Record<string, unknown>[] = [];
    if (nav?.prev) navButtons.push(navButton("np", "上一题", "prev", "default"));
    if (nav?.next) navButtons.push(navButton("nn", "下一题", "next", "default"));
    if (nav?.submit) navButtons.push(navButton("ns", "提交", "submit", "primary"));
    if (navButtons.length) elements.push(rowOf(`${eid}_n`, navButtons, "8px", "none"));

    return LarkSender.buildQuestionPanel(eid, "❓ 待选择", elements, true);
  }

  /** 题的记录每行前面的图标，对应应用内聊天流里记录前的问号气泡 */
  private static readonly QUESTION_RECORD_ICON = "faq_outlined";

  /**
   * 答完（或被关闭）的题留下的记录：几道题合成一个带边框的框，不折叠、没有标题，一题一行：问号图标 + 题干 → 回答。
   * 题干和回答都压成一行、截短，免得把卡撑大。重启后把整页就地换成记录时也用它（就地替换只能一个组件换一个组件）。
   */
  static buildQuestionRecordsElement(elementId: string, rows: Array<{ title: string; answer: string }>): Record<string, unknown> {
    const oneLine = (s: string, max: number) => {
      const t = s.replace(/\s*\n\s*/g, " ").trim();
      return t.length > max ? `${t.slice(0, max)}…` : t;
    };
    return {
      tag: "interactive_container",
      element_id: elementId,
      has_border: true,
      border_color: "grey",
      corner_radius: "5px",
      padding: "8px 8px 8px 8px",
      elements: rows.map((r) => ({
        tag: "div",
        icon: { tag: "standard_icon", token: LarkSender.QUESTION_RECORD_ICON, color: "grey" },
        text: {
          tag: "lark_md",
          content: `<font color='grey'>${oneLine(r.title, 40)}</font>　→　${oneLine(r.answer, 200)}`,
        },
      })),
    };
  }

  /** 独立的题卡（不在流式卡里）：会话横幅 + 一页 */
  static buildQuestionPageCard(opts: { page: QuestionPageView; title?: CardTitle }): any {
    const card = LarkSender.buildCard("", opts.title);
    card.body.elements.push(LarkSender.buildQuestionPageElement(opts.page));
    return card;
  }

  /** 发独立的题卡；返回值约定同 sendCardWithButtons（null = 已回复成功但无 message_id，不得再直发） */
  async sendQuestionPageCard(
    opts: Parameters<typeof LarkSender.buildQuestionPageCard>[0],
    replyMessageId?: string,
    chatId?: string,
  ): Promise<string | null | undefined> {
    const card = LarkSender.buildQuestionPageCard({ ...opts, page: { ...opts.page, body: `${this.messagePrefix}${opts.page.body}` } });
    return this.sendInteractiveCard(card, replyMessageId, chatId);
  }

  /** 飞书 CardKit JSON 2.0：单卡组件/元素合计 ≤200（含嵌套 tag） */
  static readonly STREAM_ELEMENT_BUDGET = 180;
  /**
   * 飞书 200860：整张卡不能超过 30 KB。按卡片 JSON 的 UTF-8 字节数算（汉字 3 字节），默认留到 24 KB，
   * 给「飞书的量法比我们多算一点」和构建之后的小改动留余量；真超了 daemon 按飞书的报错再收紧这张卡的预算。
   */
  static readonly STREAM_CARD_BYTE_BUDGET = 24 * 1024;

  /** 卡片 JSON 的 UTF-8 字节数 */
  static cardBytes(card: unknown): number {
    return UTF8.encode(JSON.stringify(card)).length;
  }

  /**
   * 正文太长放不下时：留开头 keepChars 个字符（尽量在行尾断开，断在代码块里就补上结束标记），
   * 末尾写明省略了多少字。留开头而不是结尾：回答的结论和脉络通常在前面，也和流式过程中看到的一致。
   */
  static clipReplyForCard(text: string, keepChars: number): string {
    if (text.length <= keepChars) return text;
    let head = text.slice(0, Math.max(0, keepChars));
    const lastBreak = head.lastIndexOf("\n");
    if (lastBreak >= head.length - 200 && lastBreak > 0) head = head.slice(0, lastBreak);
    const openFence = (head.match(/^```/gm) ?? []).length % 2 === 1;
    const omitted = text.length - head.length;
    return `${head.trimEnd()}${openFence ? "\n```" : ""}\n\n<font color='grey'>_…（内容过长，后面约 ${omitted} 字因飞书卡片大小限制未显示）_</font>`;
  }
  /**
   * 保留最近 N 个「过程段」：连续的思考/工具块算一段（一个折叠组或一个单独的块都是一段），
   * 更早的整段一起丢；每段内部每类也最多留最近 N 个。reply 与 todos 永不丢。
   * 名字沿用旧的 per-kind，是因为它已经落进用户配置（streamKeepPerKind*）。
   */
  static readonly STREAM_KEEP_PER_KIND = 5;

  static normalizeStreamKeepPerKind(n?: number): number {
    const v = typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : LarkSender.STREAM_KEEP_PER_KIND;
    return Math.min(20, Math.max(1, v));
  }

  /** 递归统计带 tag 的节点数（对齐飞书 300305 限额口径） */
  static countCardElements(node: unknown): number {
    if (node == null || typeof node !== "object") return 0;
    if (Array.isArray(node)) {
      return node.reduce<number>((n, x) => n + LarkSender.countCardElements(x), 0);
    }
    const rec = node as Record<string, unknown>;
    let n = typeof rec.tag === "string" ? 1 : 0;
    for (const v of Object.values(rec)) {
      if (v && typeof v === "object") n += LarkSender.countCardElements(v);
    }
    return n;
  }

  /** 最后一个工具段索引（最新工具块受完整精度保护，收敛时不降级） */
  private static lastToolsIndex(segs: Array<{ type: string }>): number {
    for (let i = segs.length - 1; i >= 0; i--) {
      if (segs[i].type === "tools") return i;
    }
    return -1;
  }

  /** finish 剥块后无正文时展示的占位（斜体灰字） */
  static readonly THINKING_ONLY_PLACEHOLDER = "<font color='grey'>_💭 仅包含思考,无实质输出_</font>";

  /** finish 关卡时剥除 thinking/tools/todos，保留 reply 与 question 块 */
  static stripFoldableSegmentsOnFinish<T extends { type: string; text?: string }>(
    segments: T[],
    opts?: { finish?: boolean; hideOnFinish?: boolean },
  ): T[] {
    if (!opts?.finish || opts.hideOnFinish === false) return segments;
    const kept = segments.filter((s) =>
      (s.type === "reply" && s.text?.trim()) || s.type === "question");
    if (kept.length) return kept;
    return [{ type: "reply", text: LarkSender.THINKING_ONLY_PLACEHOLDER } as T];
  }

  /**
   * 保留最近 keep 个过程段，更早的整段丢；reply、todos、question 全留。
   * 过程段 = 被回复/清单隔开的一串连续思考/工具（一个折叠组或一个单独的块都算一段）。
   * 整段一起丢，是为了不让一个组被拆散：之前思考和工具各自按类型清理，工具先被挤掉，
   * 组里就剩一个孤零零的思考。留下来的段内部，每类仍只留最近 keep 个，避免一段超长的连续过程撑爆卡片。
   */
  static keepRecentStreamSegments<T extends { type: string }>(
    segments: T[],
    keep = LarkSender.STREAM_KEEP_PER_KIND,
    showThinking = true,
  ): T[] {
    const src = showThinking ? segments : segments.filter((s) => s.type !== "thinking");
    const units = LarkSender.processUnitRanges(src);
    const cut = Math.max(0, units.length - keep);
    const drop = new Set<number>();
    for (const [start, end] of units.slice(0, cut)) {
      for (let i = start; i <= end; i++) drop.add(i);
    }
    for (const [start, end] of units.slice(cut)) {
      const thinkIdxs: number[] = [];
      const toolIdxs: number[] = [];
      for (let i = start; i <= end; i++) {
        if (src[i].type === "thinking") thinkIdxs.push(i);
        else toolIdxs.push(i);
      }
      for (const i of thinkIdxs.slice(0, Math.max(0, thinkIdxs.length - keep))) drop.add(i);
      for (const i of toolIdxs.slice(0, Math.max(0, toolIdxs.length - keep))) drop.add(i);
    }
    return src.filter((_, i) => !drop.has(i));
  }

  /** 连续的思考/工具块至少这么多才折成一组；单个块保持原样 */
  static readonly PROCESS_GROUP_MIN = 2;
  /** 折叠组标题的显示宽度上限（中文按 2 计）：只有一行，超出的工具参数截断，不让标题换行 */
  private static readonly PROCESS_GROUP_TITLE_WIDTH = 64;

  private static isProcessSegment(seg: { type: string }): boolean {
    return seg.type === "thinking" || seg.type === "tools";
  }

  /** 每个过程段（连续的思考/工具）在数组里的下标区间 [start, end]，含两端 */
  private static processUnitRanges(segs: Array<{ type: string }>): Array<[number, number]> {
    const out: Array<[number, number]> = [];
    let i = 0;
    while (i < segs.length) {
      if (!LarkSender.isProcessSegment(segs[i])) { i++; continue; }
      let j = i;
      while (j + 1 < segs.length && LarkSender.isProcessSegment(segs[j + 1])) j++;
      out.push([i, j]);
      i = j + 1;
    }
    return out;
  }

  private static summarizeProcessRun(members: ProcessSegmentLike[], startIndex: number): StreamProcessRun {
    const rawId = members[0].panelId || `r${startIndex}`;
    const run: StreamProcessRun = {
      id: rawId.replace(/[^A-Za-z0-9_]/g, "_"),
      thinkings: 0,
      toolCalls: 0,
      failed: 0,
      endsWithThinking: members[members.length - 1].type === "thinking",
    };
    for (const m of members) {
      if (m.type === "thinking") {
        run.thinkings++;
        continue;
      }
      const steps = m.steps ?? [];
      run.toolCalls += m.stats?.calls ?? steps.length;
      run.failed += m.stats?.failed ?? steps.filter((s) => s.status === "error").length;
      const last = steps[steps.length - 1];
      if (last) run.lastTool = { title: last.title, status: last.status, detail: last.detail };
    }
    return run;
  }

  /**
   * 给每段连续（≥2 个）的思考/工具分段挂上同一个 run，渲染时据此折成一组。
   * 必须在裁剪之前调用：run 里的统计覆盖整段，裁剪只影响组内还展示哪些块。
   * 不改入参：返回的成员是浅拷贝。
   */
  static annotateProcessRuns<T extends { type: string }>(segments: T[]): Array<T & { run?: StreamProcessRun }> {
    const out = segments.slice() as Array<T & { run?: StreamProcessRun }>;
    let i = 0;
    while (i < segments.length) {
      if (!LarkSender.isProcessSegment(segments[i])) { i++; continue; }
      let j = i;
      while (j < segments.length && LarkSender.isProcessSegment(segments[j])) j++;
      if (j - i >= LarkSender.PROCESS_GROUP_MIN) {
        const run = LarkSender.summarizeProcessRun(segments.slice(i, j) as unknown as ProcessSegmentLike[], i);
        for (let k = i; k < j; k++) out[k] = { ...segments[k], run };
      }
      i = j;
    }
    return out;
  }

  /** 按显示宽度截断（中文按 2 计），超出时末尾补省略号 */
  private static clipToWidth(s: string, maxWidth: number): string {
    if (LarkSender.displayWidth(s) <= maxWidth) return s;
    let out = "";
    let w = 0;
    for (const ch of s) {
      const cw = (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
      if (w + cw > maxWidth - 1) break;
      out += ch;
      w += cw;
    }
    return `${out}…`;
  }

  /**
   * 折叠组的标题（一行）：「⚙️ 思考 8 · 工具 11 · ✓ shell  参数」。
   * live（卡还在流式且这一组在最末）且最后一步是思考时，尾部写「思考中…」，否则写最后一次工具调用。
   */
  static formatProcessRunTitle(run: StreamProcessRun, live: boolean): string {
    const counts = [
      run.thinkings > 0 ? `思考 ${run.thinkings}` : "",
      run.toolCalls > 0 ? `工具 ${run.toolCalls}` : "",
    ].filter(Boolean).join(" · ");
    const head = [`⚙️ ${counts || "过程"}`];
    if (run.failed > 0) head.push(`⚠️ ${run.failed} 失败`);
    const headText = head.join(" · ");

    let tail = "";
    if (live && run.endsWithThinking) {
      tail = "思考中…";
    } else if (run.lastTool) {
      const t = run.lastTool;
      const mark = t.status === "running" ? "⏳" : t.status === "error" ? "✗" : "✓";
      const detail = t.detail?.replace(/\s+/g, " ").trim();
      tail = `${mark} ${LarkSender.formatToolStepTitle(t.title, { plain: true })}${detail ? `  ${detail}` : ""}`;
    }
    if (!tail) return headText;
    const room = Math.max(12, LarkSender.PROCESS_GROUP_TITLE_WIDTH - LarkSender.displayWidth(headText) - 3);
    return `${headText} · ${LarkSender.clipToWidth(tail, room)}`;
  }

  /** 回合收口后折叠面板的标题（一行）：「⚙️ 过程 · 思考 3 · 工具 5 · 说明 2 段 · ⚠️ 1 失败」，数量部分与应用内一致 */
  static formatFoldTitle(fold: StreamFold): string {
    const head = ["⚙️ 过程", formatFoldCounts(fold)].filter(Boolean);
    if (fold.failed > 0) head.push(`⚠️ ${fold.failed} 失败`);
    return head.join(" · ");
  }

  /** 折叠面板：标题一行汇总，默认折叠，展开后是里面原来的每个面板（各自仍可再展开）；过程组和收口折叠共用 */
  static buildProcessGroupPanel(
    title: string,
    children: Record<string, unknown>[],
    elementId: string,
  ): Record<string, unknown> {
    return {
      tag: "collapsible_panel",
      element_id: elementId,
      expanded: false,
      header: {
        title: {
          tag: "plain_text",
          content: title,
          text_color: "grey",
          text_size: "notation",
        },
        vertical_align: "center",
        icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "16px 16px", color: "grey" },
        icon_position: "right",
        icon_expanded_angle: -180,
      },
      border: { color: "grey", corner_radius: "5px" },
      vertical_spacing: "4px",
      padding: "8px 8px 8px 8px",
      elements: children,
    };
  }

  /**
   * 从构建好的整卡 JSON 里读出打字机要用的两样东西：这一帧是否处于流式模式，以及 reply_md 元素当前的正文。
   * 推送增量和整卡覆盖必须用同一份文字，所以从成品卡里取，而不是另外再算一遍。
   */
  static readTypewriterTarget(card: Record<string, unknown>): { streaming: boolean; replyText: string | undefined } {
    const config = card.config as { streaming_mode?: boolean } | undefined;
    const elements = (card.body as { elements?: Array<{ element_id?: string; content?: string }> } | undefined)?.elements ?? [];
    const reply = elements.find((el) => el.element_id === LarkSender.STREAM_REPLY_ID);
    return { streaming: config?.streaming_mode === true, replyText: reply?.content };
  }

  /** 构建流式卡 JSON；会话横幅 + 时间线 segments */
  static buildStreamingCardJson(opts?: {
    status?: "streaming" | "completed" | "error";
    showThinking?: boolean;
    keepPerKind?: number;
    /** 整卡 JSON 的 UTF-8 字节上限，默认 STREAM_CARD_BYTE_BUDGET；daemon 在飞书报 200860 后对这张卡收紧 */
    byteBudget?: number;
    sessionTitle?: CardTitle;
    /** fold：回合收口后折进同一个面板的成员（思考、工具、中间说明、任务清单）带同一个 fold */
    segments?: Array<
      | { type: "thinking"; text: string; title?: string; panelId?: string; expanded?: boolean; fold?: StreamFold }
      | { type: "tools"; title?: string; panelId?: string; expanded?: boolean; steps: Array<{ title: string; status: string; detail?: string; icon?: string }>; stats?: { calls: number; failed: number }; fold?: StreamFold }
      | { type: "reply"; text: string; fold?: StreamFold }
      | { type: "todos"; items: Array<{ content: string; status: string }>; fold?: StreamFold }
      | StreamQuestionSegment
      | { type: "image"; imageKey: string; width: number; height: number }
    >;
    thinking?: string;
    thinkingTitle?: string;
    thinkingExpanded?: boolean;
    toolsSteps?: Array<{ title: string; status: string; detail?: string; icon?: string }>;
    toolsContent?: string;
    toolsTitle?: string;
    toolsExpanded?: boolean;
    reply?: string;
    buttons?: CardButton[];
    input?: CardInput;
    footer?: string;
    /** 运行中的卡：页脚行带停止按钮，点击回传这份数据 */
    stopValue?: Record<string, unknown>;
    /** 页脚右侧小钮的悬停提示；默认「停止」，保活收口时换成「结束保活」 */
    stopHoverText?: string;
    /** @deprecated 旧卡末尾问题区；新卡用 segments 内联 question */
    questionText?: string;
    panelState?: { knownPanelIds: Set<string>; expandedPanelIds?: Set<string> };
  }): Record<string, unknown> {
    const status = opts?.status || "streaming";
    const showThinking = opts?.showThinking !== false;
    const keepPerKind = LarkSender.normalizeStreamKeepPerKind(opts?.keepPerKind);
    let segments = opts?.segments;
    if (!segments) {
      segments = [];
      if (showThinking) {
        segments.push({
          type: "thinking",
          text: opts?.thinking || (status === "streaming" ? "_（生成中…）_" : "_（暂无）_"),
          title: opts?.thinkingTitle,
          expanded: opts?.thinkingExpanded,
        });
      }
      segments.push({
        type: "tools",
        title: opts?.toolsTitle,
        expanded: opts?.toolsExpanded,
        steps: opts?.toolsSteps || [],
      });
      if (opts?.reply?.trim()) segments.push({ type: "reply", text: opts.reply });
    }


    /** run：裁剪前挂上的「所属连续过程」，渲染时同一个 run 的相邻块折成一组 */
    type BodySegment = (NonNullable<typeof segments>[number] | { type: "omitted"; text: string }) & { run?: StreamProcessRun };
    const foldOf = (seg: BodySegment): StreamFold | undefined => ("fold" in seg ? seg.fold : undefined);

    const buildBodyElements = (segs: BodySegment[]): Record<string, unknown>[] => {
      const els: Record<string, unknown>[] = [];
      if (opts?.sessionTitle) {
        els.push(...LarkSender.buildSessionBannerElements(opts.sessionTitle));
      }
      let thinkIdx = 0;
      let toolIdx = 0;
      let todoIdx = 0;
      let replyIdx = 0;
      const replyCount = segs.filter((s) => s.type === "reply" && s.text.trim()).length;
      const hasQuestion = !!opts?.questionText?.trim()
        || segs.some((s) => s.type === "question");

      // 同一个 run 的相邻思考/工具面板先攒着，遇到别的内容（或换了 run）再折成一组。
      // 裁剪后组内只剩一个块时不折，原样输出
      const open: { run?: StreamProcessRun; panels: Record<string, unknown>[]; endIdx: number } = { panels: [], endIdx: -1 };
      const flushRun = () => {
        const { run, panels, endIdx } = open;
        open.run = undefined;
        open.panels = [];
        if (!run) return;
        if (panels.length < LarkSender.PROCESS_GROUP_MIN) { els.push(...panels); return; }
        // 还在流式、且这一组就是时间线末尾：后面没有回复，说明过程仍在进行
        const live = status === "streaming" && endIdx === segs.length - 1;
        els.push(LarkSender.buildProcessGroupPanel(
          LarkSender.formatProcessRunTitle(run, live),
          panels,
          `grp_${run.id}`.slice(0, 20),
        ));
      };
      const pushProcessPanel = (panel: Record<string, unknown>, run: StreamProcessRun | undefined, idx: number) => {
        if (!run) { els.push(panel); return; }
        open.run = run;
        open.panels.push(panel);
        open.endIdx = idx;
      };

      // 回合收口后的折叠：同一个 fold 的成员画进同一个面板。面板里是原样的思考/工具面板和中间说明，
      // 不再套折叠组，面板嵌套不超过两层；成员被裁剪光了就不出面板
      const foldOpen: { fold?: StreamFold; from: number } = { from: 0 };
      const closeFold = () => {
        const { fold, from } = foldOpen;
        foldOpen.fold = undefined;
        if (!fold) return;
        const children = els.splice(from);
        if (!children.length) return;
        els.push(LarkSender.buildProcessGroupPanel(LarkSender.formatFoldTitle(fold), children, `fold_${fold.id}`.slice(0, 20)));
      };

      for (let segIdx = 0; segIdx < segs.length; segIdx++) {
        const seg = segs[segIdx];
        const segFold = foldOf(seg);
        const segRun = !segFold && (seg.type === "thinking" || seg.type === "tools") ? seg.run : undefined;
        if (open.run && open.run.id !== segRun?.id) flushRun();
        if (foldOpen.fold?.id !== segFold?.id) {
          closeFold();
          if (segFold) { foldOpen.fold = segFold; foldOpen.from = els.length; }
        }
        if (seg.type === "omitted") {
          els.push({ tag: "markdown", content: seg.text, element_id: "omitted_notice" });
        } else if (seg.type === "question") {
          els.push("page" in seg ? LarkSender.buildQuestionPageElement(seg.page) : LarkSender.buildQuestionRecordsElement(seg.records.elementId, seg.records.rows));
        } else if (seg.type === "image") {
          els.push(LarkSender.buildImageElement(seg.imageKey, { width: seg.width, height: seg.height }));
        } else if (seg.type === "thinking") {
          if (!showThinking) continue;
          const thinkEid = seg.panelId ? `think_${seg.panelId}` : `think_${thinkIdx++}`;
          pushProcessPanel(LarkSender.buildThinkPanelElement(seg.text || "_（暂无）_", {
            title: seg.title || (status === "streaming" ? "💭 思考中…" : "💭 思考完成"),
            expanded: seg.expanded ?? (status === "streaming"),
            elementId: thinkEid,
          }), segRun, segIdx);
        } else if (seg.type === "tools") {
          const toolEid = seg.panelId ? `tool_${seg.panelId}` : `tool_${toolIdx++}`;
          pushProcessPanel(LarkSender.buildToolPanelElement(seg.steps || [], {
            title: seg.title || `🛠️ 工具执行 · ${(seg.steps || []).length} 步`,
            expanded: seg.expanded ?? true,
            elementId: toolEid,
          }), segRun, segIdx);
        } else if (seg.type === "todos") {
          if (!seg.items?.length) continue;
          els.push(LarkSender.buildTodoPanelElement(seg.items, { elementId: `todos_${todoIdx++}` }));
        } else if (seg.text.trim()) {
          const isLastReply = replyIdx === replyCount - 1;
          els.push({
            tag: "markdown",
            content: seg.text,
            element_id: (isLastReply && !hasQuestion) ? LarkSender.STREAM_REPLY_ID : `reply_${replyIdx}`,
          });
          replyIdx++;
        }
      }
      flushRun();
      closeFold();
      const buttons = opts?.buttons ?? [];
      const input = opts?.input;
      const foot = opts?.footer?.replace(/^\s+|\s+$/gu, "");
      const qText = opts?.questionText?.replace(/^\s+|\s+$/gu, "");
      if (qText) {
        if (els.length > 0) els.push({ tag: "hr" });
        els.push(LarkSender.buildQuestionBlockElement({
          questionText: qText,
          buttons: buttons.length ? buttons : undefined,
          input,
          footer: foot,
        }));
      } else {
        if (buttons.length > 0 || input) {
          if (buttons.length > 0) LarkSender.appendButtonRows(els, buttons, { singleCol: !!input });
          if (input) {
            els.push({
              tag: "input",
              name: "custom_input",
              input_type: "multiline_text",
              width: "fill",
              rows: 1,
              auto_resize: true,
              max_rows: 8,
              placeholder: { tag: "plain_text", content: input.placeholder.slice(0, 100) },
              label_position: "top",
              behaviors: [{ type: "callback", value: input.value }],
            });
          }
          if (foot) els.push({ tag: "hr" });
        } else if (foot) {
          els.push({ tag: "hr" });
        }
        if (foot && !qText) els.push(LarkSender.turnFooterElement(foot, { stopValue: opts?.stopValue, stopHoverText: opts?.stopHoverText }));
      }
      return els;
    };

    // 飞书 300305：单卡组件/元素合计 ≤200。
    // 收敛原则：只留最近 N 个过程段（一个组或一个单独的块算一段），更早的整段丢；reply 与 todos 永不丢；
    // 不插「已省略」占位（避免卡顶跳动）。
    // 折叠分组要在裁剪之前划定：组头的汇总统计覆盖整段连续过程，裁剪只决定展开后还看得到哪些块。
    // 先滤掉隐藏的思考，这样「工具、（被隐藏的思考）、工具」也会并成一段
    const visibleSegments = showThinking ? segments : segments.filter((s) => s.type !== "thinking");
    let segs: BodySegment[] = LarkSender.keepRecentStreamSegments(
      LarkSender.annotateProcessRuns(visibleSegments) as BodySegment[],
      keepPerKind,
      showThinking,
    );
    if (opts?.panelState?.knownPanelIds) {
      const visible = new Set(
        segs
          .filter((s) => (s.type === "thinking" || s.type === "tools") && "panelId" in s && (s as { panelId?: string }).panelId)
          .map((s) => (s as { panelId: string }).panelId),
      );
      for (const id of [...opts.panelState.knownPanelIds]) {
        if (!visible.has(id)) opts.panelState.knownPanelIds.delete(id);
      }
      if (opts.panelState.expandedPanelIds) {
        for (const id of [...opts.panelState.expandedPanelIds]) {
          if (!visible.has(id)) opts.panelState.expandedPanelIds.delete(id);
        }
      }
    }
    const interactive = (opts?.buttons?.length ?? 0) > 0 || !!opts?.input;
    // 打字机：时间线末尾是正文（正在写）才开流式；末尾是思考、工具，或卡上有问题块（正文就不是 reply_md）时关掉，右键、转发才可用
    const tail = visibleSegments[visibleSegments.length - 1];
    const typing = tail?.type === "reply" && tail.text.trim() !== ""
      && !opts?.questionText?.trim() && !visibleSegments.some((s) => s.type === "question");
    const streaming = status === "streaming" && typing && !interactive;
    const cardOf = (els: Record<string, unknown>[]): Record<string, unknown> => ({
      schema: "2.0",
      config: {
        streaming_mode: streaming,
        ...(streaming ? { streaming_config: LarkSender.STREAM_PRINT_CONFIG } : {}),
        update_multi: true,
        width_mode: "fill",
        summary: { content: status === "streaming" ? "思考中…" : status === "completed" ? "已完成" : "出错" },
      },
      body: { horizontal_align: "left", elements: els },
    });

    // 两道上限：飞书 300305（元素个数 ≤200）和 200860（整卡 ≤30 KB）。任何一道超了都走同一套收敛
    const byteBudget = Math.max(1024, opts?.byteBudget ?? LarkSender.STREAM_CARD_BYTE_BUDGET);
    let elements = buildBodyElements(segs);
    const overElements = () => LarkSender.countCardElements(elements) > LarkSender.STREAM_ELEMENT_BUDGET;
    const overBytes = () => LarkSender.cardBytes(cardOf(elements)) > byteBudget;
    const overBudget = () => overElements() || overBytes();
    if (overBudget()) {
      // 1) 轻量降级：非最新工具块剥 detail
      const lastTools = LarkSender.lastToolsIndex(segs);
      segs = segs.map((s, i) =>
        s.type === "tools" && i !== lastTools
          ? { ...s, steps: (s.steps || []).map((st) => ({ ...st, detail: undefined })) }
          : s,
      );
      elements = buildBodyElements(segs);

      // 2) 仍超限：按时间从早到晚继续丢（无省略文案）。
      //    过程段整段丢（组里的思考和工具一起走，不留孤零零的思考）；
      //    只有含最新工具块的那一段受保护，只能从它内部丢最早的思考/非最新工具。
      //    一个工具块都没有时（纯思考）受保护的是最后一段里的最后一个思考——否则按体积收敛时会把过程丢光，卡片变空
      while (overBudget()) {
        const ranges = LarkSender.processUnitRanges(segs);
        const lt = LarkSender.lastToolsIndex(segs);
        const anchor = lt >= 0 ? lt : (ranges.length ? ranges[ranges.length - 1][1] : -1);
        let dropped = false;
        for (const [start, end] of ranges) {
          if (anchor >= start && anchor <= end) {
            let idx = -1;
            for (let i = start; i <= end; i++) {
              if (i !== anchor && (segs[i].type === "thinking" || segs[i].type === "tools")) { idx = i; break; }
            }
            if (idx < 0) continue;
            segs.splice(idx, 1);
          } else {
            segs.splice(start, end - start + 1);
          }
          dropped = true;
          break;
        }
        if (!dropped) break;
        elements = buildBodyElements(segs);
      }

      // 3) 兜底：仅剩最新工具块仍超限，从头截步、保尾部精度
      const lt = LarkSender.lastToolsIndex(segs);
      if (overBudget() && lt >= 0) {
        const toolSeg = segs[lt] as Extract<BodySegment, { type: "tools" }>;
        const original = toolSeg.steps || [];
        let keep = original.length;
        while (overBudget() && keep > 2) {
          keep = Math.max(2, Math.floor(keep / 2));
          segs[lt] = {
            ...toolSeg,
            steps: [
              { title: `… 更早 ${original.length - keep} 步已折叠`, status: "success" },
              ...original.slice(-keep),
            ],
            title: toolSeg.title || `🛠️ 工具执行 · ${original.length} 步`,
          };
          elements = buildBodyElements(segs);
        }
      }

      // 4) 体积仍超：剩下的思考只留尾部，逐级收紧（800 → 400 → 200 字）
      for (const cap of [800, 400, 200]) {
        if (!overBytes()) break;
        segs = segs.map((s) =>
          s.type === "thinking" && s.text.length > cap ? { ...s, text: `…${s.text.slice(-cap)}` } : s,
        );
        elements = buildBodyElements(segs);
      }

      // 5) 只剩正文还超：正文永不丢，只截掉最长那条的后半（前面完整、末尾写明省略了多少字）。
      //    这一步只会动「放不进卡片」的正文；放得下的正文原样保留（过去这种卡整张更新失败，卡片停在旧内容上）
      if (overBytes()) {
        let longest = -1;
        segs.forEach((s, i) => {
          if (s.type === "reply" && (longest < 0 || s.text.length > (segs[longest] as { text: string }).text.length)) longest = i;
        });
        if (longest >= 0) {
          const target = segs[longest] as Extract<BodySegment, { type: "reply" }>;
          const full = target.text;
          // 不算这条正文卡片本身就超了：截正文救不了，不去动它
          segs[longest] = { ...target, text: "" };
          const restOver = LarkSender.cardBytes(cardOf(buildBodyElements(segs))) >= byteBudget;
          segs[longest] = target;
          let keep = full.length;
          for (let round = 0; !restOver && round < 6 && overBytes() && keep > 200; round++) {
            const ratio = Math.min(0.9, (byteBudget / LarkSender.cardBytes(cardOf(elements))) * 0.9);
            keep = Math.max(200, Math.floor(keep * ratio));
            segs[longest] = { ...target, text: LarkSender.clipReplyForCard(full, keep) };
            elements = buildBodyElements(segs);
          }
        }
      }
    }

    return cardOf(elements);
  }

  /**
   * 创建 Hermes 风格 CardKit 流式卡片（schema 2.0 + streaming_mode）。
   * 按 segments 时间线渲染；仅最后一段 reply 使用 reply_md 以便打字机。
   */
  async createStreamingCardEntity(opts?: {
    title?: string;
    showThinking?: boolean;
    keepPerKind?: number;
    sessionTitle?: CardTitle;
    segments?: Array<
      | { type: "thinking"; text: string; title?: string; panelId?: string; expanded?: boolean }
      | { type: "tools"; title?: string; panelId?: string; expanded?: boolean; steps: Array<{ title: string; status: string; detail?: string; icon?: string }>; stats?: { calls: number; failed: number } }
      | { type: "reply"; text: string }
      | { type: "todos"; items: Array<{ content: string; status: string }> }
      | StreamQuestionSegment
      | { type: "image"; imageKey: string; width: number; height: number }
    >;
    thinking?: string;
    thinkingTitle?: string;
    thinkingExpanded?: boolean;
    toolsSteps?: Array<{ title: string; status: string; detail?: string; icon?: string }>;
    toolsContent?: string;
    toolsTitle?: string;
    toolsExpanded?: boolean;
    reply?: string;
  }): Promise<string | undefined> {
    const cardJson = LarkSender.buildStreamingCardJson({
      status: "streaming",
      showThinking: opts?.showThinking,
      keepPerKind: opts?.keepPerKind,
      sessionTitle: opts?.sessionTitle,
      segments: opts?.segments,
      thinking: opts?.thinking,
      thinkingTitle: opts?.thinkingTitle,
      thinkingExpanded: opts?.thinkingExpanded,
      toolsSteps: opts?.toolsSteps,
      toolsContent: opts?.toolsContent,
      toolsTitle: opts?.toolsTitle,
      toolsExpanded: opts?.toolsExpanded,
      reply: opts?.reply,
    });
    if (this.cardkitDenied) return undefined;
    try {
      const res = await this.client.request({
        method: "POST",
        url: "/open-apis/cardkit/v1/cards",
        data: { type: "card_json", data: JSON.stringify(cardJson) },
      }) as any;
      const code = res?.code;
      const cardId = res?.data?.card_id as string | undefined;
      if (code !== undefined && code !== 0) {
        if (!this.markCardkitDeniedIfPermissionError(`${code} ${res?.msg ?? ""}`)) {
          this.log("WARN", `创建流式卡片失败 code=${code} msg=${res?.msg ?? ""}`);
        }
        return undefined;
      }
      if (!cardId) {
        this.log("WARN", "创建流式卡片成功但未返回 card_id");
        return undefined;
      }
      return cardId;
    } catch (e: any) {
      const detail = e?.response?.data ? JSON.stringify(e.response.data) : "";
      if (!this.markCardkitDeniedIfPermissionError(`${e?.message ?? ""} ${detail}`)) {
        this.log("WARN", `创建流式卡片异常: ${e?.message ?? e}${detail ? " " + detail.slice(0, 500) : ""}`);
      }
      return undefined;
    }
  }

  /** 流式卡更新失败的日志合并：同一张卡同一种错误 30 秒内只打一条（失败会随新内容每秒重试，过去每次都打一条把日志刷满） */
  private readonly updateFailLog = new RepeatLogGate();

  /**
   * 全量更新 CardKit 卡片（时间线刷新 / 收口绿头）。
   * 失败时 onFailure 拿到飞书的错误码（异常时没有 code），调用方据此决定怎么应对（比如 200860 体积超限就收紧后重试）。
   */
  async updateStreamingCard(
    cardId: string,
    cardJson: Record<string, unknown>,
    sequence: number,
    onFailure?: (failure: { code?: number; msg?: string }) => void,
  ): Promise<boolean> {
    const failed = (key: string, text: string, failure: { code?: number; msg?: string }): false => {
      const gate = this.updateFailLog.shouldLog(`${cardId}|${key}`);
      if (gate) this.log("WARN", `${text}${gate.merged ? `（此前 ${gate.merged} 次相同失败已合并不再逐条打印）` : ""}`);
      onFailure?.(failure);
      return false;
    };
    try {
      const res = await this.client.request({
        method: "PUT",
        url: `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}`,
        data: {
          card: { type: "card_json", data: JSON.stringify(cardJson) },
          sequence,
        },
      }) as any;
      const code = res?.code;
      if (code !== undefined && code !== 0) {
        return failed(`code:${code}`, `全量更新流式卡片失败 code=${code} msg=${res?.msg ?? ""} seq=${sequence} size=${LarkSender.cardBytes(cardJson)}B`, { code, msg: res?.msg });
      }
      this.updateFailLog.resolve(`${cardId}|`);
      return true;
    } catch (e: any) {
      return failed(`exc:${e?.message ?? e}`, `全量更新流式卡片异常: ${e?.message ?? e} seq=${sequence}`, { msg: String(e?.message ?? e) });
    }
  }

  /** 全量替换卡片内某个组件（PUT element；sequence 须严格递增） */
  async replaceCardElement(
    cardId: string,
    elementId: string,
    elementObj: Record<string, unknown>,
    sequence: number,
  ): Promise<boolean> {
    try {
      const res = await this.client.request({
        method: "PUT",
        url: `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}`,
        data: { element: JSON.stringify(elementObj), sequence },
      }) as any;
      const code = res?.code;
      if (code !== undefined && code !== 0) {
        this.log("WARN", `替换卡片组件失败 code=${code} msg=${res?.msg ?? ""} id=${elementId} seq=${sequence}`);
        return false;
      }
      return true;
    } catch (e: any) {
      this.log("WARN", `替换卡片组件异常: ${e?.message ?? e} id=${elementId} seq=${sequence}`);
      return false;
    }
  }

  /** 回复失败的业务码是「目标消息已撤回」时通知调用方；回调自己出错不能影响发送流程 */
  private notifyReplyTargetRecalled(code: unknown, messageId: string, chatId?: string): void {
    if (code !== LARK_ERR_MESSAGE_RECALLED || !this.onReplyTargetRecalled) return;
    try {
      this.onReplyTargetRecalled(messageId, chatId);
    } catch (e: any) {
      this.log("WARN", `撤回通知回调异常: ${e?.message ?? e}`);
    }
  }

  /** 通过 card_id 发送已创建的 CardKit 卡片实体 */
  async sendCardEntity(cardId: string, replyMessageId?: string, chatId?: string): Promise<string | null | undefined> {
    const content = JSON.stringify({ type: "card", data: { card_id: cardId } });
    if (replyMessageId && !replyMessageId.startsWith("internal_")) {
      try {
        const res = await this.client.im.message.reply({
          path: { message_id: replyMessageId },
          data: { content, msg_type: "interactive" },
        });
        const code = (res as any)?.code;
        const mid = ((res as any)?.data?.message_id ?? (res as any)?.message_id) as string | undefined;
        if (code !== undefined && code !== 0) {
          this.log("WARN", `流式卡片回复失败 code=${code} msg=${(res as any)?.msg ?? ""}`);
          this.notifyReplyTargetRecalled(code, replyMessageId, chatId);
          return undefined;
        }
        return mid ?? null;
      } catch (e: any) {
        this.log("WARN", `流式卡片回复失败: ${describeLarkError(e)}`);
        this.notifyReplyTargetRecalled(larkBizCode(e), replyMessageId, chatId);
        return undefined;
      }
    }
    const target = chatId || this.chatId;
    if (!target) { this.log("WARN", "流式卡片无发送目标"); return undefined; }
    try {
      const res = await this.client.im.message.create({
        params: { receive_id_type: "chat_id" as any },
        data: { receive_id: target, content, msg_type: "interactive" },
      });
      const code = (res as any)?.code;
      const mid = ((res as any)?.data?.message_id ?? (res as any)?.message_id) as string | undefined;
      if (code !== undefined && code !== 0) {
        this.log("WARN", `流式卡片发送失败 code=${code} msg=${(res as any)?.msg ?? ""}`);
        return undefined;
      }
      return mid ?? null;
    } catch (e: any) {
      this.log("WARN", `流式卡片发送异常: ${e?.message ?? e}`);
      return undefined;
    }
  }

  /** 流式更新 markdown 全量内容（默认 reply_md；sequence 须严格递增） */
  async streamCardElementContent(
    cardId: string,
    content: string,
    sequence: number,
    elementId = LarkSender.STREAM_REPLY_ID,
  ): Promise<boolean> {
    try {
      const res = await this.client.request({
        method: "PUT",
        url: `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/elements/${encodeURIComponent(elementId)}/content`,
        data: { content: content || "…", sequence },
      }) as any;
      const code = res?.code;
      if (code !== undefined && code !== 0) {
        this.log("WARN", `流式更新内容失败 code=${code} msg=${res?.msg ?? ""} seq=${sequence}`);
        return false;
      }
      return true;
    } catch (e: any) {
      this.log("WARN", `流式更新内容异常: ${e?.message ?? e} seq=${sequence}`);
      return false;
    }
  }

  /** 关闭流式模式（PATCH settings streaming_mode:false） */
  async closeStreamingCard(cardId: string, sequence: number): Promise<boolean> {
    try {
      const res = await this.client.request({
        method: "PATCH",
        url: `/open-apis/cardkit/v1/cards/${encodeURIComponent(cardId)}/settings`,
        data: {
          settings: JSON.stringify({ config: { streaming_mode: false } }),
          sequence,
        },
      }) as any;
      const code = res?.code;
      if (code !== undefined && code !== 0) {
        this.log("WARN", `关闭流式模式失败 code=${code} msg=${res?.msg ?? ""} seq=${sequence}`);
        return false;
      }
      return true;
    } catch (e: any) {
      this.log("WARN", `关闭流式模式异常: ${e?.message ?? e} seq=${sequence}`);
      return false;
    }
  }

  /**
   * 发送带回传按钮的交互卡片。
   * @returns message_id；回复成功但飞书未回 message_id 时返回 null（调用方不得再 create）；失败返回 undefined
   */
  async sendCardWithButtons(
    text: string,
    buttons: CardButton[],
    replyMessageId?: string,
    chatId?: string,
    title?: CardTitle,
    input?: CardInput,
    footer?: string,
    sections?: { text: string; buttons?: CardButton[] }[],
    offerDismiss = false,
  ): Promise<string | null | undefined> {
    const card = LarkSender.buildCard(`${this.messagePrefix}${text}`, title, buttons, input, footer, sections, offerDismiss);
    const content = JSON.stringify(card);
    // 有 replyMessageId 时只走回复，成功即返回——禁止再 create 到 chatId（否则群消息 reply + 主用户 chat 直发 = 窜台）
    if (replyMessageId && !replyMessageId.startsWith("internal_")) {
      try {
        const res = await this.client.im.message.reply({
          path: { message_id: replyMessageId },
          data: { content, msg_type: "interactive" },
        });
        const code = (res as any)?.code;
        const mid = ((res as any)?.data?.message_id ?? (res as any)?.message_id) as string | undefined;
        if (code !== undefined && code !== 0) {
          this.log("WARN", `按钮卡片回复失败 code=${code} (${replyMessageId})`);
          return undefined;
        }
        // 未抛错且 code 正常：视为回复成功，绝不再二次直发（防群聊+主用户窜台）
        this.log("INFO", `飞书按钮卡片已回复(${buttons.length}个按钮)${mid ? "" : "（响应未带 message_id）"}`);
        return mid ?? null; // null = 已回复成功但无 id，调用方禁止再 create
      } catch (e: any) {
        this.log("WARN", `按钮卡片回复失败 (${replyMessageId}): ${e?.message ?? e}`);
        return undefined;
      }
    }
    const targetChatId = chatId ?? this.chatId;
    if (!targetChatId) { this.log("WARN", "无发送目标"); return undefined; }
    try {
      const res = await this.client.im.message.create({
        params: { receive_id_type: "chat_id" as any },
        data: { receive_id: targetChatId, content, msg_type: "interactive" },
      });
      this.log("INFO", `飞书按钮卡片已发送(${buttons.length}个按钮)`);
      return (res as any)?.data?.message_id;
    } catch (e: any) { this.log("ERROR", `按钮卡片发送异常: ${e?.message ?? e}`); return undefined; }
  }

  /** 主动更新已发送的交互卡片（需 config.update_multi=true）；带 buttons/sections 时保留交互能力 */
  async patchCard(
    messageId: string,
    text: string,
    title?: CardTitle,
    footer?: string,
    buttons?: CardButton[],
    sections?: { text: string; buttons?: CardButton[] }[],
    offerDismiss = false,
  ): Promise<boolean> {
    if (!messageId || messageId.startsWith("internal_")) return false;
    try {
      const card = LarkSender.buildCard(`${this.messagePrefix}${text}`, title, buttons, undefined, footer, sections, offerDismiss);
      const res = await this.client.im.message.patch({
        path: { message_id: messageId },
        data: { content: JSON.stringify(card) },
      });
      const code = (res as any)?.code;
      if (code !== undefined && code !== 0) {
        this.log("WARN", `卡片更新失败 code=${code} (${messageId})`);
        return false;
      }
      this.log("INFO", `飞书卡片已更新 (${messageId})`);
      return true;
    } catch (e: any) {
      this.log("WARN", `卡片更新异常 (${messageId}): ${e?.message ?? e}`);
      return false;
    }
  }

  async replyMessage(messageId: string, text: string, title?: CardTitle, offerDismiss = false, footer?: string): Promise<string | undefined> {
    try {
      const { content, msgType } = this.formatForSend(text, title, offerDismiss, footer);
      const res = await this.client.im.message.reply({
        path: { message_id: messageId },
        data: { content, msg_type: msgType },
      });
      if ((res as any).code === 0 || (res as any).code === undefined) this.log("INFO", `飞书回复已发送(${text.length}字)`);
      else this.log("ERROR", `飞书回复失败: code=${(res as any).code}, msg=${(res as any).msg}`);
      return (res as any)?.data?.message_id;
    } catch (e: any) { this.log("WARN", `飞书回复异常: ${e?.message ?? e}`); return undefined; }
  }

  async sendMessage(text: string, replyMessageId?: string, chatId?: string, title?: CardTitle, offerDismiss = false, footer?: string): Promise<string | undefined> {
    if (replyMessageId && !replyMessageId.startsWith("internal_")) { return this.replyMessage(replyMessageId, text, title, offerDismiss, footer); }
    // internal_ 不可 reply：必须显式 chatId，禁止回落到 this.chatId（主用户）造成窜台
    if (replyMessageId?.startsWith("internal_") && !chatId) {
      this.log("WARN", `internal 消息回复缺少 chatId，已拒绝默认私聊兜底 (${replyMessageId})`);
      return undefined;
    }
    const targetChatId = chatId ?? this.chatId;
    if (!targetChatId) { this.log("WARN", "无发送目标"); return undefined; }
    try {
      const { content, msgType } = this.formatForSend(text, title, offerDismiss, footer);
      const res = await this.client.im.message.create({
        params: { receive_id_type: "chat_id" as any },
        data: { receive_id: targetChatId, content, msg_type: msgType },
      });
      if ((res as any).code === 0 || (res as any).code === undefined) this.log("INFO", `飞书消息已发送(${text.length}字)`);
      else this.log("ERROR", `飞书发送失败: code=${(res as any).code}, msg=${(res as any).msg}`);
      return (res as any)?.data?.message_id;
    } catch (e: any) { this.log("ERROR", `飞书发送异常: ${e?.message ?? e}`); return undefined; }
  }

  async addReaction(messageId: string, emojiType: string = "Get"): Promise<boolean> {
    if (!messageId || messageId.startsWith("internal_")) return false;
    try {
      const res = await this.client.im.messageReaction.create({
        path: { message_id: messageId },
        data: { reaction_type: { emoji_type: emojiType } },
      });
      if ((res as any).code === 0 || (res as any).code === undefined) return true;
      this.log("WARN", `添加表情失败: code=${(res as any).code} msg=${messageId}`);
      return false;
    } catch (e: any) {
      this.log("WARN", `添加表情异常: ${e?.message ?? e} msg=${messageId}`);
      return false;
    }
  }

  /** 撤回机器人自己发出的消息（飞书限发出 24 小时内） */
  async deleteMessage(messageId: string): Promise<boolean> {
    if (!messageId || messageId.startsWith("internal_")) return false;
    try {
      const res = await this.client.im.message.delete({ path: { message_id: messageId } });
      if (res.code === 0 || res.code === undefined) return true;
      this.log("WARN", `撤回消息失败: code=${res.code} msg=${res.msg ?? ""} id=${messageId}`);
      return false;
    } catch (e: any) {
      this.log("WARN", `撤回消息异常: ${e?.message ?? e} id=${messageId}`);
      return false;
    }
  }

  /** 上传图片，拿到 image_key（发图片消息、嵌进卡片的图片组件用的是同一种 key）；文件不存在或上传失败返回 undefined */
  async uploadImage(imagePath: string): Promise<string | undefined> {
    const absPath = path.resolve(imagePath);
    if (!fs.existsSync(absPath)) { this.log("ERROR", `图片不存在: ${absPath}`); return undefined; }
    try {
      const uploadRes: any = await this.client.im.image.create({ data: { image_type: "message", image: fs.createReadStream(absPath) } });
      const imageKey = uploadRes?.data?.image_key ?? uploadRes?.image_key;
      if (!imageKey) { this.log("ERROR", `图片上传失败`); return undefined; }
      return imageKey;
    } catch (e: any) { this.log("ERROR", `上传图片异常: ${e?.message ?? e}`); return undefined; }
  }

  /** 上传群头像，拿到 image_key（头像类型的图只能拿来设群头像，不能发消息）；上传失败返回 undefined */
  async uploadAvatar(png: Buffer): Promise<string | undefined> {
    try {
      const uploadRes: any = await this.client.im.image.create({ data: { image_type: "avatar", image: png } });
      const imageKey = uploadRes?.data?.image_key ?? uploadRes?.image_key;
      if (!imageKey) { this.log("ERROR", `群头像上传失败`); return undefined; }
      return imageKey;
    } catch (e: any) { this.log("ERROR", `上传群头像异常: ${e?.message ?? e}`); return undefined; }
  }

  async sendImage(imagePath: string, replyMessageId?: string, chatId?: string): Promise<string | undefined> {
    const imageKey = await this.uploadImage(imagePath);
    if (!imageKey) return undefined;
    try {
      const content = JSON.stringify({ image_key: imageKey });
      let sentId: string | undefined;
      if (replyMessageId && !replyMessageId.startsWith("internal_")) {
        try {
          const r: any = await this.client.im.message.reply({ path: { message_id: replyMessageId }, data: { content, msg_type: "image" } });
          sentId = r?.data?.message_id ?? r?.message_id;
        } catch (e: any) { this.log("WARN", `图片回复退避 (${replyMessageId}): ${e?.message}`); }
      }
      if (!sentId) {
        if (replyMessageId?.startsWith("internal_") && !chatId) {
          this.log("WARN", `internal 图片回复缺少 chatId，已拒绝默认私聊兜底 (${replyMessageId})`);
          return undefined;
        }
        const targetChatId = chatId ?? this.chatId;
        if (!targetChatId) { this.log("WARN", "无发送目标"); return undefined; }
        const r: any = await this.client.im.message.create({ params: { receive_id_type: "chat_id" as any }, data: { receive_id: targetChatId, content, msg_type: "image" } });
        sentId = r?.data?.message_id ?? r?.message_id;
      }
      this.log("INFO", "图片已发送");
      return sentId;
    } catch (e: any) { this.log("ERROR", `发送图片异常: ${e?.message ?? e}`); return undefined; }
  }

  async sendFile(filePath: string, replyMessageId?: string, chatId?: string, fileName: string = path.basename(filePath)): Promise<string | undefined> {
    const absPath = path.resolve(filePath);
    if (!fs.existsSync(absPath)) { this.log("ERROR", `文件不存在: ${absPath}`); return undefined; }
    try {
      const uploadRes: any = await this.client.im.file.create({ data: { file_type: "stream", file_name: fileName, file: fs.createReadStream(absPath) } });
      const fileKey = uploadRes?.data?.file_key ?? uploadRes?.file_key;
      if (!fileKey) { this.log("ERROR", `文件上传失败`); return undefined; }
      const content = JSON.stringify({ file_key: fileKey, file_name: fileName });
      let sentId: string | undefined;
      if (replyMessageId && !replyMessageId.startsWith("internal_")) {
        try {
          const r: any = await this.client.im.message.reply({ path: { message_id: replyMessageId }, data: { content, msg_type: "file" } });
          sentId = r?.data?.message_id ?? r?.message_id;
        } catch (e: any) { this.log("WARN", `文件回复退避 (${replyMessageId}): ${e?.message}`); }
      }
      if (!sentId) {
        if (replyMessageId?.startsWith("internal_") && !chatId) {
          this.log("WARN", `internal 文件回复缺少 chatId，已拒绝默认私聊兜底 (${replyMessageId})`);
          return undefined;
        }
        const targetChatId = chatId ?? this.chatId;
        if (!targetChatId) { this.log("WARN", "无发送目标"); return undefined; }
        const r: any = await this.client.im.message.create({ params: { receive_id_type: "chat_id" as any }, data: { receive_id: targetChatId, content, msg_type: "file" } });
        sentId = r?.data?.message_id ?? r?.message_id;
      }
      this.log("INFO", `文件已发送: ${fileName}`);
      return sentId;
    } catch (e: any) { this.log("ERROR", `发送文件异常: ${e?.message ?? e}`); return undefined; }
  }

  // ── 图片下载 ───────────────────────────────────────────

  private static readonly IMAGE_DIR = MEDIA_CACHE_DIR;

  async downloadImage(messageId: string, imageKey: string): Promise<string | null> {
    try {
      if (!fs.existsSync(LarkSender.IMAGE_DIR)) fs.mkdirSync(LarkSender.IMAGE_DIR, { recursive: true });
      const resp: any = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: imageKey }, params: { type: "image" },
      });
      const filePath = path.join(LarkSender.IMAGE_DIR, `${imageKey}.png`);
      if (resp && typeof resp.pipe === "function") {
        const ws = fs.createWriteStream(filePath);
        await new Promise<void>((resolve, reject) => { resp.pipe(ws); ws.on("finish", resolve); ws.on("error", reject); });
        return filePath;
      }
      if (resp?.writeFile) { await resp.writeFile(filePath); return filePath; }
      return null;
    } catch (e: any) { this.log("ERROR", `下载图片异常: ${e?.message ?? e}`); return null; }
  }

  // ── 消息解析 & 处理 ───────────────────────────────────

  private static tableCellText(c: any): string {
    if (c == null) return "";
    if (Array.isArray(c)) return c.map((x) => x?.text ?? x?.content ?? "").filter(Boolean).join("");
    if (typeof c === "object") return c.text ?? c.content ?? "";
    return String(c);
  }

  private static extractCardText(elements: any[], parts: string[]): void {
    for (const el of elements) {
      if (!el) continue;
      if (Array.isArray(el)) { this.extractCardText(el, parts); continue; }
      if (typeof el !== "object") continue;

      const tag: string = el.tag ?? "";
      switch (tag) {
        case "markdown":
        case "plain_text":
          if (el.content) parts.push(el.content);
          break;
        case "text":
          if (el.text) parts.push(el.text);
          break;
        case "div":
          if (el.text?.content) parts.push(el.text.content);
          if (Array.isArray(el.extra)) this.extractCardText(el.extra, parts);
          break;
        case "column_set":
          if (Array.isArray(el.columns)) {
            for (const col of el.columns) {
              if (Array.isArray(col.elements)) this.extractCardText(col.elements, parts);
            }
          }
          break;
        case "form":
        case "interactive_container":
        case "collapsible_panel":
          if (Array.isArray(el.elements)) this.extractCardText(el.elements, parts);
          break;
        case "action":
          if (Array.isArray(el.actions)) {
            for (const act of el.actions) {
              const txt = act.text?.content ?? act.text?.text;
              if (txt) parts.push(`[按钮: ${txt}]`);
            }
          }
          break;
        case "button":
          if (el.text?.content) parts.push(`[按钮: ${el.text.content}]`);
          break;
        case "note":
          if (Array.isArray(el.elements)) {
            const noteTexts = el.elements.filter((n: any) => n.content).map((n: any) => n.content);
            if (noteTexts.length) parts.push(noteTexts.join(" "));
          }
          break;
        case "table": {
          const cols: any[] = Array.isArray(el.columns) ? el.columns : [];
          if (cols.length > 0) parts.push(cols.map((c: any) => c?.display_name ?? c?.name ?? "").filter(Boolean).join(" | "));
          else if (el.header?.titles) parts.push(el.header.titles.map((t: any) => t.content ?? t).join(" | "));
          if (Array.isArray(el.rows)) {
            for (const row of el.rows) {
              if (Array.isArray(row)) parts.push(row.map((c: any) => LarkSender.tableCellText(c)).join(" | "));
              else if (row && typeof row === "object") {
                const cells = cols.length > 0
                  ? cols.map((c: any) => LarkSender.tableCellText(row[c?.name ?? c?.display_name]))
                  : Object.values(row).map((c: any) => LarkSender.tableCellText(c));
                if (cells.some((x) => x)) parts.push(cells.join(" | "));
              }
            }
          }
          break;
        }
        case "img":
        case "img_combination":
          parts.push("[图片]");
          break;
        case "chart":
          parts.push("[图表]");
          break;
        case "person":
          if (el.user_id) parts.push(`[@用户]`);
          break;
        case "hr":
          break;
        default:
          if (el.text?.content) parts.push(el.text.content);
          if (el.content && typeof el.content === "string") parts.push(el.content);
          if (Array.isArray(el.elements)) this.extractCardText(el.elements, parts);
          break;
      }
    }
  }

  static parseMessageContent(messageId: string, messageType: string, content: string): ParsedMessage {
    const result: ParsedMessage = { text: "", imageKeys: [], videoKeys: [], fileKeys: [] };
    try {
      const parsed = JSON.parse(content);
      switch (messageType) {
        case "text": result.text = parsed.text ?? content; break;
        case "image":
          if (parsed.image_key) { result.imageKeys.push({ messageId, imageKey: parsed.image_key }); result.text = "[图片]"; }
          break;
        case "post": {
          const localized = parsed.zh_cn ?? parsed.en_us ?? parsed.ja_jp ?? parsed;
          const lineTexts: string[] = [];
          if (localized.title) lineTexts.push(localized.title);
          const lines = localized.content ?? localized.elements ?? [];
          if (!Array.isArray(lines)) { result.text = content; break; }
          for (const line of lines) {
            if (!Array.isArray(line)) continue;
            const segs: string[] = [];
            for (const el of line) {
              switch (el.tag) {
                case "text": if (el.text) segs.push(el.text); break;
                case "a": if (el.text) segs.push(el.href ? `${el.text}(${el.href})` : el.text); break;
                case "at": {
                  // 图文混排的 @ 元素自带用户 id：保留成带 id 的 at 标签，由下游按 id 对回 mentions。
                  // 只剩名字对不上占位符，指令识别（@机器人 /f …）就认不出来，@ 的是谁也标不准。
                  const atUserId = String(el.user_id ?? el.user_open_id ?? "");
                  if (atUserId === "all") segs.push("<at id=all></at>");
                  else if (atUserId) segs.push(`<at user_id="${atUserId}">${el.user_name ?? ""}</at>`);
                  else if (el.user_name) segs.push(`@${el.user_name}`);
                  break;
                }
                case "img":
                  if (el.image_key) { result.imageKeys.push({ messageId, imageKey: el.image_key }); segs.push("[图片]"); }
                  break;
                case "media": segs.push("[视频]"); break;
                case "emotion": if (el.emoji_type) segs.push(`[${el.emoji_type}]`); break;
                case "code_block": if (el.text) segs.push(`\`\`\`${el.language ?? ""}\n${el.text}\n\`\`\``); break;
                case "hr": segs.push("---"); break;
              }
            }
            if (segs.length) lineTexts.push(segs.join(""));
          }
          result.text = lineTexts.join("\n"); break;
        }
        case "interactive": {
          const parts: string[] = [];
          const header = parsed.header ?? parsed.i18n_header?.zh_cn ?? parsed.i18n_header?.en_us;
          if (header?.title?.content) parts.push(header.title.content);
          const isV2 = parsed.schema === "2.0";
          const elements = isV2
            ? (parsed.body?.elements ?? [])
            : (parsed.elements ?? parsed.i18n_elements?.zh_cn ?? parsed.i18n_elements?.en_us ?? parsed.i18n_body?.zh_cn?.elements ?? []);
          if (Array.isArray(elements)) this.extractCardText(elements, parts);
          result.text = parts.join("\n") || "[卡片消息]"; break;
        }
        case "file":
          result.text = `[文件: ${parsed.file_name ?? "未知"}]`;
          if (parsed.file_key) result.fileKeys.push({ messageId, fileKey: parsed.file_key, fileName: parsed.file_name });
          break;
        case "folder": result.text = `[文件夹: ${parsed.folder_name ?? "未知"}]`; break;
        case "audio": result.text = parsed.duration ? `[语音消息 ${Math.ceil(parsed.duration / 1000)}s]` : "[语音消息]"; break;
        case "video":
          result.text = parsed.file_name ? `[视频: ${parsed.file_name}]` : "[视频]";
          if (parsed.file_key) result.videoKeys.push({ messageId, fileKey: parsed.file_key, fileName: parsed.file_name });
          break;
        case "media": {
          const mediaParts = [parsed.file_name ?? "视频"];
          if (parsed.duration) mediaParts.push(`${Math.ceil(parsed.duration / 1000)}s`);
          result.text = `[媒体: ${mediaParts.join(" ")}]`;
          if (parsed.image_key) result.imageKeys.push({ messageId, imageKey: parsed.image_key });
          if (parsed.file_key) result.videoKeys.push({ messageId, fileKey: parsed.file_key, fileName: parsed.file_name });
          break;
        }
        case "sticker": result.text = "[表情包]"; break;
        case "share_chat": result.text = parsed.chat_name ? `[分享群聊: ${parsed.chat_name}]` : "[分享群聊]"; break;
        case "share_user": result.text = parsed.user_id ? `[分享名片: ${parsed.user_id}]` : "[分享名片]"; break;
        case "merge_forward": result.text = "[合并转发消息]"; break;
        case "system": {
          const tpl = parsed.template ?? "";
          if (parsed.content) {
            try {
              const sysContent = JSON.parse(parsed.content);
              result.text = `[系统消息: ${sysContent.text ?? tpl}]`;
            } catch { result.text = `[系统消息: ${tpl || parsed.content}]`; }
          } else {
            result.text = tpl ? `[系统消息: ${tpl}]` : "[系统消息]";
          }
          break;
        }
        case "hongbao": result.text = "[红包]"; break;
        case "share_calendar_event": result.text = parsed.summary ? `[日程: ${parsed.summary}]` : "[日程邀请]"; break;
        case "calendar": result.text = parsed.summary ? `[日历: ${parsed.summary}]` : "[日历消息]"; break;
        case "general_calendar": result.text = parsed.summary ? `[日程: ${parsed.summary}]` : "[通用日历]"; break;
        case "location": result.text = parsed.name ? `[位置: ${parsed.name}]` : "[位置]"; break;
        case "video_chat": {
          const topic = parsed.topic ?? "";
          const vcType = parsed.call_type === "1" ? "视频通话" : "语音通话";
          result.text = topic ? `[${vcType}: ${topic}]` : `[${vcType}]`;
          break;
        }
        case "todo": result.text = parsed.task_content?.summary ?? "[待办任务]"; break;
        case "vote": result.text = parsed.topic ? `[投票: ${parsed.topic}]` : "[投票]"; break;
        default: result.text = parsed.text ?? "[不支持的消息类型]";
      }
    } catch { result.text = content; }
    return result;
  }

  /** 下载通用文件（type=file），扩展名跟原文件名，失败返回 null；视频走默认 .mp4，普通文件走 .bin */
  async downloadFile(messageId: string, fileKey: string, fileName?: string, fallbackExt = ".bin"): Promise<string | null> {
    try {
      if (!fs.existsSync(LarkSender.IMAGE_DIR)) fs.mkdirSync(LarkSender.IMAGE_DIR, { recursive: true });
      const resp: any = await this.client.im.messageResource.get({
        path: { message_id: messageId, file_key: fileKey }, params: { type: "file" },
      });
      const ext = (fileName?.match(/\.[A-Za-z0-9]{1,5}$/)?.[0] ?? fallbackExt).toLowerCase();
      const filePath = path.join(LarkSender.IMAGE_DIR, `${fileKey}${ext}`);
      if (resp && typeof resp.pipe === "function") {
        const ws = fs.createWriteStream(filePath);
        await new Promise<void>((resolve, reject) => { resp.pipe(ws); ws.on("finish", resolve); ws.on("error", reject); });
        return filePath;
      }
      if (resp?.writeFile) { await resp.writeFile(filePath); return filePath; }
      return null;
    } catch (e: any) { this.log("ERROR", `下载文件异常: ${e?.message ?? e}`); return null; }
  }

  /** 下载视频/媒体文件（type=file），默认扩展名 .mp4，失败返回 null */
  async downloadMedia(messageId: string, fileKey: string, fileName?: string): Promise<string | null> {
    return this.downloadFile(messageId, fileKey, fileName, ".mp4");
  }

  async processIncomingMessage(messageId: string, messageType: string, content: string): Promise<string> {
    const parsed = LarkSender.parseMessageContent(messageId, messageType, content);
    let text = parsed.text;
    // 图片就位替换占位；无占位（如媒体封面）则跟在正文后，不再文末另列
    const pending: string[] = [];
    for (const img of parsed.imageKeys) {
      const localPath = await this.downloadImage(img.messageId, img.imageKey);
      const note = localPath ? `[图片已保存: ${localPath}]` : `[图片下载失败: ${img.imageKey}]`;
      if (text.includes("[图片]")) text = text.replace("[图片]", note);
      else pending.push(note);
    }
    for (const v of parsed.videoKeys) {
      const localPath = await this.downloadMedia(v.messageId, v.fileKey, v.fileName);
      pending.push(localPath ? `[视频已保存: ${localPath}]` : `[视频下载失败: ${v.fileKey}]`);
    }
    for (const f of parsed.fileKeys) {
      const localPath = await this.downloadFile(f.messageId, f.fileKey, f.fileName);
      pending.push(localPath ? `[文件已保存: ${localPath}]` : `[文件下载失败: ${f.fileKey}]`);
    }
    return [text, ...pending].filter(Boolean).join("\n");
  }

  // ── WebSocket 连接 ────────────────────────────────────

  private wsClient: Lark.WSClient | null = null;

  /** 当前 WebSocket 连接状态快照（无连接时返回 null） */
  getWsConnectionStatus(): Lark.WSConnectionStatus | null {
    return this.wsClient?.getConnectionStatus() ?? null;
  }

  closeConnection(force = false): void {
    try { this.wsClient?.close({ force }); } catch { /* best-effort */ }
    this.wsClient = null;
  }

  /** 建立 WebSocket 长连接；返回的 Promise 反映连接建立结果（调用方可据此维护连接状态） */
  startConnection(
    appId: string,
    appSecret: string,
    encryptKey: string,
    onMessage: (event: LarkMessageEvent) => void,
    onCardAction?: (event: LarkCardActionEvent) => Promise<unknown> | unknown,
    lifecycle?: LarkWsLifecycle,
    onMessageRecalled?: (event: LarkMessageRecalledEvent) => void,
  ): Promise<void> {
    const eventDispatcher = new Lark.EventDispatcher({ encryptKey: encryptKey || undefined, logger: SILENT_LOGGER, loggerLevel: Lark.LoggerLevel.error }).register({
      "im.message.receive_v1": (data) => {
        try {
          const msg = (data as any)?.message;
          const senderObj = (data as any)?.sender;
          const messageId: string = msg?.message_id ?? "";
          const chatId: string = msg?.chat_id ?? "";
          const chatType: string = msg?.chat_type ?? "p2p";
          const rawContent: string = msg?.content ?? "";
          const messageType: string = msg?.message_type ?? "text";
          let text = rawContent;
          try { text = LarkSender.parseMessageContent(messageId, messageType, rawContent).text || rawContent; } catch { /* use raw */ }
          const { senderType, senderOpenId } = LarkSender.normalizeSender(senderObj);
          this.log("DEBUG", `sender raw: ${JSON.stringify(senderObj)}`);
          const parentId: string = msg?.parent_id ?? "";
          const mentions: LarkMention[] = (msg?.mentions ?? []).map((m: any) => ({ key: m.key ?? "", id: m.id?.open_id ?? "", name: m.name ?? "" }));
          onMessage({ text, messageId, chatId, chatType, messageType, rawContent, senderOpenId, senderType, parentId: parentId || undefined, threadId: msg?.thread_id || undefined, mentions });
        } catch (e: any) {
          this.log("ERROR", `事件处理异常: ${e?.message ?? e}`);
        }
      },
      "card.action.trigger": async (data: any) => {
        try {
          const rawForm = data?.action?.form_value;
          const formValue = rawForm && typeof rawForm === "object" && !Array.isArray(rawForm)
            ? Object.fromEntries(Object.entries(rawForm).map(([k, v]) => {
              if (Array.isArray(v)) {
                return [k, v.map((x) => String(x ?? "").trim()).filter(Boolean)]
              }
              return [k, String(v ?? "").trim()]
            }))
            : undefined;
          const evt: LarkCardActionEvent = {
            messageId: data?.context?.open_message_id ?? data?.open_message_id ?? "",
            chatId: data?.context?.open_chat_id ?? data?.open_chat_id ?? "",
            operatorOpenId: data?.operator?.open_id,
            value: data?.action?.value,
            inputValue: typeof data?.action?.input_value === "string" ? data.action.input_value : undefined,
            formValue,
            elementId: data?.action?.element_id ?? data?.action?.elementId,
            elementTag: data?.action?.tag,
            expanded: data?.action?.expanded,
          };
          this.log("INFO", `卡片按钮点击: msg=${evt.messageId} value=${JSON.stringify(evt.value)?.slice(0, 200)}${data?.action?.checked === undefined ? "" : ` checked=${data.action.checked}`}${evt.inputValue === undefined ? "" : ` input=${evt.inputValue.slice(0, 60)}`}`);
          if (!onCardAction) return {};
          return (await onCardAction(evt)) ?? {};
        } catch (e: any) {
          this.log("ERROR", `卡片回调处理异常: ${e?.message ?? e}`);
          return {};
        }
      },
      "im.message.recalled_v1": (data) => {
        try {
          const ev = (data as any)?.event ?? data;
          const messageId: string = ev?.message_id ?? "";
          const chatId: string = ev?.chat_id ?? "";
          const recallType: string = ev?.recall_type ?? "";
          if (!messageId) return;
          try {
            onMessageRecalled?.({ messageId, chatId, recallType });
          } catch (e: any) {
            this.log("WARN", `撤回回调异常: ${e?.message ?? e}`);
          }
        } catch (e: any) {
          this.log("WARN", `撤回事件解析异常: ${e?.message ?? e}`);
        }
      },
    });
    this.wsClient = new Lark.WSClient({
      appId,
      appSecret,
      logger: SILENT_LOGGER,
      loggerLevel: Lark.LoggerLevel.error,
      autoReconnect: true,
      wsConfig: { pingTimeout: 10 },
      onReady: () => {
        this.log("INFO", "飞书 WebSocket 就绪");
        lifecycle?.onReady?.();
      },
      onReconnecting: () => {
        this.log("WARN", "飞书 WebSocket 断线，正在重连...");
        lifecycle?.onDisconnected?.();
        lifecycle?.onReconnecting?.();
      },
      onReconnected: () => {
        this.log("INFO", "飞书 WebSocket 重连成功");
        lifecycle?.onReconnected?.();
        lifecycle?.onReady?.();
      },
      onError: (err: Error) => {
        this.log("ERROR", `飞书 WebSocket 致命错误: ${err.message}`);
        lifecycle?.onError?.(err);
        lifecycle?.onDisconnected?.();
      },
    });
    return this.wsClient.start({ eventDispatcher })
      .then(() => this.log("INFO", "飞书 WebSocket 连接建立成功"))
      .catch((e: any) => {
        this.log("ERROR", `飞书 WebSocket 连接失败: ${e?.message ?? e}`);
        this.wsClient = null;
        throw e;
      });
  }
}

export interface LarkWsLifecycle {
  onReady?: () => void;
  onReconnecting?: () => void;
  onReconnected?: () => void;
  onError?: (err: Error) => void;
  /** 连接不可用（重连中/失败） */
  onDisconnected?: () => void;
}

export interface LarkMessageRecalledEvent {
  messageId: string;
  chatId: string;
  recallType?: string;
}

// ── 类型导出 ──────────────────────────────────────────────

export interface QuotedMessage {
  message_id: string;
  sender_type: "user" | "bot";
  sender_open_id?: string;
  /** 被引用消息的发送时间（毫秒） */
  at?: number;
  text: string;
}

export interface ParsedMessage {
  text: string;
  imageKeys: { messageId: string; imageKey: string }[];
  videoKeys: { messageId: string; fileKey: string; fileName?: string }[];
  fileKeys: { messageId: string; fileKey: string; fileName?: string }[];
}

export interface LarkMention {
  key: string;
  id: string;
  name: string;
}

export interface LarkCardActionEvent {
  /** 卡片所在消息 ID */
  messageId: string;
  chatId: string;
  operatorOpenId?: string;
  /** 按钮 behaviors callback 配置的自定义回传数据 */
  value: unknown;
  /** 输入框组件提交的文本（tag=input 时返回） */
  inputValue?: string;
  /** 表单提交时各字段 name → value（multi_select 为 string[]） */
  formValue?: Record<string, string | string[]>;
  elementId?: string;
  elementTag?: string;
  expanded?: boolean;
}

export interface LarkMessageEvent {
  text: string;
  messageId: string;
  chatId: string;
  chatType: string;
  messageType: string;
  rawContent: string;
  senderOpenId?: string;
  /** "user" | "app"（app = 其他机器人发送） */
  senderType?: string;
  parentId?: string;
  /** 消息所在的话题 ID；不在话题里没有 */
  threadId?: string;
  mentions: LarkMention[];
}
