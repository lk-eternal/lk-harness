/**
 * URL 型 MCP 的 OAuth 授权（MCP 授权规范：RFC 9728 受保护资源元数据、RFC 8414 授权服务器元数据、
 * RFC 7591 动态注册、PKCE S256、RFC 8707 resource 参数）。
 *
 * 为什么自己做而不用 SDK 自带的：SDK 的 token 按「工作区」各存一份、进程内缓存整文件、保存时整体覆盖，
 * 而且授权服务器会轮换 refresh token（每次刷新旧的作废），多处各刷各的会互相作废。
 * 这里 token 只有 daemon 一个保管者、一个刷新者；会话通过 daemon 上的本地代理（mcp-oauth-proxy）拿到新鲜 token。
 *
 * 本文件只放协议、存储和 token 刷新，不碰进程/HTTP 服务；fetch 和时钟都可注入，方便测试。
 */
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as path from "node:path"
import { readJsonFile, writeJsonAtomic } from "./atomic-json.js"

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export const MCP_OAUTH_PROXY_PREFIX = "/mcp-oauth/"
/** 会话连本地代理时带的密钥头：浏览器网页没法跨站带自定义头，别的网页就借不到你的授权 */
export const MCP_OAUTH_KEY_HEADER = "x-lk-mcp-oauth-key"

const STORE_FILE = "oauth.json"
const KEY_FILE = "oauth-proxy.key"
const REQUEST_TIMEOUT_MS = 15_000
/** access token 离过期不到这么久就先刷新，免得请求发出去的路上过期 */
const REFRESH_SKEW_MS = 120_000

export type McpOAuthErrorCode =
  | "NOT_REQUIRED"
  | "PROBE_FAILED"
  | "DISCOVERY_FAILED"
  | "NO_DCR"
  | "NO_PKCE"
  | "REGISTER_FAILED"
  | "DENIED"
  | "STATE_MISMATCH"
  | "TIMEOUT"
  | "CANCELLED"
  | "TOKEN_FAILED"
  | "REAUTH"
  | "NO_RECORD"
  | "NETWORK"

export class McpOAuthError extends Error {
  readonly code: McpOAuthErrorCode
  constructor(code: McpOAuthErrorCode, message: string) {
    super(message)
    this.name = "McpOAuthError"
    this.code = code
  }
}

export interface OAuthTokens {
  access_token: string
  refresh_token?: string
  token_type?: string
  /** 相对取得时间的有效秒数，配合 McpOAuthRecord.obtainedAt 算绝对过期时间 */
  expires_in?: number
  scope?: string
}

export interface McpOAuthRecord {
  /** 授权时的 MCP 地址（规范化）；配置里改了地址就不再算已授权 */
  serverUrl: string
  /** RFC 8707 resource 参数值 */
  resource: string
  tokenEndpoint: string
  revocationEndpoint?: string
  clientId: string
  clientSecret?: string
  authMethod?: "none" | "client_secret_post" | "client_secret_basic"
  tokens: OAuthTokens
  /** tokens 取得（或最近一次刷新）的时间，毫秒 */
  obtainedAt: number
  authorizedAt: number
  /** 刷新被授权服务器拒绝（refresh token 过期/被撤销）：只能重新授权 */
  needsReauth?: boolean
}

interface OAuthStoreFile { servers: Record<string, McpOAuthRecord> }

/** none：没授权过 / 地址已改；authorized：可用；expired：授权失效，需要重新授权 */
export type McpOAuthState = "none" | "authorized" | "expired"

// ── 存储（harness-mcp/oauth.json；只有 daemon 写，其余进程只读） ───────────

export function oauthStorePath(dir: string): string {
  return path.join(dir, STORE_FILE)
}

function readStoreFile(dir: string): OAuthStoreFile {
  const raw = readJsonFile<Partial<OAuthStoreFile>>(oauthStorePath(dir), { servers: {} })
  return { servers: raw && typeof raw.servers === "object" && raw.servers ? raw.servers : {} }
}

/** 只读场景用：文件损坏等一律当没有，绝不抛错 */
export function readOAuthRecords(dir: string): Record<string, McpOAuthRecord> {
  try { return readStoreFile(dir).servers } catch { return {} }
}

export function readOAuthRecord(dir: string, name: string): McpOAuthRecord | undefined {
  return readOAuthRecords(dir)[name]
}

export function saveOAuthRecord(dir: string, name: string, record: McpOAuthRecord): void {
  const store = readStoreFile(dir)
  store.servers[name] = record
  writeJsonAtomic(oauthStorePath(dir), store)
}

export function deleteOAuthRecord(dir: string, name: string): boolean {
  let store: OAuthStoreFile
  try { store = readStoreFile(dir) } catch { return false }
  if (!(name in store.servers)) return false
  delete store.servers[name]
  writeJsonAtomic(oauthStorePath(dir), store)
  return true
}

export function normalizeMcpUrl(url: string): string {
  try {
    const u = new URL(url)
    u.hash = ""
    return u.toString()
  } catch {
    return url.trim()
  }
}

export function oauthStateOf(record: McpOAuthRecord | undefined, serverUrl: string | undefined): McpOAuthState {
  if (!record || !serverUrl) return "none"
  if (record.serverUrl !== normalizeMcpUrl(serverUrl)) return "none"
  return record.needsReauth ? "expired" : "authorized"
}

/** 本机代理密钥：daemon 启动时生成，之后 Electron 拼会话配置时读同一份 */
export function readOrCreateProxyKey(dir: string): string {
  const file = path.join(dir, KEY_FILE)
  const read = (): string => { try { return fs.readFileSync(file, "utf-8").trim() } catch { return "" } }
  const existing = read()
  if (existing.length >= 32) return existing
  fs.mkdirSync(dir, { recursive: true })
  const key = crypto.randomBytes(24).toString("hex")
  try {
    fs.writeFileSync(file, key, { flag: "wx", mode: 0o600 })
    return key
  } catch {
    // 别的进程刚好抢先建了：用它的，不要两边各一把
    const raced = read()
    if (raced.length >= 32) return raced
    fs.writeFileSync(file, key, { mode: 0o600 })
    return key
  }
}

// ── 发现 ───────────────────────────────────────────────────────

export interface BearerChallenge {
  resourceMetadata?: string
  scope?: string
  error?: string
}

/** 解析 401 的 WWW-Authenticate: Bearer resource_metadata="…", scope="…" */
export function parseBearerChallenge(header: string | null | undefined): BearerChallenge {
  const out: BearerChallenge = {}
  if (!header) return out
  for (const m of header.matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) {
    const [, k, v] = m
    if (k === "resource_metadata") out.resourceMetadata = v
    else if (k === "scope") out.scope = v
    else if (k === "error") out.error = v
  }
  return out
}

export interface AuthServerInfo {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  registrationEndpoint?: string
  revocationEndpoint?: string
  /** 要申请的 scope（空格分隔）；没有声明就不带 */
  scope?: string
  /** RFC 8707 resource 参数 */
  resource: string
}

type Json = Record<string, unknown>

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined)
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : undefined)

function isSafeEndpoint(u: string): boolean {
  try {
    const url = new URL(u)
    if (url.protocol === "https:") return true
    return url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]")
  } catch { return false }
}

// ── 连不上时怎么说 ─────────────────────────────────────────────

/**
 * 应用后台（daemon）的请求只走「设置 → 网络」里填的代理，不会用系统代理：
 * 浏览器走系统代理 / VPN 能打开，不代表这里能连上。这是授权时报 fetch failed 最常见的原因。
 */
export const NETWORK_HINT = "应用后台只走「设置 → 网络」里填的代理，不会用系统代理（浏览器能打开，不代表应用能连上）；没填代理就是直连，填了请确认代理可用。"
export const CERT_HINT = "HTTPS 证书校验没通过，通常是网络上的代理、公司网关或安全软件拦截了 HTTPS；请换个网络，或检查「设置 → 网络」里的代理。"

const FETCH_CODE_TEXT: Record<string, string> = {
  ETIMEDOUT: "连接超时",
  UND_ERR_CONNECT_TIMEOUT: "连接超时",
  UND_ERR_HEADERS_TIMEOUT: "等响应超时",
  UND_ERR_BODY_TIMEOUT: "读响应超时",
  UND_ERR_SOCKET: "连接被对方关闭",
  ECONNRESET: "连接被重置",
  ECONNREFUSED: "连接被拒绝",
  ENOTFOUND: "域名解析失败",
  EAI_AGAIN: "域名解析失败",
  EHOSTUNREACH: "主机不可达",
  ENETUNREACH: "网络不可达",
}
const CERT_CODE_RE = /^(?:UNABLE_TO_|SELF_SIGNED|DEPTH_ZERO|CERT_|ERR_TLS_CERT|ERR_SSL|HOSTNAME_MISMATCH)/

/** 错误链上的所有 code（undici 的 `TypeError: fetch failed` 把真正的原因放在 cause 里，多地址连接失败时还套一层 AggregateError） */
function collectErrorCodes(e: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 3 || typeof e !== "object" || e === null) return out
  const o = e as { code?: unknown; cause?: unknown; errors?: unknown }
  if (typeof o.code === "string") out.push(o.code)
  collectErrorCodes(o.cause, out, depth + 1)
  if (Array.isArray(o.errors)) for (const x of o.errors) collectErrorCodes(x, out, depth + 1)
  return out
}

/** 最里面一层有话可说的 message（跳过 undici 那句没信息量的 "fetch failed"） */
function innermostMessage(e: unknown, depth = 0): string {
  if (depth > 3 || typeof e !== "object" || e === null) return ""
  const o = e as { message?: unknown; cause?: unknown }
  const inner = innermostMessage(o.cause, depth + 1)
  if (inner) return inner
  const msg = typeof o.message === "string" ? o.message.trim() : ""
  return msg && msg !== "fetch failed" ? msg : ""
}

/** fetch 抛出的错误是怎么回事：给人看的原因（带 code，方便对照排查）+ 是不是证书问题 */
export function describeFetchError(e: unknown): { reason: string; cert: boolean } {
  const codes = collectErrorCodes(e)
  const certCode = codes.find((c) => CERT_CODE_RE.test(c))
  if (certCode) return { reason: `证书校验失败 ${certCode}`, cert: true }
  for (const code of codes) {
    const text = FETCH_CODE_TEXT[code]
    if (text) return { reason: `${text} ${code}`, cert: false }
  }
  const name = typeof e === "object" && e !== null ? (e as { name?: unknown }).name : undefined
  if (name === "TimeoutError" || name === "AbortError") return { reason: `超过 ${REQUEST_TIMEOUT_MS / 1000} 秒没有响应`, cert: false }
  const detail = innermostMessage(e) || (e instanceof Error ? e.message : String(e))
  return { reason: codes.length ? `${detail} ${codes[0]}` : detail, cert: false }
}

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return url }
}

/** 「（域名，原因）」：说清是连哪个域名、因为什么连不上 */
function whereAndWhy(url: string, e: unknown): string {
  return `${hostOf(url)}，${describeFetchError(e).reason}`
}

/** 在「某某失败（域名，原因）」后面补上该怎么办：证书问题和别的网络问题的建议不一样 */
function withNetworkHint(summary: string, e: unknown): string {
  return `${summary}。\n${describeFetchError(e).cert ? CERT_HINT : NETWORK_HINT}`
}

async function getJson(f: FetchLike, url: string, onNetworkError?: (e: unknown) => void): Promise<Json | undefined> {
  try {
    const res = await f(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    if (res.status !== 200) { await res.body?.cancel().catch(() => {}); return undefined }
    const body: unknown = await res.json().catch(() => undefined)
    return isObj(body) ? body : undefined
  } catch (e: unknown) {
    onNetworkError?.(e)
    return undefined
  }
}

export interface ProbeResult {
  /** 未带凭据时服务器返回 401 */
  authRequired: boolean
  status: number
  challenge: BearerChallenge
}

/** 不带凭据发一次 initialize，看服务器要不要授权（401 + WWW-Authenticate） */
export async function probeMcpAuth(url: string, headers: Record<string, string> | undefined, f: FetchLike = fetch): Promise<ProbeResult> {
  const clean: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() !== "authorization") clean[k] = v
  let res: Response
  try {
    res = await f(url, {
      method: "POST",
      headers: { ...clean, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "lk-harness", version: "1.0.0" } },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (e: unknown) {
    throw new McpOAuthError("PROBE_FAILED", withNetworkHint(`连不上该 MCP 服务（${whereAndWhy(url, e)}）`, e))
  }
  const challenge = parseBearerChallenge(res.headers.get("www-authenticate"))
  await res.body?.cancel().catch(() => {})
  return { authRequired: res.status === 401, status: res.status, challenge }
}

function pickScope(base: string[] | undefined, authServerScopes: string[] | undefined): string | undefined {
  const scopes = [...(base ?? [])]
  // 要拿到 refresh token 才能长期免登录：授权服务器声明支持就带上
  if (authServerScopes?.includes("offline_access") && !scopes.includes("offline_access")) scopes.push("offline_access")
  return scopes.length ? scopes.join(" ") : undefined
}

export async function discoverAuthServer(mcpUrl: string, challenge: BearerChallenge, f: FetchLike = fetch): Promise<AuthServerInfo> {
  const mcp = new URL(mcpUrl)
  const prmCandidates = challenge.resourceMetadata
    ? [challenge.resourceMetadata]
    : [
      ...(mcp.pathname !== "/" ? [`${mcp.origin}/.well-known/oauth-protected-resource${mcp.pathname.replace(/\/$/, "")}`] : []),
      `${mcp.origin}/.well-known/oauth-protected-resource`,
    ]
  let prm: Json | undefined
  for (const u of prmCandidates) {
    if (!isSafeEndpoint(u)) continue
    prm = await getJson(f, u)
    if (prm) break
  }

  const issuerRaw = str(strList(prm?.authorization_servers)?.[0]) ?? mcp.origin
  const issuer = new URL(issuerRaw)
  const issuerPath = issuer.pathname.replace(/\/$/, "")
  const asCandidates = [
    `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`,
    `${issuer.origin}/.well-known/openid-configuration${issuerPath}`,
    ...(issuerPath ? [`${issuer.origin}${issuerPath}/.well-known/openid-configuration`] : []),
    // 规范早期版本：授权服务器元数据挂在 MCP 服务器自己的域名下
    `${mcp.origin}/.well-known/oauth-authorization-server`,
  ]
  let meta: Json | undefined
  // 记下连不上（而不是 404 之类）的那几次：全都没找到时，要分得清是「服务器没有」还是「网络不通」
  const unreachable: { url: string; error: unknown }[] = []
  for (const u of asCandidates) {
    if (!isSafeEndpoint(u)) continue
    meta = await getJson(f, u, (error) => unreachable.push({ url: u, error }))
    if (meta && str(meta.authorization_endpoint) && str(meta.token_endpoint)) break
    meta = undefined
  }
  if (!meta) {
    const first = unreachable[0]
    throw new McpOAuthError("DISCOVERY_FAILED", first
      ? withNetworkHint(`没能找到授权服务器的元数据（${issuer.origin}；${whereAndWhy(first.url, first.error)}）`, first.error)
      : `没能找到授权服务器的元数据（${issuer.origin}）`)
  }

  const authorizationEndpoint = str(meta.authorization_endpoint)!
  const tokenEndpoint = str(meta.token_endpoint)!
  if (!isSafeEndpoint(authorizationEndpoint) || !isSafeEndpoint(tokenEndpoint)) {
    throw new McpOAuthError("DISCOVERY_FAILED", "授权服务器的端点不是 https，已拒绝")
  }
  const methods = strList(meta.code_challenge_methods_supported)
  if (methods && !methods.includes("S256")) throw new McpOAuthError("NO_PKCE", "授权服务器不支持 PKCE（S256），无法安全授权")

  const registrationEndpoint = str(meta.registration_endpoint)
  const revocationEndpoint = str(meta.revocation_endpoint)
  return {
    issuer: str(meta.issuer) ?? issuer.origin,
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint && isSafeEndpoint(registrationEndpoint) ? { registrationEndpoint } : {}),
    ...(revocationEndpoint && isSafeEndpoint(revocationEndpoint) ? { revocationEndpoint } : {}),
    scope: pickScope(challenge.scope ? challenge.scope.split(/\s+/).filter(Boolean) : strList(prm?.scopes_supported), strList(meta.scopes_supported)),
    resource: str(prm?.resource) ?? normalizeMcpUrl(mcpUrl),
  }
}

// ── 动态注册 + 授权链接 + PKCE ──────────────────────────────────

export interface RegisteredClient {
  clientId: string
  clientSecret?: string
  authMethod?: McpOAuthRecord["authMethod"]
}

export async function registerClient(as: AuthServerInfo, redirectUri: string, f: FetchLike = fetch): Promise<RegisteredClient> {
  if (!as.registrationEndpoint) {
    throw new McpOAuthError("NO_DCR", "该服务不支持自动注册客户端，没法一键授权；请在配置里手动填写 token（headers）")
  }
  let res: Response
  try {
    res = await f(as.registrationEndpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: "LK Harness",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        ...(as.scope ? { scope: as.scope } : {}),
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (e: unknown) {
    throw new McpOAuthError("NETWORK", withNetworkHint(`注册客户端时网络出错（${whereAndWhy(as.registrationEndpoint, e)}）`, e))
  }
  const body: unknown = await res.json().catch(() => undefined)
  if (res.status >= 300 || !isObj(body) || !str(body.client_id)) {
    const detail = isObj(body) ? (str(body.error_description) ?? str(body.error)) : undefined
    throw new McpOAuthError("REGISTER_FAILED", `授权服务器拒绝了客户端注册（HTTP ${res.status}${detail ? `：${detail}` : ""}）`)
  }
  const method = str(body.token_endpoint_auth_method)
  return {
    clientId: str(body.client_id)!,
    ...(str(body.client_secret) ? { clientSecret: str(body.client_secret) } : {}),
    ...(method === "none" || method === "client_secret_post" || method === "client_secret_basic" ? { authMethod: method } : {}),
  }
}

const b64url = (buf: Buffer): string => buf.toString("base64url")

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = b64url(crypto.randomBytes(48))
  return { verifier, challenge: b64url(crypto.createHash("sha256").update(verifier).digest()) }
}

export function createState(): string {
  return b64url(crypto.randomBytes(16))
}

export function buildAuthorizeUrl(p: { as: AuthServerInfo; clientId: string; redirectUri: string; state: string; challenge: string }): string {
  const u = new URL(p.as.authorizationEndpoint)
  u.searchParams.set("response_type", "code")
  u.searchParams.set("client_id", p.clientId)
  u.searchParams.set("redirect_uri", p.redirectUri)
  u.searchParams.set("state", p.state)
  u.searchParams.set("code_challenge", p.challenge)
  u.searchParams.set("code_challenge_method", "S256")
  u.searchParams.set("resource", p.as.resource)
  if (p.as.scope) u.searchParams.set("scope", p.as.scope)
  return u.toString()
}

// ── 换 token / 刷新 / 撤销 ─────────────────────────────────────

interface TokenClient { clientId: string; clientSecret?: string; authMethod?: McpOAuthRecord["authMethod"] }

async function postForm(endpoint: string, params: Record<string, string>, client: TokenClient, f: FetchLike): Promise<{ status: number; body: Json }> {
  const form = new URLSearchParams(params)
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }
  form.set("client_id", client.clientId)
  if (client.clientSecret) {
    if (client.authMethod === "client_secret_basic") {
      headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.clientSecret)}`).toString("base64")}`
    } else {
      form.set("client_secret", client.clientSecret)
    }
  }
  let res: Response
  try {
    res = await f(endpoint, { method: "POST", headers, body: form.toString(), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  } catch (e: unknown) {
    throw new McpOAuthError("NETWORK", withNetworkHint(`请求授权服务器失败（${whereAndWhy(endpoint, e)}）`, e))
  }
  const body: unknown = await res.json().catch(() => undefined)
  return { status: res.status, body: isObj(body) ? body : {} }
}

/** 令牌响应转成记录里的 tokens；刷新响应不带 refresh_token / scope 时沿用旧的，轮换了就用新的 */
function toTokens(body: Json, previous?: OAuthTokens): OAuthTokens {
  const refreshToken = str(body.refresh_token) ?? previous?.refresh_token
  const scope = str(body.scope) ?? previous?.scope
  const tokenType = str(body.token_type)
  return {
    access_token: String(body.access_token),
    ...(refreshToken ? { refresh_token: refreshToken } : {}),
    ...(tokenType ? { token_type: tokenType } : {}),
    ...(typeof body.expires_in === "number" ? { expires_in: body.expires_in } : {}),
    ...(scope ? { scope } : {}),
  }
}

export async function exchangeAuthorizationCode(
  p: { as: AuthServerInfo; client: RegisteredClient; code: string; redirectUri: string; verifier: string },
  f: FetchLike = fetch,
): Promise<OAuthTokens> {
  const r = await postForm(p.as.tokenEndpoint, {
    grant_type: "authorization_code",
    code: p.code,
    redirect_uri: p.redirectUri,
    code_verifier: p.verifier,
    resource: p.as.resource,
  }, p.client, f)
  if (r.status >= 300 || !str(r.body.access_token)) {
    const detail = str(r.body.error_description) ?? str(r.body.error)
    throw new McpOAuthError("TOKEN_FAILED", `换取 token 失败（HTTP ${r.status}${detail ? `：${detail}` : ""}）`)
  }
  return toTokens(r.body)
}

/** 刷新：成功返回新记录（refresh token 被轮换就用新的）；服务器拒绝 → REAUTH；网络/5xx/限流 → NETWORK（不动记录） */
export async function refreshRecord(record: McpOAuthRecord, f: FetchLike = fetch, now: number = Date.now()): Promise<McpOAuthRecord> {
  const refreshToken = record.tokens.refresh_token
  if (!refreshToken) throw new McpOAuthError("REAUTH", "授权已过期且没有 refresh token，需要重新授权")
  const r = await postForm(record.tokenEndpoint, { grant_type: "refresh_token", refresh_token: refreshToken, resource: record.resource }, {
    clientId: record.clientId, clientSecret: record.clientSecret, authMethod: record.authMethod,
  }, f)
  if (r.status < 300 && str(r.body.access_token)) {
    const { needsReauth: _n, ...rest } = record
    return { ...rest, tokens: toTokens(r.body, record.tokens), obtainedAt: now }
  }
  if (r.status === 400 || r.status === 401 || r.status === 403) {
    throw new McpOAuthError("REAUTH", `授权已失效（${str(r.body.error_description) ?? str(r.body.error) ?? `HTTP ${r.status}`}），需要重新授权`)
  }
  throw new McpOAuthError("NETWORK", `刷新 token 暂时失败（HTTP ${r.status}），稍后会重试`)
}

/** 尽力撤销（RFC 7009）；失败不影响退出授权 */
export async function revokeRecord(record: McpOAuthRecord, f: FetchLike = fetch): Promise<boolean> {
  if (!record.revocationEndpoint) return false
  const client: TokenClient = { clientId: record.clientId, clientSecret: record.clientSecret, authMethod: record.authMethod }
  let revoked = false
  for (const [hint, token] of [["refresh_token", record.tokens.refresh_token], ["access_token", record.tokens.access_token]] as const) {
    if (!token) continue
    try {
      const r = await postForm(record.revocationEndpoint, { token, token_type_hint: hint }, client, f)
      if (r.status < 300) revoked = true
    } catch { /* best-effort */ }
  }
  return revoked
}

// ── token 提供者：单飞刷新 ──────────────────────────────────────

export interface McpOAuthTokenProvider {
  /**
   * 取一个可用的 access token（快过期会先刷新）。
   * rejectedToken：上游拿它回了 401；记录里已经是别的 token（别的请求刚刷新过）就直接用新的，否则强制刷新。
   */
  getAccessToken(name: string, opts?: { rejectedToken?: string }): Promise<string>
}

function isExpiring(record: McpOAuthRecord, now: number): boolean {
  if (typeof record.tokens.expires_in !== "number") return false
  return now >= record.obtainedAt + record.tokens.expires_in * 1000 - REFRESH_SKEW_MS
}

export function createMcpOAuthTokenProvider(dir: string, deps: { fetch?: FetchLike; now?: () => number } = {}): McpOAuthTokenProvider {
  const f = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const inflight = new Map<string, Promise<McpOAuthRecord>>()

  const refresh = (name: string): Promise<McpOAuthRecord> => {
    const running = inflight.get(name)
    if (running) return running
    const p = (async () => {
      // 重新读盘：排队等刷新的请求拿到的一定是上一轮刷出来的最新记录
      const rec = readOAuthRecord(dir, name)
      if (!rec) throw new McpOAuthError("NO_RECORD", `${name} 还没有授权`)
      try {
        const next = await refreshRecord(rec, f, now())
        saveOAuthRecord(dir, name, next)
        return next
      } catch (e: unknown) {
        if (e instanceof McpOAuthError && e.code === "REAUTH") saveOAuthRecord(dir, name, { ...rec, needsReauth: true })
        throw e
      }
    })().finally(() => { inflight.delete(name) })
    inflight.set(name, p)
    return p
  }

  return {
    async getAccessToken(name, opts) {
      const rec = readOAuthRecord(dir, name)
      if (!rec) throw new McpOAuthError("NO_RECORD", `${name} 还没有授权`)
      if (rec.needsReauth) throw new McpOAuthError("REAUTH", "授权已失效，需要重新授权")
      const rejected = opts?.rejectedToken !== undefined && rec.tokens.access_token === opts.rejectedToken
      if (!rejected && !isExpiring(rec, now())) return rec.tokens.access_token
      return (await refresh(name)).tokens.access_token
    },
  }
}
