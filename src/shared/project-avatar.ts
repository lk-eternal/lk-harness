// ── 项目独立群的文字头像：写什么字、什么底色 ───────────────────────────────────────────
// 飞书没设头像的群都显示成同一个人形图标，群多了分不清谁是谁。画图在 electron/project-avatar.ts，这里只定内容。

const AVATAR_PALETTE = ["#3370FF", "#7B67EE", "#14B8A6", "#34A853", "#F5A623", "#F54A45", "#E5489A", "#6B7A90"]
const AVATAR_CHAR_COUNT = 4
const AVATAR_CHARS_PER_LINE = 2
/** 项目名里一个汉字和字母都没有（纯数字、纯符号）时写的字 */
const AVATAR_FALLBACK_TEXT = "项目"
const AVATAR_CHAR = /[\u4e00-\u9fffA-Za-z]/g

/** 头像上的字，两个一行：只取汉字和英文字母（数字、括号、符号一律跳过），最多 4 个 */
export function projectAvatarLines(name: string): string[] {
  const chars = (name.match(AVATAR_CHAR) ?? []).slice(0, AVATAR_CHAR_COUNT)
  const text = chars.length > 0 ? chars.join("") : AVATAR_FALLBACK_TEXT
  return [text.slice(0, AVATAR_CHARS_PER_LINE), text.slice(AVATAR_CHARS_PER_LINE)].filter((line) => line !== "")
}

/** 头像底色：同一个项目永远是同一个颜色 */
export function projectAvatarColor(projectId: string): string {
  let hash = 0
  for (const ch of projectId) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0
  return AVATAR_PALETTE[hash % AVATAR_PALETTE.length]
}
