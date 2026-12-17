/**
 * 替用户把 Antigravity CLI（agy）装好、登录好。不依赖 Electron；env 由调用方传（要带上应用里配置的代理）。
 *
 * 安装 = 下载官方脚本（antigravity.google/cli/install.ps1 / install.sh）原样运行：
 * 脚本自己做 SHA512 校验、装到用户目录（不需要管理员）、再让 agy 把安装目录加进 PATH。
 * 我们不重复它的逻辑，只负责下载（走应用的代理）、运行，并用 findAgyBinary + agy --version 确认装好了。
 * 登录 = 跑 agy login：agy 自己打开浏览器并在本机端口等回调，我们只等它结束。
 */

import { spawn, type ChildProcess } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AGY_INSTALL_DOC_URL } from "../src/shared/channel-types"
import { AGY_MIN_VERSION, compareVersions } from "./agy-acp-map"
import { agyVersion, findAgyBinary, locateAgy, runAgy } from "./agy-cli"

export const AGY_INSTALL_URL = {
  windows: "https://antigravity.google/cli/install.ps1",
  unix: "https://antigravity.google/cli/install.sh",
} as const

/** agy 安装包约 300 MB，网络慢时要好几分钟 */
export const AGY_INSTALL_TIMEOUT_MS = 15 * 60_000
export const AGY_LOGIN_TIMEOUT_MS = 5 * 60_000

export interface AgyInstallResult {
  ok: boolean
  version?: string
  error?: string
  /** 本来就装好了，没有重新安装 */
  alreadyInstalled?: boolean
}

export interface AgyInstallDeps {
  platform?: NodeJS.Platform
  fetchImpl?: typeof fetch
  run?: typeof runAgy
  find?: () => string | undefined
  version?: (bin: string, env?: NodeJS.ProcessEnv) => Promise<string | undefined>
  tmpRoot?: string
  timeoutMs?: number
}

export interface AgyInstallCommand {
  command: string
  args: string[]
  /** 叠在调用方 env 上的额外环境变量 */
  env: Record<string, string>
}

/** 代理地址：只认 http(s)；Windows PowerShell 的 WebProxy 不支持 socks */
export function agyProxyFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const raw = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || ""
  const url = raw.trim()
  return /^https?:\/\//i.test(url) ? url : undefined
}

/**
 * 运行官方脚本的命令行。
 * Windows：脚本文本按 scriptblock 执行（和官方的 irm | iex 同一条路，不受 PowerShell 执行策略限制），
 * 先把代理设给 .NET（Windows PowerShell 5.1 不认 HTTPS_PROXY 环境变量，只认系统代理）。
 * macOS / Linux：bash 跑脚本，里面的 curl / wget 认环境变量里的代理。
 */
export function buildAgyInstallCommand(platform: NodeJS.Platform, scriptPath: string, proxyUrl?: string): AgyInstallCommand {
  if (platform !== "win32") return { command: "bash", args: [scriptPath], env: {} }
  // 命令行里不能出现双引号：Node 传参会把它转义成 \"，各版本 PowerShell 的处理不一致
  const command = [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}",
    "if ($env:LK_AGY_PROXY) { [System.Net.WebRequest]::DefaultWebProxy = New-Object System.Net.WebProxy($env:LK_AGY_PROXY, $true) }",
    "$text = [System.IO.File]::ReadAllText($env:LK_AGY_INSTALL_SCRIPT, [System.Text.Encoding]::UTF8)",
    // 用 . 而不是 &：脚本末尾靠 $script:stagingPayload 清理 300 MB 的下载缓存，& 会让它落在子作用域里清不到
    "try { . ([scriptblock]::Create($text)) } catch { Write-Output ('ERROR: ' + $_); exit 1 }",
  ].join("; ")
  return {
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", command],
    env: { LK_AGY_INSTALL_SCRIPT: scriptPath, ...(proxyUrl ? { LK_AGY_PROXY: proxyUrl } : {}) },
  }
}

const NETWORK_HINT = "请检查网络和代理（设置 → 网络）后重试"
const MANUAL_INSTALL_HINT = `请按官方安装说明手动安装：${AGY_INSTALL_DOC_URL}`

/** 把官方脚本的英文报错翻成能照着做的一句话；认不出来的原样给末尾几行 */
export function explainAgyInstallFailure(output: string, spawnError: string | undefined, platform: NodeJS.Platform): string {
  const text = output.trim()
  if (spawnError) {
    if (/执行超时/.test(spawnError)) return `安装超过 ${AGY_INSTALL_TIMEOUT_MS / 60_000} 分钟还没完成，已中止。安装包约 300 MB，${NETWORK_HINT}`
    if (/ENOENT/.test(spawnError)) {
      return platform === "win32"
        ? `找不到 PowerShell（powershell.exe），没法运行安装脚本。${MANUAL_INSTALL_HINT}`
        : `找不到 bash，没法运行安装脚本。${MANUAL_INSTALL_HINT}`
    }
    return `没能运行安装脚本：${spawnError}`
  }
  if (/Failed to download|Could not connect to the release server|Network or DNS/i.test(text)) return `连不上 Google 的下载服务器，没法下载 agy。${NETWORK_HINT}`
  if (/Checksum|Security Halt/i.test(text)) return "下载下来的 agy 没通过校验，已中止安装（文件可能在传输中损坏）。请重试"
  if (/Permission denied|Write Error|Failed to create staging/i.test(text)) return `没有权限写入 agy 的安装目录。请检查用户目录的写入权限，或${MANUAL_INSTALL_HINT}`
  if (/running scripts is disabled|ExecutionPolicy|PSSecurityException|UnauthorizedAccess/i.test(text)) return `系统策略（PowerShell 执行策略 / 安全软件）拦住了安装脚本。${MANUAL_INSTALL_HINT}`
  if (/Unsupported (CPU architecture|operating system|architecture)/i.test(text)) return "这台电脑的系统或 CPU 不在 Antigravity CLI 的支持范围内"
  const tail = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-4).join("\n")
  return tail ? `安装没有完成：${tail}` : `安装没有完成（脚本没有输出）。${MANUAL_INSTALL_HINT}`
}

let installing: Promise<AgyInstallResult> | undefined

/** 装 agy。同一时刻只跑一个：重复点击会拿到同一次安装的结果 */
export function installAgyCli(env: NodeJS.ProcessEnv, deps: AgyInstallDeps = {}): Promise<AgyInstallResult> {
  if (!installing) installing = runInstall(env, deps).finally(() => { installing = undefined })
  return installing
}

async function runInstall(env: NodeJS.ProcessEnv, deps: AgyInstallDeps): Promise<AgyInstallResult> {
  const platform = deps.platform ?? process.platform
  const find = deps.find ?? (() => findAgyBinary())
  const getVersion = deps.version ?? agyVersion
  const run = deps.run ?? runAgy

  const existing = find()
  if (existing) {
    const version = await getVersion(existing, env)
    // 官方脚本见到已有文件就直接退出，所以坏掉的 agy 重新安装也修不好，得先让用户删掉
    if (!version) return { ok: false, error: `${existing} 已经存在但运行不起来。请删除这个文件后再点安装` }
    return { ok: true, version, alreadyInstalled: true }
  }

  const url = platform === "win32" ? AGY_INSTALL_URL.windows : AGY_INSTALL_URL.unix
  let script: string
  try {
    const res = await (deps.fetchImpl ?? fetch)(url, { signal: AbortSignal.timeout(30_000) })
    if (!res.ok) return { ok: false, error: `下载安装脚本失败：HTTP ${res.status}（${url}）` }
    script = await res.text()
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, error: `连不上 Google，没法下载安装脚本（${msg}）。${NETWORK_HINT}` }
  }
  if (script.length < 200 || !script.includes("agy")) return { ok: false, error: `${url} 返回的内容不像安装脚本，已中止` }

  const dir = fs.mkdtempSync(path.join(deps.tmpRoot ?? os.tmpdir(), "agy-install-"))
  let output = ""
  let spawnError: string | undefined
  try {
    const file = path.join(dir, platform === "win32" ? "install.ps1" : "install.sh")
    fs.writeFileSync(file, script, "utf8")
    const cmd = buildAgyInstallCommand(platform, file, agyProxyFromEnv(env))
    const r = await run(cmd.command, cmd.args, { env: { ...env, ...cmd.env }, timeoutMs: deps.timeoutMs ?? AGY_INSTALL_TIMEOUT_MS })
    output = `${r.stdout}\n${r.stderr}`
    spawnError = r.spawnError
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) } catch { /* 临时目录，留着无妨 */ }
  }

  // 脚本的退出码不可靠（它会吞掉 agy install 的软警告），以「文件在、能跑」为准
  const bin = find()
  const version = bin ? await getVersion(bin, env) : undefined
  if (!bin || !version) return { ok: false, error: explainAgyInstallFailure(output, spawnError, platform) }
  if (compareVersions(version, AGY_MIN_VERSION) < 0) return { ok: false, error: `已安装 agy ${version}，但版本过旧（至少需要 ${AGY_MIN_VERSION}）` }
  return { ok: true, version }
}

// ── 登录 ──────────────────────────────────────────────

export interface AgyLoginResult {
  ok: boolean
  error?: string
}

export interface AgyLoginOptions {
  /** agy 打印出登录网址时调用（浏览器没自动弹出时，界面给用户一个手动打开的入口） */
  onUrl?: (url: string) => void
  timeoutMs?: number
  spawnFn?: typeof spawn
}

let loginChild: ChildProcess | undefined
/** 被取消的 agy login 进程：取消和重新发起可能前后脚，各次调用要分得清自己是不是被取消的 */
const cancelledLogins = new WeakSet<ChildProcess>()

/** 取消正在等待的登录（用户关了浏览器页面时） */
export function cancelAgyLogin(): void {
  if (!loginChild) return
  cancelledLogins.add(loginChild)
  loginChild.kill()
}

/** 跑 agy login：浏览器里完成授权后 agy 自己退出。再点一次会先取消上一次 */
export async function loginAgyCli(customPath: string | undefined, env: NodeJS.ProcessEnv, opts: AgyLoginOptions = {}): Promise<AgyLoginResult> {
  const found = await locateAgy(customPath, env)
  if (!found.ok) return { ok: false, error: found.error }

  cancelAgyLogin()
  const spawnFn = opts.spawnFn ?? spawn
  const child = spawnFn(found.bin, ["login"], { env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  loginChild = child

  let output = ""
  let urlSent = false
  const onData = (d: Buffer | string): void => {
    output += String(d)
    if (urlSent) return
    const url = output.match(/https?:\/\/\S+/)?.[0]
    if (url) { urlSent = true; opts.onUrl?.(url) }
  }
  child.stdout?.on("data", onData)
  child.stderr?.on("data", onData)

  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill() }, opts.timeoutMs ?? AGY_LOGIN_TIMEOUT_MS)
  const exit = await new Promise<{ code: number | null; error?: string }>((resolve) => {
    child.once("error", (e) => resolve({ code: null, error: e.message }))
    child.once("close", (code) => resolve({ code }))
  })
  clearTimeout(timer)
  if (loginChild === child) loginChild = undefined

  if (cancelledLogins.has(child)) return { ok: false, error: "已取消登录" }
  if (timedOut) return { ok: false, error: `等了 ${Math.max(1, Math.round((opts.timeoutMs ?? AGY_LOGIN_TIMEOUT_MS) / 60_000))} 分钟，还没在浏览器里完成登录，已取消。请重试` }
  if (exit.error) return { ok: false, error: `没能运行 agy login：${exit.error}` }
  if (exit.code === 0) return { ok: true }

  // 退出码不是 0 不一定没登上：以 agy 自己报的登录状态为准
  const status = await runAgy(found.bin, ["login", "--status"], { env, timeoutMs: 30_000 })
  if (status.code === 0) return { ok: true }
  const tail = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(-3).join("\n")
  return { ok: false, error: tail ? `登录没有完成：${tail}` : "登录没有完成" }
}
