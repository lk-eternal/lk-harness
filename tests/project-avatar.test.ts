import { describe, expect, it } from "vitest"
import { projectAvatarColor, projectAvatarLines } from "../src/shared/project-avatar"

describe("项目群头像：写什么字", () => {
  it("取前 4 个字，两个一行", () => {
    expect(projectAvatarLines("【数学升级合班】年底数学结课升级")).toEqual(["数学", "升级"])
  })

  it("数字、括号、横线、斜杠、空格一律跳过，不管在开头还是中间", () => {
    expect(projectAvatarLines("【排课2.0】花果排课效率优化")).toEqual(["排课", "花果"])
    expect(projectAvatarLines("2-英文/数学取消排课单规则优化")).toEqual(["英文", "数学"])
    expect(projectAvatarLines("  (618) 活 动 复盘")).toEqual(["活动", "复盘"])
  })

  it("英文字母和汉字一样各算一个字", () => {
    expect(projectAvatarLines("CR扫描问题整改")).toEqual(["CR", "扫描"])
    expect(projectAvatarLines("CC-袋鼠课时兑换专项")).toEqual(["CC", "袋鼠"])
  })

  it("不足 4 个字就有几个写几个", () => {
    expect(projectAvatarLines("改版")).toEqual(["改版"])
    expect(projectAvatarLines("排课专")).toEqual(["排课", "专"])
    expect(projectAvatarLines("A")).toEqual(["A"])
  })

  it("一个汉字和字母都没有（纯数字、纯符号、空）写「项目」", () => {
    expect(projectAvatarLines("2025-12")).toEqual(["项目"])
    expect(projectAvatarLines("【】!!!")).toEqual(["项目"])
    expect(projectAvatarLines("")).toEqual(["项目"])
  })
})

describe("项目群头像：底色", () => {
  it("同一个项目永远是同一个颜色，颜色是色板里的", () => {
    const id = "proj_abc123"
    expect(projectAvatarColor(id)).toBe(projectAvatarColor(id))
    expect(projectAvatarColor(id)).toMatch(/^#[0-9A-F]{6}$/)
  })

  it("不同项目会分到不同颜色，不是一个固定色", () => {
    const colors = new Set(Array.from({ length: 40 }, (_, i) => projectAvatarColor(`proj_${i}`)))
    expect(colors.size).toBeGreaterThan(4)
  })
})
