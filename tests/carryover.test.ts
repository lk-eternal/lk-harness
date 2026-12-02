import { describe, it, expect, beforeEach, afterEach } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"
import * as os from "node:os"
import {
  turnsFromPiMessages,
  takeLastTurns,
  CARRYOVER_TURNS,
  replyTexts,
  mergeLegacyTurns,
  appendMirrorTurns,
  readMirrorTurns,
  clearMirror,
  initCarryoverStore,
  resetCarryoverStoreForTests,
  stashCarryover,
  peekCarryover,
  consumeCarryover,
  pendingHistoryTurns,
} from "../electron/carryover.js"
import { sessionEntryDir } from "../src/shared/session-entry-paths.js"
import { MIRROR_MAX_BYTES } from "../src/shared/session-mirror.js"
import {
  initSessionResourceStore,
  resetSessionResourceStoreForTests,
  setSessionResourceOverride,
  getSessionResourceOverride,
  clearSessionResourceOverride,
  resolveResourceForSession,
} from "../src/shared/session-resource-store.js"

describe("turnsFromPiMessages", () => {
  it("跳过工具块与报错空回合，拆出旧账本里[本轮投递]的真用户正文", () => {
    const turns = turnsFromPiMessages([
      { role: "user", content: "[冷启动] 请先非阻塞 poll-message" },
      {
        role: "user",
        content: '[本轮投递]\n```json\n{"session":{},"messages":[{"text":"回调重试会重复入账"}]}\n```',
      },
      { role: "assistant", content: [] },
      {
        role: "assistant",
        content: [{ type: "text", text: "加了幂等键" }, { type: "tool_call", text: "x" }],
      },
    ])
    expect(turns).toEqual([
      { role: "user", text: "回调重试会重复入账" },
      { role: "assistant", text: "加了幂等键" },
    ])
  })

  it("拆出 turn 标签里的真用户正文：记忆、历史、引用不算；一条用户消息里的多条正文各成一轮", () => {
    const content = [
      '<turn chat="p2p" now="2026-11-25 周三 10:19 (UTC+8)">',
      "<memory>",
      '<item key="k" created="2026-11-24 14:03" updated="2026-11-24 14:03">记忆内容</item>',
      "</memory>",
      "<history>",
      '<message from="user">',
      "搬来的旧问题",
      "</message>",
      "</history>",
      '<message id="m1" at="2026-11-25 10:18" from="user">',
      '<quote id="q" from="bot">',
      "被引用的",
      "</quote>",
      "第一条",
      "</message>",
      '<message id="m2" from="user">',
      "第二条",
      "</message>",
      "</turn>",
    ].join("\n")
    expect(turnsFromPiMessages([{ role: "user", content }])).toEqual([
      { role: "user", text: "第一条" },
      { role: "user", text: "第二条" },
    ])
  })
})

describe("takeLastTurns", () => {
  it("轮数与字符双封顶，超了砍最旧", () => {
    const turns = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `t${i}-xxxxxxxxxx`,
    }))
    const out = takeLastTurns(turns, 10, 8000)
    expect(out.length).toBe(10)
    expect(out[0].text.startsWith("t10")).toBe(true)
    const big = [{ role: "user" as const, text: "a".repeat(7000) }, { role: "assistant" as const, text: "b".repeat(2000) }]
    expect(takeLastTurns(big, 10, 8000).length).toBe(1)
  })
})

describe("replyTexts", () => {
  it("只取 reply 段正文", () => {
    expect(replyTexts([
      { type: "reply", text: "好了" },
      { type: "thinking", text: "想想" },
      { type: "reply", text: "  " },
    ])).toEqual(["好了"])
  })
})

describe("mergeLegacyTurns", () => {
  it("老账本去重后拼前面", () => {
    const legacy = [
      { role: "user" as const, text: "旧问题" },
      { role: "assistant" as const, text: "旧回答" },
    ]
    const mirror = [{ role: "assistant" as const, text: "旧回答" }]
    expect(mergeLegacyTurns(legacy, mirror)).toEqual([
      { role: "user", text: "旧问题" },
      { role: "assistant", text: "旧回答" },
    ])
    expect(mergeLegacyTurns(legacy, [])).toEqual(legacy)
  })
})

describe("mirror", () => {
  let dataDir: string
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-mirror-"))
    initCarryoverStore(dataDir)
  })
  afterEach(() => {
    resetCarryoverStoreForTests()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  it("记一笔、读回、清空", () => {
    appendMirrorTurns("sk", [
      { role: "user", text: "你好" },
      { role: "assistant", text: "在" },
      { role: "user", text: "  " },
    ])
    expect(readMirrorTurns("sk")).toMatchObject([
      { role: "user", text: "你好" },
      { role: "assistant", text: "在" },
    ])
    clearMirror("sk")
    expect(readMirrorTurns("sk")).toEqual([])
  })

  it("清空不存在的会话的镜像：不会建出会话目录（删除会话后异步的清空不能把目录建回来）", () => {
    const entry = sessionEntryDir(dataDir, "ch_a|oc_gone::D:\\ws\\a")
    expect(fs.existsSync(entry)).toBe(false)
    clearMirror("ch_a|oc_gone::D:\\ws\\a")
    expect(fs.existsSync(entry)).toBe(false)
    expect(fs.readdirSync(path.join(dataDir, "sessions")).filter((n) => !n.startsWith(".") && n !== "_global")).toEqual([])
  })

  it("镜像存得比搬运窗口多：存 100 轮全在，搬运仍只取最近 30 轮", () => {
    appendMirrorTurns("sk", Array.from({ length: 100 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `第${i + 1}轮`,
    })))
    expect(readMirrorTurns("sk")).toHaveLength(100)
    const carried = takeLastTurns(readMirrorTurns("sk"))
    expect(carried).toHaveLength(CARRYOVER_TURNS)
    expect(carried[0].text).toBe("第71轮")
    expect(carried.at(-1)?.text).toBe("第100轮")
  })

  it("清空已有的镜像：只删镜像文件，会话目录和里面别的文件还在", () => {
    appendMirrorTurns("sk", [{ role: "user", text: "你好" }])
    const entry = sessionEntryDir(dataDir, "sk")
    fs.writeFileSync(path.join(entry, "state.json"), "{}")
    clearMirror("sk")
    expect(fs.existsSync(path.join(entry, "mirror.jsonl"))).toBe(false)
    expect(fs.existsSync(path.join(entry, "state.json"))).toBe(true)
  })
})

describe("carryover store", () => {
  let dataDir: string
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-carry-"))
    initCarryoverStore(dataDir)
  })
  afterEach(() => {
    resetCarryoverStoreForTests()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  it("单次消费，peek 不删除", () => {
    stashCarryover("sk", { turns: 2, fromLabel: "A", toLabel: "B", history: [{ role: "user", text: "hi" }] })
    expect(peekCarryover("sk")?.turns).toBe(2)
    expect(peekCarryover("sk")?.turns).toBe(2)
    expect(consumeCarryover("sk")?.turns).toBe(2)
    expect(consumeCarryover("sk")).toBeUndefined()
  })
  it("无 history 即无单", () => {
    stashCarryover("sk2", { turns: 0, fromLabel: "A", toLabel: "B", history: [] })
    expect(pendingHistoryTurns(peekCarryover("sk2")!)).toEqual([])
  })
  it("毒 resume 逃生：镜像 30 轮搬运后消费端可续上", () => {
    const sk = "poisoned-session"
    appendMirrorTurns(sk, Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      text: `第${i + 1}轮`,
    })))
    // 生产端（force 失败 catch 内同款逻辑）
    const history = takeLastTurns(readMirrorTurns(sk))
    expect(history).toHaveLength(30)
    expect(history[0]).toMatchObject({ role: "user", text: "第11轮" })
    stashCarryover(sk, {
      turns: history.length,
      fromLabel: "poisoned-resume",
      toLabel: "fresh",
      history,
    })
    // 消费端（launchAgent 同款逻辑）
    const pending = peekCarryover(sk)
    expect(pendingHistoryTurns(pending!)).toHaveLength(30)
    expect(consumeCarryover(sk)?.turns).toBe(30)
    expect(consumeCarryover(sk)).toBeUndefined()
  })
  it("mirror 字节封顶砍最旧行", () => {
    const half = MIRROR_MAX_BYTES / 2 + 100
    appendMirrorTurns("sk", [{ role: "user", text: "a".repeat(half) }])
    appendMirrorTurns("sk", [{ role: "assistant", text: "b".repeat(half) }])
    expect(readMirrorTurns("sk")).toHaveLength(1)
  })
})

describe("session-resource-store", () => {
  let dataDir: string
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "claw-res-"))
    initSessionResourceStore(dataDir)
  })
  afterEach(() => {
    resetSessionResourceStoreForTests()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  it("override 优先于通道默认，可清", () => {
    expect(resolveResourceForSession("sk", "ch-default")).toBe("ch-default")
    setSessionResourceOverride("sk", "res-b")
    expect(getSessionResourceOverride("sk")).toBe("res-b")
    expect(resolveResourceForSession("sk", "ch-default")).toBe("res-b")
    clearSessionResourceOverride("sk")
    expect(resolveResourceForSession("sk", "ch-default")).toBe("ch-default")
  })

  it("新会话供应商回退父chat（q3带供应商不断）", () => {
    const chat = "ch_a|oc_111"
    const project = `${chat}::project_p1`
    setSessionResourceOverride(chat, "res-q3")
    expect(getSessionResourceOverride(project)).toBe("res-q3")
    expect(resolveResourceForSession(project, "ch-default")).toBe("res-q3")
  })
})
