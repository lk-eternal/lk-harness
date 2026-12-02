import { afterEach, beforeEach, describe, expect, it } from "vitest"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { sessionMirrorPath } from "../src/shared/session-entry-paths.js"
import {
  MIRROR_KEEP_TURNS,
  MIRROR_MAX_BYTES,
  appendMirrorRows,
  clearMirrorFile,
  readMirrorRows,
  type MirrorTurn,
} from "../src/shared/session-mirror.js"

const SK = "ch_a|oc_1::D:\\ws"

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "session-mirror-"))
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function user(text: string, extra: Partial<MirrorTurn> = {}): MirrorTurn {
  return { role: "user", text, ...extra }
}

function writeRawMirror(lines: string[]): string {
  const file = sessionMirrorPath(root, SK)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.map((l) => `${l}\n`).join(""), "utf8")
  return file
}

describe("追加与读回", () => {
  it("序号从 1 递增；时间没给就记当前，给了就保留；发送者和引用原样存下", () => {
    const before = Date.now()
    const quote = { message_id: "om_q", sender_type: "user", text: "旧消息" }
    appendMirrorRows(root, SK, [
      user("你好", { at: 1_700_000_000_000, sender_open_id: "ou_a", sender_name: "李安", quoted_message: quote }),
      { role: "assistant", text: "在" },
    ])
    appendMirrorRows(root, SK, [user("再问")])

    const rows = readMirrorRows(root, SK)
    expect(rows.map((r) => r.n)).toEqual([1, 2, 3])
    expect(rows[0].turn).toEqual({
      role: "user",
      text: "你好",
      at: 1_700_000_000_000,
      sender_open_id: "ou_a",
      sender_name: "李安",
      quoted_message: quote,
    })
    expect(rows[1].turn.at).toBeGreaterThanOrEqual(before)
    expect(rows[1].turn).not.toHaveProperty("sender_name")
  })

  it("正文为空的不记；一条都没有时不建文件", () => {
    appendMirrorRows(root, SK, [user("  "), user("")])
    expect(fs.existsSync(sessionMirrorPath(root, SK))).toBe(false)

    appendMirrorRows(root, SK, [user("  有字  "), user("  ")])
    expect(readMirrorRows(root, SK).map((r) => r.turn.text)).toEqual(["有字"])
  })

  it("没有镜像文件：读回空", () => {
    expect(readMirrorRows(root, SK)).toEqual([])
  })

  it("写完不留临时文件", () => {
    appendMirrorRows(root, SK, [user("你好")])
    const names = fs.readdirSync(path.dirname(sessionMirrorPath(root, SK)))
    expect(names.filter((n) => n.endsWith(".tmp"))).toEqual([])
  })
})

describe("老格式文件（没有序号、没有发送者）", () => {
  it("读取时从 1 起按行补序号，坏行跳过；下一次写入把序号固化下来，新行接着数", () => {
    const file = writeRawMirror([
      JSON.stringify({ role: "user", text: "老 1", at: 1000 }),
      "这不是 JSON",
      JSON.stringify({ role: "assistant", text: "老 2", at: 2000 }),
    ])
    expect(readMirrorRows(root, SK).map((r) => [r.n, r.turn.text])).toEqual([[1, "老 1"], [2, "老 2"]])

    appendMirrorRows(root, SK, [user("新")])
    expect(readMirrorRows(root, SK).map((r) => [r.n, r.turn.text])).toEqual([[1, "老 1"], [2, "老 2"], [3, "新"]])
    const stored = fs.readFileSync(file, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { n: number }).n)
    expect(stored).toEqual([1, 2, 3])
  })

  it("老行没有时间：读回里就没有 at，不编一个", () => {
    writeRawMirror([JSON.stringify({ role: "user", text: "老" })])
    expect(readMirrorRows(root, SK)[0].turn).toEqual({ role: "user", text: "老" })
  })
})

describe("上限", () => {
  it(`超过 ${MIRROR_KEEP_TURNS} 轮砍最旧的，剩下的序号不变`, () => {
    const turns = Array.from({ length: MIRROR_KEEP_TURNS + 50 }, (_, i) => user(`第${i + 1}条`))
    appendMirrorRows(root, SK, turns)

    const rows = readMirrorRows(root, SK)
    expect(rows).toHaveLength(MIRROR_KEEP_TURNS)
    expect(rows[0]).toMatchObject({ n: 51, turn: { text: "第51条" } })
    expect(rows.at(-1)?.n).toBe(MIRROR_KEEP_TURNS + 50)
  })

  it("超过体积上限砍最旧的，留最新的", () => {
    const half = MIRROR_MAX_BYTES / 2 + 100
    appendMirrorRows(root, SK, [user("a".repeat(half))])
    appendMirrorRows(root, SK, [{ role: "assistant", text: "b".repeat(half) }])

    const rows = readMirrorRows(root, SK)
    expect(rows).toHaveLength(1)
    expect(rows[0].n).toBe(2)
    expect(rows[0].turn.role).toBe("assistant")
  })
})

describe("清空", () => {
  it("只删镜像文件，会话目录里别的文件还在", () => {
    appendMirrorRows(root, SK, [user("你好")])
    const dir = path.dirname(sessionMirrorPath(root, SK))
    fs.writeFileSync(path.join(dir, "state.json"), "{}")

    clearMirrorFile(root, SK)
    expect(fs.existsSync(sessionMirrorPath(root, SK))).toBe(false)
    expect(fs.existsSync(path.join(dir, "state.json"))).toBe(true)
  })

  it("没有镜像也不报错", () => {
    expect(() => clearMirrorFile(root, SK)).not.toThrow()
  })
})
