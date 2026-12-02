import { useEffect, useRef, useState } from "react"
import type { AppChatAssistantItem } from "../../../shared/app-chat-types"
import { advanceTyping, sliceSegmentsAt, totalTextLength } from "./typed-segments"

/**
 * 回合里的文字逐字显示：返回显示用的回合（分段截到当前进度）和是否还没显示完。
 * 进行中的回合从头开始显示（回合卡创建时就带着第一块内容，不能当成已显示的）；
 * 已结束的回合（历史记录）一次显示全部，不重放。
 * 回合收口后继续显示到完；用户主动停止（interrupted）立刻补齐，不用再等动画。
 */
export function useTypedItem(item: AppChatAssistantItem): { item: AppChatAssistantItem; typing: boolean } {
  const total = totalTextLength(item.segments)
  const instant = item.finished && item.interrupted === true
  const [shown, setShown] = useState(() => (item.finished ? total : 0))
  const exact = useRef(shown)

  useEffect(() => {
    if (instant || exact.current > total) {
      exact.current = total
      setShown(total)
      return
    }
    if (exact.current === total) return
    let frame = 0
    let last = performance.now()
    const step = (now: number) => {
      exact.current = advanceTyping(exact.current, total, now - last)
      last = now
      setShown(Math.floor(exact.current))
      if (exact.current < total) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [total, instant])

  const typing = shown < total
  if (!typing) return { item, typing }
  return { item: { ...item, segments: sliceSegmentsAt(item.segments, shown) }, typing }
}
