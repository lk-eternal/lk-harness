/** 飞书发送者姓名：群里按群成员列表、私聊按通讯录；缓存、冷却、同时只问一次、不打乱入队顺序 */
import { describe, expect, it, vi } from "vitest"
import { SENDER_NAME_RETRY_MS, SENDER_NAME_TIMEOUT_MS, createSenderNameResolver, type SenderNameSources } from "../src/sender-names"

const GROUP = { type: "group", id: "oc_g" }
const P2P = { type: "p2p", id: "oc_p" }

function setup(over: Partial<SenderNameSources> = {}) {
  let clock = 1_000_000
  const groupMembers = vi.fn<SenderNameSources["groupMembers"]>(async () => ({ ou_a: "陈禄江", ou_b: "李安" }))
  const contact = vi.fn<SenderNameSources["contact"]>(async () => "张三")
  const resolver = createSenderNameResolver({ groupMembers, contact, now: () => clock, ...over })
  return { resolver, groupMembers, contact, advance: (ms: number) => { clock += ms } }
}

describe("createSenderNameResolver：群里", () => {
  it("按群成员列表取名，一次拉全，同群的其他人不再请求", async () => {
    const { resolver, groupMembers, contact } = setup()
    expect(await resolver.resolve("ou_a", GROUP)).toBe("陈禄江")
    expect(await resolver.resolve("ou_b", GROUP)).toBe("李安")
    expect(groupMembers).toHaveBeenCalledTimes(1)
    expect(groupMembers).toHaveBeenCalledWith("oc_g")
    expect(contact).not.toHaveBeenCalled()
  })

  it("不在成员列表里：没有姓名；冷却内不重问，过了冷却再问一次（新成员入群后能取到）", async () => {
    const { resolver, groupMembers, advance } = setup()
    expect(await resolver.resolve("ou_new", GROUP)).toBeUndefined()
    expect(await resolver.resolve("ou_new", GROUP)).toBeUndefined()
    expect(groupMembers).toHaveBeenCalledTimes(1)
    groupMembers.mockResolvedValueOnce({ ou_new: "王五" })
    advance(SENDER_NAME_RETRY_MS)
    expect(await resolver.resolve("ou_new", GROUP)).toBe("王五")
    expect(groupMembers).toHaveBeenCalledTimes(2)
  })

  it("拉取失败（返回 null）：没有姓名，冷却内只问一次", async () => {
    const groupMembers = vi.fn<SenderNameSources["groupMembers"]>(async () => null)
    const { resolver } = setup({ groupMembers })
    expect(await resolver.resolve("ou_a", GROUP)).toBeUndefined()
    expect(await resolver.resolve("ou_a", GROUP)).toBeUndefined()
    expect(groupMembers).toHaveBeenCalledTimes(1)
  })

  it("不同的群各自拉各自的", async () => {
    const { resolver, groupMembers } = setup()
    await resolver.resolve("ou_a", GROUP)
    await resolver.resolve("ou_a", { type: "group", id: "oc_other" })
    await resolver.resolve("ou_z", { type: "group", id: "oc_other" })
    expect(groupMembers.mock.calls.map((c) => c[0])).toEqual(["oc_g", "oc_other"])
  })
})

describe("createSenderNameResolver：私聊", () => {
  it("按通讯录取名并记住", async () => {
    const { resolver, contact, groupMembers } = setup()
    expect(await resolver.resolve("ou_x", P2P)).toBe("张三")
    expect(await resolver.resolve("ou_x", P2P)).toBe("张三")
    expect(contact).toHaveBeenCalledTimes(1)
    expect(contact).toHaveBeenCalledWith("ou_x")
    expect(groupMembers).not.toHaveBeenCalled()
  })

  it("通讯录查不到：没有姓名，冷却内不重问，过了冷却再问", async () => {
    const contact = vi.fn<SenderNameSources["contact"]>(async () => undefined)
    const { resolver, advance } = setup({ contact })
    expect(await resolver.resolve("ou_x", P2P)).toBeUndefined()
    expect(await resolver.resolve("ou_x", P2P)).toBeUndefined()
    expect(contact).toHaveBeenCalledTimes(1)
    advance(SENDER_NAME_RETRY_MS)
    await resolver.resolve("ou_x", P2P)
    expect(contact).toHaveBeenCalledTimes(2)
  })
})

describe("createSenderNameResolver：边界", () => {
  it("没有 open_id：直接没有姓名，不请求", async () => {
    const { resolver, groupMembers, contact } = setup()
    expect(await resolver.resolve(undefined, GROUP)).toBeUndefined()
    expect(await resolver.resolve("", P2P)).toBeUndefined()
    expect(groupMembers).not.toHaveBeenCalled()
    expect(contact).not.toHaveBeenCalled()
  })

  it("同一个群同时来两条：只问一次，两条都拿到姓名", async () => {
    let release!: (v: Record<string, string>) => void
    const groupMembers = vi.fn<SenderNameSources["groupMembers"]>(() => new Promise((r) => { release = r }))
    const { resolver } = setup({ groupMembers })
    const first = resolver.resolve("ou_a", GROUP)
    const second = resolver.resolve("ou_b", GROUP)
    release({ ou_a: "陈禄江", ou_b: "李安" })
    expect(await Promise.all([first, second])).toEqual(["陈禄江", "李安"])
    expect(groupMembers).toHaveBeenCalledTimes(1)
  })

  it("正在拉成员列表时，后到的已有姓名的人也等这一次：不会抢在前面入队", async () => {
    const { resolver, groupMembers, advance } = setup()
    await resolver.resolve("ou_a", GROUP)
    advance(SENDER_NAME_RETRY_MS)
    let release!: (v: Record<string, string>) => void
    groupMembers.mockImplementationOnce(() => new Promise((r) => { release = r }))
    const order: string[] = []
    const stranger = resolver.resolve("ou_new", GROUP).then(() => order.push("stranger"))
    const known = resolver.resolve("ou_a", GROUP).then(() => order.push("known"))
    release({ ou_a: "陈禄江", ou_new: "新人" })
    await Promise.all([stranger, known])
    expect(order).toEqual(["stranger", "known"])
  })

  it("接口一直不返回：等到超时就放行，没有姓名；同群后面的消息不被拖住", async () => {
    vi.useFakeTimers()
    try {
      const groupMembers = vi.fn<SenderNameSources["groupMembers"]>(() => new Promise(() => {}))
      const { resolver } = setup({ groupMembers })
      const first = resolver.resolve("ou_a", GROUP)
      await vi.advanceTimersByTimeAsync(SENDER_NAME_TIMEOUT_MS)
      expect(await first).toBeUndefined()
      expect(await resolver.resolve("ou_b", GROUP)).toBeUndefined()
      expect(groupMembers).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("超时之后接口才返回：姓名照样记下，后面的消息用得上", async () => {
    vi.useFakeTimers()
    try {
      let release!: (v: Record<string, string>) => void
      const groupMembers = vi.fn<SenderNameSources["groupMembers"]>(() => new Promise((r) => { release = r }))
      const { resolver } = setup({ groupMembers })
      const first = resolver.resolve("ou_a", GROUP)
      await vi.advanceTimersByTimeAsync(SENDER_NAME_TIMEOUT_MS)
      expect(await first).toBeUndefined()
      release({ ou_a: "陈禄江" })
      await vi.advanceTimersByTimeAsync(0)
      expect(await resolver.resolve("ou_a", GROUP)).toBe("陈禄江")
      expect(groupMembers).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("createSenderNameResolver：peek", () => {
  it("只看已经取到的姓名：没取过是 undefined 且不联网；这个群有人取过之后，全群成员都能读到", async () => {
    const { resolver, groupMembers, contact } = setup()
    expect(resolver.peek("ou_a")).toBeUndefined()
    expect(groupMembers).not.toHaveBeenCalled()
    expect(contact).not.toHaveBeenCalled()
    await resolver.resolve("ou_b", GROUP)
    expect(resolver.peek("ou_a")).toBe("陈禄江")
    expect(resolver.peek("ou_nobody")).toBeUndefined()
    expect(resolver.peek(undefined)).toBeUndefined()
    expect(groupMembers).toHaveBeenCalledTimes(1)
  })
})
