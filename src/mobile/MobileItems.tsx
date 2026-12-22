import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react"
import { ArrowDown, Download, Eye, FileText, ImageOff, Loader2, Sparkles, Terminal, Trash2 } from "lucide-react"
import { isUndeliveredQuestion, streamEntries, type AppChatFileItem, type AppChatItem, type AppChatUserItem } from "../shared/app-chat-types"
import { previewTypeOf } from "../shared/preview-kinds"
import AssistantTurn from "../renderer/components/chat/AssistantTurn"
import { ImageLightbox } from "../renderer/components/chat/ImageLightbox"
import StickyUserMessage from "../renderer/components/chat/StickyUserMessage"
import { useKeepScrollOnPrepend } from "../renderer/hooks/useKeepScrollOnPrepend"
import { MessageTime, NoticePill, QuestionRecord, QuestionRecordBubble } from "../renderer/components/chat/ItemViews"
import Markdown, { CopyButton } from "../renderer/components/chat/Markdown"
import { usePreview } from "../renderer/components/preview/PreviewContext"
import { fetchMobileImageDataUrl, peekMobileImageDataUrl, requestMobileFileDownloadUrl, watchMobileImageDataUrl } from "./api"
import { useBackToClose } from "./back-stack"
import { followBottomAfterScroll } from "./follow-bottom"
import { MobilePreviewProvider } from "./MobilePreview"
import { useFileDownload } from "./use-file-download"

/** 气泡缩略图宽度：盖住最大的一路显示（AI 图最高 288px 的框），高密度屏也够清楚 */
const MOBILE_THUMB_WIDTH = 640

/** compact：小缩略图（暂存区那种），失败占位只留图标，字放不下 */
export function MobileRemoteImage({
  baseUrl,
  token,
  sessionKey,
  path,
  className = "h-24 w-24",
  compact = false,
}: {
  baseUrl: string
  token: string
  sessionKey: string
  path: string
  className?: string
  compact?: boolean
}) {
  // 气泡只用缩略图（原图几 MB 走移动网络先转很久圈）；点开查看器才取原图
  const [url, setUrl] = useState<string | null>(() => peekMobileImageDataUrl(baseUrl, path) ?? peekMobileImageDataUrl(baseUrl, path, MOBILE_THUMB_WIDTH) ?? null)
  const [fullUrl, setFullUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [zoom, setZoom] = useState(false)
  useBackToClose(zoom, () => setZoom(false))

  useEffect(() => {
    let cancelled = false
    setFailed(false)
    // 刚发出去的图手机上本来就有，发送成功后会登记进缓存：比下载先到就直接用，下载的结果不再覆盖它
    const stopWatching = watchMobileImageDataUrl(baseUrl, path, (dataUrl) => {
      cancelled = true
      setFailed(false)
      setUrl(dataUrl)
    })
    void fetchMobileImageDataUrl(baseUrl, token, path, sessionKey, { maxWidth: MOBILE_THUMB_WIDTH }).then((dataUrl) => {
      if (cancelled) return
      if (!dataUrl) {
        setFailed(true)
        return
      }
      setUrl(dataUrl)
    })
    return () => {
      cancelled = true
      stopWatching()
    }
  }, [baseUrl, token, path, sessionKey])

  // 查看器要原图：打开时再取（刚发出去的图在缓存里有原图，命中即返回）
  useEffect(() => {
    if (!zoom) return
    let cancelled = false
    void fetchMobileImageDataUrl(baseUrl, token, path, sessionKey).then((dataUrl) => {
      if (!cancelled && dataUrl) setFullUrl(dataUrl)
    })
    return () => { cancelled = true }
  }, [zoom, baseUrl, token, path, sessionKey])

  if (failed) {
    return (
      <div className={`flex items-center justify-center gap-1 rounded-lg bg-raised text-xs text-fg-muted ${className}`}>
        <ImageOff size={14} />{!compact && "图片不可用"}
      </div>
    )
  }
  if (!url) {
    return (
      <div className={`flex items-center justify-center rounded-lg bg-raised ${className}`}>
        <Loader2 size={14} className="animate-spin text-fg-muted" />
      </div>
    )
  }

  return (
    <>
      <img
        src={url}
        alt=""
        onClick={() => setZoom(true)}
        className={`cursor-zoom-in rounded-xl border border-line-subtle object-cover ${className}`}
      />
      {zoom && <ImageLightbox src={fullUrl ?? url} onClose={() => setZoom(false)} />}
    </>
  )
}

function MobileUserBubble({
  item,
  baseUrl,
  token,
  sessionKey,
  onDelete,
}: {
  item: AppChatUserItem
  baseUrl: string
  token: string
  sessionKey: string
  onDelete?: () => void
}) {
  return (
    <div data-user-item={item.id} className="flex max-w-[86%] flex-col items-end gap-1.5 self-end">
      {item.images && item.images.length > 0 && (
        <div data-user-flash className="flex flex-wrap justify-end gap-1.5 rounded-xl">
          {item.images.map((p) => (
            <MobileRemoteImage
              key={p}
              baseUrl={baseUrl}
              token={token}
              sessionKey={sessionKey}
              path={p}
              className="h-24 w-24"
            />
          ))}
        </div>
      )}
      {item.text && (
        <div data-user-flash className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-2xl rounded-tr-sm bg-raised px-3.5 py-2 text-[14px] leading-relaxed text-fg shadow-sm">
          {item.text}
        </div>
      )}
      <div className="flex items-center gap-2 text-[11px] text-fg-faint">
        <MessageTime ts={item.ts} />
        {item.text && <CopyButton text={item.text} />}
        {onDelete && (
          <button type="button" title="删除这条消息及之后的内容" aria-label="删除这条消息" onClick={onDelete} className="-m-1 p-1.5 text-fg-faint transition hover:text-danger">
            <Trash2 size={14} />
          </button>
        )}
      </div>
    </div>
  )
}

function MobileFileCard({
  item,
  baseUrl,
  token,
  sessionKey,
}: {
  item: AppChatFileItem
  baseUrl: string
  token: string
  sessionKey: string
}) {
  const { downloading, error, start } = useFileDownload()
  const preview = usePreview()
  // 手机上 PDF 显示不了（Android WebView 不能内嵌 PDF），不给预览按钮，直接下载
  const kind = previewTypeOf(item.name).kind
  const canPreview = preview.available && kind !== "unsupported" && kind !== "pdf"

  return (
    <div className="rounded-xl border border-line bg-surface/70 px-3.5 py-2.5">
      <div className="flex items-center gap-3">
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-primary/15 text-accent">
          <FileText size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium text-fg-soft" title={item.name}>{item.name}</p>
          <p className="truncate text-[11px] text-fg-faint" title={item.path}>{item.path}</p>
        </div>
        {canPreview && (
          <button
            type="button"
            onClick={() => preview.openFile({ path: item.path, name: item.name })}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-primary px-2.5 py-1.5 text-xs font-medium text-on-primary transition active:scale-95"
          >
            <Eye size={13} />预览
          </button>
        )}
        <button
          type="button"
          disabled={downloading}
          onClick={() => void start(() => requestMobileFileDownloadUrl(baseUrl, token, item.path, sessionKey), item.name)}
          className={`inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition active:scale-95 disabled:opacity-60 ${
            canPreview ? "border border-line text-fg-2" : "bg-primary text-on-primary"
          }`}
        >
          {downloading ? <Loader2 size={13} className="animate-spin" /> : <Download size={13} />}下载
        </button>
      </div>
      {error && <p className="mt-1.5 text-[11px] text-warning">{error}</p>}
    </div>
  )
}

/** 消息列表外面套一层文件预览：消息里的文件卡、文字里的路径都经它打开全屏预览页 */
export default function MobileItemList(props: ComponentProps<typeof MobileItemListBody>) {
  return (
    <MobilePreviewProvider baseUrl={props.baseUrl} token={props.token} sessionKey={props.sessionKey}>
      <MobileItemListBody {...props} />
    </MobilePreviewProvider>
  )
}

function MobileItemListBody({
  items,
  loading,
  busy,
  hasMore,
  loadingEarlier,
  onLoadEarlier,
  workspaceName,
  projectName,
  sessionKey,
  baseUrl,
  token,
  onCommand,
  onItemDelete,
  onItemRegen,
  onEndStandby,
}: {
  items: AppChatItem[]
  loading: boolean
  /** 已加载的最早一条之前还有更早的记录：列表顶部给「加载更早的消息」 */
  hasMore: boolean
  loadingEarlier: boolean
  onLoadEarlier: () => void
  busy: boolean
  workspaceName?: string
  /** 项目会话的项目名；有值时空白页讲项目，不讲目录和 git */
  projectName?: string
  sessionKey: string
  baseUrl: string
  token: string
  onCommand: (cmd: string) => void
  /** 删除/重新回答已投递的消息；没传或会话忙时不给按钮 */
  onItemDelete?: (item: AppChatItem) => void
  onItemRegen?: (item: AppChatItem) => void
  /** 结束连续对话（回合卡「连续对话中」旁的小方块） */
  onEndStandby: () => void
}) {
  const containerRef = useRef<HTMLDivElement>(null)
  const stickRef = useRef(true)
  /** 上一次滚动停在哪，用来判断这次是往上还是往下滚 */
  const lastTopRef = useRef(0)
  const [showScrollBottom, setShowScrollBottom] = useState(false)

  const scrollToBottom = (smooth = false) => {
    const el = containerRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" })
    stickRef.current = true
    setShowScrollBottom(false)
  }

  const onScroll = () => {
    const el = containerRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = dist < 72
    stickRef.current = followBottomAfterScroll(stickRef.current, el.scrollTop < lastTopRef.current, nearBottom)
    lastTopRef.current = el.scrollTop
    setShowScrollBottom(!nearBottom && items.length > 0)
  }

  // 往前加载一页是把记录插在顶部，要保住用户正在看的位置
  const keepScroll = useKeepScrollOnPrepend(containerRef, items)
  const loadEarlier = () => {
    keepScroll()
    onLoadEarlier()
  }

  useEffect(() => {
    if (stickRef.current) {
      scrollToBottom(false)
    }
  }, [items])

  // 输入法弹出/收起会让列表变矮/变高，但不会触发滚动：贴着底部的时候要保持贴底，
  // 不然列表底部最新的几条会被挤到看不见的地方（输入框被顶上来之后，键盘有多高就丢多高）
  const listMounted = !(loading && items.length === 0)
  useEffect(() => {
    const el = containerRef.current
    if (!listMounted || !el || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      if (stickRef.current) el.scrollTo({ top: el.scrollHeight })
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [listMounted])

  // 内容长高时贴着底部的要跟着滚：回合里的文字逐字显示、图片加载出来，都不经过 items 变化，也不触发滚动事件
  const contentRef = useRef<HTMLDivElement>(null)
  const hasItems = items.length > 0
  useEffect(() => {
    const el = containerRef.current
    const content = contentRef.current
    if (!el || !content || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      if (stickRef.current) el.scrollTo({ top: el.scrollHeight })
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [listMounted, hasItems])

  if (loading && items.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-xs text-fg-muted">
        <Loader2 size={15} className="animate-spin text-accent" />加载对话记录…
      </div>
    )
  }

  const hasLiveTurn = items.some((it) => it.kind === "assistant" && !it.finished)

  // 被回合卡引用的记录（Agent 在回合中发的问题、图片、文件）显示在卡里它发的那个位置，不在列表里单独出现；
  // 待回答的问题画在输入框上方的问题条里，流里（列表和回合卡里）都不画，答完才留一行记录
  // 删除/重新回答：和电脑端同一道闸——忙或有活回合时整组不给
  const itemActions = !busy && !hasLiveTurn && (onItemDelete || onItemRegen)
    ? { onDelete: (item: AppChatItem) => onItemDelete?.(item), onRegen: (item: AppChatItem) => onItemRegen?.(item) }
    : undefined
  const itemById = new Map(items.map((it) => [it.id, it] as const))
  const renderInline = (id: string): ReactNode => {
    const it = itemById.get(id)
    return it && !isUndeliveredQuestion(it) && renderItem(it)
  }
  const renderItem = (item: AppChatItem): ReactNode => {
    switch (item.kind) {
      case "user":
        return (
          <MobileUserBubble
            key={item.id}
            item={item}
            baseUrl={baseUrl}
            token={token}
            sessionKey={sessionKey}
            onDelete={itemActions ? () => itemActions.onDelete(item) : undefined}
          />
        )
      case "assistant":
        return (
          <AssistantTurn
            key={item.id}
            item={item}
            renderInline={renderInline}
            onEndStandby={onEndStandby}
            onRegen={itemActions ? () => itemActions.onRegen(item) : undefined}
            onDelete={itemActions ? () => itemActions.onDelete(item) : undefined}
          />
        )
      case "text":
        return <Markdown key={item.id} text={item.text} />
      case "question":
        return <QuestionRecord key={item.id} item={item} />
      case "image":
        return (
          <MobileRemoteImage
            key={item.id}
            baseUrl={baseUrl}
            token={token}
            sessionKey={sessionKey}
            path={item.path}
            className="max-h-72 min-h-24 min-w-24 max-w-full self-start"
          />
        )
      case "file":
        return (
          <MobileFileCard
            key={item.id}
            item={item}
            baseUrl={baseUrl}
            token={token}
            sessionKey={sessionKey}
          />
        )
      case "notice":
        return <NoticePill key={item.id} item={item} onCommand={onCommand} />
      default: {
        // 新增消息类型漏渲染时在这里编译报错，而不是在手机上悄悄丢消息
        const unhandled: never = item
        return unhandled
      }
    }
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={containerRef}
        onScroll={onScroll}
        className="flex-1 overflow-y-auto px-3.5 py-3 select-text"
      >
        {items.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-4 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-line bg-surface text-accent shadow-sm">
              <Sparkles size={22} />
            </div>
            {projectName ? (
              <>
                <p className="text-sm font-medium text-fg-2">开始这个项目</p>
                <p className="mt-1 max-w-[300px] text-xs leading-relaxed text-fg-muted">
                  这个项目的快捷操作和信息在输入框上方的项目栏里；也可以直接在下面说说你的想法。
                </p>
              </>
            ) : (
              <>
                <p className="text-sm font-medium text-fg-2">
                  {workspaceName ? `在 ${workspaceName} 中开始对话` : "开始新对话"}
                </p>
                <p className="mt-1 text-xs text-fg-muted">
                  与电脑端实时同步 · 支持代码读写、工具调用与图片上传
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  {["查看 git status 与最近提交", "运行项目类型检查", "/help"].map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => onCommand(q)}
                      className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1.5 text-xs text-fg-3 transition active:scale-95"
                    >
                      <Terminal size={12} className="text-accent" />
                      {q}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        ) : (
          <div ref={contentRef} className="mx-auto flex max-w-2xl flex-col gap-4 pb-2">
            {hasMore && (
              <button
                type="button"
                onClick={loadEarlier}
                disabled={loadingEarlier}
                className="flex items-center gap-1.5 self-center rounded-full border border-line-subtle px-3 py-1.5 text-xs text-fg-muted transition active:bg-raised disabled:opacity-60"
              >
                {loadingEarlier && <Loader2 size={12} className="animate-spin" />}
                {loadingEarlier ? "加载中…" : "加载更早的消息"}
              </button>
            )}
            {streamEntries(items).map((entry) => (
              entry.kind === "questions"
                ? <QuestionRecordBubble key={entry.items[0].id} items={entry.items} />
                : renderItem(entry.item)
            ))}
            {busy && !hasLiveTurn && (
              <div className="flex items-center gap-2 text-xs text-fg-muted">
                <Loader2 size={13} className="animate-spin text-accent" />Agent 正在思考…
              </div>
            )}
          </div>
        )}
      </div>

      <StickyUserMessage scrollRef={containerRef} items={items} onBeforeJump={() => { stickRef.current = false }} />

      {showScrollBottom && (
        <button
          type="button"
          onClick={() => scrollToBottom(true)}
          className="absolute bottom-3 right-4 z-10 inline-flex items-center gap-1 rounded-full border border-line bg-surface/95 px-3 py-1.5 text-xs font-medium text-fg-2 shadow-lg backdrop-blur transition active:scale-95"
        >
          <ArrowDown size={13} className="text-accent" />回到底部
        </button>
      )}
    </div>
  )
}
