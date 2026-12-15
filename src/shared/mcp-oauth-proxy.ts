/**
 * 已授权 URL MCP 的本地反向代理：会话（SDK / pi）连 daemon 上的 `/mcp-oauth/<名字>`，
 * 这里给每个请求补上新鲜的 `Authorization: Bearer`，再原样转给真正的 MCP 服务器。
 *
 * token 的保管和刷新只发生在这里（见 mcp-oauth.ts 的 token 提供者），会话自己不知道有 OAuth，
 * 所以会话跑多久都不会因为 access token 到期（通常 1 小时）而断。
 */
import * as crypto from "node:crypto"
import type * as http from "node:http"
import { Readable } from "node:stream"
import type { ReadableStream as WebReadableStream } from "node:stream/web"
import { MCP_OAUTH_KEY_HEADER, McpOAuthError, type FetchLike, type McpOAuthTokenProvider } from "./mcp-oauth.js"

/** MCP 请求体很小（工具参数）；超过这个就不是正常调用 */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024
const FORWARD_REQUEST_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"]
/** fetch 已经解了压、重算了长度；cookie 和上游的授权挑战不该透给会话 */
const DROP_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie", "www-authenticate"])

export interface McpOAuthProxyDeps {
  /** 本机密钥，请求必须带在 MCP_OAUTH_KEY_HEADER 里 */
  key: string
  getServerConfig(name: string): { url: string; headers?: Record<string, string> } | undefined
  tokens: McpOAuthTokenProvider
  fetch?: FetchLike
}

function sendJson(res: http.ServerResponse, status: number, body: object): void {
  if (res.headersSent) { res.end(); return }
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(JSON.stringify(body))
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

class BodyTooLarge extends Error {}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buf = chunk as Buffer
    size += buf.length
    if (size > MAX_REQUEST_BYTES) throw new BodyTooLarge()
    chunks.push(buf)
  }
  return Buffer.concat(chunks)
}

function replyAuthError(res: http.ServerResponse, e: unknown): void {
  if (e instanceof McpOAuthError && (e.code === "REAUTH" || e.code === "NO_RECORD")) {
    sendJson(res, 401, { error: "mcp_oauth_reauth_required", error_description: "该 MCP 的授权已失效，请在 LK Harness 的 MCP 设置里重新授权" })
    return
  }
  sendJson(res, 502, { error: "mcp_oauth_refresh_failed", error_description: e instanceof Error ? e.message : String(e) })
}

export function createMcpOAuthProxy(deps: McpOAuthProxyDeps): (req: http.IncomingMessage, res: http.ServerResponse, name: string) => Promise<void> {
  const f = deps.fetch ?? fetch

  return async (req, res, name) => {
    const given = req.headers[MCP_OAUTH_KEY_HEADER]
    if (typeof given !== "string" || !safeEqual(given, deps.key)) {
      sendJson(res, 403, { error: "forbidden" })
      return
    }
    const method = req.method ?? "GET"
    if (method !== "GET" && method !== "POST" && method !== "DELETE") {
      sendJson(res, 405, { error: "method_not_allowed" })
      return
    }
    const cfg = deps.getServerConfig(name)
    if (!cfg?.url) {
      sendJson(res, 404, { error: "unknown_server", error_description: `${name} 不是已配置的 URL 型 MCP` })
      return
    }

    let body: Buffer | undefined
    if (method === "POST") {
      try { body = await readBody(req) } catch (e: unknown) {
        sendJson(res, e instanceof BodyTooLarge ? 413 : 400, { error: e instanceof BodyTooLarge ? "payload_too_large" : "bad_request" })
        return
      }
    }

    // 会话断开（取消、结束）时掐掉上游，别让长连接（SSE）留着
    const abort = new AbortController()
    res.on("close", () => { if (!res.writableFinished) abort.abort() })

    const send = (token: string): Promise<Response> => {
      // 用户配的静态 Authorization 让位给 OAuth token（大小写不同的同名头会被 fetch 合并成一个，必须先剔掉）
      const headers: Record<string, string> = {}
      for (const [k, v] of Object.entries(cfg.headers ?? {})) if (k.toLowerCase() !== "authorization") headers[k] = v
      for (const h of FORWARD_REQUEST_HEADERS) {
        const v = req.headers[h]
        if (typeof v === "string") headers[h] = v
      }
      headers.authorization = `Bearer ${token}`
      return f(cfg.url, { method, headers, body: body ? new Uint8Array(body) : undefined, redirect: "manual", signal: abort.signal })
    }

    let token: string
    try {
      token = await deps.tokens.getAccessToken(name)
    } catch (e: unknown) {
      replyAuthError(res, e)
      return
    }

    let up: Response
    try {
      up = await send(token)
      if (up.status === 401) {
        // token 在服务器那边已经不认（被撤销 / 时钟偏差）：强制刷新后重试一次
        await up.body?.cancel().catch(() => {})
        try {
          token = await deps.tokens.getAccessToken(name, { rejectedToken: token })
        } catch (e: unknown) {
          replyAuthError(res, e)
          return
        }
        up = await send(token)
      }
    } catch (e: unknown) {
      if (abort.signal.aborted) { res.end(); return }
      sendJson(res, 502, { error: "upstream_unreachable", error_description: e instanceof Error ? e.message : String(e) })
      return
    }

    const headers: Record<string, string> = {}
    up.headers.forEach((v, k) => { if (!DROP_RESPONSE_HEADERS.has(k)) headers[k] = v })
    res.writeHead(up.status, headers)
    if (!up.body) { res.end(); return }
    // 先把响应头发出去：SSE 流可能很久才有第一条数据
    res.flushHeaders()
    const stream = Readable.fromWeb(up.body as unknown as WebReadableStream)
    stream.on("error", () => { res.destroy() })
    stream.pipe(res)
  }
}
