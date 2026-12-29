import { useState, useEffect, useCallback, useRef } from "react"
import {
  Plus, Trash2, Loader2, ShieldCheck, ShieldAlert, Eye, EyeOff,
  KeyRound, Cloud, Globe, Sparkles,
} from "lucide-react"
import { PANEL_ROOT, PANEL_ASIDE, PANEL_LIST, PANEL_ADD_BAR, PANEL_ADD_BTN, PANEL_MAIN, PANEL_SCROLL, PANEL_FOOTER } from "./panel-layout"
import PanelNewRow from "./PanelNewRow"
import { useScrollActiveIntoView } from "./panel-scroll"
import { useOpenFirstOnce } from "./panel-default"
import PanelAddMenu from "./PanelAddMenu"
import { BUILTIN_LLM_PROVIDERS, builtinProviderLabel } from "../../shared/agent-providers"
import useInlineModal from "./useInlineModal"
import { usePanelSave } from "./usePanelSave"
import { useAutoSave } from "./useAutoSave"
import { SaveStatus } from "./project/project-ui"
import AgyFixAction from "./AgyFixAction"
import { AGY_INSTALL_DOC_URL, type AgentCredentialCheck } from "../../shared/channel-types"

const inputCls = "w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none transition focus:border-focus"

type AddKind = "sdk" | "llm-builtin" | "llm-custom" | "antigravity"

function newResourceId(prefix: string): string {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(4))).map((b) => b.toString(16).padStart(2, "0")).join("")
  return `${prefix}_${hex}`
}

const AGY_AUTH_OPTIONS: { mode: "login" | "api-key" | "gcp"; label: string }[] = [
  { mode: "login", label: "座席登录" },
  { mode: "api-key", label: "Gemini API Key" },
  { mode: "gcp", label: "Google Cloud" },
]

function resourceIcon(r: AgentResource) {
  if (r.type === "sdk") return <KeyRound size={14} className="shrink-0 text-fg-3" />
  if (r.type === "antigravity") return <Sparkles size={14} className="shrink-0 text-fg-3" />
  if (r.type === "llm-custom") return <Globe size={14} className="shrink-0 text-warning" />
  return <Cloud size={14} className="shrink-0 text-fg-3" />
}

function resourceSubtitle(r: AgentResource): string {
  if (r.type === "sdk") return r.email || "Cursor SDK"
  if (r.type === "antigravity") {
    if (r.authMode === "api-key") return "Antigravity · Gemini API Key"
    if (r.authMode === "gcp") return "Antigravity · Google Cloud"
    return "Google Antigravity"
  }
  if (r.type === "llm-custom") return r.baseUrl || "自定义网关"
  return builtinProviderLabel(r.providerId)
}

/** 详情页标题用供应商名；资源名称已在左侧列表和「名称」字段里出现，不重复 */
function resourceProviderTitle(r: AgentResource): string {
  if (r.type === "sdk") return "Cursor SDK"
  if (r.type === "antigravity") {
    if (r.authMode === "api-key") return "Google Antigravity · Gemini API Key"
    if (r.authMode === "gcp") return "Google Antigravity · Google Cloud"
    return "Google Antigravity"
  }
  if (r.type === "llm-custom") return "自定义网关"
  return builtinProviderLabel(r.providerId)
}

function emptyResource(kind: AddKind, providerId?: string): AgentResource {
  if (kind === "sdk") {
    const n = 1
    return { id: newResourceId("sdk"), type: "sdk", name: `Cursor SDK ${n}`, apiKey: "" }
  }
  if (kind === "antigravity") {
    return { id: newResourceId("agy"), type: "antigravity", name: "Antigravity", cliPath: "" }
  }
  if (kind === "llm-custom") {
    return {
      id: newResourceId("llm"),
      type: "llm-custom",
      name: "自定义网关",
      baseUrl: "",
      apiKey: "",
    }
  }
  const label = builtinProviderLabel(providerId)
  return {
    id: newResourceId("llm"),
    type: "llm-builtin",
    name: label,
    providerId: providerId ?? "openai",
    apiKey: "",
  }
}

/** 「改没改」按落库后的样子比：只差首尾空格、用不到的凭据这类保存时会整理掉的，不算改动 */
function agentDirtyKey(r: AgentResource): string {
  const { email: _e, ...rest } = normalizeResource(r)
  return JSON.stringify(rest)
}

/** 落库前的整理：名称、Key、地址去首尾空格，Antigravity 再按认证方式清掉用不到的凭据 */
function normalizeResource(d: AgentResource): AgentResource {
  return {
    ...d,
    name: d.name.trim(),
    apiKey: d.apiKey?.trim(),
    baseUrl: d.baseUrl?.trim(),
    ...(d.type === "antigravity" ? normalizeAgyFields(d) : {}),
  }
}

/** 这份内容存不了的原因；null = 可以存 */
function resourceProblem(d: AgentResource): string | null {
  if (!d.name.trim()) return "请填写名称"
  if (d.type === "sdk" && !d.apiKey?.trim()) return "请填写 API Key"
  if (d.type === "llm-builtin" && !d.apiKey?.trim()) return "请填写 API Key"
  if (d.type === "antigravity") {
    if (d.authMode === "api-key" && !d.apiKey?.trim()) return "请填写 Gemini API Key"
    if (d.authMode === "gcp" && !d.gcpProject?.trim()) return "请填写 Google Cloud 项目 ID"
  }
  if (d.type === "llm-custom") {
    if (!d.baseUrl?.trim()) return "请填写 Base URL"
    if (!d.apiKey?.trim()) return "请填写 API Key"
  }
  return null
}

/**
 * Antigravity 资源保存 / 验证前的整理：只留当前认证方式用得到的凭据
 * （切回座席登录后，之前填过的 Key 不该一直留在配置文件里）。
 */
function normalizeAgyFields(d: AgentResource): Partial<AgentResource> {
  const mode = d.authMode === "api-key" || d.authMode === "gcp" ? d.authMode : undefined
  return {
    cliPath: d.cliPath?.trim() || undefined,
    authMode: mode,
    apiKey: mode === "api-key" ? d.apiKey?.trim() : undefined,
    baseUrl: mode === "api-key" ? d.baseUrl?.trim() || undefined : undefined,
    gcpProject: mode === "gcp" ? d.gcpProject?.trim() : undefined,
    gcpLocation: mode === "gcp" ? d.gcpLocation?.trim() || undefined : undefined,
  }
}

/** 取模型清单要联网（Antigravity 还要起 agy 进程）：凭据输入停顿这么久再拉，不跟着每个按键跑 */
const MODELS_DEBOUNCE_MS = 800

/**
 * 「可用模型」清单只由这些字段决定，名称等其他字段变了不重拉。
 * 要和主进程取清单时读到的字段一致：那边多读了新字段，这里也要加。
 */
function modelsRequestKey(r: AgentResource, refreshKey: number): string {
  switch (r.type) {
    case "sdk":
      return JSON.stringify([r.id, r.type, r.apiKey?.trim(), refreshKey])
    case "llm-builtin":
      return JSON.stringify([r.id, r.type, r.providerId, refreshKey])
    case "llm-custom":
      return JSON.stringify([r.id, r.type, r.baseUrl?.trim(), r.apiKey?.trim(), refreshKey])
    case "antigravity":
      return JSON.stringify([r.id, r.type, r.authMode, r.cliPath?.trim(), r.apiKey?.trim(), r.baseUrl?.trim(), r.gcpProject?.trim(), r.gcpLocation?.trim(), refreshKey])
  }
}

/** 这个 Antigravity 配置缺凭据，没法取清单（座席登录不需要凭据） */
function agyMissingCredentials(r: AgentResource): boolean {
  if (r.authMode === "api-key") return !r.apiKey?.trim()
  if (r.authMode === "gcp") return !r.gcpProject?.trim()
  return false
}

/** 缺凭据，没法取清单（内置大模型不需要 Key 也列得出清单） */
function modelsCredentialsMissing(r: AgentResource): boolean {
  switch (r.type) {
    case "sdk":
      return !r.apiKey?.trim()
    case "llm-custom":
      return !r.apiKey?.trim() || !r.baseUrl?.trim()
    case "antigravity":
      return agyMissingCredentials(r)
    case "llm-builtin":
      return false
  }
}

function AgentModelsList({ draft, refreshKey }: { draft: AgentResource; refreshKey: number }) {
  const [models, setModels] = useState<{ id: string; label: string }[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestKey = modelsRequestKey(draft, refreshKey)

  // 只在 requestKey 变了才重拉：下面读到的 draft 字段都已编码在 requestKey 里
  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    if (modelsCredentialsMissing(draft)) {
      setModels([])
      setError(null)
      setLoading(false)
      return
    }
    const load = async () => {
      setLoading(true)
      setError(null)
      try {
        if (draft.type !== "llm-builtin") {
          await new Promise<void>((resolve) => { timer = setTimeout(resolve, MODELS_DEBOUNCE_MS) })
          if (cancelled) return
        }
        if (draft.type === "sdk") {
          const r = await window.electronAPI.listSdkModels(draft.apiKey?.trim() ?? "")
          if (cancelled) return
          if (!r.ok) { setModels([]); setError(r.error ?? "加载失败"); return }
          setModels(r.models.map((m) => ({ id: m.id, label: m.label || m.id })))
          return
        }
        if (draft.type === "antigravity") {
          // 模型清单来自本机 agy（要联网，慢的时候给个「加载中」）；认证方式不同清单也不同
          const r = await window.electronAPI.listLlmModels(draft)
          if (cancelled) return
          if (!r.ok) { setModels([]); setError(r.error ?? "加载失败"); return }
          setModels(r.models.map((m) => ({ id: m.id, label: m.label || m.id })))
          return
        }
        if (draft.type === "llm-builtin" || draft.type === "llm-custom") {
          if (draft.type === "llm-builtin" && !draft.apiKey?.trim()) {
            const r = await window.electronAPI.listLlmModels({ ...draft, apiKey: "" })
            if (cancelled) return
            if (r.ok) setModels(r.models.map((m) => ({ id: m.id, label: m.label || m.id })))
            else setModels([])
            return
          }
          const r = await window.electronAPI.listLlmModels(draft)
          if (cancelled) return
          if (!r.ok) { setModels([]); setError(r.error ?? "加载失败"); return }
          setModels(r.models.map((m) => ({ id: m.id, label: m.label || m.id })))
        }
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [requestKey])

  return (
    <div>
      <label className="mb-1 block text-xs text-fg-muted">可用模型{models.length > 0 ? ` (${models.length})` : ""}</label>
      {loading ? (
        <div className="flex items-center gap-2 py-2 text-xs text-fg-muted"><Loader2 size={12} className="animate-spin" />加载中...</div>
      ) : error ? (
        <p className="text-xs text-danger">{error}</p>
      ) : models.length === 0 ? (
        <p className="text-xs text-fg-faint">填写凭据后将自动加载；自定义网关需 Base URL + Key。</p>
      ) : (
        <ul className="max-h-44 space-y-1 overflow-y-auto rounded-lg border border-line-subtle bg-page/50 px-2 py-1.5">
          {models.map((m) => (
            <li key={m.id} className="flex items-center justify-between gap-2 text-xs">
              <span className="truncate text-fg-2" title={m.label}>{m.label}</span>
              <span className="flex shrink-0 items-center gap-2">
                <span className="font-mono text-[10px] text-fg-faint">{m.id}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export default function AgentPanel() {
  const [resources, setResources] = useState<AgentResource[]>([])
  const [resourcesReady, setResourcesReady] = useState(false)
  const [channels, setChannels] = useState<ChannelConfig[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [draft, setDraft] = useState<AgentResource | null>(null)
  const [savedSnapshot, setSavedSnapshot] = useState("")
  const [isNew, setIsNew] = useState(false)
  const [showAddMenu, setShowAddMenu] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [verifyResult, setVerifyResult] = useState<AgentCredentialCheck | null>(null)
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0)
  const addMenuRef = useRef<HTMLDivElement>(null)
  const { showAlert, showConfirm, ModalPortal } = useInlineModal()
  const { justSaved, markSaved } = usePanelSave()

  const reload = useCallback(async () => {
    const cfg = await window.electronAPI.getConfig()
    setResources(cfg.agentResources ?? [])
    setChannels(cfg.channels ?? [])
    setResourcesReady(true)
  }, [])

  useEffect(() => { void reload() }, [reload])

  const persistAll = async (next: AgentResource[]) => {
    setResources(next)
    await window.electronAPI.saveConfig({ agentResources: next })
  }

  const openDraft = (r: AgentResource, asNew: boolean) => {
    setSelectedId(r.id)
    setDraft({ ...r })
    setSavedSnapshot(JSON.stringify(r))
    setIsNew(asNew)
    setVerifyResult(null)
    setShowKey(false)
  }

  const isDirty = (() => {
    if (!draft) return false
    if (!savedSnapshot) return isNew
    try {
      return agentDirtyKey(draft) !== agentDirtyKey(JSON.parse(savedSnapshot) as AgentResource)
    } catch {
      return true
    }
  })()

  const selectItem = async (id: string) => {
    if (id === selectedId && draft?.id === id) return
    if (!(await autoSave.leave())) return
    const r = resources.find((x) => x.id === id)
    if (r) openDraft(r, false)
  }

  const openAdd = async (kind: AddKind, providerId?: string) => {
    if (!(await autoSave.leave())) return
    setShowAddMenu(false)
    const sdkCount = resources.filter((r) => r.type === "sdk").length
    const r = emptyResource(kind, providerId)
    if (kind === "sdk") r.name = `Cursor SDK ${sdkCount + 1}`
    openDraft(r, true)
  }

  const handleDelete = async () => {
    if (!draft) return
    const usedBy = channels.filter((c) => c.agentResourceId === draft.id)
    if (usedBy.length > 0) {
      void showAlert("无法删除", `该资源正在被通道使用：${usedBy.map((c) => c.name).join("、")}。请先调整通道的 Agent 绑定。`)
      return
    }
    if (!await showConfirm("删除确认", `确定删除「${draft.name}」吗？`)) return
    const next = resources.filter((r) => r.id !== draft.id)
    await persistAll(next)
    setSelectedId(null)
    setDraft(null)
    setIsNew(false)
  }

  const handleVerify = async () => {
    if (!draft) return
    const apiKey = draft.apiKey?.trim() ?? ""
    if (draft.type !== "antigravity" && !apiKey) return
    setVerifying(true)
    setVerifyResult(null)
    try {
      if (draft.type === "antigravity") {
        const r = await window.electronAPI.verifyLlmResource({ ...draft, ...normalizeAgyFields(draft) })
        setVerifyResult(r)
        if (r.ok) setModelsRefreshKey((k) => k + 1)
      } else if (draft.type === "sdk") {
        const r = await window.electronAPI.checkSdkApiKey(apiKey)
        setVerifyResult(r)
        if (r.ok && r.email) setDraft((d) => d ? { ...d, email: r.email } : d)
        if (r.ok) setModelsRefreshKey((k) => k + 1)
      } else if (draft.type === "llm-builtin" || draft.type === "llm-custom") {
        const r = await window.electronAPI.verifyLlmResource({ ...draft, apiKey })
        setVerifyResult(r)
        if (r.ok && r.email) setDraft((d) => d ? { ...d, email: r.email } : d)
      } else {
        setVerifyResult({ ok: false, error: "该类型不支持验证" })
      }
    } catch (e) {
      setVerifyResult({ ok: false, error: e instanceof Error ? e.message : String(e) })
    } finally {
      setVerifying(false)
    }
  }

  const problem = draft ? resourceProblem(draft) : null

  const handleSave = async () => {
    if (!draft || problem) return false
    const normalized = normalizeResource(draft)
    const exists = resources.some((r) => r.id === normalized.id)
    const next = exists ? resources.map((r) => r.id === normalized.id ? normalized : r) : [...resources, normalized]
    await persistAll(next)
    setSavedSnapshot(JSON.stringify(normalized))
    setIsNew(false)
    markSaved()
    return true
  }

  const autoSave = useAutoSave({ dirty: isDirty, form: draft, isNew, problem, save: handleSave, confirm: showConfirm, subject: "Agent" })

  const usedByCount = draft ? channels.filter((c) => c.agentResourceId === draft.id).length : 0

  const listActiveId = draft ? draft.id : selectedId
  const listRef = useRef<HTMLDivElement>(null)
  useScrollActiveIntoView(listRef, listActiveId, resources.length + (draft && isNew ? 1 : 0))
  useOpenFirstOnce(resourcesReady, resources, selectedId !== null || draft !== null, (r) => openDraft(r, false))

  return (
    <>
      <div className={PANEL_ROOT}>
        <aside className={PANEL_ASIDE}>
          <div className={`relative ${PANEL_ADD_BAR}`} ref={addMenuRef}>
            <button
              type="button"
              onClick={() => setShowAddMenu(!showAddMenu)}
              className={PANEL_ADD_BTN}
            >
              <Plus size={14} />添加
            </button>
            <PanelAddMenu open={showAddMenu} anchorRef={addMenuRef} onClose={() => setShowAddMenu(false)}>
              <button type="button" onClick={() => openAdd("sdk")} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 hover:bg-raised">
                <KeyRound size={12} className="text-fg-3" />Cursor SDK
              </button>
              <div className="my-1 border-t border-line-subtle" />
              {BUILTIN_LLM_PROVIDERS.map((p) => (
                <button key={p.id} type="button" onClick={() => openAdd("llm-builtin", p.id)} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 hover:bg-raised">
                  <Cloud size={12} className="text-fg-3" />{p.label}
                </button>
              ))}
              <div className="my-1 border-t border-line-subtle" />
              <button type="button" onClick={() => openAdd("antigravity")} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 hover:bg-raised">
                <Sparkles size={12} className="text-fg-3" />Google Antigravity
              </button>
              <div className="my-1 border-t border-line-subtle" />
              <button type="button" onClick={() => openAdd("llm-custom")} className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-fg-2 hover:bg-raised">
                <Globe size={12} className="text-warning" />自定义网关
              </button>
            </PanelAddMenu>
          </div>
          <div ref={listRef} className={PANEL_LIST}>
            {resources.map((r) => {
              const active = draft ? draft.id === r.id : selectedId === r.id
              return (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => void selectItem(r.id)}
                  aria-current={active ? "true" : undefined}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-2 text-left text-sm transition ${active ? "bg-raised/70 font-medium text-fg" : "text-fg-3 hover:bg-raised/40 hover:text-fg-soft"}`}
                >
                  {resourceIcon(r)}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium">{r.name}</p>
                    <p className="truncate text-[10px] text-fg-faint">{resourceSubtitle(r)}</p>
                  </div>
                </button>
              )
            })}
            {isNew && draft && (
              <PanelNewRow icon={resourceIcon(draft)} title={draft.name.trim() || "新 Agent"} />
            )}
          </div>
        </aside>

        <div className={PANEL_MAIN} onBlur={autoSave.onBlur}>
          {draft ? (
            <>
              <div className={PANEL_SCROLL}>
                <h3 className="text-sm font-medium text-fg-soft">{resourceProviderTitle(draft)}</h3>
                {usedByCount > 0 && (
                  <p className="mt-1 text-xs text-accent">{usedByCount} 个通道使用中</p>
                )}

                <div className="mt-4 space-y-3">
                  <div>
                    <label className="mb-1 block text-xs text-fg-muted">名称</label>
                    <input type="text" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} className={inputCls} />
                  </div>

                  {draft.type === "sdk" && (
                    <>
                      <div>
                        <label className="mb-1 block text-xs text-fg-muted">API Key</label>
                        <div className="relative">
                          <input type={showKey ? "text" : "password"} value={draft.apiKey ?? ""} onChange={(e) => { setDraft({ ...draft, apiKey: e.target.value }); setVerifyResult(null) }} placeholder="crsr_..." className={inputCls + " pr-9"} />
                          <button type="button" onClick={() => setShowKey(!showKey)} className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-muted hover:text-fg-2">{showKey ? <EyeOff size={14} /> : <Eye size={14} />}</button>
                        </div>
                        <p className="mt-1.5 text-xs text-fg-muted">
                          还没有 Key？前往{" "}
                          <a href="https://cursor.com/dashboard/api?section=user-keys#user-api-keys" target="_blank" rel="noreferrer" className="text-link hover:underline">Cursor Dashboard</a>
                          {" "}创建。
                        </p>
                      </div>
                      <div className="flex items-center gap-3">
                        <button type="button" onClick={() => void handleVerify()} disabled={verifying || !draft.apiKey?.trim()} className="flex items-center gap-1 rounded-md border border-line-strong px-3 py-1.5 text-xs text-fg-2 transition hover:border-focus hover:text-accent disabled:opacity-50">
                          {verifying ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                          {verifying ? "验证中..." : "验证"}
                        </button>
                        {verifyResult?.ok && <span className="flex items-center gap-1 text-xs text-success"><ShieldCheck size={13} />有效{verifyResult.email ? ` (${verifyResult.email})` : ""}</span>}
                        {verifyResult && !verifyResult.ok && <span className="flex items-center gap-1 text-xs text-danger"><ShieldAlert size={13} />{verifyResult.error}</span>}
                      </div>
                    </>
                  )}

                  {draft.type === "antigravity" && (
                    <>
                      <p className="text-xs leading-relaxed text-fg-muted">
                        通过本机的 Antigravity CLI（agy）运行。还没装也没关系，点「验证」后可以一键安装；也可以自己按{" "}
                        <a href={AGY_INSTALL_DOC_URL} target="_blank" rel="noreferrer" className="text-link hover:underline">官方安装说明</a>
                        {" "}安装。
                      </p>
                      <div>
                        <label className="mb-1 block text-xs text-fg-muted">认证方式</label>
                        <div className="flex flex-wrap gap-1.5">
                          {AGY_AUTH_OPTIONS.map((o) => {
                            const active = (draft.authMode ?? "login") === o.mode
                            return (
                              <button
                                key={o.mode}
                                type="button"
                                aria-pressed={active}
                                onClick={() => { setDraft({ ...draft, authMode: o.mode === "login" ? undefined : o.mode }); setVerifyResult(null) }}
                                className={`rounded-md border px-3 py-1.5 text-xs transition ${active ? "border-focus bg-raised/60 font-medium text-accent" : "border-line-strong text-fg-3 hover:border-focus hover:text-fg-2"}`}
                              >
                                {o.label}
                              </button>
                            )
                          })}
                        </div>
                      </div>

                      {(draft.authMode ?? "login") === "login" && (
                        <p className="text-xs leading-relaxed text-fg-muted">
                          使用这台电脑上 agy 已登录的 Google 账号，不需要 Key；消耗的是这个账号的 Antigravity 周额度。
                          还没登录也没关系，点「验证」后可以一键登录。
                        </p>
                      )}

                      {draft.authMode === "api-key" && (
                        <>
                          <p className="text-xs leading-relaxed text-fg-muted">
                            用 Gemini API Key 按量计费，不占用 Antigravity 座席额度，也不需要在这台电脑上登录 agy。
                            前往{" "}
                            <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer" className="text-link hover:underline">Google AI Studio</a>
                            {" "}创建 Key。
                          </p>
                          <div>
                            <label className="mb-1 block text-xs text-fg-muted">Gemini API Key</label>
                            <div className="relative">
                              <input type={showKey ? "text" : "password"} value={draft.apiKey ?? ""} onChange={(e) => { setDraft({ ...draft, apiKey: e.target.value }); setVerifyResult(null) }} placeholder="AIza..." className={inputCls + " pr-9"} />
                              <button type="button" onClick={() => setShowKey(!showKey)} className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-muted hover:text-fg-2">{showKey ? <EyeOff size={14} /> : <Eye size={14} />}</button>
                            </div>
                          </div>
                          <div>
                            <label className="mb-1 block text-xs text-fg-muted">网关地址（可选）</label>
                            <input type="text" value={draft.baseUrl ?? ""} onChange={(e) => { setDraft({ ...draft, baseUrl: e.target.value }); setVerifyResult(null) }} placeholder="留空直连 Google；公司有 Gemini 网关时填它的地址" className={inputCls} />
                          </div>
                        </>
                      )}

                      {draft.authMode === "gcp" && (
                        <>
                          <p className="text-xs leading-relaxed text-fg-muted">
                            走 Google Cloud（Vertex AI）计费，使用这台电脑上的应用默认凭据。
                            先在终端运行 <span className="font-mono">gcloud auth application-default login</span>，或设置 <span className="font-mono">GOOGLE_APPLICATION_CREDENTIALS</span>。
                          </p>
                          <div>
                            <label className="mb-1 block text-xs text-fg-muted">项目 ID</label>
                            <input type="text" value={draft.gcpProject ?? ""} onChange={(e) => { setDraft({ ...draft, gcpProject: e.target.value }); setVerifyResult(null) }} placeholder="my-gcp-project" className={inputCls} />
                          </div>
                          <div>
                            <label className="mb-1 block text-xs text-fg-muted">区域（可选）</label>
                            <input type="text" value={draft.gcpLocation ?? ""} onChange={(e) => { setDraft({ ...draft, gcpLocation: e.target.value }); setVerifyResult(null) }} placeholder="留空用 agy 默认区域，例如 us-central1" className={inputCls} />
                          </div>
                        </>
                      )}

                      <div>
                        <label className="mb-1 block text-xs text-fg-muted">agy 路径（可选）</label>
                        <input type="text" value={draft.cliPath ?? ""} onChange={(e) => { setDraft({ ...draft, cliPath: e.target.value }); setVerifyResult(null) }} placeholder="留空自动查找（PATH 与官方默认安装目录）" className={inputCls} />
                      </div>
                      <div className="flex items-center gap-3">
                        <button type="button" onClick={() => void handleVerify()} disabled={verifying || agyMissingCredentials(draft)} className="flex items-center gap-1 rounded-md border border-line-strong px-3 py-1.5 text-xs text-fg-2 transition hover:border-focus hover:text-accent disabled:opacity-50">
                          {verifying ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                          {verifying ? "验证中..." : "验证"}
                        </button>
                        {verifyResult?.ok && <span className="flex items-center gap-1 text-xs text-success"><ShieldCheck size={13} />可用{verifyResult.email ? ` (${verifyResult.email})` : ""}</span>}
                        {verifyResult && !verifyResult.ok && <span className="flex items-center gap-1 text-xs text-danger"><ShieldAlert size={13} />{verifyResult.error}</span>}
                      </div>
                      {verifyResult && !verifyResult.ok && verifyResult.fix && (
                        <AgyFixAction fix={verifyResult.fix} cliPath={draft.cliPath} onDone={() => void handleVerify()} />
                      )}
                    </>
                  )}

                  {draft.type === "llm-builtin" && (
                    <>
                      <div>
                        <label className="mb-1 block text-xs text-fg-muted">API Key</label>
                        <div className="relative">
                          <input type={showKey ? "text" : "password"} value={draft.apiKey ?? ""} onChange={(e) => { setDraft({ ...draft, apiKey: e.target.value }); setVerifyResult(null) }} className={inputCls + " pr-9"} />
                          <button type="button" onClick={() => setShowKey(!showKey)} className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-muted hover:text-fg-2">{showKey ? <EyeOff size={14} /> : <Eye size={14} />}</button>
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <button type="button" onClick={() => void handleVerify()} disabled={verifying || !draft.apiKey?.trim()} className="flex items-center gap-1 rounded-md border border-line-strong px-3 py-1.5 text-xs text-fg-2 transition hover:border-focus hover:text-accent disabled:opacity-50">
                          {verifying ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                          {verifying ? "验证中..." : "验证"}
                        </button>
                        {verifyResult?.ok && <span className="flex items-center gap-1 text-xs text-success"><ShieldCheck size={13} />有效{verifyResult.email ? ` (${verifyResult.email})` : ""}</span>}
                        {verifyResult && !verifyResult.ok && <span className="flex items-center gap-1 text-xs text-danger"><ShieldAlert size={13} />{verifyResult.error}</span>}
                      </div>
                    </>
                  )}

                  {draft.type === "llm-custom" && (
                    <>
                      <div>
                        <label className="mb-1 block text-xs text-fg-muted">Base URL</label>
                        <input type="text" value={draft.baseUrl ?? ""} onChange={(e) => { setDraft({ ...draft, baseUrl: e.target.value }); setVerifyResult(null) }} placeholder="https://opencode.ai/zen/v1" className={inputCls} />
                      </div>
                      <div>
                        <label className="mb-1 block text-xs text-fg-muted">API Key</label>
                        <div className="relative">
                          <input type={showKey ? "text" : "password"} value={draft.apiKey ?? ""} onChange={(e) => { setDraft({ ...draft, apiKey: e.target.value }); setVerifyResult(null) }} className={inputCls + " pr-9"} />
                          <button type="button" onClick={() => setShowKey(!showKey)} className="absolute right-2 top-1/2 -translate-y-1/2 text-fg-muted hover:text-fg-2">{showKey ? <EyeOff size={14} /> : <Eye size={14} />}</button>
                        </div>
                      </div>
                      <div className="flex items-center gap-3">
                        <button type="button" onClick={() => void handleVerify()} disabled={verifying || !draft.apiKey?.trim() || !draft.baseUrl?.trim()} className="flex items-center gap-1 rounded-md border border-line-strong px-3 py-1.5 text-xs text-fg-2 transition hover:border-focus hover:text-accent disabled:opacity-50">
                          {verifying ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
                          {verifying ? "验证中..." : "验证"}
                        </button>
                        {verifyResult?.ok && <span className="flex items-center gap-1 text-xs text-success"><ShieldCheck size={13} />有效{verifyResult.email ? ` (${verifyResult.email})` : ""}</span>}
                        {verifyResult && !verifyResult.ok && <span className="flex items-center gap-1 text-xs text-danger"><ShieldAlert size={13} />{verifyResult.error}</span>}
                      </div>
                    </>
                  )}

                  <AgentModelsList draft={draft} refreshKey={modelsRefreshKey} />
                </div>
              </div>
              <div className={PANEL_FOOTER}>
                <div>
                  {!isNew && (
                    <button type="button" onClick={() => void handleDelete()} className="flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs text-danger transition hover:bg-danger-tint/30">
                      <Trash2 size={13} />删除
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  {isNew ? (
                    <>
                      {problem && <span className="min-w-0 truncate text-xs text-warning" title={problem}>{problem}</span>}
                      <button type="button" onClick={() => { setDraft(null); setSelectedId(null); setIsNew(false) }} className="rounded-md px-4 py-1.5 text-xs text-fg-3 transition hover:bg-raised hover:text-fg">取消</button>
                      <button type="button" onClick={() => void handleSave()} disabled={!!problem} className="rounded-md bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition hover:bg-primary-hover disabled:opacity-40">创建</button>
                    </>
                  ) : (
                    <SaveStatus dirty={isDirty} saving={autoSave.saving} failed={autoSave.failed} justSaved={justSaved} hint={problem} onRetry={autoSave.retry} />
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className={PANEL_SCROLL}>
              <p className="text-sm text-fg-muted">从左侧选择 Agent，或点击「添加」新建。</p>
            </div>
          )}
        </div>
      </div>
      {ModalPortal}
    </>
  )
}
