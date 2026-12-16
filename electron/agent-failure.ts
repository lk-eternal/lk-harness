import type { ChannelAudience } from "../src/shared/channel-types.js"
import { redactText } from "../src/shared/redact.js"

/**
 * Agent 一轮失败算哪一类。重试节奏（failureBackoffMs）和给用户的说明（describeAgentFailure）都从这一个分类出发，
 * 两个引擎、两个 worker 不再各写各的正则。
 */
export type AgentFailureKind = "auth" | "quota" | "network" | "region" | "model" | "other"

/** 失败后消息怎么走：auto = 调度器会自动重试这批消息；resend = 这批消息已作废，需要用户重发 */
export type AgentFailureRetry = "auto" | "resend"

/**
 * Cursor 判定出口 IP 不在支持的地区，报 "Model not available This model provider is not supported in your region"。
 * 实际是 VPN/代理没生效（刚切换、内核重启、直连漏出去）而不是模型下线，所以单独一类：说明和重试节奏都和「模型不可用」不同。
 * 这句话是服务端明确给的，优先于网络类的猜测（报错后面常常还附着一串 ECONNRESET 之类的近期网络错误）
 */
const REGION_RE = /not supported in your region/i
/** 连不上服务：瞬时故障，第一次立即重试 */
const NETWORK_RE = /API key exchange|exchange_user_api_key|fetch failed|unauthenticated|ECONNRESET|socket hang up|GOAWAY|疑似底层网络|timeout|network/i
/** Key 无效 / 无权限。状态码必须是独立的数字，免得 4013、运行编号里的 403 之类被误判 */
const AUTH_RE = /api[_ ]key|\b(?:401|403)\b|forbidden/i
const QUOTA_RE = /quota|rate limit|insufficient/i
const MODEL_RE = /model .*not (?:found|available)/i

export function classifyAgentFailure(reason: string): AgentFailureKind {
  if (REGION_RE.test(reason)) return "region"
  if (NETWORK_RE.test(reason)) return "network"
  if (AUTH_RE.test(reason)) return "auth"
  if (QUOTA_RE.test(reason)) return "quota"
  if (MODEL_RE.test(reason)) return "model"
  return "other"
}

/** 重试再多也不会自愈（要用户改 Key / 等额度 / 换模型），必须退避，否则死循环刷屏 */
function isPermanentFailure(kind: AgentFailureKind): boolean {
  return kind === "auth" || kind === "quota" || kind === "model"
}

/** 永久性错误退避阶梯（毫秒）：5s → 10s → 30s → 1min → 5min 封顶 */
const PERMANENT_FAIL_BACKOFF_MS = [5_000, 10_000, 30_000, 60_000, 300_000]

/**
 * 瞬时故障（网络断连、未知错误）的阶梯：第一次立即重试，偶发抖动不让用户等；连着失败就逐步拉开，5min 封顶。
 * 每次重试都会新开一个 run，在 Cursor 上记一次请求；网络真断了的时候立即重试只会把请求白白烧掉
 * （VPN 切换那阵子，十几分钟里记了十几次请求，大半没干成活）。
 */
const TRANSIENT_FAIL_BACKOFF_MS = [0, 10_000, 30_000, 60_000, 120_000, 300_000]

/** 出口地区被拒：几秒内不会自己好（VPN 要重新连上、路由要重新生效），第一次就要等 */
const REGION_FAIL_BACKOFF_MS = [10_000, 30_000, 60_000, 120_000, 300_000]

/**
 * 距上次失败超过这么久才又失败，算一次新的故障，不接着上一串往后数：
 * 一个 run 稳稳跑了十几分钟才断，不该因为一小时前失败过就被罚等。必须比阶梯里最长的等待（5min）久，
 * 否则封顶那一档永远排不上——等满 5min 再失败会被当成新故障，又从头来一遍。
 */
export const FAIL_STREAK_RESET_MS = 10 * 60_000

/** 这次失败是连续第几次：距上次失败太久就从 1 重新数 */
export function nextFailCount(prevCount: number, lastFailAt: number, now: number): number {
  return (prevCount > 0 && now - lastFailAt > FAIL_STREAK_RESET_MS ? 0 : prevCount) + 1
}

function backoffLadder(kind: AgentFailureKind): readonly number[] {
  if (isPermanentFailure(kind)) return PERMANENT_FAIL_BACKOFF_MS
  return kind === "region" ? REGION_FAIL_BACKOFF_MS : TRANSIENT_FAIL_BACKOFF_MS
}

/** 连续失败第 failCount 次之后要等多久才重试：见各阶梯的说明 */
export function failureBackoffMs(kind: AgentFailureKind, failCount: number): number {
  const ladder = backoffLadder(kind)
  const idx = Math.min(Math.max(failCount, 1) - 1, ladder.length - 1)
  return ladder[idx]
}

const FAILURE_COPY: Record<AgentFailureKind, { cause: string; action: string }> = {
  auth: { cause: "Agent 的 API Key 无效或已失效", action: "请到「设置 → Agent」检查并更新 Key" },
  quota: { cause: "模型额度用完了，或请求太频繁被限流", action: "请检查账户额度，或稍等一会儿" },
  network: { cause: "连不上模型服务（网络问题）", action: "请检查网络，或到「设置 → 网络」看看代理配置" },
  region: {
    cause: "模型服务认为当前网络出口不在支持的地区（VPN/代理没连上，或刚切换、流量绕开了代理）",
    action: "请确认 VPN/代理已连上，且模型服务的流量走了代理",
  },
  model: { cause: "当前模型不可用（可能已下线，或账号没有使用权限）", action: "请发送 /model ls 查看可选模型，再用 /model set <序号> 换一个" },
  other: { cause: "Agent 处理出错了", action: "如果反复出现，请到桌面端日志页导出诊断包" },
}

/** Antigravity 的登录态在本机 agy 里、额度是周额度，通用文案里的「Key」「账户额度」对它不适用 */
const AGY_FAILURE_COPY: Partial<Record<AgentFailureKind, { cause: string; action: string }>> = {
  auth: {
    cause: "Antigravity 认证失败（座席登录失效、API Key 无效，或 Google Cloud 凭据不可用）",
    action: "请到「设置 → Agent」检查认证方式；座席登录的话，在运行 LK Harness 的电脑上打开终端执行 agy login 重新登录",
  },
  quota: { cause: "Antigravity 的周额度用完了，或请求太频繁被限流", action: "请在终端执行 agy usage 查看额度和重置时间，或先换用其他 Agent" },
  network: { cause: "连不上 Google 服务（网络问题）", action: "请检查网络，或到「设置 → 网络」看看代理配置（Antigravity 的流量同样要能访问 Google）" },
}

const DETAIL_MAX_CHARS = 120

function summarizeDetail(detail: string): string {
  const flat = redactText(detail).replace(/\s+/g, " ").trim()
  return flat.length > DETAIL_MAX_CHARS ? `${flat.slice(0, DETAIL_MAX_CHARS)}…` : flat
}

export interface DescribeFailureInput {
  kind: AgentFailureKind
  /** main = 主用户这边的会话：说清原因和该做什么；others = 别人的会话：只给通用提示，不透出内部信息 */
  audience: ChannelAudience
  retry: AgentFailureRetry
  /** 原始报错；只在 kind=other 时作为原因摘要给主用户看 */
  detail?: string
  /** 出错的引擎；Antigravity 的登录 / 额度 / 网络说明和别家不同 */
  engine?: "antigravity"
}

/** 给用户看的失败说明：出了什么事 + 该做什么 + 这条消息会不会自动继续 */
export function describeAgentFailure(input: DescribeFailureInput): string {
  const { kind, audience, retry, detail } = input
  if (audience !== "main") {
    return retry === "auto"
      ? "⚠️ 这条消息暂时没能处理，系统会自动重试，请稍候。"
      : "⚠️ 这条消息暂时没能处理，请稍后重新发送。"
  }
  const copy = (input.engine === "antigravity" ? AGY_FAILURE_COPY[kind] : undefined) ?? FAILURE_COPY[kind]
  const summary = kind === "other" && detail?.trim() ? summarizeDetail(detail) : ""
  const cause = summary ? `${copy.cause}（${summary}）` : copy.cause
  const follow = retry === "auto"
    ? "处理好后系统会自动继续处理这条消息。"
    : "这条消息不会自动重试，处理好后请重新发送。"
  return `⚠️ ${cause}，这条消息没能处理。\n${copy.action}。${follow}`
}
