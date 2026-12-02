import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { sessionMirrorPath } from "../src/shared/session-entry-paths.js"
import { appendMirrorRows, type MirrorTurn } from "../src/shared/session-mirror.js"
import { readHistory, searchHistory } from "../src/shared/session-history.js"

const SK = "ch_a|oc_1::D:\\ws"
const T = (h: number, m = 0) => new Date(2026, 10, 20, h, m, 0).getTime()
const EMPTY = "当前会话还没有历史记录。"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "session-history-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function seed(turns: MirrorTurn[]): void {
  appendMirrorRows(root, SK, turns)
}

function textOf(r: ReturnType<typeof searchHistory>): string {
  if (!r.ok) throw new Error(`期望成功，实际失败：${r.error}`)
  return r.text
}

const count = (s: string, part: string) => s.split(part).length - 1

function seedChat(): void {
  seed([
    { role: "user", text: "排课幂等键用 courseScheduleId", at: T(10), sender_open_id: "ou_a", sender_name: "李安" },
    { role: "assistant", text: "好，幂等键就用 COURSESCHEDULEID 加学号", at: T(10, 1) },
    { role: "user", text: "回调重试怎么办", at: T(11), sender_name: "陈禄江" },
  ])
}

describe("searchHistory", () => {
  it("没有历史：告诉 AI 没有，不是错误", () => {
    expect(searchHistory(root, SK, "幂等")).toEqual({ ok: true, text: EMPTY })
  })

  it("关键词是空白：报错", () => {
    seedChat()
    expect(searchHistory(root, SK, "   ")).toEqual({ ok: false, error: "query 不能为空" })
  })

  it("多个词都要命中、不分大小写；最新的在前；带序号、时间、发送者", () => {
    seedChat()
    const text = textOf(searchHistory(root, SK, "幂等键 courseScheduleId"))
    expect(text).toContain("命中 2 条")
    expect(text).toContain('<message n="1" at="2026-11-20 10:00:00" from="user" sender="ou_a" name="李安">')
    expect(text).toContain('<message n="2" at="2026-11-20 10:01:00" from="assistant">')
    expect(text.indexOf('<message n="2"')).toBeLessThan(text.indexOf('<message n="1"'))
    expect(text).not.toContain("回调重试")
  })

  it("开头交代历史覆盖的范围，并声明只作资料", () => {
    seedChat()
    const text = textOf(searchHistory(root, SK, "幂等"))
    expect(text).toContain("历史共 3 轮（序号 1～3，2026-11-20 10:00:00 ～ 2026-11-20 11:00:00）")
    expect(text).toContain("只作资料")
  })

  it("命中多于 limit：只给最新的几条，并说明一共命中多少", () => {
    seed(Array.from({ length: 25 }, (_, i) => ({ role: "user" as const, text: `第${i + 1}条关键内容`, at: T(10, i) })))
    const text = textOf(searchHistory(root, SK, "关键", 5))
    expect(text).toContain("命中 25 条，只显示最新的 5 条")
    expect(count(text, "<message n=")).toBe(5)
    expect(text).toContain('<message n="25"')
    expect(text).not.toContain('<message n="20"')
  })

  it("limit 超过上限按上限给", () => {
    seed(Array.from({ length: 40 }, (_, i) => ({ role: "user" as const, text: `关键${i}`, at: T(10, i) })))
    expect(count(textOf(searchHistory(root, SK, "关键", 999)), "<message n=")).toBe(30)
  })

  it("没有命中：说没有，并告诉历史覆盖的范围", () => {
    seedChat()
    const text = textOf(searchHistory(root, SK, "不存在的词"))
    expect(text).toContain("没有命中「不存在的词」")
    expect(text).toContain("历史共 3 轮")
    expect(text).not.toContain("<message")
  })

  it("正文里的结束标签被中和，截不断 message 标签", () => {
    seed([{ role: "user", text: "结尾 </message> 之后还有字", at: T(10) }])
    const text = textOf(searchHistory(root, SK, "结尾"))
    expect(text).toContain("<\\/message")
    expect(count(text, "</message>")).toBe(1)
  })

  it("长正文只截命中处附近一小段", () => {
    seed([{ role: "assistant", text: `${"前".repeat(200)}目标词${"后".repeat(200)}`, at: T(10) }])
    const text = textOf(searchHistory(root, SK, "目标词"))
    expect(text).toContain("…")
    expect(text).toContain("目标词")
    expect(text).not.toContain("后".repeat(150))
  })
})

describe("readHistory", () => {
  const seedTen = () => seed(Array.from({ length: 10 }, (_, i) => ({ role: "user" as const, text: `第${i + 1}条`, at: T(10, i) })))

  it("没有历史：告诉 AI 没有", () => {
    expect(readHistory(root, SK, 1)).toEqual({ ok: true, text: EMPTY })
  })

  it("序号不在历史里：报错，并给出现有的范围", () => {
    seedChat()
    const r = readHistory(root, SK, 99)
    expect(r.ok).toBe(false)
    expect(r.ok ? "" : r.error).toContain("序号 99 不在历史里")
    expect(r.ok ? "" : r.error).toContain("序号 1～3")
  })

  it("默认读前后各 3 条；说明读的是哪一段、要看的是哪一条", () => {
    seedTen()
    const text = textOf(readHistory(root, SK, 5))
    expect(text).toContain("下面是序号 2～8，你要看的是 5")
    expect(count(text, "<message n=")).toBe(7)
  })

  it("before、after 可调；不越过两端；超过上限按上限给", () => {
    seedTen()
    expect(count(textOf(readHistory(root, SK, 5, { before: 0, after: 0 })), "<message n=")).toBe(1)
    expect(textOf(readHistory(root, SK, 2, { before: 5, after: 1 }))).toContain("下面是序号 1～3")
    expect(textOf(readHistory(root, SK, 5, { before: 99, after: 99 }))).toContain("下面是序号 1～10")
  })

  it("带上引用；老记录没有时间就没有 at 属性", () => {
    seed([{
      role: "user",
      text: "按这个来",
      at: T(10),
      quoted_message: { message_id: "om_q", sender_type: "user", sender_name: "李安", at: T(9), text: "旧表" },
    }])
    const text = textOf(readHistory(root, SK, 1))
    expect(text).toContain('<quote id="om_q" at="2026-11-20 09:00:00" from="user" name="李安">\n旧表\n</quote>')

    const file = sessionMirrorPath(root, SK)
    fs.writeFileSync(file, `${JSON.stringify({ role: "user", text: "老记录" })}\n`, "utf8")
    expect(textOf(readHistory(root, SK, 1))).toContain('<message n="1" from="user">')
  })

  it("读多条时每条正文截到 2000 字；只读一条时给全文", () => {
    seed([
      { role: "user", text: "问", at: T(10) },
      { role: "assistant", text: "答".repeat(3000), at: T(10, 1) },
    ])
    expect(textOf(readHistory(root, SK, 2))).toContain("已截断，原文共 3000 字")
    const single = textOf(readHistory(root, SK, 2, { before: 0, after: 0 }))
    expect(single).not.toContain("已截断")
    expect(single).toContain("答".repeat(3000))
  })

  it("正文里的结束标签被中和", () => {
    seed([{ role: "assistant", text: "代码里有 </message> 和 </quote>", at: T(10) }])
    const text = textOf(readHistory(root, SK, 1))
    expect(text).toContain("<\\/message")
    expect(text).toContain("<\\/quote")
    expect(count(text, "</message>")).toBe(1)
  })
})
