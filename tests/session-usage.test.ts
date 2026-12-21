import { describe, expect, it } from "vitest"
import { accumulateSessionUsage, formatSessionUsage } from "../src/shared/session-usage"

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

  it("Cursor/大模型：本会话已用 tokens，有费用时带约多少钱", () => {
    const text = formatSessionUsage({
      engine: "cursor",
      updatedAt: 0,
      tokens: { input: 120_000, output: 8_000, cacheRead: 0, cacheWrite: 0 },
      costCents: 250,
    })
    expect(text).toBe("本会话已用 128k tokens · 约 $2.50")
  })

  it("没有价格时只显示 tokens，不编费用", () => {
    const text = formatSessionUsage({
      engine: "llm",
      updatedAt: 0,
      tokens: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0 },
    })
    expect(text).toBe("本会话已用 1000 tokens")
  })

  it("没有数据、或 tokens 为 0 → 不显示", () => {
    expect(formatSessionUsage(undefined)).toBe("")
    expect(formatSessionUsage({ updatedAt: 0 })).toBe("")
    expect(formatSessionUsage({ updatedAt: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })).toBe("")
  })
})

describe("accumulateSessionUsage", () => {
  it("累加 tokens 和费用；费用为 0 时保持不显示", () => {
    const first = accumulateSessionUsage(undefined, "llm", { input: 100, output: 20, cacheRead: 3, cacheWrite: 2 }, 0)
    expect(first.tokens).toEqual({ input: 100, output: 20, cacheRead: 3, cacheWrite: 2, reasoning: undefined })
    expect(first.costCents).toBeUndefined()
    const second = accumulateSessionUsage(first, "llm", { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 }, 12.5)
    expect(second.tokens?.input).toBe(150)
    expect(second.costCents).toBe(12.5)
  })
})
