import { describe, expect, it } from "vitest"
import {
  classifyAgentFailure,
  describeAgentFailure,
  FAIL_STREAK_RESET_MS,
  failureBackoffMs,
  nextFailCount,
} from "../electron/agent-failure"

describe("classifyAgentFailure：这轮失败算哪一类", () => {
  it.each([
    ["invalid_api_key: Incorrect API key provided", "auth"],
    ["API key not valid. Please pass a valid API key", "auth"],
    ["HTTP 401 Unauthorized", "auth"],
    ['{"status":403,"error":"Forbidden"}', "auth"],
    ["You exceeded your current quota", "quota"],
    ["Rate limit reached for requests", "quota"],
    ["insufficient credits", "quota"],
    ["Model grok-9 not found", "model"],
    ["model foo is not available", "model"],
    ["fetch failed", "network"],
    ["read ECONNRESET", "network"],
    ["Pi 回合无活动超时（30min）", "other"],
    ["something unexpected happened", "other"],
  ] as const)("%s → %s", (reason, kind) => {
    expect(classifyAgentFailure(reason)).toBe(kind)
  })

  it("先看是不是网络问题：同一段报错里既有 fetch failed 又有 401，按网络处理（立即重试）", () => {
    expect(classifyAgentFailure("fetch failed while calling gateway, last status 401")).toBe("network")
  })

  it("SDK 换 Key 的请求失败是网络抖动，不是 Key 无效", () => {
    expect(classifyAgentFailure("API key exchange failed: unauthenticated")).toBe("network")
  })

  it("出口地区被拒单独一类：是 VPN/代理没生效，不是模型下线", () => {
    const msg = "Model not available This model provider is not supported in your region. Visit https://cursor.com/docs/account/regions for more information."
    expect(classifyAgentFailure(msg)).toBe("region")
    expect(classifyAgentFailure(`lastStatus=ERROR msg=${msg} {"status":"error"}`)).toBe("region")
  })

  it("地区被拒是服务端明确说的：后面附着的近期网络错误不能把它盖成「网络问题」", () => {
    const msg = "Model not available This model provider is not supported in your region. | net=read ECONNRESET"
    expect(classifyAgentFailure(msg)).toBe("region")
  })

  it("状态码必须是独立的数字：耗时 4013ms、端口 4031、运行编号里的 403 不算", () => {
    expect(classifyAgentFailure('{"durationMs":4013,"id":"run-a403b"}')).toBe("other")
    expect(classifyAgentFailure("gateway http://127.0.0.1:4031/v1 返回空")).toBe("other")
  })
})

describe("failureBackoffMs：重试节奏", () => {
  it("Key 无效 / 额度 / 模型不可用：5s → 10s → 30s → 1min → 5min 封顶", () => {
    for (const kind of ["auth", "quota", "model"] as const) {
      expect([1, 2, 3, 4, 5, 6, 50].map((n) => failureBackoffMs(kind, n)))
        .toEqual([5_000, 10_000, 30_000, 60_000, 300_000, 300_000, 300_000])
    }
  })

  it("网络问题和未知错误：第一次立即重试，连着失败就拉开（每次重试都是一次请求）：0 → 10s → 30s → 1min → 2min → 5min 封顶", () => {
    for (const kind of ["network", "other"] as const) {
      expect([1, 2, 3, 4, 5, 6, 7, 50].map((n) => failureBackoffMs(kind, n)))
        .toEqual([0, 10_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000])
    }
  })

  it("出口地区被拒：几秒内不会自己好，第一次就要等：10s → 30s → 1min → 2min → 5min 封顶", () => {
    expect([1, 2, 3, 4, 5, 6, 50].map((n) => failureBackoffMs("region", n)))
      .toEqual([10_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000])
  })

  it("次数从 1 起算：传 0 也不会越界", () => {
    expect(failureBackoffMs("auth", 0)).toBe(5_000)
    expect(failureBackoffMs("network", 0)).toBe(0)
    expect(failureBackoffMs("region", 0)).toBe(10_000)
  })

  it("所有阶梯的最长等待都比失败记录的重置时间短，封顶那一档才排得上", () => {
    for (const kind of ["auth", "quota", "model", "network", "region", "other"] as const) {
      expect(failureBackoffMs(kind, 99)).toBeLessThan(FAIL_STREAK_RESET_MS)
    }
  })
})

describe("nextFailCount：连续失败第几次", () => {
  const T0 = 1_000_000

  it("第一次失败记 1；紧接着再失败就累加", () => {
    expect(nextFailCount(0, 0, T0)).toBe(1)
    expect(nextFailCount(1, T0, T0 + 5_000)).toBe(2)
    expect(nextFailCount(4, T0, T0 + 300_000)).toBe(5)
  })

  it("距上次失败超过重置时间：算一次新的故障，重新从 1 数", () => {
    expect(nextFailCount(5, T0, T0 + FAIL_STREAK_RESET_MS)).toBe(6)
    expect(nextFailCount(5, T0, T0 + FAIL_STREAK_RESET_MS + 1)).toBe(1)
  })
})

describe("describeAgentFailure：给用户看的话", () => {
  it("主用户：说清原因、该做什么、会自动重试", () => {
    const text = describeAgentFailure({ kind: "auth", audience: "main", retry: "auto" })
    expect(text).toContain("API Key 无效")
    expect(text).toContain("设置 → Agent")
    expect(text).toContain("系统会自动重试，请稍候")
  })

  it("地区被拒：告诉用户是出口/VPN 的问题，不再误导去换模型", () => {
    const text = describeAgentFailure({ kind: "region", audience: "main", retry: "auto" })
    expect(text).toContain("不在支持的地区")
    expect(text).toContain("VPN")
    expect(text).not.toContain("/model")
  })

  it("需要重发的失败：最后一句和通用版一致，请用户重新发送", () => {
    const text = describeAgentFailure({ kind: "quota", audience: "main", retry: "resend" })
    expect(text).toContain("额度")
    expect(text).toContain("请稍后重新发送")
    expect(text).not.toContain("系统会自动重试")
  })

  it("每一类都有原因和下一步：处理办法与重试状态各占一行", () => {
    for (const kind of ["auth", "quota", "network", "region", "model", "other"] as const) {
      const lines = describeAgentFailure({ kind, audience: "main", retry: "auto" }).split("\n")
      expect(lines).toHaveLength(3)
      expect(lines[0]).toMatch(/^⚠️ .+这条消息没能处理。$/)
      expect(lines[2]).toBe("系统会自动重试，请稍候...")
    }
  })

  it("未知错误附一句原因摘要：压成一行、截断、凭据打码", () => {
    const text = describeAgentFailure({
      kind: "other",
      audience: "main",
      retry: "auto",
      detail: `boom\nAuthorization: Bearer abcdefghijklmnop ${"x".repeat(300)}`,
    })
    expect(text).toContain("Agent 处理出错了（boom Authorization: Bearer ***")
    expect(text).not.toContain("abcdefghijklmnop")
    expect(text.split("\n")[0].length).toBeLessThan(200)
    expect(text).toContain("…")
  })

  it("已识别的类别不附原始报错", () => {
    const text = describeAgentFailure({ kind: "auth", audience: "main", retry: "auto", detail: "sk-secret-detail" })
    expect(text).not.toContain("sk-secret-detail")
  })

  it("Antigravity 的认证失败：不假定是座席登录（API Key / Google Cloud 也会走到这里），两条路都给出下一步", () => {
    const text = describeAgentFailure({ kind: "auth", audience: "main", retry: "resend", engine: "antigravity" })
    expect(text).toContain("API Key 无效")
    expect(text).toContain("Google Cloud")
    expect(text).toContain("设置 → Agent")
    expect(text).toContain("agy login")
    expect(text.split("\n")).toHaveLength(3)
    expect(text.split("\n")[2]).toBe("请稍后重新发送。")
  })

  it("别人的会话：只给通用提示，不透出原因、设置路径和原始报错", () => {
    for (const kind of ["auth", "quota", "network", "region", "model", "other"] as const) {
      const auto = describeAgentFailure({ kind, audience: "others", retry: "auto", detail: "internal secret detail" })
      expect(auto).toBe("⚠️ 这条消息暂时没能处理，系统会自动重试，请稍候...")
      const resend = describeAgentFailure({ kind, audience: "others", retry: "resend", detail: "internal secret detail" })
      expect(resend).toBe("⚠️ 这条消息暂时没能处理，请稍后重新发送。")
    }
  })
})
