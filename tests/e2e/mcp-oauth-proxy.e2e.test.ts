/**
 * 端到端（真实 daemon 进程）：已授权的 OAuth MCP 通过 daemon 上的本地代理访问。
 *
 * 不手写地址和请求头，而是用挂载配置（buildSdkMcpServers）生成的，和真实会话发出的请求一致；
 * 上游 MCP 和授权服务器都是测试里起的本机假服务。
 * 用 `npm run test:e2e` 运行；不在默认的 `npm test` 里。
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import * as path from "node:path"
import { buildSdkMcpServers, initHarnessMcpStore, saveHarnessMcpServer } from "../../src/shared/harness-mcp-store"
import { MCP_OAUTH_KEY_HEADER, normalizeMcpUrl, readOAuthRecord, saveOAuthRecord } from "../../src/shared/mcp-oauth"
import { startIsolatedDaemon, type IsolatedDaemon } from "../helpers/isolated-daemon"

let d: IsolatedDaemon
let mcp: http.Server
let authServer: http.Server
let mcpUrl = ""
let tokenUrl = ""
const mcpSeen: Array<{ method: string; authorization?: string; body: string }> = []
let refreshCount = 0
let mcpRequiresAuth = true

const listen = (s: http.Server): Promise<number> => new Promise((r) => s.listen(0, "127.0.0.1", () => r((s.address() as AddressInfo).port)))
const mcpDir = (): string => path.join(d.dataDir, "harness-mcp")

beforeEach(async () => {
  mcpSeen.length = 0
  refreshCount = 0
  mcpRequiresAuth = true
  mcp = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      mcpSeen.push({ method: req.method ?? "", authorization: req.headers.authorization, body: Buffer.concat(chunks).toString("utf-8") })
      if (mcpRequiresAuth && !req.headers.authorization?.startsWith("Bearer good")) { res.writeHead(401, { "www-authenticate": 'Bearer realm="x"' }); res.end("{}"); return }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "list_teams" }] } }))
    })
  })
  authServer = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => chunks.push(c))
    req.on("end", () => {
      refreshCount++
      const form = new URLSearchParams(Buffer.concat(chunks).toString("utf-8"))
      if (form.get("refresh_token") !== "rt-old") { res.writeHead(400, { "content-type": "application/json" }); res.end('{"error":"invalid_grant"}'); return }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ access_token: "good-2", refresh_token: "rt-new", expires_in: 3600 }))
    })
  })
  mcpUrl = `http://127.0.0.1:${await listen(mcp)}/mcp`
  tokenUrl = `http://127.0.0.1:${await listen(authServer)}/token`
  d = await startIsolatedDaemon()
  initHarnessMcpStore(d.dataDir)
  saveHarnessMcpServer("fake", { url: mcpUrl })
})

afterEach(async () => {
  initHarnessMcpStore("")
  mcp.closeAllConnections(); authServer.closeAllConnections()
  mcp.close(); authServer.close()
  await d?.stop()
})

function authorize(tokens: { access_token: string; refresh_token?: string; expires_in?: number }, obtainedAt = Date.now()): void {
  saveOAuthRecord(mcpDir(), "fake", {
    serverUrl: normalizeMcpUrl(mcpUrl), resource: mcpUrl, tokenEndpoint: tokenUrl, clientId: "c1", tokens, obtainedAt, authorizedAt: obtainedAt,
  })
}

/** 用会话拿到的配置（地址 + 请求头）发一次 tools/list */
async function listToolsAsSession(): Promise<Response> {
  const port = Number(new URL(d.base).port)
  const cfg = buildSdkMcpServers(port, false, "interactive", false, "ch_test|app_main")["fake"] as { url: string; headers?: Record<string, string> }
  return fetch(cfg.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...cfg.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  })
}

describe("OAuth MCP 本地代理（真实 daemon）", () => {
  it("会话拿到的是代理地址 + 本机密钥头，请求被补上 Bearer 转给上游", async () => {
    authorize({ access_token: "good-1", refresh_token: "rt-old", expires_in: 3600 })
    const port = Number(new URL(d.base).port)
    const cfg = buildSdkMcpServers(port, false, "interactive", false, "ch_test|app_main")["fake"] as { url: string; headers: Record<string, string> }
    expect(cfg.url).toBe(`http://127.0.0.1:${port}/mcp-oauth/fake`)
    expect(Object.keys(cfg.headers)).toEqual([MCP_OAUTH_KEY_HEADER])

    const r = await listToolsAsSession()
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ result: { tools: [{ name: "list_teams" }] } })
    expect(mcpSeen[0].authorization).toBe("Bearer good-1")
    expect(refreshCount).toBe(0)
  })

  it("access token 已过期：代理先用 refresh token 换新的，新 token 发给上游，轮换后的 refresh token 写回 oauth.json", async () => {
    authorize({ access_token: "expired", refresh_token: "rt-old", expires_in: 1 }, Date.now() - 10 * 60 * 1000)
    const r = await listToolsAsSession()
    expect(r.status).toBe(200)
    expect(mcpSeen.map((s) => s.authorization)).toEqual(["Bearer good-2"])
    expect(refreshCount).toBe(1)
    expect(readOAuthRecord(mcpDir(), "fake")?.tokens).toMatchObject({ access_token: "good-2", refresh_token: "rt-new" })
    // 刷新过一次，后面的请求直接用新 token，不再刷
    await listToolsAsSession()
    expect(refreshCount).toBe(1)
  })

  it("refresh token 也失效了：会话收到 401 + 重新授权提示，记录被标成失效", async () => {
    authorize({ access_token: "expired", refresh_token: "rt-revoked", expires_in: 1 }, Date.now() - 10 * 60 * 1000)
    const r = await listToolsAsSession()
    expect(r.status).toBe(401)
    expect(await r.json()).toMatchObject({ error: "mcp_oauth_reauth_required" })
    expect(mcpSeen).toHaveLength(0)
    expect(readOAuthRecord(mcpDir(), "fake")?.needsReauth).toBe(true)
  })

  it("没带密钥头的请求被拒（别的程序 / 网页借不到授权）", async () => {
    authorize({ access_token: "good-1", refresh_token: "rt-old", expires_in: 3600 })
    const port = Number(new URL(d.base).port)
    const r = await fetch(`http://127.0.0.1:${port}/mcp-oauth/fake`, { method: "POST", body: "{}" })
    expect(r.status).toBe(403)
    expect(mcpSeen).toHaveLength(0)
  })

  it("授权接口：服务不要求授权时当场说明原因；状态接口能查到；缺 name 报 400", async () => {
    mcpRequiresAuth = false
    expect(await d.post("/api/mcp-oauth/login", { name: "fake" })).toMatchObject({ ok: false, code: "NOT_REQUIRED" })
    expect(await d.post("/api/mcp-oauth/login-status", { name: "fake" })).toMatchObject({ state: "error", code: "NOT_REQUIRED" })
    expect(await d.post("/api/mcp-oauth/login-status", { name: "never-started" })).toEqual({ state: "idle" })
    const bad = await fetch(`${d.base}/api/mcp-oauth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
    expect(bad.status).toBe(400)
  })

  it("退出授权：本地记录删掉（这个测试的授权服务器没有撤销接口，所以不撤销）", async () => {
    authorize({ access_token: "good-1", refresh_token: "rt-old", expires_in: 3600 })
    expect(await d.post("/api/mcp-oauth/logout", { name: "fake" })).toEqual({ ok: true, revoked: false })
    expect(fs.existsSync(path.join(mcpDir(), "oauth.json"))).toBe(true)
    expect(readOAuthRecord(mcpDir(), "fake")).toBeUndefined()
  })
})
