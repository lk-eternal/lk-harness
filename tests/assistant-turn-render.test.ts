import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it } from "vitest"
import type { AppChatAssistantItem, AppChatSegment } from "../src/shared/app-chat-types"
import AssistantTurn, { AssistantTurnView } from "../src/renderer/components/chat/AssistantTurn"
import { typedProgressById } from "../src/renderer/components/chat/useTypedItem"
import { formatFullTime, formatMessageTime } from "../src/renderer/time-ago"

const base: AppChatAssistantItem = { id: "a1", kind: "assistant", ts: 1_700_000_000_000, segments: [], finished: true }

/** 展示层：文字已经显示完（typing=false），验证折叠、转圈、页脚这些展示规则 */
const render = (segments: AppChatSegment[], finished = true, renderInline: (itemId: string) => ReactNode = () => null) =>
  renderToStaticMarkup(createElement(AssistantTurnView, { item: { ...base, segments, finished }, typing: false, renderInline }))

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()

/** 一长串思考/工具交替，和用户截图里的场景一致 */
const longRun = (): AppChatSegment[] => {
  const segs: AppChatSegment[] = []
  for (let i = 0; i < 6; i++) {
    segs.push({ type: "thinking", text: `想法 ${i}`, ms: 1000 + i })
    segs.push({ type: "tools", tools: [{ name: "read", status: "done", summary: `file-${i}.ts` }] })
  }
  return segs
}

describe("AssistantTurn 折叠", () => {
  it("连续的思考和工具折成一行，只显示最后一条操作", () => {
    const html = render(longRun())
    expect(html.match(/<button/g)).toHaveLength(1)
    const t = text(html)
    expect(t).toContain("思考 6 · 工具 6")
    expect(t).toContain("file-5.ts")
    expect(t).not.toContain("file-4.ts")
    expect(t).not.toContain("想法")
  })

  it("回合进行中同样折叠；最后是思考时显示思考中", () => {
    const segs = [...longRun(), { type: "thinking", text: "正在想", ms: undefined } as AppChatSegment]
    const t = text(render(segs, false))
    expect(t).toContain("思考 7 · 工具 6")
    expect(t).toContain("思考中…")
    expect(t).not.toContain("正在想")
  })

  it("回合进行中最后是工具时，显示这个工具", () => {
    const segs: AppChatSegment[] = [...longRun(), { type: "tools", tools: [{ name: "grep", status: "running", summary: "TODO" }] }]
    const t = text(render(segs, false))
    expect(t).toContain("grep")
    expect(t).toContain("TODO")
  })

  it("有失败的工具时折叠行上标出失败数", () => {
    const segs: AppChatSegment[] = [
      { type: "thinking", text: "x", ms: 10 },
      { type: "tools", tools: [{ name: "shell", status: "error", summary: "npm test" }] },
    ]
    expect(text(render(segs))).toContain("1 失败")
  })

  it("回复前后的过程分别折叠，回复原样显示", () => {
    const segs: AppChatSegment[] = [
      { type: "thinking", text: "a", ms: 10 },
      { type: "tools", tools: [{ name: "read", status: "done" }] },
      { type: "reply", text: "中间结论" },
      { type: "thinking", text: "b", ms: 10 },
      { type: "tools", tools: [{ name: "grep", status: "done" }] },
    ]
    const t = text(render(segs))
    expect(t.match(/思考 1 · 工具 1/g)).toHaveLength(2)
    expect(t).toContain("中间结论")
  })

  it("单个思考块保持原来的样子", () => {
    const html = render([{ type: "thinking", text: "只有一块", ms: 500 }])
    expect(text(html)).toContain("思考 500ms")
    expect(text(html)).not.toContain("思考 1")
  })

  it("已结束的回合里停在 running 的工具不再转圈", () => {
    const segs: AppChatSegment[] = [
      { type: "thinking", text: "a", ms: 10 },
      { type: "tools", tools: [{ name: "shell", status: "running", summary: "sleep 99" }] },
    ]
    expect(render(segs, true)).not.toContain("animate-spin")
  })

  it("任务清单不画在回合里，也不把前后的思考和工具拆成两行", () => {
    const segs: AppChatSegment[] = [
      { type: "thinking", text: "a", ms: 10 },
      { type: "tools", tools: [{ name: "read", status: "done" }] },
      { type: "todos", items: [{ content: "读代码", status: "in_progress" }] },
      { type: "thinking", text: "b", ms: 10 },
      { type: "tools", tools: [{ name: "grep", status: "done" }] },
    ]
    const html = render(segs)
    expect(text(html)).not.toContain("读代码")
    expect(text(html)).not.toContain("任务清单")
    expect(text(html).match(/思考 2 · 工具 2/g)).toHaveLength(1)
  })

  it("回合里目前只有任务清单时，仍显示正在处理", () => {
    const t = text(render([{ type: "todos", items: [{ content: "读代码", status: "pending" }] }], false))
    expect(t).toContain("Agent 正在处理")
    expect(t).not.toContain("读代码")
  })
})

/** 收口后只留结论：最后一段回复之前的思考、工具和中间说明折成一行 */
describe("AssistantTurn 收口后折叠过程", () => {
  const process = (): AppChatSegment[] => [
    { type: "thinking", text: "先想想", ms: 800 },
    { type: "tools", tools: [{ name: "read", status: "done", summary: "a.ts" }, { name: "grep", status: "done", summary: "TODO" }] },
    { type: "reply", text: "中间说明" },
    { type: "tools", tools: [{ name: "edit", status: "done", summary: "b.ts" }] },
    { type: "reply", text: "最终结论" },
  ]
  const renderItem = (over: Partial<AppChatAssistantItem>, typing = false) =>
    renderToStaticMarkup(createElement(AssistantTurnView, { item: { ...base, segments: process(), ...over }, typing, renderInline: () => null }))

  it("已结束：过程折成一行，只留最后一段回复", () => {
    const t = text(renderItem({}))
    expect(t).toContain("过程 · 思考 1 · 工具 3 · 说明 1 段")
    expect(t).toContain("最终结论")
    expect(t).not.toContain("中间说明")
    expect(t).not.toContain("先想想")
  })

  it("点开前里面的内容一概不出现（工具名、路径也不出现）", () => {
    const t = text(renderItem({}))
    expect(t).not.toContain("a.ts")
    expect(t).not.toContain("edit")
  })

  it("过程里有工具失败时折叠行上标出失败数", () => {
    const segs = process()
    segs[1] = { type: "tools", tools: [{ name: "shell", status: "error", summary: "npm test" }] }
    expect(text(renderItem({ segments: segs }))).toContain("1 失败")
  })

  it("回合进行中不折：中间说明照常显示", () => {
    const t = text(renderItem({ finished: false }))
    expect(t).toContain("中间说明")
    expect(t).not.toContain("过程 ·")
  })

  it("被打断的回合不折：最后一段不一定是结论", () => {
    const t = text(renderItem({ interrupted: true }))
    expect(t).toContain("中间说明")
    expect(t).not.toContain("过程 ·")
  })

  it("收口了但文字还在逐字显示：先不折，显示完才折", () => {
    expect(text(renderItem({}, true))).toContain("中间说明")
    expect(text(renderItem({}, false))).not.toContain("中间说明")
  })

  it("没有中间说明（只有一个回复）：不多套一层", () => {
    const segs: AppChatSegment[] = [{ type: "thinking", text: "想", ms: 10 }, { type: "tools", tools: [{ name: "read", status: "done" }] }, { type: "reply", text: "结论" }]
    const t = text(renderItem({ segments: segs }))
    expect(t).not.toContain("过程 ·")
    expect(t).toContain("思考 1 · 工具 1")
  })
})

describe("AssistantTurn 内联记录", () => {
  const inline = (id: string) => createElement("em", null, `记录:${id}`)

  it("引用的记录画在它所在的位置：前后的回复之间", () => {
    const segs: AppChatSegment[] = [
      { type: "reply", text: "前面的话" },
      { type: "item", itemId: "q1" },
      { type: "reply", text: "后面的话" },
    ]
    const t = text(render(segs, true, inline))
    expect(t.indexOf("前面的话")).toBeLessThan(t.indexOf("记录:q1"))
    expect(t.indexOf("记录:q1")).toBeLessThan(t.indexOf("后面的话"))
  })

  it("引用的记录排在最后，前面还在跑的工具照样转圈", () => {
    const segs: AppChatSegment[] = [
      { type: "tools", tools: [{ name: "shell", status: "running", summary: "sleep 99" }] },
      { type: "item", itemId: "q1" },
    ]
    expect(render(segs, false, inline)).toContain("animate-spin")
  })
})

/**
 * 页脚的内容和顺序由共享的 buildTurnFooter 定（飞书卡片页脚用同一个函数），这里验证应用内这一端画得对：
 * 模型 · 状态 · 耗时 · 时间，时间是完成时刻。
 */
describe("AssistantTurn 页脚", () => {
  const TS = base.ts
  const DONE = TS + 129_000
  const renderItem = (over: Partial<AppChatAssistantItem>, typing = false) =>
    renderToStaticMarkup(createElement(AssistantTurnView, { item: { ...base, ...over }, typing, renderInline: () => null }))

  it("正常完成：模型 · 耗时 2m9s · 完成时间（没有状态项）", () => {
    const html = renderItem({ modelLabel: "gpt-5.5", finishedAt: DONE })
    expect(text(html)).toBe(`gpt-5.5 · 耗时 2m9s · ${formatMessageTime(DONE)}`)
  })

  it("已中断排在模型和耗时之间，黄色，没有 Agent 前缀", () => {
    const html = renderItem({ modelLabel: "gpt-5.5", finishedAt: DONE, interrupted: true })
    expect(text(html)).toBe(`gpt-5.5 · 已中断 · 耗时 2m9s · ${formatMessageTime(DONE)}`)
    expect(html).toContain('<span class="text-warning">已中断</span>')
    expect(text(html)).not.toContain("Agent")
  })

  it("连续对话中：排在模型和耗时之间，绿色，紧跟结束保活小钮", () => {
    const html = renderToStaticMarkup(createElement(AssistantTurnView, {
      item: { ...base, modelLabel: "gpt-5.5", finishedAt: DONE, standby: true },
      typing: false,
      renderInline: () => null,
      sessionKey: "ch_footer_test|app_main::D:\\ws\\x",
    }))
    expect(text(html)).toBe(`gpt-5.5 · 连续对话中 · 耗时 2m9s · ${formatMessageTime(DONE)}`)
    expect(html).toContain('<span class="text-success">连续对话中')
    expect(html).toContain('aria-label="结束保活"')
    expect(html).toContain('title="结束保活（点后这轮连续对话结束，下一条消息另开请求继续）"')
  })

  it("又被中断了：只显示已中断，不再写连续对话中", () => {
    const html = renderItem({ modelLabel: "gpt-5.5", finishedAt: DONE, interrupted: true, standby: true })
    expect(text(html)).toContain("已中断")
    expect(text(html)).not.toContain("连续对话中")
  })

  it("时间是完成时刻不是开始时刻：悬停提示里是完成时刻的完整时间", () => {
    const html = renderItem({ finishedAt: DONE })
    expect(html).toContain(`title="${formatFullTime(DONE)}"`)
    expect(html).not.toContain(`title="${formatFullTime(TS)}"`)
  })

  it("耗时统一整秒写法：满分钟不带 0s，不再有小数", () => {
    expect(text(renderItem({ finishedAt: TS + 120_000 }))).toContain("耗时 2m ·")
    expect(text(renderItem({ finishedAt: TS + 12_300 }))).toContain("耗时 12s ·")
  })

  it("旧记录没存完成时间：不写耗时，时间退回开始时间", () => {
    const html = renderItem({ modelLabel: "gpt-5.5" })
    expect(text(html)).toBe(`gpt-5.5 · ${formatMessageTime(TS)}`)
    expect(html).toContain(`title="${formatFullTime(TS)}"`)
  })

  it("没有模型名：模型项和它后面的分隔符一起省掉", () => {
    expect(text(renderItem({ finishedAt: DONE }))).toBe(`耗时 2m9s · ${formatMessageTime(DONE)}`)
  })

  it("回合进行中不显示页脚（应用内靠转圈，不写运行中…）", () => {
    const t = text(renderItem({ finished: false, modelLabel: "gpt-5.5" }))
    expect(t).not.toContain("耗时")
    expect(t).not.toContain("gpt-5.5")
  })

  it("回合已收口但文字还在逐字显示：页脚先不出，显示完才出", () => {
    expect(text(renderItem({ finishedAt: DONE, modelLabel: "gpt-5.5" }, true))).not.toContain("耗时")
    expect(text(renderItem({ finishedAt: DONE, modelLabel: "gpt-5.5" }, false))).toContain("耗时")
  })

  it("有回复正文时页脚末尾是复制按钮", () => {
    const html = renderItem({ finishedAt: DONE, segments: [{ type: "reply", text: "你好" }] })
    expect(html).toContain("你好")
    // 复制按钮在页脚最后一个元素，位于完成时间之后
    expect(html.lastIndexOf("耗时")).toBeLessThan(html.lastIndexOf("button"))
  })
})

/**
 * 逐字显示的起点：静态渲染只有首帧，正好验证「从哪开始显示」。
 * 已结束的回合（历史记录）一次显示全部；进行中的回合没显示过就从头开始，回合卡创建时就带着第一块内容，不能当成已显示的；
 * 显示过的（切会话又切回来重新挂载）接着上次的进度走。
 */
describe("AssistantTurn 逐字显示的首帧", () => {
  const firstFrame = (segments: AppChatSegment[], finished: boolean) =>
    text(renderToStaticMarkup(createElement(AssistantTurn, { item: { ...base, segments, finished }, renderInline: () => null })))

  it("已结束的回合：文字一次显示全部，不重放", () => {
    expect(firstFrame([{ type: "reply", text: "完整的回答" }], true)).toContain("完整的回答")
  })

  it("进行中的回合：文字从头开始显示，首帧还没有文字", () => {
    const t = firstFrame([{ type: "reply", text: "刚到的整块回答" }], false)
    expect(t).not.toContain("刚到的整块回答")
    expect(t).toContain("Agent 正在处理")
  })

  it("进行中的回合只有工具、没有文字：工具照常出现，不等进度", () => {
    const t = firstFrame([{ type: "tools", tools: [{ name: "grep", status: "running", summary: "TODO" }] }], false)
    expect(t).toContain("grep")
  })

  describe("显示过的回合重新挂载", () => {
    const reply: AppChatSegment[] = [{ type: "reply", text: "甲甲甲甲甲乙乙乙乙乙" }]
    afterEach(() => typedProgressById.clear())

    it("进行中的回合：从记下的进度接着走，已显示的部分不重打", () => {
      typedProgressById.set("a1", 5)
      const t = firstFrame(reply, false)
      expect(t).toContain("甲甲甲甲甲")
      expect(t).not.toContain("乙")
    })

    it("进度只属于它自己的回合：别的回合仍从头开始", () => {
      typedProgressById.set("other", 5)
      expect(firstFrame(reply, false)).not.toContain("甲")
    })

    it("已结束的回合不看记下的进度，整段显示", () => {
      typedProgressById.set("a1", 5)
      expect(firstFrame(reply, true)).toContain("乙乙乙乙乙")
    })
  })
})
