import * as http from "node:http"
import { randomBytes } from "node:crypto"
import { LOOP_WAIT_PATH, formatLoopWaitResponse, type LoopWaitResult } from "../src/shared/loop-protocol.js"

/**
 * 单次请求连续对话的等待接口：模型用 Shell 执行 curl 来这里等下一条消息。
 * 只监听本机回环地址；每个 run 一个随机口令，口令对应一个等待处理函数，run 结束就注销，旧命令再来只会得到 error。
 * 响应一律 200 + 带标记的正文：curl -s 在 HTTP 报错时也会照样把正文打出来，但状态码会让一部分调用方当成失败，
 * 模型要读的是正文第一行的标记，所以不靠状态码。
 */

export type LoopWaitHandler = (signal: AbortSignal) => Promise<LoopWaitResult>

export interface LoopWaitRegistration {
  port: number
  token: string
  /** 注销口令：之后再用这个口令来等，得到 error。已经挂着的等待由处理函数自己的 signal 收尾 */
  dispose(): void
}

const handlers = new Map<string, LoopWaitHandler>()
let server: http.Server | null = null
let starting: Promise<number> | null = null

function reply(res: http.ServerResponse, result: LoopWaitResult): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" })
  res.end(formatLoopWaitResponse(result))
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1")
  if (req.method !== "GET" || url.pathname !== LOOP_WAIT_PATH) {
    res.writeHead(404).end()
    return
  }
  const handler = handlers.get(url.searchParams.get("token") ?? "")
  if (!handler) {
    reply(res, { kind: "error", reason: "等待通道已失效（口令无效或本次连续对话已结束）" })
    return
  }
  // curl 被杀（run 取消、Shell 工具被中止）时连接断开：把挂着的等待也掐掉，别让它继续替一个已经没人读的客户端领消息
  const ac = new AbortController()
  res.on("close", () => {
    if (!res.writableEnded) ac.abort()
  })
  let result: LoopWaitResult
  try {
    result = await handler(ac.signal)
  } catch (e: unknown) {
    result = { kind: "error", reason: `等待出错：${e instanceof Error ? e.message : String(e)}` }
  }
  reply(res, result)
}

function startServer(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const s = http.createServer((req, res) => { void handle(req, res) })
    // 默认的请求/空闲超时会把挂着的等待掐掉
    s.requestTimeout = 0
    s.timeout = 0
    s.keepAliveTimeout = 5_000
    s.once("error", reject)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      if (addr && typeof addr === "object") {
        server = s
        s.removeListener("error", reject)
        resolve(addr.port)
      } else {
        s.close()
        reject(new Error("等待接口没有拿到端口"))
      }
    })
  })
}

/** 懒启动：第一个单次请求的 run 拉起时才开；启动失败不缓存，下次再试 */
export function ensureLoopWaitServer(): Promise<number> {
  if (server && server.listening) return Promise.resolve((server.address() as { port: number }).port)
  if (!starting) {
    starting = startServer().finally(() => { starting = null })
  }
  return starting
}

export async function registerLoopWait(handler: LoopWaitHandler): Promise<LoopWaitRegistration> {
  const port = await ensureLoopWaitServer()
  const token = randomBytes(16).toString("hex")
  handlers.set(token, handler)
  return {
    port,
    token,
    dispose: () => { handlers.delete(token) },
  }
}

/** 应用退出 / 测试收尾：关掉接口并清空口令 */
export async function stopLoopWaitServer(): Promise<void> {
  handlers.clear()
  const s = server
  server = null
  if (!s) return
  await new Promise<void>((resolve) => {
    s.close(() => resolve())
    s.closeAllConnections?.()
  })
}
