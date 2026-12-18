import { useState, useCallback, type ReactNode } from "react"
import { ModalShell, modalBtnGhost, modalBtnPrimary, modalBtnDanger } from "./ModalShell"

type BtnVariant = "primary" | "ghost" | "danger"

interface ModalBtn {
  label: string
  variant?: BtnVariant
}

const variantCls: Record<BtnVariant, string> = {
  primary: modalBtnPrimary,
  ghost: modalBtnGhost,
  danger: modalBtnDanger,
}

interface ShowOptions {
  title: string
  message: string
  buttons?: (string | ModalBtn)[]
}

export default function useInlineModal(): {
  showAlert: (title: string, message: string) => Promise<void>
  showConfirm: (title: string, message: string, ok?: string, cancel?: string) => Promise<boolean>
  /** 等同点第一个按钮（确认框里是取消），供返回键等外部手段收起弹窗 */
  dismiss: () => void
  ModalPortal: ReactNode
} {
  const [state, setState] = useState<{ opts: ShowOptions; resolve: (idx: number) => void } | null>(null)

  const show = useCallback((opts: ShowOptions): Promise<number> => {
    return new Promise((resolve) => setState({ opts, resolve }))
  }, [])

  const close = (idx: number) => {
    state?.resolve(idx)
    setState(null)
  }
  const dismiss = () => close(0)

  const showAlert = useCallback(
    (title: string, message: string) => show({ title, message, buttons: ["确定"] }).then(() => {}),
    [show],
  )

  const showConfirm = useCallback(
    (title: string, message: string, ok = "确定", cancel = "取消") =>
      show({ title, message, buttons: [{ label: cancel, variant: "ghost" }, ok] }).then((i) => i === 1),
    [show],
  )

  const ModalPortal = state ? (
    <ModalShell
      title={state.opts.title}
      footer={
        <div className="flex w-full flex-wrap justify-end gap-2">
          {(state.opts.buttons ?? ["确定"]).map((b, i) => {
            const btn: ModalBtn = typeof b === "string" ? { label: b, variant: "primary" } : b
            return (
              <button key={i} type="button" className={variantCls[btn.variant ?? "primary"]} onClick={() => close(i)}>
                {btn.label}
              </button>
            )
          })}
        </div>
      }
    >
      <p className="whitespace-pre-wrap text-fg-soft">{state.opts.message}</p>
    </ModalShell>
  ) : null

  return { showAlert, showConfirm, dismiss, ModalPortal }
}
