/**
 * 飞书消息正文里的 @ 占位符（@_user_N）还原成文字。
 *
 * 同一条消息要算出两份文本，因为有两类读者：
 * - 指令识别、建项草稿、日志：要「干净」的正文。群里常见「@机器人 /p use xxx」，不剥掉 @ 就认不出是指令。
 * - Agent：要知道「这条消息 @ 了谁、其中有没有我」。之前 @ 自己被整个删掉，一条「@A @我 @B 大家好」
 *   到 Agent 手里变成「@A @B 大家好」，它会据此判断「这条没提到我」，结果该回的不回、回了也不知道在对谁说。
 *
 * 纯逻辑，不依赖 daemon 的全局状态，方便单测。
 */

import type { LarkMention } from "./lark-core.js"

/** 保留 @ 自己时附在名字后面的标注，让 Agent 一眼看出这个 @ 指的就是它 */
export const SELF_MENTION_NOTE = "你自己"

export interface ResolveMentionOptions {
  /** 保留 @ 自己（标注成「@名字(你自己)」）；缺省删除，和指令识别的口径一致 */
  keepSelf?: boolean
}

/**
 * 将 `@_user_N` 占位符还原为可读形式：
 * - @自己 → 默认删除；keepSelf 时写成 `@名字(你自己)`
 * - @所有人 → 删除
 * - @其他人/机器人 → `@名字(open_id=ou_xxx)`，Agent 可直接取 open_id 回 @
 */
export function resolveMentionTags(
  text: string,
  mentions: readonly LarkMention[],
  selfOpenId?: string,
  opts: ResolveMentionOptions = {},
): string {
  let out = text
  for (const m of mentions) {
    if (!m.key) continue
    const isSelf = !!selfOpenId && m.id === selfOpenId
    let replacement: string
    if (m.key === "@_all") replacement = ""
    else if (isSelf) replacement = opts.keepSelf ? (m.name ? `@${m.name}(${SELF_MENTION_NOTE})` : `@${SELF_MENTION_NOTE}`) : ""
    else replacement = m.id ? `@${m.name}(open_id=${m.id})` : `@${m.name}`
    out = out.split(m.key).join(replacement)
  }
  out = out.replace(/@_user_\d+/g, "")
  if (!mentions.length) return out.trim()
  return out.replace(/[ \t]{2,}/g, " ").trim()
}

/** 卡片 markdown 里的 @ 语法：`<at id=ou_xxx>名</at>`（也认 IM 写法 user_id= / open_id=）；名字常常是空的，渲染时由飞书补 */
const CARD_AT_TAG = /<at\s+(?:id|user_id|open_id)\s*=\s*["']?([^\s"'>]+)["']?\s*>([^<]*)<\/at>/gi
const CODE_SPANS = /(```[\s\S]*?```|`[^`\n]*`)/

/**
 * 卡片消息正文里的 `<at id=…>` 还原成和普通消息一致的 @ 占位符，交给 resolveMentionTags 统一处理。
 *
 * 其他机器人发来的卡片，@ 是这样存的：`<at id=ou_xxx></at>`——名字是空的（飞书渲染时才补），
 * id 又是**发卡片那个应用**视角下的 open_id（open_id 按应用隔离），和我们事件 mentions 里的对不上。
 * 原样交给 Agent，它只会看到一个空标签，不知道点的是谁、是不是自己。
 * 事件的 mentions 是飞书按我们这边的身份给的，顺序和卡里 @ 出现的顺序一致，所以：
 *   1. id 或名字直接对得上的，用对应那条；
 *   2. 剩下没带名字的，按出现顺序依次配还没用过的 mention；
 *   3. 都配不上：有名字写 `@名字`，没有写 `@某人`（不留别的应用的 open_id，拿它去 @ 会发错人或报错）。
 * `id=all` 是 @所有人，和普通消息一样删掉。代码块 / 行内代码里的当示例，不动。
 */
export function bindCardAtTags(text: string, mentions: readonly LarkMention[]): string {
  if (!/<at\s/i.test(text)) return text
  const pool = mentions.filter((m) => m.key && m.key !== "@_all")
  const parts = text.split(CODE_SPANS)

  const tags: Array<{ id: string; name: string }> = []
  for (let i = 0; i < parts.length; i += 2) {
    for (const m of parts[i].matchAll(CARD_AT_TAG)) tags.push({ id: m[1], name: m[2].trim() })
  }

  const assigned: Array<LarkMention | undefined> = tags.map((t) => {
    if (t.id.toLowerCase() === "all") return undefined
    return pool.find((m) => m.id && m.id === t.id) ?? (t.name ? pool.find((m) => m.name === t.name) : undefined)
  })
  const used = new Set(assigned.filter((m): m is LarkMention => !!m).map((m) => m.key))
  const spare = pool.filter((m) => !used.has(m.key))
  const byForeignId = new Map<string, LarkMention>() // 同一个（对方视角的）id 出现多次，指的是同一个人
  tags.forEach((t, i) => {
    if (assigned[i] || t.name || t.id.toLowerCase() === "all") return
    const known = byForeignId.get(t.id)
    if (known) {
      assigned[i] = known
      return
    }
    const next = spare.shift()
    if (next) {
      assigned[i] = next
      byForeignId.set(t.id, next)
    }
  })

  let n = 0
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i].replace(CARD_AT_TAG, (_whole, id: string, name: string) => {
      const m = assigned[n]
      const label = name.trim()
      n++
      if (id.toLowerCase() === "all") return ""
      if (m) return m.key
      return label ? `@${label}` : "@某人"
    })
  }
  return parts.join("")
}

export interface InboundTexts {
  /** 剥掉 @ 自己的正文：指令识别、建项草稿、日志、判空都用它 */
  command: string
  /** 投递给 Agent 的正文：群聊里保留 @ 自己；其余情况和 command 一样 */
  agent: string
}

/**
 * 一条入站消息的两份文本。
 * - 私聊：@ 自己没有信息量（对面只有一个人），两份一样，行为不变。
 * - 群聊：agent 保留 @ 自己。
 * - 剥掉 @ 之后正文为空（只 @ 了机器人）：agent 也给空串，不拿「@名字(你自己)」顶上去——
 *   daemon 的 pushMessage 对「正文为空」有专门处理（带引用时提示 Agent 去看引用的原文），
 *   正文一旦非空，这个兜底就被悄悄绕过了。
 */
export function resolveInboundTexts(
  text: string,
  mentions: readonly LarkMention[],
  selfOpenId: string | undefined,
  chatType: string | undefined,
): InboundTexts {
  const command = resolveMentionTags(text, mentions, selfOpenId)
  if (chatType === "p2p" || !command) return { command, agent: command }
  return { command, agent: resolveMentionTags(text, mentions, selfOpenId, { keepSelf: true }) }
}
