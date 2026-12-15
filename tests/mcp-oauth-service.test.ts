import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as crypto from "node:crypto"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { createMcpOAuthService, type McpOAuthService } from "../src/shared/mcp-oauth-service"
import { oauthStateOf, readOAuthRecord, saveOAuthRecord } from "../src/shared/mcp-oauth"
import { AS_ORIGIN, MCP_URL, createWorld, jsonRes, type World } from "./helpers/mcp-oauth-fakes"

let dir: string
let world: World
let opened: string[]
let services: McpOAuthService[]
let logs: string[]

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-oauth-svc-"))
  opened = []
  services = []
  logs = []
})
afterEach(() => {
  // 还在等回调的流程先取消，回环端口才会关
  for (const s of services) s.cancelLogin("vercel")
  fs.rmSync(dir, { recursive: true, force: true })
})

function makeService(w: World, over: { loginTimeoutMs?: number; openUrl?: (u: string) => Promise<void>; url?: string; fetch?: World["fetch"] } = {}): McpOAuthService {
  const svc = createMcpOAuthService({
    dir,
    getServerConfig: (name) => (name === "vercel" ? { url: over.url ?? MCP_URL, headers: { "X-Team": "t1" } } : undefined),
    openUrl: over.openUrl ?? (async (u) => { opened.push(u) }),
    fetch: over.fetch ?? w.fetch,
    now: () => 42_000,
    loginTimeoutMs: over.loginTimeoutMs,
    log: (level, message) => { logs.push(`${level} ${message}`) },
  })
  services.push(svc)
  return svc
}

/** 扮演浏览器：授权页点同意后，授权服务器把浏览器重定向到回环回调地址 */
async function browserCallback(authorizeUrl: string, extra: Record<string, string> = {}, override: Record<string, string | null> = {}): Promise<Response> {
  const u = new URL(authorizeUrl)
  const q = new URLSearchParams({ code: "code-1", state: u.searchParams.get("state")!, iss: AS_ORIGIN, ...extra })
  for (const [k, v] of Object.entries(override)) { if (v === null) q.delete(k); else q.set(k, v) }
  return fetch(`${u.searchParams.get("redirect_uri")}?${q}`)
}

const statusOf = (svc: McpOAuthService, name = "vercel") => svc.loginStatus(name)

describe("startLogin：授权全流程", () => {
  it("探测 → 发现 → 注册 → 开浏览器；回调到了换 token 并落盘，状态变 done", async () => {
    world = createWorld()
    const svc = makeService(world)
    expect(statusOf(svc)).toEqual({ state: "idle" })

    expect(await svc.startLogin("vercel")).toEqual({ ok: true })
    expect(statusOf(svc)).toEqual({ state: "pending" })
    expect(opened).toHaveLength(1)

    const auth = new URL(opened[0])
    expect(auth.origin + auth.pathname).toBe(`${AS_ORIGIN}/authorize`)
    expect(auth.searchParams.get("client_id")).toBe("client-1")
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256")
    expect(auth.searchParams.get("resource")).toBe("https://mcp.example.com/mcp")
    expect(auth.searchParams.get("scope")).toBe("openid offline_access")
    expect(auth.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/)
    // 注册的回调地址就是浏览器最终要跳回的那个
    expect(world.registerBodies[0].redirect_uris).toEqual([auth.searchParams.get("redirect_uri")])

    const page = await browserCallback(opened[0])
    expect(page.status).toBe(200)
    await vi.waitFor(() => expect(statusOf(svc)).toEqual({ state: "done" }))

    // 换 token 时带的 code_verifier 必须正好对得上授权链接里的 challenge
    const form = world.tokenForms[0]
    expect(form.get("grant_type")).toBe("authorization_code")
    expect(form.get("code")).toBe("code-1")
    expect(form.get("redirect_uri")).toBe(auth.searchParams.get("redirect_uri"))
    expect(form.get("resource")).toBe("https://mcp.example.com/mcp")
    expect(crypto.createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(auth.searchParams.get("code_challenge"))

    const rec = readOAuthRecord(dir, "vercel")!
    expect(rec).toMatchObject({
      serverUrl: MCP_URL, clientId: "client-1", tokenEndpoint: `${AS_ORIGIN}/token`, revocationEndpoint: `${AS_ORIGIN}/revoke`,
      obtainedAt: 42_000, authorizedAt: 42_000, tokens: { access_token: "at-1", refresh_token: "rt-1" },
    })
    expect(oauthStateOf(rec, MCP_URL)).toBe("authorized")
  })

  it("探测请求会带上用户配置的自定义头（有的服务靠它区分团队 / 租户）", async () => {
    world = createWorld()
    await makeService(world).startLogin("vercel")
    expect(world.calls[0].headers["x-team"]).toBe("t1")
  })

  it("回调里的 state 对不上：拒绝，不换 token、不落盘", async () => {
    world = createWorld()
    const svc = makeService(world)
    await svc.startLogin("vercel")
    await browserCallback(opened[0], {}, { state: "forged" })
    await vi.waitFor(() => expect(statusOf(svc)).toMatchObject({ state: "error", code: "STATE_MISMATCH" }))
    expect(world.tokenForms).toHaveLength(0)
    expect(readOAuthRecord(dir, "vercel")).toBeUndefined()
  })

  it("回调里的 iss 和授权服务器对不上：拒绝（防混淆攻击）；末尾斜杠不算不同", async () => {
    world = createWorld()
    const svc = makeService(world)
    await svc.startLogin("vercel")
    await browserCallback(opened[0], {}, { iss: "https://evil.example.com" })
    await vi.waitFor(() => expect(statusOf(svc)).toMatchObject({ state: "error", code: "STATE_MISMATCH" }))

    await svc.startLogin("vercel")
    await browserCallback(opened[1], {}, { iss: `${AS_ORIGIN}/` })
    await vi.waitFor(() => expect(statusOf(svc)).toEqual({ state: "done" }))
  })

  it("用户在授权页点了拒绝：DENIED，带上原因", async () => {
    world = createWorld()
    const svc = makeService(world)
    await svc.startLogin("vercel")
    const u = new URL(opened[0])
    const r = await fetch(`${u.searchParams.get("redirect_uri")}?error=access_denied&error_description=${encodeURIComponent("user said no")}&state=${u.searchParams.get("state")}`)
    expect(await r.text()).toContain("user said no")
    await vi.waitFor(() => expect(statusOf(svc)).toMatchObject({ state: "error", code: "DENIED", error: expect.stringContaining("user said no") }))
    expect(readOAuthRecord(dir, "vercel")).toBeUndefined()
  })

  it("换 token 失败：TOKEN_FAILED，不落盘", async () => {
    world = createWorld({ token: () => jsonRes({ error: "invalid_grant" }, 400) })
    const svc = makeService(world)
    await svc.startLogin("vercel")
    await browserCallback(opened[0])
    await vi.waitFor(() => expect(statusOf(svc)).toMatchObject({ state: "error", code: "TOKEN_FAILED" }))
    expect(readOAuthRecord(dir, "vercel")).toBeUndefined()
  })

  it("没人点授权：到时间放弃（TIMEOUT）", async () => {
    world = createWorld()
    const svc = makeService(world, { loginTimeoutMs: 50 })
    await svc.startLogin("vercel")
    await vi.waitFor(() => expect(statusOf(svc)).toMatchObject({ state: "error", code: "TIMEOUT" }))
  })

  it("取消：状态变 CANCELLED，回环端口关掉（之后的回调连不上）", async () => {
    world = createWorld()
    const svc = makeService(world)
    await svc.startLogin("vercel")
    expect(svc.cancelLogin("vercel")).toBe(true)
    await vi.waitFor(() => expect(statusOf(svc)).toMatchObject({ state: "error", code: "CANCELLED" }))
    await expect(browserCallback(opened[0])).rejects.toThrow()
    expect(svc.cancelLogin("vercel")).toBe(false)
  })

  it("同一个 MCP 再点一次授权：前一次作废（它的回环端口关了），以新的为准", async () => {
    world = createWorld()
    const svc = makeService(world)
    await svc.startLogin("vercel")
    await svc.startLogin("vercel")
    expect(opened).toHaveLength(2)
    await expect(browserCallback(opened[0])).rejects.toThrow()
    await browserCallback(opened[1])
    await vi.waitFor(() => expect(statusOf(svc)).toEqual({ state: "done" }))
  })
})

describe("startLogin：起不来时当场给原因", () => {
  it("服务不要求授权：NOT_REQUIRED", async () => {
    world = createWorld({ mcpStatus: 200 })
    expect(await makeService(world).startLogin("vercel")).toMatchObject({ ok: false, code: "NOT_REQUIRED" })
    expect(opened).toHaveLength(0)
  })
  it("不支持动态注册：NO_DCR，且没有打开浏览器", async () => {
    world = createWorld({ as: { registration_endpoint: undefined } })
    const r = await makeService(world).startLogin("vercel")
    expect(r).toMatchObject({ ok: false, code: "NO_DCR" })
    expect(opened).toHaveLength(0)
  })
  it("找不到授权服务器：DISCOVERY_FAILED", async () => {
    world = createWorld({ prm: false, as: { authorization_endpoint: undefined } })
    expect(await makeService(world).startLogin("vercel")).toMatchObject({ ok: false, code: "DISCOVERY_FAILED" })
  })
  it("浏览器打不开：把授权链接放进提示里让用户手动打开", async () => {
    world = createWorld()
    const svc = makeService(world, { openUrl: async () => { throw new Error("no browser") } })
    const r = await svc.startLogin("vercel")
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining(`${AS_ORIGIN}/authorize?`) })
    expect(statusOf(svc)).toMatchObject({ state: "error" })
  })
  it("不是 URL 型 MCP：直接拒绝", async () => {
    world = createWorld()
    expect(await makeService(world).startLogin("nope")).toMatchObject({ ok: false })
    expect(world.calls).toHaveLength(0)
  })
})

describe("授权失败写日志（远程排查靠诊断包里的 app.log）", () => {
  /** 指定域名连不上（undici 的形态：TypeError("fetch failed") + cause），其余走假服务器 */
  const unreachable = (host: string): World["fetch"] => async (input, init) => {
    if (new URL(input).host === host) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }) })
    return world.fetch(input, init)
  }

  it("注册客户端连不上：弹窗给的原因（域名 + 原因 + 怎么办）和日志里是同一份，日志压成一行", async () => {
    world = createWorld({ as: { registration_endpoint: "https://api.example.com/login/oauth/register" } })
    const r = await makeService(world, { fetch: unreachable("api.example.com") }).startLogin("vercel")
    expect(r).toMatchObject({ ok: false, code: "NETWORK", error: expect.stringContaining("注册客户端时网络出错（api.example.com，连接超时 ETIMEDOUT）") })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatch(/^WARN \[MCP 授权\] vercel 授权失败（NETWORK）：注册客户端时网络出错（api\.example\.com，连接超时 ETIMEDOUT）。/)
    expect(logs[0]).not.toContain("\n")
    expect(opened).toHaveLength(0)
  })

  it("后台等回调、换 token 阶段失败也记（换 token 连不上）", async () => {
    world = createWorld({ as: { token_endpoint: "https://api.example.com/token" } })
    const svc = makeService(world, { fetch: unreachable("api.example.com") })
    expect(await svc.startLogin("vercel")).toEqual({ ok: true })
    await browserCallback(opened[0])
    await vi.waitFor(() => expect(statusOf(svc)).toMatchObject({ state: "error", code: "NETWORK" }))
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("请求授权服务器失败（api.example.com，连接超时 ETIMEDOUT）")
  })

  it("授权链接（带 state / client_id）不写进日志", async () => {
    world = createWorld()
    const svc = makeService(world, { openUrl: async () => { throw new Error("no browser") } })
    const r = await svc.startLogin("vercel")
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining(`${AS_ORIGIN}/authorize?`) })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain("没能自动打开浏览器")
    expect(logs[0]).toContain("<链接>")
    expect(logs[0]).not.toContain("state=")
    expect(logs[0]).not.toContain("client_id")
  })

  it("用户自己取消不记", async () => {
    world = createWorld()
    const svc = makeService(world)
    await svc.startLogin("vercel")
    svc.cancelLogin("vercel")
    await vi.waitFor(() => expect(statusOf(svc)).toMatchObject({ state: "error", code: "CANCELLED" }))
    expect(logs).toEqual([])
  })

  it("日志写不进去不影响授权", async () => {
    world = createWorld({ prm: false, as: { authorization_endpoint: undefined } })
    const svc = createMcpOAuthService({
      dir, getServerConfig: () => ({ url: MCP_URL }), openUrl: async () => undefined, fetch: world.fetch,
      log: () => { throw new Error("disk full") },
    })
    services.push(svc)
    expect(await svc.startLogin("vercel")).toMatchObject({ ok: false, code: "DISCOVERY_FAILED" })
  })
})

describe("logout", () => {
  it("撤销服务器端的 token（refresh 和 access 都撤）并删掉本地记录", async () => {
    world = createWorld()
    const svc = makeService(world)
    saveOAuthRecord(dir, "vercel", {
      serverUrl: MCP_URL, resource: "https://mcp.example.com/mcp", tokenEndpoint: `${AS_ORIGIN}/token`, revocationEndpoint: `${AS_ORIGIN}/revoke`,
      clientId: "client-1", tokens: { access_token: "at-9", refresh_token: "rt-9" }, obtainedAt: 1, authorizedAt: 1,
    })
    expect(await svc.logout("vercel")).toEqual({ revoked: true })
    expect(world.revokeForms.map((f) => `${f.get("token_type_hint")}:${f.get("token")}`)).toEqual(["refresh_token:rt-9", "access_token:at-9"])
    expect(readOAuthRecord(dir, "vercel")).toBeUndefined()
  })
  it("没授权过：什么都不做", async () => {
    world = createWorld()
    expect(await makeService(world).logout("vercel")).toEqual({ revoked: false })
    expect(world.revokeForms).toHaveLength(0)
  })
  it("撤销接口失败也要退出成功（本地记录照删）", async () => {
    world = createWorld()
    const svc = makeService({ ...world, fetch: async (u, i) => (u.endsWith("/revoke") ? Promise.reject(new Error("down")) : world.fetch(u, i)) })
    saveOAuthRecord(dir, "vercel", {
      serverUrl: MCP_URL, resource: "r", tokenEndpoint: `${AS_ORIGIN}/token`, revocationEndpoint: `${AS_ORIGIN}/revoke`,
      clientId: "c", tokens: { access_token: "a", refresh_token: "r" }, obtainedAt: 1, authorizedAt: 1,
    })
    expect(await svc.logout("vercel")).toEqual({ revoked: false })
    expect(readOAuthRecord(dir, "vercel")).toBeUndefined()
  })
})
