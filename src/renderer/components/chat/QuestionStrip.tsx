import { useState } from "react"
import { pendingQuestions, type AppChatItem, type AppChatQuestionItem } from "../../../shared/app-chat-types"
import { pageNav, type PageAction } from "../../../shared/question-page"
import { QuestionCard } from "./ItemViews"
import { clickStrip, currentQuestion, draftOf, isFilled, planSubmit, typeManual, type QuestionDrafts } from "./question-strip"

/**
 * 输入框上方的问题条：待回答的问题画在这里，不在聊天流里（答完才在流里留一行只读记录）。
 * 一次显示一题，点选的规则和飞书问题卡是同一份（clickStrip）：单选点一下、点「跳过」、手动输入发送，
 * 都算这题答完，后面还有题就翻过去，最后一题直接提交；多选勾选只记下，点「下一题」或「提交」才离开。
 * 草稿都在本地，没动的题提交时按跳过处理。待答的题都渲染着、只是藏起非当前的：翻走再翻回来，草稿和输入框里的字不会丢。
 */
export default function QuestionStrip({ items, onAnswer, touch = false }: {
  items: readonly AppChatItem[]
  onAnswer: (questionId: string, option: string) => void
  touch?: boolean
}) {
  const [pickedId, setPickedId] = useState<string>()
  // 刚翻到的那一题和翻去的方向：只有它播滑入动画；新来的题、重新渲染都不播
  const [enter, setEnter] = useState<{ id: string; dir: "next" | "prev" }>()
  const [drafts, setDrafts] = useState<QuestionDrafts>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const pending = pendingQuestions(items)
  const current = currentQuestion(pending, pickedId)
  if (!current) return null

  const plan = planSubmit(pending, drafts)
  const clearError = (id: string) => setErrors((e) => Object.fromEntries(Object.entries(e).filter(([errorId]) => errorId !== id)))
  const goTo = (id: string) => {
    if (id !== current.id) setEnter({ id, dir: pending.findIndex((q) => q.id === id) < pending.indexOf(current) ? "prev" : "next" })
    setPickedId(id)
  }
  const submit = (submitted: QuestionDrafts) => {
    const result = planSubmit(pending, submitted)
    setErrors(result.ok ? {} : result.errors)
    if (!result.ok) {
      goTo(result.firstId)
      return
    }
    for (const { messageId, answer } of result.answers) onAnswer(messageId, answer)
  }
  const act = (q: AppChatQuestionItem, action: PageAction) => {
    const click = clickStrip(pending, drafts, q.id, action)
    if (!click) return
    setDrafts(click.drafts)
    goTo(click.cursorId)
    clearError(q.id)
    if (click.submit) submit(click.drafts)
  }
  const type = (q: AppChatQuestionItem, text: string) => {
    setDrafts((d) => typeManual(d, q, text))
    clearError(q.id)
  }

  const index = pending.indexOf(current)
  const nav = pageNav(index, pending.length, !!current.multi)
  const filled = pending.filter((q) => isFilled(draftOf(drafts, q))).length
  // 全是已提交、等着交出的题：按钮改叫「更新选择」，没改过就点不了
  const resubmit = pending.every((q) => q.answered)
  const canSubmit = !plan.ok || plan.answers.length > 0
  const padY = touch ? "py-2" : "py-1"

  return (
    <div className="mb-2">
      {pending.length > 1 && (
        <div className="mb-1.5 flex items-center gap-2 text-xs text-fg-muted">
          <span className="tabular-nums">第 {index + 1}/{pending.length} 题</span>
          {filled > 0 && <span className="text-fg-faint">已选 {filled}</span>}
        </div>
      )}
      <div className={`overflow-y-auto overflow-x-hidden ${touch ? "max-h-[35vh]" : "max-h-[40vh]"}`}>
        {pending.map((q) => (
          <div key={q.id} className={q.id !== current.id ? "hidden" : enter?.id === q.id ? `question-enter-${enter.dir}` : undefined}>
            <QuestionCard
              item={q}
              pick={draftOf(drafts, q)}
              error={errors[q.id]}
              onAction={(action) => act(q, action)}
              onType={(text) => type(q, text)}
            />
          </div>
        ))}
      </div>
      {(nav.prev || nav.next || nav.submit) && (
        <div className="mt-2 flex items-center gap-2">
          {nav.prev && (
            <button
              type="button"
              onClick={() => act(current, { a: "prev" })}
              className={`rounded-md border border-line px-3 ${padY} text-sm text-fg-2 transition hover:border-focus hover:bg-raised`}
            >
              上一题
            </button>
          )}
          {nav.next && (
            <button
              type="button"
              onClick={() => act(current, { a: "next" })}
              className={`rounded-md border border-line px-3 ${padY} text-sm text-fg-2 transition hover:border-focus hover:bg-raised`}
            >
              下一题
            </button>
          )}
          {nav.submit && (
            <button
              type="button"
              disabled={!canSubmit}
              onClick={() => act(current, { a: "submit" })}
              className={`rounded-md bg-primary px-3 ${padY} text-sm text-on-primary transition hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-40`}
            >
              {resubmit ? "更新选择" : "提交"}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
