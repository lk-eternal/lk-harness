import { useCallback, useEffect, useRef, useState, type FocusEvent } from "react"

/** 勾选、下拉、开关这类改动：停手这么久就存 */
const AUTO_SAVE_DELAY_MS = 800

const NON_TEXT_INPUT_TYPES = new Set(["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "image"])

/** 敲字的地方：文本框、文本域、可编辑区 */
function isTextEntry(el: EventTarget | null): boolean {
  if (el instanceof HTMLTextAreaElement) return true
  if (el instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(el.type)
  return el instanceof HTMLElement && el.isContentEditable
}

export interface AutoSaveOptions {
  /** 表单里有没有还没落库的改动 */
  dirty: boolean
  /** 表单本身：引用一换就是「又改了」，上次存失败的内容也靠它换了才再试 */
  form: unknown
  /** 还没落库的新建项：不自动保存，靠「创建」按钮；离开时问要不要丢 */
  isNew: boolean
  /** 这份内容存不了的原因（校验没过）；null = 能存。校验没过不算保存失败，原因由面板写在页面上 */
  problem: string | null
  /** 落库；返回 false = 没存成（出错、用户在确认框里取消），原因由面板自己提示 */
  save: () => Promise<boolean>
  /** 离开时有存不了的改动，用它问用户（等同 showConfirm） */
  confirm: (title: string, message: string, ok?: string, cancel?: string) => Promise<boolean>
  /** 编辑的是什么（规则 / 任务 …），问话里用 */
  subject: string
}

export interface AutoSave {
  saving: boolean
  /** 当前这份内容存失败了，改动之前不会自动重试 */
  failed: boolean
  /** 切走之前调：能存的先存；新建的、校验没过的、存失败的问一句要不要丢。返回 false = 留下 */
  leave: () => Promise<boolean>
  retry: () => void
  /** 挂在编辑区外框上：焦点离开输入框就存 */
  onBlur: (e: FocusEvent<HTMLElement>) => void
}

/**
 * 编辑区的自动保存。敲字时不存（存一次可能有副作用：通道重连、规则重命名），离开输入框再存；
 * 勾选、下拉这类改动停手 {@link AUTO_SAVE_DELAY_MS} 后存。切走、卸载前也会存。
 */
export function useAutoSave(options: AutoSaveOptions): AutoSave {
  const { dirty, form, isNew, problem } = options
  const [saving, setSaving] = useState(false)
  const [failedForm, setFailedForm] = useState<unknown>(null)
  const failedRef = useRef<unknown>(null)
  const inflight = useRef<Promise<boolean> | null>(null)
  const latest = useRef(options)
  latest.current = options

  /** 存一次；返回 false = 刚存失败。没改动、不该自动存、同一份内容已经失败过都不动手，返回 true */
  const attempt = useCallback((): Promise<boolean> => {
    if (inflight.current) return inflight.current
    const cur = latest.current
    if (!cur.dirty || cur.isNew || cur.problem || failedRef.current === cur.form) return Promise.resolve(true)
    setSaving(true)
    const run = (async () => {
      let ok = false
      try {
        ok = await cur.save()
      } catch (e) {
        console.error("自动保存失败", e)
      }
      if (!ok) {
        failedRef.current = cur.form
        setFailedForm(cur.form)
      }
      return ok
    })().finally(() => {
      inflight.current = null
      setSaving(false)
    })
    inflight.current = run
    return run
  }, [])

  useEffect(() => {
    if (!dirty || isNew || problem || saving || failedForm === form) return
    const timer = setTimeout(() => {
      if (isTextEntry(document.activeElement)) return
      void attempt()
    }, AUTO_SAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [dirty, isNew, problem, saving, form, failedForm, attempt])

  useEffect(() => () => { void attempt() }, [attempt])

  const onBlur = useCallback((e: FocusEvent<HTMLElement>) => {
    const next = e.relatedTarget
    if (next instanceof Element && e.currentTarget.contains(next) && isTextEntry(next)) return
    void attempt()
  }, [attempt])

  const leave = useCallback(async (): Promise<boolean> => {
    const cur = latest.current
    if (!cur.dirty) return true
    const discard = (message: string) => cur.confirm("放弃未保存的修改", message, "放弃", "继续编辑")
    if (cur.isNew) return cur.confirm(`放弃新${cur.subject}`, `这个${cur.subject}还没创建，离开会丢掉已填的内容。`, "放弃", "继续编辑")
    if (cur.problem) return discard(`${cur.problem}，所以没能保存。离开会丢掉这些修改。`)
    if (failedRef.current === cur.form) return discard("这些修改没有保存成功，离开会丢掉。")
    return attempt()
  }, [attempt])

  const retry = useCallback(() => {
    failedRef.current = null
    setFailedForm(null)
    void attempt()
  }, [attempt])

  return { saving, failed: dirty && failedForm === form, leave, retry, onBlur }
}
