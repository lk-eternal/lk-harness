import { beforeEach, describe, expect, it, vi } from "vitest"
import { clampThinkingLevel } from "@mariozechner/pi-ai/compat"
import type { AgentResource } from "../src/shared/channel-types"

/** 自定义网关的模型要把 xhigh / max 声明给 Pi，否则 Pi 会把会话选的档静默降到 high。 */

const h = vi.hoisted(() => ({
  meta: undefined as { reasoning?: boolean; reasoningLevels?: string[] } | undefined,
  pi: null as { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> } | null,
}))

vi.mock("../electron/llm-model-catalog.js", () => ({
  resolveCustomModelApi: () => "openai-completions",
  normalizeModelBaseUrl: (u: string) => u,
  fetchGatewayModels: async () => [],
  listBuiltinModels: () => [],
  lookupCatalogModel: () => h.meta,
  lookupPiModel: () => h.pi,
}))

const { resolveLlmModel } = await import("../electron/llm-config")

const resource = { id: "llm_x", type: "llm-custom", name: "x", baseUrl: "http://gw/v1" } as unknown as AgentResource
const resolve = () => resolveLlmModel(resource, "m1")!

beforeEach(() => {
  h.meta = undefined
  h.pi = null
})

describe("自定义网关模型的推理档声明", () => {
  it("目录支持 xhigh / max：选了就原样生效", () => {
    h.meta = { reasoning: true, reasoningLevels: ["low", "medium", "high", "xhigh", "max"] }
    expect(clampThinkingLevel(resolve(), "max")).toBe("max")
    expect(clampThinkingLevel(resolve(), "xhigh")).toBe("xhigh")
  })

  it("目录只到 high：不声明，选 max 降到 high", () => {
    h.meta = { reasoning: true, reasoningLevels: ["low", "high"] }
    expect(resolve().thinkingLevelMap).toBeUndefined()
    expect(clampThinkingLevel(resolve(), "max")).toBe("high")
  })

  it("目录没有 effort 信息：沿用 pi 内置表", () => {
    h.meta = { reasoning: true }
    h.pi = { reasoning: true, thinkingLevelMap: { max: "max" } }
    expect(clampThinkingLevel(resolve(), "max")).toBe("max")
  })

  it("两边都没有：不声明", () => {
    h.meta = { reasoning: true }
    expect(resolve().thinkingLevelMap).toBeUndefined()
  })
})
