/**
 * 拉起 agy acp 进程并建好（或恢复）一个会话，不依赖 Electron，单测用假 agy 直接跑。
 *
 * 要点（都是对真 agy 1.5.32 实测出来的）：
 * - 拉模型清单偶发失败（oauth2.googleapis.com EOF），此时 session/new 照样成功但响应里没有 models，
 *   后面发 prompt 会得到「failed to construct executor: plan model not specified」。所以每次建 / 恢复都校验 models，缺了就换个进程重来。
 * - 优先 session/resume 续会话；恢复后要显式 set_model，别信恢复出来的模型状态。
 * - session/load 会把历史整段重放成 update，不用它。
 */

import { AcpClient, AcpProcessError, AcpRpcError, type AcpClientHandlers, type AcpMcpServer, type AcpModelInfo } from "./acp-client"
import { pickAgyModel, validateSessionModels } from "./agy-acp-map"

export interface OpenAgySessionParams {
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
  cwd: string
  mcpServers: AcpMcpServer[]
  systemPromptAppend: string
  /** 非座席登录的认证：initialize 之后、建会话之前调 authenticate。失败直接抛（不重试、不退回座席） */
  auth?: { methodId: string; meta?: Record<string, unknown>; label?: string }
  /** 有就先尝试恢复；失败（agy 里已经没有这个会话）退回新建，并在结果里说明 */
  resumeSessionId?: string
  /** 想用的模型 id；auto / 空 / 不在清单里 = 沿用 agy 默认 */
  wantedModel?: string
  handlers: AcpClientHandlers
  /** 拉不到模型清单时重试前的等待；长度即重试次数（默认 1.5s、4s，共 3 次尝试） */
  retryDelaysMs?: number[]
  sleep?: (ms: number) => Promise<void>
  log?: (level: "INFO" | "WARN", message: string) => void
}

export interface OpenedAgySession {
  client: AcpClient
  sessionId: string
  resumed: boolean
  /** 想恢复但没恢复成：原因（调用方据此用镜像历史冷启动） */
  resumeFailure?: string
  models: AcpModelInfo[]
  /** 当前生效的模型 id */
  modelId?: string
  agentVersion?: string
}

const DEFAULT_RETRY_DELAYS_MS = [1_500, 4_000]

/** agy 明确拒绝了认证（key 没给 / ADC 读不到凭据）：配置问题，重试没用 */
export class AgyAuthRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AgyAuthRejectedError"
  }
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** 丢弃一个用不上的 agy 进程：杀掉并等它真退出（Windows 上进程会锁住工作目录），最多等 3 秒 */
async function discardClient(client: AcpClient): Promise<void> {
  client.kill()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<void>((r) => { timer = setTimeout(r, 3_000) })
  try {
    await Promise.race([client.exited.then(() => undefined, () => undefined), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function openAgySession(p: OpenAgySessionParams): Promise<OpenedAgySession> {
  const delays = p.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS
  const sleep = p.sleep ?? defaultSleep
  const log = p.log ?? (() => undefined)
  let lastError = "未知错误"

  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) {
      log("WARN", `agy 会话建立失败（${lastError}），${Math.round(delays[attempt - 1] / 100) / 10}s 后第 ${attempt + 1} 次尝试`)
      await sleep(delays[attempt - 1])
    }
    const client = new AcpClient({
      command: p.command,
      args: p.args,
      cwd: p.cwd,
      env: p.env,
      clientInfo: { name: "lk-harness", version: "1" },
      ...p.handlers,
    })
    try {
      const init = await client.initialize()
      if (p.auth) {
        try {
          await client.authenticate(p.auth.methodId, p.auth.meta)
        } catch (e: unknown) {
          // 进程级失败（崩了 / 超时）照常走重试；agy 明确拒绝认证的不能重试，更不能退回座席
          if (e instanceof AcpRpcError) {
            throw new AgyAuthRejectedError(`${p.auth.label ? `${p.auth.label} ` : ""}认证失败：${e.message}`)
          }
          throw e
        }
      }
      let resumeFailure: string | undefined
      let resumed = false
      let res

      if (p.resumeSessionId) {
        try {
          res = await client.resumeSession({
            sessionId: p.resumeSessionId,
            cwd: p.cwd,
            mcpServers: p.mcpServers,
            systemPromptAppend: p.systemPromptAppend,
          })
          resumed = true
        } catch (e: unknown) {
          if (!(e instanceof AcpRpcError)) throw e
          resumeFailure = e.message
          log("WARN", `agy 会话 ${p.resumeSessionId} 恢复失败（${e.message}），改为新建`)
        }
      }
      if (!res) {
        res = await client.newSession({ cwd: p.cwd, mcpServers: p.mcpServers, systemPromptAppend: p.systemPromptAppend })
      }

      const checked = validateSessionModels(res)
      if (!checked.ok) {
        lastError = checked.error
        await discardClient(client)
        continue
      }

      // 恢复出来的会话一律显式 set_model；新会话只有点名了不同于默认的模型才设
      const wanted = pickAgyModel(checked.models, p.wantedModel)
      const target = resumed ? (wanted ?? checked.current ?? checked.models[0]?.modelId) : wanted
      let modelId = checked.current
      if (target && (resumed || target !== checked.current)) {
        try {
          await client.setModel(res.sessionId, target)
          modelId = target
        } catch (e: unknown) {
          log("WARN", `agy set_model(${target}) 失败，沿用 ${checked.current ?? "默认模型"}：${e instanceof Error ? e.message : String(e)}`)
        }
      }
      return {
        client,
        sessionId: res.sessionId,
        resumed,
        ...(resumeFailure ? { resumeFailure } : {}),
        models: checked.models,
        modelId,
        agentVersion: init.agentInfo?.version,
      }
    } catch (e: unknown) {
      await discardClient(client)
      lastError = e instanceof Error ? e.message : String(e)
      // 只有「进程出问题」值得重试；协议层的明确拒绝（参数错、不支持）重试也一样
      if (!(e instanceof AcpProcessError)) throw e
    }
  }
  throw new Error(`agy 会话建立失败：${lastError}`)
}
