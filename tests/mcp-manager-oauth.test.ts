import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as os from "node:os"
import * as path from "node:path"

const h = vi.hoisted(() => ({
  lockPort: 0 as number | null,
  post: undefined as undefined | ((url: string, body: object, timeoutMs?: number) => Promise<unknown>),
}))
vi.mock("../electron/daemon-client", () => ({
  readLockFile: () => (h.lockPort ? { pid: 1, port: h.lockPort, version: "t" } : null),
  httpPost: (url: string, body: object, timeoutMs?: number) => h.post!(url, body, timeoutMs),
}))
vi.mock("../electron/agent-env", () => ({ quoteArg: (s: string) => s }))

import { cancelMcpLogin, getMcpServerList, getMcpServerTools, invalidateMcpEnabledCache, loginMcpServer, logoutMcpServer } from "../electron/mcp-manager"
import { harnessMcpStoreDir, initHarnessMcpStore, saveHarnessMcpServer } from "../src/shared/harness-mcp-store"
import { MCP_OAUTH_KEY_HEADER, normalizeMcpUrl, readOrCreateProxyKey, saveOAuthRecord } from "../src/shared/mcp-oauth"

let root: string
let upstream: http.Server
let upstreamUrl = ""
/** 上游（或 daemon 代理）收到的请求：路径 + 密钥头 */
let seen: Array<{ path: string; key?: string; authorization?: string }> = []
let upstreamStatus = 200

const listen = (s: http.Server): Promise<number> => new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)))

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-mgr-oauth-"))
  initHarnessMcpStore(root)
  seen = []
  upstreamStatus = 200
  h.lockPort = null
  invalidateMcpEnabledCache()
  upstream = http.createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      seen.push({ path: req.url ?? "", key: req.headers[MCP_OAUTH_KEY_HEADER] as string | undefined, authorization: req.headers.authorization })
      if (upstreamStatus === 401) { res.writeHead(401, { "content-type": "application/json" }); res.end("{}"); return }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2024-11-05", tools: [{ name: "list_teams", description: "d" }] } }))
    })
  })
  upstreamUrl = `http://127.0.0.1:${await listen(upstream)}/mcp`
})

afterEach(() => {
  upstream.closeAllConnections()
  upstream.close()
  initHarnessMcpStore("")
  fs.rmSync(root, { recursive: true, force: true })
})

const authorize = (needsReauth = false): void => saveOAuthRecord(harnessMcpStoreDir(), "svc", {
  serverUrl: normalizeMcpUrl(upstreamUrl), resource: upstreamUrl, tokenEndpoint: "https://x/token", clientId: "c",
  tokens: { access_token: "a", refresh_token: "r" }, obtainedAt: 1, authorizedAt: 1, ...(needsReauth ? { needsReauth: true } : {}),
})

describe("设置页的 MCP 列表带授权状态", () => {
  it("authState / authenticated 来自授权记录；没授权过的是 none", () => {
    saveHarnessMcpServer("svc", { url: upstreamUrl })
    saveHarnessMcpServer("cmd", { command: "npx" })
    expect(getMcpServerList().map((s) => [s.name, s.authState, s.authenticated])).toEqual([["svc", "none", false], ["cmd", "none", false]])
    authorize()
    expect(getMcpServerList().find((s) => s.name === "svc")).toMatchObject({ authState: "authorized", authenticated: true })
    authorize(true)
    expect(getMcpServerList().find((s) => s.name === "svc")).toMatchObject({ authState: "expired", authenticated: false })
  })
})

describe("getMcpServerTools：401 不再说「initialize 失败」", () => {
  it("没授权过的服务回 401：authRequired + 引导去点「授权」", async () => {
    saveHarnessMcpServer("svc", { url: upstreamUrl })
    upstreamStatus = 401
    const r = await getMcpServerTools("svc", true)
    expect(r).toMatchObject({ ok: false, authRequired: true })
    expect(r.error).toContain("需要授权")
    expect(r.error).not.toContain("initialize")
  })

  it("授权已失效：提示「重新授权」", async () => {
    saveHarnessMcpServer("svc", { url: upstreamUrl })
    authorize(true)
    upstreamStatus = 401
    expect((await getMcpServerTools("svc", true)).error).toContain("重新授权")
  })

  it("已授权：走 daemon 代理（带本机密钥头），不直连上游", async () => {
    saveHarnessMcpServer("svc", { url: "https://real.example.com/mcp" })
    saveOAuthRecord(harnessMcpStoreDir(), "svc", {
      serverUrl: normalizeMcpUrl("https://real.example.com/mcp"), resource: "r", tokenEndpoint: "https://x/token", clientId: "c",
      tokens: { access_token: "a", refresh_token: "r" }, obtainedAt: 1, authorizedAt: 1,
    })
    // 这个本机 http 服务扮演 daemon：只认 /mcp-oauth/<名字>
    h.lockPort = Number(new URL(upstreamUrl).port)
    const r = await getMcpServerTools("svc", true)
    expect(r).toMatchObject({ ok: true, tools: [{ name: "list_teams" }] })
    expect(seen[0].path).toBe("/mcp-oauth/svc")
    expect(seen[0].key).toBe(readOrCreateProxyKey(harnessMcpStoreDir()))
    expect(seen[0].authorization).toBeUndefined()
  })

  it("已授权但 daemon 没在运行：直说，不去直连上游报个 401", async () => {
    saveHarnessMcpServer("svc", { url: upstreamUrl })
    authorize()
    const r = await getMcpServerTools("svc", true)
    expect(r).toMatchObject({ ok: false })
    expect(r.error).toContain("守护进程未运行")
    expect(seen).toHaveLength(0)
  })

  it("授权状态在查询过程中被 daemon 改成失效：以最新状态为准（提示重新授权）", async () => {
    saveHarnessMcpServer("svc", { url: upstreamUrl })
    authorize()
    h.lockPort = Number(new URL(upstreamUrl).port)
    upstreamStatus = 401
    // 代理回 401 的同时，daemon 把记录标成了失效
    upstream.on("request", () => authorize(true))
    const r = await getMcpServerTools("svc", true)
    expect(r.authRequired).toBe(true)
    expect(r.error).toContain("重新授权")
  })
})

describe("loginMcpServer：调 daemon 开始授权，再轮询进度", () => {
  it("daemon 没在运行：直说", async () => {
    h.post = async () => { throw new Error("不该被调用") }
    expect(await loginMcpServer("svc")).toEqual({ ok: false, output: "守护进程未运行，无法授权" })
  })

  it("开始授权被拒（比如服务不要求授权）：把 daemon 给的原因原样交回，不轮询", async () => {
    h.lockPort = 1234
    const calls: string[] = []
    h.post = async (url) => { calls.push(url); return { ok: false, code: "NOT_REQUIRED", error: "该服务不需要授权" } }
    expect(await loginMcpServer("svc")).toEqual({ ok: false, output: "该服务不需要授权" })
    expect(calls).toEqual(["http://127.0.0.1:1234/api/mcp-oauth/login"])
  })

  it("轮询到 done：成功，并清掉工具缓存让设置页重新查", async () => {
    vi.useFakeTimers()
    try {
      h.lockPort = 1234
      const states = ["pending", "pending", "done"]
      h.post = async (url) => (url.endsWith("/login") ? { ok: true } : { state: states.shift() })
      const p = loginMcpServer("svc")
      await vi.advanceTimersByTimeAsync(5000)
      expect(await p).toEqual({ ok: true, output: "授权成功" })
    } finally { vi.useRealTimers() }
  })

  it("轮询到 error：带上失败原因（用户取消也是这条路）", async () => {
    vi.useFakeTimers()
    try {
      h.lockPort = 1234
      h.post = async (url) => (url.endsWith("/login") ? { ok: true } : { state: "error", error: "已取消授权" })
      const p = loginMcpServer("svc")
      await vi.advanceTimersByTimeAsync(2000)
      expect(await p).toEqual({ ok: false, output: "已取消授权" })
    } finally { vi.useRealTimers() }
  })

  it("cancelMcpLogin / logoutMcpServer 调对应接口；daemon 不在时不抛错", async () => {
    h.lockPort = 1234
    const calls: Array<[string, object]> = []
    h.post = async (url, body) => { calls.push([url, body]); return { ok: true } }
    expect(await cancelMcpLogin("svc")).toEqual({ ok: true })
    expect(await logoutMcpServer("svc")).toEqual({ ok: true, output: "已退出授权" })
    expect(calls).toEqual([
      ["http://127.0.0.1:1234/api/mcp-oauth/login-cancel", { name: "svc" }],
      ["http://127.0.0.1:1234/api/mcp-oauth/logout", { name: "svc" }],
    ])
    h.lockPort = null
    expect(await cancelMcpLogin("svc")).toEqual({ ok: false })
    expect(await logoutMcpServer("svc")).toMatchObject({ ok: false })
  })
})
