import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { ArrowUp, ImagePlus, Square, X } from "lucide-react"
import { slashMenuItems, slashQueryOf } from "../../../shared/command-catalog"
import { composerDrafts } from "./composer-drafts"
import { formatDroppedPaths, insertAtSelection, partitionDroppedFiles } from "./composer-drop"
import { ImageLightbox } from "./ImageLightbox"

interface Props {
  /** 当前会话的草稿键（composerDraftKey）；没选中会话时为 null。没发送的文字和图片按它分会话存放，切会话不会带过去 */
  draftKey: string | null
  disabled: boolean
  /** AI 正在工作：输入为空时显示停止按钮 */
  busy: boolean
  /** 输入框正上方的内容（排队消息的暂存区） */
  top?: ReactNode
  /** 输入框内底部一行左侧的会话设置（目录、分支、模型等）；图片和发送/停止固定在这一行右侧 */
  footer?: ReactNode
  /** 输入框下方的一行（只放用量这类小字）；不传就不占这一行 */
  below?: ReactNode
  onSend: (text: string, images: string[]) => void
  onStop: () => void
  onError: (message: string) => void
}

const MAX_IMAGES = 6
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
}
const MAX_TEXTAREA_PX = 200

/** 输入区：Enter 发送、Shift+Enter 换行；粘贴/拖入/选择图片，拖入其它文件或文件夹则写入路径；`/` 唤起指令菜单 */
export default function Composer({ draftKey, disabled, busy, top, footer, below, onSend, onStop, onError }: Props) {
  const getDraft = () => composerDrafts.get(draftKey)
  const { text, images } = useSyncExternalStore(composerDrafts.subscribe, getDraft, getDraft)
  const setText = (value: string) => composerDrafts.update(draftKey, (d) => ({ ...d, text: value }))
  /** 正在放大查看的待发送图片（blob URL） */
  const [previewSrc, setPreviewSrc] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [menuIndex, setMenuIndex] = useState(0)
  const [menuClosed, setMenuClosed] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)

  const hasContent = text.trim().length > 0 || images.length > 0

  // 只在输入的是"/指令"本身（尚未出现空格）时给菜单（规则与手机端共用）
  const slashQuery = slashQueryOf(text)
  const menuItems = useMemo(() => (menuClosed ? [] : slashMenuItems(text)), [menuClosed, text])

  useLayoutEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_PX)}px`
  }, [text])

  useEffect(() => { setMenuIndex(0) }, [slashQuery])
  // 换了会话：上一个会话里按 Esc 关掉的指令菜单不该带到这个会话
  useEffect(() => { setMenuClosed(false) }, [draftKey])

  const addImageFiles = async (files: File[]) => {
    // 保存图片是异步的：期间用户可能已经切到别的会话，图片要落到发起它的那个会话的草稿里
    const key = draftKey
    const picked = files.filter((f) => f.type.startsWith("image/"))
    if (picked.length === 0) return
    for (const f of picked) {
      if (composerDrafts.get(key).images.length >= MAX_IMAGES) { onError(`一次最多附带 ${MAX_IMAGES} 张图片`); break }
      const ext = EXT_BY_MIME[f.type]
      if (!ext) { onError(`不支持的图片格式：${f.type}`); continue }
      const r = await window.electronAPI.appChatSaveImage(await f.arrayBuffer(), ext)
      if (!r.ok) { onError(r.error); continue }
      const preview = URL.createObjectURL(f)
      let added = false
      composerDrafts.update(key, (d) => {
        if (d.images.length >= MAX_IMAGES) return d
        added = true
        return { ...d, images: [...d.images, { path: r.path, preview }] }
      })
      if (!added) URL.revokeObjectURL(preview)
    }
  }

  const removeImage = (path: string) => {
    composerDrafts.update(draftKey, (d) => ({ ...d, images: d.images.filter((i) => i.path !== path) }))
  }

  /** 拖入的文件 / 文件夹路径写进输入框：光标在输入框里就写在光标处（选中的会被替换），否则接在末尾 */
  const insertDroppedPaths = (pathsText: string) => {
    const el = textareaRef.current
    const current = composerDrafts.get(draftKey).text
    const focused = !!el && document.activeElement === el
    const r = insertAtSelection(current, focused ? el.selectionStart : current.length, focused ? el.selectionEnd : current.length, pathsText)
    composerDrafts.update(draftKey, (d) => ({ ...d, text: r.text }))
    setMenuClosed(false)
    // 重新渲染之后再放光标：写完路径可以直接接着打字
    requestAnimationFrame(() => {
      const t = textareaRef.current
      if (!t) return
      t.focus()
      t.setSelectionRange(r.caret, r.caret)
    })
  }

  const submit = () => {
    if (!hasContent || disabled) return
    onSend(text.trim(), images.map((i) => i.path))
    composerDrafts.discard(draftKey)
    setMenuClosed(false)
  }

  const pickCommand = (cmd: string) => {
    setText(`${cmd} `)
    textareaRef.current?.focus()
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return
    if (menuItems.length > 0) {
      if (e.key === "ArrowDown") { e.preventDefault(); setMenuIndex((i) => (i + 1) % menuItems.length); return }
      if (e.key === "ArrowUp") { e.preventDefault(); setMenuIndex((i) => (i - 1 + menuItems.length) % menuItems.length); return }
      if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && text.trim() !== menuItems[menuIndex].cmd)) {
        e.preventDefault()
        pickCommand(menuItems[menuIndex].cmd)
        return
      }
      if (e.key === "Escape") { e.preventDefault(); setMenuClosed(true); return }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      submit()
    }
  }

  return (
    <div className="shrink-0 px-6 pb-4 pt-2">
      <div className="relative mx-auto max-w-3xl">
        {menuItems.length > 0 && (
          <div className="absolute bottom-full left-0 right-0 z-20 mb-2 max-h-64 overflow-y-auto rounded-lg border border-line bg-page py-1 shadow-lg">
            {menuItems.map((c, i) => (
              <button
                key={c.cmd}
                type="button"
                onMouseDown={(e) => { e.preventDefault(); pickCommand(c.cmd) }}
                onMouseEnter={() => setMenuIndex(i)}
                className={`flex w-full items-baseline gap-3 px-3 py-1.5 text-left text-xs ${i === menuIndex ? "bg-raised" : ""}`}
              >
                <span className="shrink-0 font-mono text-accent-soft">{c.cmd}</span>
                <span className="min-w-0 flex-1 truncate text-fg-muted">{c.desc}</span>
              </button>
            ))}
          </div>
        )}

        {top}

        <div
          onDragOver={(e) => { if (!disabled && e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragging(true) } }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            setDragging(false)
            if (disabled) return
            const files = Array.from(e.dataTransfer.files)
            const { images: droppedImages, others } = partitionDroppedFiles(files)
            // 图片照旧作为图片附件；其它文件 / 文件夹把本地路径写进输入框（没有本地路径的拖入内容读出来是空串，直接忽略）
            if (droppedImages.length > 0) { e.preventDefault(); void addImageFiles(files) }
            const pathsText = formatDroppedPaths(others.map((f) => window.electronAPI.getPathForFile(f)))
            if (pathsText) { e.preventDefault(); insertDroppedPaths(pathsText) }
          }}
          className={`rounded-2xl border bg-page shadow-sm transition ${dragging ? "border-focus" : "border-line focus-within:border-focus"} ${disabled ? "opacity-50" : ""}`}
        >
          {images.length > 0 && (
            <div className="flex flex-wrap gap-2 px-3 pt-3">
              {images.map((i) => (
                <div key={i.path} className="group relative">
                  <img src={i.preview} alt="" title="点击预览" onClick={() => setPreviewSrc(i.preview)} className="h-16 w-16 cursor-zoom-in rounded object-cover" />
                  <button
                    type="button"
                    onClick={() => removeImage(i.path)}
                    title="移除"
                    className="absolute -right-1.5 -top-1.5 hidden rounded-full bg-strong p-0.5 text-fg-soft hover:bg-danger-solid group-hover:block"
                  ><X size={11} /></button>
                </div>
              ))}
            </div>
          )}
          <textarea
            ref={textareaRef}
            value={text}
            rows={1}
            disabled={disabled}
            onChange={(e) => { setText(e.target.value); setMenuClosed(false) }}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData.files)
              if (files.some((f) => f.type.startsWith("image/"))) { e.preventDefault(); void addImageFiles(files) }
            }}
            placeholder={disabled ? "请先选择或新建会话" : busy ? "Agent 运行中，发送的消息会排队…" : "输入消息，/ 唤起指令，Enter 发送，Shift+Enter 换行"}
            className="block max-h-[200px] min-h-[4.875rem] w-full resize-none bg-transparent px-4 pb-1 pt-3.5 text-sm outline-none disabled:cursor-not-allowed"
          />
          <div className="flex items-center gap-2 px-2.5 pb-2.5 pt-1">
            {footer}
            <span className="flex-1" />
            <button
              type="button"
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
              title="添加图片"
              className="flex h-8 w-8 items-center justify-center rounded-full text-fg-muted transition hover:bg-raised hover:text-fg-soft disabled:opacity-40"
            ><ImagePlus size={17} /></button>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp,image/bmp"
              multiple
              className="hidden"
              onChange={(e) => {
                void addImageFiles(Array.from(e.target.files ?? []))
                e.target.value = ""
              }}
            />
            {busy && !hasContent ? (
              <button type="button" onClick={onStop} title="停止并清空排队消息" className="flex h-8 w-8 items-center justify-center rounded-full bg-danger-solid text-white transition hover:bg-danger-solid-hover"><Square size={14} /></button>
            ) : (
              <button
                type="button"
                onClick={submit}
                disabled={disabled || !hasContent}
                title="发送"
                className={`flex h-8 w-8 items-center justify-center rounded-full transition ${hasContent && !disabled ? "bg-primary text-on-primary hover:bg-primary-hover" : "bg-strong text-fg-faint"}`}
              ><ArrowUp size={16} /></button>
            )}
          </div>
        </div>
        {below && <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2 px-1">{below}</div>}
      </div>
      {previewSrc && (
        <ImageLightbox
          src={previewSrc}
          onClose={() => { setPreviewSrc(null); textareaRef.current?.focus() }}
        />
      )}
    </div>
  )
}
