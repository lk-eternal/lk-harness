import { beforeEach, describe, expect, it, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { AgentResource } from "../src/shared/channel-types"
import { setSessionThinking, THINKING_LEVELS } from "../src/shared/session-thinking-store.js"

/**
 * llmThinkingLevelsFor / sessionThinkingLevelFor：模型选择器第三列和会话树的档位都从这里取数。
 * 目录怎么说就怎么裁：有 effort 取值按取值映射、明确不支持推理给空、完全未知回退全量档。
 */

interface FakeMeta {
  reasoning?: boolean
  reasoningLevels?: string[]
}

const h = vi.hoisted(() => ({
  meta: undefined as FakeMeta | undefined,
  pi: null as { reasoning?: boolean } | null,
  modelReasoning: undefined as boolean | undefined,
}))

let userData = ""

vi.mock("electron", () => ({
  app: { getPath: () => userData, isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock("../electron/ui-logger", () => ({
  pushUiLog: () => {},
  broadcastLog: () => {},
  broadcastSessionStatus: () => {},
}))
vi.mock("../electron/daemon-client", () => ({
  readLockFile: () => null,
  httpPost: async () => ({}),
  notifySessionLaunched: async () => {},
}))
vi.mock("../electron/agent-env", () => ({ syncMainProcessProxyEnv: () => {} }))
vi.mock("../electron/llm-proxy", () => ({ llmProxyConfigured: () => false, withLlmProxyOptions: (o: unknown) => o }))
vi.mock("../electron/config-store", async (orig) => ({
  ...(await orig<typeof import("../electron/config-store")>()),
  getChannel: () => undefined,
  resolveChannelForSession: () => undefined,
  resolveChannelModel: () => ({ model: "", modelParams: "" }),
  getConfig: () => ({ agentResources: [] }),
}))
vi.mock("../electron/llm-config", () => ({
  llmApiKey: () => "sk-test",
  llmProviderId: () => "fake",
  resolveLlmModel: () => ({ id: "m1", reasoning: h.modelReasoning }),
  isLlmResource: (r: AgentResource) => r.type === "llm-builtin" || r.type === "llm-custom",
}))
vi.mock("../electron/llm-model-catalog", () => ({
  lookupModelThinkingLevels: () => undefined,
  lookupCatalogModel: () => h.meta,
  lookupPiModel: () => h.pi,
}))
vi.mock("../electron/pi-resume-store", () => ({
  forgetPiResumable: () => {},
  getPiStreamCardId: () => undefined,
  patchPiResumableStreamCard: () => {},
}))
vi.mock("../electron/pi-embedded", () => ({
  createHarnessPiSession: async () => { throw new Error("not used") },
  hasPersistedPiSession: () => false,
  clearPiSession: () => {},
  readPiSessionTurns: () => [],
}))

const { llmThinkingLevelsFor, sessionThinkingLevelFor } = await import("../electron/agent-llm")

const llmResource = { id: "llm_qh", type: "llm-custom", name: "qh", baseUrl: "http://gw" } as unknown as AgentResource
const sdkResource = { id: "sdk_1", type: "sdk", name: "Cursor" } as unknown as AgentResource

beforeEach(() => {
  h.meta = undefined
  h.pi = null
  h.modelReasoning = undefined
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "lk-thinking-"))
})

describe("llmThinkingLevelsFor", () => {
  it("目录有 effort 取值：映射成推理档并恒带 off", () => {
    h.meta = { reasoning: true, reasoningLevels: ["low", "high"] }
    expect(llmThinkingLevelsFor(llmResource, "anthropic/claude-opus-5.5")).toEqual(["off", "low", "high"])
  })

  it("目录明确说不支持推理：空数组，界面显示「无推理档」", () => {
    h.meta = { reasoning: false }
    expect(llmThinkingLevelsFor(llmResource, "qwen-max")).toEqual([])
  })

  it("目录没有、Pi 内置表明确说不支持推理：空数组", () => {
    h.pi = { reasoning: false }
    expect(llmThinkingLevelsFor(llmResource, "gpt-4o")).toEqual([])
  })

  it("完全未知（网关生面孔）：回退全量档，不凭空判定它不会推理", () => {
    expect(llmThinkingLevelsFor(llmResource, "AionLabs: Aion-2.0")).toEqual(THINKING_LEVELS)
  })
})

describe("sessionThinkingLevelFor", () => {
  it("非 LLM 供应商没有会话级推理档", () => {
    expect(sessionThinkingLevelFor(sdkResource, "gpt-5", "sk-sdk")).toBeUndefined()
    expect(sessionThinkingLevelFor(undefined, "m1", "sk-x")).toBeUndefined()
    expect(sessionThinkingLevelFor(llmResource, "", "sk-x")).toBeUndefined()
  })

  it("没设过覆盖：支持推理的模型默认 medium，不支持默认 off", () => {
    h.modelReasoning = true
    expect(sessionThinkingLevelFor(llmResource, "m1", "sk-a")).toBe("medium")
    h.modelReasoning = false
    expect(sessionThinkingLevelFor(llmResource, "m1", "sk-b")).toBe("off")
  })

  it("会话覆盖优先于模型默认", () => {
    h.modelReasoning = false
    expect(sessionThinkingLevelFor(llmResource, "m1", "sk-c")).toBe("off")
    setSessionThinking("sk-c", "xhigh")
    expect(sessionThinkingLevelFor(llmResource, "m1", "sk-c")).toBe("xhigh")
  })
})
