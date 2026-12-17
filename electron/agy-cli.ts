/**
 * agy 命令行的薄封装：找可执行文件、读版本 / 额度 / 模型清单。
 * 不依赖 Electron；env 由调用方传（要带上应用里配置的代理）。
 */

import { execFile } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
  AGY_MIN_VERSION, agyAuthLabel, applyAgyAuthEnv, compareVersions, formatAgyQuota, parseAgyModels, parseAgyUsage, parseAgyVersion,
  planAgyAuth, validateSessionModels,
  type AgyAuthPlan, type AgyQuotaBucket,
} from "./agy-acp-map"
import { AcpClient, AcpProcessError, AcpRpcError } from "./acp-client"
import type { AgentResource, AgyCliFix } from "../src/shared/channel-types"

export interface AgyRunResult {
  code: number | null
  stdout: string
  stderr: string
  /** 起不来（找不到文件、超时被杀） */
  spawnError?: string
}

/** 官方安装脚本的默认落点：Windows %LOCALAPPDATA%\agy\bin，macOS/Linux ~/.local/bin */
export function defaultAgyDirs(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string[] {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.join(home, "AppData", "Local")
    return [path.join(local, "agy", "bin")]
  }
  return [path.join(home, ".local", "bin"), "/usr/local/bin", "/opt/homebrew/bin"]
}

/** 候选路径：用户指定了就只认它；否则先 PATH，再官方默认目录（GUI 启动的应用可能还没拿到安装脚本刚加进 PATH 的目录） */
export function agyCandidates(
  customPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
): string[] {
  const custom = customPath?.trim()
  if (custom) return [custom]
  const names = platform === "win32" ? ["agy.exe"] : ["agy"]
  const dirs = [...(env.PATH ?? env.Path ?? "").split(platform === "win32" ? ";" : ":"), ...defaultAgyDirs(platform, env, home)]
    .map((d) => d.trim())
    .filter(Boolean)
  const out: string[] = []
  for (const d of dirs) {
    for (const n of names) {
      const p = path.join(d, n)
      if (!out.includes(p)) out.push(p)
    }
  }
  return out
}

export function findAgyBinary(
  customPath?: string,
  exists: (p: string) => boolean = (p) => { try { return fs.statSync(p).isFile() } catch { return false } },
): string | undefined {
  return agyCandidates(customPath).find(exists)
}

export function runAgy(bin: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<AgyRunResult> {
  return new Promise((resolve) => {
    execFile(bin, args, {
      env: opts.env ?? process.env,
      timeout: opts.timeoutMs ?? 30_000,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
    }, (err, stdout, stderr) => {
      if (!err) return resolve({ code: 0, stdout, stderr })
      const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string }
      if (typeof e.code === "number") return resolve({ code: e.code, stdout, stderr })
      resolve({ code: null, stdout, stderr, spawnError: e.killed ? `执行超时：agy ${args.join(" ")}` : e.message })
    })
  })
}

export async function agyVersion(bin: string, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const r = await runAgy(bin, ["--version"], { env, timeoutMs: 15_000 })
  return r.code === 0 ? parseAgyVersion(r.stdout) : undefined
}

export async function agyModels(bin: string, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; models: { id: string; label: string }[]; error?: string }> {
  const r = await runAgy(bin, ["models"], { env, timeoutMs: 45_000 })
  if (r.code !== 0) return { ok: false, models: [], error: (r.spawnError ?? r.stderr.trim()) || `agy models 退出码 ${r.code}` }
  const models = parseAgyModels(r.stdout)
  return models.length > 0 ? { ok: true, models } : { ok: false, models: [], error: "agy 没有返回模型清单（连不上 Google 或未登录）" }
}

export async function agyUsage(bin: string, env?: NodeJS.ProcessEnv): Promise<{ ok: boolean; buckets: AgyQuotaBucket[]; error?: string }> {
  const r = await runAgy(bin, ["usage", "--json"], { env, timeoutMs: 45_000 })
  if (r.code !== 0) return { ok: false, buckets: [], error: (r.spawnError ?? r.stderr.trim()) || `agy usage 退出码 ${r.code}` }
  const buckets = parseAgyUsage(r.stdout)
  return { ok: true, buckets }
}

export interface AgyCheckResult {
  ok: boolean
  /** 展示在设置页账号位的一句话 */
  info?: string
  error?: string
  /** 失败时应用能替用户补的那一步（装 agy / 登录），界面据此显示一键按钮 */
  fix?: AgyCliFix
}

/**
 * 设置页「验证」：可执行文件在不在、版本够不够、登录有没有效（用 usage 一并拿到额度）。
 * `agy login --status` 同样要联网校验令牌：连不上 Google 时它退出码 1 且文案是 EOF，
 * 那是网络问题不是没登录，所以这里以 usage 为准，失败了再用 login --status 的文案区分原因。
 */
export async function checkAgy(customPath: string | undefined, env?: NodeJS.ProcessEnv): Promise<AgyCheckResult> {
  const found = await locateAgy(customPath, env)
  if (!found.ok) return found
  return checkAgyLogin(found.bin, found.version, env)
}

type LocatedAgy = { ok: true; bin: string; version: string } | { ok: false; error: string; fix?: AgyCliFix }

export async function locateAgy(customPath: string | undefined, env?: NodeJS.ProcessEnv): Promise<LocatedAgy> {
  const bin = findAgyBinary(customPath)
  if (!bin) {
    // 用户自己填的路径不对不归应用装：只有「留空找默认位置」找不到时才给一键安装
    if (customPath?.trim()) return { ok: false, error: `找不到 agy：${customPath.trim()}` }
    return { ok: false, error: "没有找到 agy（Antigravity CLI）", fix: "install" }
  }
  const version = await agyVersion(bin, env)
  if (!version) return { ok: false, error: `${bin} 无法运行（agy --version 失败）` }
  if (compareVersions(version, AGY_MIN_VERSION) < 0) {
    return { ok: false, error: `agy 版本 ${version} 过旧（至少需要 ${AGY_MIN_VERSION}），请先升级` }
  }
  return { ok: true, bin, version }
}

// ── 非座席认证：Gemini API Key / Google Cloud ──────────────────

export type GeminiKeyCheck = { ok: true; note?: string } | { ok: false; error: string }

const GEMINI_API_ORIGIN = "https://generativelanguage.googleapis.com"

/**
 * 直接问 Gemini API 这个 key 能不能用（列 1 个模型，不消耗 token）。
 * agy 的 authenticate 只检查 key 非空，key 无效要等第一轮回合才暴露，所以设置页要自己验。
 * 自定义网关（baseUrl）不一定实现了列模型接口：404 / 405 / 501 视为跳过，不当成 key 无效。
 */
export async function checkGeminiApiKey(
  apiKey: string,
  opts: { baseUrl?: string; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<GeminiKeyCheck> {
  const custom = opts.baseUrl?.trim()
  const origin = (custom || GEMINI_API_ORIGIN).replace(/\/+$/, "")
  const doFetch = opts.fetchImpl ?? fetch
  let res: Response
  try {
    res = await doFetch(`${origin}/v1beta/models?pageSize=1`, {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    })
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: `连不上${custom ? "自定义网关" : " Google"}，没法确认 Key 是否有效（${msg}）。请检查网络和代理（设置 → 网络）` }
  }
  if (res.ok) return { ok: true }
  const body = await res.text().catch(() => "")
  let detail = body.trim().slice(0, 200)
  try {
    const j = JSON.parse(body) as { error?: { message?: string } }
    if (j.error?.message) detail = j.error.message
  } catch { /* 非 JSON：用原文 */ }
  if (res.status === 429) return { ok: true, note: "Key 有效，但当前被限流" }
  if (custom && [404, 405, 501].includes(res.status)) return { ok: true, note: "网关没有列模型接口，未校验 Key" }
  if (res.status === 400 || res.status === 401) return { ok: false, error: `API Key 无效：${detail || `HTTP ${res.status}`}` }
  if (res.status === 403) return { ok: false, error: `这个 Key 没有访问 Gemini API 的权限：${detail || "HTTP 403"}` }
  return { ok: false, error: `Gemini API 返回 HTTP ${res.status}${detail ? `：${detail}` : ""}` }
}

export type AgyProbeResult =
  | { ok: true; models: { id: string; label: string }[] }
  | { ok: false; error: string }

/**
 * 起一个短命的 agy acp：initialize → authenticate → session/new，看认证被不被接受、能列出哪些模型。
 * api-key / gcp 模式下 `agy models` 走的是座席登录，列不出这个认证方式下的模型，只能这样取。
 */
export async function probeAgyAuth(
  bin: string,
  plan: AgyAuthPlan,
  env: NodeJS.ProcessEnv,
  /** 起 agy 的命令行参数；测试用来换成「node 跑假 agy」 */
  args: string[] = ["acp"],
): Promise<AgyProbeResult> {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-probe-"))
  const client = new AcpClient({ command: bin, args, cwd, env: applyAgyAuthEnv(env, plan), clientInfo: { name: "lk-harness", version: "1" } })
  try {
    await client.initialize(30_000)
    if (plan.methodId) await client.authenticate(plan.methodId, plan.meta, 30_000)
    const res = await client.newSession({ cwd, mcpServers: [] }, 60_000)
    const checked = validateSessionModels(res)
    if (!checked.ok) return { ok: false, error: checked.error }
    return { ok: true, models: checked.models.map((m) => ({ id: m.modelId, label: m.name?.trim() || m.modelId })) }
  } catch (e: unknown) {
    if (e instanceof AcpRpcError || e instanceof AcpProcessError) return { ok: false, error: e.message }
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  } finally {
    client.kill()
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      client.exited.then(() => undefined, () => undefined),
      new Promise<void>((r) => { timer = setTimeout(r, 3_000) }),
    ])
    if (timer) clearTimeout(timer)
    try { fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* 临时目录，留着无妨 */ }
  }
}

/** 设置页「验证」：按资源配置的认证方式检查。login 沿用 checkAgy（含额度）；api-key / gcp 走 probe（api-key 再单独验 key） */
export async function checkAgyResource(
  resource: Pick<AgentResource, "cliPath" | "authMode" | "apiKey" | "baseUrl" | "gcpProject" | "gcpLocation">,
  env?: NodeJS.ProcessEnv,
  deps: { fetchImpl?: typeof fetch } = {},
): Promise<AgyCheckResult> {
  const plan = planAgyAuth(resource)
  if (plan.error) return { ok: false, error: plan.error }
  const found = await locateAgy(resource.cliPath, env)
  if (!found.ok) return found
  if (plan.mode === "login") return checkAgyLogin(found.bin, found.version, env)

  if (plan.mode === "api-key") {
    const key = await checkGeminiApiKey(String(plan.meta?.apiKey ?? ""), { baseUrl: resource.baseUrl, fetchImpl: deps.fetchImpl })
    if (!key.ok) return { ok: false, error: key.error }
  }
  const probe = await probeAgyAuth(found.bin, plan, env ?? process.env)
  if (!probe.ok) return { ok: false, error: probe.error }
  return { ok: true, info: `agy ${found.version} · ${agyAuthLabel(plan.mode)} · ${probe.models.length} 个模型` }
}

async function checkAgyLogin(bin: string, version: string, env?: NodeJS.ProcessEnv): Promise<AgyCheckResult> {
  const usage = await agyUsage(bin, env)
  if (usage.ok) {
    const quota = formatAgyQuota(usage.buckets)
    return { ok: true, info: `agy ${version}${quota ? ` · ${quota}` : ""}` }
  }
  const status = await runAgy(bin, ["login", "--status"], { env, timeoutMs: 30_000 })
  const text = `${status.stderr}\n${status.stdout}\n${usage.error ?? ""}`
  if (/\bEOF\b|dial tcp|timeout|no such host|ECONN|TLS/i.test(text)) {
    return { ok: false, error: "连不上 Google 服务，没法确认登录状态。请检查网络和代理（设置 → 网络）后再验证" }
  }
  return { ok: false, error: "agy 还没有登录或登录已失效", fix: "login" }
}
