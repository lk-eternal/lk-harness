import type { FetchLike } from "../../src/shared/mcp-oauth"

/** 假的「MCP 服务器 + 授权服务器」：所有 https 请求都在内存里应答，测试不碰网络 */
export const MCP_URL = "https://mcp.example.com/mcp"
export const AS_ORIGIN = "https://auth.example.com"

export interface FakeCall { method: string; url: string; headers: Record<string, string>; body: string }

export function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
}

export interface WorldOptions {
  /** 不带凭据 POST MCP 地址的状态码，默认 401（要授权） */
  mcpStatus?: number
  /** false：受保护资源元数据 404；对象：覆盖默认内容 */
  prm?: boolean | Record<string, unknown>
  /** 授权服务器元数据的覆盖项；值为 undefined 表示删掉这个字段 */
  as?: Record<string, unknown>
  register?: (body: Record<string, unknown>) => Response
  token?: (form: URLSearchParams, n: number) => Response
}

export interface World {
  fetch: FetchLike
  calls: FakeCall[]
  registerBodies: Record<string, unknown>[]
  tokenForms: URLSearchParams[]
  revokeForms: URLSearchParams[]
}

export function createWorld(o: WorldOptions = {}): World {
  const calls: FakeCall[] = []
  const registerBodies: Record<string, unknown>[] = []
  const tokenForms: URLSearchParams[] = []
  const revokeForms: URLSearchParams[] = []

  const asMeta: Record<string, unknown> = {
    issuer: AS_ORIGIN,
    authorization_endpoint: `${AS_ORIGIN}/authorize`,
    token_endpoint: `${AS_ORIGIN}/token`,
    registration_endpoint: `${AS_ORIGIN}/register`,
    revocation_endpoint: `${AS_ORIGIN}/revoke`,
    scopes_supported: ["openid", "offline_access"],
    code_challenge_methods_supported: ["S256"],
    ...o.as,
  }
  for (const [k, v] of Object.entries(asMeta)) if (v === undefined) delete asMeta[k]

  const prm = o.prm === false ? undefined : {
    resource: "https://mcp.example.com/mcp",
    authorization_servers: [AS_ORIGIN],
    scopes_supported: ["openid"],
    ...(typeof o.prm === "object" ? o.prm : {}),
  }

  const defaultToken = (form: URLSearchParams, n: number): Response => form.get("grant_type") === "refresh_token"
    ? jsonRes({ access_token: `at-${n}`, refresh_token: `rt-${n}`, token_type: "Bearer", expires_in: 3600 })
    : jsonRes({ access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer", expires_in: 3600, scope: "openid offline_access" })

  const fetchImpl: FetchLike = async (input, init = {}) => {
    const u = new URL(input)
    const method = (init.method ?? "GET").toUpperCase()
    const headers: Record<string, string> = {}
    new Headers(init.headers).forEach((v, k) => { headers[k] = v })
    const body = typeof init.body === "string" ? init.body : ""
    calls.push({ method, url: input, headers, body })
    const route = `${method} ${u.origin}${u.pathname}`

    switch (route) {
      case `POST ${MCP_URL}`: {
        const status = o.mcpStatus ?? 401
        return status === 401
          ? new Response("{}", { status, headers: { "www-authenticate": 'Bearer error="invalid_token", resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource/mcp"' } })
          : new Response("{}", { status })
      }
      case "GET https://mcp.example.com/.well-known/oauth-protected-resource/mcp":
      case "GET https://mcp.example.com/.well-known/oauth-protected-resource":
        return prm ? jsonRes(prm) : new Response("nope", { status: 404 })
      case `GET ${AS_ORIGIN}/.well-known/oauth-authorization-server`:
        return jsonRes(asMeta)
      case `POST ${AS_ORIGIN}/register`: {
        const parsed = JSON.parse(body) as Record<string, unknown>
        registerBodies.push(parsed)
        return o.register ? o.register(parsed) : jsonRes({ client_id: "client-1", token_endpoint_auth_method: "none", ...parsed }, 201)
      }
      case `POST ${AS_ORIGIN}/token`: {
        const form = new URLSearchParams(body)
        tokenForms.push(form)
        return (o.token ?? defaultToken)(form, tokenForms.length)
      }
      case `POST ${AS_ORIGIN}/revoke`:
        revokeForms.push(new URLSearchParams(body))
        return new Response("", { status: 200 })
      default:
        return new Response("not found", { status: 404 })
    }
  }

  return { fetch: fetchImpl, calls, registerBodies, tokenForms, revokeForms }
}
