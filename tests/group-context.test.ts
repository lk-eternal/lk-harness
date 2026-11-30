/** 项目群会话第一轮的群信息：什么会话要、向 daemon 要什么、取不到怎么办。只桩掉 daemon 通信、项目库和日志 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({
  readLockFile: vi.fn(),
  httpPost: vi.fn(),
  getProject: vi.fn(),
  broadcastLog: vi.fn(),
}))

vi.mock("../electron/daemon-client", () => ({ readLockFile: h.readLockFile, httpPost: h.httpPost }))
vi.mock("../src/shared/project-store", () => ({ getProject: h.getProject }))
vi.mock("../electron/ui-logger", () => ({ broadcastLog: h.broadcastLog }))

import { groupForFirstTurn } from "../electron/group-context"

const NOW = new Date(2026, 10, 30, 10, 12, 39).getTime()
const GROUP_CHAT = "ch_f|oc_g1"
const PROJECT = { id: "p1", name: "项目", bindings: [{ kind: "group", channelId: "ch_f", chatKey: GROUP_CHAT }] }
const REPLY = {
  ok: true,
  name: "lk-harness 测试群",
  members: [{ id: "ou_a", name: "陈禄江" }, { id: "ou_main", name: "李安" }],
  bot: { id: "ou_bot", name: "安若流年" },
  mainUser: "ou_main",
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(NOW)
  for (const fn of Object.values(h)) fn.mockReset()
  h.readLockFile.mockReturnValue({ pid: 1, port: 19528, version: "t" })
  h.getProject.mockImplementation((id: string) => (id === "p1" ? PROJECT : undefined))
  h.httpPost.mockResolvedValue(REPLY)
})
afterEach(() => { vi.useRealTimers() })

const ctx = (sessionKey?: string) => ({ sessionKey }) as never

describe("groupForFirstTurn：项目专属群会话", () => {
  it("向 daemon 要这个群的信息，群 ID 去掉通道前缀，名单和机器人、主用户原样带上", async () => {
    const group = await groupForFirstTurn(ctx(`${GROUP_CHAT}::project_p1`))

    expect(h.httpPost).toHaveBeenCalledTimes(1)
    expect(h.httpPost.mock.calls[0][0]).toBe("http://127.0.0.1:19528/api/group-info")
    expect(h.httpPost.mock.calls[0][1]).toEqual({ chatId: GROUP_CHAT })
    expect(group).toEqual({
      id: "oc_g1",
      name: "lk-harness 测试群",
      at: NOW,
      self: REPLY.bot,
      mainUser: "ou_main",
      members: REPLY.members,
    })
  })

  it("群名、机器人、主用户 daemon 没给：只有名单也照给", async () => {
    h.httpPost.mockResolvedValue({ ok: true, members: [{ id: "ou_a", name: "陈禄江" }] })
    expect(await groupForFirstTurn(ctx(`${GROUP_CHAT}::project_p1`))).toEqual({
      id: "oc_g1", name: undefined, at: NOW, self: undefined, mainUser: undefined, members: [{ id: "ou_a", name: "陈禄江" }],
    })
  })
})

describe("groupForFirstTurn：不是项目专属群会话就不要", () => {
  it.each([
    ["项目的主聊天会话（项目没接这个聊天当群）", "ch_f|ou_main::project_p1"],
    ["别的群里的项目会话（这个群不是项目的专属群）", "ch_f|oc_other::project_p1"],
    ["普通群会话", `${GROUP_CHAT}::D:\\ws\\a`],
    ["项目已经不存在", `${GROUP_CHAT}::project_gone`],
    ["没有会话键", ""],
  ])("%s", async (_name, sessionKey) => {
    expect(await groupForFirstTurn(ctx(sessionKey || undefined))).toBeUndefined()
    expect(h.httpPost).not.toHaveBeenCalled()
    expect(h.broadcastLog).not.toHaveBeenCalled()
  })
})

describe("groupForFirstTurn：取不到就不给，不抛出", () => {
  const key = `${GROUP_CHAT}::project_p1`

  it("daemon 没起（没有锁文件）：不问，不提示", async () => {
    h.readLockFile.mockReturnValue(null)
    expect(await groupForFirstTurn(ctx(key))).toBeUndefined()
    expect(h.httpPost).not.toHaveBeenCalled()
  })

  it("daemon 说没取到（没权限、机器人不在群里）：不给，WARN 里带原因", async () => {
    h.httpPost.mockResolvedValue({ ok: false, error: "拉取群成员失败（需开通读取群成员的权限，且机器人在群里）" })
    expect(await groupForFirstTurn(ctx(key))).toBeUndefined()
    expect(h.broadcastLog).toHaveBeenCalledTimes(1)
    expect(h.broadcastLog.mock.calls[0][0]).toContain("拉取群成员失败")
    expect(h.broadcastLog.mock.calls[0][1]).toBe("WARN")
  })

  it("daemon 没有回复内容：不给", async () => {
    h.httpPost.mockResolvedValue(null)
    expect(await groupForFirstTurn(ctx(key))).toBeUndefined()
    expect(h.broadcastLog).toHaveBeenCalledTimes(1)
  })

  it("请求出错（超时、连不上）：不给，WARN", async () => {
    h.httpPost.mockRejectedValue(new Error("timeout"))
    expect(await groupForFirstTurn(ctx(key))).toBeUndefined()
    expect(h.broadcastLog.mock.calls[0][0]).toContain("timeout")
  })

  it("读项目出错：不给，WARN", async () => {
    h.getProject.mockImplementation(() => { throw new Error("坏文件") })
    expect(await groupForFirstTurn(ctx(key))).toBeUndefined()
    expect(h.broadcastLog.mock.calls[0][0]).toContain("坏文件")
  })
})
