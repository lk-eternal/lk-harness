/** daemon 给出的群信息：群名、成员、机器人自己、主用户；哪些情况取不到、取不到哪一项不影响其余 */
import { describe, expect, it, vi } from "vitest"
import { loadGroupInfo } from "../src/daemon.js"

type Rt = NonNullable<Parameters<typeof loadGroupInfo>[0]>

function fakeRt(over: Record<string, unknown> = {}) {
  const chatGet = vi.fn(async (_req: unknown): Promise<unknown> => ({ data: { name: "lk-harness 测试群" } }))
  const fetchChatMemberNames = vi.fn(async (_chatId: string): Promise<Record<string, string> | null> => ({ ou_a: "陈禄江", ou_main: "李安" }))
  const rt = {
    cfg: { id: "ch_f", name: "AI Support", mainUserEnabled: true, mainUserOpenId: "ou_main" },
    botOpenId: "ou_bot",
    botName: "安若流年",
    client: { im: { chat: { get: chatGet } } },
    sender: { fetchChatMemberNames },
    ...over,
  } as unknown as Rt
  return { rt, chatGet, fetchChatMemberNames }
}

describe("loadGroupInfo", () => {
  it("群名、成员、机器人自己、主用户都带上；按群 ID（不带通道前缀）去问飞书", async () => {
    const { rt, chatGet, fetchChatMemberNames } = fakeRt()
    expect(await loadGroupInfo(rt, "oc_g1")).toEqual({
      ok: true,
      name: "lk-harness 测试群",
      members: [{ id: "ou_a", name: "陈禄江" }, { id: "ou_main", name: "李安" }],
      bot: { id: "ou_bot", name: "安若流年" },
      mainUser: "ou_main",
    })
    expect(fetchChatMemberNames).toHaveBeenCalledWith("oc_g1")
    expect(chatGet).toHaveBeenCalledWith({ path: { chat_id: "oc_g1" } })
  })

  it("群成员拿不到（没权限、机器人不在群里）：不成功，说明原因", async () => {
    const { rt, fetchChatMemberNames } = fakeRt()
    fetchChatMemberNames.mockResolvedValue(null)
    const r = await loadGroupInfo(rt, "oc_g1")
    expect(r.ok).toBe(false)
    expect(r.error).toContain("读取群成员的权限")
  })

  it("群名拿不到（接口报错、没有这一项）：成员照给，只是没有群名", async () => {
    const a = fakeRt()
    a.chatGet.mockRejectedValue(new Error("403"))
    const ra = await loadGroupInfo(a.rt, "oc_g1")
    expect(ra.ok).toBe(true)
    expect(ra).not.toHaveProperty("name")
    expect(ra.members).toHaveLength(2)

    const b = fakeRt()
    b.chatGet.mockResolvedValue({ data: {} })
    expect(await loadGroupInfo(b.rt, "oc_g1")).not.toHaveProperty("name")
  })

  it.each([
    ["没有这个通道", undefined],
    ["通道没连上（没有客户端）", fakeRt({ client: undefined }).rt],
    ["不是飞书通道（没有发送器）", fakeRt({ sender: undefined }).rt],
  ])("%s：不成功，不去问飞书", async (_name, rt) => {
    const r = await loadGroupInfo(rt, "oc_g1")
    expect(r.ok).toBe(false)
    expect(r.error).toBeTruthy()
  })

  it("通道没开主用户、或还没记下主用户：没有 mainUser", async () => {
    expect(await loadGroupInfo(fakeRt({ cfg: { id: "ch_f", mainUserEnabled: false, mainUserOpenId: "ou_main" } }).rt, "oc_g1")).not.toHaveProperty("mainUser")
    expect(await loadGroupInfo(fakeRt({ cfg: { id: "ch_f", mainUserEnabled: true } }).rt, "oc_g1")).not.toHaveProperty("mainUser")
    expect(await loadGroupInfo(fakeRt({ cfg: { id: "ch_f", mainUserEnabled: true, mainUserOpenId: "  " } }).rt, "oc_g1")).not.toHaveProperty("mainUser")
  })

  it("机器人身份：只有 ID（没有应用名）也给；ID 都不知道就没有 bot", async () => {
    expect((await loadGroupInfo(fakeRt({ botName: undefined }).rt, "oc_g1")).bot).toEqual({ id: "ou_bot" })
    expect(await loadGroupInfo(fakeRt({ botOpenId: undefined }).rt, "oc_g1")).not.toHaveProperty("bot")
  })
})
