import type { ReactNode } from "react"

interface PanelNewRowProps {
  /** 主标题：草稿已填的名称，或面板给的默认名（如「新 Agent」） */
  title: string
  /** 副标题；不传统一显示「正在创建…」 */
  subtitle?: string
  /** 行首图标（可选），由各面板按自己条目的类型给 */
  icon?: ReactNode
}

/**
 * 设置页左列表的「添加中」占位行：新建的条目保存前不在列表数据里，
 * 用这一行表明正处于添加状态、并指出它将追加到的位置。
 * 虚线边框 + 高亮底色与普通已保存行的实底选中态区分开；
 * 带 aria-current 让列表的「选中行滚进可视区」逻辑自动找到它。
 */
export default function PanelNewRow({ title, subtitle = "正在创建…", icon }: PanelNewRowProps) {
  return (
    <div
      aria-current="true"
      className="flex w-full items-center gap-2 rounded-md border border-dashed border-focus/60 bg-raised/70 px-2.5 py-2"
    >
      {icon}
      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium">{title}</p>
        <p className="truncate text-[10px] text-fg-faint">{subtitle}</p>
      </div>
    </div>
  )
}
