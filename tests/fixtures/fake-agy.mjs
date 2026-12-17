#!/usr/bin/env node
/**
 * 假 `agy acp` 服务端：照真 agy 1.5.x 的实测行为回放 ACP（ndjson JSON-RPC over stdio）。
 * 只给测试用，不联网、不扣额度。行为由环境变量和 prompt 里的指令词控制：
 *
 * 环境变量
 *   FAKE_AGY_LOG            把收到的 initialize / session/new / session/resume / session/prompt 参数逐行写到这个 jsonl
 *   FAKE_AGY_STATE          状态文件（json）路径：记已建的 session，供 session/resume 判断是否存在，也给「前 N 次拉不到模型」计数
 *   FAKE_AGY_NO_MODELS      前 N 次 session/new|resume 的响应里不带 models（模拟 fetchAvailableModels 偶发失败）
 *   FAKE_AGY_NO_RESUME      session/resume 一律报「找不到会话」
 *   FAKE_AGY_AUTH_FAIL      authenticate 一律报这段错误（RPC -32602）
 *
 * authenticate 会把 methodId、_meta 和几个相关环境变量（GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL / GOOGLE_CLOUD_*）写进 FAKE_AGY_LOG
 *
 * prompt 指令词（prompt 文本里出现即触发，大小写敏感）
 *   [fail-inband]   回一段「failed to construct executor」文本（agy 的账号 / 模型失败是这么表现的）
 *   [flake-inband]  同上，但只有本进程第一次收到时失败（瞬时失败，重试即好）
 *   [cmd]           发 run_command 的权限请求；允许则 tool_call 完成并回文字，拒绝则无声结束（真 agy 就是这样）
 *   [mcp:Server/Tool]  发 call_mcp_tool 的权限请求（args 带 ServerName / ToolName / Arguments）
 *   [web]           发 search_web：不问权限，直接完成
 *   [steps]         发 update_steps（任务清单）
 *   [slow]          一直不结束，直到收到 session/cancel（以 cancelled 收尾）或一条带 [finish] 的插话（以 end_turn 收尾）。
 *                   回合进行中再来一个 session/prompt = 插话（真 agy 的实测语义）：上一个 prompt 立刻以 end_turn 返回，
 *                   回合继续，由最后一个 prompt 收尾；插话的正文回成 "steered:<原文>"，插话里带 [quiet] 则不回任何文字
 *   [fail-exec]     回 agent executor error（API Key 无效时真 agy 的表现：带内文本、end_turn）
 *   [crash]         回合中途进程崩溃（退出码 3）
 *   [silent]        回合立刻 end_turn，一个字也不回
 *   其余            回 "reply:<prompt 原文>"，分两块流出
 */

import * as fs from "node:fs"

const logPath = process.env.FAKE_AGY_LOG
const statePath = process.env.FAKE_AGY_STATE

function log(method, params) {
  if (!logPath) return
  fs.appendFileSync(logPath, `${JSON.stringify({ method, params })}\n`)
}

let memState = { sessions: [], noModelsUsed: 0 }
function loadState() {
  if (!statePath) return memState
  try { return JSON.parse(fs.readFileSync(statePath, "utf8")) } catch { return { sessions: [], noModelsUsed: 0 } }
}
function saveState(s) {
  if (statePath) fs.writeFileSync(statePath, JSON.stringify(s))
  else memState = s
}

const MODELS = {
  availableModels: [
    { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
    { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
    { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  ],
  currentModelId: "gemini-4-hydrogen-high",
}

function write(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}
function respond(id, result) { write({ jsonrpc: "2.0", id, result }) }
function fail(id, code, message) { write({ jsonrpc: "2.0", id, error: { code, message } }) }
function update(sessionId, u) { write({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } }) }

let flaked = false
let nextServerId = 9000
const awaitingPermission = new Map()
/** 挂着的 [slow] 回合：lastId 是当前要用来收尾的那个 prompt 的请求 id */
let holding = null

function askPermission(sessionId, toolCall) {
  const id = nextServerId++
  return new Promise((resolve) => {
    awaitingPermission.set(id, resolve)
    write({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
      },
    })
  })
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const USAGE = { inputTokens: 15000, outputTokens: 12, cachedReadTokens: 0, thoughtTokens: 3, totalTokens: 15012 }

async function runPrompt(id, params) {
  const sessionId = params.sessionId
  const text = (params.prompt ?? []).map((b) => b.text ?? "").join("\n")
  update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [] })

  if (text.includes("[crash]")) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "starting" } })
    await sleep(20)
    process.exit(3)
  }
  if (text.includes("[slow]")) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } })
    // 不在这里等：回合挂着，由后面的 session/cancel 或插话收尾
    holding = { sessionId, lastId: id }
    return
  }
  if (text.includes("[fail-exec]")) {
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "\n⚠️ agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key., Status: INVALID_ARGUMENT, Details: [{\"reason\":\"API_KEY_INVALID\"}]" },
    })
    respond(id, { stopReason: "end_turn", usage: USAGE })
    return
  }
  if (text.includes("[silent]")) {
    respond(id, { stopReason: "end_turn", usage: USAGE })
    return
  }
  // 只在本进程第一次收到时失败：模拟「瞬时网络失败，重试就好」
  if (text.includes("[flake-inband]") && !flaked) {
    flaked = true
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠️ failed to construct executor: plan model not specified" } })
    respond(id, { stopReason: "end_turn", usage: USAGE })
    return
  }
  if (text.includes("[fail-inband]")) {
    update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠️ failed to construct executor: plan model not specified" } })
    respond(id, { stopReason: "end_turn", usage: USAGE })
    return
  }

  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking about it" } })

  if (text.includes("[steps]")) {
    update(sessionId, {
      sessionUpdate: "tool_call", toolCallId: "t-steps", name: "update_steps", title: "update_steps", kind: "other", status: "in_progress",
      args: { steps: [{ title: "写代码", status: "in_progress" }, { title: "跑测试", status: "pending" }] },
    })
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t-steps", status: "completed" })
  }
  if (text.includes("[web]")) {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t-web", name: "search_web", title: "search_web", kind: "search", status: "in_progress", args: { query: "weather" } })
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t-web", status: "completed" })
  }

  const mcp = /\[mcp:([^/\]]+)\/([^\]]+)\]/.exec(text)
  const wantsCmd = text.includes("[cmd]")
  if (wantsCmd || mcp) {
    const toolCall = wantsCmd
      ? { toolCallId: "t-perm", name: "run_command", title: "run_command", kind: "execute", status: "pending", args: { CommandLine: "echo hi" } }
      : { toolCallId: "t-perm", name: "call_mcp_tool", title: "call_mcp_tool", kind: "other", status: "pending", args: { ServerName: mcp[1], ToolName: mcp[2], Arguments: { q: "x" } } }
    update(sessionId, { sessionUpdate: "tool_call", ...toolCall })
    const outcome = await askPermission(sessionId, toolCall)
    if (outcome?.outcome === "selected" && outcome.optionId === "allow") {
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t-perm", status: "completed" })
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "tool ran" } })
    } else {
      // 真 agy：拒绝后回合无声结束，不给任何文字
      update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t-perm", status: "failed" })
    }
    respond(id, { stopReason: "end_turn", usage: USAGE })
    return
  }

  const first = `reply:${text.replace(/\s+/g, " ").trim().slice(0, 200)}`
  const mid = Math.max(1, Math.floor(first.length / 2))
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: first.slice(0, mid) } })
  await sleep(10)
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: first.slice(mid) } })
  update(sessionId, { sessionUpdate: "usage_update", used: 15012, size: 1000000 })
  respond(id, { stopReason: "end_turn", usage: USAGE })
}

/** 前 FAKE_AGY_NO_MODELS 次建会话 / 恢复会话时，响应里不带 models（真 agy 拉模型清单偶发失败时的样子） */
function modelsFlake() {
  const limit = Number(process.env.FAKE_AGY_NO_MODELS ?? 0)
  if (!limit) return false
  const st = loadState()
  if ((st.noModelsUsed ?? 0) >= limit) return false
  saveState({ ...st, noModelsUsed: (st.noModelsUsed ?? 0) + 1 })
  return true
}

function sessionResult(sessionId) {
  return modelsFlake() ? { sessionId } : { sessionId, models: MODELS }
}

let sessionSeq = 0

function handle(msg) {
  const { id, method, params } = msg
  // 对服务端请求（权限）的响应
  if (method === undefined && id !== undefined && awaitingPermission.has(id)) {
    awaitingPermission.get(id)(msg.result?.outcome)
    awaitingPermission.delete(id)
    return
  }
  switch (method) {
    case "initialize":
      log(method, params)
      respond(id, {
        protocolVersion: 1,
        agentInfo: { name: "antigravity", version: "1.5.32" },
        authMethods: [
          { id: "oauth-personal", name: "Google" },
          { id: "gemini-api-key", name: "Gemini API Key" },
          { id: "agent-platform", name: "Google Cloud" },
        ],
        agentCapabilities: { loadSession: true },
      })
      return
    case "authenticate": {
      const env = {}
      for (const k of ["GEMINI_API_KEY", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION"]) {
        if (process.env[k] !== undefined) env[k] = process.env[k]
      }
      log(method, { ...params, env })
      if (process.env.FAKE_AGY_AUTH_FAIL) fail(id, -32602, process.env.FAKE_AGY_AUTH_FAIL)
      else respond(id, {})
      return
    }
    case "session/new": {
      log(method, params)
      const sessionId = `fake-${process.pid}-${++sessionSeq}`
      const st = loadState()
      saveState({ ...st, sessions: [...(st.sessions ?? []), sessionId] })
      respond(id, sessionResult(sessionId))
      return
    }
    case "session/resume": {
      log(method, params)
      const st = loadState()
      if (process.env.FAKE_AGY_NO_RESUME || !(st.sessions ?? []).includes(params.sessionId)) {
        fail(id, -32603, `session not found: ${params.sessionId}`)
        return
      }
      respond(id, sessionResult(params.sessionId))
      return
    }
    case "session/set_model":
    case "session/set_config_option":
      log(method, params)
      respond(id, {})
      return
    case "session/prompt":
      log(method, params)
      if (holding && holding.sessionId === params.sessionId) {
        // 插话：上一个 prompt 立刻以 end_turn 返回，回合继续，最后一个 prompt 收尾
        const text = (params.prompt ?? []).map((b) => b.text ?? "").join("\n")
        if (text.includes("[crash]")) process.exit(3)
        respond(holding.lastId, { stopReason: "end_turn", usage: USAGE })
        holding.lastId = id
        if (!text.includes("[quiet]")) {
          update(params.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `steered:${text.replace(/\s+/g, " ").trim().slice(0, 200)}` } })
        }
        if (text.includes("[finish]")) {
          respond(id, { stopReason: "end_turn", usage: USAGE })
          holding = null
        }
        return
      }
      void runPrompt(id, params)
      return
    case "session/cancel":
      log(method, params)
      if (holding) {
        respond(holding.lastId, { stopReason: "cancelled", usage: USAGE })
        holding = null
      }
      return
    default:
      if (id !== undefined) fail(id, -32601, `Method not found: ${method}`)
  }
}

let buf = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => {
  buf += chunk
  let nl = buf.indexOf("\n")
  while (nl >= 0) {
    const line = buf.slice(0, nl).trim()
    buf = buf.slice(nl + 1)
    if (line) {
      try { handle(JSON.parse(line)) } catch (e) { process.stderr.write(`fake-agy parse error: ${e}\n`) }
    }
    nl = buf.indexOf("\n")
  }
})
process.stdin.on("end", () => process.exit(0))
