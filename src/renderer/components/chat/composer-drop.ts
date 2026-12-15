/**
 * 输入框的拖入：图片照旧作为图片附件；其它文件 / 文件夹把路径写进输入框，让 AI 自己去读。
 * 这里只放纯逻辑（怎么分、路径怎么写、写在哪），读路径的 webUtils 在 preload 里。
 */

/** 按「是不是图片」把拖入的文件分开：图片走附件，其余走路径 */
export function partitionDroppedFiles<T extends { type: string }>(files: readonly T[]): { images: T[]; others: T[] } {
  const images: T[] = []
  const others: T[] = []
  for (const f of files) (f.type.startsWith("image/") ? images : others).push(f)
  return { images, others }
}

/**
 * 把拖入的路径写成一段文字：空的和重复的去掉；路径里有空白就加双引号（免得 AI 把 `D:\My Files\a.txt` 读成两段），
 * 多个路径用空格隔开。一个路径都没有（比如从浏览器拖进来的内容没有本地路径）返回空串。
 */
export function formatDroppedPaths(paths: readonly string[]): string {
  const seen = new Set<string>()
  const parts: string[] = []
  for (const raw of paths) {
    const p = raw.trim()
    if (!p || seen.has(p)) continue
    seen.add(p)
    parts.push(/\s/.test(p) ? `"${p}"` : p)
  }
  return parts.join(" ")
}

export interface InsertResult {
  text: string
  /** 插入内容之后的光标位置 */
  caret: number
}

/**
 * 把一段文字插进输入框的 [start, end) 处（选中的内容被替换）：
 * 前面是非空白字符就补一个空格，免得和上一个词粘在一起；后面补一个空格方便接着打字（后面本来就是空白则不再补）。
 */
export function insertAtSelection(text: string, start: number, end: number, insert: string): InsertResult {
  const from = Math.max(0, Math.min(start, text.length))
  const to = Math.max(from, Math.min(end, text.length))
  const before = text.slice(0, from)
  const after = text.slice(to)
  const lead = before !== "" && !/\s$/.test(before) ? " " : ""
  const tail = after === "" || !/^\s/.test(after) ? " " : ""
  const inserted = `${lead}${insert}${tail}`
  return { text: `${before}${inserted}${after}`, caret: before.length + inserted.length }
}
