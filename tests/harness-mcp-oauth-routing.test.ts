import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  buildSdkMcpServers,
  deleteHarnessMcpServer,
  harnessMcpStoreDir,
  initHarnessMcpStore,
  listHarnessMcpOAuthStates,
  routeOAuthMcpThroughProxy,
  saveHarnessMcpServer,
  CLAW_MCP_KEY,
} from "../src/shared/harness-mcp-store"
import { MCP_OAUTH_KEY_HEADER, normalizeMcpUrl, readOAuthRecord, readOrCreateProxyKey, saveOAuthRecord, type McpOAuthRecord } from "../src/shared/mcp-oauth"

const URL_A = "https://mcp.vercel.com"

let root: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-oauth-route-"))
  initHarnessMcpStore(root)
  saveHarnessMcpServer("vercel", { url: URL_A, headers: { "X-Team": "t1" }, type: "http" })
  saveHarnessMcpServer("plain-url", { url: "https://other.example.com/mcp", headers: { Authorization: "Bearer static" } })
  saveHarnessMcpServer("local-cmd", { command: "npx", args: ["-y", "some-mcp"] })
})
afterEach(() => {
  initHarnessMcpStore("")
  fs.rmSync(root, { recursive: true, force: true })
})

const rec = (over: Partial<McpOAuthRecord> = {}): McpOAuthRecord => ({
  serverUrl: normalizeMcpUrl(URL_A), resource: URL_A, tokenEndpoint: "https://x/token", clientId: "c",
  tokens: { access_token: "a", refresh_token: "r" }, obtainedAt: 1, authorizedAt: 1, ...over,
})
const authorize = (name = "vercel", over: Partial<McpOAuthRecord> = {}): void => saveOAuthRecord(harnessMcpStoreDir(), name, rec(over))

describe("已授权的 OAuth MCP 走本地代理", () => {
  it("没授权过：配置原样给会话", () => {
    const s = buildSdkMcpServers(4321, false, "interactive", false, "sk")
    expect(s.vercel).toEqual({ url: URL_A, headers: { "X-Team": "t1" }, type: "http" })
  })

  it("已授权：url 换成 daemon 代理地址，只带本机密钥头；用户配的 headers 由代理转发，不再给会话；其余字段保留", () => {
    authorize()
    const s = buildSdkMcpServers(4321, false, "interactive", false, "sk")
    expect(s.vercel).toEqual({
      url: "http://127.0.0.1:4321/mcp-oauth/vercel",
      headers: { [MCP_OAUTH_KEY_HEADER]: readOrCreateProxyKey(harnessMcpStoreDir()) },
      type: "http",
    })
    // 没授权的 URL MCP、命令型 MCP、内置 MCP 都不受影响
    expect(s["plain-url"]).toEqual({ url: "https://other.example.com/mcp", headers: { Authorization: "Bearer static" } })
    expect(s["local-cmd"]).toEqual({ command: "npx", args: ["-y", "some-mcp"] })
    expect(String((s[CLAW_MCP_KEY] as { url: string }).url)).toContain("http://127.0.0.1:4321/")
  })

  it("名字里有特殊字符也编码进路径", () => {
    saveHarnessMcpServer("my mcp/ü", { url: URL_A })
    authorize("my mcp/ü")
    const s = buildSdkMcpServers(4321, false, "interactive", false, "sk")
    expect(s["my mcp/ü"].url).toBe(`http://127.0.0.1:4321/mcp-oauth/${encodeURIComponent("my mcp/ü")}`)
  })

  it("授权失效（expired）：保持原配置，让它按原样报 401，不挂一个注定失败的代理", () => {
    authorize("vercel", { needsReauth: true })
    expect(buildSdkMcpServers(4321, false, "interactive", false, "sk").vercel.url).toBe(URL_A)
  })

  it("授权之后把地址改了：不再算已授权（旧 token 不会发给新地址）", () => {
    authorize()
    saveHarnessMcpServer("vercel", { url: "https://mcp.vercel.com/v2" })
    expect(buildSdkMcpServers(4321, false, "interactive", false, "sk").vercel.url).toBe("https://mcp.vercel.com/v2")
  })

  it("拿不到 daemon 端口时不改写（没有代理可连）", () => {
    authorize()
    expect(buildSdkMcpServers(null, false, "interactive", false, "sk").vercel.url).toBe(URL_A)
  })

  it("访客只开放点名的 MCP：没点名的不会因为已授权而冒出来", () => {
    authorize()
    expect("vercel" in buildSdkMcpServers(4321, false, "visitor", false, "sk", ["plain-url"])).toBe(false)
    expect(buildSdkMcpServers(4321, false, "visitor", false, "sk", ["vercel"]).vercel.url).toBe("http://127.0.0.1:4321/mcp-oauth/vercel")
  })

  it("routeOAuthMcpThroughProxy 可单个服务用（设置页查工具走同一条路）", () => {
    authorize()
    const routed = routeOAuthMcpThroughProxy(4321, { vercel: { url: URL_A } })
    expect(routed.vercel.url).toBe("http://127.0.0.1:4321/mcp-oauth/vercel")
  })
})

describe("授权状态与清理", () => {
  it("listHarnessMcpOAuthStates：只列出有授权记录的 URL MCP，带 authorized / expired", () => {
    expect(listHarnessMcpOAuthStates()).toEqual({})
    authorize()
    expect(listHarnessMcpOAuthStates()).toEqual({ vercel: "authorized" })
    authorize("vercel", { needsReauth: true })
    expect(listHarnessMcpOAuthStates()).toEqual({ vercel: "expired" })
  })

  it("删除 MCP 配置时授权记录一起删（同名重建不会继承旧授权）", () => {
    authorize()
    expect(deleteHarnessMcpServer("vercel")).toBe(true)
    expect(readOAuthRecord(harnessMcpStoreDir(), "vercel")).toBeUndefined()
    saveHarnessMcpServer("vercel", { url: URL_A })
    expect(listHarnessMcpOAuthStates()).toEqual({})
  })
})
