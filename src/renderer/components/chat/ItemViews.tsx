import { useEffect, useState, useSyncExternalStore, type MouseEvent } from "react"
import { Check, Copy, Download, FileText, FolderOpen, FolderSearch, ImageOff, Loader2, MessageCircleQuestion, MessageCircleReply, SendHorizontal, Trash2 } from "lucide-react"
import type { AppChatFileItem, AppChatNoticeItem, AppChatQuestionItem, AppChatUserItem } from "../../../shared/app-chat-types"
import { QUESTION_MANUAL_LABEL, QUESTION_SKIP_LABEL } from "../../../shared/question-answer"
import type { PageAction, QuestionPageDraft } from "../../../shared/question-page"
import { isTouchPrimary, shouldSendOnEnter } from "../../../mobile/enter-key"
import { questionRecordParts } from "./question-strip"
import { formatFullTime, formatMessageTime } from "../../time-ago"
import { canOpenWithDefaultApp, isPreviewable, parentPath, previewTypeOf } from "../../../shared/preview-kinds"
import { imageFailureView } from "../../../shared/app-chat-image"
import { popupMenu } from "../../popup-menu"
import { usePreview } from "../preview/PreviewContext"
import { ImageLightbox, LIGHTBOX_ICON_SIZE, LIGHTBOX_TOOL_BUTTON } from "./ImageLightbox"
import { closeLightbox, lightboxStore, openLightbox } from "./lightbox-store"
import Markdown, { CopyButton } from "./Markdown"

// ── 本地图片：经主进程读成 data URL（渲染层不直接访问文件系统），带小缓存 ──

const IMAGE_CACHE_MAX = 24
const imageCache = new Map<string, string>()

function useLocalImage(path: string): { url?: string; failed: boolean; error?: string } {
  const [state, setState] = useState<{ url?: string; failed: boolean; error?: string }>(() => ({ url: imageCache.get(path), failed: false }))
  useEffect(() => {
    const hit = imageCache.get(path)
    if (hit) { setState({ url: hit, failed: false }); return }
    let cancelled = false
    setState({ failed: false })
    void window.electronAPI.appChatReadImage(path).then((r) => {
      if (cancelled) return
      if (!r.ok) { setState({ failed: true, error: r.error }); return }
      if (imageCache.size >= IMAGE_CACHE_MAX) imageCache.delete(imageCache.keys().next().value as string)
      imageCache.set(path, r.dataUrl)
      setState({ url: r.dataUrl, failed: false })
    })
    return () => { cancelled = true }
  }, [path])
  return state
}

/**
 * 复制到系统剪贴板 / 另存为；悬浮在图片上和放大查看器里共用。
 * large：放在放大查看器里，按钮和查看器自己的缩放、关闭按钮同样大；否则是缩略图上悬浮的小按钮
 */
export function ImageActions({ path, large }: { path: string; large?: boolean }) {
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState("")
  const buttonClass = large ? LIGHTBOX_TOOL_BUTTON : "rounded bg-black/70 p-1 text-white ring-1 ring-white/40 transition hover:bg-black/90"
  const iconSize = large ? LIGHTBOX_ICON_SIZE : 12

  const copy = async () => {
    const r = await window.electronAPI.appChatCopyImage(path)
    setError(r.ok ? "" : (r.error ?? "复制失败"))
    if (!r.ok) return
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1500)
  }
  const save = async () => {
    const r = await window.electronAPI.appChatSaveImageAs(path)
    setError(r.ok ? "" : (r.error ?? "保存失败"))
  }

  return (
    <div className="flex flex-col items-end gap-1" onClick={(e) => e.stopPropagation()}>
      <div className={`flex ${large ? "gap-2" : "gap-1"}`}>
        <button type="button" onClick={() => void copy()} title="复制图片" className={buttonClass}>{copied ? <Check size={iconSize} /> : <Copy size={iconSize} />}</button>
        <button type="button" onClick={() => void save()} title="另存为" className={buttonClass}><Download size={iconSize} /></button>
      </div>
      {error && <span className="max-w-full break-all rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white">{error}</span>}
    </div>
  )
}

/**
 * 缩略图：点击放大，悬浮出现复制/另存为；加载失败/文件已被清理时给占位，不报错。
 * compact：小缩略图（输入框上方暂存区那种，几十像素见方）——悬浮按钮会盖满整张图，所以不显示（放大后的查看器里照常有）；
 * 占位只留图标，字放不下（悬停仍能看到原因）
 */
export function LocalImage({ path, className, compact = false }: { path: string; className: string; compact?: boolean }) {
  const { url, failed, error } = useLocalImage(path)
  // 右键菜单里复制 / 另存为失败的原因：盖在图片下沿显示几秒（悬浮按钮那套的错误提示在 ImageActions 里，右键走的是另一条路）
  const [menuError, setMenuError] = useState("")
  useEffect(() => {
    if (!menuError) return
    const t = window.setTimeout(() => setMenuError(""), 4000)
    return () => window.clearTimeout(t)
  }, [menuError])
  const showMenu = (e: MouseEvent<HTMLImageElement>) => {
    e.preventDefault()
    const run = (task: Promise<{ ok: boolean; error?: string }>, fallback: string) => {
      void task.then((r) => setMenuError(r.ok ? "" : (r.error ?? fallback)))
    }
    void popupMenu([
      { label: "复制图片", onSelect: () => run(window.electronAPI.appChatCopyImage(path), "复制失败") },
      { label: "另存为…", onSelect: () => run(window.electronAPI.appChatSaveImageAs(path), "保存失败") },
    ], [e.currentTarget])
  }
  if (failed) {
    const view = imageFailureView(error, path)
    return <div className={`flex items-center justify-center gap-1 rounded bg-raised text-xs text-fg-muted ${className}`} title={view.hint}><ImageOff size={14} />{!compact && view.label}</div>
  }
  if (!url) {
    return <div className={`flex items-center justify-center rounded bg-raised ${className}`}><Loader2 size={14} className="animate-spin text-fg-muted" /></div>
  }
  return (
    <>
      <div className="group/img relative self-start">
        <img src={url} alt="" onClick={() => openLightbox({ path })} onContextMenu={showMenu} className={`cursor-zoom-in rounded object-cover ${className}`} />
        {!compact && <div className="absolute inset-x-1.5 top-1.5 hidden justify-end group-hover/img:flex"><ImageActions path={path} /></div>}
        {menuError && <span className="absolute inset-x-1.5 bottom-1.5 break-all rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white">{menuError}</span>}
      </div>
    </>
  )
}

/** 按本地路径打开的查看器：路径解成 data URL 后再交给浮层；加载失败就不开 */
function PathLightbox({ path }: { path: string }) {
  const { url, failed } = useLocalImage(path)
  if (!url || failed) return null
  return <ImageLightbox src={url} onClose={closeLightbox} actions={<ImageActions path={path} large />} />
}

/**
 * 全局唯一的图片查看器，挂在聊天页顶层：打开状态在 lightboxStore 里，
 * 消息组件在回合收口时被卸载重挂也关不掉它（见 lightbox-store 的说明）。
 */
export function GlobalImageLightbox() {
  const req = useSyncExternalStore(lightboxStore.subscribe, lightboxStore.get, lightboxStore.get)
  if (!req) return null
  if (req.path) return <PathLightbox path={req.path} />
  return req.src ? <ImageLightbox src={req.src} onClose={closeLightbox} /> : null
}

// ── 各类条目 ──

/** 消息时间：显示简短形式，悬停看到精确到秒的完整时间 */
export function MessageTime({ ts }: { ts: number }) {
  return <span title={formatFullTime(ts)}>{formatMessageTime(ts)}</span>
}

export function UserBubble({ item, onDelete }: { item: AppChatUserItem; onDelete?: () => void }) {
  return (
    <div data-user-item={item.id} className="flex max-w-[85%] flex-col items-end gap-1.5 self-end">
      {item.images && item.images.length > 0 && (
        <div data-user-flash className="flex flex-wrap justify-end gap-1.5 rounded">
          {item.images.map((p) => <LocalImage key={p} path={p} className="h-24 w-24" />)}
        </div>
      )}
      {item.text && <div data-user-flash className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-2xl rounded-tr-sm bg-raised px-3.5 py-2 text-sm leading-relaxed text-fg">{item.text}</div>}
      <div className="flex items-center gap-2 text-[11px] text-fg-faint">
        <MessageTime ts={item.ts} />
        {item.text && <CopyButton text={item.text} />}
        {onDelete && (
          <button type="button" title="删除这条消息及之后的内容" aria-label="删除这条消息" onClick={onDelete} className="text-fg-faint transition hover:text-danger">
            <Trash2 size={12} />
          </button>
        )}
      </div>
    </div>
  )
}

/** 选项的小标记：多选是方框加对勾，单选是圆圈加圆点 */
function CheckBox({ checked, round = false }: { checked: boolean; round?: boolean }) {
  return (
    <span
      className={`flex h-4 w-4 shrink-0 items-center justify-center border ${round ? "rounded-full" : "rounded-sm"} ${checked ? "border-primary bg-primary text-on-primary" : "border-line"}`}
    >
      {checked && (round ? <span className="h-2 w-2 rounded-full bg-on-primary" /> : <Check size={12} />)}
    </span>
  )
}

/**
 * 待答的一道题：题干 + 选项（单选是圆圈，多选是方框）+ 同一行的「跳过」和「手动输入」（点开才出输入框）。
 * 点什么都只上报动作（onAction），怎么记、翻不翻页、交不交由问题条按飞书同一套规则处理；
 * 输入框里敲的字随时记进草稿（onType），Enter 或右边的发送图标才算写完。pick 是问题条持有的草稿。
 */
export function QuestionCard({ item, pick, error, onAction, onType }: {
  item: AppChatQuestionItem
  pick: QuestionPageDraft
  error?: string
  onAction: (action: PageAction) => void
  onType: (text: string) => void
}) {
  // 输入框里有字就一直开着：别处改了答案（还原出手动输入的字）时，不能把字藏起来
  const manualOpen = pick.manualOpen || pick.manual !== ""
  const linkClass = "transition hover:text-fg-muted hover:underline"
  const send = () => onAction({ a: "say", text: pick.manual })
  return (
    <div className="rounded-lg border border-line bg-surface/60 p-3">
      <Markdown text={item.text} />
      <p className="mt-1 text-xs text-fg-muted">{item.multi ? "可多选" : "单选"}</p>
      <div role={item.multi ? "group" : "radiogroup"} className="mt-2 flex flex-col gap-1.5">
        {item.options.map((o, i) => {
          const picked = pick.picked.includes(o)
          return (
            <button
              key={`${i}-${o}`}
              type="button"
              role={item.multi ? "checkbox" : "radio"}
              aria-checked={picked}
              onClick={() => onAction({ a: "pick", i })}
              className={`flex items-center gap-2 rounded-md border px-3 py-1.5 text-left text-sm transition ${
                picked ? "border-focus bg-primary/15 text-accent-bright" : "border-line text-fg-2 hover:border-focus hover:bg-raised"
              }`}
            >
              <CheckBox checked={picked} round={!item.multi} />
              <span className="min-w-0 flex-1 break-words">{o}</span>
            </button>
          )
        })}
      </div>
      <div className="mt-2 flex items-center gap-4 text-xs text-fg-faint">
        <button
          type="button"
          aria-pressed={pick.skip}
          onClick={() => onAction({ a: "skip" })}
          className={pick.skip ? "font-medium text-accent-bright" : linkClass}
        >
          {QUESTION_SKIP_LABEL}
        </button>
        <button type="button" aria-expanded={manualOpen} onClick={() => onAction({ a: "man" })} className={linkClass}>{QUESTION_MANUAL_LABEL}</button>
      </div>
      {manualOpen && (
        <div className="mt-1.5 flex items-end gap-1.5">
          <textarea
            value={pick.manual}
            onChange={(e) => onType(e.target.value)}
            onKeyDown={(e) => {
              const key = { key: e.key, shiftKey: e.shiftKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing }
              if (!shouldSendOnEnter(key, isTouchPrimary())) return
              e.preventDefault()
              send()
            }}
            rows={2}
            className="min-w-0 flex-1 resize-y rounded-md border border-line bg-surface px-2.5 py-1 text-sm text-fg outline-none focus:border-focus"
          />
          <button
            type="button"
            title="发送"
            aria-label="发送"
            disabled={pick.manual.trim() === ""}
            onClick={send}
            className="shrink-0 rounded-md p-2 text-fg-muted transition hover:bg-raised hover:text-fg-soft disabled:cursor-not-allowed disabled:opacity-30"
          >
            <SendHorizontal size={16} />
          </button>
        </div>
      )}
      {item.answered && <p className="mt-2 text-xs text-fg-muted">已提交，等 AI 说完、问题都选完后一起交给 Agent；可以改了再提交</p>}
      {error && <p role="alert" className="mt-1.5 text-xs text-danger">{error}</p>}
    </div>
  )
}

/**
 * 回合里答完的问题（Agent 原地等着，答案直接作为工具结果交回，回合没断）留在回合卡里它问的位置，只占一行：题干 → 回答。
 * 待回答的问题不在流里，画在输入框上方的问题条里（QuestionStrip）
 */
export function QuestionRecord({ item }: { item: AppChatQuestionItem }) {
  const { title, answer } = questionRecordParts(item)
  return (
    <div className="flex items-center gap-2 text-xs text-fg-muted" title={`${item.text}\n→ ${answer}`}>
      <MessageCircleQuestion size={13} className="shrink-0 text-fg-faint" />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      <span className="shrink-0 text-fg-faint">→</span>
      <span className="max-w-[45%] shrink-0 truncate text-fg-2">{answer}</span>
    </div>
  )
}

/**
 * 晚到的答案（问这些题的那一轮结束后才答完）是作为一条新消息交给 Agent 的：同一轮的几道题画成同一个靠右的气泡，
 * 和用户消息一个样式：每道题题干在上、回答在下，都完整换行显示，题与题之间空一行；下面有时间和复制按钮，
 * 带 data-user-item，顶部浮条会把它当作我发的一条消息（见 StickyUserMessage）。
 * 每道题自己套一个定位锚点（和列表里别的记录同一种），搜索定位仍能找到组里的每一道
 */
export function QuestionRecordBubble({ items }: { items: AppChatQuestionItem[] }) {
  const records = items.map((item) => ({ id: item.id, ...questionRecordParts(item) }))
  const copyText = records.map((r) => `${r.title}\n${r.answer}`).join("\n\n")
  return (
    <div data-user-item={items[0].id} className="flex flex-col items-end gap-1.5">
      <div data-user-flash className="flex min-w-0 max-w-[85%] flex-col gap-4 rounded-2xl rounded-tr-sm bg-raised px-3.5 py-2 text-xs">
        {records.map((r) => (
          <div key={r.id} data-item-id={r.id} className="flex flex-col">
            <div className="rounded">
              <div className="flex items-start gap-2 text-fg-2">
                <MessageCircleQuestion size={13} className="mt-[1.5px] shrink-0 text-fg-muted" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{r.title}</span>
              </div>
              <div className="flex items-start gap-2 text-fg">
                <MessageCircleReply size={13} className="mt-[1.5px] shrink-0 text-fg-muted" />
                <p className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{r.answer}</p>
              </div>
            </div>
          </div>
        ))}
      </div>
      <div className="flex items-center gap-2 text-[11px] text-fg-faint">
        <MessageTime ts={items[0].ts} />
        <CopyButton text={copyText} />
      </div>
    </div>
  )
}

export function FileCard({ item }: { item: AppChatFileItem }) {
  const [error, setError] = useState("")
  const preview = usePreview()
  const run = async (fn: () => Promise<{ ok: boolean; error?: string }>) => {
    const r = await fn()
    setError(r.ok ? "" : (r.error ?? "操作失败"))
  }
  const canPreview = preview.available && isPreviewable(previewTypeOf(item.path).kind)
  const dir = parentPath(item.path)
  return (
    <div className="rounded-lg border border-line bg-surface/60 px-3 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <FileText size={20} className="shrink-0 text-accent" />
        <div className="min-w-[9rem] flex-1">
          <p className="truncate text-sm text-fg-soft" title={item.name}>{item.name}</p>
          <p className="truncate text-[11px] text-fg-faint" title={item.path}>{item.path}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canPreview && (
            <button type="button" onClick={() => preview.openFile({ path: item.path, name: item.name })} className="shrink-0 rounded border border-focus/60 px-2.5 py-1 text-xs text-accent-soft transition hover:bg-primary/10">预览</button>
          )}
          {(!canPreview || canOpenWithDefaultApp(item.path)) && (
            <button type="button" onClick={() => void run(() => window.electronAPI.appChatOpenFile(item.path))} className="shrink-0 rounded border border-line px-2.5 py-1 text-xs text-fg-2 transition hover:border-focus hover:text-accent-soft">打开</button>
          )}
          {preview.available && dir && (
            <button type="button" onClick={() => preview.openDir({ path: dir })} className="flex shrink-0 items-center gap-1 rounded border border-line px-2.5 py-1 text-xs text-fg-2 transition hover:border-focus hover:text-accent-soft"><FolderSearch size={12} />预览所在文件夹</button>
          )}
          <button type="button" onClick={() => void run(() => window.electronAPI.appChatShowInFolder(item.path))} className="flex shrink-0 items-center gap-1 rounded border border-line px-2.5 py-1 text-xs text-fg-2 transition hover:border-focus hover:text-accent-soft"><FolderOpen size={12} />所在位置</button>
        </div>
      </div>
      {error && <p className="mt-1.5 text-xs text-danger">{error}</p>}
    </div>
  )
}

/**
 * 指令回执 / 系统提示：居中提示条；带 cmd 的按钮等同于发送该指令，按 section 分组。
 * 有 detail 时标题下面给「展开全文」；reveal 变了（搜索刚定位到这条）就自动展开，免得命中藏在折叠里。
 */
export function NoticePill({ item, onCommand, reveal }: { item: AppChatNoticeItem; onCommand: (cmd: string) => void; reveal?: number }) {
  const [open, setOpen] = useState(false)
  useEffect(() => { if (reveal !== undefined) setOpen(true) }, [reveal])
  const groups: { section: string; buttons: NonNullable<AppChatNoticeItem["buttons"]> }[] = []
  for (const b of item.buttons ?? []) {
    const section = b.section ?? ""
    const g = groups.find((x) => x.section === section)
    if (g) g.buttons.push(b)
    else groups.push({ section, buttons: [b] })
  }
  return (
    <div className="max-w-[90%] self-center rounded-lg bg-raised/60 px-3.5 py-2 text-left text-xs text-fg-3">
      {item.text && <p className="whitespace-pre-wrap leading-relaxed">{item.text}</p>}
      {item.detail && (
        <>
          <button type="button" onClick={() => setOpen((v) => !v)} className="mt-1 block text-fg-faint transition hover:text-fg-2">{open ? "收起" : "展开全文"}</button>
          {open && <p className="mt-2 whitespace-pre-wrap break-words border-t border-line-subtle pt-2 leading-relaxed">{item.detail}</p>}
        </>
      )}
      {groups.map((g) => (
        <div key={g.section} className="mt-2 flex flex-wrap items-center justify-start gap-1.5">
          {g.section && <span className="text-fg-faint">{g.section}</span>}
          {g.buttons.map((b) => (
            <button key={b.cmd} type="button" onClick={() => onCommand(b.cmd)} className="rounded-md border border-line px-2 py-0.5 text-fg-2 transition hover:border-focus hover:text-accent-soft">{b.label}</button>
          ))}
        </div>
      ))}
    </div>
  )
}
