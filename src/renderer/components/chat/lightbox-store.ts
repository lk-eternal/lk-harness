/**
 * 全局唯一的图片查看器（放大看图）的打开状态。
 *
 * 状态放在聊天页顶层而不是图片组件自己身上：回合收口/进入保活时消息列表会换渲染结构、
 * 把图片组件卸载重挂，状态若长在组件里，正在看的大图会被关掉。提到这一层后，
 * 谁触发的、组件还在不在都不影响查看器，对话消息、预览面板、输入框暂存图共用同一份状态。
 */
export interface LightboxRequest {
  /** 直接可用的图片地址（预览面板的 lkfile 地址、输入框暂存图的 blob 地址） */
  src?: string
  /** 本地文件路径：查看器自己解成 data URL，并带复制 / 另存为按钮 */
  path?: string
  /** 关闭时额外要做的事（如输入框重新聚焦），查看器关闭时调用一次 */
  onClose?: () => void
}

let current: LightboxRequest | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const fn of listeners) fn()
}

export const lightboxStore = {
  subscribe(fn: () => void): () => void {
    listeners.add(fn)
    return () => { listeners.delete(fn) }
  },
  get: (): LightboxRequest | null => current,
  open(req: LightboxRequest): void {
    current = req
    emit()
  },
  close(): void {
    const done = current
    current = null
    emit()
    done?.onClose?.()
  },
}

/** 打开放大查看器：path 给本地文件（带复制/另存为），src 给现成地址 */
export function openLightbox(req: LightboxRequest): void {
  lightboxStore.open(req)
}

export function closeLightbox(): void {
  lightboxStore.close()
}
