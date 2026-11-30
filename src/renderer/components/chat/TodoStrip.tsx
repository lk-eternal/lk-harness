import { useState } from "react"
import { CheckCircle2, ChevronDown, ChevronRight, Circle, ListChecks, Loader2, XCircle } from "lucide-react"
import type { AppChatItem } from "../../../shared/app-chat-types"
import { currentTodo, hasOpenTodos, latestTodos } from "../../../shared/app-chat-todos"

function TodoIcon({ status }: { status: string }) {
  if (status === "completed") return <CheckCircle2 size={13} className="shrink-0 text-success" />
  if (status === "in_progress") return <Loader2 size={13} className="shrink-0 animate-spin text-accent" />
  if (status === "cancelled") return <XCircle size={13} className="shrink-0 text-fg-faint" />
  return <Circle size={13} className="shrink-0 text-fg-faint" />
}

/**
 * 输入框上方的任务清单：折叠时只显示当前进度那一条，点开看全部。
 * 清单取自最近一次更新它的回合，全部完成或取消后不再显示。
 */
export default function TodoStrip({ items, touch = false }: { items: readonly AppChatItem[]; touch?: boolean }) {
  const [open, setOpen] = useState(false)
  const todos = latestTodos(items)
  if (!hasOpenTodos(todos)) return null
  const done = todos.filter((t) => t.status === "completed").length
  const current = currentTodo(todos)
  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-line bg-surface/70">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        title={open ? "收起任务清单" : "展开任务清单"}
        className={`flex w-full items-center gap-2 px-3 ${touch ? "py-2.5" : "py-1.5"} text-left text-[12px] text-fg-muted transition hover:text-fg-2`}
      >
        {open ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
        <ListChecks size={13} className="shrink-0" />
        <span className="shrink-0 tabular-nums">{done}/{todos.length}</span>
        {!open && current && (
          <>
            <TodoIcon status={current.status} />
            <span className="min-w-0 flex-1 truncate text-fg-2">{current.content}</span>
          </>
        )}
      </button>
      {open && (
        <ul className="max-h-40 space-y-1 overflow-y-auto border-t border-line-subtle px-3 py-2">
          {todos.map((t, i) => (
            <li key={i} className="flex items-start gap-2 text-xs">
              <span className="mt-0.5"><TodoIcon status={t.status} /></span>
              <span className={t.status === "completed" || t.status === "cancelled" ? "text-fg-faint line-through" : t.status === "in_progress" ? "text-fg-soft" : "text-fg-3"}>{t.content}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
