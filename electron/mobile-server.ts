// ── 手机端远程对话网关（HTTP + SSE + Bearer Token 鉴权）────────────────────
// 职责：把桌面端「应用内对话」能力安全地暴露给手机 APP（局域网直连或公网地址），
// 同时托管编译好的移动端静态前端，支持手机 APP 扫码配对与浏览器扫码即用。

import { app, ipcMain } from "electron"
import * as http from "node:http"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { randomBytes, timingSafeEqual } from "node:crypto"
import QRCode from "qrcode"
import { getAgentResource, getConfig, saveConfig } from "./config-store"
import { getAgentEngine } from "./agent-engine/factory"
import { applySessionModelChange, applySessionThinkingChange, clearSessionQueue, sendQueuedNow } from "./daemon-manager"
import { endSessionStandby, listDashboardTree, listTasksBoundToDelete, resolveSessionModels, stopSessionAgent } from "./session-dispatcher"
import {
  createProjectFromApp,
  deleteProjectByUser,
  getProjectView,
  listProjectRepoOptions,
  listProjectTemplates,
  runProjectStepFromApp,
  setProjectArchivedByUser,
} from "./project-create"
import { parseGatewayCreateInput } from "../src/shared/project-create-plan.js"
import { withLegacyProjectStatus } from "../src/shared/project-app-types.js"
import {
  callAppChatDaemon,
  clearAppChatRecords,
  createAppChatTempSession,
  deleteAppChatSession,
  editQueuedAppChatMessage,
  applyAppChatTruncate,
  planAppChatTruncate,
  readAppChatImage,
  removeQueuedAppChatMessage,
  renameAppChatSession,
  saveAppChatImage,
  sendAppChatMessage,
  setAppChatSessionDir,
  setAppChatSessionGroup,
  setAppChatSessionPinned,
  subscribeAppChatEvent,
} from "./app-chat"
import { getAppChatPins, subscribeAppChatPins } from "./app-chat-pins"
import { getSessionGroupStates, subscribeSessionGroupStates } from "./app-chat-session-groups"
import { listSessionBranches, subscribeBranchChanged, switchSessionBranch } from "./session-branch"
import { parseBranchTarget } from "../src/shared/git-branch"
import { getAppChatTitles, subscribeAppChatTitles } from "./app-chat-title"
import { broadcastLog, subscribeSessionStatus } from "./ui-logger"
import { initSessionModelStore, listQuickModels } from "../src/shared/session-model-store.js"
import { getSessionUsages } from "./session-usage-view"
import type { AppChatSendPayload } from "../src/shared/app-chat-types"
import { parseHistoryQuery } from "../src/shared/app-chat-history-page"
import { computeChallengeProof, createFileTicketStore, isPathInside } from "../src/shared/mobile-access.js"
import { MOBILE_NONCE_PATTERN } from "../src/shared/mobile-challenge.js"
import { handleMobilePreviewRequest } from "../src/shared/mobile-preview-http.js"
import { PREVIEW_CHECK_MAX_PATHS } from "../src/shared/preview-types.js"
import { mobilePreview } from "./file-preview"
import { apkDownloadUrls, bundledApkInfo, findBundledApk, handleMobileApkRequest, requestOrigin, withDesktopApkUrl } from "./mobile-apk"
import { createMobileUpdateInfoProvider } from "./mobile-update-info"
import { fetchLatestRelease } from "./updater"
import { buildPairPayload, encodePairPayload } from "../src/shared/mobile-pair.js"
import type { MobilePairPayload } from "../src/shared/mobile-pair.js"

const DEFAULT_MOBILE_PORT = 19529
const MAX_BODY_BYTES = 25 * 1024 * 1024
const IMAGE_CACHE_DIR = path.resolve(os.tmpdir(), "lk-harness-images")

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
}

export interface MobileServerStatus {
  enabled: boolean
  running: boolean
  port: number
  token: string
  publicUrl: string
  lanUrls: string[]
  pairUrl: string
  pairPayload: MobilePairPayload
  qrDataUrl: string
  /** 安装包里内置的手机端 APK：版本，和各个地址下的下载链接（局域网优先）；没有内置时是 null */
  apk: { version: string; urls: string[] } | null
  error?: string
}

let server: http.Server | null = null
let activePort = DEFAULT_MOBILE_PORT
let lastError = ""
const sseClients = new Set<http.ServerResponse>()
const fileTickets = createFileTicketStore()
/** 安装包里内置的手机端 APK（CI 在打包前放进 resources/mobile-apk，见 mobile-apk.ts）；开发环境和没带 APK 的构建里是 null */
function currentBundledApk() {
  return findBundledApk([
    ...(app.isPackaged ? [path.join(process.resourcesPath, "mobile-apk")] : []),
    path.join(app.getAppPath(), "resources/mobile-apk"),
  ])
}
const getMobileUpdateInfo = createMobileUpdateInfoProvider({
  fetchLatest: fetchLatestRelease,
  bundledApk: () => {
    const apk = currentBundledApk()
    return apk ? bundledApkInfo(apk) : null
  },
})
let unsubEvents: (() => void)[] = []

function ensureToken(): string {
  const current = getConfig().mobileToken?.trim()
  if (current && current.length >= 24) return current
  const next = randomBytes(24).toString("hex")
  saveConfig({ mobileToken: next })
  return next
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "")
  if (!trimmed) return ""
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `http://${trimmed}`
}

function listLanUrls(port: number): string[] {
  const nets = os.networkInterfaces()
  const urls: { url: string; priority: number }[] = []
  for (const [name, addrs] of Object.entries(nets)) {
    if (!addrs) continue
    const lower = name.toLowerCase()
    if (
      lower.includes("loopback") ||
      lower.includes("vethernet") ||
      lower.includes("wsl") ||
      lower.includes("docker") ||
      lower.includes("tun") ||
      lower.includes("tap") ||
      lower.includes("singbox") ||
      lower.includes("clash") ||
      lower.includes("meta")
    ) {
      continue
    }
    for (const addr of addrs) {
      if (addr.family !== "IPv4" || addr.internal) continue
      const ip = addr.address
      if (ip.startsWith("169.254.")) continue
      const priority = ip.startsWith("192.168.") ? 1 : ip.startsWith("10.") ? 2 : ip.startsWith("172.") ? 3 : 4
      urls.push({ url: `http://${ip}:${port}`, priority })
    }
  }
  urls.sort((a, b) => a.priority - b.priority)
  return [...new Set(urls.map((u) => u.url))]
}

function checkToken(provided: string | null | undefined): boolean {
  if (!provided) return false
  const expected = ensureToken()
  const a = Buffer.from(provided.trim())
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** 令牌只认 Authorization 头：放进 URL 会写进反向代理的访问日志、浏览器历史和 Referer */
function extractToken(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization
  if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim()
  }
  return null
}

function setCors(res: http.ServerResponse): void {
  res.setHeader("Access-Control-Allow-Origin", "*")
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization")
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  setCors(res)
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" })
  res.end(JSON.stringify(body))
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on("data", (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error("请求体超过 25MB 限制"))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (chunks.length === 0) { resolve({}); return }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf-8"))
        resolve(parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {})
      } catch {
        reject(new Error("无效的 JSON 请求体"))
      }
    })
    req.on("error", reject)
  })
}

function broadcastSse(payload: unknown): void {
  if (sseClients.size === 0) return
  const frame = `data: ${JSON.stringify(payload)}\n\n`
  for (const client of [...sseClients]) {
    try {
      client.write(frame)
    } catch {
      sseClients.delete(client)
    }
  }
}

async function buildBootstrap() {
  const [cfg, tree] = await Promise.all([
    Promise.resolve(getConfig()),
    listDashboardTree(),
  ])
  const appCfgs = new Map((cfg.channels ?? []).filter((c) => c.type === "app" && c.enabled !== false).map((c) => [c.id, c]))
  const appChannels = tree.channels.filter((c) => appCfgs.has(c.channelId))
  const allKeys = appChannels.flatMap((c) => c.mainTabs.map((t) => t.sessionKey))
  const [activeRes, usageList] = await Promise.all([
    callAppChatDaemon("last-active", { sessionKeys: allKeys }),
    Promise.all(appChannels.map((c) => callAppChatDaemon("usage", { channelId: c.channelId }))),
  ])
  initSessionModelStore(app.getPath("userData"))
  const quickModels = listQuickModels(cfg.favoriteModels ?? [], 8, {
    perProvider: true,
    resourceIds: new Set((cfg.agentResources ?? []).map((r) => r.id)),
  })
  const usageBytes = usageList.reduce((acc, r) => acc + (r.ok ? (r.bytes ?? 0) : 0), 0)

  // 敏感凭据（apiKey）绝不下发到手机端，手机拉取模型列表走 /api/mobile/list-models
  const safeResources = (cfg.agentResources ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    type: r.type,
    providerId: r.providerId,
    baseUrl: r.baseUrl,
    modelIds: r.modelIds,
  }))

  return {
    ok: tree.ok,
    error: tree.error,
    hostname: os.hostname(),
    theme: cfg.theme,
    channels: appChannels.map((c) => ({
      channelId: c.channelId,
      name: appCfgs.get(c.channelId)?.name ?? c.name,
      agentResourceId: appCfgs.get(c.channelId)?.agentResourceId,
      tabs: c.mainTabs,
      activeKey: c.activeKey,
    })),
    titles: getAppChatTitles(),
    pins: getAppChatPins(),
    sessionGroups: getSessionGroupStates(),
    lastActive: activeRes.ok ? (activeRes.times ?? {}) : {},
    quickModels,
    resources: safeResources,
    usageBytes,
  }
}

/** 校验请求的文件/图片路径是否属于应用内对话历史或专用图片缓存目录，防止任意路径读取 */
async function isAuthorizedMediaPath(targetPath: string, sessionKey?: string): Promise<boolean> {
  if (!targetPath) return false
  const resolved = path.resolve(targetPath)
  if (resolved.toLowerCase().startsWith(IMAGE_CACHE_DIR.toLowerCase() + path.sep)) {
    return true
  }
  if (!sessionKey) return false
  // 在 daemon 里比对：每张图、每个文件都要校验一次，拉整段历史（大会话几 MB）再逐条比太重
  const r = await callAppChatDaemon("references-path", { sessionKey, path: resolved })
  return r.ok && r.owned === true
}

function resolveMobileWebDir(): string | null {
  const candidates = [
    path.join(__dirname, "../mobile"),
    path.join(app.getAppPath(), "out/mobile"),
    ...(app.isPackaged ? [path.join(process.resourcesPath, "mobile")] : []),
  ]
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "index.html"))) return dir
  }
  return null
}

function serveStatic(reqPath: string, res: http.ServerResponse): void {
  const root = resolveMobileWebDir()
  if (!root) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    res.end("<!doctype html><html><meta charset='utf-8'><body style='background:#0b0e17;color:#e5e7eb;font-family:sans-serif;padding:24px'><h3>LK Harness 手机网关已运行</h3><p>请在 LK Harness Mobile APP 中扫码连接。</p></body></html>")
    return
  }
  const clean = reqPath === "/" ? "/index.html" : reqPath
  const target = path.resolve(root, "." + clean)
  if (!isPathInside(root, target)) {
    res.writeHead(403)
    res.end("Forbidden")
    return
  }
  const file = fs.existsSync(target) && fs.statSync(target).isFile() ? target : path.join(root, "index.html")
  if (!fs.existsSync(file)) {
    res.writeHead(404)
    res.end("Not Found")
    return
  }
  const ext = path.extname(file).toLowerCase()
  res.writeHead(200, {
    "Content-Type": STATIC_MIME[ext] ?? "application/octet-stream",
    "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=86400",
  })
  fs.createReadStream(file).pipe(res)
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method === "OPTIONS") {
    setCors(res)
    res.writeHead(204)
    res.end()
    return
  }

  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`)
  const pathname = url.pathname

  // 手机端安装包：不需要令牌（见 MOBILE_APK_PATH 的说明），必须在网页兜底之前处理
  if (handleMobileApkRequest(currentBundledApk, req, res, pathname)) return

  if (!pathname.startsWith("/api/mobile/")) {
    serveStatic(pathname, res)
    return
  }

  // 文件下载由浏览器 / 系统下载器直接打开，带不了 Authorization 头：
  // 凭 POST /api/mobile/file-ticket 换来的短时票据鉴权，令牌本身不出现在 URL 里
  if (req.method === "GET" && pathname === "/api/mobile/file") {
    const filePath = fileTickets.resolve(url.searchParams.get("ticket") ?? "")
    if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      sendJson(res, 404, { ok: false, error: "下载链接已失效，请回到对话重新点击下载" })
      return
    }
    const stat = fs.statSync(filePath)
    const fileName = encodeURIComponent(path.basename(filePath))
    setCors(res)
    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": stat.size,
      "Content-Disposition": `attachment; filename*=UTF-8''${fileName}`,
      "Cache-Control": "no-store",
    })
    fs.createReadStream(filePath).pipe(res)
    return
  }

  // 预览文件的内容：图片、音视频、网页的 src 带不了 Authorization 头，凭 preview-open 发的短时令牌（在路径里）鉴权
  if (handleMobilePreviewRequest(mobilePreview.serve, req, res, pathname, setCors)) return

  // 挑战应答：手机在把令牌发给明文 http 地址之前，先确认对面是持有同一令牌的电脑端，所以这条不需要令牌。
  // 应答是令牌的 HMAC，推不出令牌本身
  if (req.method === "GET" && pathname === "/api/mobile/challenge") {
    const nonce = url.searchParams.get("nonce") ?? ""
    if (!MOBILE_NONCE_PATTERN.test(nonce)) {
      sendJson(res, 400, { ok: false, error: "nonce 格式不对" })
      return
    }
    sendJson(res, 200, { ok: true, proof: computeChallengeProof(ensureToken(), nonce) })
    return
  }

  if (!checkToken(extractToken(req))) {
    sendJson(res, 401, { ok: false, error: "Token 无效或已过期，请重新扫码配对" })
    return
  }

  if (req.method === "GET" && pathname === "/api/mobile/ping") {
    sendJson(res, 200, { ok: true, hostname: os.hostname(), ts: Date.now() })
    return
  }

  if (req.method === "GET" && pathname === "/api/mobile/bootstrap") {
    sendJson(res, 200, await buildBootstrap())
    return
  }

  // 手机 App 的「有没有新版」：电脑端内置了 APK 时以它的版本为准、从电脑下载；没有就由电脑端去查 GitHub 并缓存
  if (req.method === "GET" && pathname === "/api/mobile/update-info") {
    sendJson(
      res,
      200,
      withDesktopApkUrl(await getMobileUpdateInfo(), requestOrigin(req.headers, normalizeUrl(getConfig().mobilePublicUrl ?? ""))),
    )
    return
  }

  if (req.method === "GET" && pathname === "/api/mobile/events") {
    setCors(res)
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    })
    res.write(`data: ${JSON.stringify({ type: "ready", ts: Date.now() })}\n\n`)
    sseClients.add(res)
    req.on("close", () => { sseClients.delete(res) })
    return
  }

  if (req.method === "GET" && pathname === "/api/mobile/image") {
    const filePath = url.searchParams.get("path") ?? ""
    const sessionKey = url.searchParams.get("sessionKey") ?? undefined
    if (!await isAuthorizedMediaPath(filePath, sessionKey)) {
      sendJson(res, 403, { ok: false, error: "无权访问该图片" })
      return
    }
    // w：缩略图宽度（只给气泡用，点开看原图仍走不带 w 的请求）；越界当没传
    const w = Number(url.searchParams.get("w"))
    const maxWidth = Number.isFinite(w) && w >= 16 && w <= 2048 ? Math.round(w) : undefined
    sendJson(res, 200, await readAppChatImage(filePath, maxWidth ? { maxWidth } : undefined))
    return
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { ok: false, error: "Method Not Allowed" })
    return
  }

  const body = await readJsonBody(req)

  switch (pathname) {
    case "/api/mobile/history": {
      const sessionKey = String(body.sessionKey ?? "")
      sendJson(res, 200, await callAppChatDaemon("history", { sessionKey, ...parseHistoryQuery(body) }))
      return
    }
    case "/api/mobile/send": {
      const payload: AppChatSendPayload = {
        sessionKey: String(body.sessionKey ?? ""),
        ...(typeof body.text === "string" ? { text: body.text } : {}),
        ...(Array.isArray(body.images) ? { images: body.images.map(String) } : {}),
        ...(typeof body.questionId === "string" ? { questionId: body.questionId } : {}),
        ...(typeof body.option === "string" ? { option: body.option } : {}),
      }
      sendJson(res, 200, await sendAppChatMessage(payload))
      return
    }
    case "/api/mobile/stop": {
      const sessionKey = String(body.sessionKey ?? "")
      await clearSessionQueue(sessionKey)
      await stopSessionAgent(sessionKey)
      sendJson(res, 200, { ok: true })
      return
    }
    case "/api/mobile/end-standby": {
      sendJson(res, 200, { ok: await endSessionStandby(String(body.sessionKey ?? "")) })
      return
    }
    case "/api/mobile/queue-edit": {
      sendJson(res, 200, await editQueuedAppChatMessage(String(body.sessionKey ?? ""), String(body.messageId ?? ""), String(body.text ?? "")))
      return
    }
    case "/api/mobile/queue-remove": {
      sendJson(res, 200, await removeQueuedAppChatMessage(String(body.sessionKey ?? ""), String(body.messageId ?? "")))
      return
    }
    case "/api/mobile/truncate-plan": {
      sendJson(res, 200, await planAppChatTruncate(String(body.sessionKey ?? ""), String(body.anchorId ?? ""), String(body.mode ?? "")))
      return
    }
    case "/api/mobile/truncate-apply": {
      sendJson(res, 200, await applyAppChatTruncate(String(body.sessionKey ?? ""), String(body.anchorId ?? ""), String(body.mode ?? "")))
      return
    }
    case "/api/mobile/queue-send-now": {
      sendJson(res, 200, await sendQueuedNow(String(body.sessionKey ?? "")))
      return
    }
    case "/api/mobile/new-session": {
      const channelId = String(body.channelId ?? "")
      sendJson(res, 200, createAppChatTempSession(channelId, typeof body.dir === "string" ? body.dir : undefined))
      return
    }
    case "/api/mobile/set-session-dir": {
      const sessionKey = String(body.sessionKey ?? "")
      sendJson(res, 200, await setAppChatSessionDir(sessionKey, String(body.dir ?? "")))
      return
    }
    case "/api/mobile/rename-session": {
      const sessionKey = String(body.sessionKey ?? "")
      const name = String(body.name ?? "")
      sendJson(res, 200, renameAppChatSession(sessionKey, name))
      return
    }
    case "/api/mobile/pin-session": {
      const sessionKey = String(body.sessionKey ?? "")
      sendJson(res, 200, setAppChatSessionPinned(sessionKey, body.pinned === true))
      return
    }
    case "/api/mobile/session-group": {
      sendJson(res, 200, setAppChatSessionGroup(body.group, body.patch))
      return
    }
    case "/api/mobile/list-branches": {
      sendJson(res, 200, await listSessionBranches(String(body.sessionKey ?? "")))
      return
    }
    case "/api/mobile/switch-branch": {
      const target = parseBranchTarget(body)
      sendJson(res, 200, target ? await switchSessionBranch(String(body.sessionKey ?? ""), target) : { ok: false, error: "没有指定要切换的分支" })
      return
    }
    case "/api/mobile/clear-session": {
      const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey : undefined
      const channelId = typeof body.channelId === "string" ? body.channelId : undefined
      sendJson(res, 200, await clearAppChatRecords({ sessionKey, channelId }))
      return
    }
    case "/api/mobile/delete-session": {
      const sessionKey = String(body.sessionKey ?? "")
      sendJson(res, 200, await deleteAppChatSession(sessionKey))
      return
    }
    case "/api/mobile/tasks-bound-to-delete": {
      // 删会话 / 删项目前，确认框列出会一并删掉的定时任务；传了项目 id 按整个项目找，否则按会话键
      const projectId = typeof body.projectId === "string" ? body.projectId.trim() : ""
      const target = projectId ? { projectId } : { sessionKey: String(body.sessionKey ?? "") }
      sendJson(res, 200, { ok: true, tasks: listTasksBoundToDelete(target) })
      return
    }
    case "/api/mobile/set-model": {
      const sessionKey = String(body.sessionKey ?? "")
      const model = String(body.model ?? "")
      const modelParams = typeof body.modelParams === "string" ? body.modelParams : undefined
      const resourceId = typeof body.resourceId === "string" ? body.resourceId : undefined
      sendJson(res, 200, await applySessionModelChange(sessionKey, model, modelParams, resourceId))
      return
    }
    case "/api/mobile/set-thinking": {
      const sessionKey = String(body.sessionKey ?? "")
      const level = String(body.level ?? "")
      sendJson(res, 200, await applySessionThinkingChange(sessionKey, level))
      return
    }
    case "/api/mobile/session-models": {
      // 草稿会话（还没发过消息）不在会话树里，手机端按会话键单独读它的有效模型与当前分支；口径与桌面端 session:models 一致
      const sessionKeys = Array.isArray(body.sessionKeys) ? body.sessionKeys.map(String).slice(0, 50) : []
      initSessionModelStore(app.getPath("userData"))
      sendJson(res, 200, { ok: true, models: resolveSessionModels(sessionKeys) })
      return
    }
    case "/api/mobile/session-usage": {
      // 输入框下方的用量行（和桌面端 session:usage 一致）
      const sessionKeys = Array.isArray(body.sessionKeys) ? body.sessionKeys.map(String).slice(0, 50) : []
      initSessionModelStore(app.getPath("userData"))
      sendJson(res, 200, { ok: true, usage: await getSessionUsages(sessionKeys) })
      return
    }
    case "/api/mobile/list-models": {
      const resourceId = String(body.resourceId ?? "")
      const currentModel = typeof body.currentModel === "string" ? body.currentModel : undefined
      const currentParams = typeof body.currentParams === "string" ? body.currentParams : undefined
      const resource = getAgentResource(resourceId)
      if (!resource.id?.trim()) {
        sendJson(res, 200, { ok: false, models: [], error: "未找到该供应商资源" })
        return
      }
      const engine = getAgentEngine(resource)
      if (!engine.listModels) {
        sendJson(res, 200, { ok: false, models: [], error: "该供应商不支持模型列表" })
        return
      }
      const r = await engine.listModels(resource, undefined, currentModel, currentParams)
      sendJson(res, 200, r.ok ? { ok: true, models: r.models ?? [] } : { ok: false, models: [], error: r.error })
      return
    }
    case "/api/mobile/file-ticket": {
      // 预览页里的下载：凭预览令牌换票据。预览打开时已经校验过权限（工作目录里的文件不一定在会话记录里出现过），这里不用再按路径校验
      if (typeof body.previewToken === "string") {
        const file = mobilePreview.fileOf(body.previewToken)
        if (!file || !fs.existsSync(file)) {
          sendJson(res, 404, { ok: false, error: "预览已失效，请重新打开" })
          return
        }
        sendJson(res, 200, { ok: true, ticket: fileTickets.issue(path.resolve(file)) })
        return
      }
      const filePath = String(body.path ?? "")
      const sessionKey = typeof body.sessionKey === "string" ? body.sessionKey : undefined
      if (!await isAuthorizedMediaPath(filePath, sessionKey) || !fs.existsSync(filePath)) {
        sendJson(res, 404, { ok: false, error: "文件不存在或无权访问" })
        return
      }
      sendJson(res, 200, { ok: true, ticket: fileTickets.issue(path.resolve(filePath)) })
      return
    }
    // 文件预览：和电脑端同一套校验（文件在会话记录里出现过或在工作目录内），读取结果的形状也一样
    case "/api/mobile/preview-open": {
      sendJson(res, 200, await mobilePreview.open(String(body.sessionKey ?? ""), String(body.path ?? "")))
      return
    }
    case "/api/mobile/preview-check": {
      const paths = Array.isArray(body.paths) ? body.paths.slice(0, PREVIEW_CHECK_MAX_PATHS).map(String) : []
      sendJson(res, 200, { ok: true, ...await mobilePreview.check(String(body.sessionKey ?? ""), paths) })
      return
    }
    case "/api/mobile/preview-dir": {
      sendJson(res, 200, await mobilePreview.dir(String(body.sessionKey ?? ""), String(body.path ?? "")))
      return
    }
    case "/api/mobile/preview-text": {
      sendJson(res, 200, await mobilePreview.text(String(body.token ?? "")))
      return
    }
    case "/api/mobile/preview-zip": {
      sendJson(res, 200, await mobilePreview.zip(String(body.token ?? "")))
      return
    }
    case "/api/mobile/upload-image": {
      const base64 = String(body.base64 ?? "").replace(/^data:[^;]+;base64,/, "")
      const ext = String(body.ext ?? "png")
      const buf = Buffer.from(base64, "base64")
      const bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      sendJson(res, 200, saveAppChatImage(bytes, ext))
      return
    }
    // 项目：手机端建项、步骤条、项目信息、删除（和电脑端同一组函数；手机端不能指定本机文件夹，所以建项忽略 folder）
    case "/api/mobile/project-templates": {
      sendJson(res, 200, { ok: true, templates: listProjectTemplates() })
      return
    }
    case "/api/mobile/project-repos": {
      // 常用仓库：建研发类项目时在手机上勾选（手机界面上选不了电脑里的文件夹，所以让用户从记过的里选，或填远程地址；
      // 服务端不再另设限制：能调这个网关的就是已配对的本机用户）
      sendJson(res, 200, { ok: true, repos: listProjectRepoOptions() })
      return
    }
    case "/api/mobile/project-create": {
      sendJson(res, 200, await createProjectFromApp(String(body.channelId ?? ""), parseGatewayCreateInput(body.input)))
      return
    }
    case "/api/mobile/project-view": {
      const view = getProjectView(String(body.projectId ?? ""), String(body.channelId ?? ""))
      sendJson(res, 200, view ? { ok: true, view: withLegacyProjectStatus(view) } : { ok: false, error: "项目不存在" })
      return
    }
    case "/api/mobile/project-run-step": {
      sendJson(res, 200, await runProjectStepFromApp(String(body.channelId ?? ""), String(body.projectId ?? ""), String(body.nodeId ?? "")))
      return
    }
    case "/api/mobile/project-delete": {
      // 手机端必须带通道：只能删归这个应用内通道的项目（设置里管全部项目，是电脑端的事）
      sendJson(res, 200, await deleteProjectByUser(String(body.projectId ?? ""), { channelId: String(body.channelId ?? "") }))
      return
    }
    case "/api/mobile/project-archive": {
      // 同样必须带通道；archived=false 是取消归档
      sendJson(res, 200, setProjectArchivedByUser(String(body.projectId ?? ""), body.archived === true, { channelId: String(body.channelId ?? "") }))
      return
    }
    default:
      sendJson(res, 404, { ok: false, error: "未知接口" })
  }
}

let keepAliveTimer: NodeJS.Timeout | null = null

export async function startMobileServer(portInput?: number): Promise<{ ok: boolean; error?: string }> {
  await stopMobileServer()
  const cfg = getConfig()
  const port = portInput && portInput > 0 && portInput < 65536 ? portInput : (cfg.mobilePort || DEFAULT_MOBILE_PORT)
  ensureToken()

  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      void handleRequest(req, res).catch((e: unknown) => {
        const msg = e instanceof Error ? e.message : String(e)
        if (!res.headersSent) sendJson(res, 500, { ok: false, error: msg })
      })
    })

    srv.once("error", (err: NodeJS.ErrnoException) => {
      lastError = err.code === "EADDRINUSE" ? `端口 ${port} 已被占用` : err.message
      broadcastLog(`[Mobile] 启动手机网关失败: ${lastError}`, "ERROR")
      resolve({ ok: false, error: lastError })
    })

    srv.listen(port, "0.0.0.0", () => {
      server = srv
      activePort = port
      lastError = ""
      unsubEvents = [
        subscribeAppChatEvent((event) => broadcastSse({ type: "chat", event })),
        subscribeAppChatTitles((titles) => broadcastSse({ type: "titles", titles })),
        subscribeAppChatPins((pins) => broadcastSse({ type: "pins", pins })),
        subscribeSessionGroupStates((states) => broadcastSse({ type: "session-groups", states })),
        subscribeSessionStatus(() => broadcastSse({ type: "sessions" })),
        // 分支切换后手机端重拉会话树，列表上的分支才会变（桌面端切的、手机端自己切的都一样）
        subscribeBranchChanged(() => broadcastSse({ type: "sessions" })),
      ]
      keepAliveTimer = setInterval(() => {
        for (const client of [...sseClients]) {
          try { client.write(": ping\n\n") } catch { sseClients.delete(client) }
        }
      }, 20_000)
      broadcastLog(`[Mobile] 手机网关已监听 0.0.0.0:${port}`, "INFO")
      resolve({ ok: true })
    })
  })
}

/** 令牌只在建立实时流时校验一次：令牌作废后必须主动断开已建立的流，否则旧令牌的持有者还能继续收事件 */
function closeSseClients(): void {
  for (const client of sseClients) {
    try { client.end() } catch { /* ignore */ }
  }
  sseClients.clear()
}

export async function stopMobileServer(): Promise<void> {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer)
    keepAliveTimer = null
  }
  for (const fn of unsubEvents) fn()
  unsubEvents = []
  closeSseClients()
  if (!server) return
  const closing = server
  server = null
  await new Promise<void>((resolve) => closing.close(() => resolve()))
}

export async function getMobileServerStatus(): Promise<MobileServerStatus> {
  const cfg = getConfig()
  const port = cfg.mobilePort || DEFAULT_MOBILE_PORT
  const token = ensureToken()
  const publicUrl = normalizeUrl(cfg.mobilePublicUrl ?? "")
  const lanUrls = listLanUrls(port)
  const pairPayload = buildPairPayload({ name: os.hostname(), token, publicUrl, lanUrls })
  const primary = publicUrl || lanUrls[0] || `http://127.0.0.1:${port}`
  // 配对信息放在 #fragment：浏览器不会把它发给服务器，反向代理日志和 Referer 里都不会出现令牌
  const pairUrl = `${primary}/#pair=${encodePairPayload(pairPayload)}`
  let qrDataUrl = ""
  try {
    // 双地址 + 令牌的链接有 ~300 字符，二维码很密：用低纠错、大尺寸，手机才扫得出来
    qrDataUrl = await QRCode.toDataURL(pairUrl, { width: 640, margin: 2, errorCorrectionLevel: "L" })
  } catch { /* ignore */ }

  const bundledApk = currentBundledApk()
  return {
    enabled: !!cfg.mobileEnabled,
    running: server !== null,
    port: server ? activePort : port,
    token,
    publicUrl,
    lanUrls,
    pairUrl,
    pairPayload,
    qrDataUrl,
    apk: bundledApk ? { version: bundledApk.version, urls: apkDownloadUrls(lanUrls, publicUrl) } : null,
    ...(lastError ? { error: lastError } : {}),
  }
}

export function initMobileServer(): void {
  ipcMain.handle("mobile:status", () => getMobileServerStatus())
  ipcMain.handle("mobile:update", async (_e, patch: { enabled?: boolean; port?: number; publicUrl?: string }) => {
    const current = getConfig()
    const nextEnabled = patch.enabled ?? current.mobileEnabled
    const nextPort = patch.port && patch.port >= 1024 && patch.port < 65536 ? Math.floor(patch.port) : (current.mobilePort || DEFAULT_MOBILE_PORT)
    const nextPublicUrl = patch.publicUrl !== undefined ? normalizeUrl(patch.publicUrl) : current.mobilePublicUrl
    saveConfig({
      mobileEnabled: nextEnabled,
      mobilePort: nextPort,
      mobilePublicUrl: nextPublicUrl,
    })
    if (!nextEnabled) {
      await stopMobileServer()
      lastError = ""
    } else if (server === null || activePort !== nextPort) {
      // 只有端口变化或还没跑起来才重启；公网地址变化不影响监听，输入框失焦也不该踢掉所有手机连接
      await startMobileServer(nextPort)
    }
    return getMobileServerStatus()
  })
  ipcMain.handle("mobile:reset-token", async () => {
    const next = randomBytes(24).toString("hex")
    saveConfig({ mobileToken: next })
    closeSseClients()
    return getMobileServerStatus()
  })

  if (getConfig().mobileEnabled) {
    void startMobileServer(getConfig().mobilePort || DEFAULT_MOBILE_PORT)
  }
}
