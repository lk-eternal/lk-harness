import { useEffect, useRef, useState } from "react"
import { Download, Loader2, LogIn, ShieldAlert } from "lucide-react"
import type { AgentResource, AgyCliFix } from "../../shared/channel-types"

interface Props {
  fix: AgyCliFix
  /** 用户在设置里手填的 agy 路径（登录要用它找 agy；首次引导没有这一项） */
  cliPath?: string
  /** 补救成功后调用：由上层重新验证，验证结果会决定下一步还缺什么 */
  onDone: () => void
}

const INSTALL_HINT = "从 Google 官方下载安装（约 300 MB，视网络可能要几分钟），装在你的用户目录，不需要管理员权限，并加入 PATH。"
const LOGIN_HINT = "会打开浏览器，用你的 Google 账号授权一次。"

/** antigravity 验证没过时的一键补救：装 agy 命令行 / 登录 Google 账号 */
export default function AgyFixAction({ fix, cliPath, onDone }: Props) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [loginUrl, setLoginUrl] = useState("")
  const cancelledRef = useRef(false)

  const resource: AgentResource = { id: "agy_setup", type: "antigravity", name: "Antigravity", ...(cliPath?.trim() ? { cliPath: cliPath.trim() } : {}) }

  useEffect(() => { setError(""); setLoginUrl("") }, [fix])
  useEffect(() => window.electronAPI.onAgentLoginUrl(setLoginUrl), [])

  const run = async () => {
    cancelledRef.current = false
    setBusy(true)
    setError("")
    setLoginUrl("")
    try {
      const r = fix === "install" ? await window.electronAPI.installAgentCli(resource) : await window.electronAPI.loginAgentCli(resource)
      if (!r.ok) {
        if (!cancelledRef.current) setError(r.error ?? (fix === "install" ? "安装失败" : "登录失败"))
        return
      }
      onDone()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const cancel = () => {
    cancelledRef.current = true
    void window.electronAPI.cancelAgentLogin(resource)
  }

  const label = fix === "install"
    ? (busy ? "安装中..." : "一键安装 Antigravity CLI")
    : (busy ? "等待浏览器里完成登录..." : "登录 Google 账号")

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void run()}
          disabled={busy}
          className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-on-primary transition hover:bg-primary-hover disabled:opacity-50"
        >
          {busy ? <Loader2 size={12} className="animate-spin" /> : fix === "install" ? <Download size={12} /> : <LogIn size={12} />}
          {label}
        </button>
        {busy && fix === "login" && (
          <button type="button" onClick={cancel} className="text-xs text-fg-muted transition hover:text-fg-2">取消</button>
        )}
      </div>
      <p className="text-xs leading-relaxed text-fg-muted">
        {fix === "install" ? (busy ? "正在下载并安装，请先别关闭应用。" : INSTALL_HINT) : (busy ? "已在浏览器里打开 Google 登录页，完成授权后会自动继续。" : LOGIN_HINT)}
        {busy && fix === "login" && loginUrl && (
          <>
            {" "}没有弹出？
            <a href={loginUrl} target="_blank" rel="noreferrer" className="text-link hover:underline">点这里打开登录页</a>
          </>
        )}
      </p>
      {error && (
        <>
          <p className="flex items-start gap-1 text-xs leading-relaxed text-danger"><ShieldAlert size={13} className="mt-0.5 shrink-0" /><span className="whitespace-pre-wrap">{error}</span></p>
          <p className="text-xs leading-relaxed text-fg-muted">
            {fix === "install" ? (
              <>也可以自己到 <a href="https://antigravity.google/cli" target="_blank" rel="noreferrer" className="text-link hover:underline">antigravity.google/cli</a> 安装，装好后再点「验证」。</>
            ) : (
              <>也可以在终端运行 <span className="font-mono">agy login</span> 手动登录，登录好后再点「验证」。</>
            )}
          </p>
        </>
      )}
    </div>
  )
}
