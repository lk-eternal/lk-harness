/** 点关闭主窗口时的行为。trayOnly：隐藏窗口，并藏起程序坞 / 任务栏图标。 */
export type CloseWindowAction = "ask" | "minimize" | "trayOnly" | "quit"

export function isCloseWindowAction(value: unknown): value is CloseWindowAction {
  return value === "ask" || value === "minimize" || value === "trayOnly" || value === "quit"
}

/** 关窗后窗口收到托盘；trayOnly 还会藏程序坞 / 任务栏 */
export function closeHidesToTray(action: CloseWindowAction | string | undefined): boolean {
  return action === "minimize" || action === "trayOnly"
}

/** 关窗后除了藏窗口，还要藏程序坞（macOS）或任务栏（Windows） */
export function closeHidesDockOrTaskbar(action: CloseWindowAction | string | undefined): boolean {
  return action === "trayOnly"
}

/** 只有 macOS（app.dock）和 Windows（setSkipTaskbar）能藏图标；其他平台不给出这个选项，存量配置按普通 minimize 兜底 */
export function trayOnlyCloseSupported(platform: string): boolean {
  return platform === "darwin" || platform === "win32"
}

export function trayOnlyCloseOption(platform: string): { title: string; description: string } {
  if (platform === "darwin") {
    return {
      title: "总是缩到托盘，并隐藏程序坞",
      description: "隐藏窗口和程序坞图标，只留菜单栏。从菜单栏打开后，程序坞图标会一起回来",
    }
  }
  return {
    title: "总是缩到托盘，并隐藏任务栏",
    description: "隐藏窗口和任务栏图标，只留系统托盘。从托盘打开后，任务栏图标会一起回来",
  }
}
