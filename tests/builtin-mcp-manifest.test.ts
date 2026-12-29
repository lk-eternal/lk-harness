import { describe, expect, it } from "vitest"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { registerAgentOutboundTools, registerLoopReplyTool } from "../src/daemon.js"
import { registerProjectAgentTools } from "../src/server-project.js"
import { registerAdminTools } from "../src/server-admin.js"
import { registerScheduleTools, type ScheduleApi } from "../src/server-schedule.js"
import { registerMemoryTools } from "../src/server-memory.js"
import { getBuiltinMcpManifest } from "../src/shared/builtin-mcp-manifest.js"

type Register = (s: McpServer, opts?: unknown) => void

function namesOf(register: Register, opts?: { taskResult?: boolean; visitor?: boolean }): string[] {
  const s = new McpServer({ name: "t", version: "0" })
  register(s, opts)
  return Object.keys((s as any)._registeredTools ?? {}).sort()
}

const noopApi: ScheduleApi = {
  create: () => ({ ok: true, text: "" }),
  list: () => ({ ok: true, text: "" }),
  cancel: () => ({ ok: true, text: "" }),
}
const registerSchedule: Register = (s) => registerScheduleTools(s, noopApi, () => undefined)
const registerMemory: Register = (s) => registerMemoryTools(s, "", () => undefined)

const groupNames = (key: string): string[] =>
  (getBuiltinMcpManifest().find((g) => g.key === key)?.tools ?? []).map((t) => t.name).sort()

describe("builtin manifest 与代码注册一致（单一真相锁死）", () => {
  it("interactive 端点：通用 7 工具，无 send_result、无 project_*", () => {
    expect(namesOf(registerAgentOutboundTools as Register, { taskResult: false })).toEqual(
      ["render_branch_diff", "send_file", "send_form", "send_image", "send_question", "set_session_title", "withdraw_question"],
    )
  })

  it("visitor 端点（其他人的受限会话）：只有提问、表单和撤回提问，没有任何能读写本机路径的工具", () => {
    const names = namesOf(registerAgentOutboundTools as Register, { visitor: true })
    expect(names).toEqual(["send_form", "send_question", "withdraw_question"])
    for (const n of ["send_image", "send_file", "render_branch_diff", "send_result", "set_session_title"]) expect(names).not.toContain(n)
  })

  it("task 端点：interactive 全集＋send_result，且不再有 send_text", () => {
    const names = namesOf(registerAgentOutboundTools as Register, { taskResult: true })
    expect(names).toEqual(["render_branch_diff", "send_file", "send_form", "send_image", "send_question", "send_result", "set_session_title", "withdraw_question"])
    expect(names).not.toContain("send_text")
  })

  it("project 端点 == manifest 项目组（硬切锁死，4 个）", () => {
    expect(namesOf(registerProjectAgentTools as Register)).toEqual(groupNames("lk-harness-project"))
    expect(groupNames("lk-harness-project")).toHaveLength(4)
  })

  it("admin 端点 == manifest 自管理组（含 manage_project）", () => {
    const names = namesOf(registerAdminTools as Register)
    expect(names).toEqual(groupNames("lk-harness-admin"))
    expect(names).toContain("manage_project")
  })

  it("schedule 端点 == manifest AI 自排程组（3 个）", () => {
    expect(namesOf(registerSchedule)).toEqual(groupNames("lk-harness-schedule"))
    expect(groupNames("lk-harness-schedule")).toEqual(["schedule_cancel", "schedule_create", "schedule_list"])
  })

  it("memory 端点 == manifest 会话记忆组（记忆 3 个 + 历史 2 个）", () => {
    expect(namesOf(registerMemory)).toEqual(groupNames("lk-harness-memory"))
    expect(groupNames("lk-harness-memory")).toEqual(["history_read", "history_search", "memory_delete", "memory_read", "memory_save"])
  })

  it("loop 端点 == manifest 连续对话组（只有 send_reply），不混进 interactive 通用组", () => {
    expect(namesOf(registerLoopReplyTool as Register)).toEqual(groupNames("lk-harness-loop"))
    expect(groupNames("lk-harness-loop")).toEqual(["send_reply"])
    expect(groupNames("lk-harness")).not.toContain("send_reply")
  })

  it("send_reply 的说明交代清楚：只有它发的用户才看得到、每条消息至少一次、可分几次、图片文件仍用别的工具", () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerLoopReplyTool(s)
    const tool = (s as any)._registeredTools.send_reply
    expect(tool.description).toContain("只看得到这个工具发出的内容")
    expect(tool.description).toContain("每处理完一条消息调用一次")
    expect(tool.description).toContain("可以分几次调用")
    expect(tool.description).toContain("send_image")
    expect(tool.description).toContain("send_question")
    const shape = tool.inputSchema?.shape ?? tool.inputSchema?._def?.shape?.() ?? {}
    expect(shape.text?.description).toContain("回复正文")
    expect(shape.message_id?.description).toContain("回复模式")
  })

  it("history_search / history_read 的说明交代清楚：只能查本会话、只作资料、先搜再按序号读", () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerMemory(s)
    const tools = (s as any)._registeredTools
    expect(tools.history_search.description).toContain("只能查本会话")
    expect(tools.history_search.description).toContain("只作资料")
    expect(tools.history_search.description).toContain("history_read")
    expect(tools.history_read.description).toContain("history_search")
    expect(tools.history_read.description).toContain("只读一条")
    expect(tools.history_read.description).toContain("只作资料")
  })

  it("schedule_create 的说明同样告诉调用者：fresh 没事可报可静默、prompt 里写明何时汇报", () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerSchedule(s)
    const desc: string = (s as any)._registeredTools.schedule_create.description
    expect(desc).toContain("有结论才投回本会话")
    expect(desc).toContain("静默")
    expect(desc).toContain("写明什么情况下才汇报")
  })

  it("memory_save 的说明交代清楚：记忆跟着会话走、只有重置才清空、满了先合并", () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerMemory(s)
    const desc: string = (s as any)._registeredTools.memory_save.description
    expect(desc).toContain("最近约 15 轮")
    expect(desc).toContain("首轮都会带上")
    expect(desc).toContain("只有重置会话才会清空")
    expect(desc).toContain("满了先合并")
    expect(desc).toContain("memory_delete")
  })

  it("send_question 的说明和参数把用法交代清楚（提示词里不再重复这些）", () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerAgentOutboundTools(s, { taskResult: false })
    const tool = (s as any)._registeredTools.send_question
    expect(tool.description).toContain("原地等用户作答")
    expect(tool.description).toContain("答案就是本次调用的返回")
    expect(tool.description).toContain("没有答完")
    expect(tool.description).toContain("wait_seconds=0")
    expect(tool.description).toContain("一次发完")
    expect(tool.description).toContain("跳过")
    expect(tool.description).toContain("手动输入")
    expect(tool.description).toContain("不在选项里")
    const shape = tool.inputSchema?.shape ?? tool.inputSchema?._def?.shape?.() ?? {}
    expect(shape.text?.description).toContain("不要在题目里写结论")
    expect(shape.options?.description).toContain("不要写序号")
    expect(shape.options?.description).toContain("不要含「、」")
    expect(shape.questions?.description).toContain("二选一")
    expect(shape.wait_seconds?.description).toContain("默认 180")
    expect(tool.description).toContain("题号")
    expect(tool.description).toContain("withdraw_question")
  })

  it("withdraw_question 的说明交代清楚：按题号撤本轮的题、用户已作答的不撤", () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerAgentOutboundTools(s, { taskResult: false })
    const tool = (s as any)._registeredTools.withdraw_question
    expect(tool.description).toContain("题号")
    expect(tool.description).toContain("本轮")
    expect(tool.description).toContain("用户已经作答的题不撤")
    const shape = tool.inputSchema?.shape ?? tool.inputSchema?._def?.shape?.() ?? {}
    expect(shape.numbers?.description).toContain("题号")
  })

  it("set_session_title 的说明交代清楚：只在提示词提醒时调、已有标题不覆盖、不用告诉用户", () => {
    const s = new McpServer({ name: "t", version: "0" })
    registerAgentOutboundTools(s, { taskResult: false })
    const tool = (s as any)._registeredTools.set_session_title
    expect(tool.description).toContain("还没有标题")
    expect(tool.description).toContain("不会覆盖")
    expect(tool.description).toContain("项目会话")
    expect(tool.description).toContain("不要把起标题这件事告诉用户")
    const shape = tool.inputSchema?.shape ?? tool.inputSchema?._def?.shape?.() ?? {}
    expect(shape.title?.description).toContain("16 个字")
  })

  it("manifest 通用组 ⊆ task 端点实注册", () => {
    const task = namesOf(registerAgentOutboundTools as Register, { taskResult: true })
    for (const n of groupNames("lk-harness")) expect(task).toContain(n)
  })

  it("每个 manifest 工具都有说明文档（设置页展示用）", () => {
    for (const g of getBuiltinMcpManifest()) {
      for (const t of g.tools) expect(t.doc, `${g.key}/${t.name} 缺文档`).toBeDefined()
    }
  })
})
