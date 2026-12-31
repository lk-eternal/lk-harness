import { describe, it, expect } from "vitest"
import { LarkSender } from "../src/shared/lark-core.js"

describe("消息解析：媒体与占位", () => {
  it("media 记录封面 image_key 与视频 file_key", () => {
    const r = LarkSender.parseMessageContent("om_1", "media", JSON.stringify({
      file_key: "file_v3_abc", file_name: "20260908_153505.mp4", duration: 6100, image_key: "img_v3_cover",
    }))
    expect(r.text).toBe("[媒体: 20260908_153505.mp4 7s]")
    expect(r.imageKeys).toEqual([{ messageId: "om_1", imageKey: "img_v3_cover" }])
    expect(r.videoKeys).toEqual([{ messageId: "om_1", fileKey: "file_v3_abc", fileName: "20260908_153505.mp4" }])
  })

  it("video 记录 file_key", () => {
    const r = LarkSender.parseMessageContent("om_2", "video", JSON.stringify({
      file_key: "file_v3_xyz", file_name: "clip.mp4",
    }))
    expect(r.text).toBe("[视频: clip.mp4]")
    expect(r.videoKeys).toEqual([{ messageId: "om_2", fileKey: "file_v3_xyz", fileName: "clip.mp4" }])
  })

  it("post 的 @ 保留用户 id（带 id 的 at 标签），下游才能按 id 对回 mentions", () => {
    const r = LarkSender.parseMessageContent("om_f1", "post", JSON.stringify({
      zh_cn: {
        content: [[
          { tag: "at", user_id: "ou_self_bot", user_name: "安若流年" },
          { tag: "text", text: " /f 为什么是直接commit的？" },
          { tag: "img", image_key: "img_v1" },
        ]],
      },
    }))
    expect(r.text).toBe('<at user_id="ou_self_bot">安若流年</at> /f 为什么是直接commit的？[图片]')
    expect(r.imageKeys).toEqual([{ messageId: "om_f1", imageKey: "img_v1" }])
  })

  it("post 的 @所有人 输出 id=all 标记，没有用户 id 时退回 @名字", () => {
    const all = LarkSender.parseMessageContent("om_f2", "post", JSON.stringify({
      zh_cn: { content: [[{ tag: "at", user_id: "all", user_name: "所有人" }, { tag: "text", text: " 今晚发布" }]] },
    }))
    expect(all.text).toBe("<at id=all></at> 今晚发布")
    const noId = LarkSender.parseMessageContent("om_f3", "post", JSON.stringify({
      zh_cn: { content: [[{ tag: "at", user_name: "张三" }, { tag: "text", text: " 你好" }]] },
    }))
    expect(noId.text).toBe("@张三 你好")
    const noName = LarkSender.parseMessageContent("om_f4", "post", JSON.stringify({
      zh_cn: { content: [[{ tag: "at", user_id: "ou_a" }, { tag: "text", text: " 你好" }]] },
    }))
    expect(noName.text).toBe('<at user_id="ou_a"></at> 你好')
  })

  it("无 file_key 时 videoKeys 为空（只收封面，不崩）", () => {
    const r = LarkSender.parseMessageContent("om_3", "media", JSON.stringify({
      file_name: "a.mp4", duration: 1000, image_key: "img_v3_x",
    }))
    expect(r.videoKeys).toEqual([])
    expect(r.imageKeys).toHaveLength(1)
  })
})
