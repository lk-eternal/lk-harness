/**
 * 设置页「验证」背后的两个探测：直接问 Gemini API 这个 key 能不能用；起一个短命的 agy acp 看认证被不被接受、能列出哪些模型。
 * agy 用 tests/fixtures/fake-agy.mjs 顶替（不联网、不扣额度）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { planAgyAuth } from "../electron/agy-acp-map"
import { checkAgyResource, checkGeminiApiKey, probeAgyAuth } from "../electron/agy-cli"

const FAKE_AGY = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-agy.mjs")

function jsonResponse(status: number, body: unknown): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status })
}

describe("checkGeminiApiKey：直接验 key", () => {
  it("有效：列 1 个模型，key 放在 x-goog-api-key 头里，走官方地址", async () => {
    const fetchImpl = vi.fn(async (..._a: unknown[]) => jsonResponse(200, { models: [] }))
    const r = await checkGeminiApiKey("AIza-good", { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(r).toEqual({ ok: true })
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit]
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1")
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("AIza-good")
    expect(url).not.toContain("AIza-good")
  })

  it("key 无效（400 API_KEY_INVALID）：明确说 Key 无效，带上 Google 的原话", async () => {
    const fetchImpl = async () => jsonResponse(400, { error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } })
    const r = await checkGeminiApiKey("bad", { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(r).toEqual({ ok: false, error: "API Key 无效：API key not valid. Please pass a valid API key." })
  })

  it("403：key 有效但没有访问 Gemini API 的权限", async () => {
    const fetchImpl = async () => jsonResponse(403, { error: { message: "Generative Language API has not been used in project 123" } })
    const r = await checkGeminiApiKey("k", { fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.error).toContain("没有访问 Gemini API 的权限")
    expect(r.ok === false && r.error).toContain("has not been used in project")
  })

  it("429：被限流说明 key 是认的，算有效并提示", async () => {
    const r = await checkGeminiApiKey("k", { fetchImpl: (async () => jsonResponse(429, "slow down")) as unknown as typeof fetch })
    expect(r).toEqual({ ok: true, note: "Key 有效，但当前被限流" })
  })

  it("连不上：不能说 key 无效，提示查网络和代理", async () => {
    const r = await checkGeminiApiKey("k", { fetchImpl: (async () => { throw new TypeError("fetch failed") }) as unknown as typeof fetch })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.error).toContain("连不上")
    expect(r.ok === false && r.error).toContain("代理")
    expect(r.ok === false && r.error).not.toContain("无效")
  })

  it("自定义网关：用它的地址（去掉尾部斜杠）；网关没有列模型接口（404）不当成 key 无效", async () => {
    const fetchImpl = vi.fn(async (..._a: unknown[]) => jsonResponse(404, "not found"))
    const r = await checkGeminiApiKey("k", { baseUrl: "https://gw.example.com/", fetchImpl: fetchImpl as unknown as typeof fetch })
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe("https://gw.example.com/v1beta/models?pageSize=1")
    expect(r).toEqual({ ok: true, note: "网关没有列模型接口，未校验 Key" })
  })

  it("官方地址的 404 照常算失败", async () => {
    const r = await checkGeminiApiKey("k", { fetchImpl: (async () => jsonResponse(404, "nope")) as unknown as typeof fetch })
    expect(r.ok).toBe(false)
    expect(r.ok === false && r.error).toContain("HTTP 404")
  })
})

describe("probeAgyAuth：起 agy acp 验认证、取模型", () => {
  let tmp: string
  let logFile: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-test-"))
    logFile = path.join(tmp, "calls.jsonl")
  })
  afterEach(() => {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* 临时目录 */ }
  })

  const env = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...process.env, FAKE_AGY_LOG: logFile, ...extra })
  const calls = (): { method: string; params: Record<string, any> }[] =>
    fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
  const probe = (plan: ReturnType<typeof planAgyAuth>, e: NodeJS.ProcessEnv) => probeAgyAuth(process.execPath, plan, e, [FAKE_AGY])

  it("API Key：先 authenticate（key 在 _meta 里）再建会话，返回模型清单", async () => {
    const r = await probe(planAgyAuth({ authMode: "api-key", apiKey: "AIza-x", baseUrl: "http://gw.local" }), env())
    expect(r.ok).toBe(true)
    expect(r.ok && r.models.map((m) => m.id)).toEqual(["gemini-4-hydrogen-high", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low"])
    expect(r.ok && r.models[0].label).toBe("Gemini 4 Hydrogen (High)")
    const all = calls()
    const auth = all.find((c) => c.method === "authenticate")!
    expect(auth.params).toMatchObject({ methodId: "gemini-api-key", _meta: { apiKey: "AIza-x" } })
    expect(auth.params.env.GOOGLE_GEMINI_BASE_URL).toBe("http://gw.local")
    expect(all.findIndex((c) => c.method === "authenticate")).toBeLessThan(all.findIndex((c) => c.method === "session/new"))
  })

  it("Google Cloud：走 agent-platform，项目 / 区域进环境变量", async () => {
    const r = await probe(planAgyAuth({ authMode: "gcp", gcpProject: "my-proj", gcpLocation: "us-central1" }), env())
    expect(r.ok).toBe(true)
    const auth = calls().find((c) => c.method === "authenticate")!
    expect(auth.params.methodId).toBe("agent-platform")
    expect(auth.params.env).toMatchObject({ GOOGLE_CLOUD_PROJECT: "my-proj", GOOGLE_CLOUD_LOCATION: "us-central1" })
  })

  it("座席登录：不调 authenticate", async () => {
    const r = await probe(planAgyAuth({}), env())
    expect(r.ok).toBe(true)
    expect(calls().some((c) => c.method === "authenticate")).toBe(false)
  })

  it("agy 拒绝认证：把它的原话带回来", async () => {
    const r = await probe(planAgyAuth({ authMode: "gcp", gcpProject: "p" }), env({ FAKE_AGY_AUTH_FAIL: "Couldn't sign in: could not find default credentials" }))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error).toContain("could not find default credentials")
    // 认证被拒就不往下建会话
    expect(calls().some((c) => c.method === "session/new")).toBe(false)
  })

  it("拉不到模型清单（连不上 Google 的常见表现）：报错，不返回空清单", async () => {
    const r = await probe(planAgyAuth({ authMode: "api-key", apiKey: "k" }), env({ FAKE_AGY_NO_MODELS: "1", FAKE_AGY_STATE: path.join(tmp, "state.json") }))
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error).toContain("模型清单")
  })

  it("探测完不留进程和临时目录", async () => {
    const before = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("agy-probe-") && !n.startsWith("agy-probe-test-")).length
    await probe(planAgyAuth({}), env())
    const after = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("agy-probe-") && !n.startsWith("agy-probe-test-")).length
    expect(after).toBeLessThanOrEqual(before)
  })
})

describe("checkAgyResource：配置缺东西时不用找 agy 就能说清楚", () => {
  it("API Key 模式没填 key", async () => {
    const r = await checkAgyResource({ authMode: "api-key" })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error).toContain("API Key")
  })

  it("Google Cloud 模式没填项目", async () => {
    const r = await checkAgyResource({ authMode: "gcp" })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error).toContain("项目")
  })
})

describe("checkAgyResource：失败时标出应用能替用户补的那一步（fix）", () => {
  it("用户手填的路径找不到：是填错了，不给一键安装", async () => {
    const r = await checkAgyResource({ cliPath: path.join(os.tmpdir(), "agy-no-such-dir", "agy.exe") })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.error).toContain("找不到 agy")
    expect(r).not.toHaveProperty("fix")
  })

  it("agy 能运行但没登录：fix = login", async () => {
    // 用 node 顶替 agy：node --version 有版本号，而 usage --json / login --status 对它都会失败，效果等同「没登录」
    const r = await checkAgyResource({ cliPath: process.execPath })
    expect(r).toMatchObject({ ok: false, fix: "login" })
  })
})
