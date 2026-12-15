import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

/**
 * 输入框上方的几条（任务清单 / 暂存区 / 待回答问题）是同一组兄弟节点，key 不能重复：
 * 重复时切会话，React 按 key 建索引会把前一个旧节点覆盖掉、漏删它的 DOM，
 * 任务清单条就一条条堆在页面上，只有刷新窗口才消失。
 */
const STRIPS = ["TodoStrip", "QueuedStrip", "QuestionStrip"]

/** 取 `<Name ... key={表达式}` 里的表达式，花括号按层级配对（key 里有模板字符串 ${...}） */
function keyExpression(source: string, name: string): string | null {
  const start = source.indexOf(`<${name}`)
  if (start < 0) return null
  const attr = source.indexOf("key={", start)
  if (attr < 0) return null
  // key 必须出现在这个标签自己的属性里：中间不能先遇到别的组件标签
  const between = source.slice(start + 1, attr)
  if (/\n\s*<[A-Za-z]/.test(between)) return null
  let depth = 1
  let i = attr + "key={".length
  const from = i
  while (i < source.length && depth > 0) {
    const ch = source[i]
    if (ch === "{") depth++
    else if (ch === "}") depth--
    i++
  }
  return source.slice(from, i - 1).trim()
}

function read(path: string): string {
  return readFileSync(new URL(path, import.meta.url), "utf8")
}

describe.each([
  ["桌面端 ChatPage", "../src/renderer/pages/ChatPage.tsx"],
  ["手机端 MobileApp", "../src/mobile/MobileApp.tsx"],
])("%s 输入框上方的条", (_label, path) => {
  const source = read(path)

  it("任务清单条和待回答问题条都带 key，且互不相同", () => {
    const keys = STRIPS.map((n) => ({ name: n, key: keyExpression(source, n) })).filter((k) => k.key !== null)
    // 至少 TodoStrip 和 QuestionStrip 两个带 key
    expect(keys.map((k) => k.name)).toEqual(expect.arrayContaining(["TodoStrip", "QuestionStrip"]))
    const expressions = keys.map((k) => k.key)
    expect(new Set(expressions).size).toBe(expressions.length)
  })

  it("key 表达式都带各自的前缀，换成别的会话键也不会撞", () => {
    for (const name of STRIPS) {
      const key = keyExpression(source, name)
      if (key === null) continue
      expect(key, `${name} 的 key`).toMatch(/^`[a-z]+:\$\{/)
    }
  })
})
