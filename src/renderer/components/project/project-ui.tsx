import { useEffect, type FocusEvent, type ReactNode } from "react"
import { CheckCircle2, Loader2 } from "lucide-react"

/** 设置页「项目」里各个编辑区共用的样式和小部件 */

/** 输入框的外观，不带宽度：要自己定宽的（和别的元素排一行）用它，别再叠一个 w-xx 去和 w-full 抢 */
export const inputBase = "rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none transition focus:border-focus"
export const inputCls = `w-full ${inputBase}`
export const smallInputCls = "rounded-md border border-line bg-surface px-2 py-1 text-xs outline-none transition focus:border-focus"
export const ghostBtn = "shrink-0 whitespace-nowrap rounded-md px-3 py-1.5 text-xs text-fg-3 transition hover:bg-raised hover:text-fg disabled:opacity-40 disabled:hover:bg-transparent"
export const dashedBtn = "inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-dashed border-line px-3 py-1.5 text-xs text-fg-3 transition hover:bg-raised hover:text-fg-2"
export const dangerBtn = "flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs text-danger transition hover:bg-danger-tint/30"
export const linkBtn = "inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1.5 text-xs text-accent transition hover:bg-raised"

/** 离开前的检查：编辑区把「怎么离开」告诉外壳（有改动先自动保存，存不了的问用户），外壳在切走之前调 */
export interface LeaveGuard {
  /** 返回 false 表示留在原地 */
  leave: () => Promise<boolean>
}
export type RegisterGuard = (guard: LeaveGuard | null) => void

export function useRegisterGuard(register: RegisterGuard, leave: () => Promise<boolean>): void {
  useEffect(() => {
    register({ leave })
    return () => register(null)
  }, [register, leave])
}

/** 一块内容的小标题 + 说明 */
export function Section({ title, hint, action, children }: { title: string; hint?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <div className="flex items-center gap-2">
        <h4 className="text-xs font-medium text-fg-3">{title}</h4>
        <div className="flex-1" />
        {action}
      </div>
      {hint && <p className="text-[11.5px] leading-relaxed text-fg-muted">{hint}</p>}
      {children}
    </section>
  )
}

export function FieldLabel({ children, optional }: { children: ReactNode; optional?: boolean }) {
  return (
    <span className="mb-1 block text-xs text-fg-muted">
      {children}
      {optional && <span className="text-fg-faint"> （可选）</span>}
    </span>
  )
}

/** 编辑区外框：顶部标题区、中间滚动的内容、底部操作条 */
export function EditorFrame({ header, footer, children, onBlur }: { header?: ReactNode; footer?: ReactNode; children: ReactNode; onBlur?: (e: FocusEvent<HTMLElement>) => void }) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" onBlur={onBlur}>
      {header && <div className="shrink-0 pb-3 pr-4">{header}</div>}
      <div className="flex-1 space-y-5 overflow-y-auto pb-4 pr-4">{children}</div>
      {footer && <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line-subtle py-3 pr-4">{footer}</div>}
    </div>
  )
}

/** 新建时右下角的「创建 / 添加」按钮；建好之后改动自动保存，不再有按钮 */
export function CreateButton({ label = "创建", disabled, onClick }: { label?: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="shrink-0 whitespace-nowrap rounded-md bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition hover:bg-primary-hover disabled:opacity-40"
    >{label}</button>
  )
}

/** 编辑区底部的保存状态：改动自动保存，这里只告诉用户存了没有；没法存时写原因（hint） */
export function SaveStatus({ dirty, saving, failed, justSaved, hint, onRetry }: {
  dirty: boolean
  saving: boolean
  failed: boolean
  justSaved: boolean
  hint?: string | null
  onRetry: () => void
}) {
  if (failed) return <button type="button" onClick={onRetry} className="shrink-0 text-xs text-danger hover:underline">保存失败，点此重试</button>
  if (dirty && hint) return <span className="min-w-0 truncate text-xs text-warning" title={hint}>未保存：{hint}</span>
  if (saving) return <span className="flex shrink-0 items-center gap-1 text-xs text-fg-muted"><Loader2 size={12} className="animate-spin" />保存中…</span>
  if (dirty) return <span className="shrink-0 text-xs text-fg-muted">未保存</span>
  if (justSaved) return <span className="flex shrink-0 items-center gap-1 text-xs text-success"><CheckCircle2 size={12} />已保存</span>
  return null
}

/** 没选中任何东西时右边显示的内容 */
export function EmptyPane({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 items-center justify-center pr-4">
      <div className="max-w-sm space-y-2 text-center">
        <p className="text-sm font-medium text-fg-2">{title}</p>
        {children && <div className="space-y-2 text-xs leading-relaxed text-fg-muted">{children}</div>}
      </div>
    </div>
  )
}
