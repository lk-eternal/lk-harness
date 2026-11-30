/**
 * daemon 的 /api/group-info 的回复：项目群会话第一轮给 AI 的群信息。
 * 飞书只有 daemon 连着，electron 这边向它要；两边都用这一份定义，字段对不上编译就过不了。
 */
export interface GroupInfoReply {
  ok: boolean
  /** ok 为 false 时的原因 */
  error?: string
  /** 群名 */
  name?: string
  /** 群成员（群成员接口不返回机器人） */
  members?: { id: string; name?: string }[]
  /** 机器人自己 */
  bot?: { id: string; name?: string }
  /** 主用户的 open_id */
  mainUser?: string
}
