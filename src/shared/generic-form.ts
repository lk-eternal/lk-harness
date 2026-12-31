// ── 通用表单卡（send_form）：AI 发起、用户一次填多项、提交后答案回会话 ──────────────
// 字段表由调用方（AI）给出：每项有稳定的 key（提交值里的键名）、标签和类型。
// 本文件只管字段表的归一校验、提交值的校验和答案文本的拼装；发卡走 lark-core，
// 登记、回调、等待和投递走 daemon（与题卡同一套收口）。

export type GenericFormFieldType = "text" | "select" | "multi_select"

export interface GenericFormOption {
  label: string
  value: string
}

export interface GenericFormField {
  /** 提交值里的键名：字母开头、只含字母数字和下划线，整表唯一 */
  key: string
  label: string
  type: GenericFormFieldType
  required?: boolean
  /** 仅 text：true = 多行文本框（回车换行，可整段粘贴多行内容） */
  multiline?: boolean
  placeholder?: string
  /** 文本框的预填值；单选的默认选中项写 value */
  default?: string
  /** select / multi_select 必填：选项的显示文字和提交值 */
  options?: GenericFormOption[]
}

export interface GenericFormSpec {
  title: string
  fields: GenericFormField[]
  submitLabel?: string
  /** true = 群里任何人都能提交；缺省只有被问的那个人和管理员能提交（和题卡同一规则） */
  submitByAnyone?: boolean
}

/** AI 传进来的一行字段：options 既可以是 {label, value} 数组，也可以直接给字符串数组（label 和 value 同文） */
export interface GenericFormFieldInput {
  key?: string
  label?: string
  type?: string
  required?: boolean
  multiline?: unknown
  placeholder?: string
  default?: string
  options?: Array<string | { label?: string; value?: string }>
}

export const GENERIC_FORM_MAX_FIELDS = 10
export const GENERIC_FORM_MAX_OPTIONS = 20

const KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/
const FIELD_TYPES: readonly GenericFormFieldType[] = ["text", "select", "multi_select"]

type NormalizeResult = { ok: true; spec: GenericFormSpec } | { ok: false; error: string }

/** 把 AI（或端点调用方）传的表单描述收拢成一份合法的字段表；字段数、键名、选项都在这里定死上限 */
export function normalizeGenericFormSpec(input: {
  title?: unknown
  fields?: unknown
  submit_label?: unknown
  submit_by_anyone?: unknown
}): NormalizeResult {
  const title = typeof input?.title === "string" ? input.title.trim() : ""
  if (!title) return { ok: false, error: "title 必填" }
  const rawFields = Array.isArray(input?.fields) ? (input.fields as GenericFormFieldInput[]) : []
  if (rawFields.length === 0) return { ok: false, error: "fields 至少要有一项" }
  if (rawFields.length > GENERIC_FORM_MAX_FIELDS) {
    return { ok: false, error: `一次最多 ${GENERIC_FORM_MAX_FIELDS} 个字段，现在有 ${rawFields.length} 个` }
  }

  const fields: GenericFormField[] = []
  const seenKeys = new Set<string>()
  for (const [i, raw] of rawFields.entries()) {
    const at = `第 ${i + 1} 个字段`
    const key = typeof raw?.key === "string" ? raw.key.trim() : ""
    if (!KEY_RE.test(key)) return { ok: false, error: `${at}的 key 不合法（字母开头，只含字母、数字和下划线）` }
    if (seenKeys.has(key)) return { ok: false, error: `${at}的 key 和前面重复：${key}` }
    seenKeys.add(key)

    const label = typeof raw?.label === "string" ? raw.label.trim() : ""
    if (!label) return { ok: false, error: `${at}（key=${key}）缺少 label` }

    const type = raw?.type
    if (typeof type !== "string" || !(FIELD_TYPES as readonly string[]).includes(type)) {
      return { ok: false, error: `${at}（${label}）的 type 只能是 text / select / multi_select` }
    }
    const field: GenericFormField = { key, label: label.slice(0, 60), type: type as GenericFormFieldType }
    if (raw.required === true) field.required = true
    if (typeof raw.placeholder === "string" && raw.placeholder.trim()) field.placeholder = raw.placeholder.trim().slice(0, 100)
    if (typeof raw.default === "string" && raw.default) field.default = raw.default
    if (raw.multiline === true) {
      if (type !== "text") return { ok: false, error: `${at}（${label}）的 multiline 只有 text 字段可以设` }
      field.multiline = true
    }

    if (type === "text") {
      if (Array.isArray(raw.options) && raw.options.length > 0) {
        return { ok: false, error: `${at}（${label}）是文本字段，不要传 options` }
      }
    } else {
      const rawOptions = Array.isArray(raw.options) ? raw.options : []
      if (rawOptions.length === 0) return { ok: false, error: `${at}（${label}）是${type === "select" ? "单选" : "多选"}字段，必须给 options` }
      if (rawOptions.length > GENERIC_FORM_MAX_OPTIONS) {
        return { ok: false, error: `${at}（${label}）的 options 最多 ${GENERIC_FORM_MAX_OPTIONS} 个，现在有 ${rawOptions.length} 个` }
      }
      const options: GenericFormOption[] = []
      const seenValues = new Set<string>()
      for (const o of rawOptions) {
        const opt = typeof o === "string" ? { label: o.trim(), value: o.trim() } : { label: String(o?.label ?? "").trim(), value: String(o?.value ?? "").trim() }
        if (!opt.label || !opt.value) return { ok: false, error: `${at}（${label}）有选项缺了 label 或 value` }
        if (seenValues.has(opt.value)) return { ok: false, error: `${at}（${label}）有重复的选项 value：${opt.value}` }
        seenValues.add(opt.value)
        options.push({ label: opt.label.slice(0, 60), value: opt.value.slice(0, 100) })
      }
      field.options = options
      if (field.default !== undefined && !seenValues.has(field.default)) {
        return { ok: false, error: `${at}（${label}）的 default 不在 options 的 value 里` }
      }
    }
    fields.push(field)
  }

  const spec: GenericFormSpec = { title: title.slice(0, 100), fields }
  const submitLabel = typeof input?.submit_label === "string" ? input.submit_label.trim() : ""
  if (submitLabel) spec.submitLabel = submitLabel.slice(0, 20)
  if (input?.submit_by_anyone === true) spec.submitByAnyone = true
  return { ok: true, spec }
}

/** form_value 里一个字段的原始值收成字符串：数组取第一个（文本和单选不该是数组，收下第一个兜底） */
function rawText(raw: unknown): string {
  if (Array.isArray(raw)) return raw.length ? String(raw[0] ?? "").trim() : ""
  return raw === undefined || raw === null ? "" : String(raw).trim()
}

/** form_value 里一个多选字段的原始值收成字符串数组 */
function rawList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((x) => String(x ?? "").trim()).filter(Boolean)
  const one = rawText(raw)
  return one ? [one] : []
}

/**
 * 按字段表校验一份提交值：必填没填、单选/多选的值不在选项里，整表不收并说清是哪一项。
 * 返回的 values 按 key 存机器值（多选是数组），键顺序即字段表顺序。
 */
export function validateGenericFormValues(
  spec: GenericFormSpec,
  formValue: Readonly<Record<string, unknown>> | undefined,
): { ok: true; values: Record<string, string | string[]> } | { ok: false; reason: string } {
  const values: Record<string, string | string[]> = {}
  for (const field of spec.fields) {
    const raw = formValue?.[field.key]
    if (field.type === "text") {
      const v = rawText(raw)
      if (field.required && !v) return { ok: false, reason: `请填写「${field.label}」` }
      values[field.key] = v
    } else if (field.type === "select") {
      // 没选时用字段表里给的 default（卡面不预选，提交时补上）
      const v = rawText(raw) || field.default || ""
      if (!v) {
        if (field.required) return { ok: false, reason: `请选择「${field.label}」` }
        values[field.key] = ""
      } else if (!field.options?.some((o) => o.value === v)) {
        return { ok: false, reason: `「${field.label}」的值不在选项内，请重新选择` }
      } else {
        values[field.key] = v
      }
    } else {
      const list = rawList(raw).length ? rawList(raw) : (field.default ? [field.default] : [])
      if (list.length === 0) {
        if (field.required) return { ok: false, reason: `请至少选择一项「${field.label}」` }
        values[field.key] = []
      } else if (list.some((v) => !field.options?.some((o) => o.value === v))) {
        return { ok: false, reason: `「${field.label}」里有不在选项内的值，请重新选择` }
      } else {
        values[field.key] = list
      }
    }
  }
  return { ok: true, values }
}

function optionLabel(field: GenericFormField, value: string): string {
  return field.options?.find((o) => o.value === value)?.label ?? value
}

/** 校验后的值 → 每项给人看的一行文字（选项显示 label；多选按选项表顺序用「、」连；空的写「（空）」） */
export function displayGenericFormValues(
  spec: GenericFormSpec,
  values: Record<string, string | string[]>,
): Array<{ field: GenericFormField; display: string }> {
  return spec.fields.map((field) => {
    const v = values[field.key]
    if (field.type === "multi_select") {
      const list = Array.isArray(v) ? v : v ? [v] : []
      const ordered = (field.options ?? []).filter((o) => list.includes(o.value)).map((o) => o.label)
      return { field, display: ordered.length ? ordered.join("、") : "（空）" }
    }
    const s = Array.isArray(v) ? (v[0] ?? "") : (v ?? "")
    return { field, display: s ? (field.type === "select" ? optionLabel(field, s) : s) : "（空）" }
  })
}

/**
 * 提交给 Agent 看的文本：人看的逐项一行，末尾附一行按 key 的参数 JSON（机器值），
 * 让下游照着键名取值，不用从标签文本里反推。
 */
export function formatGenericFormAnswer(
  spec: GenericFormSpec,
  values: Record<string, string | string[]>,
): string {
  const lines = displayGenericFormValues(spec, values).map(({ field, display }) => `- ${field.label}：${display}`)
  return [`用户已提交表单《${spec.title}》：`, "", ...lines, "", `参数：${JSON.stringify(values)}`].join("\n")
}

/** 没有卡片的渠道（微信）降级文本：列出字段、让用户照格式打字回复 */
export function formatGenericFormTextFallback(spec: GenericFormSpec): string {
  const lines = spec.fields.map((field) => {
    const req = field.required ? "（必填）" : "（可空）"
    const opt = field.options?.length ? `，可选：${field.options.map((o) => o.label).join(" / ")}` : ""
    return `- ${field.label}${req}${opt}`
  })
  return `请填写这张表单《${spec.title}》：\n${lines.join("\n")}\n请直接回复，格式：「字段标签：内容」，多个字段分行写。`
}
