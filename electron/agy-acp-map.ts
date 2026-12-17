/**
 * Antigravity（agy acp）引擎的纯逻辑：不碰进程、文件和 Electron，单测直接覆盖。
 *
 * 1. 会话注入的 MCP 配置转换（含 send_question 的等待预算）
 * 2. 权限闸：agy 把每次要许可的工具调用交给宿主决定，访客档默认拒绝
 * 3. ACP 工具更新 → 流式卡的工具事件 / 任务清单
 * 4. agy 的「带内失败」（失败以一段普通文字回出来，stopReason 仍是 end_turn）识别与分类
 * 5. agy 命令行输出（models / usage）解析
 */

import { CLAW_MCP_KEY, CLIENT_REQUEST_TIMEOUT_HEADER } from "../src/shared/harness-mcp-store.js"
import { classifyAgentFailure, type AgentFailureKind } from "./agent-failure"
import type { AcpMcpServer, AcpModelInfo, AcpPermissionRequest, AcpSessionResult, AcpUpdate } from "./acp-client"

// ── 版本 ──────────────────────────────────────────────

/** 实测过的最低版本；更旧的没验证过 ACP 行为 */
export const AGY_MIN_VERSION = "1.5.32"

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => parseInt(x, 10) || 0)
  const pb = b.split(/[.-]/).map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}

/** 从 `agy --version` 的输出里取版本号；认不出返回 undefined */
export function parseAgyVersion(output: string): string | undefined {
  return /(\d+\.\d+\.\d+(?:[.-][\w.]+)?)/.exec(output)?.[1]
}

// ── MCP ───────────────────────────────────────────────

/**
 * agy 对「会话注入」的 MCP 服务器，单次工具调用有 3 分钟硬上限（实测 170 秒能成、300 秒被掐，上游 issue 未修）。
 * 给内置 MCP 声明 180 秒：daemon 按「声明值 − 10 秒余量」算 send_question 最多等 170 秒。
 */
export const AGY_MCP_REQUEST_TIMEOUT_MS = 180_000

type RawMcpServer = Record<string, unknown>

/** buildSdkMcpServers 的产物 → ACP 的 mcpServers 数组 */
export function toAcpMcpServers(raw: Record<string, RawMcpServer>): AcpMcpServer[] {
  const out: AcpMcpServer[] = []
  for (const [name, cfg] of Object.entries(raw)) {
    if (typeof cfg.url === "string" && cfg.url.trim()) {
      const headers: Record<string, string> = {}
      const rawHeaders = cfg.headers
      if (rawHeaders && typeof rawHeaders === "object") {
        for (const [k, v] of Object.entries(rawHeaders as Record<string, unknown>)) {
          if (typeof v === "string") headers[k] = v
        }
      }
      if (name === CLAW_MCP_KEY) headers[CLIENT_REQUEST_TIMEOUT_HEADER] = String(AGY_MCP_REQUEST_TIMEOUT_MS)
      out.push({
        type: cfg.type === "sse" ? "sse" : "http",
        name,
        url: cfg.url.trim(),
        headers: Object.entries(headers).map(([k, v]) => ({ name: k, value: v })),
      })
    } else if (typeof cfg.command === "string" && cfg.command.trim()) {
      const env: { name: string; value: string }[] = []
      if (cfg.env && typeof cfg.env === "object") {
        for (const [k, v] of Object.entries(cfg.env as Record<string, unknown>)) {
          if (typeof v === "string") env.push({ name: k, value: v })
        }
      }
      out.push({
        name,
        command: cfg.command.trim(),
        args: Array.isArray(cfg.args) ? cfg.args.filter((a): a is string => typeof a === "string") : [],
        env,
      })
    }
  }
  return out
}

// ── 权限闸 ────────────────────────────────────────────

export interface AgyPermissionPolicy {
  /** owner：主人自己的会话，全部放行；visitor：默认拒绝，只放行下面点名的 */
  audience: "owner" | "visitor"
  /** 访客：允许 call_mcp_tool 去调的 MCP 服务器名（内置访客端点 + 点名开放的用户 MCP） */
  allowedMcpServers?: readonly string[]
  /** 访客：能读文件（开放了 Skill，AI 要读 SKILL.md） */
  canRead?: boolean
}

export interface AgyToolRef {
  name?: string
  kind?: string
  args?: unknown
}

export interface AgyPermissionDecision {
  verdict: "allow" | "deny"
  reason: string
}

function recordOf(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {}
}

function stringField(rec: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = rec[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

/** call_mcp_tool 的调用目标；其它工具返回 undefined */
export function mcpTarget(tool: AgyToolRef): { server: string; tool: string } | undefined {
  if (tool.name !== "call_mcp_tool") return undefined
  const a = recordOf(tool.args)
  return { server: stringField(a, "ServerName", "serverName", "server"), tool: stringField(a, "ToolName", "toolName", "tool") }
}

/**
 * 访客只放行：联网查资料（不碰本机）、访客 MCP 里点名的服务器、（开放了 Skill 时）读文件。
 * 其余一律拒绝：命令、写文件、读无关文件、子 agent、浏览器……未知工具名也拒绝（agy 以后加的新工具默认不放行）。
 * agy 对工作区内写文件、联网搜索本来就不弹权限，所以访客会话必须放在空沙箱目录里（见引擎）。
 */
export function decideAgyPermission(tool: AgyToolRef, policy: AgyPermissionPolicy): AgyPermissionDecision {
  if (policy.audience === "owner") return { verdict: "allow", reason: "主人会话" }
  const name = tool.name ?? ""
  const mcp = mcpTarget(tool)
  if (mcp) {
    const ok = !!mcp.server && (policy.allowedMcpServers ?? []).includes(mcp.server)
    return ok
      ? { verdict: "allow", reason: `访客 MCP ${mcp.server}` }
      : { verdict: "deny", reason: `访客不可用 MCP「${mcp.server || "?"}」` }
  }
  if (name === "search_web" || name === "read_url_content" || name === "read_url" || tool.kind === "search" || tool.kind === "fetch") {
    return { verdict: "allow", reason: "联网查资料" }
  }
  if ((name === "read_file" || name === "view_file" || tool.kind === "read") && policy.canRead) {
    return { verdict: "allow", reason: "读取 Skill 文件" }
  }
  return { verdict: "deny", reason: `访客不可用工具「${name || tool.kind || "未知"}」` }
}

export function toolRefFromPermission(req: Pick<AcpPermissionRequest, "toolCall">): AgyToolRef {
  const tc = req.toolCall
  return { name: tc.name ?? tc.title, kind: tc.kind, args: tc.args ?? tc.rawInput }
}

const TOOL_LABELS: Record<string, string> = {
  run_command: "执行命令",
  write_file: "写文件",
  edit_file: "改文件",
  replace_file_content: "改文件",
  read_file: "读本机文件",
  view_file: "读本机文件",
  search_web: "联网搜索",
  browser_subagent: "操作浏览器",
  manage_subagents: "派子 Agent",
  swarm: "派子 Agent",
}

/** 被拒工具给用户看的名字 */
export function deniedToolLabel(tool: AgyToolRef): string {
  const mcp = mcpTarget(tool)
  if (mcp) return `调用工具「${[mcp.server, mcp.tool].filter(Boolean).join(" · ") || "MCP"}」`
  const name = tool.name ?? ""
  return TOOL_LABELS[name] ?? (name || "未知操作")
}

/** 访客回合里工具被拒、AI 又一个字没回时，替它说明白（真 agy 的行为：拒绝后回合无声结束） */
export function deniedFallbackText(denied: readonly AgyToolRef[]): string {
  const labels = [...new Set(denied.map(deniedToolLabel))]
  return `这个机器人暂时做不了这件事（需要「${labels.join("、")}」，当前会话没有开放）。`
}

// ── 工具更新 → 流式卡 ───────────────────────────────────

export interface AgyToolEvent {
  callId: string
  /** 工具名（MCP 调用已整理成 stream-card 认得的 toolName / serverName 形式，展示名由它解析） */
  name: string
  args?: unknown
  status: "running" | "completed" | "error"
  /** agy 自己读 MCP 工具描述文件之类的内部动作：不展示 */
  hidden?: boolean
  /** update_steps 的任务清单 */
  todos?: { content: string; status: string }[]
  /** 日志里一行说明 */
  summary: string
}

/** 记住每个 toolCallId 最初的名字和参数：tool_call_update 里没带全时补上 */
export type AgyToolMemory = Map<string, { name: string; args?: unknown }>

const INTERNAL_PATH_RE = /antigravity-cli[\\/]+mcp[\\/]/i

function normalizeToolStatus(status: unknown): AgyToolEvent["status"] {
  if (status === "completed") return "completed"
  if (status === "failed" || status === "error" || status === "cancelled") return "error"
  return "running"
}

function summarizeAgyArgs(name: string, args: unknown): string {
  const a = recordOf(args)
  const mcp = mcpTarget({ name, args })
  if (mcp) {
    const inner = recordOf(a.Arguments ?? a.arguments)
    const first = Object.values(inner).find((v) => typeof v === "string" && v.trim()) as string | undefined
    return (first ?? "").replace(/\s+/g, " ").slice(0, 120)
  }
  const text = stringField(a, "CommandLine", "toolSummary", "query", "Path", "AbsolutePath", "path", "url", "Url", "title")
  return text.replace(/\s+/g, " ").slice(0, 120)
}

/**
 * tool_call / tool_call_update → 工具事件；不是工具更新返回 null。
 * 同一次调用会推多次（in_progress → pending（等权限）→ in_progress → completed），状态以最后一条为准。
 */
export function mapAgyToolUpdate(u: AcpUpdate, memory: AgyToolMemory): AgyToolEvent | null {
  if (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update") return null
  const callId = typeof u.toolCallId === "string" ? u.toolCallId : ""
  if (!callId) return null
  const known = memory.get(callId)
  const name = (typeof u.name === "string" && u.name) || known?.name || (typeof u.title === "string" ? u.title : "") || "tool"
  const rawArgs = u.args ?? u.rawInput ?? known?.args
  memory.set(callId, { name, args: rawArgs })

  const status = normalizeToolStatus(u.status)
  const hidden = name === "read_file" && INTERNAL_PATH_RE.test(JSON.stringify(rawArgs ?? ""))

  const event: AgyToolEvent = { callId, name, status, hidden, summary: summarizeAgyArgs(name, rawArgs) }

  const mcp = mcpTarget({ name, args: rawArgs })
  if (mcp) {
    // stream-card 的 resolveToolDisplayName 认 toolName / serverName：整理成「服务器 · 工具」展示
    event.args = { toolName: mcp.tool, serverName: mcp.server }
    return event
  }
  if (name === "update_steps") {
    const steps = recordOf(rawArgs).steps
    if (Array.isArray(steps)) {
      const todos = steps
        .map((s) => recordOf(s))
        .map((s) => ({ content: stringField(s, "title", "content"), status: stringField(s, "status") || "pending" }))
        .filter((t) => t.content)
      if (todos.length) event.todos = todos
    }
    return event
  }
  event.args = rawArgs
  return event
}

/** 取 agent_message_chunk / agent_thought_chunk 里的文字 */
export function chunkText(u: AcpUpdate): string {
  const c = u.content as { type?: string; text?: unknown } | undefined
  return c && c.type === "text" && typeof c.text === "string" ? c.text : ""
}

// ── 带内失败 ─────────────────────────────────────────

/** agy 的账号 / 模型 / 额度失败是以一段普通文字回出来的，开头就是这些；整段很短才算，避免正文里提到这些词被误判 */
const IN_BAND_ERROR_RE = /^[\s\p{P}\p{S}\p{M}\p{Cf}]*(?:error:?\s*)?(?:failed to construct executor|plan model not specified|unknown model key|eligibility check failed|RESOURCE_EXHAUSTED|you have exhausted|quota exceeded|not signed in|please (?:run )?`?agy login|agent executor error|couldn'?t sign in)/iu
const IN_BAND_ERROR_MAX_CHARS = 600

export function isAgyInBandError(text: string): boolean {
  const t = text.trim()
  return t.length > 0 && t.length <= IN_BAND_ERROR_MAX_CHARS && IN_BAND_ERROR_RE.test(t)
}

/**
 * agy 失败文案分类。顺序有讲究：agy 的 `oauth2.googleapis.com/token: EOF` 是连不上 Google（网络），
 * 不是登录失效；通用分类里把 "unauthenticated" 也算网络，这里要先排除真正的登录失效。
 */
export function classifyAgyFailure(text: string): AgentFailureKind {
  if (/RESOURCE_EXHAUSTED|exhausted|quota|rate.?limit|\b429\b|weekly limit/i.test(text)) return "quota"
  if (/\bEOF\b|dial tcp|i\/o timeout|ECONN|connection (?:reset|refused)|TLS handshake|no such host|plan model not specified|failed to construct executor|fetchAvailableModels|可用模型/i.test(text)) return "network"
  if (/not signed in|agy login|invalid_grant|token (?:has been )?(?:expired|revoked)|login required|未登录|authentication required|couldn'?t sign in|API key not valid|API_KEY_INVALID|GEMINI_API_KEY is not set|default credentials|UNAUTHENTICATED|PERMISSION_DENIED/i.test(text)) return "auth"
  return classifyAgentFailure(text)
}

/** 带内失败的补充提示（日志用） */
export function agyFailureHint(kind: AgentFailureKind): string {
  switch (kind) {
    case "auth": return "认证失败：座席登录失效（在运行 LK Harness 的电脑上执行 agy login）、API Key 无效或 GCP 凭据不可用"
    case "quota": return "额度用尽：agy usage 可查看重置时间"
    case "network": return "连不上 Google：检查网络和代理"
    default: return ""
  }
}

// ── 会话建立的结果校验 ──────────────────────────────────

/**
 * agy 拉模型清单偶发失败（oauth2.googleapis.com EOF 之类），此时 session/new 照样成功，只是响应里没有 models；
 * 用这样的会话发 prompt，agy 会以普通文字回「failed to construct executor: plan model not specified」。
 * 所以每次建会话 / 恢复会话都必须校验，缺了就重来。
 */
export function validateSessionModels(res: Pick<AcpSessionResult, "models">): { ok: true; models: AcpModelInfo[]; current?: string } | { ok: false; error: string } {
  const list = res.models?.availableModels
  if (!list || list.length === 0) return { ok: false, error: "agy 没有返回可用模型清单（拉取模型列表失败，通常是连不上 Google）" }
  return { ok: true, models: list, current: res.models?.currentModelId }
}

/** 想用的模型在清单里就用它；"auto"/空/清单里没有的（比如别的引擎的模型名）返回 undefined = 沿用 agy 默认 */
export function pickAgyModel(available: readonly AcpModelInfo[], wanted: string | undefined): string | undefined {
  const w = wanted?.trim()
  if (!w || w === "auto") return undefined
  return available.find((m) => m.modelId === w)?.modelId
}

// ── 认证方式 ───────────────────────────────────────────

export type AgyAuthMode = "login" | "api-key" | "gcp"

/** ACP authenticate 的 methodId（initialize 的 authMethods 里的 id） */
export const AGY_AUTH_METHOD_API_KEY = "gemini-api-key"
export const AGY_AUTH_METHOD_GCP = "agent-platform"

export interface AgyAuthPlan {
  mode: AgyAuthMode
  /** 要调 authenticate 的 methodId；login（沿用本机已登录账号）不调用 */
  methodId?: string
  /** authenticate 的 _meta（api-key：{ apiKey }）。key 只走这里，不进进程环境 */
  meta?: Record<string, unknown>
  /** 叠加到 agy 进程环境上的变量；值为 undefined = 从继承的环境里去掉 */
  env: Record<string, string | undefined>
  /** 配置缺东西（没填 key / 项目）：不能拉起，原文给用户看 */
  error?: string
}

type AuthResourceFields = {
  authMode?: AgyAuthMode
  apiKey?: string
  baseUrl?: string
  gcpProject?: string
  gcpLocation?: string
}

/**
 * 按资源配置定出这个会话怎么认证。
 * - login：沿用本机 agy 已登录的账号（扣座席额度）。
 * - api-key：Gemini API key 按量计费，不碰座席登录；baseUrl 非空时改走兼容的网关。
 * - gcp：Gemini Enterprise Agent Platform（原 Vertex AI），走 ADC；project / location 经环境变量给 agy。
 * 失败不能悄悄退回座席：api-key / gcp 的 authenticate 一旦失败调用方必须终止拉起（实测 agy 在 key 缺失时会默默用座席）。
 */
export function planAgyAuth(r: AuthResourceFields): AgyAuthPlan {
  const mode: AgyAuthMode = r.authMode === "api-key" || r.authMode === "gcp" ? r.authMode : "login"
  if (mode === "api-key") {
    const apiKey = r.apiKey?.trim()
    if (!apiKey) return { mode, env: {}, error: "没有填 Gemini API Key（设置 → Agent）" }
    return {
      mode,
      methodId: AGY_AUTH_METHOD_API_KEY,
      meta: { apiKey },
      env: { GOOGLE_GEMINI_BASE_URL: r.baseUrl?.trim() || undefined },
    }
  }
  if (mode === "gcp") {
    const project = r.gcpProject?.trim()
    if (!project) return { mode, env: {}, error: "没有填 Google Cloud 项目 ID（设置 → Agent）" }
    return {
      mode,
      methodId: AGY_AUTH_METHOD_GCP,
      env: { GOOGLE_CLOUD_PROJECT: project, GOOGLE_CLOUD_LOCATION: r.gcpLocation?.trim() || undefined },
    }
  }
  return { mode, env: {} }
}

/** 把认证方案的环境覆盖叠到基础环境上 */
export function applyAgyAuthEnv(base: NodeJS.ProcessEnv, plan: Pick<AgyAuthPlan, "env">): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base }
  for (const [k, v] of Object.entries(plan.env)) {
    if (v === undefined) delete out[k]
    else out[k] = v
  }
  return out
}

export function agyAuthLabel(mode: AgyAuthMode): string {
  return mode === "api-key" ? "Gemini API Key" : mode === "gcp" ? "Google Cloud（ADC）" : "座席登录"
}

// ── 命令行输出解析 ──────────────────────────────────────

/** `agy models` 的 stdout：每行 `id<TAB>显示名` */
export function parseAgyModels(stdout: string): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const [id, ...rest] = line.split("\t")
    if (!id || !/^[\w.-]+$/.test(id.trim()) || rest.length === 0) continue
    out.push({ id: id.trim(), label: rest.join("\t").trim() || id.trim() })
  }
  return out
}

export interface AgyQuotaBucket {
  group: string
  name: string
  remainingFraction: number
  resetTime?: string
}

/** `agy usage --json` 的输出（最后一行是 JSON） */
export function parseAgyUsage(stdout: string): AgyQuotaBucket[] {
  const line = stdout.trim().split(/\r?\n/).filter((l) => l.trim().startsWith("{")).pop()
  if (!line) return []
  try {
    const j = JSON.parse(line) as { command?: { data?: { groups?: { name?: string; buckets?: { name?: string; remaining_fraction?: number; reset_time?: string }[] }[] } } }
    const out: AgyQuotaBucket[] = []
    for (const g of j.command?.data?.groups ?? []) {
      for (const b of g.buckets ?? []) {
        if (typeof b.remaining_fraction !== "number") continue
        out.push({ group: g.name ?? "", name: b.name ?? "", remainingFraction: b.remaining_fraction, ...(b.reset_time ? { resetTime: b.reset_time } : {}) })
      }
    }
    return out
  } catch {
    return []
  }
}

/** 额度一句话：设置页「验证」成功后显示 */
export function formatAgyQuota(buckets: readonly AgyQuotaBucket[]): string {
  if (buckets.length === 0) return ""
  return buckets
    .map((b) => `${b.group || "额度"} 剩 ${Math.round(b.remainingFraction * 100)}%`)
    .join("，")
}
