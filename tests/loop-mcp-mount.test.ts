import { describe, expect, it } from "vitest"
import {
  LOOP_MCP_KEY,
  buildBuiltinMcpServers,
  buildSdkMcpServers,
  saveHarnessMcpServer,
  shouldMountLoopMcp,
} from "../src/shared/harness-mcp-store.js"

describe("shouldMountLoopMcp：发回复工具只给开着单次请求连续对话的交互会话", () => {
  it("开着连续对话 + 交互端点 + 有调用者会话才挂", () => {
    expect(shouldMountLoopMcp({ endpoint: "interactive", sessionKey: "s1", singleRun: true })).toBe(true)
  })

  it("没开连续对话（或没声明）不挂：普通会话的回复照常写成正文，看不到这个工具", () => {
    expect(shouldMountLoopMcp({ endpoint: "interactive", sessionKey: "s1", singleRun: false })).toBe(false)
    expect(shouldMountLoopMcp({ endpoint: "interactive", sessionKey: "s1" })).toBe(false)
  })

  it("task、访客端点不挂；没有调用者会话（或全空白）不挂", () => {
    expect(shouldMountLoopMcp({ endpoint: "task", sessionKey: "s1", singleRun: true })).toBe(false)
    expect(shouldMountLoopMcp({ endpoint: "visitor", sessionKey: "s1", singleRun: true })).toBe(false)
    expect(shouldMountLoopMcp({ endpoint: "interactive", singleRun: true })).toBe(false)
    expect(shouldMountLoopMcp({ endpoint: "interactive", sessionKey: "   ", singleRun: true })).toBe(false)
  })
})

describe("buildBuiltinMcpServers / buildSdkMcpServers 挂载发回复端点", () => {
  it("连续对话会话：挂 /mcp-loop，并带上调用者会话头（主用户、项目、普通交互会话都有）", () => {
    const entry = { url: "http://127.0.0.1:19528/mcp-loop", headers: { "X-Harness-Session-Key": "ch_a%7Coc_main" } }
    expect(buildBuiltinMcpServers(19528, true, "interactive", false, "ch_a|oc_main", true)[LOOP_MCP_KEY]).toEqual(entry)
    expect(LOOP_MCP_KEY in buildBuiltinMcpServers(19528, false, "interactive", true, "ch_a|oc_g::project_p1", true)).toBe(true)
    expect(LOOP_MCP_KEY in buildBuiltinMcpServers(19528, false, "interactive", false, "ch_a|oc_x", true)).toBe(true)
  })

  it("没开连续对话、访客、task：都不挂，其他内置 MCP 不受影响", () => {
    const normal = buildBuiltinMcpServers(19528, false, "interactive", false, "ch_a|oc_x")
    expect(LOOP_MCP_KEY in normal).toBe(false)
    expect(Object.keys(normal)).toContain("lk-harness")
    expect(LOOP_MCP_KEY in buildBuiltinMcpServers(19528, false, "visitor", false, "ch_a|oc_v", true)).toBe(false)
    expect(LOOP_MCP_KEY in buildBuiltinMcpServers(19528, false, "task", false, "task_1", true)).toBe(false)
  })

  it("给 Agent 的 MCP 配置也按是否连续对话挂卸", () => {
    expect(LOOP_MCP_KEY in buildSdkMcpServers(19528, false, "interactive", false, "ch_a|oc_x", undefined, true)).toBe(true)
    expect(LOOP_MCP_KEY in buildSdkMcpServers(19528, false, "interactive", false, "ch_a|oc_x")).toBe(false)
  })

  it("没有端口（daemon 没起来）不挂", () => {
    expect(buildBuiltinMcpServers(null, false, "interactive", false, "ch_a|oc_x", true)).toEqual({})
  })

  it("名字是保留的：用户自己的 MCP 不能叫这个名字", () => {
    expect(saveHarnessMcpServer(LOOP_MCP_KEY, { url: "http://x" })).toBe(false)
  })
})
