/**
 * 一键安装 agy / 一键登录：安装 = 下载官方脚本原样运行，成败以「文件在、能跑」为准；登录 = 跑 agy login 等它结束。
 * 下载、运行、进程都用假的顶替（不联网、不真装、不打开浏览器）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const h = vi.hoisted(() => ({
  locateAgy: vi.fn(),
  runAgy: vi.fn(),
}))

vi.mock("../electron/agy-cli", () => ({
  findAgyBinary: () => undefined,
  agyVersion: async () => undefined,
  locateAgy: h.locateAgy,
  runAgy: h.runAgy,
}))

import {
  AGY_INSTALL_URL,
  agyProxyFromEnv,
  buildAgyInstallCommand,
  cancelAgyLogin,
  explainAgyInstallFailure,
  installAgyCli,
  loginAgyCli,
} from "../electron/agy-installer"
import { AGY_INSTALL_DOC_URL } from "../src/shared/channel-types"

const SCRIPT = `# fake agy installer\n${"echo agy\n".repeat(40)}`

function okFetch(body = SCRIPT, status = 200): typeof fetch {
  return vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch
}

describe("agyProxyFromEnv", () => {
  it("HTTPS_PROXY 优先，其次 HTTP_PROXY / ALL_PROXY", () => {
    expect(agyProxyFromEnv({ HTTPS_PROXY: "http://a:1", HTTP_PROXY: "http://b:2" })).toBe("http://a:1")
    expect(agyProxyFromEnv({ http_proxy: "http://b:2" })).toBe("http://b:2")
    expect(agyProxyFromEnv({ ALL_PROXY: "https://c:3" })).toBe("https://c:3")
  })

  it("没配 / 不是 http(s)（socks）：不用，免得 WebProxy 抛错", () => {
    expect(agyProxyFromEnv({})).toBeUndefined()
    expect(agyProxyFromEnv({ ALL_PROXY: "socks5://127.0.0.1:1080" })).toBeUndefined()
  })
})

describe("buildAgyInstallCommand", () => {
  it("Windows：powershell 把脚本当 scriptblock 跑（不受执行策略限制），脚本路径和代理走环境变量，命令行里没有双引号", () => {
    const c = buildAgyInstallCommand("win32", "C:\\tmp\\install.ps1", "http://127.0.0.1:7890")
    expect(c.command).toBe("powershell.exe")
    expect(c.args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"])
    const script = c.args[5]
    // 必须是点运行（. 而不是 &）：官方脚本靠 $script:stagingPayload 清理 300 MB 的下载缓存，& 会让缓存永远留在用户磁盘上（真机验证过）
    expect(script).toContain(". ([scriptblock]::Create($text))")
    expect(script).toContain("DefaultWebProxy")
    expect(script).not.toContain('"')
    expect(c.env).toEqual({ LK_AGY_INSTALL_SCRIPT: "C:\\tmp\\install.ps1", LK_AGY_PROXY: "http://127.0.0.1:7890" })
  })

  it("Windows 没配代理：不传 LK_AGY_PROXY", () => {
    expect(buildAgyInstallCommand("win32", "x.ps1").env).toEqual({ LK_AGY_INSTALL_SCRIPT: "x.ps1" })
  })

  it("macOS / Linux：bash 跑脚本，不加额外参数（官方 install.sh 不认未知参数）", () => {
    expect(buildAgyInstallCommand("linux", "/tmp/install.sh", "http://p:1")).toEqual({ command: "bash", args: ["/tmp/install.sh"], env: {} })
    expect(buildAgyInstallCommand("darwin", "/tmp/install.sh").command).toBe("bash")
  })
})

describe("explainAgyInstallFailure：官方脚本的英文报错翻成能照着做的话", () => {
  it.each([
    ["Fatal: Failed to download release manifest from https://x. Network or DNS issue?", "连不上 Google 的下载服务器"],
    ["Fatal: Could not connect to the release server to download the manifest.", "连不上 Google 的下载服务器"],
    ["Security Halt: Checksum verification failed.", "没通过校验"],
    ["Write Error: Permission denied or failed to write binary", "没有权限写入"],
    ["File install.ps1 cannot be loaded because running scripts is disabled", "系统策略"],
    ["Fatal: Unsupported CPU architecture.", "不在 Antigravity CLI 的支持范围"],
  ])("%s", (output, expected) => {
    expect(explainAgyInstallFailure(output, undefined, "win32")).toContain(expected)
  })

  it("起不来：找不到 PowerShell / bash；超时单独说", () => {
    expect(explainAgyInstallFailure("", "spawn powershell.exe ENOENT", "win32")).toContain("找不到 PowerShell")
    expect(explainAgyInstallFailure("", "spawn bash ENOENT", "linux")).toContain("找不到 bash")
    const timeout = explainAgyInstallFailure("", "执行超时：powershell.exe -NoProfile ...", "win32")
    expect(timeout).toContain("15 分钟")
    expect(timeout).not.toContain("NoProfile")
  })

  it("认不出来：原样给末尾几行；一行都没有也有话说", () => {
    expect(explainAgyInstallFailure("a\nb\nc\nd\ne\nf", undefined, "linux")).toBe("安装没有完成：c\nd\ne\nf")
    expect(explainAgyInstallFailure("  \n", undefined, "linux")).toContain("脚本没有输出")
  })

  it("让用户手动装的提示都指向安装说明网页：antigravity.google/cli 本身是安装脚本，浏览器打开只会下载一个叫 cli 的文件", () => {
    const manual = [
      explainAgyInstallFailure("", "spawn powershell.exe ENOENT", "win32"),
      explainAgyInstallFailure("", "spawn bash ENOENT", "linux"),
      explainAgyInstallFailure("Write Error: Permission denied", undefined, "linux"),
      explainAgyInstallFailure("running scripts is disabled", undefined, "win32"),
      explainAgyInstallFailure("", undefined, "win32"),
    ]
    for (const msg of manual) {
      expect(msg).toContain(AGY_INSTALL_DOC_URL)
      expect(msg).not.toContain("antigravity.google/cli")
    }
    expect(AGY_INSTALL_DOC_URL).toContain("/docs/")
  })
})

describe("installAgyCli", () => {
  let tmpRoot: string
  beforeEach(() => { tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-installer-test-")) })
  afterEach(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }) })

  it("已经装好了：不下载、不运行，直接告诉用户", async () => {
    const fetchImpl = okFetch()
    const run = vi.fn()
    const r = await installAgyCli({}, { platform: "win32", fetchImpl, run, find: () => "C:\\agy.exe", version: async () => "1.5.32", tmpRoot })
    expect(r).toEqual({ ok: true, version: "1.5.32", alreadyInstalled: true })
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it("文件在但跑不起来：官方脚本见到已有文件就退出，重装修不好，要明说让用户先删", async () => {
    const run = vi.fn()
    const r = await installAgyCli({}, { platform: "linux", fetchImpl: okFetch(), run, find: () => "/home/u/.local/bin/agy", version: async () => undefined, tmpRoot })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("/home/u/.local/bin/agy")
    expect(r.error).toContain("删除")
    expect(run).not.toHaveBeenCalled()
  })

  it("没装：下载官方脚本 → 落到临时文件 → 按平台运行（带代理）→ 装好后确认版本，临时文件清掉", async () => {
    const fetchImpl = okFetch()
    let installed = false
    let scriptOnDisk = ""
    const run = vi.fn(async (_cmd: string, _args: string[], opts: { env?: NodeJS.ProcessEnv }) => {
      scriptOnDisk = fs.readFileSync(String(opts.env?.LK_AGY_INSTALL_SCRIPT), "utf8")
      installed = true
      return { code: 0, stdout: "done", stderr: "" }
    })
    const r = await installAgyCli({ HTTPS_PROXY: "http://127.0.0.1:7890" }, {
      platform: "win32", fetchImpl, run: run as never, find: () => (installed ? "C:\\agy.exe" : undefined), version: async () => "1.6.0", tmpRoot,
    })
    expect(r).toEqual({ ok: true, version: "1.6.0" })
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(AGY_INSTALL_URL.windows)
    expect(scriptOnDisk).toBe(SCRIPT)
    const [cmd, args, opts] = run.mock.calls[0]
    expect(cmd).toBe("powershell.exe")
    expect(args).toContain("Bypass")
    expect(opts.env?.LK_AGY_PROXY).toBe("http://127.0.0.1:7890")
    expect(opts.env?.HTTPS_PROXY).toBe("http://127.0.0.1:7890")
    expect(fs.readdirSync(tmpRoot)).toEqual([])
  })

  it("macOS / Linux 下载 install.sh 用 bash 跑", async () => {
    let installed = false
    const run = vi.fn(async () => { installed = true; return { code: 0, stdout: "", stderr: "" } })
    const fetchImpl = okFetch()
    const r = await installAgyCli({}, { platform: "darwin", fetchImpl, run: run as never, find: () => (installed ? "/Users/u/.local/bin/agy" : undefined), version: async () => "1.5.40", tmpRoot })
    expect(r.ok).toBe(true)
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(AGY_INSTALL_URL.unix)
    expect((run.mock.calls[0] as unknown[])[0]).toBe("bash")
  })

  it("脚本退出码不可信：退出码非 0 但 agy 装上了也算成功", async () => {
    let installed = false
    const run = async () => { installed = true; return { code: 1, stdout: "", stderr: "agy install: warning" } }
    const r = await installAgyCli({}, { platform: "linux", fetchImpl: okFetch(), run: run as never, find: () => (installed ? "/a/agy" : undefined), version: async () => "1.5.32", tmpRoot })
    expect(r).toEqual({ ok: true, version: "1.5.32" })
  })

  it("连不上 Google（下载脚本就失败）：提示查网络和代理，不运行任何东西", async () => {
    const run = vi.fn()
    const fetchImpl = (async () => { throw new TypeError("fetch failed") }) as unknown as typeof fetch
    const r = await installAgyCli({}, { platform: "win32", fetchImpl, run, find: () => undefined, tmpRoot })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("代理")
    expect(r.error).toContain("fetch failed")
    expect(run).not.toHaveBeenCalled()
  })

  it("下载脚本 HTTP 500 / 内容不像脚本：中止，不运行", async () => {
    const run = vi.fn()
    const r500 = await installAgyCli({}, { platform: "win32", fetchImpl: okFetch("oops", 500), run, find: () => undefined, tmpRoot })
    expect(r500.error).toContain("HTTP 500")
    const html = await installAgyCli({}, { platform: "win32", fetchImpl: okFetch("<html>captive portal</html>"), run, find: () => undefined, tmpRoot })
    expect(html.error).toContain("不像安装脚本")
    expect(run).not.toHaveBeenCalled()
  })

  it("脚本跑完 agy 还是没装上：把脚本的报错翻译给用户", async () => {
    const run = async () => ({ code: 1, stdout: "", stderr: "Fatal: Failed to download binary from https://x. Network or DNS issue?" })
    const r = await installAgyCli({}, { platform: "win32", fetchImpl: okFetch(), run: run as never, find: () => undefined, tmpRoot })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("连不上 Google 的下载服务器")
    expect(fs.readdirSync(tmpRoot)).toEqual([])
  })

  it("装上了但版本低于最低要求：明说", async () => {
    let installed = false
    const run = async () => { installed = true; return { code: 0, stdout: "", stderr: "" } }
    const r = await installAgyCli({}, { platform: "linux", fetchImpl: okFetch(), run: run as never, find: () => (installed ? "/a/agy" : undefined), version: async () => "1.0.0", tmpRoot })
    expect(r.ok).toBe(false)
    expect(r.error).toContain("版本过旧")
  })

  it("同时点两次：只装一次，两个调用拿到同一个结果", async () => {
    let installed = false
    let release: () => void = () => {}
    const gate = new Promise<void>((r) => { release = r })
    const run = vi.fn(async () => { await gate; installed = true; return { code: 0, stdout: "", stderr: "" } })
    const deps = { platform: "linux" as const, fetchImpl: okFetch(), run: run as never, find: () => (installed ? "/a/agy" : undefined), version: async () => "1.5.32", tmpRoot }
    const a = installAgyCli({}, deps)
    const b = installAgyCli({}, deps)
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    release()
    expect(await a).toEqual({ ok: true, version: "1.5.32" })
    expect(await b).toEqual({ ok: true, version: "1.5.32" })
    expect(run).toHaveBeenCalledTimes(1)
  })
})

describe("loginAgyCli", () => {
  function fakeChild() {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: ReturnType<typeof vi.fn> }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.kill = vi.fn(() => { setImmediate(() => child.emit("close", null)); return true })
    return child
  }
  const URL = "https://accounts.google.com/o/oauth2/auth?client_id=abc&state=xyz"

  beforeEach(() => {
    h.locateAgy.mockReset()
    h.runAgy.mockReset()
    h.locateAgy.mockResolvedValue({ ok: true, bin: "C:\\agy.exe", version: "1.5.32" })
  })

  it("找不到 agy：原样返回原因，不起进程", async () => {
    h.locateAgy.mockResolvedValue({ ok: false, error: "没有找到 agy", fix: "install" })
    const spawnFn = vi.fn()
    const r = await loginAgyCli(undefined, {}, { spawnFn: spawnFn as never })
    expect(r).toEqual({ ok: false, error: "没有找到 agy" })
    expect(spawnFn).not.toHaveBeenCalled()
  })

  it("登录成功：跑 agy login，登录网址只回调一次，退出码 0 就算成功", async () => {
    const child = fakeChild()
    const spawnFn = vi.fn(() => child)
    const onUrl = vi.fn()
    const p = loginAgyCli("D:\\tools\\agy.exe", { HTTPS_PROXY: "http://p:1" }, { spawnFn: spawnFn as never, onUrl })
    await vi.waitFor(() => expect(spawnFn).toHaveBeenCalled())
    child.stdout.write(`Opening your browser...\n\n  ${URL}\n\nWaiting for sign-in`)
    child.stdout.write(" to complete...\n")
    await vi.waitFor(() => expect(onUrl).toHaveBeenCalled())
    child.emit("close", 0)
    expect(await p).toEqual({ ok: true })
    expect(onUrl).toHaveBeenCalledTimes(1)
    expect(onUrl).toHaveBeenCalledWith(URL)
    const [bin, args, opts] = spawnFn.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv; windowsHide: boolean }]
    expect(bin).toBe("C:\\agy.exe")
    expect(args).toEqual(["login"])
    expect(opts.windowsHide).toBe(true)
    expect(opts.env.HTTPS_PROXY).toBe("http://p:1")
    expect(h.locateAgy).toHaveBeenCalledWith("D:\\tools\\agy.exe", { HTTPS_PROXY: "http://p:1" })
    expect(h.runAgy).not.toHaveBeenCalled()
  })

  it("退出码非 0 但 login --status 说已登录：算成功", async () => {
    const child = fakeChild()
    h.runAgy.mockResolvedValue({ code: 0, stdout: "signed in", stderr: "" })
    const p = loginAgyCli(undefined, {}, { spawnFn: (() => child) as never })
    await vi.waitFor(() => expect(h.locateAgy).toHaveBeenCalled())
    await new Promise((r) => setImmediate(r))
    child.emit("close", 1)
    expect(await p).toEqual({ ok: true })
    expect(h.runAgy).toHaveBeenCalledWith("C:\\agy.exe", ["login", "--status"], expect.anything())
  })

  it("退出码非 0 且没登上：带上 agy 的最后几行输出", async () => {
    const child = fakeChild()
    h.runAgy.mockResolvedValue({ code: 1, stdout: "", stderr: "not signed in" })
    const p = loginAgyCli(undefined, {}, { spawnFn: (() => child) as never })
    await vi.waitFor(() => expect(h.locateAgy).toHaveBeenCalled())
    await new Promise((r) => setImmediate(r))
    child.stderr.write("Error: access_denied\n")
    await new Promise((r) => setImmediate(r))
    child.emit("close", 1)
    const r = await p
    expect(r.ok).toBe(false)
    expect(r.error).toContain("access_denied")
  })

  it("一直没人在浏览器里授权：到点杀掉进程并说明", async () => {
    const child = fakeChild()
    const r = await loginAgyCli(undefined, {}, { spawnFn: (() => child) as never, timeoutMs: 20 })
    expect(child.kill).toHaveBeenCalled()
    expect(r.ok).toBe(false)
    expect(r.error).toContain("已取消")
    expect(r.error).toContain("分钟")
  })

  it("用户点取消：杀掉进程，返回「已取消登录」", async () => {
    const child = fakeChild()
    const p = loginAgyCli(undefined, {}, { spawnFn: (() => child) as never })
    await vi.waitFor(() => expect(h.locateAgy).toHaveBeenCalled())
    await new Promise((r) => setImmediate(r))
    cancelAgyLogin()
    expect(await p).toEqual({ ok: false, error: "已取消登录" })
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(h.runAgy).not.toHaveBeenCalled()
  })

  it("再点一次登录：先取消上一次，新的一次不受影响", async () => {
    const first = fakeChild()
    const second = fakeChild()
    const children = [first, second]
    const spawnFn = vi.fn(() => children.shift()!)
    const p1 = loginAgyCli(undefined, {}, { spawnFn: spawnFn as never })
    await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(1))
    const p2 = loginAgyCli(undefined, {}, { spawnFn: spawnFn as never })
    expect(await p1).toEqual({ ok: false, error: "已取消登录" })
    await vi.waitFor(() => expect(spawnFn).toHaveBeenCalledTimes(2))
    second.emit("close", 0)
    expect(await p2).toEqual({ ok: true })
  })

  it("进程起不来：说明原因", async () => {
    const child = fakeChild()
    const p = loginAgyCli(undefined, {}, { spawnFn: (() => child) as never })
    await vi.waitFor(() => expect(h.locateAgy).toHaveBeenCalled())
    await new Promise((r) => setImmediate(r))
    child.emit("error", new Error("spawn EACCES"))
    const r = await p
    expect(r.ok).toBe(false)
    expect(r.error).toContain("EACCES")
  })
})
