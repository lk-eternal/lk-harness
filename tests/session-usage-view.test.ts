import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const h = vi.hoisted(() => ({
  userData: "",
  resources: [] as Array<Record<string, unknown>>,
  agyOk: false,
}))

vi.mock("electron", () => ({
  app: { getPath: () => h.userData },
}))
vi.mock("../electron/config-store", () => ({
  getConfig: () => ({ agentResources: h.resources }),
  getAgentResource: (id?: string) => {
    const hit = id ? h.resources.find((r) => r.id === id) : undefined
    return hit ?? h.resources[0] ?? { id: "unset", type: "sdk", name: "未配置 Agent" }
  },
}))
// agy 拉取默认失败（额度桶为空，视图那条路返回 undefined）；冷缓存用例把 h.agyOk 打开
vi.mock("../electron/agy-cli", () => ({
  locateAgy: async () => (h.agyOk ? { ok: true, bin: "agy", version: "1" } : { ok: false }),
  agyUsage: async () =>
    h.agyOk
      ? { ok: true, buckets: [{ group: "Gemini Models", name: "Weekly Limit Remaining", remainingFraction: 0.41, resetTime: "2026-12-23T07:45:40Z" }] }
      : { ok: false, buckets: [] },
}))

import { getSessionUsageView, resetSessionUsageCacheForTests } from "../electron/session-usage-view"
import { patchSessionRecord } from "../src/shared/session-overrides-store"
import { initSessionModelStore } from "../src/shared/session-model-store"

const cursorUsage = {
  engine: "cursor" as const,
  tokens: { input: 7568, output: 937, cacheRead: 90412, cacheWrite: 0 },
  updatedAt: 1,
}
const llmUsage = {
  engine: "llm" as const,
  tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
  updatedAt: 1,
}

describe("getSessionUsageView 按当前供应商判引擎", () => {
  beforeEach(() => {
    h.userData = fs.mkdtempSync(path.join(os.tmpdir(), "claw-usage-view-"))
    h.resources = [
      { id: "res-sdk", type: "sdk", name: "Cursor" },
      { id: "res-agy", type: "antigravity", name: "Antigravity" },
      { id: "res-agy-key", type: "antigravity", name: "Gemini", authMode: "api-key" },
      { id: "res-agy-gcp", type: "antigravity", name: "GCP", authMode: "gcp" },
      { id: "res-llm", type: "llm-custom", name: "JY" },
    ]
    initSessionModelStore(h.userData)
    resetSessionUsageCacheForTests()
    h.agyOk = false
  })
  afterEach(() => {
    fs.rmSync(h.userData, { recursive: true, force: true })
  })

  it("供应商与记录引擎一致 → 正常返回", async () => {
    patchSessionRecord("sk1", { resourceId: "res-sdk", usage: cursorUsage })
    expect((await getSessionUsageView("sk1"))?.engine).toBe("cursor")
    patchSessionRecord("sk2", { resourceId: "res-llm", usage: llmUsage })
    expect((await getSessionUsageView("sk2"))?.engine).toBe("llm")
  })

  it("切到 antigravity 后记录里留着 cursor 残留数 → 不显示旧数（额度桶也没有）", async () => {
    patchSessionRecord("sk1", { resourceId: "res-agy", usage: cursorUsage })
    expect(await getSessionUsageView("sk1")).toBeUndefined()
  })

  it("切到 cursor 后记录里留着 llm 残留数 → 不显示", async () => {
    patchSessionRecord("sk1", { resourceId: "res-sdk", usage: llmUsage })
    expect(await getSessionUsageView("sk1")).toBeUndefined()
  })

  it("没有用量记录 → undefined", async () => {
    patchSessionRecord("sk1", { resourceId: "res-sdk" })
    expect(await getSessionUsageView("sk1")).toBeUndefined()
  })

  it("缓存里已有座席额度时，api-key/gcp 会话不显示，login 会话照常显示", async () => {
    h.agyOk = true
    // 先由 login 会话把全局缓存拉出来（复现「别家资源把额度拉进缓存」）
    patchSessionRecord("sk-login", { resourceId: "res-agy" })
    expect((await getSessionUsageView("sk-login"))?.agyQuota?.[0]?.remainingPercent).toBeCloseTo(41)
    patchSessionRecord("sk-key", { resourceId: "res-agy-key" })
    expect(await getSessionUsageView("sk-key")).toBeUndefined()
    patchSessionRecord("sk-gcp", { resourceId: "res-agy-gcp" })
    expect(await getSessionUsageView("sk-gcp")).toBeUndefined()
  })

  it("antigravity 冷缓存首次读 → 等拉取完成返回额度，不用等下一轮轮询", async () => {
    h.agyOk = true
    patchSessionRecord("sk1", { resourceId: "res-agy" })
    const view = await getSessionUsageView("sk1")
    expect(view?.engine).toBe("antigravity")
    expect(view?.agyQuota?.[0]?.remainingPercent).toBeCloseTo(41)
  })
})
