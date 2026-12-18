import type { ContextMenuItem } from "../../popup-menu"

/** 会话栏一行的右键菜单要知道的事 */
export interface SessionRowMenuState {
  /** 会话名（「复制会话名」复制它） */
  name: string
  pinned: boolean
  /** 项目行：归档 / 删除按「项目」说；会话行没有归档 */
  isProject: boolean
  archived: boolean
  /** AI 正在这个会话里干活：才有「停止」 */
  working: boolean
  /** 会话的工作目录；没选过目录的临时会话没有（它自己的临时文件夹对用户不可见），就不给「打开目录」 */
  dir?: string
  /** 能不能删：和行上悬浮的垃圾桶按钮同一个条件 */
  deletable: boolean
}

export interface SessionRowMenuActions {
  togglePin(): void
  /** 切到这个会话并进入标题的编辑状态 */
  rename(): void
  toggleArchive(): void
  stop(): void
  clear(): void
  openDir(dir: string): void
  remove(): void
}

/**
 * 会话栏每一行的右键菜单，分四组：
 * 置顶 / 重命名 / 归档（仅项目）；停止（仅在干活）/ 清空本会话记录；复制会话名 / 打开目录（仅有目录）；删除（仅可删的）。
 * 能做什么、叫什么，和行上悬浮的几个图标按钮保持一致；删除沿用原来的确认框，这里不再另外确认。
 */
export function buildSessionRowMenu(s: SessionRowMenuState, a: SessionRowMenuActions): ContextMenuItem[] {
  const groups: ContextMenuItem[][] = []

  const manage: ContextMenuItem[] = [
    { label: s.pinned ? "取消置顶" : "置顶会话", onSelect: a.togglePin },
    { label: "重命名", onSelect: a.rename },
  ]
  if (s.isProject) manage.push({ label: s.archived ? "取消归档" : "归档项目", onSelect: a.toggleArchive })
  groups.push(manage)

  const session: ContextMenuItem[] = []
  if (s.working) session.push({ label: "停止", onSelect: a.stop })
  session.push({ label: "清空本会话记录", onSelect: a.clear })
  groups.push(session)

  const dir = s.dir
  const info: ContextMenuItem[] = [{ label: "复制会话名", copyText: s.name }]
  if (dir) info.push({ label: "在文件管理器中打开目录", onSelect: () => a.openDir(dir) })
  groups.push(info)

  if (s.deletable) groups.push([{ label: s.isProject ? "删除项目" : "删除会话", onSelect: a.remove }])

  return groups.flatMap((g, i) => (i === 0 ? g : ["separator" as const, ...g]))
}
