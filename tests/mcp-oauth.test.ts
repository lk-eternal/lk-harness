import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  McpOAuthError,
  buildAuthorizeUrl,
  createMcpOAuthTokenProvider,
  createPkce,
  deleteOAuthRecord,
  discoverAuthServer,
  exchangeAuthorizationCode,
  normalizeMcpUrl,
  oauthStateOf,
  oauthStorePath,
  parseBearerChallenge,
  probeMcpAuth,
  readOAuthRecord,
  readOAuthRecords,
  readOrCreateProxyKey,
  refreshRecord,
  registerClient,
  saveOAuthRecord,
  type AuthServerInfo,
  type McpOAuthRecord,
} from "../src/shared/mcp-oauth"
import { AS_ORIGIN, MCP_URL, createWorld, jsonRes } from "./helpers/mcp-oauth-fakes"

let dir: string
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-oauth-")) })
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

const AS_INFO: AuthServerInfo = {
  issuer: AS_ORIGIN,
  authorizationEndpoint: `${AS_ORIGIN}/authorize`,
  tokenEndpoint: `${AS_ORIGIN}/token`,
  registrationEndpoint: `${AS_ORIGIN}/register`,
  scope: "openid offline_access",
  resource: "https://mcp.example.com/mcp",
}

function record(over: Partial<McpOAuthRecord> = {}): McpOAuthRecord {
  return {
    serverUrl: normalizeMcpUrl(MCP_URL),
    resource: "https://mcp.example.com/mcp",
    tokenEndpoint: `${AS_ORIGIN}/token`,
    revocationEndpoint: `${AS_ORIGIN}/revoke`,
    clientId: "client-1",
    tokens: { access_token: "at-0", refresh_token: "rt-0", token_type: "Bearer", expires_in: 3600 },
    obtainedAt: 1_000_000,
    authorizedAt: 1_000_000,
    ...over,
  }
}

describe("parseBearerChallenge", () => {
  it("取出 resource_metadata / scope / error", () => {
    const c = parseBearerChallenge('Bearer error="invalid_token", error_description="No authorization", resource_metadata="https://x.example/.well-known/oauth-protected-resource", scope="read write"')
    expect(c).toEqual({ resourceMetadata: "https://x.example/.well-known/oauth-protected-resource", scope: "read write", error: "invalid_token" })
  })
  it("没有头 / 没有这些字段：空对象", () => {
    expect(parseBearerChallenge(null)).toEqual({})
    expect(parseBearerChallenge("Bearer")).toEqual({})
  })
})

describe("probeMcpAuth", () => {
  it("401 = 要授权，带上挑战里的元数据地址；不会把用户配的 Authorization 头发出去", async () => {
    const w = createWorld()
    const r = await probeMcpAuth(MCP_URL, { Authorization: "Bearer stale", "X-Team": "t1" }, w.fetch)
    expect(r.authRequired).toBe(true)
    expect(r.challenge.resourceMetadata).toContain("oauth-protected-resource")
    const sent = w.calls[0]
    expect(sent.headers.authorization).toBeUndefined()
    expect(sent.headers["x-team"]).toBe("t1")
  })
  it("200：不需要授权", async () => {
    const r = await probeMcpAuth(MCP_URL, undefined, createWorld({ mcpStatus: 200 }).fetch)
    expect(r).toMatchObject({ authRequired: false, status: 200 })
  })
  it("连不上：PROBE_FAILED", async () => {
    const fail = (async () => { throw new Error("ECONNREFUSED") }) as never
    await expect(probeMcpAuth(MCP_URL, undefined, fail)).rejects.toMatchObject({ code: "PROBE_FAILED" })
  })
})

describe("discoverAuthServer", () => {
  it("按挑战给的地址找到受保护资源元数据，再找授权服务器；scope 补上 offline_access，resource 用元数据里的", async () => {
    const w = createWorld()
    const as = await discoverAuthServer(MCP_URL, { resourceMetadata: "https://mcp.example.com/.well-known/oauth-protected-resource/mcp" }, w.fetch)
    expect(as).toMatchObject({
      issuer: AS_ORIGIN,
      authorizationEndpoint: `${AS_ORIGIN}/authorize`,
      tokenEndpoint: `${AS_ORIGIN}/token`,
      registrationEndpoint: `${AS_ORIGIN}/register`,
      revocationEndpoint: `${AS_ORIGIN}/revoke`,
      scope: "openid offline_access",
      resource: "https://mcp.example.com/mcp",
    })
  })

  it("挑战里没有元数据地址：按 well-known 约定找（带路径的先试）", async () => {
    const w = createWorld()
    await discoverAuthServer(MCP_URL, {}, w.fetch)
    expect(w.calls[0].url).toBe("https://mcp.example.com/.well-known/oauth-protected-resource/mcp")
  })

  it("授权服务器没声明 offline_access：不硬加", async () => {
    const w = createWorld({ as: { scopes_supported: ["openid"] } })
    expect((await discoverAuthServer(MCP_URL, {}, w.fetch)).scope).toBe("openid")
  })

  it("挑战里的 scope 优先于元数据", async () => {
    const w = createWorld()
    expect((await discoverAuthServer(MCP_URL, { scope: "repo" }, w.fetch)).scope).toBe("repo offline_access")
  })

  it("没有受保护资源元数据：把 MCP 服务器自己的域名当授权服务器（规范早期版本）", async () => {
    const calls: string[] = []
    const f = (async (u: string) => {
      calls.push(u)
      if (u === "https://mcp.example.com/.well-known/oauth-authorization-server") {
        return jsonRes({ issuer: "https://mcp.example.com", authorization_endpoint: "https://mcp.example.com/authorize", token_endpoint: "https://mcp.example.com/token" })
      }
      return new Response("", { status: 404 })
    }) as never
    const as = await discoverAuthServer(MCP_URL, {}, f)
    expect(as.tokenEndpoint).toBe("https://mcp.example.com/token")
    expect(as.resource).toBe(MCP_URL)
    expect(as.scope).toBeUndefined()
  })

  it("授权服务器只支持 plain、不支持 S256：拒绝（NO_PKCE）", async () => {
    const w = createWorld({ as: { code_challenge_methods_supported: ["plain"] } })
    await expect(discoverAuthServer(MCP_URL, {}, w.fetch)).rejects.toMatchObject({ code: "NO_PKCE" })
  })

  it("元数据没声明 code_challenge_methods_supported：放行（很多服务器不写）", async () => {
    const w = createWorld({ as: { code_challenge_methods_supported: undefined } })
    await expect(discoverAuthServer(MCP_URL, {}, w.fetch)).resolves.toBeTruthy()
  })

  it("端点不是 https：拒绝", async () => {
    const w = createWorld({ as: { token_endpoint: "http://auth.example.com/token" } })
    await expect(discoverAuthServer(MCP_URL, {}, w.fetch)).rejects.toMatchObject({ code: "DISCOVERY_FAILED" })
  })

  it("什么元数据都找不到：DISCOVERY_FAILED", async () => {
    const f = (async () => new Response("", { status: 404 })) as never
    await expect(discoverAuthServer(MCP_URL, {}, f)).rejects.toMatchObject({ code: "DISCOVERY_FAILED" })
  })
})

describe("registerClient", () => {
  it("注册成公开客户端（无密钥），回调地址就是传进去的回环地址", async () => {
    const w = createWorld()
    const c = await registerClient(AS_INFO, "http://127.0.0.1:5555/callback", w.fetch)
    expect(c).toMatchObject({ clientId: "client-1", authMethod: "none" })
    expect(c.clientSecret).toBeUndefined()
    expect(w.registerBodies[0]).toMatchObject({
      redirect_uris: ["http://127.0.0.1:5555/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
    })
  })
  it("授权服务器不提供动态注册：NO_DCR，提示手填 token", async () => {
    const err = await registerClient({ ...AS_INFO, registrationEndpoint: undefined }, "http://127.0.0.1:1/callback", createWorld().fetch).catch((e) => e)
    expect(err).toBeInstanceOf(McpOAuthError)
    expect(err.code).toBe("NO_DCR")
    expect(err.message).toContain("手动填写 token")
  })
  it("被拒绝：REGISTER_FAILED，带上服务器给的原因", async () => {
    const w = createWorld({ register: () => jsonRes({ error: "invalid_redirect_uri", error_description: "loopback not allowed" }, 400) })
    await expect(registerClient(AS_INFO, "http://127.0.0.1:1/callback", w.fetch)).rejects.toMatchObject({ code: "REGISTER_FAILED", message: expect.stringContaining("loopback not allowed") })
  })
})

describe("PKCE + 授权链接", () => {
  it("challenge 是 verifier 的 SHA-256（base64url），每次不一样", () => {
    const a = createPkce()
    expect(a.challenge).toBe(crypto.createHash("sha256").update(a.verifier).digest("base64url"))
    expect(createPkce().verifier).not.toBe(a.verifier)
  })
  it("授权链接带全：S256、state、resource、scope，原有 query 保留", () => {
    const url = new URL(buildAuthorizeUrl({
      as: { ...AS_INFO, authorizationEndpoint: `${AS_ORIGIN}/authorize?tenant=7` },
      clientId: "client-1", redirectUri: "http://127.0.0.1:5555/callback", state: "st", challenge: "ch",
    }))
    expect(url.origin + url.pathname).toBe(`${AS_ORIGIN}/authorize`)
    expect(Object.fromEntries(url.searchParams)).toEqual({
      tenant: "7", response_type: "code", client_id: "client-1", redirect_uri: "http://127.0.0.1:5555/callback",
      state: "st", code_challenge: "ch", code_challenge_method: "S256", resource: "https://mcp.example.com/mcp", scope: "openid offline_access",
    })
  })
})

describe("exchangeAuthorizationCode / refreshRecord", () => {
  it("换 token：表单里有 code_verifier、redirect_uri、resource、client_id", async () => {
    const w = createWorld()
    const t = await exchangeAuthorizationCode({ as: AS_INFO, client: { clientId: "client-1" }, code: "c1", redirectUri: "http://127.0.0.1:1/callback", verifier: "v1" }, w.fetch)
    expect(t).toMatchObject({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 })
    expect(Object.fromEntries(w.tokenForms[0])).toEqual({
      grant_type: "authorization_code", code: "c1", redirect_uri: "http://127.0.0.1:1/callback", code_verifier: "v1",
      resource: "https://mcp.example.com/mcp", client_id: "client-1",
    })
  })
  it("换 token 被拒：TOKEN_FAILED，带原因", async () => {
    const w = createWorld({ token: () => jsonRes({ error: "invalid_grant", error_description: "code expired" }, 400) })
    await expect(exchangeAuthorizationCode({ as: AS_INFO, client: { clientId: "c" }, code: "x", redirectUri: "r", verifier: "v" }, w.fetch))
      .rejects.toMatchObject({ code: "TOKEN_FAILED", message: expect.stringContaining("code expired") })
  })
  it("有 client_secret 时按 basic 认证方式放进请求头", async () => {
    const w = createWorld()
    await exchangeAuthorizationCode({ as: AS_INFO, client: { clientId: "id", clientSecret: "sec", authMethod: "client_secret_basic" }, code: "c", redirectUri: "r", verifier: "v" }, w.fetch)
    const sent = w.calls.find((c) => c.url.endsWith("/token"))!
    expect(sent.headers.authorization).toBe(`Basic ${Buffer.from("id:sec").toString("base64")}`)
    expect(w.tokenForms[0].get("client_secret")).toBeNull()
  })

  it("刷新：refresh token 被轮换就换成新的，obtainedAt 更新", async () => {
    const w = createWorld()
    const next = await refreshRecord(record(), w.fetch, 5_000_000)
    expect(next.tokens).toMatchObject({ access_token: "at-1", refresh_token: "rt-1" })
    expect(next.obtainedAt).toBe(5_000_000)
    expect(Object.fromEntries(w.tokenForms[0])).toEqual({ grant_type: "refresh_token", refresh_token: "rt-0", resource: "https://mcp.example.com/mcp", client_id: "client-1" })
  })
  it("刷新响应没给新的 refresh token：沿用旧的；会清掉 needsReauth", async () => {
    const w = createWorld({ token: () => jsonRes({ access_token: "at-new", expires_in: 60 }) })
    const next = await refreshRecord(record({ needsReauth: true }), w.fetch, 1)
    expect(next.tokens).toMatchObject({ access_token: "at-new", refresh_token: "rt-0", expires_in: 60 })
    expect(next.needsReauth).toBeUndefined()
  })
  it("服务器拒绝刷新（400/401）：REAUTH；没有 refresh token：REAUTH", async () => {
    const w = createWorld({ token: () => jsonRes({ error: "invalid_grant" }, 400) })
    await expect(refreshRecord(record(), w.fetch)).rejects.toMatchObject({ code: "REAUTH" })
    const noRefresh = record({ tokens: { access_token: "a" } })
    await expect(refreshRecord(noRefresh, w.fetch)).rejects.toMatchObject({ code: "REAUTH" })
  })
  it("5xx / 限流 / 断网：NETWORK（暂时性，不是授权失效）", async () => {
    await expect(refreshRecord(record(), createWorld({ token: () => jsonRes({}, 503) }).fetch)).rejects.toMatchObject({ code: "NETWORK" })
    await expect(refreshRecord(record(), createWorld({ token: () => jsonRes({}, 429) }).fetch)).rejects.toMatchObject({ code: "NETWORK" })
    const down = (async () => { throw new TypeError("fetch failed") }) as never
    await expect(refreshRecord(record(), down)).rejects.toMatchObject({ code: "NETWORK" })
  })
})

describe("授权记录存储", () => {
  it("存取删；多个服务互不影响", () => {
    saveOAuthRecord(dir, "a", record())
    saveOAuthRecord(dir, "b", record({ clientId: "other" }))
    expect(readOAuthRecord(dir, "a")?.clientId).toBe("client-1")
    expect(deleteOAuthRecord(dir, "a")).toBe(true)
    expect(deleteOAuthRecord(dir, "a")).toBe(false)
    expect(Object.keys(readOAuthRecords(dir))).toEqual(["b"])
  })
  it("文件损坏：只读场景当没有，不抛错", () => {
    fs.writeFileSync(oauthStorePath(dir), "{not json")
    expect(readOAuthRecords(dir)).toEqual({})
    expect(readOAuthRecord(dir, "a")).toBeUndefined()
  })
  it("授权状态：地址对得上才算；地址改了 = 没授权；needsReauth = 失效", () => {
    expect(oauthStateOf(undefined, MCP_URL)).toBe("none")
    expect(oauthStateOf(record(), MCP_URL)).toBe("authorized")
    expect(oauthStateOf(record(), `${MCP_URL}#frag`)).toBe("authorized")
    expect(oauthStateOf(record(), "https://mcp.example.com/other")).toBe("none")
    expect(oauthStateOf(record({ needsReauth: true }), MCP_URL)).toBe("expired")
    expect(oauthStateOf(record(), undefined)).toBe("none")
  })
  it("代理密钥：第一次生成、之后都读同一份", () => {
    const k1 = readOrCreateProxyKey(dir)
    expect(k1).toMatch(/^[0-9a-f]{48}$/)
    expect(readOrCreateProxyKey(dir)).toBe(k1)
  })
})

describe("createMcpOAuthTokenProvider", () => {
  const T0 = 1_000_000
  const HOUR = 3600 * 1000

  it("没过期：直接用记录里的 token，不发请求", async () => {
    const w = createWorld()
    saveOAuthRecord(dir, "s", record())
    const p = createMcpOAuthTokenProvider(dir, { fetch: w.fetch, now: () => T0 + 10 * 60 * 1000 })
    expect(await p.getAccessToken("s")).toBe("at-0")
    expect(w.calls).toHaveLength(0)
  })

  it("离过期不到 2 分钟就先刷新，新 token（含轮换后的 refresh token）写回磁盘", async () => {
    const w = createWorld()
    saveOAuthRecord(dir, "s", record())
    const now = T0 + HOUR - 60_000
    const p = createMcpOAuthTokenProvider(dir, { fetch: w.fetch, now: () => now })
    expect(await p.getAccessToken("s")).toBe("at-1")
    const saved = readOAuthRecord(dir, "s")!
    expect(saved.tokens).toMatchObject({ access_token: "at-1", refresh_token: "rt-1" })
    expect(saved.obtainedAt).toBe(now)
  })

  it("并发请求只刷新一次（refresh token 是一次性的，刷两次第二次必然失败）", async () => {
    const w = createWorld()
    saveOAuthRecord(dir, "s", record())
    const p = createMcpOAuthTokenProvider(dir, { fetch: w.fetch, now: () => T0 + HOUR })
    const got = await Promise.all(Array.from({ length: 8 }, () => p.getAccessToken("s")))
    expect(new Set(got)).toEqual(new Set(["at-1"]))
    expect(w.tokenForms).toHaveLength(1)
  })

  it("上游对这个 token 回了 401：强制刷新；但记录里已经是别的 token（别的请求刚刷过）就直接用新的", async () => {
    const w = createWorld()
    saveOAuthRecord(dir, "s", record())
    const p = createMcpOAuthTokenProvider(dir, { fetch: w.fetch, now: () => T0 })
    expect(await p.getAccessToken("s", { rejectedToken: "at-0" })).toBe("at-1")
    expect(await p.getAccessToken("s", { rejectedToken: "at-0" })).toBe("at-1")
    expect(w.tokenForms).toHaveLength(1)
  })

  it("刷新被服务器拒绝：记录标成失效，之后直接报 REAUTH，不再打授权服务器", async () => {
    const w = createWorld({ token: () => jsonRes({ error: "invalid_grant" }, 400) })
    saveOAuthRecord(dir, "s", record())
    const p = createMcpOAuthTokenProvider(dir, { fetch: w.fetch, now: () => T0 + HOUR })
    await expect(p.getAccessToken("s")).rejects.toMatchObject({ code: "REAUTH" })
    expect(readOAuthRecord(dir, "s")?.needsReauth).toBe(true)
    expect(oauthStateOf(readOAuthRecord(dir, "s"), MCP_URL)).toBe("expired")
    await expect(p.getAccessToken("s")).rejects.toMatchObject({ code: "REAUTH" })
    expect(w.tokenForms).toHaveLength(1)
  })

  it("暂时性失败（网络 / 5xx）：不标失效，下次还会再试", async () => {
    let fail = true
    const w = createWorld({ token: (_form, n) => (fail ? jsonRes({}, 502) : jsonRes({ access_token: `at-${n}`, refresh_token: "rt-x", expires_in: 3600 })) })
    saveOAuthRecord(dir, "s", record())
    const p = createMcpOAuthTokenProvider(dir, { fetch: w.fetch, now: () => T0 + HOUR })
    await expect(p.getAccessToken("s")).rejects.toMatchObject({ code: "NETWORK" })
    expect(readOAuthRecord(dir, "s")?.needsReauth).toBeUndefined()
    fail = false
    expect(await p.getAccessToken("s")).toBe("at-2")
  })

  it("没有授权记录：NO_RECORD", async () => {
    const p = createMcpOAuthTokenProvider(dir, { fetch: createWorld().fetch })
    await expect(p.getAccessToken("ghost")).rejects.toMatchObject({ code: "NO_RECORD" })
  })
})
