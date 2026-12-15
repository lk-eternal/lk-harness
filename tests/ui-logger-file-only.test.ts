import { describe, it, expect, vi, beforeEach, afterAll } from "vitest"
import * as fs from "node:fs"
import * as path from "node:path"

const h = vi.hoisted(() => ({ dir: "", send: vi.fn() }))

vi.mock("electron", async () => {
  const fsm = await import("node:fs")
  const os = await import("node:os")
  const p = await import("node:path")
  h.dir = fsm.mkdtempSync(p.join(os.tmpdir(), "lk-ui-logger-"))
  return {
    app: { getPath: () => h.dir },
    BrowserWindow: { getAllWindows: () => [{ webContents: { send: h.send } }] },
  }
})

import { broadcastLog, broadcastLogFileOnly, getLogBuffer, clearLogBuffer } from "../electron/ui-logger"

const logFile = () => path.join(h.dir, "logs", "app.log")
const fileText = () => (fs.existsSync(logFile()) ? fs.readFileSync(logFile(), "utf-8") : "")

describe("broadcastLogFileOnly", () => {
  beforeEach(() => {
    clearLogBuffer()
    h.send.mockClear()
    fs.rmSync(logFile(), { force: true })
  })
  afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }) })

  it("写进 app.log，格式和界面日志一致", () => {
    broadcastLogFileOnly("[net] h2 #1 连接关闭", "WARN")
    expect(fileText()).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} \[Electron\] WARN \[net\] h2 #1 连接关闭\n$/)
  })

  it("不进界面缓冲，也不推给渲染进程", () => {
    broadcastLogFileOnly("[net] h2 #1 连接关闭", "WARN")
    expect(getLogBuffer()).toEqual([])
    expect(h.send).not.toHaveBeenCalled()
  })

  it("普通 broadcastLog 仍然进界面缓冲并推给渲染进程（对照）", () => {
    broadcastLog("普通日志", "WARN")
    expect(getLogBuffer()).toHaveLength(1)
    expect(h.send).toHaveBeenCalledTimes(1)
    expect(h.send.mock.calls[0][0]).toBe("daemon:log")
    expect(fileText()).toContain("普通日志")
  })

  it("换行单行化，不会把一条诊断拆成多行", () => {
    broadcastLogFileOnly("第一行\n第二行")
    expect(fileText().trimEnd().split("\n")).toHaveLength(1)
  })
})

describe("main.ts 接线", () => {
  it("HTTP/2 连接诊断走只写文件的通道，不再用 broadcastLog", () => {
    const src = fs.readFileSync(path.join(__dirname, "..", "electron", "main.ts"), "utf-8")
    expect(src).toMatch(/installHttp2Diag\(\{ log: \(level, message\) => broadcastLogFileOnly\(message, level\) \}\)/)
    expect(src).not.toMatch(/installHttp2Diag\(\{ log: \(level, message\) => broadcastLog\(/)
  })
})
