import { useState, useEffect, useCallback, useRef } from "react"
import { Plus, Trash2, Loader2, LogIn, LogOut, Terminal, Wrench } from "lucide-react"
import useInlineModal from "./useInlineModal"
import { usePanelSave } from "./usePanelSave"
import { useAutoSave } from "./useAutoSave"
import { SaveStatus } from "./project/project-ui"
import { PANEL_ROOT, PANEL_ASIDE, PANEL_LIST, PANEL_ADD_BAR, PANEL_ADD_BTN, PANEL_MAIN, PANEL_SCROLL, PANEL_FOOTER } from "./panel-layout"
import PanelNewRow from "./PanelNewRow"
import { useScrollActiveIntoView } from "./panel-scroll"

const inputCls = "w-full rounded-lg border border-line bg-surface px-3 py-2 text-sm outline-none transition focus:border-focus"
const MCP_TEMPLATE = JSON.stringify({ "my-mcp-server": { command: "npx", args: ["-y", "@some/mcp-server"] } }, null, 2)

interface McpEditForm { json: string }

type ParsedMcpJson = { ok: true; name: string; entry: Record<string, unknown> } | { ok: false; error: string }

/** 编辑框里的 JSON → 一个 MCP 服务器（名字 + 配置）；也认带 mcpServers 外壳、只写 "name": {...} 的写法 */
function parseMcpJson(json: string): ParsedMcpJson {
  let raw = json.trim()
  if (raw.startsWith('"') && !raw.startsWith("{")) raw = `{${raw}}`
  let parsed: Record<string, unknown>
  try { parsed = JSON.parse(raw) } catch { return { ok: false, error: "JSON 格式无效" } }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false, error: "JSON 必须是一个对象" }
  if ("mcpServers" in parsed && typeof parsed.mcpServers === "object" && parsed.mcpServers !== null) {
    parsed = parsed.mcpServers as Record<string, unknown>
  }
  const keys = Object.keys(parsed)
  if (keys.length !== 1) return { ok: false, error: "一次只能保存一个 MCP 服务器" }
  const name = keys[0]
  const entry = parsed[name]
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return { ok: false, error: `"${name}" 的值必须是一个对象` }
  return { ok: true, name, entry: entry as Record<string, unknown> }
}

type McpTool = { name: string; description?: string; params?: { name: string; type?: string; description?: string; required?: boolean }[] }

type BuiltinToolDoc = {
  summary: string
  params: { name: string; required?: boolean; type?: string; description?: string; enumValues?: string[] }[]
  example?: string
  notes?: string
}

type BuiltinTool = { name: string; description: string; doc?: BuiltinToolDoc }

function mcpToolTip(t: McpTool): string {
  const lines = [
    t.description,
    ...(t.params ?? []).map((p) => `${p.required ? "* " : ""}${p.name}${p.type ? `: ${p.type}` : ""}${p.description ? ` — ${p.description}` : ""}`),
  ].filter(Boolean)
  return lines.length ? lines.join("\n") : t.name
}

/** MCP 列表 key 单一真相：只按 name，不掺 source（backend 曾由 claw 改名 harness，掺 source 即分叉转圈） */
const mcpKey = (name: string): string => name

/** 用户取消授权时 daemon 回的文案：不用弹「授权失败」 */
const CANCELLED_OUTPUT = "已取消授权"

/** 内置区在选中态里的哨兵 key（只占一行，详情走右侧，不进 JSON 编辑） */
const BUILTIN_KEY = "__builtin__"

export default function McpPanel() {
  const { showAlert, showConfirm, ModalPortal } = useInlineModal()
  const { justSaved, markSaved } = usePanelSave()
  const [servers, setServers] = useState<McpServerEntry[]>([])
  const [mcpLoading, setMcpLoading] = useState<Record<string, boolean>>({})
  const [mcpStatus, setMcpStatus] = useState<Record<string, string>>({})
  const [mcpTools, setMcpTools] = useState<Record<string, { loading: boolean; tools: McpTool[]; error?: string; authRequired?: boolean }>>({})
  const [mcpLoginPending, setMcpLoginPending] = useState<Record<string, boolean>>({})
  const [builtinGroups, setBuiltinGroups] = useState<{ key: string; title: string; scope: string; tools: BuiltinTool[] }[] | null>(null)
  const [selectedBuiltinTool, setSelectedBuiltinTool] = useState<{ groupKey: string; name: string } | null>(null)
  // 默认停在列表第一行「Harness 内置 MCP」，进来右边就有内容
  const [selectedKey, setSelectedKey] = useState<string | null>(BUILTIN_KEY)
  const [draft, setDraft] = useState<McpEditForm | null>(null)
  const [originalName, setOriginalName] = useState<string | null>(null)
  const [savedSnapshot, setSavedSnapshot] = useState("")
  const [isNew, setIsNew] = useState(false)

  const reload = useCallback(async (force = false) => {
    const list = await window.electronAPI.getMcpServers()
    setServers(list.map((s) => ({ ...s, enabled: s.enabled ?? true })))
    setMcpStatus(Object.fromEntries(list.map((s) => [s.name, s.enabled !== false ? "ready" : "disabled"])))

    void Promise.all([
      window.electronAPI.getMcpEnabledMap(force),
      window.electronAPI.getMcpStatusMap(force),
    ]).then(([enabled, status]) => {
      setServers((prev) => prev.map((s) => ({ ...s, enabled: enabled[s.name] ?? s.enabled })))
      setMcpStatus(status)
    })
  }, [])

  const loadTools = useCallback((s: McpServerEntry, force = false) => {
    const key = mcpKey(s.name)
    setMcpTools((p) => ({ ...p, [key]: { loading: true, tools: p[key]?.tools ?? [] } }))
    window.electronAPI.getMcpTools(s.name, force).then((res) => {
      setMcpTools((p) => ({ ...p, [key]: { loading: false, tools: res.tools, error: res.ok ? undefined : res.error, authRequired: res.authRequired } }))
      // 查询时才发现授权失效（daemon 刷新被拒）：列表里的授权状态要跟上
      if (res.authRequired) void reload()
    }).catch((e) => {
      setMcpTools((p) => ({ ...p, [key]: { loading: false, tools: [], error: e?.message ?? "加载失败" } }))
    })
  }, [reload])

  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    window.electronAPI.getBuiltinMcpManifest().then(setBuiltinGroups).catch(() => setBuiltinGroups([]))
  }, [])

  useEffect(() => {
    const unsub = window.electronAPI.onMcpLoginComplete(({ serverName, ok }) => {
      if (ok) setServers((prev) => prev.map((s) => s.name === serverName ? { ...s, authenticated: true } : s))
    })
    return () => unsub()
  }, [])

  const isDirty = draft ? JSON.stringify(draft) !== savedSnapshot : false

  const openDraft = (s: McpServerEntry | null, form: McpEditForm, asNew: boolean) => {
    setSelectedKey(s ? mcpKey(s.name) : null)
    setDraft(form)
    setOriginalName(s?.name ?? null)
    setSavedSnapshot(JSON.stringify(form))
    setIsNew(asNew)
  }

  const selectServer = async (s: McpServerEntry) => {
    if (!(await autoSave.leave())) return
    const inner = s.rawConfig ?? {}
    openDraft(s, { json: JSON.stringify({ [s.name]: inner }, null, 2) }, false)
    loadTools(s)
  }

  const selectBuiltin = async () => {
    if (!(await autoSave.leave())) return
    setSelectedKey(BUILTIN_KEY)
    setSelectedBuiltinTool(null)
    setDraft(null)
    setOriginalName(null)
    setIsNew(false)
  }

  const openAdd = async () => {
    if (!(await autoSave.leave())) return
    openDraft(null, { json: MCP_TEMPLATE }, true)
  }

  const handleToggle = async () => {
    if (!currentServer) return
    const { name, enabled } = currentServer
    const next = !enabled
    setServers((prev) => prev.map((s) => mcpKey(s.name) === selectedKey ? { ...s, enabled: next } : s))
    setMcpLoading((p) => ({ ...p, [selectedKey!]: true }))
    const res = await window.electronAPI.toggleMcp(name, next)
    setMcpLoading((p) => ({ ...p, [selectedKey!]: false }))
    if (!res.ok) {
      setServers((prev) => prev.map((s) => mcpKey(s.name) === selectedKey ? { ...s, enabled: !next } : s))
      void showAlert("错误", res.output || `MCP ${next ? "启用" : "禁用"}失败`)
    }
  }

  const handleLogin = (s: McpServerEntry) => {
    const name = s.name
    setMcpLoginPending((p) => ({ ...p, [name]: true }))
    window.electronAPI.loginMcp(name).then(async (res) => {
      setMcpLoginPending((p) => ({ ...p, [name]: false }))
      if (res.ok) {
        await reload(true)
        loadTools(s, true)
      } else if (res.output !== CANCELLED_OUTPUT) {
        void showAlert("授权失败", res.output)
      }
    }).catch((e: unknown) => {
      setMcpLoginPending((p) => ({ ...p, [name]: false }))
      void showAlert("授权失败", e instanceof Error ? e.message : String(e))
    })
  }

  const handleLogout = async (s: McpServerEntry) => {
    if (!(await showConfirm("退出授权", `确定退出「${s.name}」的授权？服务器上的授权也会撤销，之后要重新授权才能使用。`))) return
    const res = await window.electronAPI.logoutMcp(s.name)
    if (!res.ok) void showAlert("退出授权失败", res.output)
    await reload(true)
    loadTools(s, true)
  }

  const parsedDraft = draft ? parseMcpJson(draft.json) : null
  const problem = parsedDraft && !parsedDraft.ok ? parsedDraft.error : null

  const handleSave = async () => {
    if (!draft || !parsedDraft?.ok) return false
    const saving = draft
    const { name, entry } = parsedDraft
    const isNewEntry = !originalName
    if (originalName && originalName !== name) {
      await window.electronAPI.deleteMcpServer(originalName)
    }
    await window.electronAPI.saveMcpServer(name, entry)
    if (isNewEntry) await window.electronAPI.toggleMcp(name, true)
    markSaved()
    await reload(true)
    const saved = { name, type: ("url" in entry ? "url" : "command") as "url" | "command", source: "harness" as const, rawConfig: entry, enabled: true, authenticated: false } as McpServerEntry
    const formatted: McpEditForm = { json: JSON.stringify({ [name]: entry }, null, 2) }
    setSelectedKey(mcpKey(name))
    setOriginalName(name)
    setSavedSnapshot(JSON.stringify(formatted))
    setIsNew(false)
    // 存的过程中又改了的话留着新改的，下一轮自动保存会带上
    setDraft((cur) => (cur === saving ? formatted : cur))
    loadTools(saved, true)
    return true
  }

  const autoSave = useAutoSave({ dirty: isDirty, form: draft, isNew, problem, save: handleSave, confirm: showConfirm, subject: "MCP" })

  const handleDelete = async () => {
    if (!currentServer || isNew) return
    if (!(await showConfirm("删除 MCP", `确定删除「${currentServer.name}」？`))) return
    await window.electronAPI.deleteMcpServer(currentServer.name)
    await reload()
    setSelectedKey(null)
    setDraft(null)
  }

  const cancelNew = () => {
    setSelectedKey(null)
    setDraft(null)
  }

  const currentServer = selectedKey ? servers.find((s) => s.name === selectedKey) : null
  const toolState = selectedKey ? mcpTools[selectedKey] : undefined
  const selectedBuiltinToolEntry = selectedBuiltinTool && builtinGroups
    ? builtinGroups.find((g) => g.key === selectedBuiltinTool.groupKey)?.tools.find((t) => t.name === selectedBuiltinTool.name)
    : undefined

  const listRef = useRef<HTMLDivElement>(null)
  useScrollActiveIntoView(listRef, selectedKey, servers.length + (draft && isNew ? 1 : 0))

  return (
    <>
      <div className={PANEL_ROOT}>
        <aside className={PANEL_ASIDE}>
          <button type="button" onClick={() => void selectBuiltin()}
            className={`mb-1 flex w-full shrink-0 flex-col rounded-md px-2.5 py-2 text-left transition ${selectedKey === BUILTIN_KEY ? "bg-raised/70 font-medium text-fg" : "text-fg-3 hover:bg-raised/40 hover:text-fg-soft"}`}>
            <span className="truncate text-xs font-medium">Harness 内置 MCP</span>
            <span className="truncate text-[10px] text-fg-faint">{builtinGroups ? `只读 · ${builtinGroups.reduce((n, g) => n + g.tools.length, 0)} 个工具` : "只读"}</span>
          </button>
          <p className="shrink-0 px-1 py-0.5 text-[10px] font-medium text-fg-faint">自定义</p>
          <div className={PANEL_ADD_BAR}>
            <button type="button" onClick={() => void openAdd()} className={PANEL_ADD_BTN}>
              <Plus size={14} />添加
            </button>
          </div>
          <div ref={listRef} className={PANEL_LIST}>
            {servers.map((s) => {
              const key = mcpKey(s.name)
              const rawStatus = mcpStatus[s.name]
              const isReady = rawStatus === "ready" || rawStatus === "enabled"
              const authLabel = s.authState === "authorized" ? "已授权" : s.authState === "expired" ? "授权失效" : mcpTools[key]?.authRequired ? "需要授权" : undefined
              const statusText = s.enabled ? (authLabel ?? (isReady ? "ready" : rawStatus || "—")) : "disabled"
              return (
                <button key={key} type="button" onClick={() => void selectServer(s)} aria-current={selectedKey === key ? "true" : undefined}
                  className={`flex w-full flex-col rounded-md px-2.5 py-2 text-left transition ${selectedKey === key ? "bg-raised/70 font-medium text-fg" : "text-fg-3 hover:bg-raised/40 hover:text-fg-soft"}`}>
                  <span className="truncate text-xs font-medium">{s.name}</span>
                  <span className={`truncate text-[10px] text-fg-faint`}>{statusText}</span>
                </button>
              )
            })}
            {isNew && draft && (<PanelNewRow title="新 MCP" />)}
          </div>
        </aside>

        <div className={PANEL_MAIN} onBlur={autoSave.onBlur}>
          {draft ? (
            <>
              <div className={PANEL_SCROLL}>
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="text-xs text-fg-muted">配置 JSON</label>
                    <div className="flex items-center gap-2">
                      {currentServer?.type === "url" && currentServer.enabled && (
                        mcpLoginPending[currentServer.name] ? (
                          <>
                            <span className="text-xs text-accent"><Loader2 size={12} className="inline animate-spin" /> 等待浏览器里完成授权…</span>
                            <button type="button" onClick={() => void window.electronAPI.cancelMcpLogin(currentServer.name)} className="text-xs text-fg-muted hover:text-fg">取消</button>
                          </>
                        ) : currentServer.authState === "authorized" ? (
                          <>
                            <span className="text-xs text-success">已授权</span>
                            <button type="button" onClick={() => void handleLogout(currentServer)} className="flex items-center gap-1 text-xs text-fg-muted hover:text-fg"><LogOut size={12} />退出授权</button>
                          </>
                        ) : currentServer.authState === "expired" || toolState?.authRequired ? (
                          <button type="button" onClick={() => handleLogin(currentServer)} className="flex items-center gap-1 text-xs text-accent hover:text-accent-soft"><LogIn size={12} />{currentServer.authState === "expired" ? "重新授权" : "授权"}</button>
                        ) : null
                      )}
                    </div>
                  </div>
                  <textarea value={draft.json} onChange={(e) => setDraft({ json: e.target.value })}
                    rows={14} spellCheck={false} className={inputCls + " font-mono text-xs leading-relaxed"} />
                </div>
                {currentServer && (
                  <div className="rounded-lg border border-line-subtle bg-surface/30 px-3 py-2">
                    <p className="mb-1.5 text-xs font-medium text-fg-muted">Tools</p>
                    {!toolState ? <p className="text-xs text-fg-muted"><Loader2 size={12} className="inline animate-spin" /> 加载中…</p>
                      : toolState.loading ? <p className="text-xs text-fg-muted"><Loader2 size={12} className="inline animate-spin" /> 加载中…</p>
                      : toolState.error ? <p className="text-xs text-fg-muted">{toolState.error}</p>
                      : toolState.tools.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {toolState.tools.map((t) => (
                            <span key={t.name} title={mcpToolTip(t)} className="inline-flex items-center gap-1 rounded-md bg-raised px-2 py-0.5 text-[11px] text-fg-2">
                              <Wrench size={10} className="text-fg-muted" />{t.name}
                            </span>
                          ))}
                        </div>
                      ) : <p className="text-xs text-fg-muted">无已注册工具</p>}
                  </div>
                )}
              </div>
              <div className={PANEL_FOOTER}>
                <div className="flex items-center gap-2">
                  {!isNew && currentServer && (
                    <>
                      <button type="button" onClick={() => void handleDelete()} className="flex items-center gap-1 rounded-md px-2.5 py-1.5 text-xs text-danger hover:bg-danger-tint/30"><Trash2 size={13} />删除</button>
                      <button type="button" onClick={() => void handleToggle()} disabled={!!mcpLoading[selectedKey!]}
                        className={`rounded-md px-2.5 py-1.5 text-xs transition ${currentServer.enabled ? "text-success hover:bg-raised" : "text-fg-muted hover:bg-raised"}`}>
                        {currentServer.enabled ? "已启用" : "已停用"}
                      </button>
                    </>
                  )}
                </div>
                <div className="flex min-w-0 items-center gap-2">
                  {isNew ? (
                    <>
                      {problem && <span className="min-w-0 truncate text-xs text-warning" title={problem}>{problem}</span>}
                      <button type="button" onClick={cancelNew} className="rounded-md px-4 py-1.5 text-xs text-fg-3 hover:bg-raised hover:text-fg">取消</button>
                      <button type="button" onClick={() => void handleSave()} disabled={!!problem}
                        className="rounded-md bg-primary px-4 py-1.5 text-xs font-medium text-on-primary transition hover:bg-primary-hover disabled:opacity-40">创建</button>
                    </>
                  ) : (
                    <SaveStatus dirty={isDirty} saving={autoSave.saving} failed={autoSave.failed} justSaved={justSaved} hint={problem} onRetry={autoSave.retry} />
                  )}
                </div>
              </div>
            </>
          ) : selectedKey === BUILTIN_KEY ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className={`${PANEL_SCROLL} min-h-0 flex-1`}>
                {builtinGroups === null
                  ? <p className="text-xs text-fg-muted"><Loader2 size={12} className="inline animate-spin" /> 加载中…</p>
                  : builtinGroups.map((g) => (
                    <div key={g.key} className="mb-2 rounded-lg border border-line-subtle bg-surface/30 px-3 py-2">
                      <p className="mb-1.5 text-xs font-medium text-fg-2">{g.title}<span className="ml-2 text-[10px] font-normal text-fg-muted">{g.scope}</span></p>
                      <div className="flex flex-wrap gap-1.5">
                        {g.tools.map((t) => {
                          const active = selectedBuiltinTool?.groupKey === g.key && selectedBuiltinTool.name === t.name
                          return (
                            <button key={t.name} type="button"
                              onClick={() => setSelectedBuiltinTool({ groupKey: g.key, name: t.name })}
                              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] transition ${active ? "bg-accent-tint-strong/50 text-accent-bright ring-1 ring-focus/60" : "bg-raised text-fg-2 hover:bg-strong"}`}>
                              <Wrench size={10} className={active ? "text-accent" : "text-fg-muted"} />{t.name}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ))}
              </div>
              <div className="shrink-0 border-t border-line-subtle bg-surface/50 px-3 py-3">
                {!selectedBuiltinToolEntry
                  ? <p className="text-xs text-fg-muted">点击上方工具名查看参数、可选值与示例</p>
                  : (
                    <div className="space-y-2 text-xs text-fg-2">
                      <p className="font-mono text-sm text-fg">{selectedBuiltinToolEntry.name}</p>
                      <p className="text-fg-3">{selectedBuiltinToolEntry.doc?.summary ?? selectedBuiltinToolEntry.description}</p>
                      {selectedBuiltinToolEntry.doc?.params?.length ? (
                        <table className="w-full text-left text-[11px]">
                          <thead><tr className="text-fg-muted"><th className="pb-1 pr-2">参数</th><th className="pb-1 pr-2">类型</th><th className="pb-1">说明</th></tr></thead>
                          <tbody>
                            {selectedBuiltinToolEntry.doc.params.map((p) => (
                              <tr key={p.name} className="border-t border-line-subtle/80 align-top">
                                <td className="py-1 pr-2 font-mono text-fg-soft">{p.required ? "* " : ""}{p.name}</td>
                                <td className="py-1 pr-2 text-fg-muted">{p.enumValues?.length ? p.enumValues.join(" | ") : (p.type ?? "—")}</td>
                                <td className="py-1 text-fg-3">{p.description ?? ""}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      ) : null}
                      {selectedBuiltinToolEntry.doc?.example ? (
                        <pre className="overflow-x-auto rounded bg-page p-2 font-mono text-[10px] text-fg-3">{selectedBuiltinToolEntry.doc.example}</pre>
                      ) : null}
                      {selectedBuiltinToolEntry.doc?.notes ? (
                        <p className="text-[11px] text-warning-bright/90">{selectedBuiltinToolEntry.doc.notes}</p>
                      ) : null}
                    </div>
                  )}
              </div>
            </div>
          ) : (
            <div className="flex flex-1 items-center justify-center text-sm text-fg-faint">← 选择 MCP</div>
          )}
        </div>
      </div>
      {ModalPortal}
    </>
  )
}
