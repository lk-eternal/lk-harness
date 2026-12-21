import { describe, expect, it } from "vitest"
import { accumulateSessionUsage, formatSessionUsage, sessionUsageLink } from "../src/shared/session-usage"

describe("formatSessionUsage", () => {
  it("Antigravity：显示每个额度桶的剩余和重置日", () => {
    const text = formatSessionUsage({
      engine: "antigravity",
      updatedAt: 0,
      agyQuota: [
        { label: "Gemini Models", remainingPercent: 78.4, resetTime: "2026-12-23T07:45:40Z" },
        { label: "Muse", remainingPercent: 41 },
      ],
    })
    expect(text).toContain("Gemini Models 剩78%")
    expect(text).toContain("Muse 剩41%")
    expect(text).toContain("重置")
  })

  it("Cursor/大模型：本会话已用 tokens，不展示估算价格", () => {
    const text = formatSessionUsage({
      engine: "cursor",
      updatedAt: 0,
      tokens: { input: 120_000, output: 8_000, cacheRead: 0, cacheWrite: 0 },
    })
    expect(text).toBe("本会话已用 128k tokens")
    expect(formatSessionUsage({
      engine: "llm",
      updatedAt: 0,
      tokens: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0 },
    })).toBe("本会话已用 1000 tokens")
  })

  it("没有数据、或 tokens 为 0 → 不显示", () => {
    expect(formatSessionUsage(undefined)).toBe("")
    expect(formatSessionUsage({ updatedAt: 0 })).toBe("")
    expect(formatSessionUsage({ updatedAt: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })).toBe("")
  })
})

describe("sessionUsageLink", () => {
  it("Cursor 跳官方用量页、Antigravity 跳官方设置页、大模型不跳", () => {
    expect(sessionUsageLink({ engine: "cursor", updatedAt: 0 })).toBe("https://cursor.com/dashboard/usage")
    expect(sessionUsageLink({ engine: "antigravity", updatedAt: 0, agyQuota: [{ label: "Gemini Models", remainingPercent: 78 }] }))
      .toBe("https://antigravity.google.com/remote?settingsOpen=true&settingsScreen=Models")
    expect(sessionUsageLink({ engine: "llm", updatedAt: 0 })).toBeUndefined()
    expect(sessionUsageLink(undefined)).toBeUndefined()
  })
})

describe("accumulateSessionUsage", () => {
  it("累加 tokens", () => {
    const first = accumulateSessionUsage(undefined, "llm", { input: 100, output: 20, cacheRead: 3, cacheWrite: 2 })
    expect(first.tokens).toEqual({ input: 100, output: 20, cacheRead: 3, cacheWrite: 2, reasoning: undefined })
    const second = accumulateSessionUsage(first, "llm", { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 })
    expect(second.tokens?.input).toBe(150)
    expect(second.engine).toBe("llm")
  })
})
