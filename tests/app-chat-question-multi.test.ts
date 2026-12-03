import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { AppChat } from "../src/app-channel"
import type { AppChatQuestionItem } from "../src/shared/app-chat-types"
import { joinChoices } from "../src/shared/question-multi"

const SESSION = "app_ch|app::D:\\ws\\multi"
const OPTIONS = ["SUB_CHILD", "SUB_TEEN", "SUB_ADULT", "SUB_ALL"]

let dir: string
let chat: AppChat

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-chat-question-multi-"))
  chat = new AppChat(dir, () => {})
})

afterEach(() => {
  chat.flush()
  fs.rmSync(dir, { recursive: true, force: true })
})

const question = (id: string) => chat.list(SESSION).find((i) => i.id === id) as AppChatQuestionItem
/** 聊天流里所有的问题记录（按顺序）。作为消息交出后，这几行问答换了新 id 落在末尾，交出之后要按这个查 */
const records = () => chat.list(SESSION).filter((i): i is AppChatQuestionItem => i.kind === "question")

describe("应用内多选题", () => {
  it("multi=true 发出的问题带 multi 标记；默认（单选）没有这个字段", () => {
    const multi = chat.addQuestion(SESSION, "给哪些人开？", OPTIONS, true)
    const single = chat.addQuestion(SESSION, "要不要继续？", ["是", "否"])
    expect(question(multi).multi).toBe(true)
    expect("multi" in question(single)).toBe(false)
  })

  it("多选的答案是勾选项连成的一条：只有这一个问题时原样交给 Agent", () => {
    const q = chat.addQuestion(SESSION, "给哪些人开？", OPTIONS, true)
    const answer = joinChoices(OPTIONS, ["SUB_ADULT", "SUB_CHILD"])
    expect(answer).toBe("SUB_CHILD、SUB_ADULT")
    expect(chat.answerQuestion(SESSION, q, answer)).toEqual({ ok: true, deliver: "问题 1：给哪些人开？\n回答：SUB_CHILD、SUB_ADULT" })
    expect(records()).toHaveLength(1)
    expect(records()[0]).toMatchObject({ multi: true, answered: "SUB_CHILD、SUB_ADULT" })
    expect(records()[0].held).toBeUndefined()
  })

  it("一项都没勾不算作答：问题仍然开着", () => {
    const q = chat.addQuestion(SESSION, "给哪些人开？", OPTIONS, true)
    expect(chat.answerQuestion(SESSION, q, "")).toEqual({ ok: false })
    expect(chat.answerQuestion(SESSION, q, "  ")).toEqual({ ok: false })
    expect(question(q).answered).toBeUndefined()
  })

  it("和别的问题同一轮：先记下（held）、可以改勾后重新提交，全答完才交出汇总", () => {
    const multi = chat.addQuestion(SESSION, "给哪些人开？", OPTIONS, true)
    const single = chat.addQuestion(SESSION, "要不要加测试？", ["要", "不要"])

    expect(chat.answerQuestion(SESSION, multi, "SUB_CHILD")).toEqual({ ok: true })
    expect(question(multi)).toMatchObject({ answered: "SUB_CHILD", held: true })
    // 改勾后重新提交
    expect(chat.answerQuestion(SESSION, multi, "SUB_CHILD、SUB_ALL")).toEqual({ ok: true })
    expect(question(multi)).toMatchObject({ answered: "SUB_CHILD、SUB_ALL", held: true })

    expect(chat.answerQuestion(SESSION, single, "要")).toEqual({
      ok: true,
      deliver: "问题 1：给哪些人开？\n回答：SUB_CHILD、SUB_ALL\n\n问题 2：要不要加测试？\n回答：要",
    })
    // 交出后带着 multi 标记和最终的勾选，不再带「等待」标记
    expect(records()[0]).toMatchObject({ text: "给哪些人开？", multi: true, answered: "SUB_CHILD、SUB_ALL" })
    expect(records().map((r) => r.held)).toEqual([undefined, undefined])
  })

  it("交出之后不能再改", () => {
    const q = chat.addQuestion(SESSION, "给哪些人开？", OPTIONS, true)
    chat.answerQuestion(SESSION, q, "SUB_TEEN")
    expect(chat.answerQuestion(SESSION, q, "SUB_ALL")).toEqual({ ok: false })
    expect(chat.answerQuestion(SESSION, records()[0].id, "SUB_ALL")).toEqual({ ok: false })
    expect(records()[0].answered).toBe("SUB_TEEN")
  })

  it("multi 标记会随历史落盘、重开后还在", () => {
    const q = chat.addQuestion(SESSION, "给哪些人开？", OPTIONS, true)
    chat.flush()
    const reopened = new AppChat(dir, () => {})
    const hit = reopened.list(SESSION).find((i) => i.id === q) as AppChatQuestionItem
    expect(hit.multi).toBe(true)
  })
})
