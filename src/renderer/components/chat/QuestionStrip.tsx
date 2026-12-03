import { useState } from "react"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { pendingQuestions, type AppChatItem } from "../../../shared/app-chat-types"
import { QuestionCard } from "./ItemViews"
import { currentQuestion, neighborQuestion, nextUnanswered } from "./question-strip"

/**
 * 输入框上方的问题条：待回答的问题画在这里，不在聊天流里（答完才在流里留一行只读记录）。
 * 一次问多道时逐题翻页：当前题 + 「第 2/3 题」+ 上一题 / 下一题；答完一道自动跳到下一道没答的。
 * 待答的题都渲染着、只是藏起非当前的：多选题勾了一半、手动输入写了一半，翻走再翻回来不会丢。
 */
export default function QuestionStrip({ items, onAnswer, touch = false }: {
  items: readonly AppChatItem[]
  onAnswer: (questionId: string, option: string) => void
  touch?: boolean
}) {
  const [pickedId, setPickedId] = useState<string>()
  const pending = pendingQuestions(items)
  const current = currentQuestion(pending, pickedId)
  if (!current) return null

  const answer = (questionId: string, option: string) => {
    onAnswer(questionId, option)
    const next = nextUnanswered(pending, questionId)
    if (next) setPickedId(next.id)
  }
  const prev = neighborQuestion(pending, current.id, -1)
  const next = neighborQuestion(pending, current.id, 1)
  const answered = pending.filter((q) => q.answered).length
  const navClass = `rounded text-fg-muted transition hover:bg-raised hover:text-fg-soft disabled:cursor-not-allowed disabled:opacity-30 ${touch ? "p-2" : "p-1"}`

  return (
    <div className="mb-2">
      {pending.length > 1 && (
        <div className="mb-1.5 flex items-center gap-2 text-xs text-fg-muted">
          <span className="tabular-nums">第 {pending.indexOf(current) + 1}/{pending.length} 题</span>
          {answered > 0 && <span className="text-fg-faint">已答 {answered}</span>}
          <span className="ml-auto flex items-center">
            <button type="button" title="上一题" disabled={!prev} onClick={() => prev && setPickedId(prev.id)} className={navClass}><ChevronLeft size={14} /></button>
            <button type="button" title="下一题" disabled={!next} onClick={() => next && setPickedId(next.id)} className={navClass}><ChevronRight size={14} /></button>
          </span>
        </div>
      )}
      <div className={`overflow-y-auto ${touch ? "max-h-[35vh]" : "max-h-[40vh]"}`}>
        {pending.map((q) => (
          <div key={q.id} className={q.id === current.id ? undefined : "hidden"}>
            <QuestionCard item={q} onAnswer={answer} />
          </div>
        ))}
      </div>
    </div>
  )
}
