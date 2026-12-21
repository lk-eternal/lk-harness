import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

const h = vi.hoisted(() => ({ userData: "", resetCalls: [] as string[] }))

vi.mock("electron", () => ({
  app: { getPath: () => h.userData },
  BrowserWindow: { getAllWindows: () => [] },
}))
vi.mock("../electron/agent-engine/factory", () => ({
  getAgentEngine: () => { throw new Error("unused") },
  getAllAgentEngines: () => [{ resetSessionContext: (k: string) => { h.resetCalls.push(k) } }],
  agentEngineKind: () => "llm",
}))

import { resetAllSessionContext } from "../electron/agent-engine/control"
import {
  appendMirrorTurns,
  initCarryoverStore,
  peekCarryover,
  readMirrorTurns,
  resetCarryoverStoreForTests,
  stashCarryover,
} from "../electron/carryover"
import { sessionEntryDir } from "../src/shared/session-entry-paths"
import { getSessionRecord, patchSessionRecord } from "../src/shared/session-overrides-store"
import { initSessionModelStore } from "../src/shared/session-model-store"
import { readSessionMemory, saveSessionMemory } from "../src/shared/session-memory"
import { hasAppChatTitle, setAppChatTitleIfAbsent } from "../electron/app-chat-title-store"

describe("resetAllSessionContext", () => {
  beforeEach(() => {
    h.userData = fs.mkdtempSync(path.join(os.tmpdir(), "claw-reset-"))
    h.resetCalls = []
    initCarryoverStore(h.userData)
  })
  afterEach(() => {
    resetCarryoverStoreForTests()
    fs.rmSync(h.userData, { recursive: true, force: true })
  })

  it("引擎、镜像、待搬运块都清掉：/reset 后新会话不再带上切供应商搬来的旧历史", () => {
    appendMirrorTurns("sk", [{ role: "user", text: "旧问题" }, { role: "assistant", text: "旧回答" }])
    stashCarryover("sk", {
      turns: 2,
      fromLabel: "A",
      toLabel: "B",
      history: [{ role: "user", text: "旧问题" }, { role: "assistant", text: "旧回答" }],
    })

    resetAllSessionContext("sk")

    expect(h.resetCalls).toEqual(["sk"])
    expect(readMirrorTurns("sk")).toEqual([])
    expect(peekCarryover("sk")).toBeUndefined()
  })

  it("会话记忆也清掉：重置是用户要一个全新会话，旧记忆不能再带进去；别的会话的记忆不动", () => {
    saveSessionMemory(h.userData, "sk", "a", "1")
    saveSessionMemory(h.userData, "other", "b", "2")

    resetAllSessionContext("sk")

    expect(readSessionMemory(h.userData, "sk")).toEqual([])
    expect(readSessionMemory(h.userData, "other")).toMatchObject([{ key: "b", content: "2" }])
  })

  it("会话标题也删掉：重置后是全新会话，标题留着会让新会话不重新起标题、提示词里也不再带起名提醒；别的会话的不动", () => {
    expect(setAppChatTitleIfAbsent("sk", "旧话题的标题")).toBe(true)
    expect(setAppChatTitleIfAbsent("other", "别的话题")).toBe(true)

    resetAllSessionContext("sk")

    expect(hasAppChatTitle("sk")).toBe(false)
    expect(hasAppChatTitle("other")).toBe(true)
  })

  it("每会话用量也清零：重置后不把旧会话的 tokens 算进新会话；别的会话的用量不动", () => {
    initSessionModelStore(h.userData)
    const usage = { engine: "llm" as const, tokens: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 }, updatedAt: 1 }
    patchSessionRecord("sk", { usage })
    patchSessionRecord("other", { usage })
    expect(getSessionRecord("sk")?.usage?.tokens?.input).toBe(100)

    resetAllSessionContext("sk")

    expect(getSessionRecord("sk")?.usage).toBeUndefined()
    expect(getSessionRecord("other")?.usage?.tokens?.input).toBe(100)
  })

  it("只清本会话，别的会话的待搬运块不受影响", () => {
    stashCarryover("sk", { turns: 1, fromLabel: "A", toLabel: "B", history: [{ role: "user", text: "a" }] })
    stashCarryover("other", { turns: 1, fromLabel: "A", toLabel: "B", history: [{ role: "user", text: "b" }] })

    resetAllSessionContext("sk")

    expect(peekCarryover("other")?.turns).toBe(1)
  })

  it("会话目录已被删掉时：不会把目录建回来", () => {
    const key = "ch_a|oc_gone::D:\\ws\\a"
    resetAllSessionContext(key)
    expect(fs.existsSync(sessionEntryDir(h.userData, key))).toBe(false)
  })
})
