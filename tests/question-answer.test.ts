import { describe, expect, it } from "vitest"
import { SKIP_ANSWER, answerKind, isSkipAnswer } from "../src/shared/question-answer"
import { joinChoices } from "../src/shared/question-multi"

describe("answerKind", () => {
  const options = ["甲", "乙", "丙"]

  it("单选：选项原文是 option，选项之外的文字是 custom", () => {
    expect(answerKind("乙", options, false)).toBe("option")
    expect(answerKind("都不是", options, false)).toBe("custom")
    expect(answerKind("乙 ", options, false)).toBe("custom")
  })

  it("多选：按选项顺序拼出来的答案是 option，多一个字就是 custom", () => {
    expect(answerKind(joinChoices(options, ["甲", "丙"]), options, true)).toBe("option")
    expect(answerKind(joinChoices(options, ["乙"]), options, true)).toBe("option")
    expect(answerKind("甲、丙 再加点别的", options, true)).toBe("custom")
    expect(answerKind("随便写的", options, true)).toBe("custom")
  })

  it("跳过的固定作答值：单选多选都是 skip", () => {
    expect(answerKind(SKIP_ANSWER, options, false)).toBe("skip")
    expect(answerKind(SKIP_ANSWER, options, true)).toBe("skip")
  })

  it("isSkipAnswer 只认固定作答值，没有答案不算跳过", () => {
    expect(isSkipAnswer(SKIP_ANSWER)).toBe(true)
    expect(isSkipAnswer("跳过")).toBe(false)
    expect(isSkipAnswer(undefined)).toBe(false)
    expect(isSkipAnswer("")).toBe(false)
  })
})
