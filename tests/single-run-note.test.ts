import { describe, it, expect } from "vitest"
import { SINGLE_RUN_ENGINE_NOTE, singleRunUnsupportedReason } from "../src/shared/channel-types"

describe("singleRunUnsupportedReason：「单次请求连续对话」只有 Cursor SDK 引擎认", () => {
  it("Cursor SDK 资源 / 还没选资源：不提示", () => {
    expect(singleRunUnsupportedReason({ type: "sdk" })).toBeNull()
    expect(singleRunUnsupportedReason(undefined)).toBeNull()
  })

  it("Antigravity：说清楚不生效，并告诉用户它本来就有长连接和插话", () => {
    const reason = singleRunUnsupportedReason({ type: "antigravity" })
    expect(reason).toContain("Antigravity")
    expect(reason).toContain("不生效")
    expect(reason).toContain("长连接")
    expect(reason).toContain("并入当前回合")
  })

  it("大模型（内置 / 自定义）：不生效", () => {
    expect(singleRunUnsupportedReason({ type: "llm-builtin" })).toContain("大模型")
    expect(singleRunUnsupportedReason({ type: "llm-custom" })).toContain("不生效")
  })

  it("始终显示的适用范围说明点名了 Cursor SDK", () => {
    expect(SINGLE_RUN_ENGINE_NOTE).toContain("Cursor SDK")
  })
})
