/**
 * 真 agy 冒烟（默认跳过，不联网、不扣额度）。要跑：
 *   PowerShell:  $env:AGY_REAL = "1"; npx vitest run tests/agy-real-smoke.test.ts
 * 前提：本机装了 agy 且已登录。每个用例会真发几轮很短的提示词（扣一点额度）。
 *
 * 它验证假 agy 没法替我们证明的事：我们的客户端 / 建会话逻辑和真 agy 的实际行为对得上，
 * 尤其是「恢复会话时，新的系统提示词有没有生效」（worker 在规则 / Skill 名单变化后靠它换提示词）。
 */
import { afterEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { openAgySession, type OpenedAgySession } from "../electron/agy-acp-session"
import { chunkText, isAgyInBandError } from "../electron/agy-acp-map"
import type { AcpUpdate } from "../electron/acp-client"

const AGY = process.env.AGY_BIN || path.join(process.env.LOCALAPPDATA ?? "", "agy", "bin", process.platform === "win32" ? "agy.exe" : "agy")
const enabled = !!process.env.AGY_REAL && fs.existsSync(AGY)

const opened: OpenedAgySession[] = []
let dir = ""

afterEach(async () => {
  const all = opened.splice(0)
  for (const o of all) o.client.kill()
  await Promise.all(all.map((o) => o.client.exited))
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  dir = ""
})

async function open(over: { resumeSessionId?: string; append: string; allowTools?: boolean; onToolCall?: () => void }): Promise<{ s: OpenedAgySession; ask: (text: string) => Promise<string> }> {
  let current = ""
  const s = await openAgySession({
    command: AGY,
    args: ["acp"],
    env: process.env,
    cwd: dir,
    mcpServers: [],
    systemPromptAppend: over.append,
    resumeSessionId: over.resumeSessionId,
    handlers: {
      onUpdate: (_sid: string | undefined, u: AcpUpdate) => {
        if (u.sessionUpdate === "agent_message_chunk") current += chunkText(u) ?? ""
        if (u.sessionUpdate === "tool_call") over.onToolCall?.()
      },
      onPermission: () => (over.allowTools ? "allow" : "deny"),
    },
    log: (level, message) => console.log(`[open ${level}] ${message}`),
  })
  opened.push(s)
  return {
    s,
    ask: async (text) => {
      current = ""
      const r = await s.client.prompt(s.sessionId, text)
      console.log(`[turn] stop=${r.stopReason} text=${JSON.stringify(current)}`)
      return current
    },
  }
}

describe.skipIf(!enabled)("真 agy 冒烟", () => {
  it("新建会话：系统提示词生效，回合正常结束，没有带内失败", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-real-"))
    const { s, ask } = await open({ append: "【宿主规则】你每次回复的第一行必须只写 ALPHA，换行后再回答问题。" })
    console.log(`[session] ${s.sessionId} model=${s.modelId} resumed=${s.resumed} agy=${s.agentVersion}`)
    expect(s.models.length).toBeGreaterThan(0)
    const text = await ask("1+1 等于几？只回答数字。")
    expect(isAgyInBandError(text)).toBe(false)
    expect(text).toContain("ALPHA")
    expect(text).toContain("2")
  }, 240_000)

  it("恢复会话：上下文还在；换了系统提示词，看哪一版生效", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-real-"))
    const first = await open({ append: "【宿主规则】你每次回复的第一行必须只写 ALPHA，换行后再回答问题。" })
    await first.ask("请记住暗号：蓝鲸-7731。只回答「记住了」。")
    const id = first.s.sessionId
    first.s.client.kill()
    await first.s.client.exited

    const second = await open({ resumeSessionId: id, append: "【宿主规则】你每次回复的第一行必须只写 BETA，换行后再回答问题。" })
    expect(second.s.resumed).toBe(true)
    expect(second.s.sessionId).toBe(id)
    const text = await second.ask("我刚才让你记住的暗号是什么？")
    expect(isAgyInBandError(text)).toBe(false)
    // 上下文必须还在
    expect(text).toContain("7731")
    // 哪一版系统提示词生效：只记录，不断言（真实行为是什么，实现就按什么来）
    console.log(`[resume-systemprompt] ALPHA=${text.includes("ALPHA")} BETA=${text.includes("BETA")}`)
  }, 360_000)

  it("回合中插话：第一个 prompt 提前以 end_turn 返回，回合继续并照办插话，最后一个 prompt 收尾", async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-real-"))
    let toolCalls = 0
    const { s } = await open({ append: "【宿主规则】按用户说的一步一步做事，用工具创建文件。", allowTools: true, onToolCall: () => { toolCalls++ } })
    const first = s.client.prompt(s.sessionId, "请在当前目录里，一个接一个地创建 4 个文本文件 a1.txt、a2.txt、a3.txt、a4.txt，每个文件的内容就是它自己的文件名。必须逐个创建，不要合并成一步。")
    // 等 agy 真的开始干活再插话
    const startedAt = Date.now()
    while (toolCalls === 0 && Date.now() - startedAt < 120_000) await new Promise((r) => setTimeout(r, 100))
    expect(toolCalls).toBeGreaterThan(0)
    const second = s.client.prompt(s.sessionId, "补充一个要求：全部做完之后，再创建 steer.txt，内容写 STEERED。")

    const firstResult = await first
    const secondResult = await second
    console.log(`[steer] first=${firstResult.stopReason} second=${secondResult.stopReason} toolCalls=${toolCalls} files=${fs.readdirSync(dir).join(",")}`)
    // 第一个 prompt 提前返回不代表回合结束：到最后一个 prompt 返回时，所有活（含插话要求）都该做完
    expect(firstResult.stopReason).toBe("end_turn")
    expect(secondResult.stopReason).toBe("end_turn")
    expect(fs.existsSync(path.join(dir, "steer.txt"))).toBe(true)
    expect(fs.existsSync(path.join(dir, "a1.txt"))).toBe(true)
  }, 420_000)
})
