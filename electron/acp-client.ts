/**
 * ACP（Agent Client Protocol）最小客户端：拉起一个 ACP 服务端子进程（agy acp），走 stdio 上的 ndjson JSON-RPC。
 *
 * 只实现 LK Harness 用得到的部分：initialize / session/new / session/resume / session/prompt /
 * session/cancel / session/set_model / session/set_config_option，以及服务端发来的
 * session/update（通知）和 session/request_permission（请求）。
 * 一个进程可以挂多个会话，但宿主按「一会话一进程」用（进程内存 ~200MB，换来互不拖累）。
 */

import { spawn, type ChildProcess } from "node:child_process"

export interface AcpMcpHttpServer {
  type: "http" | "sse"
  name: string
  url: string
  headers: { name: string; value: string }[]
}

/** ACP 标准的 stdio MCP 写法（agy 是否接受未实测，用户自己的 stdio MCP 才会走到） */
export interface AcpMcpStdioServer {
  name: string
  command: string
  args: string[]
  env: { name: string; value: string }[]
}

export type AcpMcpServer = AcpMcpHttpServer | AcpMcpStdioServer

export interface AcpModelInfo {
  modelId: string
  name?: string
  description?: string
}

export interface AcpSessionResult {
  sessionId: string
  /** 模型清单；agy 偶发拉不到时整段缺失，调用方必须自己校验 */
  models?: { availableModels?: AcpModelInfo[]; currentModelId?: string }
  modes?: { availableModes?: { id: string; name?: string }[]; currentModeId?: string }
  configOptions?: unknown[]
}

export interface AcpUsage {
  inputTokens?: number
  outputTokens?: number
  cachedReadTokens?: number
  thoughtTokens?: number
  totalTokens?: number
}

export interface AcpPromptResult {
  stopReason: string
  usage?: AcpUsage
}

export interface AcpUpdate {
  sessionUpdate?: string
  [key: string]: unknown
}

export interface AcpPermissionOption {
  optionId: string
  name?: string
  kind?: string
}

export interface AcpPermissionRequest {
  sessionId: string
  /** 被请求许可的工具调用；agy 在标准字段外还带 name / args */
  toolCall: AcpUpdate & { toolCallId?: string; name?: string; args?: unknown; kind?: string; title?: string; rawInput?: unknown }
  options: AcpPermissionOption[]
}

export type AcpPermissionVerdict = "allow" | "deny"

export interface AcpClientHandlers {
  onUpdate?(sessionId: string | undefined, update: AcpUpdate): void
  /** 返回 allow / deny；抛错或未提供时按拒绝处理 */
  onPermission?(req: AcpPermissionRequest): AcpPermissionVerdict | Promise<AcpPermissionVerdict>
  onStderr?(chunk: string): void
}

export interface AcpClientOptions extends AcpClientHandlers {
  command: string
  args?: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  clientInfo?: { name: string; version: string }
}

export class AcpRpcError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message)
    this.name = "AcpRpcError"
  }
}

export class AcpProcessError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AcpProcessError"
  }
}

interface Pending {
  method: string
  resolve(value: unknown): void
  reject(err: Error): void
  timer?: NodeJS.Timeout
}

const STDERR_TAIL_MAX = 4000

/** 按权限选项的 kind 把 allow / deny 翻译成要回给服务端的 optionId */
export function pickPermissionOption(options: readonly AcpPermissionOption[], verdict: AcpPermissionVerdict): string | undefined {
  const wanted = verdict === "allow" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"]
  for (const kind of wanted) {
    const hit = options.find((o) => o.kind === kind)
    if (hit) return hit.optionId
  }
  const byId = options.find((o) => o.optionId === (verdict === "allow" ? "allow" : "deny"))
  return byId?.optionId
}

export class AcpClient {
  readonly child: ChildProcess
  /** 进程退出（含被 kill）后 resolve；不会 reject */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>

  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private buf = ""
  private stderrTail = ""
  private closed = false
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null

  constructor(private readonly opts: AcpClientOptions) {
    this.child = spawn(opts.command, opts.args ?? [], {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    })
    this.child.stdout?.setEncoding("utf8")
    this.child.stderr?.setEncoding("utf8")
    this.child.stdout?.on("data", (chunk: string) => this.onStdout(chunk))
    this.child.stderr?.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_MAX)
      this.opts.onStderr?.(chunk)
    })
    // 对端已关管道时写 stdin 会抛 EPIPE：交给退出流程统一收尾
    this.child.stdin?.on("error", () => { /* 由 exit 处理 */ })
    this.exited = new Promise((resolve) => {
      let settled = false
      const done = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return
        settled = true
        this.exitInfo = { code, signal }
        this.closed = true
        this.failAll(new AcpProcessError(this.exitMessage(code, signal)))
        resolve({ code, signal })
      }
      this.child.once("exit", (code, signal) => done(code, signal))
      this.child.once("error", (err) => {
        this.stderrTail += `\n${err.message}`
        done(null, null)
      })
    })
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get isClosed(): boolean {
    return this.closed
  }

  /** 最近的 stderr 尾巴（排障 / 失败文案用） */
  get stderr(): string {
    return this.stderrTail
  }

  private exitMessage(code: number | null, signal: NodeJS.Signals | null): string {
    const tail = this.stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 300)
    const how = signal ? `信号 ${signal}` : `退出码 ${code ?? "未知"}`
    return `agy 进程已退出（${how}）${tail ? `：${tail}` : ""}`
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer)
      p.reject(err)
      this.pending.delete(id)
    }
  }

  private send(msg: Record<string, unknown>): void {
    if (this.closed || !this.child.stdin?.writable) return
    this.child.stdin.write(`${JSON.stringify(msg)}\n`)
  }

  private onStdout(chunk: string): void {
    this.buf += chunk
    let nl = this.buf.indexOf("\n")
    while (nl >= 0) {
      const line = this.buf.slice(0, nl).trim()
      this.buf = this.buf.slice(nl + 1)
      if (line) this.onLine(line)
      nl = this.buf.indexOf("\n")
    }
  }

  private onLine(line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return // 非 JSON 的输出（日志之类）忽略
    }
    const id = msg.id
    const method = typeof msg.method === "string" ? msg.method : undefined

    // 响应：有 id、没有 method
    if (!method && typeof id === "number") {
      const p = this.pending.get(id)
      if (!p) return
      this.pending.delete(id)
      if (p.timer) clearTimeout(p.timer)
      const err = msg.error as { code?: number; message?: string; data?: unknown } | undefined
      if (err) p.reject(new AcpRpcError(err.message ?? "ACP 请求失败", err.code ?? -1, err.data))
      else p.resolve(msg.result)
      return
    }
    if (!method) return

    const params = (msg.params ?? {}) as Record<string, unknown>
    if (method === "session/update") {
      const update = params.update as AcpUpdate | undefined
      if (update) {
        try {
          this.opts.onUpdate?.(typeof params.sessionId === "string" ? params.sessionId : undefined, update)
        } catch { /* 回调出错不能拖垮协议循环 */ }
      }
      return
    }
    if (method === "session/request_permission" && id !== undefined) {
      void this.answerPermission(id, params)
      return
    }
    // 其它服务端请求：礼貌地回「不支持」，免得对端一直等
    if (id !== undefined) {
      this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } })
    }
  }

  private async answerPermission(id: unknown, params: Record<string, unknown>): Promise<void> {
    const options = (Array.isArray(params.options) ? params.options : []) as AcpPermissionOption[]
    const req: AcpPermissionRequest = {
      sessionId: typeof params.sessionId === "string" ? params.sessionId : "",
      toolCall: (params.toolCall ?? {}) as AcpPermissionRequest["toolCall"],
      options,
    }
    let verdict: AcpPermissionVerdict = "deny"
    try {
      if (this.opts.onPermission) verdict = await this.opts.onPermission(req)
    } catch {
      verdict = "deny"
    }
    const optionId = pickPermissionOption(options, verdict)
    this.send({
      jsonrpc: "2.0",
      id,
      result: { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } },
    })
  }

  /** 发请求等响应；timeoutMs 缺省不超时（prompt 回合可能很久，由调用方的空闲看门狗负责） */
  request<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
    if (this.closed) {
      return Promise.reject(new AcpProcessError(this.exitInfo ? this.exitMessage(this.exitInfo.code, this.exitInfo.signal) : "agy 进程已关闭"))
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { method, resolve: resolve as (v: unknown) => void, reject }
      if (timeoutMs && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id)
          reject(new AcpProcessError(`ACP 请求超时：${method}（${Math.round(timeoutMs / 1000)}s）`))
        }, timeoutMs)
      }
      this.pending.set(id, entry)
      this.send({ jsonrpc: "2.0", id, method, params })
    })
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, params })
  }

  async initialize(timeoutMs = 30_000): Promise<{ agentInfo?: { name?: string; version?: string }; authMethods?: unknown[]; agentCapabilities?: unknown }> {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: this.opts.clientInfo ?? { name: "lk-harness", version: "0" },
    }, timeoutMs)
  }

  /**
   * 选定认证方式（initialize 返回的 authMethods 里的 id）。agy 实测（1.5.32）：
   * - gemini-api-key：key 取自 _meta.apiKey 或进程环境 GEMINI_API_KEY；两处都没有 → RPC 错误（-32602）
   * - agent-platform：用 ADC，project / location 取自环境 GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_LOCATION；读不到凭据 → RPC 错误（-32603）
   * 不调用则沿用本机已登录的账号（座席）。key 是否真有效，要等第一轮回合才会知道。
   */
  authenticate(methodId: string, meta?: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    return this.request("authenticate", { methodId, ...(meta ? { _meta: meta } : {}) }, timeoutMs)
  }

  newSession(params: { cwd: string; mcpServers: AcpMcpServer[]; systemPromptAppend?: string }, timeoutMs = 60_000): Promise<AcpSessionResult> {
    return this.request("session/new", {
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: params.systemPromptAppend } } } } : {}),
    }, timeoutMs)
  }

  async resumeSession(
    params: { sessionId: string; cwd: string; mcpServers: AcpMcpServer[]; systemPromptAppend?: string },
    timeoutMs = 60_000,
  ): Promise<AcpSessionResult> {
    const r = await this.request<Partial<AcpSessionResult>>("session/resume", {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      ...(params.systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: params.systemPromptAppend } } } } : {}),
    }, timeoutMs)
    return { ...r, sessionId: r.sessionId ?? params.sessionId }
  }

  prompt(sessionId: string, text: string): Promise<AcpPromptResult> {
    return this.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    })
  }

  /** 取消当前回合（通知，无响应）；回合会以 stopReason=cancelled 结束 */
  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId })
  }

  setModel(sessionId: string, modelId: string, timeoutMs = 30_000): Promise<unknown> {
    return this.request("session/set_model", { sessionId, modelId }, timeoutMs)
  }

  setConfigOption(sessionId: string, configId: string, value: string, timeoutMs = 30_000): Promise<unknown> {
    return this.request("session/set_config_option", { sessionId, configId, value }, timeoutMs)
  }

  /**
   * 结束进程；幂等。
   * Windows 上 child.kill() 只杀 agy 自己，它为 run_command 起的 shell 会变成孤儿，所以按进程树杀（taskkill /T）。
   */
  kill(): void {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return
    try { this.child.stdin?.end() } catch { /* ignore */ }
    const pid = this.child.pid
    if (process.platform === "win32" && pid) {
      try {
        const tk = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
        tk.on("error", () => { try { this.child.kill() } catch { /* ignore */ } })
        return
      } catch { /* 退回 child.kill */ }
    }
    try { this.child.kill() } catch { /* ignore */ }
  }
}
