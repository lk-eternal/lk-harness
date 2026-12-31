export interface BuiltinToolParamDoc {
  name: string
  required?: boolean
  type?: string
  description?: string
  enumValues?: string[]
}

export interface BuiltinToolDoc {
  summary: string
  params: BuiltinToolParamDoc[]
  example?: string
  notes?: string
}

/** 设置页内置 MCP 详情（与 register*Tools 的 Zod 语义对齐，供 UI 展示） */
export const BUILTIN_MCP_TOOL_DOCS: Record<string, Record<string, BuiltinToolDoc>> = {
  "lk-harness": {
    send_image: {
      summary: "发送本地图片到飞书/微信。",
      params: [
        { name: "image_path", required: true, type: "string", description: "图片绝对路径" },
        { name: "message_id", type: "string", description: "回复某条消息时传入其 message_id" },
      ],
    },
    send_file: {
      summary: "发送本地文件到飞书/微信。",
      params: [
        { name: "file_path", required: true, type: "string", description: "文件绝对路径" },
        { name: "file_name", type: "string", description: "用户看到的文件名（带扩展名），默认取 file_path 的文件名" },
        { name: "message_id", type: "string", description: "回复模式可选" },
      ],
    },
    send_question: {
      summary: "向用户提问并给出选项按钮（飞书交互卡片 / 应用内卡片）。默认单选；multi_select=true 为多选。可一次问多道题，发完默认原地等用户答完，答案直接作为本次调用的返回。",
      params: [
        { name: "text", type: "string", description: "问题题目，简练，不要在题目里写结论。只问一道时和 options 一起用" },
        { name: "options", type: "string[]", description: "1–10 个选项，无需序号；多选时选项文本里不要含「、」" },
        { name: "multi_select", type: "boolean", description: "true = 多选：用户勾选多个选项后点「提交」，收到的答案是被选中的选项按题目顺序用「、」连起来；默认 false（点一个就作答）" },
        { name: "questions", type: "{ text, options, multi_select? }[]", description: "一次问多道题（最多 8 道），和 text / options 二选一；这批题都答完才一起返回" },
        { name: "wait_seconds", type: "number", description: "发完后原地等用户作答的秒数，默认 180，上限 240（引擎的单次调用超时更短时自动收紧，如 Cursor SDK 引擎实际最多约 50 秒）；0 = 不等，发完就返回（答案在本轮结束后作为消息交给 AI）" },
        { name: "message_id", type: "string", description: "回复模式可选" },
      ],
      notes: "每道题发出后返回题号（本轮内从 1 起），用 withdraw_question 撤回时要用。微信是纯文本选项，没有题号。原地等待时：答完 → 答案作为返回；用户直接打字 → 返回已选答案和被关掉的题，新消息下一轮交给 AI；到点没答完 → 返回「没有答完」，题仍然有效；要等本轮的题都选完、AI 结束本轮后，答案才作为一条消息交给它，答了一部分的不会先交。独立定时任务、微信没有原地等待，发完就返回。用户每道题还能点灰字「跳过」（回答显示为「[用户选择跳过，不想回答这道题]」，不要追问）或手动输入选项里没有的回答，所以不用自己加「其他」「跳过」选项，回答可能不在选项里。",
    },
    send_form: {
      summary: "发一张通用表单卡让用户一次填多项（仅飞书群聊/私聊有卡，应用内不支持，微信降级为文本）。适合一次收集多个结构化参数；只选一个答案时用 send_question。",
      params: [
        { name: "title", required: true, type: "string", description: "表单卡标题，如「表单查询」" },
        { name: "fields", required: true, type: "{ key, label, type, required?, multiline?, placeholder?, default?, options? }[]", description: "字段表（最多 10 个）：key 是提交值里的键名（字母开头、整表唯一）；type=text 文本框 / select 单选下拉 / multi_select 多选下拉；text 字段 multiline=true 为多行文本框（回车换行）；required=true 必填；options 给单选多选用，每项 {label, value} 或纯字符串" },
        { name: "submit_label", type: "string", description: "提交按钮文字，缺省「提交」" },
        { name: "submit_by_anyone", type: "boolean", description: "true=群里任何人能提交；缺省只有本轮发言人本人和管理员能提交" },
        { name: "wait_seconds", type: "number", description: "发完默认原地等用户提交（默认 180、上限 240，引擎超时会自动收紧）：提交后答案（逐项标签：值 + 按 key 的参数 JSON）就是本次返回；0 = 不等，答案在本轮结束后作为消息交给你" },
        { name: "message_id", type: "string", description: "回复模式可选" },
      ],
      notes: "填了必填项才能提交，提交值不在选项内会被拒。用户改用打字回复则表单关闭。独立定时任务没有原地等待，提交后答案作为消息投进任务会话。访客会话也挂了这个工具。",
    },
    withdraw_question: {
      summary: "撤回本轮自己用 send_question 发出、不再需要的题。",
      params: [
        { name: "numbers", required: true, type: "number[]", description: "要撤回的题号（send_question 返回的题号），可以一次撤多道" },
      ],
      notes: "只能撤本轮发出的题，撤掉的题收起选项并标「AI 已撤回」，不再占着本轮的答案。用户已经作答的题不撤，答案照常交给 AI。微信和独立定时任务发的题撤不了。",
    },
    render_branch_diff: {
      summary: "生成分支对比单文件 HTML，返回本地绝对路径；配合 send_file 发送。",
      params: [
        { name: "repo_path", required: true, type: "string", description: "Git 仓库根目录" },
        { name: "base_ref", type: "string", description: "基线分支或 commit，默认 HEAD" },
        { name: "compare_ref", type: "string", description: "对比分支或 commit" },
      ],
    },
    set_session_title: {
      summary: "给应用内对话的新会话起标题（对话页里显示的会话名）。",
      params: [
        { name: "title", required: true, type: "string", description: "标题，不超过 16 个字，与用户消息同一种语言，只写主题，不加引号和标点" },
      ],
      notes: "省掉了「单独花一次请求让模型总结标题」：新会话没有标题时，每轮提示词会提醒 AI 先调用它，标题随本轮一起起好。会话已经有标题（用户改过名、或已经起过）时忽略，不覆盖；项目会话的名字就是项目名，其他渠道没有会话标题，都不用调。AI 一直没起时，约 2 分钟后用第一条消息的开头当标题。",
    },
    send_result: {
      summary: "提交独立定时任务本次运行的结果。仅 /mcp-task 端点。",
      params: [
        { name: "text", type: "string", description: "结果正文（Markdown）；quiet=true 时可省略" },
        { name: "quiet", type: "boolean", description: "true = 没什么要汇报的，不发消息" },
      ],
      notes: "结果按任务的通知方式送达：不通知 / 通知 AI（投进所选会话并唤醒它）/ 通知我（以 AI 口吻发给用户）。没调用也一样静默，不会再给用户补发提示。",
    },
  },
  "lk-harness-schedule": {
    schedule_create: {
      summary: "给自己排一个定时任务，到点自动执行。绑定调用它的会话。",
      params: [
        { name: "name", required: true, type: "string", description: "排程名称" },
        { name: "prompt", required: true, type: "string", description: "到点要执行的内容（自包含；fresh 模式下写明什么情况下才汇报）" },
        { name: "every_minutes", type: "number", description: "每隔多少分钟触发一次，与 cron 二选一" },
        { name: "cron", type: "string", description: "cron 表达式（5 段，本地时区），与 every_minutes 二选一" },
        { name: "mode", type: "enum", enumValues: ["fresh", "session"], description: "fresh（默认）：每次新 Agent 执行，有结论才投回本会话，没事可报时可以静默；session：到点提醒本会话自己做" },
        { name: "max_runs", type: "number", description: "最多触发几次，与 expires_in_hours 二选一必填" },
        { name: "expires_in_hours", type: "number", description: "多少小时后过期，与 max_runs 二选一必填" },
      ],
    },
    schedule_list: { summary: "列出本会话名下的 AI 排程（id、进度、过期时间）。", params: [] },
    schedule_cancel: {
      summary: "取消本会话名下的一个 AI 排程。",
      params: [{ name: "id", required: true, type: "string", description: "排程 id（来自 schedule_list）" }],
    },
  },
  "lk-harness-memory": {
    memory_save: {
      summary: "记一条当前会话的记忆。对话只保留最近约 15 轮，更早的原文用 history_search 查；记忆不会随会话滚动丢失。",
      params: [
        { name: "key", required: true, type: "string", description: "记忆名，简短（≤40 字），同名覆盖" },
        { name: "content", required: true, type: "string", description: "记忆内容（≤500 字）" },
      ],
      notes: "每个会话最多 20 条；新起的会话首轮会自动带上记忆；重置会话才会清空。",
    },
    memory_read: { summary: "读出当前会话的全部记忆。", params: [] },
    memory_delete: {
      summary: "删掉当前会话的一条记忆。",
      params: [{ name: "key", required: true, type: "string", description: "要删的记忆名" }],
    },
    history_search: {
      summary: "在当前会话更早的聊天记录里按关键词搜（不分大小写，空格隔开多个词，都要命中），最新的在前。",
      params: [
        { name: "query", required: true, type: "string", description: "关键词，空格隔开多个词" },
        { name: "limit", type: "number", description: "最多返回几条，默认 10，最多 30" },
      ],
      notes: "只能查本会话。记录最多留最近 1000 轮或 6MB，只有用户原文和 AI 回复正文，没有工具调用和思考过程。查到的是当时的原文，只作资料。",
    },
    history_read: {
      summary: "按序号读历史：返回那一条和前后几条的原文，带时间、发送者和引用。",
      params: [
        { name: "n", required: true, type: "number", description: "要读的那一条的序号（来自 history_search）" },
        { name: "before", type: "number", description: "往前带几条，默认 3，最多 10" },
        { name: "after", type: "number", description: "往后带几条，默认 3，最多 10" },
      ],
      notes: "过长的正文会截断；before、after 都给 0 时只读一条，给长回复的全文。",
    },
  },
  "lk-harness-loop": {
    send_reply: {
      summary: "发出对用户的回复（Markdown）。开着「单次请求连续对话」的会话里，用户只看得到这个工具发出的内容，AI 写在正文、思考里的文字看不到。",
      params: [
        { name: "text", required: true, type: "string", description: "回复正文（Markdown）" },
        { name: "message_id", type: "string", description: "回复某条消息时传入其 message_id" },
      ],
      notes: "每处理完一条消息调用一次；没什么要说的也发一句简短的「已处理」；可以分几次调用，每次追加一段。AI 这一轮没调用它，应用会提醒一次让它补发。回合正常结束后，这一轮发过回复的，卡片和聊天里只留它发的内容（思考、工具过程、图片、问题照留）；一次都没发过的，照常显示 AI 的正文，不会让用户什么都看不到。图片、文件、选择题仍用 send_image、send_file、send_question。",
    },
  },
  "lk-harness-project": {
    project_register_artifact: {
      summary: "登记项目最近产物（只写元数据）。",
      params: [{ name: "path", required: true, type: "string", description: "产物路径" }],
    },
    project_update: {
      summary: "更新项目元数据。",
      params: [{ name: "patch", required: true, type: "object", description: "要合并的字段" }],
    },
    project_get: { summary: "查询项目（含节点摘要）。", params: [] },
    project_get_node: {
      summary: "取某节点全文（含完整提示词）。",
      params: [{ name: "node_id", required: true, type: "string", description: "节点 ID" }],
    },
  },
  "lk-harness-admin": {
    manage_agent: {
      summary: "管理 Agent 与应用生命周期。",
      params: [
        {
          name: "action",
          required: true,
          type: "enum",
          enumValues: ["status", "stop", "restart", "reset", "clean", "launch"],
          description:
            "status：查询 Daemon/Agent/队列/定时任务。stop：停止全部会话的 Agent（全局）。restart：重启整个应用（全局）。reset：只重置调用者所在会话的上下文，认不出调用者会报错且不重置任何会话。clean：清空全局消息队列。launch：新建临时工作目录会话并入队首条消息。",
        },
        { name: "message", required: false, type: "string", description: "launch 时必填：首轮交给 Agent 的任务说明。" },
      ],
      example: "manage_agent({ action: \"launch\", message: \"检查服务器状态\" })",
    },
    manage_mcp: {
      summary: "管理 LK Harness Agent 挂载的 MCP 服务器。",
      params: [
        {
          name: "action",
          required: true,
          type: "enum",
          enumValues: ["list", "add", "delete"],
          description: "list：列出。add：添加或更新。delete：删除。",
        },
        { name: "name", type: "string", description: "add/delete 必填：MCP 服务器名称（内置 lk-harness* 不可覆盖）" },
        { name: "config", type: "string", description: "add 必填：服务器配置 JSON（command/args/url 等）" },
      ],
    },
    manage_rules: {
      summary: "管理 Harness 规则。",
      params: [
        {
          name: "action",
          required: true,
          type: "enum",
          enumValues: ["list", "read", "save", "delete"],
          description: "list：列出。read：读取。save：创建或覆盖。delete：删除。",
        },
        { name: "name", type: "string", description: "read/save/delete 必填：规则 id 或文件名（如 my-rule.mdc）" },
        { name: "content", type: "string", description: "save 必填：规则正文（含 frontmatter 可选）" },
      ],
    },
    manage_skills: {
      summary: "管理 Harness Agent Skills。",
      params: [
        {
          name: "action",
          required: true,
          type: "enum",
          enumValues: ["list", "read", "save", "delete"],
          description: "list：列出。read：读取 SKILL.md。save：创建或覆盖。delete：删除。",
        },
        { name: "name", type: "string", description: "read/save/delete 必填：技能目录名" },
        { name: "content", type: "string", description: "save 必填：SKILL.md 全文" },
      ],
    },
    manage_tasks: {
      summary: "管理全局定时任务（和设置页里的一样）。不是「给当前会话定时」：那用 schedule_create。",
      notes: "建的任务一律是「独立运行 + 通知我」，没有别的交付方式可选：到点由全新 Agent 执行（不占用任何会话的上下文），用 send_result 提交结果，结果以 AI 口吻发给用户、不唤醒 Agent，没提交就静默。新建时通道默认是调用者所在的通道，任务按这个通道的规则运行、结果也从它发出：飞书发到主用户私聊（chat_id 可指定飞书会话 / 群 ID），微信发到主用户私聊，应用内发到这个任务专属的会话（没有就自动创建，一个任务一个）。模型默认写入通道现在的供应商 + 主模型，AI 不用选。换通道 / 换模型要用户在设置页改。更新旧版交付方式的任务时会一并改成「独立运行 + 通知我」。创建 / 修改 / 启用后返回任务实际的去向和模型。",
      params: [
        {
          name: "action",
          required: true,
          type: "enum",
          enumValues: ["list", "add", "update", "delete", "toggle"],
          description: "list：列出。add：新建。update：改字段。delete：删除。toggle：切换启用。",
        },
        { name: "id", type: "string", description: "update/delete/toggle 必填：任务 ID" },
        { name: "name", type: "string", description: "add 必填：显示名称" },
        { name: "cron", type: "string", description: "add 必填；update 可选：cron 表达式" },
        { name: "content", type: "string", description: "add 必填；update 可选：给独立 Agent 的任务指令，到点它照做并用 send_result 提交结果" },
        { name: "enabled", type: "boolean", description: "add 默认 true；update 可选" },
        { name: "chat_id", type: "string", description: "飞书会话（群）ID，结果发到那个会话；不填 = 主用户私聊。只对飞书通道有效，别的通道填了会报错；update 时传空串 = 改回主用户私聊" },
      ],
    },
    manage_project: {
      summary: "管理项目和项目相关的全部配置（仅主用户）：建 / 查 / 改 / 归档 / 删项目，常用代码仓库，项目模板，项目存放位置、Git 基本原则、GitLab。用户用自然语言说就行，不用去设置页。",
      notes: "AI 拿不准怎么做时先 action=help：里面有概念、建项目的完整流程、怎么引导新手用户、各项配置怎么做，不带 topic 时还会列出当前配了什么、还缺什么。GitLab Token 等密钥只显示打码，AI 不会回显。改模板立即对所有在用它的项目生效。\n创建流程：先 templates 看模板和必填项（要接代码再 repos），按用户的话整理参数，信息不够就问；创建前把内容发给用户确认，确认后再 create。create 必须指定 bindings（项目接入哪些消息通道、用什么方式，没有默认值，不给会报错）：先用 channels 看当前所在通道和可接入的通道，用户没说清楚就先问他；每项 {channel_id, mode}：inline 接该通道的主聊天（不建群），group 新建飞书独立群并把用户拉入群，bind 绑定已有飞书群（还要 group_chat_id）。一个项目可以同时接多个通道，每个通道各自一条独立会话；飞书 / 微信里只能接自己所在的通道，应用内对话里可以接任何通道。项目按消息通道隔离：只有接入了的通道里才看得到、管得了（list / get / update 等都只面对当前通道的项目），已建项目可用 bind / unbind 增减接入。建完不会进入项目会话（当前对话不受影响），逐个通道如实告诉用户结果：主聊天的项目用户需要时自己进入（应用里在项目列表点开，飞书/微信里发 /p use <项目 ID>），群里的项目到群里协作。应用内、飞书、微信的主用户私聊都可以用。",
      params: [
        {
          name: "action",
          required: true,
          type: "enum",
          enumValues: [
            "help", "list", "get", "create", "update", "archive", "delete", "channels", "bind", "unbind",
            "templates", "template_save", "template_delete", "repos", "repo_save", "repo_remove", "settings", "settings_set",
          ],
          description: "help：操作手册（先读）。list / get：列出当前通道的项目 / 看一个项目（含它接入的聊天）。channels：看当前所在通道和可接入的通道（各自能用什么方式）。create：创建项目。bind / unbind：给项目补接入 / 取消接入某个通道上的入口。update：改项目资料。archive：归档或取消归档。delete：删除项目（删除前须向用户确认）。templates：列出项目模板（给 template_id 看详情）。template_save / template_delete：新建或修改 / 删除模板。repos：列出常用代码仓库。repo_save / repo_remove：登记或修改 / 移除仓库。settings / settings_set：查看 / 修改项目设置。",
        },
        { name: "topic", type: "enum", enumValues: ["overview", "create", "repos", "templates", "settings", "manage"], description: "help 可选：不给是总览（含建项目完整流程和当前状态），其余是各块细节" },
        { name: "project_id", type: "string", description: "get / update / archive / bind / unbind / delete 必填：项目 ID" },
        { name: "archived", type: "boolean", description: "archive 必填：true 归档，false 取消归档" },
        { name: "name", type: "string", description: "create 必填：项目名称；update：新名称" },
        { name: "template_id", type: "string", description: "create 必填：模板 ID（先用 templates 查）；template_save 修改 / template_delete / templates 看详情时也用它" },
        { name: "action_id", type: "string", description: "templates 带 template_id 时可选：看某个快捷操作的提示词全文" },
        { name: "goal", type: "string", description: "create 可选：项目目标；update：新目标" },
        { name: "fields", type: "object", description: "create：模板要填的信息，键是字段名、值是内容，必填项必须给；update：项目信息键值，合并写入，值为空字符串删掉这一项" },
        { name: "repo", type: "object", description: "repo_save / repo_remove：{ repo_path, base_branch?, test_branch?, develop_branch?, clone? }。基线分支本地仓库不给会自动识别，远程必须给；clone 默认 true" },
        { name: "template", type: "object", description: "template_save：{ name, description?, needs_repo?, work_branch?, fields?[{label, placeholder?, required?, multiline?}], actions?[{id?, label, prompt?}] }。新建 name 必填；修改只给要改的项，fields / actions 给了就是完整新列表" },
        { name: "settings", type: "object", description: "settings_set：{ worktree_root?, git_principles?, reset_git_principles?, gitlab_host?, gitlab_token?, flow_hub_url?, flow_hub_token?, flow_hub_author? }，只给要改的项，空字符串表示清空 / 关闭 / 恢复默认" },
        { name: "repos", type: "object[]", description: "create 可选：要接入的代码仓库，每项 { repo_path, base_branch, test_branch?, develop_branch? }（后两个可选，不给用常用仓库登记里的；只有接代码仓库的模板才有效）" },
        { name: "work_branch", type: "enum", enumValues: ["new", "base", "test", "develop"], description: "create 可选：克隆副本停在哪个分支；不给用模板默认" },
        { name: "feature_branch", type: "string", description: "create 可选：work_branch 为 new 时的分支名，不填自动生成" },
        { name: "story_url", type: "string", description: "create 可选：项目链接" },
        { name: "related_docs", type: "string", description: "create 可选：相关文档" },
        { name: "folder", type: "string", description: "create 可选：用已有文件夹当项目目录（绝对路径），只有不接代码仓库的模板可用" },
        { name: "bindings", type: "object[]", description: "create / bind 必填（没有默认值），unbind 放一项：项目接入的通道和方式，每项 { channel_id, mode: inline|group|bind, group_chat_id? }。inline 接该通道的主聊天（不建群），group 新建飞书独立群并拉用户入群，bind 绑定已有飞书群（要给 group_chat_id，oc_ 开头，机器人要已经在群里）；unbind 时 inline=主聊天，group / bind=专属群。先用 channels 看可选的通道；飞书 / 微信里只能接自己所在的通道，应用内对话里可以接任何通道" },
      ],
    },
    manage_workspace: {
      summary: "查询或请求切换全局工作目录。",
      params: [
        {
          name: "action",
          required: true,
          type: "enum",
          enumValues: ["get", "set"],
          description: "get：当前目录。set：请求切换（主用户须在私聊卡片批准后才生效）。",
        },
        { name: "dir", type: "string", description: "set 必填：目标目录绝对路径" },
      ],
    },
  },
}

export function getBuiltinToolDoc(groupKey: string, toolName: string): BuiltinToolDoc | undefined {
  return BUILTIN_MCP_TOOL_DOCS[groupKey]?.[toolName]
}
