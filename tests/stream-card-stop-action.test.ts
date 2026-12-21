/**
 * 流式卡页脚上的停止按钮（回调 kind=stop_turn）：只有这一轮的提问者和主用户点了才算数。
 *
 * 直接驱动 daemon 里真实的 handleCardAction；指令队列落在临时目录，
 * 放行 = 写出一条 /x 指令（和用户自己发 /x 一样），拒绝 = 一条都不写。
 *
 * 判定（mayStopTurn）：主用户随时可以；其他人只有「这一轮的发言人」本人可以。
 * 没有发言人（系统消息、定时任务发起的轮次）、认不出点击人，都只有主用户能停。
 */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  // daemon 在导入时就读 APP_DATA_DIR（指令文件落在里面），必须先于 import 设好
  const dir = (require("node:fs") as typeof import("node:fs")).mkdtempSync(
    (require("node:path") as typeof import("node:path")).join((require("node:os") as typeof import("node:os")).tmpdir(), "claw-stop-turn-"),
  )
  process.env.APP_DATA_DIR = dir
  return { dir }
})

import { agentStreamCards, channels, handleCardAction, questionRounds, standbyStreamCards } from "../src/daemon.js"
import { ensureGlobalCommandsDir } from "../src/shared/session-entry-paths.js"

type El = Record<string, any>
const CHANNEL = "ch_stop_turn_test"
const CHAT_ID = "oc_stop_turn_test"
const SESSION = `${CHANNEL}|${CHAT_ID}::D:\\ws\\stop-turn-test`
const MESSAGE = "om_stop_turn_test"

const OWNER = "ou_owner"
const MAIN = "ou_main"
const OTHER = "ou_other"

const rt: any = {
  cfg: { id: CHANNEL, name: "stop-turn-test", type: "feishu", mainUserEnabled: true, mainUserChatId: "oc_main", mainUserOpenId: MAIN, workspaceDir: "" },
  lastP2pChatId: null,
  bindArmed: false,
}

const commandFiles = (): El[] => {
  const dir = ensureGlobalCommandsDir(h.dir)
  return fs.readdirSync(dir).filter((f) => f.endsWith(".fcmd")).map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8")))
}

/** 一张正在跑的流式卡 */
function seedCard(messageId = MESSAGE) {
  agentStreamCards.set(SESSION, {
    cardId: "card_stop_turn_test", messageId, sequence: 0, channelId: CHANNEL, showThinking: false,
    lastHash: "", lastSegments: [], mcpReplies: [], createdAt: Date.now(), inflight: Promise.resolve(),
    panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set(), questionBlocks: [],
  } as any)
}

const stop = (operatorOpenId?: string, messageId = MESSAGE) =>
  handleCardAction(rt, { messageId, chatId: CHAT_ID, operatorOpenId, value: { kind: "stop_turn" } } as any) as Promise<El>

/** 一张已经收口、标着连续对话中的流式卡（只登记在保活表里） */
function seedStandbyCard(messageId = MESSAGE) {
  standbyStreamCards.set(SESSION, {
    cardId: "card_stop_turn_test", messageId, standby: true, sequence: 0, channelId: CHANNEL, showThinking: false,
    lastHash: "", lastSegments: [], mcpReplies: [], createdAt: Date.now(), inflight: Promise.resolve(),
    panelSeq: 0, knownPanelIds: new Set(), expandedPanelIds: new Set(), questionBlocks: [],
  } as any)
}

const endStandby = (operatorOpenId?: string, messageId = MESSAGE) =>
  handleCardAction(rt, { messageId, chatId: CHAT_ID, operatorOpenId, value: { kind: "end_standby" } } as any) as Promise<El>

beforeEach(() => {
  channels.set(CHANNEL, rt)
  questionRounds.setOwner(SESSION, undefined) // questionRounds 是 daemon 里的单例，别让上一条的发言人漏进来
  const dir = ensureGlobalCommandsDir(h.dir)
  for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { force: true })
})
afterEach(() => {
  agentStreamCards.delete(SESSION)
  standbyStreamCards.delete(SESSION)
  channels.delete(CHANNEL)
  questionRounds.setOwner(SESSION, undefined)
})
afterAll(() => {
  fs.rmSync(h.dir, { recursive: true, force: true })
})

describe("流式卡停止按钮：谁点有效", () => {
  it("这一轮的提问者点：放行，等同发了一条 /x", async () => {
    seedCard()
    questionRounds.setOwner(SESSION, OWNER)
    const r = await stop(OWNER)
    expect(r.toast).toMatchObject({ type: "info", content: "正在停止…" })
    const cmds = commandFiles()
    expect(cmds).toHaveLength(1)
    // 不回写这张流式卡（fromCard 不设），停成功也不另发结果（quiet）
    expect(cmds[0]).toMatchObject({ command: "/x", messageId: MESSAGE, senderOpenId: OWNER, quiet: true })
    expect(cmds[0].fromCard).toBeFalsy()
  })

  it("主用户点（不是提问者）：放行", async () => {
    seedCard()
    questionRounds.setOwner(SESSION, OWNER)
    const r = await stop(MAIN)
    expect(r.toast).toMatchObject({ type: "info" })
    expect(commandFiles()).toHaveLength(1)
    expect(commandFiles()[0]).toMatchObject({ command: "/x", senderOpenId: MAIN, senderIsMainUser: true })
  })

  it("群里的其他成员点：拒绝，一条指令都不发", async () => {
    seedCard()
    questionRounds.setOwner(SESSION, OWNER)
    const r = await stop(OTHER)
    expect(r.toast).toMatchObject({ type: "warning", content: "只有提问的人和主用户能停止" })
    expect(commandFiles()).toHaveLength(0)
  })

  it("这一轮没有发言人（系统消息、定时任务）：非主用户都不行，主用户可以", async () => {
    seedCard()
    expect((await stop(OWNER)).toast).toMatchObject({ type: "warning" })
    expect(commandFiles()).toHaveLength(0)

    expect((await stop(MAIN)).toast).toMatchObject({ type: "info" })
    expect(commandFiles()).toHaveLength(1)
  })

  it("认不出点击人：拒绝", async () => {
    seedCard()
    questionRounds.setOwner(SESSION, OWNER)
    const r = await stop(undefined)
    expect(r.toast).toMatchObject({ type: "warning", content: "只有提问的人和主用户能停止" })
    expect(commandFiles()).toHaveLength(0)
  })

  it("主用户功能没开：主用户的 open_id 也不特殊对待，只认提问者", async () => {
    seedCard()
    questionRounds.setOwner(SESSION, OWNER)
    rt.cfg.mainUserEnabled = false
    try {
      expect((await stop(MAIN)).toast).toMatchObject({ type: "warning" })
      expect(commandFiles()).toHaveLength(0)
      expect((await stop(OWNER)).toast).toMatchObject({ type: "info" })
      expect(commandFiles()).toHaveLength(1)
    } finally {
      rt.cfg.mainUserEnabled = true
    }
  })

  it("这张卡已经不在了（这一轮结束、或重启后的旧卡）：提示已结束，不发指令", async () => {
    questionRounds.setOwner(SESSION, OWNER)
    const r = await stop(OWNER, "om_gone")
    expect(r.toast).toMatchObject({ type: "warning", content: "这一轮已经结束" })
    expect(commandFiles()).toHaveLength(0)
  })
})

describe("流式卡结束保活钮：谁点有效", () => {
  it("提问者点：放行，发出一条带会话的 /end-standby（fromCard、quiet）", async () => {
    seedStandbyCard()
    questionRounds.setOwner(SESSION, OWNER)
    const r = await endStandby(OWNER)
    expect(r.toast).toMatchObject({ type: "info", content: "正在结束保活…" })
    const cmds = commandFiles()
    expect(cmds).toHaveLength(1)
    expect(cmds[0]).toMatchObject({ command: "/end-standby", messageId: MESSAGE, sessionKey: SESSION, senderOpenId: OWNER, fromCard: true, quiet: true })
  })

  it("主用户点：放行", async () => {
    seedStandbyCard()
    questionRounds.setOwner(SESSION, OWNER)
    const r = await endStandby(MAIN)
    expect(r.toast).toMatchObject({ type: "info" })
    expect(commandFiles()).toHaveLength(1)
  })

  it("群里的其他成员点：拒绝，一条指令都不发", async () => {
    seedStandbyCard()
    questionRounds.setOwner(SESSION, OWNER)
    const r = await endStandby(OTHER)
    expect(r.toast).toMatchObject({ type: "warning", content: "只有提问的人和主用户能结束保活" })
    expect(commandFiles()).toHaveLength(0)
  })

  it("这张卡已经不在保活登记里（已结束、或只是张运行中的卡）：提示已结束，不发指令", async () => {
    seedCard()
    questionRounds.setOwner(SESSION, OWNER)
    const r = await endStandby(OWNER)
    expect(r.toast).toMatchObject({ type: "warning", content: "这一轮已经结束" })
    expect(commandFiles()).toHaveLength(0)
  })
})
