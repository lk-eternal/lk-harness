import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react"
import { ArrowDown, Loader2, MessageCircle } from "lucide-react"
import { isUndeliveredQuestion, streamEntries, type AppChatItem } from "../../../shared/app-chat-types"
import { useKeepScrollOnPrepend } from "../../hooks/useKeepScrollOnPrepend"
import { useStickToBottom } from "../../hooks/useStickToBottom"
import AssistantTurn from "./AssistantTurn"
import { popupMenu } from "../../popup-menu"
import ChatSearch from "./ChatSearch"
import { FileCard, LocalImage, NoticePill, QuestionRecord, QuestionRecordBubble, UserBubble } from "./ItemViews"
import { itemBlocks, scrollToItem } from "./item-jump"
import Markdown from "./Markdown"
import { buildMessageMenu, itemCopyText } from "./message-menu"
import { entryElement, httpLinkAt, isEditableTarget, selectionAt } from "./message-menu-dom"
import StickyUserMessage from "./StickyUserMessage"

interface Props {
  items: AppChatItem[]
  loading: boolean
  /** 已加载的最早一条之前还有更早的记录：列表顶部给「加载更早的消息」 */
  hasMore: boolean
  loadingEarlier: boolean
  onLoadEarlier: () => void
  /** AI 正在工作；最后一条是用户消息时补一个"正在处理"占位，覆盖流式卡出现前的空窗 */
  busy: boolean
  /** 当前会话的 key；给回合页脚「结束保活」钮用，没传就不画钮 */
  sessionKey?: string
  /** 会话的目录名；临时会话没有指定目录，为空 */
  workspaceName?: string
  /** 项目会话的项目名；有值时空白页讲项目，不讲目录 */
  projectName?: string
  onCommand: (cmd: string) => void
  /** 删除/重新回答已投递的消息（截断语义在上层处理）；没传或会话忙时不给按钮与菜单项 */
  onItemDelete?: (item: AppChatItem) => void
  onItemRegen?: (item: AppChatItem) => void
  /** 搜索：open 时在顶部显示搜索条；点命中时，还没加载的旧记录由 onLoadUntil 先加载进来 */
  search?: {
    open: boolean
    focusTick: number
    /** 从右键菜单「在本会话中搜索」打开时带进来的搜索词；Ctrl+F 打开没有 */
    prefill?: string
    sessionKey: string
    onClose: () => void
    onLoadUntil: (itemId: string) => Promise<boolean>
    /** 右键菜单「在本会话中搜索」：打开（或重新聚焦）搜索条并填上这个词 */
    onSearchText: (text: string) => void
  }
}

interface ItemActions {
  onDelete: (item: AppChatItem) => void
  onRegen: (item: AppChatItem) => void
}

/** reveal：搜索刚定位到这条记录的时刻；折叠着的提示条据此自动展开；renderInline：画回合卡里引用的记录 */
function renderItem(it: AppChatItem, onCommand: Props["onCommand"], renderInline: (itemId: string) => ReactNode, reveal?: number, sessionKey?: string, itemActions?: ItemActions): ReactNode {
  switch (it.kind) {
    case "user": return <UserBubble item={it} onDelete={itemActions ? () => itemActions.onDelete(it) : undefined} />
    case "assistant": return <AssistantTurn item={it} renderInline={renderInline} onEndStandby={sessionKey ? () => void window.electronAPI?.endStandby(sessionKey) : undefined} onRegen={itemActions ? () => itemActions.onRegen(it) : undefined} onDelete={itemActions ? () => itemActions.onDelete(it) : undefined} />
    case "text": return <Markdown text={it.text} />
    case "question": return <QuestionRecord item={it} />
    case "image": return <LocalImage path={it.path} className="max-h-72 max-w-sm self-start" />
    case "file": return <FileCard item={it} />
    case "notice": return <NoticePill item={it} onCommand={onCommand} reveal={reveal} />
    default: {
      // 新增消息类型漏渲染时在这里编译报错，而不是悄悄丢消息
      const unhandled: never = it
      return unhandled
    }
  }
}

function EmptyChat({ workspaceName, projectName }: { workspaceName?: string; projectName?: string }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-2.5 pb-10 text-center">
      <div className="mb-1 flex h-12 w-12 items-center justify-center rounded-[14px] bg-raised text-fg-3"><MessageCircle size={24} /></div>
      {projectName ? (
        <>
          <p className="text-[17px] font-semibold text-fg">开始这个项目</p>
          <p className="max-w-[380px] text-[13px] leading-[1.75] text-fg-muted">
            这个项目的步骤和信息在输入框上方的项目栏里；也可以直接在下面说说你的想法。
          </p>
        </>
      ) : (
        <>
          <p className="text-[17px] font-semibold text-fg">开始一段新对话</p>
          <p className="max-w-[380px] text-[13px] leading-[1.75] text-fg-muted">
            {workspaceName
              ? `在「${workspaceName}」目录里运行，可以直接让 Agent 处理这个目录的内容。`
              : <>没有指定目录，会在临时目录里运行，适合日常问答。<br />要处理某个项目，用输入框下方的目录选择切过去。</>}
          </p>
        </>
      )}
    </div>
  )
}

export default function ChatItemList({ items, loading, hasMore, loadingEarlier, onLoadEarlier, busy, sessionKey, workspaceName, projectName, onCommand, onItemDelete, onItemRegen, search }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const { sentinelRef, atBottom, stickRef, scrollToBottom } = useStickToBottom(scrollRef, [items])
  const waiting = busy && items.length > 0 && items[items.length - 1].kind === "user"

  // 内容长高时贴着底部的要跟着滚：回合里的文字逐字显示、图片加载出来，都不经过 items 变化，
  // 只靠 items 触发的话，哨兵被顶出视口会被当成用户上翻，贴底就此丢了。贴底在绘制前做完，哨兵不会闪出视口
  useEffect(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content || typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(() => {
      if (stickRef.current) scroll.scrollTop = scroll.scrollHeight
    })
    observer.observe(content)
    return () => observer.disconnect()
  }, [stickRef])

  // 往前加载一页是把记录插在顶部，要保住用户正在看的位置
  const keepScroll = useKeepScrollOnPrepend(scrollRef, items)
  const loadEarlier = () => {
    keepScroll()
    onLoadEarlier()
  }

  /** 搜索定位到一条旧记录、它还没加载时：加载进来之后，等它渲染出来再滚过去 */
  const pendingLocateRef = useRef<string | null>(null)
  /** 把记录滚到视野里并闪一下；它还没渲染出来（没加载）返回 false */
  const jumpTo = useCallback((id: string): boolean => {
    const scroll = scrollRef.current
    const el = scroll?.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`)
    if (!scroll || !el) return false
    scrollToItem(scroll, el)
    return true
  }, [])
  // 声明在 useKeepScrollOnPrepend 之后：同一次提交里先保住原来的位置，再滚到目标
  useLayoutEffect(() => {
    const id = pendingLocateRef.current
    if (id && jumpTo(id)) pendingLocateRef.current = null
  }, [items, jumpTo])

  const [revealed, setRevealed] = useState<{ id: string; at: number } | null>(null)
  const locate = async (id: string): Promise<boolean> => {
    // 贴底跟随先松手，否则流式输出会把滚动拽回底部
    stickRef.current = false
    setRevealed({ id, at: Date.now() })
    pendingLocateRef.current = null
    if (jumpTo(id)) return true
    if (!search) return false
    pendingLocateRef.current = id
    keepScroll()
    const loaded = await search.onLoadUntil(id)
    if (!loaded) pendingLocateRef.current = null
    return loaded
  }

  // 被回合卡引用的记录（Agent 在回合中发的问题、图片、文件）显示在卡里它发的那个位置，不在列表里单独出现；
  // 待回答的问题画在输入框上方的问题条里，流里（列表和回合卡里）都不画，答完才留一行记录
  const itemById = useMemo(() => new Map(items.map((it) => [it.id, it] as const)), [items])
  const revealAt = (id: string) => (revealed?.id === id ? revealed.at : undefined)
  // 删除/重新回答：会话忙时整组不给（在跑的回合会被截断卷进去）；按钮与菜单共用这一道闸
  const itemActions: ItemActions | undefined = !busy && (onItemDelete || onItemRegen)
    ? { onDelete: (item) => onItemDelete?.(item), onRegen: (item) => onItemRegen?.(item) }
    : undefined
  const lastFinishedAssistantId = useMemo(
    () => [...items].reverse().find((i) => i.kind === "assistant" && i.finished)?.id,
    [items],
  )
  const itemActionOf = (item: AppChatItem) => {
    if (item.kind === "user" && !item.queued) return { id: item.id, canRegen: false }
    if (item.kind === "assistant" && item.finished) {
      return { id: item.id, canRegen: true, ...(item.id === lastFinishedAssistantId ? {} : { regenLabel: "从这里重新回答" }) }
    }
    return undefined
  }
  const renderInline = (id: string): ReactNode => {
    const it = itemById.get(id)
    // 同样套定位锚点：搜索命中这条记录时，滚到卡里的那一块
    return it && !isUndeliveredQuestion(it) && <div data-item-id={id} className="flex flex-col">{renderItem(it, onCommand, renderInline, revealAt(id), sessionKey, itemActions)}</div>
  }

  /**
   * 右键：选中了文字 → 复制 / 在本会话中搜索；点在链接上 → 打开 / 复制地址；消息有文字 → 复制整条消息；
   * 这条是已投递的用户消息/已完成的 AI 回复 → 重新回答（仅 AI 回复）、删除这条消息。
   * 图片自己有菜单（它先 preventDefault，这里就不再弹）；输入框和什么都没有的地方交给原生菜单
   */
  const openContextMenu = (e: MouseEvent<HTMLElement>) => {
    const target = e.target
    if (e.defaultPrevented || !(target instanceof Element) || isEditableTarget(target)) return
    const entry = entryElement(target)
    const item = itemById.get(entry?.getAttribute("data-item-id") ?? "")
    const itemAction = item && itemActions ? itemActionOf(item) : undefined
    const menuItems = buildMessageMenu(
      { selection: selectionAt(target), linkUrl: httpLinkAt(target), messageText: item ? itemCopyText(item) : "", ...(itemAction ? { itemAction } : {}) },
      // 链接交给主进程的「新窗口」处理：和点链接一样走系统浏览器
      {
        searchText: search?.onSearchText,
        openLink: (url) => { window.open(url, "_blank", "noopener,noreferrer") },
        deleteItem: (itemId) => { const it = itemById.get(itemId); if (it) onItemDelete?.(it) },
        regenItem: (itemId) => { const it = itemById.get(itemId); if (it) onItemRegen?.(it) },
      },
    )
    if (menuItems.length === 0) return
    e.preventDefault()
    void popupMenu(menuItems, entry ? itemBlocks(entry) : [])
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={scrollRef} className="h-full overflow-y-auto px-6 py-4">
        <div ref={contentRef} onContextMenu={openContextMenu} className="mx-auto flex min-h-full max-w-3xl flex-col gap-4">
          {loading && items.length === 0 && <p className="text-center text-xs text-fg-faint">加载中…</p>}
          {!loading && items.length === 0 && <EmptyChat workspaceName={workspaceName} projectName={projectName} />}
          {hasMore && items.length > 0 && (
            <button
              type="button"
              onClick={loadEarlier}
              disabled={loadingEarlier}
              className="flex items-center gap-1.5 self-center rounded-full border border-line-subtle px-3 py-1 text-xs text-fg-muted transition hover:border-line hover:text-fg-2 disabled:opacity-60"
            >
              {loadingEarlier && <Loader2 size={12} className="animate-spin" />}
              {loadingEarlier ? "加载中…" : "加载更早的消息"}
            </button>
          )}
          {/* 每条记录套一个定位锚点（搜索定位靠它找）；flex-col 让里面的 self-end / max-w 百分比和直接放在列里时一致 */}
          {streamEntries(items).map((entry) => (
            entry.kind === "questions"
              ? <QuestionRecordBubble key={entry.items[0].id} items={entry.items} />
              : <div key={entry.item.id} data-item-id={entry.item.id} className="flex flex-col">{renderItem(entry.item, onCommand, renderInline, revealAt(entry.item.id), sessionKey, itemActions)}</div>
          ))}
          {waiting && <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 size={12} className="animate-spin" />Agent 正在处理…</div>}
          <div ref={sentinelRef} />
        </div>
      </div>
      <StickyUserMessage scrollRef={scrollRef} items={items} onBeforeJump={() => { stickRef.current = false }} suppressed={search?.open} />
      {search?.open && <ChatSearch sessionKey={search.sessionKey} focusTick={search.focusTick} prefill={search.prefill} onLocate={locate} onClose={search.onClose} />}
      {!atBottom && (
        <button
          type="button"
          onClick={scrollToBottom}
          title="回到底部"
          className="absolute bottom-3 right-6 rounded-full border border-line bg-surface p-2 text-fg-2 shadow-lg transition hover:bg-raised"
        ><ArrowDown size={14} /></button>
      )}
    </div>
  )
}
