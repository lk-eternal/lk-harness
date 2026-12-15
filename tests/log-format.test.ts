import { describe, expect, it } from "vitest"
import { formatLogLineForUi, logLineMatches, logLineSegments, parseLogLineForUi } from "../src/shared/log-format"

describe("formatLogLineForUi", () => {
  it("replaces full sessionKey with resolveLabel", () => {
    const line = "[SDK] ch_e8f4e1be|oc_a9a2d8e20e851b4be59e5afb471804f3::project_90507a7006ce 消息"
    const out = formatLogLineForUi(line, () => "📦 测试项目")
    expect(out).toBe("[SDK] 📦 测试项目 消息")
  })

  it("does not touch worktree paths containing oc_ substring", () => {
    const line = "wt=D:\\workspace\\AI\\测试\\stu-center oc_32cb78537b97c685e29f8a77e8a510cc"
    expect(formatLogLineForUi(line)).toBe(line)
  })

  it("preserves full path in non-sessionKey context", () => {
    const line = "文件 D:\\workspace\\lk-harness\\electron\\daemon-manager.ts"
    expect(formatLogLineForUi(line)).toBe(line)
  })

  it("replaces sessionKey with workspace path suffix", () => {
    const sk = "ch_c0130dd0|oc_32cb78537b97c685e29f8a77e8a510cc::D:\\workspace\\lk-harness"
    const line = `[Agent] 会话 ${sk} 启动`
    const out = formatLogLineForUi(line, () => "📂 lk-harness")
    expect(out).toBe("[Agent] 会话 📂 lk-harness 启动")
  })

  it("replaces bracketed scheduled task session id", () => {
    const id = "f7ad9795-a2ac-42a3-beda-0bbcfd4a24f5"
    const line = `[SDK] [${id}] Agent 执行中`
    const out = formatLogLineForUi(line, (sk) => (sk === id ? "⏰ 定时任务" : undefined))
    expect(out).toBe("[SDK] [⏰ 定时任务] Agent 执行中")
  })

  it("preserves session_key inside worker turn Prompt dump", () => {
    const sk = "ch_c0130dd0|oc_32cb78537b97c685e29f8a77e8a510cc::D:\\\\workspace\\\\lk-harness"
    const line = `[SDK] INFO [${sk}] worker 回合 Prompt:\n[本轮投递]\n\`\`\`json\n{"session_key":"${sk}"}\n\`\`\``
    const out = formatLogLineForUi(line, () => "📂 lk-harness")
    expect(out).toContain(`"session_key":"${sk}"`)
    expect(out).toContain(`[${sk}] worker 回合 Prompt:`)
  })

  it("preserves sessionKey-shaped text inside Pi System Prompt dump", () => {
    const sk = "ch_c0130dd0|oc_32cb78537b97c685e29f8a77e8a510cc::D:\\\\workspace\\\\lk-harness"
    const inner = "ch_c9fc9ff4|oc_be3ec98dda1e4f0d172474e6c19d98b"
    for (const why of ["启动", "恢复", "变更"]) {
      const line = `[LLM] INFO [${sk}] ${why} System Prompt: hash=abc · 99 chars\n示例 session_key=${inner}`
      const out = formatLogLineForUi(line, () => "📂 lk-harness")
      expect(out).toContain(`[${sk}] ${why} System Prompt:`)
      expect(out).toContain(`session_key=${inner}`)
    }
  })

  it("preserves notify_session_key inside Prompt dump", () => {
    const id = "e126c5ba-ce6f-4558-8096-9ca5c07e6ea0"
    const notify = "ch_c9fc9ff4|oc_be3ec98dda1e4f0d172474e6c19d98b"
    const line = `[SDK] INFO [${id}] 启动 Prompt:\n[notify_session_key=${notify}]\n禁止调用send_text`
    const out = formatLogLineForUi(line, (sk) => (sk === id ? "⏰ 定时" : undefined))
    expect(out).toContain(`[notify_session_key=${notify}]`)
    expect(out).toContain("禁止调用send_text")
    expect(out).toMatch(/\[⏰ 定时\] 启动 Prompt:/)
  })
})

describe("日志搜索：按界面上显示的文字找", () => {
  const SK = "ch_c0130dd0|oc_4fef9d454b9264b65fc16d491a99a0a3::project_4a4ee7d6769d"
  const label = (sk: string) => (sk === SK ? "📦 【课时】班型扣减专项" : undefined)
  const line = `2026-12-15 17:42:14.523 [Daemon] INFO 消息已投递(poll): count=1 session=${SK}`

  it("搜标签里的字能命中：原始行里没有、界面上显示着（原来数成 0 条命中）", () => {
    expect(line.includes("班型")).toBe(false)
    expect(logLineMatches(line, "班型", label)).toBe(true)
    expect(logLineMatches(line, "📦", label)).toBe(true)
  })

  it("搜被换掉的会话键本身命中不了：界面上看不到它", () => {
    expect(logLineMatches(line, "project_4a4ee7d6769d", label)).toBe(false)
    expect(logLineMatches(line, "ch_c0130dd0", label)).toBe(false)
  })

  it("没有标签可换时退回短标签，同样按显示的文字找", () => {
    expect(logLineMatches(line, "📦 4a4ee7d6", undefined)).toBe(true)
  })

  it("大小写不敏感；时间、进程、级别、正文都能搜", () => {
    expect(logLineMatches(line, "daemon", label)).toBe(true)
    expect(logLineMatches(line, "info", label)).toBe(true)
    expect(logLineMatches(line, "17:42:14.523", label)).toBe(true)
    expect(logLineMatches(line, "消息已投递", label)).toBe(true)
    expect(logLineMatches(line, "不存在的词", label)).toBe(false)
  })

  it("空搜索词不命中任何行", () => {
    expect(logLineMatches(line, "", label)).toBe(false)
  })

  it("⏎ 在界面上是换行：搜换行后的内容能命中，搜 ⏎ 本身不能", () => {
    const multi = "2026-12-15 17:42:14.523 [SDK] INFO 第一行⏎第二行内容"
    expect(logLineMatches(multi, "第二行", label)).toBe(true)
    expect(logLineMatches(multi, "⏎", label)).toBe(false)
  })

  it("不是标准格式的行整行当正文", () => {
    expect(parseLogLineForUi("  at foo (bar.ts:1)", label)).toEqual({ kind: "plain", text: "  at foo (bar.ts:1)" })
    expect(logLineMatches("  at foo (bar.ts:1)", "bar.ts", label)).toBe(true)
  })

  it("Prompt 全文那类行不换标签：会话键原样保留，搜得到", () => {
    const prompt = `2026-12-15 17:42:14.523 [SDK] INFO [${SK}] worker 回合 Prompt:⏎{"session_key":"${SK}"}`
    expect(logLineMatches(prompt, "project_4a4ee7d6769d", label)).toBe(true)
  })

  it("命中的判断和高亮用同一组文字：每一段单独找，不跨段", () => {
    const view = parseLogLineForUi(line, label)
    expect(view.kind).toBe("entry")
    expect(logLineSegments(view).slice(0, 3)).toEqual(["2026-12-15 17:42:14.523", "[Daemon]", "INFO"])
    // 跨时间和进程的词，界面不会高亮，也就不算命中
    expect(logLineMatches(line, "523 [Daemon]", label)).toBe(false)
  })
})
