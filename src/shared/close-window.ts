/** 点关闭主窗口时的行为。trayOnly：隐藏窗口，并藏起程序坞图标（仅 macOS，见 trayOnlyCloseSupported）。 */
export type CloseWindowAction = "ask" | "minimize" | "trayOnly" | "quit"

export function isCloseWindowAction(value: unknown): value is CloseWindowAction {
  return value === "ask" || value === "minimize" || value === "trayOnly" || value === "quit"
}

/** 关窗后窗口收到托盘；trayOnly 还会藏程序坞 */
export function closeHidesToTray(action: CloseWindowAction | string | undefined): boolean {
  return action === "minimize" || action === "trayOnly"
}

/** 关窗后除了藏窗口，还要藏程序坞（仅 macOS，真正的藏图标动作在主进程按平台把关） */
export function closeHidesDock(action: CloseWindowAction | string | undefined): boolean {
  return action === "trayOnly"
}

/**
 * trayOnly 只在 macOS 给出选项：Windows 上窗口隐藏后任务栏按钮本来就没有，多一个选项只会让用户困惑；
 * 其他平台没有藏图标能力。存量配置在这类平台上按普通 minimize 兜底（见 config-store 读取归一化）。
 */
export function trayOnlyCloseSupported(platform: string): boolean {
  return platform === "darwin"
}
