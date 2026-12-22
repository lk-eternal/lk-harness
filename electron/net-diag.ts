import http2 from "node:http2"
import { errorMonitor } from "node:events"
import { syncBuiltinESMExports } from "node:module"

/**
 * SDK 到 Cursor 的 HTTP/2 长连接诊断：只旁听，不改行为。
 *
 * 背景：SDK 内部日志导不出来，连接什么时候断、谁先关、断的时候有多少个会话的流挂在上面，一直是黑箱。
 * 而每次断线重连都会让 Cursor 新开一个请求（用量表里多一行），所以要把这些记进 app.log。
 * 做法：包一层 http2.connect，对命中主机的会话挂监听，连接建立、GOAWAY、关闭（带寿命、原因、
 * 距最后一次收到数据多久）、较长或异常关闭的流都记一行。监听都是旁路的（errorMonitor 不会吞掉原本没人处理的 error）。
 */

export type NetDiagLevel = "INFO" | "WARN"

export interface Http2DiagOptions {
  log: (level: NetDiagLevel, message: string) => void
  /** 只盯命中的主机；默认 Cursor 的 API 域名 */
  hostFilter?: (host: string) => boolean
  now?: () => number
  /** 流存活超过这么久，正常关闭时也记一行；异常关闭不受限。默认 30 秒 */
  minStreamLogMs?: number
  /** 抽样 socket 已收字节数的间隔，用来估算「最后一次收到数据距断开多久」。默认 5 秒 */
  sampleMs?: number
  /** 被包装的模块（测试注入）。默认 node:http2 */
  mod?: typeof http2
}

const PATCHED = Symbol.for("lk-harness.http2-diag")

const CODE_NAMES: Record<number, string> = {
  0: "NO_ERROR", 1: "PROTOCOL_ERROR", 2: "INTERNAL_ERROR", 3: "FLOW_CONTROL_ERROR", 4: "SETTINGS_TIMEOUT",
  5: "STREAM_CLOSED", 6: "FRAME_SIZE_ERROR", 7: "REFUSED_STREAM", 8: "CANCEL", 9: "COMPRESSION_ERROR",
  10: "CONNECT_ERROR", 11: "ENHANCE_YOUR_CALM", 12: "INADEQUATE_SECURITY", 13: "HTTP_1_1_REQUIRED",
}

export const CURSOR_HOST_RE = /(^|\.)cursor\.(sh|com)$/i

function codeName(code: number | undefined): string {
  return code === undefined ? "?" : `${CODE_NAMES[code] ?? "UNKNOWN"}(${code})`
}

function hostOf(authority: unknown): string | undefined {
  try { return new URL(String(authority)).hostname } catch { return undefined }
}

function errText(e: unknown): string {
  if (!e) return ""
  const err = e as { code?: unknown; message?: unknown }
  return [err.code, err.message].filter((x) => typeof x === "string" && x).join(" ") || String(e)
}

const secs = (ms: number) => Math.max(0, Math.round(ms / 1000))

interface Ctx {
  log: Http2DiagOptions["log"]
  now: () => number
  minStreamLogMs: number
  sampleMs: number
  seq: number
}

function watch(session: http2.ClientHttp2Session, host: string, ctx: Ctx): void {
  const id = ++ctx.seq
  const born = ctx.now()
  let connected = false
  let addr = ""
  let streamSeq = 0
  let active = 0
  let peak = 0
  let abnormalStreams = 0
  let inFlightAtTrouble: number | undefined
  let lastBytes = -1
  let lastDataAt = born
  let goaway: string | undefined
  let error: string | undefined
  let peerEnded = false
  let done = false

  const trouble = () => { if (inFlightAtTrouble === undefined) inFlightAtTrouble = active }
  const sample = () => {
    try {
      const b = session.socket.bytesRead
      if (b !== lastBytes) { lastBytes = b; lastDataAt = ctx.now() }
    } catch { /* socket 已经销毁 */ }
  }
  const timer = setInterval(sample, ctx.sampleMs)
  timer.unref?.()

  session.once("connect", () => {
    connected = true
    try {
      const s = session.socket
      addr = `local=${s.localAddress}:${s.localPort} remote=${s.remoteAddress}:${s.remotePort}`
    } catch { /* ignore */ }
    sample()
    ctx.log("INFO", `[net] h2 #${id} 连接已建立 ${host} ${addr} 耗时 ${ctx.now() - born}ms alpn=${session.alpnProtocol ?? "?"}`)
  })
  session.on("goaway", (code: number, lastStreamId: number) => {
    trouble()
    goaway = `GOAWAY ${codeName(code)} lastStream=${lastStreamId}`
    ctx.log(code === 0 ? "INFO" : "WARN", `[net] h2 #${id} 收到 ${goaway}，连接已存活 ${secs(ctx.now() - born)}s，在途流 ${active}`)
  })
  session.on(errorMonitor, (e: unknown) => { trouble(); error = errText(e) })
  try {
    session.socket.on("end", () => { trouble(); peerEnded = true })
  } catch { /* ignore */ }
  session.once("close", () => {
    if (done) return
    done = true
    clearInterval(timer)
    sample()
    const now = ctx.now()
    const inFlight = Math.max(inFlightAtTrouble ?? 0, active)
    const reasons = [
      error && `错误 ${error}`,
      goaway,
      peerEnded && "对端先关(FIN)",
    ].filter(Boolean)
    const abnormal = !!error || !connected || inFlight > 0 || abnormalStreams > 0
    ctx.log(
      abnormal ? "WARN" : "INFO",
      `[net] h2 #${id} 连接关闭 ${host} ${connected ? "" : "（未建立成功）"}寿命 ${secs(now - born)}s；`
      + `原因: ${reasons.length ? reasons.join("；") : "无错误、无 GOAWAY（本地正常关闭，或被对端/中间设备直接断开）"}；`
      + `共开过 ${streamSeq} 个流，同时最多 ${peak} 个，断开时在途 ${inFlight} 个，异常关闭 ${abnormalStreams} 个；`
      + `约 ${secs(now - lastDataAt)}s 前最后一次收到数据`,
    )
  })

  const origRequest = session.request
  session.request = function (this: unknown, ...args: Parameters<typeof origRequest>) {
    const stream = origRequest.apply(session, args)
    try {
      const n = ++streamSeq
      const t0 = ctx.now()
      const path = String((args[0] as Record<string, unknown> | undefined)?.[":path"] ?? "")
      active++
      if (active > peak) peak = active
      let streamError: string | undefined
      stream.on(errorMonitor, (e: unknown) => { streamError = errText(e) })
      stream.once("close", () => {
        active--
        const dur = ctx.now() - t0
        const rst = stream.rstCode
        // aborted 单独出现不算异常：服务端正常结束时本端发送侧还开着就会带上它
        const abnormal = (rst !== undefined && rst !== 0) || streamError !== undefined
        if (abnormal) abnormalStreams++
        if (!abnormal && !stream.aborted && dur < ctx.minStreamLogMs) return
        ctx.log(
          abnormal ? "WARN" : "INFO",
          `[net] h2 #${id} 流 #${n} 关闭 ${path} 时长 ${secs(dur)}s rst=${codeName(rst)}${stream.aborted ? " aborted" : ""}`
          + `${streamError ? ` 错误 ${streamError}` : ""}；连接已存活 ${secs(ctx.now() - born)}s，约 ${secs(ctx.now() - lastDataAt)}s 前最后一次收到数据`,
        )
      })
    } catch { /* 诊断出错不能影响请求 */ }
    return stream
  } as typeof session.request
}

/** 包装 http2.connect。重复安装是空操作；返回的函数用来还原 */
export function installHttp2Diag(opts: Http2DiagOptions): () => void {
  const mod = opts.mod ?? http2
  const current = mod.connect as typeof mod.connect & { [PATCHED]?: true }
  if (current[PATCHED]) return () => undefined
  const ctx: Ctx = {
    log: opts.log,
    now: opts.now ?? Date.now,
    minStreamLogMs: opts.minStreamLogMs ?? 30_000,
    sampleMs: opts.sampleMs ?? 5_000,
    seq: 0,
  }
  const filter = opts.hostFilter ?? ((h: string) => CURSOR_HOST_RE.test(h))
  const original = mod.connect
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const session = (original as (...a: unknown[]) => http2.ClientHttp2Session).apply(this, args)
    try {
      const host = hostOf(args[0])
      if (host && filter(host)) watch(session, host, ctx)
    } catch { /* 诊断出错不能影响连接 */ }
    return session
  } as typeof mod.connect & { [PATCHED]?: true }
  wrapped[PATCHED] = true
  mod.connect = wrapped
  // SDK 的 ESM 构建是 import * as http2，读的是内置模块的 ESM 视图；得同步过去才看得到包装
  syncBuiltinESMExports()
  return () => {
    if (mod.connect === wrapped) {
      mod.connect = original
      syncBuiltinESMExports()
    }
  }
}
