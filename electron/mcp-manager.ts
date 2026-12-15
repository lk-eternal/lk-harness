import { spawn } from "node:child_process"
import { quoteArg } from "./agent-env"
import { readLockFile, httpPost } from "./daemon-client"
import { concatUtf8 } from "../src/shared/utf8-stream.js"
import {
  listHarnessMcpServers,
  listHarnessMcpOAuthStates,
  routeOAuthMcpThroughProxy,
  saveHarnessMcpServer,
  deleteHarnessMcpServer,
  setHarnessMcpServerEnabled,
  CLAW_MCP_KEY,
  ADMIN_MCP_KEY,
} from "../src/shared/harness-mcp-store.js"
import type { McpOAuthState } from "../src/shared/mcp-oauth.js"

export interface McpServerEntry {
  name: string
  type: "command" | "url"
  command?: string
  args?: string[]
  url?: string
  env?: Record<string, string>
  source: "harness"
  /** 已完成 OAuth 授权且可用（= authState === "authorized"） */
  authenticated?: boolean
  /** OAuth 授权状态：none 没授权过 / authorized 可用 / expired 授权失效需要重新授权 */
  authState?: McpOAuthState
  rawConfig?: Record<string, unknown>
  enabled?: boolean
}

export interface McpToolInfo {
  name: string
  description?: string
  params?: { name: string; type?: string; description?: string; required?: boolean }[]
}

export interface McpToolsResult {
  ok: boolean
  tools: McpToolInfo[]
  error?: string
  /** 服务器要求 OAuth 授权（401）：设置页据此显示「授权」入口 */
  authRequired?: boolean
}

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g

interface McpListCache { enabled: Record<string, boolean>; status: Record<string, string>; ts: number }
let mcpListCache: McpListCache | null = null
const mcpToolsCache = new Map<string, Omit<McpToolsResult, "ok">>()

function buildEntry(name: string, raw: Record<string, unknown>, authState: McpOAuthState = "none"): McpServerEntry {
  const type: "command" | "url" = raw.url ? "url" : "command"
  return {
    name,
    type,
    command: raw.command as string | undefined,
    args: raw.args as string[] | undefined,
    url: raw.url as string | undefined,
    env: raw.env as Record<string, string> | undefined,
    source: "harness",
    authenticated: authState === "authorized",
    authState,
    rawConfig: raw,
    enabled: raw.disabled !== true,
  }
}

function fetchMcpListFromStore(): McpListCache {
  const enabled: Record<string, boolean> = {}
  const status: Record<string, string> = {}
  for (const s of getMcpServerList()) {
    const on = s.enabled !== false
    enabled[s.name] = on
    status[s.name] = on ? "ready" : "disabled"
  }
  return { enabled, status, ts: Date.now() }
}

async function fetchMcpList(_force = false): Promise<McpListCache> {
  const result = fetchMcpListFromStore()
  mcpListCache = result
  return result
}

export async function getMcpEnabledMap(force = false): Promise<Record<string, boolean>> {
  if (force) invalidateMcpEnabledCache()
  return (await fetchMcpList(force)).enabled
}

export async function getMcpStatusMap(force = false): Promise<Record<string, string>> {
  if (force) invalidateMcpEnabledCache()
  return (await fetchMcpList(force)).status
}

export function invalidateMcpEnabledCache(): void {
  mcpListCache = null
  mcpToolsCache.clear()
}

export function warmupMcpCache(): void {
  void fetchMcpList(false).catch(() => { /* ignore */ })
}

export async function toggleMcpServer(serverName: string, enabled: boolean): Promise<{ ok: boolean; output: string }> {
  if ([CLAW_MCP_KEY, ADMIN_MCP_KEY].includes(serverName)) {
    return { ok: false, output: `${serverName} 为内置 MCP，不可切换` }
  }
  const ok = setHarnessMcpServerEnabled(serverName, enabled)
  if (ok) invalidateMcpEnabledCache()
  return ok
    ? { ok: true, output: `${serverName} ${enabled ? "enabled" : "disabled"}` }
    : { ok: false, output: `${serverName} 不存在` }
}

export function getMcpServerList(): McpServerEntry[] {
  const authStates = listHarnessMcpOAuthStates()
  return listHarnessMcpServers().map((s) => buildEntry(s.name, s.config, authStates[s.name]))
}

export function saveMcpServer(name: string, config: Record<string, unknown>): { ok: boolean; error?: string } {
  const ok = saveHarnessMcpServer(name, config)
  if (ok) invalidateMcpEnabledCache()
  return ok ? { ok: true } : { ok: false, error: "写入失败或为保留名称" }
}

export function deleteMcpServer(name: string): { ok: boolean; error?: string } {
  const ok = deleteHarnessMcpServer(name)
  if (ok) invalidateMcpEnabledCache()
  return ok ? { ok: true } : { ok: false, error: `${name} 不存在` }
}

/** 授权最长等多久：和 daemon 里等浏览器回调的上限一致，再留一点余量 */
const MCP_LOGIN_POLL_LIMIT_MS = 11 * 60 * 1000
const MCP_LOGIN_POLL_INTERVAL_MS = 1000

function daemonOAuthUrl(action: string): string | null {
  const port = readLockFile()?.port
  return port ? `http://127.0.0.1:${port}/api/mcp-oauth/${action}` : null
}

/**
 * OAuth 授权：daemon 探测 → 发现授权服务器 → 注册客户端 → 打开系统浏览器，
 * 用户在浏览器里点同意后由 daemon 的本机回调收到授权码换 token；这里轮询进度直到出结果。
 */
export async function loginMcpServer(serverName: string): Promise<{ ok: boolean; output: string }> {
  const startUrl = daemonOAuthUrl("login")
  if (!startUrl) return { ok: false, output: "守护进程未运行，无法授权" }
  try {
    const started = await httpPost(startUrl, { name: serverName }, 60_000) as { ok?: boolean; error?: string } | null
    if (!started?.ok) return { ok: false, output: started?.error ?? "无法开始授权" }

    const statusUrl = daemonOAuthUrl("login-status")
    const deadline = Date.now() + MCP_LOGIN_POLL_LIMIT_MS
    while (statusUrl && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, MCP_LOGIN_POLL_INTERVAL_MS))
      const s = await httpPost(statusUrl, { name: serverName }, 5000) as { state?: string; error?: string } | null
      if (s?.state === "done") {
        invalidateMcpEnabledCache()
        return { ok: true, output: "授权成功" }
      }
      if (s?.state === "error") return { ok: false, output: s.error ?? "授权失败" }
      if (s?.state === "idle") return { ok: false, output: "授权流程已中断" }
    }
    return { ok: false, output: "等待授权超时" }
  } catch (e: unknown) {
    return { ok: false, output: `授权失败：${e instanceof Error ? e.message : String(e)}` }
  }
}

export async function cancelMcpLogin(serverName: string): Promise<{ ok: boolean }> {
  const url = daemonOAuthUrl("login-cancel")
  if (!url) return { ok: false }
  try {
    const r = await httpPost(url, { name: serverName }, 5000) as { ok?: boolean } | null
    return { ok: r?.ok === true }
  } catch { return { ok: false } }
}

/** 退出授权：daemon 撤销服务器端的 token（尽力）并删掉本地记录 */
export async function logoutMcpServer(serverName: string): Promise<{ ok: boolean; output: string }> {
  const url = daemonOAuthUrl("logout")
  if (!url) return { ok: false, output: "守护进程未运行，无法退出授权" }
  try {
    await httpPost(url, { name: serverName }, 20_000)
    invalidateMcpEnabledCache()
    return { ok: true, output: "已退出授权" }
  } catch (e: unknown) {
    return { ok: false, output: `退出授权失败：${e instanceof Error ? e.message : String(e)}` }
  }
}

function extractParams(schema: any): McpToolInfo["params"] {
  if (!schema?.properties) return undefined
  const required = new Set<string>(schema.required ?? [])
  return Object.entries(schema.properties).map(([k, v]: [string, any]) => ({
    name: k,
    type: v.type,
    description: v.description,
    required: required.has(k),
  }))
}

function queryToolsViaProtocol(cmd: string, args: string[], envOverride?: Record<string, string>): Promise<{ ok: boolean; tools: McpToolInfo[]; error?: string }> {
  return new Promise((resolve) => {
    const env: Record<string, string> = { ...process.env as Record<string, string>, ...(envOverride ?? {}) }
    if (!env.PATH && env.Path) env.PATH = env.Path

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(quoteArg(cmd), args.map(quoteArg), { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell: true })
    } catch (e: any) {
      resolve({ ok: false, tools: [], error: `启动失败: ${e.message}` })
      return
    }

    let stdout = ""
    let phase: "init" | "list" | "done" = "init"
    const timeout = setTimeout(() => {
      try { child.kill() } catch { /* */ }
      resolve({ ok: false, tools: [], error: "查询超时" })
    }, 15_000)

    const finish = (result: { ok: boolean; tools: McpToolInfo[]; error?: string }) => {
      if (phase === "done") return
      phase = "done"
      clearTimeout(timeout)
      try { child.kill() } catch { /* */ }
      resolve(result)
    }

    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString()
      for (const raw of stdout.split("\n")) {
        const line = raw.trim()
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          if (msg.id === 1 && msg.result && phase === "init") {
            phase = "list"
            child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n")
          }
          if (msg.id === 2 && msg.result?.tools) {
            const tools: McpToolInfo[] = (msg.result.tools as any[]).map((t: any) => ({ name: t.name, description: t.description, params: extractParams(t.inputSchema) }))
            finish({ ok: true, tools })
          }
        } catch { /* not json */ }
      }
    })

    child.on("error", (err) => finish({ ok: false, tools: [], error: `启动失败: ${err.message}` }))
    child.on("close", () => finish(phase === "init" ? { ok: false, tools: [], error: "进程退出，未获取到工具" } : { ok: true, tools: [] }))

    child.stdin?.write(JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "lk-harness", version: "1.0.0" } },
    }) + "\n")
  })
}

async function queryToolsViaHttp(url: string, headers?: Record<string, string>): Promise<McpToolsResult> {
  const rpc = (id: number, method: string, params: object = {}) => JSON.stringify({ jsonrpc: "2.0", id, method, params })
  const post = (body: string): Promise<{ status: number; json: any }> => new Promise((resolve, reject) => {
    const u = new URL(url)
    const mod = u.protocol === "https:" ? require("node:https") : require("node:http")
    const req = mod.request(u, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(headers ?? {}) },
      timeout: 10_000,
    }, (res: any) => {
      let data = ""
      const chunks: Buffer[] = []
      res.on("data", (chunk: Buffer) => { chunks.push(chunk) })
      res.on("end", () => {
        data = concatUtf8(chunks)
        const status: number = res.statusCode ?? 0
        try {
          if (res.headers["content-type"]?.includes("text/event-stream")) {
            for (const line of data.split("\n")) {
              if (line.startsWith("data:")) {
                const parsed = JSON.parse(line.slice(5).trim())
                if (parsed.id !== undefined) { resolve({ status, json: parsed }); return }
              }
            }
          }
          resolve({ status, json: JSON.parse(data) })
        } catch { resolve({ status, json: null }) }
      })
    })
    req.on("error", reject)
    req.on("timeout", () => { req.destroy(); reject(new Error("timeout")) })
    req.write(body)
    req.end()
  })

  try {
    const init = await post(rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "lk-harness", version: "1.0.0" } }))
    // 401 是「要授权」而不是「初始化失败」：设置页据此给出授权入口
    if (init.status === 401) return { ok: false, tools: [], authRequired: true, error: "该服务需要授权（HTTP 401）" }
    if (!init.json?.result) return { ok: false, tools: [], error: init.status >= 400 ? `initialize 失败（HTTP ${init.status}）` : "initialize 失败" }
    const list = await post(rpc(2, "tools/list"))
    if (list.status === 401) return { ok: false, tools: [], authRequired: true, error: "该服务需要授权（HTTP 401）" }
    if (!list.json?.result?.tools) return { ok: false, tools: [], error: "tools/list 无结果" }
    const tools: McpToolInfo[] = (list.json.result.tools as any[]).map((t: any) => ({ name: t.name, description: t.description, params: extractParams(t.inputSchema) }))
    return { ok: true, tools }
  } catch (e: any) {
    return { ok: false, tools: [], error: e?.message ?? "HTTP 请求失败" }
  }
}

/** 授权失效 / 需要授权时给设置页看的说明 */
function authRequiredMessage(expired: boolean): string {
  return expired ? "授权已失效，请点击上方「重新授权」" : "该服务需要授权，请点击上方「授权」登录"
}

export async function getMcpServerTools(serverName: string, force = false): Promise<McpToolsResult> {
  if (!force) {
    const cached = mcpToolsCache.get(serverName)
    if (cached) return { ...cached, ok: !cached.error }
  }

  const server = getMcpServerList().find((s) => s.name === serverName)
  if (!server) return { ok: false, tools: [], error: "MCP 服务器未找到" }

  let result: McpToolsResult = { ok: false, tools: [], error: "无法连接 MCP 服务器" }

  if (server.type === "url" && server.url) {
    let url = server.url
    let headers = server.rawConfig?.headers as Record<string, string> | undefined
    if (server.authState === "authorized") {
      // 已授权的走 daemon 上的本地代理（它补 token、负责刷新），和会话用的是同一条路
      const port = readLockFile()?.port ?? null
      const routed = routeOAuthMcpThroughProxy(port, { [serverName]: server.rawConfig ?? {} })[serverName]
      if (!port || typeof routed?.url !== "string") {
        return { ok: false, tools: [], error: "守护进程未运行，查询不了已授权 MCP 的工具" }
      }
      url = routed.url
      headers = routed.headers as Record<string, string>
    }
    result = await queryToolsViaHttp(url, headers)
    if (result.authRequired) {
      // 代理刚发现授权失效时，记录已被标成 expired：以最新状态为准
      const expired = server.authState === "expired" || getMcpServerList().find((s) => s.name === serverName)?.authState === "expired"
      result = { ...result, error: authRequiredMessage(expired) }
      mcpToolsCache.set(serverName, { tools: [], error: result.error, authRequired: true })
      return result
    }
    if (result.ok && result.tools.length > 0) {
      mcpToolsCache.set(serverName, { tools: result.tools })
      return result
    }
  }

  if (server.type === "command" && server.command) {
    result = await queryToolsViaProtocol(server.command, server.args ?? [], server.env)
    if (result.ok && result.tools.length > 0) {
      mcpToolsCache.set(serverName, { tools: result.tools })
      return result
    }
  }

  result = { ok: false, tools: [], error: result?.error ?? "无法连接 MCP 服务器" }
  mcpToolsCache.set(serverName, { tools: result.tools, error: result.error })
  return result
}
