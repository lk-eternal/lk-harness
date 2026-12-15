import { describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"
import { formatDroppedPaths, insertAtSelection, partitionDroppedFiles } from "../src/renderer/components/chat/composer-drop"

const ROOT = path.resolve(__dirname, "..")
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8")

describe("partitionDroppedFiles：图片走附件，其余走路径", () => {
  it("按 MIME 类型分开，顺序保持", () => {
    const files = [
      { name: "a.png", type: "image/png" },
      { name: "b.txt", type: "text/plain" },
      { name: "c.xlsx", type: "" },
      { name: "d.jpg", type: "image/jpeg" },
    ]
    const { images, others } = partitionDroppedFiles(files)
    expect(images.map((f) => f.name)).toEqual(["a.png", "d.jpg"])
    expect(others.map((f) => f.name)).toEqual(["b.txt", "c.xlsx"])
  })

  it("文件夹（类型为空串）算「其余」：写路径", () => {
    const { images, others } = partitionDroppedFiles([{ type: "" }])
    expect(images).toEqual([])
    expect(others).toHaveLength(1)
  })

  it("什么都没拖进来", () => {
    expect(partitionDroppedFiles([])).toEqual({ images: [], others: [] })
  })
})

describe("formatDroppedPaths：路径写成一段文字", () => {
  it("一个路径原样写出", () => {
    expect(formatDroppedPaths(["D:\\data\\report.xlsx"])).toBe("D:\\data\\report.xlsx")
  })

  it("多个路径用空格隔开", () => {
    expect(formatDroppedPaths(["D:\\a.txt", "D:\\b.txt"])).toBe("D:\\a.txt D:\\b.txt")
  })

  it("路径里有空白就加双引号，免得被读成两段", () => {
    expect(formatDroppedPaths(["D:\\My Files\\a b.txt", "D:\\c.txt"])).toBe('"D:\\My Files\\a b.txt" D:\\c.txt')
  })

  it("空的（没有本地路径的拖入内容）和重复的去掉；全是空的就返回空串", () => {
    expect(formatDroppedPaths(["", "  ", "D:\\a.txt", "D:\\a.txt"])).toBe("D:\\a.txt")
    expect(formatDroppedPaths(["", "   "])).toBe("")
    expect(formatDroppedPaths([])).toBe("")
  })

  it("路径两端的空白不带进去", () => {
    expect(formatDroppedPaths(["  D:\\a.txt\n"])).toBe("D:\\a.txt")
  })
})

describe("insertAtSelection：写在哪、前后怎么留空格", () => {
  it("空输入框：只在后面留一个空格，方便接着打字", () => {
    expect(insertAtSelection("", 0, 0, "D:\\a.txt")).toEqual({ text: "D:\\a.txt ", caret: 9 })
  })

  it("接在一句话末尾：前面补空格，免得和上一个词粘在一起", () => {
    const r = insertAtSelection("看看这个文件", 6, 6, "D:\\a.txt")
    expect(r.text).toBe("看看这个文件 D:\\a.txt ")
    expect(r.caret).toBe(r.text.length)
  })

  it("前面已经是空白（空格、换行）：不再多补", () => {
    expect(insertAtSelection("看看 ", 3, 3, "x").text).toBe("看看 x ")
    expect(insertAtSelection("看看\n", 3, 3, "x").text).toBe("看看\nx ")
  })

  it("写在句子中间：后面是空白就不再补空格，光标落在写入内容之后", () => {
    const r = insertAtSelection("比较 和 的区别", 3, 3, "a.txt")
    expect(r.text).toBe("比较 a.txt 和 的区别")
    expect(r.caret).toBe("比较 a.txt ".length)
  })

  it("后面紧跟着文字：补一个空格隔开", () => {
    expect(insertAtSelection("看看吧", 2, 2, "a.txt").text).toBe("看看 a.txt 吧")
  })

  it("选中了一段：被替换掉", () => {
    expect(insertAtSelection("先打开 XXX 再说", 4, 7, "a.txt").text).toBe("先打开 a.txt 再说")
  })

  it("位置越界：夹在 0 到文本长度之间", () => {
    expect(insertAtSelection("ab", 99, 120, "x").text).toBe("ab x ")
    expect(insertAtSelection("ab", -5, -1, "x").text).toBe("x ab")
    expect(insertAtSelection("ab", 2, 0, "x").text).toBe("ab x ")
  })
})

describe("接线：preload 暴露读路径的方法，输入框拖入时用它，图片仍走附件", () => {
  const preload = read("electron/preload.ts")
  const envDts = read("src/renderer/env.d.ts")
  const composer = read("src/renderer/components/chat/Composer.tsx")

  it("preload 用 webUtils 读路径（Electron 新版本里 File.path 已经没了），界面类型里也有", () => {
    expect(preload).toMatch(/import \{[^}]*\bwebUtils\b[^}]*\} from "electron"/)
    expect(preload).toMatch(/getPathForFile:\s*\(file: File\): string/)
    expect(preload).toContain("webUtils.getPathForFile(file)")
    expect(envDts).toMatch(/\bgetPathForFile\(file: File\): string/)
  })

  it("拖入处理：图片仍然交给 addImageFiles，其余文件的路径写进输入框", () => {
    expect(composer).toContain("partitionDroppedFiles(files)")
    expect(composer).toMatch(/droppedImages\.length > 0\)\s*\{\s*e\.preventDefault\(\); void addImageFiles\(files\)/)
    expect(composer).toContain("window.electronAPI.getPathForFile(f)")
    expect(composer).toContain("insertDroppedPaths(pathsText)")
  })
})
