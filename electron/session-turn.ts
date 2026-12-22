/**
 * 会话此刻是不是在跑回合：看 worker 的阶段。
 * 不能用「会话进程在线」——回复完 Agent 仍挂在 poll 上（含连续对话等下一条），在线的会话大多没在干活。
 */
export async function isSessionInTurn(sessionKey: string): Promise<boolean> {
  try {
    const [sdk, llm, agy] = await Promise.all([
      import("./sdk-session-worker.js"),
      import("./llm-session-worker.js"),
      import("./agy-worker-registry.js"),
    ])
    return sdk.getSdkWorkerPhase(sessionKey) === "processing"
      || llm.getLlmWorkerPhase(sessionKey) === "processing"
      || agy.getAgyWorkerPhase(sessionKey) === "processing"
  } catch {
    return false
  }
}
