/**
 * 通用表单卡（send_form）：字段表归一校验、建卡结构、提交回调（校验、权限、三种交付）。
 * 回调直接驱动 daemon 里真实的 handleCardAction / handleGenericFormSubmit，队列是真实的文件队列。
 */
import * as fs from "node:fs"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => {
  const dir = (require("node:fs") as typeof import("node:fs")).mkdtempSync(
    (require("node:path") as typeof import("node:path")).join((require("node:os") as typeof import("node:os")).tmpdir(), "claw-gform-"),
  )
  process.env.APP_DATA_DIR = dir
  return { dir }
})

import {
  channels, endQuestionRound, genericFormWaitTarget, genericForms, handleCardAction,
  questionRounds, questionWaits,
} from "../src/daemon.js"
import { clearAllQueueMessages, getQueueMessages, initFileQueue } from "../src/file-queue.js"
import {
  formatGenericFormAnswer, normalizeGenericFormSpec, validateGenericFormValues,
  type GenericFormSpec,
} from "../src/shared/generic-form.js"
import { LarkSender } from "../src/shared/lark-core.js"

type El = Record<string, any>
const CH = "ch_gform_test"
const CHAT = `${CH}|oc_gform_test`
const SESSION = `${CHAT}::D:\\ws\\gform-test`
const OWNER = "ou_gform_owner"

const SPEC: GenericFormSpec = {
  title: "表单查询",
  fields: [
    { key: "student_id", label: "学号", type: "text", required: true },
    { key: "order_no", label: "订单号", type: "text" },
    { key: "query_type", label: "查询类型", type: "select", required: true, options: [{ label: "全部", value: "all" }, { label: "课节", value: "lesson" }] },
    { key: "tags", label: "标签", type: "multi_select", options: [{ label: "含回放", value: "replay" }, { label: "含作业", value: "homework" }] },
  ],
}
const GOOD_VALUES: El = { student_id: " S123 ", order_no: "", query_type: "lesson", tags: ["homework", "replay"] }
const GOOD_ANSWER = [
  "用户已提交表单《表单查询》：",
  "",
  "- 学号：S123",
  "- 订单号：（空）",
  "- 查询类型：课节",
  "- 标签：含回放、含作业",
  "",
  '参数：{"student_id":"S123","order_no":"","query_type":"lesson","tags":["homework","replay"]}',
].join("\n")

const rt: any = {
  cfg: { id: CH, name: "gform-test", type: "feishu", mainUserEnabled: false, mainUserChatId: "", workspaceDir: "" },
  sender: { patchCard: vi.fn(async () => true) },
  lastP2pChatId: null,
  bindArmed: false,
}

let seq = 0
const queued = () => getQueueMessages().map((m) => m.preview)

function seedForm(over: Partial<El> = {}) {
  const formId = `form_${++seq}`
  const entry: El = {
    formId, messageId: `om_gform_${seq}`, sessionKey: SESSION, chatKey: CHAT,
    owner: OWNER, round: questionRounds.current(SESSION), spec: SPEC, createdAt: Date.now(), ...over,
  }
  genericForms.set(formId, entry)
  return entry
}

const submit = (entry: El, formValue: El | undefined, operatorOpenId: string = OWNER) =>
  handleCardAction(rt, {
    messageId: entry.messageId, chatId: "oc_gform_test", operatorOpenId, formValue,
    value: { kind: "generic_form", formId: entry.formId, sk: SESSION },
  } as any) as Promise<El>

function findElements(card: unknown, tag: string): El[] {
  const out: El[] = []
  const walk = (x: unknown) => {
    if (Array.isArray(x)) return x.forEach(walk)
    if (x && typeof x === "object") {
      const el = x as El
      if (el.tag === tag) out.push(el)
      Object.values(el).forEach(walk)
    }
  }
  walk(card)
  return out
}

beforeAll(() => { initFileQueue() })
afterAll(() => { fs.rmSync(h.dir, { recursive: true, force: true }) })
beforeEach(() => {
  clearAllQueueMessages()
  channels.set(CH, rt)
  questionRounds.end(SESSION)
  questionRounds.setOwner(SESSION, undefined)
  genericForms.clear()
})
afterEach(() => {
  questionWaits.cancel(SESSION)
  genericForms.clear()
  channels.delete(CH)
})

describe("字段表归一", () => {
  it("字符串选项简写展开成 label=value；多余空白收掉", () => {
    const r = normalizeGenericFormSpec({
      title: " 表单查询 ",
      fields: [{ key: "kind", label: " 类型 ", type: "select", options: ["全部", "课节"] }],
    })
    expect(r.ok).toBe(true)
    if (r.ok) {
      expect(r.spec.title).toBe("表单查询")
      expect(r.spec.fields[0]).toMatchObject({ key: "kind", label: "类型", options: [{ label: "全部", value: "全部" }, { label: "课节", value: "课节" }] })
    }
  })

  it("text 带 multiline 保留标记；非 text 带 multiline 报错", () => {
    const r = normalizeGenericFormSpec({
      title: "t",
      fields: [{ key: "ids", label: "学号", type: "text", multiline: true }],
    })
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.spec.fields[0]).toMatchObject({ key: "ids", multiline: true })
    expect(normalizeGenericFormSpec({
      title: "t",
      fields: [{ key: "a", label: "一", type: "select", multiline: true, options: ["x"] }],
    })).toMatchObject({ ok: false, error: expect.stringContaining("multiline 只有 text") })
  })

  it("key 不合法、重复、单选没有选项、default 不在选项里：逐个报错说清", () => {
    expect(normalizeGenericFormSpec({ title: "t", fields: [{ key: "1bad", label: "x", type: "text" }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("key 不合法") })
    expect(normalizeGenericFormSpec({
      title: "t",
      fields: [
        { key: "a", label: "一", type: "text" },
        { key: "a", label: "二", type: "text" },
      ],
    })).toMatchObject({ ok: false, error: expect.stringContaining("重复") })
    expect(normalizeGenericFormSpec({ title: "t", fields: [{ key: "a", label: "一", type: "select" }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("必须给 options") })
    expect(normalizeGenericFormSpec({
      title: "t",
      fields: [{ key: "a", label: "一", type: "select", default: "nope", options: [{ label: "甲", value: "a" }] }],
    })).toMatchObject({ ok: false, error: expect.stringContaining("default 不在 options") })
    expect(normalizeGenericFormSpec({ title: "t", fields: [{ key: "a", label: "一", type: "text", options: ["x"] }] }))
      .toMatchObject({ ok: false, error: expect.stringContaining("不要传 options") })
  })
})

describe("提交值校验和答案文本", () => {
  it("必填没填、单选值不在选项内：整表不收并说清是哪一项", () => {
    expect(validateGenericFormValues(SPEC, { ...GOOD_VALUES, student_id: "  " }))
      .toEqual({ ok: false, reason: "请填写「学号」" })
    expect(validateGenericFormValues(SPEC, { ...GOOD_VALUES, query_type: "nope" }))
      .toEqual({ ok: false, reason: "「查询类型」的值不在选项内，请重新选择" })
    expect(validateGenericFormValues(SPEC, undefined))
      .toEqual({ ok: false, reason: "请填写「学号」" })
  })

  it("单选没选但字段表给了 default：用 default 作提交值", () => {
    const spec: GenericFormSpec = {
      title: "t",
      fields: [{ key: "k", label: "类型", type: "select", default: "all", options: [{ label: "全部", value: "all" }, { label: "课节", value: "lesson" }] }],
    }
    expect(validateGenericFormValues(spec, {})).toEqual({ ok: true, values: { k: "all" } })
  })

  it("多行文本值带换行原样保留在提交值和参数 JSON 里", () => {
    const spec: GenericFormSpec = {
      title: "t",
      fields: [{ key: "ids", label: "学号", type: "text", multiline: true }],
    }
    const checked = validateGenericFormValues(spec, { ids: " 123\n456\n" })
    expect(checked).toEqual({ ok: true, values: { ids: "123\n456" } })
    if (checked.ok) {
      const answer = formatGenericFormAnswer(spec, checked.values)
      expect(answer).toContain("学号：123\n456")
      expect(answer).toContain('"ids":"123\\n456"')
    }
  })

  it("答案文本：逐项给人看（选项显 label、多选按选项表顺序），末尾带按 key 的参数 JSON", () => {
    const checked = validateGenericFormValues(SPEC, GOOD_VALUES)
    expect(checked.ok).toBe(true)
    if (checked.ok) expect(formatGenericFormAnswer(SPEC, checked.values)).toBe(GOOD_ANSWER)
  })
})

describe("建卡结构", () => {
  it("一整张表单：文本/单选/多选字段都在，提交按钮回调带 formId", () => {
    const card = LarkSender.buildGenericFormCard(SPEC, "form_x", SESSION)
    // 标题走我们自己的横幅样式，不用飞书彩色 header；小叉与横幅同一行（首行是 column_set）
    expect(card.header).toBeUndefined()
    expect(JSON.stringify(card.body.elements[0])).toContain("表单查询")
    expect(JSON.stringify(card.body.elements[0])).toContain('"kind":"dismiss"')
    // 小叉带 formId：点叉时靠它认领登记，不依赖发送回填的消息 ID
    expect(JSON.stringify(card.body.elements[0])).toContain('"formId":"form_x"')
    expect(findElements(card, "form")).toHaveLength(1)
    const names = [...findElements(card, "input"), ...findElements(card, "select_static"), ...findElements(card, "multi_select_static")].map((e) => e.name)
    expect(names).toEqual(["student_id", "order_no", "query_type", "tags"])
    // 下拉标签行：必填的拼红星（飞书不给没自带 label 的下拉挂星），选填的不拼
    const md = findElements(card, "markdown").map((e) => e.content)
    expect(md).toContain("查询类型<font color='red'>*</font>")
    expect(md).toContain("标签")
    const submitBtn = findElements(card, "button").find((b) => b.name === "submit")!
    expect(submitBtn.form_action_type).toBe("submit")
    expect(submitBtn.behaviors[0].value).toMatchObject({ kind: "generic_form", formId: "form_x", sk: SESSION })
  })

  it("multiline 文本字段渲染多行输入框，普通文本不设多行属性", () => {
    const card = LarkSender.buildGenericFormCard({
      title: "t",
      fields: [
        { key: "a", label: "甲", type: "text", multiline: true },
        { key: "b", label: "乙", type: "text" },
      ],
    }, "form_m")
    const inputs = findElements(card, "input")
    expect(inputs.map((e) => e.name)).toEqual(["a", "b"])
    expect(inputs[0]).toMatchObject({ input_type: "multiline_text", rows: 3, auto_resize: true, max_rows: 8 })
    expect(inputs[1].input_type).toBeUndefined()
  })
})

describe("提交回调", () => {
  it("这一轮还在跑：先只记下答案，轮末交给 Agent（只交一次）", async () => {
    const entry = seedForm()
    const r = await submit(entry, GOOD_VALUES)
    expect(r.toast).toMatchObject({ type: "success", content: expect.stringContaining("AI 说完后一起提交") })
    expect(entry.submittedText).toBe(GOOD_ANSWER)
    expect(queued()).toEqual([])

    endQuestionRound(SESSION)
    expect(queued()).toHaveLength(1)
    expect(queued()[0]).toContain("- 学号：S123")
    expect(queued()[0]).toContain('参数：{"student_id":"S123"')

    endQuestionRound(SESSION)
    expect(queued()).toHaveLength(1)
  })

  it("Agent 正原地等：提交直接作工具结果交回，不再排队", async () => {
    const entry = seedForm()
    const waiting = questionWaits.wait(SESSION, genericFormWaitTarget(entry), 60_000)
    const r = await submit(entry, GOOD_VALUES)
    expect(r.toast).toMatchObject({ type: "success", content: "已提交，正在通知 Agent" })
    expect(await waiting).toEqual({ kind: "answered", text: GOOD_ANSWER })
    expect(queued()).toEqual([])
  })

  it("提交时发表单那一轮已经结束（或没有轮次）：立刻排队交给 Agent", async () => {
    const entry = seedForm({ round: undefined })
    const r = await submit(entry, GOOD_VALUES)
    expect(r.toast).toMatchObject({ type: "success", content: "已提交，正在通知 Agent" })
    expect(queued()).toHaveLength(1)
    expect(queued()[0]).toContain("用户已提交表单《表单查询》")
  })

  it("登记里没有这张表：提示已过期，不入队", async () => {
    const r = await handleCardAction(rt, {
      messageId: "om_gform_gone", chatId: "oc_gform_test", operatorOpenId: OWNER, formValue: GOOD_VALUES,
      value: { kind: "generic_form", formId: "form_gone" },
    } as any) as Promise<El>
    expect(r.toast).toMatchObject({ type: "warning", content: expect.stringContaining("已过期") })
    expect(queued()).toEqual([])
  })

  it("不是被问的人提交：只提示，不记答案、不入队；改对人再交能成功", async () => {
    const entry = seedForm()
    const r = await submit(entry, GOOD_VALUES, "ou_someone_else")
    expect(r.toast).toMatchObject({ type: "warning", content: expect.stringContaining("请让他本人填写") })
    expect(entry.submittedText).toBeUndefined()
    expect(queued()).toEqual([])

    const ok = await submit(entry, GOOD_VALUES)
    expect(ok.toast.type).toBe("success")
    expect(entry.submittedText).toBe(GOOD_ANSWER)
  })

  it("submitByAnyone 的表：任何人都能交", async () => {
    const entry = seedForm({ spec: { ...SPEC, submitByAnyone: true } })
    const r = await submit(entry, GOOD_VALUES, "ou_anyone")
    expect(r.toast.type).toBe("success")
    expect(entry.submittedText).toBe(GOOD_ANSWER)
  })

  it("必填没填：提示补填且登记还开着，补完能成功", async () => {
    const entry = seedForm()
    const bad = await submit(entry, { ...GOOD_VALUES, student_id: "" })
    expect(bad.toast).toMatchObject({ type: "warning", content: "请填写「学号」" })
    expect(entry.submittedText).toBeUndefined()

    const ok = await submit(entry, GOOD_VALUES)
    expect(ok.toast.type).toBe("success")
  })

  it("重复提交：第二次只提示已提交，答案不被改写、不重复入队", async () => {
    const entry = seedForm({ round: undefined })
    await submit(entry, GOOD_VALUES)
    const again = await submit(entry, { ...GOOD_VALUES, student_id: "S999" })
    expect(again.toast).toMatchObject({ type: "info", content: "已提交，请稍候" })
    expect(entry.submittedText).toBe(GOOD_ANSWER)
    expect(queued()).toHaveLength(1)
  })
})

describe("点小叉关闭", () => {
  const dismiss = (entry: El, operatorOpenId: string = OWNER) =>
    handleCardAction(rt, {
      messageId: entry.messageId, chatId: "oc_gform_test", operatorOpenId,
      value: { kind: "dismiss", formId: entry.formId },
    } as any) as Promise<El>

  it("Agent 正原地等：点叉立即按关闭结算等待，登记关掉，不入队", async () => {
    const entry = seedForm()
    const waiting = questionWaits.wait(SESSION, genericFormWaitTarget(entry), 60_000)
    const r = await dismiss(entry)
    expect(JSON.stringify(r.card)).toContain("菜单已关闭")
    expect(await waiting).toEqual({ kind: "dismissed", text: "用户关闭了表单。" })
    expect(entry.closed).toBe(true)
    expect(queued()).toEqual([])
  })

  it("不是有权的人点叉：只提示，登记还开着、等待继续；改对人再关能结算", async () => {
    const entry = seedForm()
    const waiting = questionWaits.wait(SESSION, genericFormWaitTarget(entry), 60_000)
    const r = await dismiss(entry, "ou_someone_else")
    expect(r.toast).toMatchObject({ type: "warning", content: expect.stringContaining("请让他本人填写") })
    expect(r.card).toBeUndefined()
    expect(entry.closed).toBeUndefined()
    expect(questionWaits.has(SESSION)).toBe(true)

    const ok = await dismiss(entry)
    expect(JSON.stringify(ok.card)).toContain("菜单已关闭")
    expect(await waiting).toEqual({ kind: "dismissed", text: "用户关闭了表单。" })
    expect(entry.closed).toBe(true)
  })

  it("没有人在等（wait_seconds=0）：点叉只关登记，后续提交按已过期处理", async () => {
    const entry = seedForm({ round: undefined })
    const r = await dismiss(entry)
    expect(JSON.stringify(r.card)).toContain("菜单已关闭")
    expect(entry.closed).toBe(true)

    const late = await submit(entry, GOOD_VALUES)
    expect(late.toast).toMatchObject({ type: "warning", content: expect.stringContaining("已过期") })
    expect(queued()).toEqual([])
  })

  it("submitByAnyone 的表：任何人点叉都能关", async () => {
    const entry = seedForm({ spec: { ...SPEC, submitByAnyone: true } })
    await dismiss(entry, "ou_anyone")
    expect(entry.closed).toBe(true)
  })
})
