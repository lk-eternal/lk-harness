import { useState } from "react"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { pendingQuestions, type AppChatItem, type AppChatQuestionItem } from "../../../shared/app-chat-types"
import type { QuestionPick } from "../../../shared/question-answer"
import { QuestionCard } from "./ItemViews"
import { currentQuestion, draftOf, editDraft, isFilled, neighborQuestion, planSubmit, type QuestionDrafts } from "./question-strip"

/**
 * 输入框上方的问题条：待回答的问题画在这里，不在聊天流里（答完才在流里留一行只读记录）。
 * 所有待答的题是同一个表单：勾选、跳过、手动输入都只改本地草稿，随便改，最底下一个「提交」一次交出，
 * 没动的题按跳过处理。一次问多道时逐题翻页：当前题 + 「第 2/3 题」+ 上一题 / 下一题。
 * 待答的题都渲染着、只是藏起非当前的：翻走再翻回来，草稿不会丢。
 */
export default function QuestionStrip({ items, onAnswer, touch = false }: {
  items: readonly AppChatItem[]
  onAnswer: (questionId: string, option: string) => void
  touch?: boolean
}) {
  const [pickedId, setPickedId] = useState<string>()
  const [drafts, setDrafts] = useState<QuestionDrafts>({})
  const [errors, setErrors] = useState<Record<string, string>>({})
  const pending = pendingQuestions(items)
  const current = currentQuestion(pending, pickedId)
  if (!current) return null

  const plan = planSubmit(pending, drafts)
  const edit = (q: AppChatQuestionItem, change: Partial<QuestionPick>) => {
    setDrafts((d) => editDraft(d, q, change))
    setErrors((e) => Object.fromEntries(Object.entries(e).filter(([id]) => id !== q.id)))
  }
  const submit = () => {
    setErrors(plan.ok ? {} : plan.errors)
    if (!plan.ok) {
      setPickedId(plan.firstId)
      return
    }
    for (const { messageId, answer } of plan.answers) onAnswer(messageId, answer)
  }

  const prev = neighborQuestion(pending, current.id, -1)
  const next = neighborQuestion(pending, current.id, 1)
  const filled = pending.filter((q) => isFilled(draftOf(drafts, q))).length
  // 全是已提交、等着交出的题：按钮改叫「更新选择」，没改过就点不了
  const resubmit = pending.every((q) => q.answered)
  const canSubmit = !plan.ok || plan.answers.length > 0
  const navClass = `rounded text-fg-muted transition hover:bg-raised hover:text-fg-soft disabled:cursor-not-allowed disabled:opacity-30 ${touch ? "p-2" : "p-1"}`

  return (
    <div className="mb-2">
      {pending.length > 1 && (
        <div className="mb-1.5 flex items-center gap-2 text-xs text-fg-muted">
          <span className="tabular-nums">第 {pending.indexOf(current) + 1}/{pending.length} 题</span>
          {filled > 0 && <span className="text-fg-faint">已选 {filled}</span>}
          <span className="ml-auto flex items-center">
            <button type="button" title="上一题" disabled={!prev} onClick={() => prev && setPickedId(prev.id)} className={navClass}><ChevronLeft size={14} /></button>
            <button type="button" title="下一题" disabled={!next} onClick={() => next && setPickedId(next.id)} className={navClass}><ChevronRight size={14} /></button>
          </span>
        </div>
      )}
      <div className={`overflow-y-auto ${touch ? "max-h-[35vh]" : "max-h-[40vh]"}`}>
        {pending.map((q) => (
          <div key={q.id} className={q.id === current.id ? undefined : "hidden"}>
            <QuestionCard item={q} pick={draftOf(drafts, q)} error={errors[q.id]} onChange={(change) => edit(q, change)} />
          </div>
        ))}
      </div>
      <div className="mt-2 flex items-center gap-3">
        <button
          type="button"
          disabled={!canSubmit}
          onClick={submit}
          className="rounded-md bg-primary px-3 py-1 text-sm text-on-primary transition hover:bg-primary-hover disabled:cursor-not-allowed disabled:opacity-40"
        >
          {resubmit ? "更新选择" : "提交"}
        </button>
        <span className="text-xs text-fg-muted">提交前可随意修改，没选的题按跳过处理；也可以直接发消息说明</span>
      </div>
    </div>
  )
}
