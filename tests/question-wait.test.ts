import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  MCP_DEFAULT_REQUEST_TIMEOUT_MS,
  QUESTION_WAIT_DEFAULT_SECONDS,
  QUESTION_WAIT_MAX_SECONDS,
  QUESTION_WAIT_REQUEST_TIMEOUT_MS,
  QuestionWaits,
  clampWaitSeconds,
  formatWaitOutcome,
  questionWaitBudgetMs,
  type OwnerFilter,
  type WaitOutcome,
  type WaitTarget,
} from "../src/shared/question-wait"

const SESSION = "ch_1|oc_1::D:\\ws"

/** 一批题：answer() 答一道，答完 total 道才算完；consumed 记下被消费了几次（恰好一次是底线） */
function fakeBatch(total = 2, owner?: string) {
  let answered = 0
  let consumed = 0
  const target: WaitTarget = {
    takeIfComplete: () => {
      if (answered < total || consumed > 0) return undefined
      consumed++
      return `汇总#${consumed}`
    },
    closeOnTyped: (mayClose: OwnerFilter) => {
      if (consumed > 0 || !mayClose(owner)) return undefined
      consumed++
      return { text: answered > 0 ? `已答${answered}题` : undefined }
    },
  }
  return { target, answer: () => { answered++ }, consumed: () => consumed }
}

const anyone: OwnerFilter = () => true

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

/** Pi 声明放宽后的调用预算：比最长等待还宽，最长等待说了算 */
const WIDE_BUDGET_MS = questionWaitBudgetMs(QUESTION_WAIT_REQUEST_TIMEOUT_MS)

describe("questionWaitBudgetMs：这次调用最多能挂多久", () => {
  it("没声明：按 MCP 库默认的 60 秒算，再留 10 秒余量", () => {
    expect(questionWaitBudgetMs()).toBe(MCP_DEFAULT_REQUEST_TIMEOUT_MS - 10_000)
    expect(questionWaitBudgetMs()).toBe(50_000)
  })

  it("声明了：按声明的单次请求超时算，同样留余量", () => {
    expect(questionWaitBudgetMs(300_000)).toBe(290_000)
  })

  it("声明的比余量还小：预算是 0，不会出负数", () => {
    expect(questionWaitBudgetMs(5_000)).toBe(0)
  })

  it("Pi 声明的放宽值给出的预算，装得下最长等待", () => {
    expect(WIDE_BUDGET_MS).toBeGreaterThanOrEqual(QUESTION_WAIT_MAX_SECONDS * 1000)
  })
})

describe("clampWaitSeconds", () => {
  it("不传或不是数字：用默认值（预算够的话）", () => {
    expect(clampWaitSeconds(undefined, WIDE_BUDGET_MS)).toBe(QUESTION_WAIT_DEFAULT_SECONDS)
    expect(clampWaitSeconds("60", WIDE_BUDGET_MS)).toBe(QUESTION_WAIT_DEFAULT_SECONDS)
    expect(clampWaitSeconds(Number.NaN, WIDE_BUDGET_MS)).toBe(QUESTION_WAIT_DEFAULT_SECONDS)
  })

  it("0 表示不等；超过上限收到上限；负数当 0；小数取整", () => {
    expect(clampWaitSeconds(0, WIDE_BUDGET_MS)).toBe(0)
    expect(clampWaitSeconds(9999, WIDE_BUDGET_MS)).toBe(QUESTION_WAIT_MAX_SECONDS)
    expect(clampWaitSeconds(-5, WIDE_BUDGET_MS)).toBe(0)
    expect(clampWaitSeconds(30.9, WIDE_BUDGET_MS)).toBe(30)
  })

  it("没声明放宽的引擎（预算 50 秒）：默认值和超大的值都收到 50 秒，比预算短的照旧", () => {
    const budget = questionWaitBudgetMs()
    expect(clampWaitSeconds(undefined, budget)).toBe(50)
    expect(clampWaitSeconds(9999, budget)).toBe(50)
    expect(clampWaitSeconds(30, budget)).toBe(30)
    expect(clampWaitSeconds(0, budget)).toBe(0)
  })

  it("预算不足 1 秒：只能不等", () => {
    expect(clampWaitSeconds(180, 900)).toBe(0)
    expect(clampWaitSeconds(undefined, 0)).toBe(0)
  })
})

describe("QuestionWaits.wait", () => {
  it("登记时就已经答完（用户比 Agent 的调用还快）：立刻结算，不用等", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(1)
    b.answer()
    await expect(waits.wait(SESSION, b.target, 1000)).resolves.toEqual({ kind: "answered", text: "汇总#1" })
    expect(waits.has(SESSION)).toBe(false)
  })

  it("答完前一直等；最后一题答完就结算，汇总只消费一次", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(2)
    let outcome: WaitOutcome | undefined
    void waits.wait(SESSION, b.target, 60_000).then((o) => { outcome = o })

    b.answer()
    expect(waits.notifyAnswered(SESSION)).toBe(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toBeUndefined()
    expect(waits.has(SESSION)).toBe(true)

    b.answer()
    expect(waits.notifyAnswered(SESSION)).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toEqual({ kind: "answered", text: "汇总#1" })
    expect(b.consumed()).toBe(1)
    expect(waits.has(SESSION)).toBe(false)

    // 之后再通知也不会第二次消费
    expect(waits.notifyAnswered(SESSION)).toBe(false)
    expect(b.consumed()).toBe(1)
  })

  it("到点没答完：按超时结算，什么都不消费；之后再答完也不会补结算", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(2)
    let outcome: WaitOutcome | undefined
    void waits.wait(SESSION, b.target, 5000).then((o) => { outcome = o })
    b.answer()

    await vi.advanceTimersByTimeAsync(5000)
    expect(outcome).toEqual({ kind: "timeout" })
    expect(b.consumed()).toBe(0)
    expect(waits.has(SESSION)).toBe(false)

    b.answer()
    expect(waits.notifyAnswered(SESSION)).toBe(false)
    expect(b.consumed()).toBe(0)
  })

  it("答完和到点同一时刻：只结算一次，答案要么给工具结果、要么原样留着", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(1)
    const outcomes: WaitOutcome[] = []
    void waits.wait(SESSION, b.target, 1000).then((o) => outcomes.push(o))
    b.answer()
    waits.notifyAnswered(SESSION)
    await vi.advanceTimersByTimeAsync(1000)
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0].kind).toBe("answered")
    expect(b.consumed()).toBe(1)
  })

  it("同一个会话可以同时有几批在等，各结算各的", async () => {
    const waits = new QuestionWaits()
    const first = fakeBatch(1)
    const second = fakeBatch(1)
    const done: string[] = []
    void waits.wait(SESSION, first.target, 60_000).then((o) => done.push(`first:${o.kind}`))
    void waits.wait(SESSION, second.target, 60_000).then((o) => done.push(`second:${o.kind}`))

    second.answer()
    waits.notifyAnswered(SESSION)
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toEqual(["second:answered"])
    expect(waits.has(SESSION)).toBe(true)
  })

  it("不同会话互不影响", async () => {
    const waits = new QuestionWaits()
    const mine = fakeBatch(1)
    const other = fakeBatch(1)
    const done: string[] = []
    void waits.wait(SESSION, mine.target, 60_000).then(() => done.push("mine"))
    void waits.wait("ch_2|oc_2::D:\\other", other.target, 60_000).then(() => done.push("other"))

    mine.answer()
    other.answer()
    waits.notifyAnswered(SESSION)
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toEqual(["mine"])
    expect(other.consumed()).toBe(0)
  })
})

describe("QuestionWaits 用户打字", () => {
  it("打字的人管得了这批题：已选的答案和关掉的题一起交出，等待按 typed 结算", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(3)
    let outcome: WaitOutcome | undefined
    void waits.wait(SESSION, b.target, 60_000).then((o) => { outcome = o })
    b.answer()

    waits.notifyTyped(SESSION, anyone)
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toEqual({ kind: "typed", text: "已答1题" })
    expect(b.consumed()).toBe(1)
  })

  it("一道都没答就打字：typed 不带文字", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(2)
    let outcome: WaitOutcome | undefined
    void waits.wait(SESSION, b.target, 60_000).then((o) => { outcome = o })
    waits.notifyTyped(SESSION, anyone)
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toEqual({ kind: "typed" })
  })

  it("群里别人（管不了这批题的人）打字：不碰题，继续等", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(2, "ou_owner")
    let outcome: WaitOutcome | undefined
    void waits.wait(SESSION, b.target, 60_000).then((o) => { outcome = o })

    waits.notifyTyped(SESSION, (owner) => owner === "ou_someone_else")
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toBeUndefined()
    expect(b.consumed()).toBe(0)
    expect(waits.has(SESSION)).toBe(true)

    waits.notifyTyped(SESSION, (owner) => owner === "ou_owner")
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toEqual({ kind: "typed" })
  })
})

describe("QuestionWaits 用户关卡", () => {
  /** 一批可关的等待：closeOnDismiss 记一次消费并返回关闭说明，tag 区分是哪一批 */
  function closableBatch(tag: string, owner?: string, text?: string) {
    let consumed = 0
    const target: WaitTarget = {
      tag,
      takeIfComplete: () => undefined,
      closeOnTyped: (mayClose: OwnerFilter) => (mayClose(owner) ? {} : undefined),
      closeOnDismiss: (mayClose: OwnerFilter) => {
        if (!mayClose(owner)) return undefined
        consumed++
        return text ? { text } : {}
      },
    }
    return { target, consumed: () => consumed }
  }

  it("给了 tag：只结算 tag 对上的那一批，另一批继续等", async () => {
    const waits = new QuestionWaits()
    const first = closableBatch("form_1")
    const second = closableBatch("form_2")
    const done: string[] = []
    void waits.wait(SESSION, first.target, 60_000).then((o) => done.push(`first:${o.kind}`))
    void waits.wait(SESSION, second.target, 60_000).then((o) => done.push(`second:${o.kind}`))

    waits.notifyDismissed(SESSION, anyone, "form_1")
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toEqual(["first:dismissed"])
    expect(first.consumed()).toBe(1)
    expect(second.consumed()).toBe(0)
    expect(waits.has(SESSION)).toBe(true)
  })

  it("管不了这批的人关卡：不结算；归属人关：按 dismissed 结算，文案就是关闭那句", async () => {
    const waits = new QuestionWaits()
    const b = closableBatch("form_1", "ou_owner", "用户关闭了表单。")
    let outcome: WaitOutcome | undefined
    void waits.wait(SESSION, b.target, 60_000).then((o) => { outcome = o })

    waits.notifyDismissed(SESSION, (owner) => owner === "ou_someone_else", "form_1")
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toBeUndefined()
    expect(b.consumed()).toBe(0)

    waits.notifyDismissed(SESSION, (owner) => owner === "ou_owner", "form_1")
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toEqual({ kind: "dismissed", text: "用户关闭了表单。" })
    expect(b.consumed()).toBe(1)
  })

  it("没给 tag：会话里能关的等待都按关闭结算", async () => {
    const waits = new QuestionWaits()
    const b = closableBatch("form_1")
    let outcome: WaitOutcome | undefined
    void waits.wait(SESSION, b.target, 60_000).then((o) => { outcome = o })

    waits.notifyDismissed(SESSION, anyone)
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toEqual({ kind: "dismissed" })
  })
})

describe("QuestionWaits 取消", () => {
  it("这一轮结束：会话里所有等待作废，什么都不消费", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(1)
    let outcome: WaitOutcome | undefined
    void waits.wait(SESSION, b.target, 60_000).then((o) => { outcome = o })
    waits.cancel(SESSION)
    await vi.advanceTimersByTimeAsync(0)
    expect(outcome).toEqual({ kind: "cancelled" })
    expect(b.consumed()).toBe(0)
    expect(waits.has(SESSION)).toBe(false)
  })

  it("调用方断开（signal 触发）：只作废这一个", async () => {
    const waits = new QuestionWaits()
    const dropped = fakeBatch(1)
    const kept = fakeBatch(1)
    const ac = new AbortController()
    const done: string[] = []
    void waits.wait(SESSION, dropped.target, 60_000, ac.signal).then((o) => done.push(`dropped:${o.kind}`))
    void waits.wait(SESSION, kept.target, 60_000).then((o) => done.push(`kept:${o.kind}`))

    ac.abort()
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toEqual(["dropped:cancelled"])
    expect(waits.has(SESSION)).toBe(true)
  })

  it("登记时 signal 已经触发：立刻作废，不登记", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(1)
    const ac = new AbortController()
    ac.abort()
    await expect(waits.wait(SESSION, b.target, 60_000, ac.signal)).resolves.toEqual({ kind: "cancelled" })
    expect(waits.has(SESSION)).toBe(false)
  })

  it("作废之后到点：不会再结算第二次", async () => {
    const waits = new QuestionWaits()
    const b = fakeBatch(1)
    const outcomes: WaitOutcome[] = []
    void waits.wait(SESSION, b.target, 1000).then((o) => outcomes.push(o))
    waits.cancel(SESSION)
    await vi.advanceTimersByTimeAsync(5000)
    expect(outcomes).toEqual([{ kind: "cancelled" }])
  })
})

describe("formatWaitOutcome（写给 Agent 看的话）", () => {
  it("答完：带上题干和回答，并说明不会再作为新消息发来", () => {
    const t = formatWaitOutcome({ kind: "answered", text: "问题 1：用哪个库？\n回答：B" }, 180)
    expect(t).toContain("问题 1：用哪个库？\n回答：B")
    expect(t).toContain("不会再作为新消息发来")
  })

  it("超时：写明秒数，告诉它题仍有效、没答完时已选的不会先交给它、结束本轮、别重复发题", () => {
    const t = formatWaitOutcome({ kind: "timeout" }, 180)
    expect(t).toContain("180 秒")
    expect(t).not.toContain("已答")
    expect(t).toContain("仍然有效")
    expect(t).toContain("答了一部分的也不会先交给你")
    expect(t).toContain("结束本轮")
    expect(t).toContain("不要重复发题")
  })

  it("用户打字：说明新消息稍后交给它，带上已选的答案，没答的题已关闭", () => {
    const t = formatWaitOutcome({ kind: "typed", text: "问题 1：要不要继续？\n回答：是" }, 180)
    expect(t).toContain("新消息会在你结束本轮后交给你")
    expect(t).toContain("回答：是")
    expect(t).toContain("没答的题已经关闭")
  })

  it("用户打字且一道没答：不提题目的情况", () => {
    const t = formatWaitOutcome({ kind: "typed" }, 180)
    expect(t).toContain("新消息会在你结束本轮后交给你")
    expect(t).not.toContain("题目的情况")
  })

  it("关卡：只说用户关闭了表单，不带任何其他指令", () => {
    expect(formatWaitOutcome({ kind: "dismissed", text: "用户关闭了表单。" }, 180)).toBe("用户关闭了表单。")
    expect(formatWaitOutcome({ kind: "dismissed" }, 180)).toBe("用户关闭了表单。")
  })

  it("取消", () => {
    expect(formatWaitOutcome({ kind: "cancelled" }, 180)).toContain("等待已取消")
  })
})
