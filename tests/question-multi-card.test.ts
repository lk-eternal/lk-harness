import { describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerAgentOutboundTools } from "../src/daemon.js"

describe("MCP send_question 工具", () => {
  const tool = () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerAgentOutboundTools(s, { taskResult: false })
    return (s as any)._registeredTools.send_question
  }

  it("multi_select 是可选的布尔参数；不传 = 单选", () => {
    const schema = tool().inputSchema
    const base = { text: "给哪些人开？", options: ["a", "b"] }
    expect(schema.safeParse(base).success).toBe(true)
    expect(schema.safeParse({ ...base, multi_select: true }).success).toBe(true)
    expect(schema.safeParse({ ...base, multi_select: false }).success).toBe(true)
    expect(schema.safeParse({ ...base, multi_select: "yes" }).success).toBe(false)
  })

  it("说明里告诉 Agent 怎么用多选、答案长什么样", () => {
    const t = tool()
    expect(t.description).toContain("multi_select")
    const desc = JSON.stringify(t.inputSchema.shape.multi_select.description ?? t.inputSchema.shape.multi_select._def?.description ?? "")
    expect(desc).toContain("、")
  })
})
