import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { once } from "node:events"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { Readable } from "node:stream"
import { AppChat } from "../src/app-channel"
import { LarkSender } from "../src/shared/lark-core.js"
import { WeChatClient } from "../src/wechat/client.js"
import type { AppChatFileItem } from "../src/shared/app-chat-types"

vi.mock("../src/wechat/cdn.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    uploadMedia: vi.fn(async () => ({
      filekey: "fk", downloadEncryptedQueryParam: "param", aeskey: "00".repeat(16), fileSize: 5, fileSizeCiphertext: 16,
    })),
  }
})

/**
 * send_file 的 file_name：只决定用户看到的文件名，文件路径和内容不变；不传就用路径里的文件名。
 * 三个通道（应用内、飞书、微信）各自取名，分别锁住。
 */

const SESSION = "app_ch|app::D:\\ws\\a"
const SOURCE_NAME = "tmp_9f3a2c.txt"
const SHOWN_NAME = "周报-12月2日.txt"

let dir: string
let source: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "send-file-name-"))
  source = path.join(dir, SOURCE_NAME)
  fs.writeFileSync(source, "hello")
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe("应用内：AppChat.addFile", () => {
  const added = (chat: AppChat): AppChatFileItem => {
    const hit = chat.list(SESSION).find((i): i is AppChatFileItem => i.kind === "file")
    if (!hit) throw new Error("no file item")
    return hit
  }

  it("传了名字就显示它，路径仍是原文件", () => {
    const chat = new AppChat(path.join(dir, "store"), () => {})
    chat.addFile(SESSION, source, false, SHOWN_NAME)
    chat.flush()
    expect(added(chat)).toMatchObject({ name: SHOWN_NAME, path: source })
  })

  it("不传名字就用路径里的文件名", () => {
    const chat = new AppChat(path.join(dir, "store"), () => {})
    chat.addFile(SESSION, source)
    chat.flush()
    expect(added(chat)).toMatchObject({ name: SOURCE_NAME, path: source })
  })
})

describe("飞书：LarkSender.sendFile", () => {
  function fakeSender(): { sender: LarkSender; uploadedNames: string[]; contents: string[] } {
    const uploadedNames: string[] = []
    const contents: string[] = []
    const client = {
      im: {
        file: {
          create: async (req: { data: { file_name: string; file: Readable } }) => {
            uploadedNames.push(req.data.file_name)
            req.data.file.resume()
            await once(req.data.file, "end")
            return { data: { file_key: "fk_1" } }
          },
        },
        message: {
          create: async (req: { data: { content: string } }) => {
            contents.push(req.data.content)
            return { data: { message_id: "om_1" } }
          },
        },
      },
    }
    const sender = new LarkSender({ client: client as never, chatId: "oc_main", messagePrefix: "", log: () => {} })
    return { sender, uploadedNames, contents }
  }

  it("传了名字：上传和消息里都用它", async () => {
    const { sender, uploadedNames, contents } = fakeSender()
    await sender.sendFile(source, undefined, "oc_main", SHOWN_NAME)
    expect(uploadedNames).toEqual([SHOWN_NAME])
    expect(JSON.parse(contents[0])).toEqual({ file_key: "fk_1", file_name: SHOWN_NAME })
  })

  it("不传名字：用路径里的文件名", async () => {
    const { sender, uploadedNames, contents } = fakeSender()
    await sender.sendFile(source, undefined, "oc_main")
    expect(uploadedNames).toEqual([SOURCE_NAME])
    expect(JSON.parse(contents[0])).toEqual({ file_key: "fk_1", file_name: SOURCE_NAME })
  })
})

describe("微信：WeChatClient.sendMedia", () => {
  type SentRequest = { msg: { item_list: Array<{ file_item?: { file_name: string } }> } }

  async function sentFileName(fileName?: string): Promise<string | undefined> {
    const client = new WeChatClient()
    client.setContextTokens({ user_1: "ct_1" })
    const send = vi.spyOn(client.api, "sendMessage").mockResolvedValue(undefined as never)
    await client.sendMedia("user_1", source, undefined, undefined, fileName)
    const request = send.mock.calls[0][0] as unknown as SentRequest
    return request.msg.item_list[0].file_item?.file_name
  }

  it("传了名字：文件消息用它", async () => {
    expect(await sentFileName(SHOWN_NAME)).toBe(SHOWN_NAME)
  })

  it("不传名字：用路径里的文件名", async () => {
    expect(await sentFileName()).toBe(SOURCE_NAME)
  })
})

describe("daemon 的 /api/send-file 把 file_name 交给三个通道", () => {
  const daemonSrc = fs.readFileSync(path.resolve(__dirname, "..", "src", "daemon.ts"), "utf8").replace(/\r\n/g, "\n")
  const start = daemonSrc.indexOf('pathname === "/api/send-file"')
  const body = daemonSrc.slice(start, daemonSrc.indexOf('pathname === "/api/agent-stream-card"', start))

  it("应用内、微信、飞书各自带上", () => {
    expect(start).toBeGreaterThan(-1)
    expect(body).toMatch(/appChat\.addFile\([^\n]*, file_name\)/)
    expect(body).toContain("wechat!.sendMedia(ch.chatId, file_path, file_name)")
    expect(body).toContain("sender!.sendFile(file_path, replyId, ch.chatId, file_name)")
  })
})
