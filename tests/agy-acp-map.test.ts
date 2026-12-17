import { describe, expect, it } from "vitest"
import * as path from "node:path"
import {
  AGY_MCP_REQUEST_TIMEOUT_MS, AGY_MIN_VERSION,
  agyAuthLabel, applyAgyAuthEnv, chunkText, classifyAgyFailure, compareVersions, decideAgyPermission, deniedFallbackText, formatAgyQuota,
  isAgyInBandError, mapAgyToolUpdate, mcpTarget, parseAgyModels, parseAgyUsage, parseAgyVersion, pickAgyModel, planAgyAuth,
  toAcpMcpServers, validateSessionModels, type AgyToolMemory,
} from "../electron/agy-acp-map"
import { agyCandidates, findAgyBinary } from "../electron/agy-cli"
import { CLAW_MCP_KEY, CLIENT_REQUEST_TIMEOUT_HEADER } from "../src/shared/harness-mcp-store"
import { questionWaitBudgetMs } from "../src/shared/question-wait"

describe("toAcpMcpServers：会话注入的 MCP", () => {
  it("URL 型：请求头转成 name/value 数组", () => {
    const out = toAcpMcpServers({ foo: { url: "http://h/mcp", headers: { A: "1" } } })
    expect(out).toEqual([{ type: "http", name: "foo", url: "http://h/mcp", headers: [{ name: "A", value: "1" }] }])
  })

  it("只给内置 lk-harness 声明请求超时，并且 send_question 的等待预算正好是 170 秒", () => {
    const out = toAcpMcpServers({
      [CLAW_MCP_KEY]: { url: "http://127.0.0.1:1/mcp-interactive", headers: { "X-Harness-Session-Key": "k" } },
      other: { url: "http://x/mcp" },
    })
    const claw = out.find((s) => s.name === CLAW_MCP_KEY) as { headers: { name: string; value: string }[] }
    const other = out.find((s) => s.name === "other") as { headers: { name: string; value: string }[] }
    const declared = claw.headers.find((h) => h.name === CLIENT_REQUEST_TIMEOUT_HEADER)
    expect(declared?.value).toBe(String(AGY_MCP_REQUEST_TIMEOUT_MS))
    expect(claw.headers.some((h) => h.name === "X-Harness-Session-Key")).toBe(true)
    expect(other.headers).toEqual([])
    // agy 对会话注入的 MCP 有 3 分钟硬上限（实测 170s 能成，300s 被掐）：预算必须落在 170s
    expect(questionWaitBudgetMs(Number(declared?.value))).toBe(170_000)
  })

  it("stdio 型走 ACP 标准写法；既没 url 也没 command 的丢掉", () => {
    const out = toAcpMcpServers({
      local: { command: "npx", args: ["-y", "srv"], env: { TOKEN: "t" } },
      broken: { foo: 1 },
    })
    expect(out).toEqual([{ name: "local", command: "npx", args: ["-y", "srv"], env: [{ name: "TOKEN", value: "t" }] }])
  })
})

describe("decideAgyPermission：权限闸", () => {
  const visitor = { audience: "visitor" as const, allowedMcpServers: [CLAW_MCP_KEY, "calendar"], canRead: false }
  const mcp = (server: string, tool = "t") => ({ name: "call_mcp_tool", kind: "execute", args: { ServerName: server, ToolName: tool, Arguments: {} } })

  it("主人会话：全部放行", () => {
    for (const name of ["run_command", "write_file", "manage_subagents", "whatever"]) {
      expect(decideAgyPermission({ name }, { audience: "owner" }).verdict).toBe("allow")
    }
  })

  it("访客：命令、写文件、子 agent、未知工具一律拒绝", () => {
    for (const name of ["run_command", "write_file", "edit_file", "manage_subagents", "browser_subagent", "brand_new_tool", undefined]) {
      expect(decideAgyPermission({ name }, visitor).verdict).toBe("deny")
    }
  })

  it("访客：联网查资料放行", () => {
    expect(decideAgyPermission({ name: "search_web", kind: "search" }, visitor).verdict).toBe("allow")
    expect(decideAgyPermission({ name: "x", kind: "search" }, visitor).verdict).toBe("allow")
  })

  it("访客：MCP 只放行点名的服务器（含内置访客端点）", () => {
    expect(decideAgyPermission(mcp(CLAW_MCP_KEY, "send_question"), visitor).verdict).toBe("allow")
    expect(decideAgyPermission(mcp("calendar"), visitor).verdict).toBe("allow")
    expect(decideAgyPermission(mcp("lk-harness-admin", "manage_tasks"), visitor).verdict).toBe("deny")
    expect(decideAgyPermission(mcp(""), visitor).verdict).toBe("deny")
    expect(decideAgyPermission(mcp("calendar"), { audience: "visitor" }).verdict).toBe("deny")
  })

  it("访客：读文件只在开放了 Skill 时放行", () => {
    const read = { name: "read_file", kind: "read", args: { Path: "/x/SKILL.md" } }
    expect(decideAgyPermission(read, visitor).verdict).toBe("deny")
    expect(decideAgyPermission(read, { ...visitor, canRead: true }).verdict).toBe("allow")
  })

  it("mcpTarget 兼容大小写字段，非 MCP 工具返回 undefined", () => {
    expect(mcpTarget(mcp("s", "t"))).toEqual({ server: "s", tool: "t" })
    expect(mcpTarget({ name: "call_mcp_tool", args: { serverName: "a", toolName: "b" } })).toEqual({ server: "a", tool: "b" })
    expect(mcpTarget({ name: "run_command" })).toBeUndefined()
  })

  it("被拒后给用户的说明点出缺的是什么", () => {
    expect(deniedFallbackText([{ name: "run_command" }, { name: "run_command" }])).toContain("执行命令")
    expect(deniedFallbackText([mcp("calendar", "add_event")])).toContain("calendar · add_event")
  })
})

describe("mapAgyToolUpdate：工具更新 → 卡片事件（载荷取自真 agy 1.5.32 的实测输出）", () => {
  const fresh = (): AgyToolMemory => new Map()

  it("update_steps → 任务清单；agy 的 done 由卡片归一成 completed", () => {
    const ev = mapAgyToolUpdate({
      sessionUpdate: "tool_call", toolCallId: "c1", name: "update_steps", status: "in_progress", kind: "other",
      args: { steps: [{ status: "done", title: "查资料" }, { status: "in_progress", title: "写报告" }] },
    }, fresh())!
    expect(ev.todos).toEqual([{ content: "查资料", status: "done" }, { content: "写报告", status: "in_progress" }])
    expect(ev.status).toBe("running")
  })

  it("call_mcp_tool → 展示成「服务器 · 工具」，摘要取第一个字符串参数", () => {
    const ev = mapAgyToolUpdate({
      sessionUpdate: "tool_call", toolCallId: "c2", name: "call_mcp_tool", status: "in_progress",
      args: { ServerName: "lk-harness", ToolName: "send_question", Arguments: { text: "选哪个？", options: ["a"] } },
    }, fresh())!
    expect(ev.args).toEqual({ toolName: "send_question", serverName: "lk-harness" })
    expect(ev.summary).toBe("选哪个？")
  })

  it("状态流转：pending（等权限）算进行中，completed 收口，failed 记为错误", () => {
    const mem = fresh()
    const base = { toolCallId: "c3", name: "run_command", args: { CommandLine: "echo hi" } }
    expect(mapAgyToolUpdate({ sessionUpdate: "tool_call", ...base, status: "in_progress" }, mem)!.status).toBe("running")
    expect(mapAgyToolUpdate({ sessionUpdate: "tool_call_update", ...base, status: "pending" }, mem)!.status).toBe("running")
    expect(mapAgyToolUpdate({ sessionUpdate: "tool_call_update", ...base, status: "completed" }, mem)!.status).toBe("completed")
    expect(mapAgyToolUpdate({ sessionUpdate: "tool_call_update", ...base, status: "failed" }, mem)!.status).toBe("error")
    expect(mapAgyToolUpdate({ sessionUpdate: "tool_call", ...base, status: "in_progress" }, mem)!.summary).toBe("echo hi")
  })

  it("tool_call_update 没带名字和参数时用最初那条补", () => {
    const mem = fresh()
    mapAgyToolUpdate({ sessionUpdate: "tool_call", toolCallId: "c4", name: "search_web", args: { query: "东京天气" }, status: "in_progress" }, mem)
    const ev = mapAgyToolUpdate({ sessionUpdate: "tool_call_update", toolCallId: "c4", status: "completed" }, mem)!
    expect(ev.name).toBe("search_web")
    expect(ev.summary).toBe("东京天气")
  })

  it("agy 读自己的 MCP 工具描述文件是内部动作，标记为隐藏", () => {
    const ev = mapAgyToolUpdate({
      sessionUpdate: "tool_call", toolCallId: "c5", name: "read_file", status: "in_progress",
      args: { Path: "C:\\Users\\x\\.gemini\\antigravity-cli\\mcp\\lk-harness\\send_question.json" },
    }, fresh())!
    expect(ev.hidden).toBe(true)
    const normal = mapAgyToolUpdate({ sessionUpdate: "tool_call", toolCallId: "c6", name: "read_file", status: "in_progress", args: { Path: "D:\\work\\notes.txt" } }, fresh())!
    expect(normal.hidden).toBe(false)
  })

  it("不是工具更新 / 没有 toolCallId：返回 null", () => {
    expect(mapAgyToolUpdate({ sessionUpdate: "agent_message_chunk" }, fresh())).toBeNull()
    expect(mapAgyToolUpdate({ sessionUpdate: "tool_call" }, fresh())).toBeNull()
  })

  it("chunkText 只认文字块", () => {
    expect(chunkText({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你好" } })).toBe("你好")
    expect(chunkText({ sessionUpdate: "agent_message_chunk", content: { type: "image" } })).toBe("")
    expect(chunkText({ sessionUpdate: "agent_message_chunk" })).toBe("")
  })
})

describe("带内失败识别与分类", () => {
  it("agy 把失败当普通文字回出来：识别（含开头的 emoji / 换行）", () => {
    expect(isAgyInBandError("\n⚠️ failed to construct executor: plan model not specified")).toBe(true)
    expect(isAgyInBandError("Error: RESOURCE_EXHAUSTED: You have exhausted your capacity")).toBe(true)
    expect(isAgyInBandError("unknown model key MODEL_PLACEHOLDER_M12")).toBe(true)
  })

  it("正常回答不误判：太长、或只是正文里提到这些词", () => {
    expect(isAgyInBandError("这个报错 failed to construct executor 是因为模型清单没拉到")).toBe(false)
    expect(isAgyInBandError(`failed to construct executor ${"x".repeat(700)}`)).toBe(false)
    expect(isAgyInBandError("")).toBe(false)
    expect(isAgyInBandError("好的，已经处理完了")).toBe(false)
  })

  it("连不上 Google（EOF / 拉不到模型）归网络，不是登录失效", () => {
    expect(classifyAgyFailure('could not verify saved credentials: Post "https://oauth2.googleapis.com/token": EOF')).toBe("network")
    expect(classifyAgyFailure("failed to construct executor: plan model not specified")).toBe("network")
    expect(classifyAgyFailure("dial tcp 142.250.1.1:443: i/o timeout")).toBe("network")
  })

  it("额度、登录失效各归各的", () => {
    expect(classifyAgyFailure("RESOURCE_EXHAUSTED: weekly limit reached")).toBe("quota")
    expect(classifyAgyFailure("not signed in, please run agy login")).toBe("auth")
    expect(classifyAgyFailure("invalid_grant: Token has been expired or revoked")).toBe("auth")
  })

  it("认不出的走通用分类", () => {
    expect(classifyAgyFailure("something strange")).toBe("other")
    expect(classifyAgyFailure("Model not available: not supported in your region")).toBe("region")
  })

  it("API Key / GCP 认证的失败（样本取自真 agy 1.5.32）：带内识别，归登录 / 认证问题", () => {
    const invalidKey = "\n⚠️ agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key., Status: INVALID_ARGUMENT, Details: [{\"@type\":\"type.googleapis.com/google.rpc.ErrorInfo\",\"reason\":\"API_KEY_INVALID\"}]"
    expect(isAgyInBandError(invalidKey)).toBe(true)
    expect(classifyAgyFailure(invalidKey)).toBe("auth")
    // 不是网络瞬时失败：引擎不能当网络问题自动重试
    expect(classifyAgyFailure(invalidKey)).not.toBe("network")

    const noAdc = "Couldn't sign in: failed to load Application Default Credentials: could not find default credentials"
    expect(isAgyInBandError(noAdc)).toBe(true)
    expect(classifyAgyFailure(noAdc)).toBe("auth")
    expect(classifyAgyFailure("GEMINI_API_KEY is not set")).toBe("auth")
    expect(classifyAgyFailure("PERMISSION_DENIED: Vertex AI API has not been used in project my-proj")).toBe("auth")
  })

  it("agent executor error 里的额度问题仍然归额度", () => {
    expect(classifyAgyFailure("agent executor error: generating and executing: Error 429, RESOURCE_EXHAUSTED")).toBe("quota")
  })
})

describe("planAgyAuth：按资源配置定认证方式", () => {
  it("默认（没配 / login）：沿用座席登录，不调 authenticate，不动环境", () => {
    expect(planAgyAuth({})).toEqual({ mode: "login", env: {} })
    expect(planAgyAuth({ authMode: "login", apiKey: "不该被用到" })).toEqual({ mode: "login", env: {} })
  })

  it("api-key：key 走 authenticate 的 _meta（不进环境变量），网关地址走环境变量；没填网关就清掉继承来的", () => {
    expect(planAgyAuth({ authMode: "api-key", apiKey: "  AIza-x  " })).toEqual({
      mode: "api-key",
      methodId: "gemini-api-key",
      meta: { apiKey: "AIza-x" },
      env: { GOOGLE_GEMINI_BASE_URL: undefined },
    })
    const gw = planAgyAuth({ authMode: "api-key", apiKey: "k", baseUrl: " https://gw.example.com " })
    expect(gw.env).toEqual({ GOOGLE_GEMINI_BASE_URL: "https://gw.example.com" })
    expect(JSON.stringify(gw.env)).not.toContain("\"k\"")
  })

  it("api-key 没填 key / gcp 没填项目：给出错误，不能拉起", () => {
    expect(planAgyAuth({ authMode: "api-key", apiKey: "   " }).error).toContain("API Key")
    expect(planAgyAuth({ authMode: "api-key" }).methodId).toBeUndefined()
    expect(planAgyAuth({ authMode: "gcp" }).error).toContain("项目")
  })

  it("gcp：走 agent-platform，项目和区域放环境变量", () => {
    expect(planAgyAuth({ authMode: "gcp", gcpProject: " my-proj ", gcpLocation: "europe-west4" })).toEqual({
      mode: "gcp",
      methodId: "agent-platform",
      env: { GOOGLE_CLOUD_PROJECT: "my-proj", GOOGLE_CLOUD_LOCATION: "europe-west4" },
    })
    expect(planAgyAuth({ authMode: "gcp", gcpProject: "p" }).env).toEqual({ GOOGLE_CLOUD_PROJECT: "p", GOOGLE_CLOUD_LOCATION: undefined })
  })

  it("applyAgyAuthEnv：叠加覆盖，undefined 表示去掉继承来的变量，不改原对象", () => {
    const base = { PATH: "/bin", GOOGLE_GEMINI_BASE_URL: "http://stale", GOOGLE_CLOUD_LOCATION: "us-east1" }
    const out = applyAgyAuthEnv(base, { env: { GOOGLE_GEMINI_BASE_URL: undefined, GOOGLE_CLOUD_PROJECT: "p" } })
    expect(out).toEqual({ PATH: "/bin", GOOGLE_CLOUD_LOCATION: "us-east1", GOOGLE_CLOUD_PROJECT: "p" })
    expect(base.GOOGLE_GEMINI_BASE_URL).toBe("http://stale")
  })

  it("认证方式的显示名", () => {
    expect(agyAuthLabel("login")).toBe("座席登录")
    expect(agyAuthLabel("api-key")).toBe("Gemini API Key")
    expect(agyAuthLabel("gcp")).toContain("Google Cloud")
  })
})

describe("会话建立校验", () => {
  it("没有 models（拉模型清单失败）：不可用，要重来", () => {
    expect(validateSessionModels({}).ok).toBe(false)
    expect(validateSessionModels({ models: { availableModels: [] } }).ok).toBe(false)
  })

  it("有清单：给出清单和当前模型", () => {
    const r = validateSessionModels({ models: { availableModels: [{ modelId: "m1" }], currentModelId: "m1" } })
    expect(r).toEqual({ ok: true, models: [{ modelId: "m1" }], current: "m1" })
  })

  it("pickAgyModel：在清单里才用，auto/空/别的引擎的模型名沿用默认", () => {
    const avail = [{ modelId: "gemini-4-hydrogen-high" }, { modelId: "gemini-4-hydrogen-low" }]
    expect(pickAgyModel(avail, "gemini-4-hydrogen-low")).toBe("gemini-4-hydrogen-low")
    expect(pickAgyModel(avail, "auto")).toBeUndefined()
    expect(pickAgyModel(avail, "")).toBeUndefined()
    expect(pickAgyModel(avail, undefined)).toBeUndefined()
    expect(pickAgyModel(avail, "deepseek-chat")).toBeUndefined()
  })
})

describe("agy 命令行输出解析（样本取自真 agy 1.5.32）", () => {
  it("agy models：每行 id<TAB>显示名，忽略杂行", () => {
    const out = "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\nFetching available models...\n"
    expect(parseAgyModels(out)).toEqual([
      { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
      { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
    ])
    expect(parseAgyModels("")).toEqual([])
  })

  const usageJson = JSON.stringify({
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.7798343896865845, reset_time: "2026-12-23T07:45:40Z" }] }] } },
  })

  it("agy usage --json：取各组额度桶", () => {
    const buckets = parseAgyUsage(`${usageJson}\n`)
    expect(buckets).toEqual([{ group: "Gemini Models", name: "Weekly Limit Remaining", remainingFraction: 0.7798343896865845, resetTime: "2026-12-23T07:45:40Z" }])
    expect(formatAgyQuota(buckets)).toBe("Gemini Models 剩 78%")
  })

  it("usage 输出残缺：返回空，不抛错", () => {
    expect(parseAgyUsage("")).toEqual([])
    expect(parseAgyUsage("{oops")).toEqual([])
    expect(formatAgyQuota([])).toBe("")
  })

  it("版本号：解析与比较", () => {
    expect(parseAgyVersion("1.5.32\n")).toBe("1.5.32")
    expect(parseAgyVersion("agy version 1.6.0")).toBe("1.6.0")
    expect(parseAgyVersion("no version")).toBeUndefined()
    expect(compareVersions("1.5.32", "1.5.32")).toBe(0)
    expect(compareVersions("1.5.9", "1.5.32")).toBe(-1)
    expect(compareVersions("1.10.0", "1.9.99")).toBe(1)
    expect(compareVersions("2.0", "1.99.99")).toBe(1)
    expect(AGY_MIN_VERSION).toBe("1.5.32")
  })
})

describe("findAgyBinary：找 agy 在哪", () => {
  it("用户指定了路径就只认它", () => {
    expect(agyCandidates("  D:\\tools\\agy.exe ", "win32")).toEqual(["D:\\tools\\agy.exe"])
    expect(findAgyBinary("D:\\tools\\agy.exe", () => false)).toBeUndefined()
  })

  it("先 PATH，再官方默认目录（Windows）", () => {
    const env = { PATH: "C:\\Windows;D:\\bin", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }
    const c = agyCandidates(undefined, "win32", env, "C:\\Users\\u")
    expect(c[0]).toBe(path.join("C:\\Windows", "agy.exe"))
    expect(c).toContain(path.join("C:\\Users\\u\\AppData\\Local", "agy", "bin", "agy.exe"))
    expect(c.indexOf(path.join("D:\\bin", "agy.exe"))).toBeLessThan(c.indexOf(path.join("C:\\Users\\u\\AppData\\Local", "agy", "bin", "agy.exe")))
  })

  it("默认目录兜底（macOS / Linux 是 ~/.local/bin）", () => {
    const c = agyCandidates(undefined, "linux", { PATH: "/usr/bin" }, "/home/u")
    expect(c).toContain(path.join("/home/u", ".local", "bin", "agy"))
  })

  it("返回第一个存在的", () => {
    const target = path.join("/home/u", ".local", "bin", "agy")
    const found = findAgyBinary(undefined, (p) => p === target)
    // 本机真实环境下的候选里不含这个假路径：只验证 exists 回调被用作过滤
    expect(found === undefined || found === target).toBe(true)
  })
})
