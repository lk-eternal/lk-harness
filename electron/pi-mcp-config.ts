import { CLAW_MCP_KEY, CLIENT_REQUEST_TIMEOUT_HEADER, buildSdkMcpServers, type HarnessMcpEndpoint } from "../src/shared/harness-mcp-store.js"
import { QUESTION_WAIT_REQUEST_TIMEOUT_MS } from "../src/shared/question-wait.js"

/** pi-mcp-adapter ServerEntry 类型，避免 tsc 依赖 adapter 源码 */
export interface PiMcpServerEntry {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
  lifecycle?: "keep-alive" | "lazy" | "lazy-keep-alive" | "eager"
  requestTimeoutMs?: number
  disabled?: boolean
}

export interface PiMcpConfig {
  mcpServers: Record<string, PiMcpServerEntry>
}

function normalizeServerEntry(name: string, cfg: Record<string, unknown>): PiMcpServerEntry {
  const entry = { ...cfg } as PiMcpServerEntry
  if (entry.url && !entry.lifecycle) entry.lifecycle = "eager"
  if (entry.command && !entry.lifecycle) entry.lifecycle = "lazy"
  // send_question 会原地等用户作答（最长 QUESTION_WAIT_MAX_SECONDS 秒），MCP 客户端默认 60 秒就放弃一次调用，必须放宽；
  // 同时在请求头里告诉 daemon 放宽到了多少，它据此决定这次最多能等多久（没声明的引擎按 60 秒算）
  if (name === CLAW_MCP_KEY) {
    entry.requestTimeoutMs = QUESTION_WAIT_REQUEST_TIMEOUT_MS
    entry.headers = { ...entry.headers, [CLIENT_REQUEST_TIMEOUT_HEADER]: String(QUESTION_WAIT_REQUEST_TIMEOUT_MS) }
  }
  return entry
}

/**
 * 交互会话用 lk-harness MCP 的 /mcp-interactive（无 send_result，有 send_question/媒体/Diff）；项目会话另加 /mcp-project。
 * 独立定时任务会话传 endpoint="task"：用 /mcp-task，才有 send_result（否则 AI 没有交付结果的工具）。
 */
export function buildPiHostMcpConfig(
  port: number | null,
  includeAdmin: boolean,
  includeProject = false,
  invokerSessionKey?: string,
  endpoint: HarnessMcpEndpoint = "interactive",
  /** 只挂这些用户 MCP（访客档的「额外开放」）；缺省 = 全挂 */
  userMcpAllow?: readonly string[],
): PiMcpConfig {
  const raw = { ...buildSdkMcpServers(port, includeAdmin, endpoint, includeProject, invokerSessionKey, userMcpAllow) }
  const mcpServers: Record<string, PiMcpServerEntry> = {}
  for (const [name, cfg] of Object.entries(raw)) {
    mcpServers[name] = normalizeServerEntry(name, cfg)
  }
  return { mcpServers }
}

/** 与 Cursor SDK `buildSdkMcpServers` 相同，转为 pi-mcp-adapter config */
export function buildPiMcpConfig(port: number | null, includeAdmin: boolean, includeProject = false, invokerSessionKey?: string): PiMcpConfig {
  const raw = buildSdkMcpServers(port, includeAdmin, "interactive", includeProject, invokerSessionKey)
  const mcpServers: Record<string, PiMcpServerEntry> = {}
  for (const [name, cfg] of Object.entries(raw)) {
    mcpServers[name] = normalizeServerEntry(name, cfg)
  }
  return { mcpServers }
}
