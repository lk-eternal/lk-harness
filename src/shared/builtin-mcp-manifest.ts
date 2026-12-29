/** Harness 内置 MCP 清单（设置页只读展示用）。单一真相是各 register*Tools 函数，本文件由 tests/builtin-mcp-manifest.test.ts 锁死一致。 */

import { BUILTIN_MCP_TOOL_DOCS, type BuiltinToolDoc, type BuiltinToolParamDoc } from "./builtin-mcp-tool-reference.js"

export type { BuiltinToolDoc, BuiltinToolParamDoc }

export interface BuiltinToolEntry {
  name: string
  description: string
  doc?: BuiltinToolDoc
}

export interface BuiltinMcpGroup {
  key: string
  title: string
  scope: string
  tools: BuiltinToolEntry[]
}

export const BUILTIN_MCP_MANIFEST_VERSION = 1

function withDocs(groupKey: string, tools: Omit<BuiltinToolEntry, "doc">[]): BuiltinToolEntry[] {
  return tools.map((t) => {
    const doc = BUILTIN_MCP_TOOL_DOCS[groupKey]?.[t.name]
    return { ...t, ...(doc ? { doc } : {}) }
  })
}

export function getBuiltinMcpManifest(): BuiltinMcpGroup[] {
  return [
    {
      key: "lk-harness",
      title: "LK Harness 工具",
      scope: "所有用户可用",
      tools: withDocs("lk-harness", [
        { name: "send_image", description: "发送本地图片到飞书/微信。" },
        { name: "send_file", description: "发送本地文件到飞书/微信。" },
        { name: "send_question", description: "向用户提问并给出选项按钮，支持单选 / 多选、一次问多道；发完默认原地等用户答完。" },
        { name: "send_form", description: "发一张通用表单卡让用户一次填多项（飞书群聊/私聊）：字段表定类型、必填和选项，一次提交整表，答案直接回给调用方。" },
        { name: "withdraw_question", description: "撤回本轮自己发出、不再需要的题（按 send_question 返回的题号）。" },
        { name: "render_branch_diff", description: "生成分支对比单文件 HTML，返回本地绝对路径。" },
        { name: "set_session_title", description: "给应用内对话的新会话起标题（会话还没有标题时由提示词提醒调用，已有标题不覆盖）。" },
        { name: "send_result", description: "提交独立定时任务本次运行的结果。仅 task 端点（独立运行的定时任务）。" },
      ]),
    },
    {
      key: "lk-harness-schedule",
      title: "LK Harness AI 自排程",
      scope: "仅主用户的会话 / 项目会话可用",
      tools: withDocs("lk-harness-schedule", [
        { name: "schedule_create", description: "给自己排一个定时任务（限次数 / 过期，到点自动执行）。" },
        { name: "schedule_list", description: "列出本会话名下的 AI 排程。" },
        { name: "schedule_cancel", description: "取消本会话名下的一个 AI 排程。" },
      ]),
    },
    {
      key: "lk-harness-memory",
      title: "LK Harness 会话记忆与历史",
      scope: "交互会话可用（独立定时任务、访客会话没有）",
      tools: withDocs("lk-harness-memory", [
        { name: "memory_save", description: "记一条当前会话的记忆（同名覆盖更新）。" },
        { name: "memory_read", description: "读出当前会话的全部记忆。" },
        { name: "memory_delete", description: "删掉当前会话的一条记忆。" },
        { name: "history_search", description: "在当前会话更早的聊天记录里按关键词搜。" },
        { name: "history_read", description: "按序号读当前会话的历史原文（含前后几条）。" },
      ]),
    },
    {
      key: "lk-harness-loop",
      title: "LK Harness 连续对话",
      scope: "仅开着「单次请求连续对话」的会话可用",
      tools: withDocs("lk-harness-loop", [
        { name: "send_reply", description: "发出对用户的回复；连续对话里用户只看得到它发出的内容。" },
      ]),
    },
    {
      key: "lk-harness-project",
      title: "LK Harness 项目工具",
      scope: "仅项目会话可用",
      tools: withDocs("lk-harness-project", [
        { name: "project_register_artifact", description: "登记项目最近产物（只写元数据）。" },
        { name: "project_update", description: "更新项目元数据。" },
        { name: "project_get", description: "查询项目（含节点摘要）。" },
        { name: "project_get_node", description: "取某节点全文（含完整提示词）。" },
      ]),
    },
    {
      key: "lk-harness-admin",
      title: "LK Harness 自管理",
      scope: "仅主用户可用",
      tools: withDocs("lk-harness-admin", [
        { name: "manage_agent", description: "管理 Agent 生命周期。" },
        { name: "manage_mcp", description: "管理 Agent 挂载的 MCP。" },
        { name: "manage_rules", description: "管理 Harness 规则。" },
        { name: "manage_skills", description: "管理 Harness Agent Skills。" },
        { name: "manage_tasks", description: "管理定时任务。" },
        { name: "manage_project", description: "管理项目和项目相关配置（建 / 查 / 改 / 归档 / 删项目，常用仓库，项目模板，存放位置、GitLab 等设置；带操作手册 help，仅主用户）。" },
        { name: "manage_workspace", description: "管理工作目录。" },
      ]),
    },
  ]
}
