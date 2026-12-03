import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { buildPiHostMcpConfig, buildPiMcpConfig } from "../electron/pi-mcp-config"
import { ADMIN_MCP_KEY, CLAW_MCP_KEY, initHarnessMcpStore, saveHarnessMcpServer } from "../src/shared/harness-mcp-store"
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

  it("三种内置端点（交互 / 定时任务 / 访客）的 lk-harness 条目都带上", () => {
    for (const endpoint of ["interactive", "task", "visitor"] as const) {
      const servers = buildPiHostMcpConfig(4321, false, false, "ch_a|oc_x", endpoint).mcpServers
      expect(servers[CLAW_MCP_KEY]!.requestTimeoutMs, endpoint).toBe(QUESTION_WAIT_REQUEST_TIMEOUT_MS)
    }
  })

  it("别的服务器保持默认：管理端点和用户装的 MCP 不受影响", () => {
    const servers = buildPiHostMcpConfig(4321, true).mcpServers
    expect(servers[ADMIN_MCP_KEY]!.requestTimeoutMs).toBeUndefined()
    expect(servers.notion!.requestTimeoutMs).toBeUndefined()
  })

  it("另一个入口 buildPiMcpConfig 同样放宽", () => {
    const servers = buildPiMcpConfig(4321, false).mcpServers
    expect(servers[CLAW_MCP_KEY]!.requestTimeoutMs).toBe(QUESTION_WAIT_REQUEST_TIMEOUT_MS)
    expect(servers.notion!.requestTimeoutMs).toBeUndefined()
  })
})
