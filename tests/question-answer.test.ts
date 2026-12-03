import { describe, expect, it } from "vitest"
import { SKIP_ANSWER, answerKind, isSkipAnswer, pickFromAnswer, readFormAnswer, resolveAnswer } from "../src/shared/question-answer"
import { checkerFieldName, joinChoices, manualFieldName, skipFieldName } from "../src/shared/question-multi"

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

describe("resolveAnswer：一道题的草稿算出作答值", () => {
  const single = { options: ["甲", "乙", "丙"] }
  const multi = { options: ["甲", "乙", "丙"], multi: true }
  const blank = { picked: [], skip: false, manual: "" }

  it("手动输入写了字：以它为准（去掉两端空白），勾选和「跳过」忽略", () => {
    expect(resolveAnswer(single, { picked: ["甲", "乙"], skip: true, manual: "  自己写  " })).toEqual({ ok: true, answer: "自己写" })
  })

  it("什么都没动、或勾了「跳过」、或手动输入全是空白：跳过", () => {
    expect(resolveAnswer(single, blank)).toEqual({ ok: true, answer: SKIP_ANSWER })
    expect(resolveAnswer(multi, { ...blank, skip: true })).toEqual({ ok: true, answer: SKIP_ANSWER })
    expect(resolveAnswer(single, { ...blank, manual: "   \n " })).toEqual({ ok: true, answer: SKIP_ANSWER })
  })

  it("勾了选项：单选就是那一项，多选按题目顺序用「、」连起来", () => {
    expect(resolveAnswer(single, { ...blank, picked: ["乙"] })).toEqual({ ok: true, answer: "乙" })
    expect(resolveAnswer(multi, { ...blank, picked: ["丙", "甲"] })).toEqual({ ok: true, answer: "甲、丙" })
  })

  it("单选题勾了多项：自相矛盾，要重选；多选题勾多项没事", () => {
    expect(resolveAnswer(single, { ...blank, picked: ["甲", "乙"] })).toEqual({ ok: false, reason: "这是单选题，只能勾一项" })
    expect(resolveAnswer(multi, { ...blank, picked: ["甲", "乙"] }).ok).toBe(true)
  })

  it("「跳过」和选项一起勾：自相矛盾，要重选（单选多选一样）", () => {
    const conflict = { ok: false, reason: "「跳过」和选项只能选一个" }
    expect(resolveAnswer(single, { ...blank, picked: ["甲"], skip: true })).toEqual(conflict)
    expect(resolveAnswer(multi, { ...blank, picked: ["甲"], skip: true })).toEqual(conflict)
  })
})

describe("readFormAnswer：从飞书表单值读出草稿再算作答值", () => {
  const question = { options: ["甲", "乙", "丙"] }
  const form = (over: Record<string, unknown>) => ({
    [checkerFieldName("p", 0)]: false, [checkerFieldName("p", 1)]: false, [checkerFieldName("p", 2)]: false,
    [skipFieldName("p")]: false, [manualFieldName("p")]: "", ...over,
  })

  it("勾选、跳过、手动输入各读各的", () => {
    expect(readFormAnswer(question, form({ [checkerFieldName("p", 1)]: true }), "p")).toEqual({ ok: true, answer: "乙" })
    expect(readFormAnswer(question, form({ [skipFieldName("p")]: true }), "p")).toEqual({ ok: true, answer: SKIP_ANSWER })
    expect(readFormAnswer(question, form({ [manualFieldName("p")]: "写的" }), "p")).toEqual({ ok: true, answer: "写的" })
  })

  it("飞书回传字符串 \"true\" 也认", () => {
    expect(readFormAnswer(question, form({ [checkerFieldName("p", 2)]: "true" }), "p")).toEqual({ ok: true, answer: "丙" })
  })

  it("表单里一个本题的字段都没有：当没动，按跳过", () => {
    expect(readFormAnswer(question, {}, "p")).toEqual({ ok: true, answer: SKIP_ANSWER })
    expect(readFormAnswer(question, undefined, "p")).toEqual({ ok: true, answer: SKIP_ANSWER })
  })

  it("别的题的字段不算到这道题头上", () => {
    expect(readFormAnswer(question, { [checkerFieldName("other", 0)]: true }, "p")).toEqual({ ok: true, answer: SKIP_ANSWER })
  })
})

describe("pickFromAnswer：已有的作答值还原成草稿", () => {
  const single = { options: ["甲", "乙", "丙"] }
  const multi = { options: ["甲", "乙", "丙"], multi: true }

  it("没作答是空白", () => {
    expect(pickFromAnswer(single, undefined)).toEqual({ picked: [], skip: false, manual: "" })
    expect(pickFromAnswer(single, "")).toEqual({ picked: [], skip: false, manual: "" })
  })

  it("点选项的还原成勾选：单选一项，多选按答案切开", () => {
    expect(pickFromAnswer(single, "乙")).toEqual({ picked: ["乙"], skip: false, manual: "" })
    expect(pickFromAnswer(multi, "甲、丙")).toEqual({ picked: ["甲", "丙"], skip: false, manual: "" })
  })

  it("跳过还原成勾了「跳过」；自己写的还原成手动输入框里的字，哪怕文字里碰巧含选项", () => {
    expect(pickFromAnswer(multi, SKIP_ANSWER)).toEqual({ picked: [], skip: true, manual: "" })
    expect(pickFromAnswer(multi, "甲 加上别的")).toEqual({ picked: [], skip: false, manual: "甲 加上别的" })
    expect(pickFromAnswer(single, "都不是")).toEqual({ picked: [], skip: false, manual: "都不是" })
  })

  it("还原出来的草稿再算一遍，得到原来的作答值", () => {
    for (const [q, answer] of [[single, "乙"], [multi, "甲、丙"], [multi, SKIP_ANSWER], [single, "自己写的"]] as const) {
      expect(resolveAnswer(q, pickFromAnswer(q, answer))).toEqual({ ok: true, answer })
    }
  })
})
