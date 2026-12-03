import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { buildPiHostMcpConfig, buildPiMcpConfig } from "../electron/pi-mcp-config"
import {
  ADMIN_MCP_KEY,
  CLAW_MCP_KEY,
  CLIENT_REQUEST_TIMEOUT_HEADER,
  INVOKER_SESSION_KEY_HEADER,
  encodeInvokerSessionKey,
  initHarnessMcpStore,
  parseClientRequestTimeoutMs,
  saveHarnessMcpServer,
} from "../src/shared/harness-mcp-store"
import { QUESTION_WAIT_MAX_SECONDS, QUESTION_WAIT_REQUEST_TIMEOUT_MS } from "../src/shared/question-wait"

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-mcp-config-"))

beforeEach(() => {
  initHarnessMcpStore(dir)
  saveHarnessMcpServer("notion", { url: "http://notion.example/mcp" })
})
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe("pi 的 MCP 配置：send_question 会原地等用户，客户端的单次调用超时要放宽", () => {
  it("放宽后的超时比最长等待还长（发题本身也要时间）", () => {
    expect(QUESTION_WAIT_REQUEST_TIMEOUT_MS).toBeGreaterThan(QUESTION_WAIT_MAX_SECONDS * 1000)
  })

  it("三种内置端点（交互 / 定时任务 / 访客）的 lk-harness 条目都带上，并在请求头里声明放宽到了多少", () => {
    for (const endpoint of ["interactive", "task", "visitor"] as const) {
      const servers = buildPiHostMcpConfig(4321, false, false, "ch_a|oc_x", endpoint).mcpServers
      expect(servers[CLAW_MCP_KEY]!.requestTimeoutMs, endpoint).toBe(QUESTION_WAIT_REQUEST_TIMEOUT_MS)
      expect(servers[CLAW_MCP_KEY]!.headers?.[CLIENT_REQUEST_TIMEOUT_HEADER], endpoint).toBe(String(QUESTION_WAIT_REQUEST_TIMEOUT_MS))
    }
  })

  it("声明的请求头不顶掉会话键的请求头", () => {
    const servers = buildPiHostMcpConfig(4321, false, false, "ch_a|oc_x", "interactive").mcpServers
    expect(servers[CLAW_MCP_KEY]!.headers?.[INVOKER_SESSION_KEY_HEADER]).toBe(encodeInvokerSessionKey("ch_a|oc_x"))
  })

  it("别的服务器保持默认：管理端点和用户装的 MCP 不受影响，也不带声明", () => {
    const servers = buildPiHostMcpConfig(4321, true).mcpServers
    expect(servers[ADMIN_MCP_KEY]!.requestTimeoutMs).toBeUndefined()
    expect(servers.notion!.requestTimeoutMs).toBeUndefined()
    expect(servers[ADMIN_MCP_KEY]!.headers?.[CLIENT_REQUEST_TIMEOUT_HEADER]).toBeUndefined()
    expect(servers.notion!.headers?.[CLIENT_REQUEST_TIMEOUT_HEADER]).toBeUndefined()
  })

  it("另一个入口 buildPiMcpConfig 同样放宽并声明", () => {
    const servers = buildPiMcpConfig(4321, false).mcpServers
    expect(servers[CLAW_MCP_KEY]!.requestTimeoutMs).toBe(QUESTION_WAIT_REQUEST_TIMEOUT_MS)
    expect(servers[CLAW_MCP_KEY]!.headers?.[CLIENT_REQUEST_TIMEOUT_HEADER]).toBe(String(QUESTION_WAIT_REQUEST_TIMEOUT_MS))
    expect(servers.notion!.requestTimeoutMs).toBeUndefined()
  })
})

describe("parseClientRequestTimeoutMs：daemon 读调用方声明的超时", () => {
  it("正整数毫秒：原样读出，两边空白不影响", () => {
    expect(parseClientRequestTimeoutMs("300000")).toBe(300000)
    expect(parseClientRequestTimeoutMs(" 12000 ")).toBe(12000)
  })

  it("没有这个头、不是数字、0、负数、小数、带单位：都当作没声明", () => {
    for (const bad of [undefined, "", "abc", "0", "-5", "1.5", "300s"]) {
      expect(parseClientRequestTimeoutMs(bad), String(bad)).toBeUndefined()
    }
  })
})
