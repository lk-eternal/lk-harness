import { useState, useEffect, useCallback, useRef } from "react"
import {
  Plus, Trash2, Loader2, ShieldCheck, ShieldAlert, Eye, EyeOff,
  KeyRound, Cloud, Globe, Sparkles,
} from "lucide-react"
import { PANEL_ROOT, PANEL_ASIDE, PANEL_LIST, PANEL_ADD_BAR, PANEL_ADD_BTN, PANEL_MAIN, PANEL_SCROLL, PANEL_FOOTER } from "./panel-layout"
import { useScrollActiveIntoView } from "./panel-scroll"
import { useOpenFirstOnce } from "./panel-default"
import PanelAddMenu from "./PanelAddMenu"
import { BUILTIN_LLM_PROVIDERS, builtinProviderLabel } from "../../shared/agent-providers"
import useInlineModal from "./useInlineModal"
import { usePanelSave } from "./usePanelSave"
import AgyFixAction from "./AgyFixAction"
import type { AgentCredentialCheck } from "../../shared/channel-types"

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

function agentDirtyKey(r: AgentResource): string {
  const { email: _e, ...rest } = r
  return JSON.stringify(rest)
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
    steerMidTurn: d.steerMidTurn === false ? false : undefined,
  }
}

/** Antigravity 取模型清单要起 agy 进程（API Key / GCP 下还要联网认证）：输入停顿这么久再拉，不跟着每个按键跑 */
const AGY_MODELS_DEBOUNCE_MS = 800

/** 影响 Antigravity 模型清单的字段；名称等无关字段变了不必重拉 */
function agyModelsSignature(r: AgentResource, refreshKey: number): string {
  return JSON.stringify([r.id, r.authMode, r.cliPath?.trim(), r.apiKey?.trim(), r.baseUrl?.trim(), r.gcpProject?.trim(), r.gcpLocation?.trim(), refreshKey])
}

/** 这个 Antigravity 配置缺凭据，没法取清单（座席登录不需要凭据） */
function agyMissingCredentials(r: AgentResource): boolean {
  if (r.authMode === "api-key") return !r.apiKey?.trim()
  if (r.authMode === "gcp") return !r.gcpProject?.trim()
  return false
}

function AgentModelsList({ draft, refreshKey }: { draft: AgentResource; refreshKey: number }) {
  const [models, setModels] = useState<{ id: string; label: string }[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 上一次成功取清单时的 Antigravity 配置签名 */
  const lastAgyLoad = useRef("")

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const agySig = draft.type === "antigravity" ? agyModelsSignature(draft, refreshKey) : ""
    // 换到别的类型后，界面上的清单就不是 Antigravity 的了：再切回来必须重拉
    if (draft.type !== "antigravity") lastAgyLoad.current = ""
    if (draft.type === "antigravity") {
      if (agySig === lastAgyLoad.current) return
      if (agyMissingCredentials(draft)) {
        lastAgyLoad.current = ""
        setModels([])
        setError(null)
        setLoading(false)
        return
      }
    }
    const load = async () => {
      if (draft.type === "antigravity") {
        await new Promise<void>((resolve) => { timer = setTimeout(resolve, AGY_MODELS_DEBOUNCE_MS) })
        if (cancelled) return
      }
      setLoading(true)
      setError(null)
      try {
        if (draft.type === "sdk") {
          if (!draft.apiKey?.trim()) {
            setModels([])
            setError(null)
            return
          }
          const r = await window.electronAPI.listSdkModels(draft.apiKey.trim())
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
          lastAgyLoad.current = agySig
          return
        }
        if (draft.type === "llm-builtin" || draft.type === "llm-custom") {
          if (draft.type === "llm-custom" && (!draft.apiKey?.trim() || !draft.baseUrl?.trim())) {
            setModels([])
            setError(null)
            return
          }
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
  }, [draft, refreshKey])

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
  const { showAlert, showConfirm, showUnsavedChoice, ModalPortal } = useInlineModal()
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
    if (isDirty) {
      const choice = await showUnsavedChoice("未保存", "当前有未保存的修改，怎么办？", { save: "保存并切换" })
      if (choice === "cancel") return
      if (choice === "save" && !(await handleSave())) return
    }
    const r = resources.find((x) => x.id === id)
    if (r) openDraft(r, false)
  }

  const openAdd = async (kind: AddKind, providerId?: string) => {
    if (isDirty) {
      const choice = await showUnsavedChoice("未保存", "当前有未保存的修改，怎么办？", { save: "保存并继续" })
      if (choice === "cancel") return
      if (choice === "save" && !(await handleSave())) return
    }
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

  const validateDraft = (): string | null => {
    if (!draft) return "无内容"
    if (!draft.name.trim()) return "请填写名称"
    if (draft.type === "sdk" && !draft.apiKey?.trim()) return "请填写 API Key"
    if (draft.type === "llm-builtin" && !draft.apiKey?.trim()) return "请填写 API Key"
    if (draft.type === "antigravity") {
      if (draft.authMode === "api-key" && !draft.apiKey?.trim()) return "请填写 Gemini API Key"
      if (draft.authMode === "gcp" && !draft.gcpProject?.trim()) return "请填写 Google Cloud 项目 ID"
    }
    if (draft.type === "llm-custom") {
      if (!draft.baseUrl?.trim()) return "请填写 Base URL"
      if (!draft.apiKey?.trim()) return "请填写 API Key"
    }
    return null
  }

  const handleSave = async () => {
    if (!draft) return false
    const err = validateDraft()
    if (err) { void showAlert("无法保存", err); return false }
    const normalized: AgentResource = {
      ...draft,
      name: draft.name.trim(),
      apiKey: draft.apiKey?.trim(),
      baseUrl: draft.baseUrl?.trim(),
      ...(draft.type === "antigravity" ? normalizeAgyFields(draft) : {}),
    }
    const exists = resources.some((r) => r.id === normalized.id)
    const next = exists ? resources.map((r) => r.id === normalized.id ? normalized : r) : [...resources, normalized]
    await persistAll(next)
    setSavedSnapshot(JSON.stringify(normalized))
    setIsNew(false)
    markSaved()
    return true
  }

  const usedByCount = draft ? channels.filter((c) => c.agentResourceId === draft.id).length : 0

  const listActiveId = draft ? draft.id : selectedId
  const listRef = useRef<HTMLDivElement>(null)
  useScrollActiveIntoView(listRef, listActiveId, resources.length)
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
          </div>
        </aside>

        <div className={PANEL_MAIN}>
          {draft ? (
            <>
              <div className={PANEL_SCROLL}>
                <h3 className="text-sm font-medium text-fg-soft">{draft.name || "新 Agent"}</h3>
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
                        通过本机的 Antigravity CLI（agy）运行。还没装也没关系，点「验证」后可以一键安装；也可以自己到{" "}
                        <a href="https://antigravity.google/cli" target="_blank" rel="noreferrer" className="text-link hover:underline">antigravity.google/cli</a>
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
                      <label className="flex cursor-pointer items-start gap-2 text-xs text-fg-2">
                        <input
                          type="checkbox"
                          checked={draft.steerMidTurn !== false}
                          onChange={(e) => setDraft({ ...draft, steerMidTurn: e.target.checked ? undefined : false })}
                          className="mt-0.5"
                        />
                        <span>
                          回合进行中收到新消息：并入当前回合（插话）
                          <span className="mt-0.5 block text-fg-muted">AI 做完手头这一步就会看到并照办；关闭后新消息排队，等这一轮做完再处理。</span>
                        </span>
                      </label>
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
                        <label className="mb-1 block text-xs text-fg-muted">供应商</label>
                        <input type="text" readOnly value={builtinProviderLabel(draft.providerId)} className={inputCls + " text-fg-muted"} />
                      </div>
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
                  <button type="button" onClick={() => { setDraft(null); setSelectedId(null); setIsNew(false) }} className="rounded-md px-4 py-1.5 text-xs text-fg-3 transition hover:bg-raised hover:text-fg">取消</button>
                  <button type="button" onClick={() => void handleSave()} className={`rounded-md px-4 py-1.5 text-xs font-medium transition disabled:opacity-40 ${justSaved ? "bg-success-solid text-white" : "bg-primary text-on-primary hover:bg-primary-hover"}`}>
                    {justSaved ? "已保存" : "保存"}
                  </button>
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
