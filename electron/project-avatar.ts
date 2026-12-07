// ── 项目独立群的文字头像：画成 PNG ───────────────────────────────────────────────────
// daemon 是没有界面的子进程、项目也没有画图依赖，所以在主进程里借一个不挂到任何窗口上的网页画布来画。
// 写什么字、什么底色由 src/shared/project-avatar.ts 定；画好的图交给 daemon 上传并在建群时带上。

import { WebContentsView } from "electron"
import { projectAvatarColor, projectAvatarLines } from "../src/shared/project-avatar.js"
import type { Project } from "../src/shared/project-types.js"
import { pushUiLog } from "./ui-logger"

const AVATAR_SIZE = 512
/** 字号占边长的比例：4 个字两行，圆形裁切后四角不被切到 */
const FONT_RATIO = 0.27
const LINE_GAP_RATIO = 1.12
const FONT_FAMILY = `"PingFang SC","Microsoft YaHei","Noto Sans CJK SC","Source Han Sans SC",sans-serif`
const DATA_URL_PREFIX = "data:image/png;base64,"

/** 在网页里执行的画图脚本，返回 PNG 的 data URL */
function drawScript(lines: string[], color: string): string {
  return `(() => {
    const size = ${AVATAR_SIZE};
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const g = canvas.getContext("2d");
    g.fillStyle = ${JSON.stringify(color)};
    g.fillRect(0, 0, size, size);
    const fontSize = size * ${FONT_RATIO};
    g.font = "700 " + fontSize + "px " + ${JSON.stringify(FONT_FAMILY)};
    g.fillStyle = "#FFFFFF";
    g.textAlign = "center";
    g.textBaseline = "middle";
    const lines = ${JSON.stringify(lines)};
    const gap = fontSize * ${LINE_GAP_RATIO};
    const top = size / 2 - gap * (lines.length - 1) / 2;
    lines.forEach((line, i) => g.fillText(line, size / 2, top + i * gap));
    return canvas.toDataURL("image/png");
  })()`
}

/**
 * 画项目独立群的头像，返回 PNG 的 base64；画不出来返回 undefined 并写 WARN。
 * 头像只是装饰，画失败不该拦着建群：群照常建，用飞书默认头像。
 */
export async function renderProjectAvatar(project: Pick<Project, "id" | "name">): Promise<string | undefined> {
  const view = new WebContentsView({ webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
  try {
    await view.webContents.loadURL("about:blank")
    const dataUrl = await view.webContents.executeJavaScript(drawScript(projectAvatarLines(project.name), projectAvatarColor(project.id))) as string
    return dataUrl.slice(DATA_URL_PREFIX.length)
  } catch (e) {
    pushUiLog("Project", "WARN", `[Avatar] 项目 ${project.id} 的文字头像没画出来，群用飞书默认头像: ${e instanceof Error ? e.message : String(e)}`)
    return undefined
  } finally {
    view.webContents.close()
  }
}
