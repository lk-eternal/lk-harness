import type { TranscriptTurn } from "./agent-engine/types"
import type { TurnMessage } from "./prompt-assembler"

/** 这一批消息在镜像里的用户轮：原文、引用、发送时间、发送者（有什么记什么） */
export function mirrorUserTurns(messages: readonly TurnMessage[]): TranscriptTurn[] {
  return messages.map((m) => ({
    role: "user" as const,
    text: m.text,
    ...(m.timestamp ? { at: m.timestamp } : {}),
    ...(m.meta?.senderOpenId ? { sender_open_id: m.meta.senderOpenId } : {}),
    ...(m.meta?.senderName ? { sender_name: m.meta.senderName } : {}),
    ...(m.meta?.quoted_message ? { quoted_message: m.meta.quoted_message } : {}),
  }))
}
