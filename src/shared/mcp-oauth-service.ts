/**
 * daemon 侧的 MCP OAuth 服务：授权流程（本机回环回调 + 系统浏览器）、退出授权、本地代理入口。
 * daemon 是唯一写 token 的进程；Electron / 会话只通过 HTTP 调用它或只读 oauth.json。
 */
import * as http from "node:http"
import {
  McpOAuthError,
  buildAuthorizeUrl,
  createMcpOAuthTokenProvider,
  createPkce,
  createState,
  deleteOAuthRecord,
  discoverAuthServer,
  exchangeAuthorizationCode,
  normalizeMcpUrl,
  probeMcpAuth,
  readOAuthRecord,
  readOrCreateProxyKey,
  registerClient,
  revokeRecord,
  saveOAuthRecord,
  type FetchLike,
  type McpOAuthErrorCode,
} from "./mcp-oauth.js"
import { createMcpOAuthProxy } from "./mcp-oauth-proxy.js"

const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000

export interface McpOAuthServiceDeps {
  /** harness-mcp 目录（oauth.json、代理密钥都放这里） */
  dir: string
  getServerConfig(name: string): { url: string; headers?: Record<string, string> } | undefined
  openUrl(url: string): Promise<void>
  fetch?: FetchLike
  now?: () => number
  loginTimeoutMs?: number
  /** 授权失败写进日志（远程排查时靠诊断包里的 app.log 看原因）；不传就不记 */
  log?: (level: "WARN", message: string) => void
}

export type McpLoginStatus =
  | { state: "idle" }
  | { state: "pending" }
  | { state: "done" }
  | { state: "error"; code: McpOAuthErrorCode; error: string }

export type McpLoginStart = { ok: true } | { ok: false; code: McpOAuthErrorCode; error: string }

export interface McpOAuthService {
  /** 会话连的代理入口（daemon HTTP 路由直接调） */
  handleProxy(req: http.IncomingMessage, res: http.ServerResponse, name: string): Promise<void>
  /** 做完探测 / 发现 / 注册、打开浏览器就返回；等回调和换 token 在后台，进度用 loginStatus 查 */
  startLogin(name: string): Promise<McpLoginStart>
  loginStatus(name: string): McpLoginStatus
  cancelLogin(name: string): boolean
  logout(name: string): Promise<{ revoked: boolean }>
}

interface Loopback {
  redirectUri: string
  callback: Promise<URLSearchParams>
  close(): void
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string))
}

function resultPage(title: string, detail: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>LK Harness</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">`
    + `<h3>${escapeHtml(title)}</h3><p>${escapeHtml(detail)}</p></body></html>`
}

/** 只监听 127.0.0.1 的随机端口，收到带 code / error 的回调就解决 callback */
async function listenLoopback(): Promise<Loopback> {
  let resolveCallback!: (p: URLSearchParams) => void
  const callback = new Promise<URLSearchParams>((r) => { resolveCallback = r })
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1")
    if (u.pathname !== "/callback" || (!u.searchParams.has("code") && !u.searchParams.has("error"))) {
      res.writeHead(404).end()
      return
    }
    const error = u.searchParams.get("error")
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
    res.end(error
      ? resultPage("授权没有完成", u.searchParams.get("error_description") ?? error)
      : resultPage("授权已提交", "可以关闭这个页面，回到 LK Harness 查看结果。"))
    resolveCallback(u.searchParams)
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const port = (server.address() as { port: number }).port
  return { redirectUri: `http://127.0.0.1:${port}/callback`, callback, close: () => { server.close(); server.closeAllConnections() } }
}

const sameIssuer = (a: string, b: string): boolean => a.replace(/\/+$/, "") === b.replace(/\/+$/, "")

function toFailure(e: unknown): { code: McpOAuthErrorCode; error: string } {
  if (e instanceof McpOAuthError) return { code: e.code, error: e.message }
  return { code: "NETWORK", error: e instanceof Error ? e.message : String(e) }
}

/**
 * 日志里的一行：带查询串的链接（授权链接里有 state / client_id / code_challenge）不落盘，换行压成一个空格。
 * 只认 ASCII 的链接字符：全角标点后面的「域名，原因」要留着
 */
export function mcpLoginFailureLogLine(name: string, failure: { code: McpOAuthErrorCode; error: string }): string {
  const text = failure.error.replace(/https?:\/\/[\x21-\x7e]*\?[\x21-\x7e]*/g, "<链接>").replace(/\s*\n\s*/g, " ")
  return `[MCP 授权] ${name} 授权失败（${failure.code}）：${text}`
}

export function createMcpOAuthService(deps: McpOAuthServiceDeps): McpOAuthService {
  const f = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const timeoutMs = deps.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS
  const key = readOrCreateProxyKey(deps.dir)
  const tokens = createMcpOAuthTokenProvider(deps.dir, { fetch: f, now })
  const proxy = createMcpOAuthProxy({ key, getServerConfig: deps.getServerConfig, tokens, fetch: f })

  interface Flow { status: McpLoginStatus; abort: AbortController }
  const flows = new Map<string, Flow>()

  const finishFlow = (flow: Flow, status: McpLoginStatus): void => {
    // 被同名的新流程顶掉后，旧流程的收尾不能改写新流程的状态
    if (flow.status.state === "pending") flow.status = status
  }

  /** 授权失败记一笔（用户主动取消不算失败） */
  const logFailure = (name: string, failure: { code: McpOAuthErrorCode; error: string }): void => {
    if (failure.code === "CANCELLED") return
    try { deps.log?.("WARN", mcpLoginFailureLogLine(name, failure)) } catch { /* 日志写不进去不影响授权 */ }
  }

  return {
    handleProxy: proxy,

    async startLogin(name) {
      const cfg = deps.getServerConfig(name)
      if (!cfg?.url) return { ok: false, code: "PROBE_FAILED", error: `${name} 不是 URL 型 MCP，不需要 OAuth 授权` }

      flows.get(name)?.abort.abort()
      const flow: Flow = { status: { state: "pending" }, abort: new AbortController() }
      flows.set(name, flow)

      let loopback: Loopback | undefined
      try {
        const probe = await probeMcpAuth(cfg.url, cfg.headers, f)
        if (!probe.authRequired) {
          throw new McpOAuthError("NOT_REQUIRED", probe.status >= 200 && probe.status < 300
            ? "该服务不需要授权（不带凭据也能连上）"
            : `该服务没有要求 OAuth 授权（HTTP ${probe.status}）`)
        }
        const as = await discoverAuthServer(cfg.url, probe.challenge, f)
        loopback = await listenLoopback()
        const client = await registerClient(as, loopback.redirectUri, f)
        const pkce = createPkce()
        const state = createState()
        const authorizeUrl = buildAuthorizeUrl({ as, clientId: client.clientId, redirectUri: loopback.redirectUri, state, challenge: pkce.challenge })
        // 探测 / 注册这几步要联网，期间用户可能已取消或又点了一次授权：别再弹浏览器
        if (flow.abort.signal.aborted) throw new McpOAuthError("CANCELLED", "已取消授权")
        try {
          await deps.openUrl(authorizeUrl)
        } catch {
          throw new McpOAuthError("NETWORK", `没能自动打开浏览器，请手动打开这个链接完成授权：${authorizeUrl}`)
        }

        const lb = loopback
        void (async () => {
          try {
            const params = await new Promise<URLSearchParams>((resolve, reject) => {
              const timer = setTimeout(() => reject(new McpOAuthError("TIMEOUT", `等待授权超过 ${Math.round(timeoutMs / 60_000)} 分钟，已放弃`)), timeoutMs)
              const onAbort = (): void => reject(new McpOAuthError("CANCELLED", "已取消授权"))
              if (flow.abort.signal.aborted) onAbort()
              flow.abort.signal.addEventListener("abort", onAbort, { once: true })
              lb.callback.then(resolve, reject).finally(() => {
                clearTimeout(timer)
                flow.abort.signal.removeEventListener("abort", onAbort)
              })
            })
            const denied = params.get("error")
            if (denied) throw new McpOAuthError("DENIED", `授权被拒绝：${params.get("error_description") ?? denied}`)
            if (params.get("state") !== state) throw new McpOAuthError("STATE_MISMATCH", "授权回调的 state 对不上，已拒绝（可能不是本次发起的授权）")
            const iss = params.get("iss")
            if (iss && !sameIssuer(iss, as.issuer)) throw new McpOAuthError("STATE_MISMATCH", "授权回调的签发方（iss）对不上，已拒绝")
            const code = params.get("code")
            if (!code) throw new McpOAuthError("TOKEN_FAILED", "授权回调里没有授权码")

            const issued = await exchangeAuthorizationCode({ as, client, code, redirectUri: lb.redirectUri, verifier: pkce.verifier }, f)
            if (flow.abort.signal.aborted) throw new McpOAuthError("CANCELLED", "已取消授权")
            const t = now()
            saveOAuthRecord(deps.dir, name, {
              serverUrl: normalizeMcpUrl(cfg.url),
              resource: as.resource,
              tokenEndpoint: as.tokenEndpoint,
              ...(as.revocationEndpoint ? { revocationEndpoint: as.revocationEndpoint } : {}),
              clientId: client.clientId,
              ...(client.clientSecret ? { clientSecret: client.clientSecret } : {}),
              ...(client.authMethod ? { authMethod: client.authMethod } : {}),
              tokens: issued,
              obtainedAt: t,
              authorizedAt: t,
            })
            finishFlow(flow, { state: "done" })
          } catch (e: unknown) {
            const failure = toFailure(e)
            finishFlow(flow, { state: "error", ...failure })
            logFailure(name, failure)
          } finally {
            lb.close()
          }
        })()
        return { ok: true }
      } catch (e: unknown) {
        loopback?.close()
        const failure = toFailure(e)
        finishFlow(flow, { state: "error", ...failure })
        logFailure(name, failure)
        return { ok: false, ...failure }
      }
    },

    loginStatus(name) {
      return flows.get(name)?.status ?? { state: "idle" }
    },

    cancelLogin(name) {
      const flow = flows.get(name)
      if (!flow || flow.status.state !== "pending") return false
      flow.abort.abort()
      return true
    },

    async logout(name) {
      flows.get(name)?.abort.abort()
      const rec = readOAuthRecord(deps.dir, name)
      if (!rec) return { revoked: false }
      const revoked = await revokeRecord(rec, f)
      deleteOAuthRecord(deps.dir, name)
      return { revoked }
    },
  }
}
