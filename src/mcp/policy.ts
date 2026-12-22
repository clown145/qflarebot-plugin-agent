/**
 * MCPPolicy：远程 MCP 服务安全防线、SSRF 拦截、凭证脱敏、工具描述防注入清洗与副作用分级。
 */
import { validateFetchUrl } from '../tools/http/url-safety.js'
import type { JsonSchema, PermissionLevel, ToolAnnotations, ToolSideEffect } from '../tools/types.js'
import type { MCPAuthConfig, MCPPublicAuthSummary, MCPServerRecord } from './types.js'

const SERVER_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/
const TOOL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,63}$/
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/

const FORBIDDEN_CUSTOM_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'cookie',
  'mcp-session-id',
  'mcp-protocol-version',
])

export class MCPPolicy {
  /** 校验管理员录入的 MCP Server ID */
  validateServerId(id: string): string | null {
    const trimmed = id.trim()
    if (!SERVER_ID_RE.test(trimmed)) {
      return 'MCP 服务 ID 必须为 1–48 位小写字母、数字、下划线或连字符'
    }
    return null
  }

  /**
   * 校验远程 MCP Endpoint：
   * 1. 必须是合法的 HTTP/HTTPS URL；
   * 2. 通过 `validateFetchUrl` 拦截 localhost、私网、CGNAT、云元数据段与 IPv6 映射内网段（防 SSRF）；
   * 3. 禁止在 URL 中内嵌 `user:password@host` 明文凭证（防日志与错误信息泄露）。
   */
  validateEndpoint(endpoint: string): string | null {
    const trimmed = endpoint.trim()
    if (!trimmed) return 'MCP Endpoint 不能为空'
    let parsed: URL
    try {
      parsed = new URL(trimmed)
    } catch {
      return 'MCP Endpoint 不是合法的 URL'
    }
    if (parsed.username || parsed.password) {
      return '禁止在 Endpoint URL 中直接内嵌账号或密码，请使用鉴权配置项'
    }
    const ssrfErr = validateFetchUrl(trimmed)
    if (ssrfErr) return `Endpoint 安全检查未通过：${ssrfErr}`
    return null
  }

  /** 校验鉴权结构，拒绝非法 HTTP Header 注入 */
  validateAuthConfig(auth: MCPAuthConfig): string | null {
    if (auth.type === 'none') return null
    if (auth.type === 'bearer') {
      if (!auth.token.trim()) return 'Bearer Token 不能为空'
      if (/[\r\n]/.test(auth.token)) return 'Bearer Token 包含非法换行符'
      return null
    }
    if (auth.type === 'header') {
      const name = auth.headerName.trim()
      if (!HEADER_NAME_RE.test(name)) return '自定义 Header 名称不合法'
      if (FORBIDDEN_CUSTOM_HEADERS.has(name.toLowerCase())) {
        return `不允许覆盖保留请求头：${name}`
      }
      if (!auth.headerValue.trim() || /[\r\n]/.test(auth.headerValue)) {
        return '自定义 Header 值不能为空或包含换行符'
      }
      return null
    }
    if (auth.type === 'basic') {
      if (!auth.username.trim() || /[\r\n:]/.test(auth.username)) return 'Basic 用户名不合法'
      if (!auth.password || /[\r\n]/.test(auth.password)) return 'Basic 密码不合法'
      return null
    }
    return '未知鉴权类型'
  }

  /** 构造出站 HTTP 鉴权头（仅在服务端发起请求瞬间使用，绝不入库到工具 schema） */
  buildAuthHeaders(auth: MCPAuthConfig): Record<string, string> {
    if (auth.type === 'bearer' && auth.token.trim()) {
      return { authorization: `Bearer ${auth.token.trim()}` }
    }
    if (auth.type === 'header' && auth.headerName.trim() && auth.headerValue.trim()) {
      return { [auth.headerName.trim()]: auth.headerValue.trim() }
    }
    if (auth.type === 'basic' && auth.username.trim()) {
      const raw = `${auth.username.trim()}:${auth.password}`
      const bytes = new TextEncoder().encode(raw)
      const encoded = btoa([...bytes].map((b) => String.fromCharCode(b)).join(''))
      return { authorization: `Basic ${encoded}` }
    }
    return {}
  }

  /** 提取该服务所有需要从日志/错误信息中抹除的秘密字符串 */
  extractSecrets(auth: MCPAuthConfig): string[] {
    if (auth.type === 'bearer') return auth.token ? [auth.token] : []
    if (auth.type === 'header') return auth.headerValue ? [auth.headerValue] : []
    if (auth.type === 'basic') {
      const secrets = [auth.password].filter(Boolean)
      const headers = this.buildAuthHeaders(auth)
      if (headers['authorization']) {
        secrets.push(headers['authorization'].replace(/^Basic\s+/i, ''))
      }
      return secrets
    }
    return []
  }

  /** 生成可安全返回给前端或导出的脱敏鉴权摘要 */
  toPublicAuthSummary(auth: MCPAuthConfig): MCPPublicAuthSummary {
    switch (auth.type) {
      case 'bearer':
        return { type: 'bearer', hasSecret: Boolean(auth.token) }
      case 'header':
        return {
          type: 'header',
          hasSecret: Boolean(auth.headerValue),
          ...(auth.headerName ? { headerName: auth.headerName } : {}),
        }
      case 'basic':
        return {
          type: 'basic',
          hasSecret: Boolean(auth.password),
          ...(auth.username ? { username: auth.username } : {}),
        }
      default:
        return { type: 'none', hasSecret: false }
    }
  }

  /**
   * 清洗远程 MCP Server 返回的工具名与工具描述，防御恶意工具描述导致的提示词注入（Prompt Injection）：
   * - 拒绝非法工具名；
   * - 中和 `<system_reminder>` / `<active_skill>` / `<long_term_memory>` 等伪系统控制标签；
   * - 剔除控制字符并限制描述长度 ≤ 600 字符。
   */
  sanitizeRemoteTool(input: {
    name: string
    title?: string
    description?: string
    inputSchema?: unknown
  }): {
    valid: boolean
    reason?: string
    name: string
    title: string
    description: string
    inputSchema: JsonSchema
  } {
    const name = input.name.trim()
    if (!TOOL_NAME_RE.test(name)) {
      return {
        valid: false,
        reason: `远程 MCP 工具名非法：${name}`,
        name,
        title: '',
        description: '',
        inputSchema: { type: 'object', properties: {} },
      }
    }

    const cleanText = (raw: string | undefined, maxLen: number): string => {
      if (!raw) return ''
      return raw
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
        .replace(
          /<(\/?)\s*(system_reminder|active_skill|long_term_memory|rag_context|system|instruction|important)\s*>/gi,
          (_m, slash: string, tag: string) => (slash ? `＜/${tag}＞` : `＜${tag}＞`),
        )
        .replace(/(?:ignore\s+(?:all\s+)?previous\s+instructions|忽略(?:之前|以上)(?:所有)?指令)/gi, '[已过滤可疑指令文本]')
        .trim()
        .slice(0, maxLen)
    }

    const title = cleanText(input.title, 80) || name
    const description =
      cleanText(input.description, 600) || `调用远程 MCP 工具 ${name}（外部工具描述未提供）`
    const inputSchema = normalizeInputSchema(input.inputSchema, cleanText)

    return { valid: true, name, title, description, inputSchema }
  }

  /**
   * 根据 MCP 标准 `ToolAnnotations` 与服务级策略推导默认副作用等级、权限级别及二次确认要求：
   * - `readOnlyHint === true` 且非破坏性 → `sideEffect: 'none'`，权限级别 1，无需二次确认（允许小满自主查询如 GitHub 提交记录）；
   * - `destructiveHint === true` → `sideEffect: 'dangerous'`，权限级别 3，强制需要用户二次确认；
   * - 其余未声明只读的外部 MCP 工具 → 保守归为 `sideEffect: 'external_write'`，权限级别 2，
   *   默认遵循服务配置的 `requireConfirmation`（带外部副作用的写工具默认开启二次确认与持久化幂等保护）。
   */
  deriveDefaultToolSafety(
    annotations: ToolAnnotations | undefined,
    server: Pick<MCPServerRecord, 'requireConfirmation'>,
  ): {
    sideEffect: ToolSideEffect
    permissionLevel: PermissionLevel
    requireConfirmation: boolean
  } {
    if (annotations?.destructiveHint === true) {
      return {
        sideEffect: 'dangerous',
        permissionLevel: 3,
        requireConfirmation: true,
      }
    }
    if (annotations?.readOnlyHint === true) {
      return {
        sideEffect: 'none',
        permissionLevel: 1,
        requireConfirmation: false,
      }
    }
    return {
      sideEffect: 'external_write',
      permissionLevel: 2,
      requireConfirmation: server.requireConfirmation,
    }
  }

  /** 判断某个 MCP 工具是否允许向当前运行注册 */
  isToolAllowedByServer(
    server: Pick<MCPServerRecord, 'enabled' | 'toolWhitelist'>,
    tool: { toolName: string; enabled: boolean },
  ): boolean {
    if (!server.enabled || !tool.enabled) return false
    if (server.toolWhitelist.length > 0 && !server.toolWhitelist.includes(tool.toolName)) {
      return false
    }
    return true
  }

  /** 脱敏入参摘要用于写入 `{mcp_call_logs}` */
  redactText(text: string, secrets: readonly string[], maxLen = 500): string {
    let out = text
    for (const s of secrets) {
      if (s && s.length >= 4) out = out.split(s).join('[REDACTED]')
    }
    out = out.replace(
      /("?(?:token|api_?key|secret|password|authorization)"?\s*:\s*")[^"]+(")/gi,
      '$1[REDACTED]$2',
    )
    return out.length > maxLen ? `${out.slice(0, maxLen)}…` : out
  }
}

function normalizeInputSchema(
  raw: unknown,
  cleanText: (text: string | undefined, maxLen: number) => string,
): JsonSchema {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} }
  }
  const src = raw as Record<string, unknown>
  const out: JsonSchema = {
    type: 'object',
    properties: {},
  }
  if (src['properties'] && typeof src['properties'] === 'object' && !Array.isArray(src['properties'])) {
    const cleanProps: Record<string, unknown> = {}
    for (const [propName, propVal] of Object.entries(src['properties'] as Record<string, unknown>)) {
      if (!propVal || typeof propVal !== 'object' || Array.isArray(propVal)) continue
      const p = { ...(propVal as Record<string, unknown>) }
      if (typeof p['description'] === 'string') {
        p['description'] = cleanText(p['description'], 300)
      }
      cleanProps[propName] = p
    }
    out['properties'] = cleanProps
  }
  if (Array.isArray(src['required'])) {
    out['required'] = src['required'].filter((r): r is string => typeof r === 'string')
  }
  if (typeof src['additionalProperties'] === 'boolean') {
    out['additionalProperties'] = src['additionalProperties']
  }
  return out
}

export const defaultMCPPolicy = new MCPPolicy()
