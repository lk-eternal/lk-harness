import { Fragment, useState, type ReactNode } from "react"
import { Brain, Check, ChevronDown, ChevronRight, Circle, Layers, Loader2, RotateCcw, Square, Trash2, Wrench, XCircle } from "lucide-react"
import { assistantReplyText, type AppChatAssistantItem, type AppChatSegment, type AppChatTool } from "../../../shared/app-chat-types"
import { buildTurnFooter, type TurnFooterPart, type TurnFooterStatus } from "../../../shared/turn-footer"
import { formatFoldCounts } from "../../../shared/turn-fold"
import { MessageTime } from "./ItemViews"
import Markdown, { CopyButton } from "./Markdown"
import { PathText } from "./PathLink"
import { layoutTurn, summarizeFold, summarizeGroup, type FoldSegment, type GroupSummary, type ProcessSegment, type TurnBlock } from "./segment-groups"
import { useTypedItem } from "./useTypedItem"

function fmtMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`
}

/** 折叠头：点击切换；未手动切换时由 auto 决定（回合进行中的最新块展开、其余折叠） */
function useAutoOpen(auto: boolean): [boolean, () => void] {
  const [manual, setManual] = useState<boolean | null>(null)
  const open = manual ?? auto
  return [open, () => setManual(!open)]
}

function lastIndexOfType(segments: AppChatSegment[], type: AppChatSegment["type"]): number {
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i].type === type) return i
  }
  return -1
}

/** live：正在生成中（转圈、“思考中…”）；expanded：默认展开 */
function ThinkingBlock({ text, ms, live, expanded }: { text: string; ms?: number; live: boolean; expanded: boolean }) {
  const [open, toggle] = useAutoOpen(expanded)
  return (
    <div>
      <button type="button" onClick={toggle} className="flex items-center gap-1.5 text-xs text-fg-muted transition hover:text-fg-2">
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {live ? <Loader2 size={12} className="animate-spin" /> : <Brain size={12} />}
        <span>{live ? "思考中…" : `思考${ms != null ? ` ${fmtMs(ms)}` : ""}`}</span>
      </button>
      {open && (
        <p className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap border-l-2 border-line-subtle pl-3 text-xs leading-relaxed text-fg-muted">{text}</p>
      )}
    </div>
  )
}

function ToolIcon({ status }: { status: string }) {
  if (status === "running") return <Loader2 size={12} className="shrink-0 animate-spin text-accent" />
  if (status === "error") return <XCircle size={12} className="shrink-0 text-danger" />
  if (status === "interrupted") return <Circle size={12} className="shrink-0 text-fg-faint" />
  return <Check size={12} className="shrink-0 text-success" />
}

function ToolsBlock({ tools, live, expanded }: { tools: AppChatTool[]; live: boolean; expanded: boolean }) {
  const running = live && tools.some((t) => t.status === "running")
  const failed = tools.filter((t) => t.status === "error").length
  const [open, toggle] = useAutoOpen(expanded)
  const names = [...new Set(tools.map((t) => t.name))]
  return (
    <div>
      <button type="button" onClick={toggle} className="flex w-full items-center gap-1.5 text-left text-xs text-fg-muted transition hover:text-fg-2">
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {running ? <Loader2 size={12} className="animate-spin" /> : <Wrench size={12} />}
        <span>工具调用 {tools.length} 项</span>
        {failed > 0 && <span className="text-danger">{failed} 失败</span>}
        {!open && <span className="min-w-0 flex-1 truncate text-fg-faint">{names.slice(0, 4).join(" · ")}{names.length > 4 ? ` +${names.length - 4}` : ""}</span>}
      </button>
      {open && (
        <ul className="mt-1 space-y-1 border-l-2 border-line-subtle pl-3">
          {tools.map((t, i) => (
            <li key={i} className="flex items-center gap-2 text-xs">
              <ToolIcon status={t.status} />
              <span className="shrink-0 font-mono text-fg-2">{t.name}</span>
              {t.summary && <span className="min-w-0 flex-1 truncate text-fg-muted" title={t.summary}><PathText key={t.status} text={t.summary} /></span>}
              {t.ms != null && <span className="ml-auto shrink-0 tabular-nums text-fg-faint">{fmtMs(t.ms)}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** 折叠时那一行的后半截：只展示最后一条具体的操作 */
function GroupTail({ summary, live }: { summary: GroupSummary; live: boolean }) {
  const tail = "min-w-0 flex-1 truncate text-fg-faint"
  if (live && summary.endsWithThinking) return <span className={tail}>思考中…</span>
  const tool = summary.lastTool
  if (!tool) return <span className={tail}>思考{summary.lastThinkingMs != null ? ` ${fmtMs(summary.lastThinkingMs)}` : ""}</span>
  // 回合已结束工具却还停在 running：是被中断了，不要一直转圈
  const status = !live && tool.status === "running" ? "interrupted" : tool.status
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <ToolIcon status={status} />
      <span className="shrink-0 font-mono text-fg-3">{tool.name}</span>
      {tool.summary && <span className="min-w-0 truncate text-fg-faint" title={tool.summary}><PathText key={status} text={tool.summary} stopClick /></span>}
    </span>
  )
}

/**
 * 连续的多个思考/工具块折成一行：折叠时只显示"思考 N · 工具 M"和最后一条操作，点开才看到每个块。
 * 回合进行中同样默认折叠，那一行会随最新动作刷新
 */
function ProcessGroup({ segs, live, renderSegment }: { segs: ProcessSegment[]; live: boolean; renderSegment: (seg: ProcessSegment, offset: number) => ReactNode }) {
  const [open, toggle] = useAutoOpen(false)
  const summary = summarizeGroup(segs)
  const counts = [
    summary.thinkings > 0 ? `思考 ${summary.thinkings}` : "",
    summary.toolCalls > 0 ? `工具 ${summary.toolCalls}` : "",
  ].filter(Boolean).join(" · ")
  return (
    <div>
      <button type="button" onClick={toggle} className="flex w-full items-center gap-1.5 text-left text-xs text-fg-muted transition hover:text-fg-2">
        {open ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
        {live ? <Loader2 size={12} className="shrink-0 animate-spin" /> : <Layers size={12} className="shrink-0" />}
        <span className="shrink-0">{counts}</span>
        {summary.failed > 0 && <span className="shrink-0 text-danger">{summary.failed} 失败</span>}
        {!open && <><span className="shrink-0 text-fg-faint">·</span><GroupTail summary={summary} live={live} /></>}
      </button>
      {open && <div className="mt-1 space-y-1 pl-4">{segs.map((seg, j) => renderSegment(seg, j))}</div>}
    </div>
  )
}

/** 回合收口后折起来的过程：最后一段回复之前的思考、工具和中间说明；点开才看到里面的内容 */
function FoldedProcess({ segs, children }: { segs: FoldSegment[]; children: ReactNode }) {
  const [open, toggle] = useAutoOpen(false)
  const summary = summarizeFold(segs)
  const counts = formatFoldCounts(summary)
  return (
    <div>
      <button type="button" onClick={toggle} className="flex w-full items-center gap-1.5 text-left text-xs text-fg-muted transition hover:text-fg-2">
        {open ? <ChevronDown size={13} className="shrink-0" /> : <ChevronRight size={13} className="shrink-0" />}
        <Layers size={12} className="shrink-0" />
        <span className="shrink-0">过程 · {counts}</span>
        {summary.failed > 0 && <span className="shrink-0 text-danger">{summary.failed} 失败</span>}
      </button>
      {open && <div className="mt-1 space-y-2 border-l-2 border-line-subtle pl-3">{children}</div>}
    </div>
  )
}

const FOOTER_STATUS_CLASS: Record<TurnFooterStatus, string> = {
  running: "text-accent",
  interrupted: "text-warning",
  standby: "text-success",
}

function FooterPart({ part, sessionKey }: { part: TurnFooterPart; sessionKey?: string }) {
  switch (part.kind) {
    case "status":
      // 连续对话中后面紧跟一颗小方块钮：点它结束保活（这一轮结束后不再等下一条，下一条消息另开请求）
      return (
        <span className={FOOTER_STATUS_CLASS[part.status]}>
          {part.text}
          {part.status === "standby" && sessionKey && (
            <button
              type="button"
              title="结束保活（点后这轮连续对话结束，下一条消息另开请求继续）"
              aria-label="结束保活"
              onClick={() => void window.electronAPI?.endStandby(sessionKey)}
              className="mb-px ml-1 inline-flex h-[18px] w-[18px] items-center justify-center rounded-full border border-line text-fg-muted transition hover:bg-raised hover:text-fg-2"
            ><Square size={8} fill="currentColor" /></button>
          )}
        </span>
      )
    case "time": return <MessageTime ts={part.ts} />
    default: return <span>{part.text}</span>
  }
}

/**
 * 回合页脚：显示哪几项、什么顺序由共享的 buildTurnFooter 定（飞书卡片页脚用的是同一个函数），这里只负责画。
 * 时间是回合完成的时刻；旧记录没存完成时间，退回显示开始时间，也就没有耗时。
 */
function TurnFooter({ item, replyText, sessionKey, onRegen, onDelete }: { item: AppChatAssistantItem; replyText: string; sessionKey?: string; onRegen?: () => void; onDelete?: () => void }) {
  const parts = buildTurnFooter({
    modelLabel: item.modelLabel,
    status: item.interrupted ? "interrupted" : item.standby ? "standby" : undefined,
    elapsedMs: item.finishedAt !== undefined ? item.finishedAt - item.ts : undefined,
    time: item.finishedAt ?? item.ts,
  })
  return (
    <div className="flex items-center gap-1.5 text-[11px] text-fg-faint">
      {parts.map((part, i) => (
        <Fragment key={part.kind}>
          {i > 0 && <span>·</span>}
          <FooterPart part={part} sessionKey={sessionKey} />
        </Fragment>
      ))}
      {replyText && <CopyButton text={replyText} className="ml-1.5" />}
      {onRegen && (
        <button type="button" title="重新回答（删掉这条回复，重新问上一条）" aria-label="重新回答" onClick={onRegen} className="ml-1 transition hover:text-fg-2">
          <RotateCcw size={12} />
        </button>
      )}
      {onDelete && (
        <button type="button" title="删除这条消息及之后的内容" aria-label="删除这条回复" onClick={onDelete} className="transition hover:text-danger">
          <Trash2 size={12} />
        </button>
      )}
    </div>
  )
}

/** 最后一段流式输出的下标：被引用进来的记录不算，它挂在后面也不该让前面还在跑的思考/工具块停止转圈 */
function lastStreamedIndex(segments: AppChatSegment[]): number {
  for (let i = segments.length - 1; i >= 0; i--) {
    if (segments[i].type !== "item") return i
  }
  return -1
}

/**
 * 只管展示：item.segments 就是要显示出来的部分；typing 为真表示文字还在逐字显示，页脚先不出。
 * renderInline：画这个回合里引用的那条记录（问题、图片、文件）；找不到记录时什么都不画
 */
export function AssistantTurnView({ item, typing, renderInline, sessionKey, onRegen, onDelete }: { item: AppChatAssistantItem; typing: boolean; renderInline: (itemId: string) => ReactNode; sessionKey?: string; onRegen?: () => void; onDelete?: () => void }) {
  // 任务清单画在输入框上方（TodoStrip），不在回合里；先滤掉，免得它把前后的思考/工具行拆开
  const segments = item.segments.filter((s) => s.type !== "todos")
  const last = lastStreamedIndex(segments)
  const lastThinking = lastIndexOfType(segments, "thinking")
  const lastTools = lastIndexOfType(segments, "tools")
  const replyText = assistantReplyText(segments)
  const renderSegment = (seg: AppChatSegment, i: number): ReactNode => {
    const live = !item.finished && i === last
    switch (seg.type) {
      case "thinking": return <ThinkingBlock key={i} text={seg.text} ms={seg.ms} live={live} expanded={!item.finished && i === lastThinking} />
      case "tools": return <ToolsBlock key={i} tools={seg.tools} live={live} expanded={!item.finished && i === lastTools} />
      case "reply": return <Markdown key={i} text={seg.text} />
      case "item": return <Fragment key={i}>{renderInline(seg.itemId)}</Fragment>
    }
  }
  const renderBlock = (block: TurnBlock): ReactNode => {
    switch (block.kind) {
      case "single": return renderSegment(block.seg, block.index)
      case "group": {
        const end = block.start + block.segs.length - 1
        return (
          <ProcessGroup
            key={`group-${block.start}`}
            segs={block.segs}
            live={!item.finished && end === last}
            renderSegment={(seg, offset) => renderSegment(seg, block.start + offset)}
          />
        )
      }
      case "fold": return <FoldedProcess key={`fold-${block.start}`} segs={block.segs}>{block.blocks.map(renderBlock)}</FoldedProcess>
    }
  }
  // 文字显示完、回合正常收口之后才折：进行中要看过程，被打断的回合最后一段不一定是结论
  const settled = item.finished && !typing && !item.interrupted
  return (
    <div className="space-y-2">
      {layoutTurn(segments, settled).map(renderBlock)}
      {!item.finished && segments.length === 0 && (
        <div className="flex items-center gap-2 text-xs text-fg-muted"><Loader2 size={12} className="animate-spin" />Agent 正在处理…</div>
      )}
      {item.finished && !typing && <TurnFooter item={item} replyText={replyText} sessionKey={sessionKey} onRegen={onRegen} onDelete={onDelete} />}
    </div>
  )
}

export default function AssistantTurn({ item, renderInline, sessionKey, onRegen, onDelete }: { item: AppChatAssistantItem; renderInline: (itemId: string) => ReactNode; sessionKey?: string; onRegen?: () => void; onDelete?: () => void }) {
  const typed = useTypedItem(item)
  return <AssistantTurnView item={typed.item} typing={typed.typing} renderInline={renderInline} sessionKey={sessionKey} onRegen={onRegen} onDelete={onDelete} />
}
