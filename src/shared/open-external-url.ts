import { spawn } from "node:child_process"

/** 用系统默认浏览器打开 http(s) 链接；daemon 是纯 Node 进程，没有 Electron 的 shell.openExternal */
export function openExternalUrl(url: string): Promise<void> {
  let parsed: URL
  try { parsed = new URL(url) } catch { return Promise.reject(new Error("链接无效")) }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return Promise.reject(new Error("只允许打开 http(s) 链接"))

  const [cmd, args]: [string, string[]] = process.platform === "win32"
    ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
    : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]]
  return new Promise((resolve, reject) => {
    // 不经 shell：链接里的 & 不会被当成命令分隔符
    const child = spawn(cmd, args, { stdio: "ignore", detached: true, windowsHide: true })
    child.once("error", reject)
    child.once("spawn", () => { child.unref(); resolve() })
  })
}
