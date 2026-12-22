/**
 * MCPConnection：基于官方 Model Context Protocol `Streamable HTTP` 规范的纯 Web 标准客户端传输连接。
 *
 * 协议对齐（对标 `@modelcontextprotocol/sdk/client/streamableHttp.js` 与 `cloudflare/agents`）：
 * 1. `initialize` 协议握手：发送 JSON-RPC 2.0 `initialize` 请求，携带 `Accept: application/json, text/event-stream`
 *    与 `MCP-Protocol-Version: 2025-06-18`；协商服务端协议版本，记录 `Mcp-Session-Id` 响应头。
 * 2. `notifications/initialized`：握手成功后发送通知帧确认会话就绪（兼容 `202 Accepted` / `200 OK` / `204 No Content`）。
 * 3. 双响应流解析：同时支持直接 `application/json` 响应与 `text/event-stream`（SSE 流式 `data:` 帧），
 *    读取时按字节硬上限流式截断，绝不让恶意大响应撑爆 Worker 128MB 内存。
 * 4. `tools/list`：支持 `nextCursor` 游标分页（带最大页数上限保护）。
 * 5. `tools/call`：跟踪请求是否已实际跨网络发出（`dispatched`），供 `MCPExecutor` 区分「发送前拦截」与「发送后结果未知」。
 * 6. 每一跳重定向手动经过 `validateFetchUrl` 校验，且禁止跨源重定向携带鉴权头（防 SSRF 与凭证窃取）。
 */
import { validateFetchUrl } from '../tools/http/url-safety.js'
import { defaultMCPPolicy, type MCPPolicy } from './policy.js'
import type {
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
  MCPCallToolResult,
  MCPInitializeResult,
  MCPListToolsResult,
  MCPServerInfo,
  MCPServerRecord,
  MCPWireTool,
} from './types.js'

const CLIENT_INFO = {
  name: 'xiaoman-qflarebot-agent',
  version: '1.0.0',
} as const

const PREFERRED_PROTOCOL_VERSION = '2025-06-18'
const MAX_REDIRECT_HOPS = 3
const MAX_TOOL_PAGES = 5

export class MCPTransportError extends Error {
  readonly code: string
  /** 请求是否已实际发往远端（若为 true 且工具具有外部副作用，绝不能盲目自动重试） */
  readonly dispatched: boolean
  readonly httpStatus?: number

  constructor(
    code: string,
    message: string,
    options: { dispatched: boolean; httpStatus?: number } = { dispatched: false },
  ) {
    super(message)
    this.name = 'MCPTransportError'
    this.code = code
    this.dispatched = options.dispatched
    this.httpStatus = options.httpStatus
  }
}

export class MCPConnection {
  private sessionId: string | null = null
  private negotiatedProtocolVersion: string = PREFERRED_PROTOCOL_VERSION
  private serverInfo: MCPServerInfo | undefined
  private initialized = false
  private nextRpcId = 1
  private readonly policy: MCPPolicy
  private readonly secrets: string[]

  constructor(
    readonly server: MCPServerRecord,
    policy: MCPPolicy = defaultMCPPolicy,
  ) {
    this.policy = policy
    this.secrets = this.policy.extractSecrets(server.auth)
  }

  get currentSessionId(): string | null {
    return this.sessionId
  }

  get protocolVersion(): string {
    return this.negotiatedProtocolVersion
  }

  get connectedServerInfo(): MCPServerInfo | undefined {
    return this.serverInfo
  }

  get isInitialized(): boolean {
    return this.initialized
  }

  /** 完成 MCP `initialize` + `notifications/initialized` 标准握手 */
  async connect(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<MCPInitializeResult> {
    const reqId = this.nextRpcId++
    const initReq: JsonRpcRequest = {
      jsonrpc: '2.0',
      id: reqId,
      method: 'initialize',
      params: {
        protocolVersion: PREFERRED_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: CLIENT_INFO,
      },
    }

    const { response, headers } = await this.sendRpc<MCPInitializeResult>(initReq, {
      ...options,
      isInitialize: true,
    })

    if (response.error) {
      throw new MCPTransportError(
        'mcp_initialize_error',
        `MCP initialize 失败（${response.error.code}）：${this.scrub(response.error.message)}`,
        { dispatched: true },
      )
    }
    const result = response.result
    if (!result || typeof result !== 'object' || typeof result.protocolVersion !== 'string') {
      throw new MCPTransportError(
        'mcp_invalid_handshake',
        'MCP Server 返回了不合法的 initialize 响应（缺少 protocolVersion）',
        { dispatched: true },
      )
    }

    const sid = headers.get('mcp-session-id')?.trim()
    if (sid) this.sessionId = sid
    this.negotiatedProtocolVersion = result.protocolVersion
    this.serverInfo = result.serverInfo
    this.initialized = true

    // 标准握手第二步：发送 notifications/initialized
    const initializedNotice: JsonRpcNotification = {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }
    await this.sendNotification(initializedNotice, options)

    return result
  }

  /** 自动发现全部工具（支持游标分页） */
  async listTools(options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<MCPWireTool[]> {
    if (!this.initialized) {
      await this.connect(options)
    }

    const allTools: MCPWireTool[] = []
    let cursor: string | undefined

    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const req: JsonRpcRequest = {
        jsonrpc: '2.0',
        id: this.nextRpcId++,
        method: 'tools/list',
        ...(cursor ? { params: { cursor } } : {}),
      }

      let rpcRes: JsonRpcResponse<MCPListToolsResult>
      try {
        rpcRes = (await this.sendRpc<MCPListToolsResult>(req, options)).response
      } catch (err) {
        // Streamable HTTP 规范：若服务端回收了 Mcp-Session-Id 返回 HTTP 404，对只读列表请求自动重握手一次
        if (err instanceof MCPTransportError && err.httpStatus === 404 && this.sessionId && page === 0) {
          this.sessionId = null
          this.initialized = false
          await this.connect(options)
          rpcRes = (await this.sendRpc<MCPListToolsResult>(req, options)).response
        } else {
          throw err
        }
      }

      if (rpcRes.error) {
        throw new MCPTransportError(
          'mcp_list_tools_error',
          `MCP tools/list 失败（${rpcRes.error.code}）：${this.scrub(rpcRes.error.message)}`,
          { dispatched: true },
        )
      }

      const tools = rpcRes.result?.tools
      if (Array.isArray(tools)) {
        allTools.push(...tools)
      }
      const next = rpcRes.result?.nextCursor
      if (!next || typeof next !== 'string' || next === cursor) break
      cursor = next
    }

    return allTools
  }

  /** 执行单个 MCP 工具调用（`tools/call`） */
  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    options: { signal?: AbortSignal; timeoutMs?: number; allowSessionReconnect?: boolean } = {},
  ): Promise<MCPCallToolResult> {
    if (!this.initialized) {
      await this.connect(options)
    }

    const buildReq = (): JsonRpcRequest => ({
      jsonrpc: '2.0',
      id: this.nextRpcId++,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
      },
    })

    let rpcRes: JsonRpcResponse<MCPCallToolResult>
    try {
      rpcRes = (await this.sendRpc<MCPCallToolResult>(buildReq(), options)).response
    } catch (err) {
      // 仅对明确允许（只读工具）且 HTTP 404 会话过期的场景允许重连重试；有副作用的写操作绝不自动重发！
      if (
        options.allowSessionReconnect &&
        err instanceof MCPTransportError &&
        err.httpStatus === 404 &&
        this.sessionId
      ) {
        this.sessionId = null
        this.initialized = false
        await this.connect(options)
        rpcRes = (await this.sendRpc<MCPCallToolResult>(buildReq(), options)).response
      } else {
        throw err
      }
    }

    if (rpcRes.error) {
      throw new MCPTransportError(
        'mcp_tool_rpc_error',
        `MCP 工具返回协议错误（${rpcRes.error.code}）：${this.scrub(rpcRes.error.message)}`,
        { dispatched: true },
      )
    }

    if (!rpcRes.result || typeof rpcRes.result !== 'object') {
      throw new MCPTransportError('mcp_invalid_result', 'MCP tools/call 返回了空结果', {
        dispatched: true,
      })
    }

    return rpcRes.result
  }

  /** 显式关闭有状态 Streamable HTTP 会话（HTTP DELETE） */
  async close(): Promise<void> {
    const sid = this.sessionId
    this.sessionId = null
    this.initialized = false
    if (!sid) return
    const endpointErr = this.policy.validateEndpoint(this.server.endpoint)
    if (endpointErr) return

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2_000)
    try {
      await fetch(this.server.endpoint, {
        method: 'DELETE',
        headers: {
          ...this.policy.buildAuthHeaders(this.server.auth),
          'mcp-session-id': sid,
          'mcp-protocol-version': this.negotiatedProtocolVersion,
        },
        redirect: 'manual',
        signal: controller.signal,
      })
    } catch {
      // 服务端不支持 DELETE（405）或网络断开时静默忽略
    } finally {
      clearTimeout(timer)
    }
  }

  // ---------------------------------------------------------------- 底层安全 HTTP / SSE 传输

  private scrub(text: string): string {
    return this.policy.redactText(text, this.secrets, 600)
  }

  private buildHeaders(isInitialize = false): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': isInitialize ? PREFERRED_PROTOCOL_VERSION : this.negotiatedProtocolVersion,
      ...this.policy.buildAuthHeaders(this.server.auth),
    }
    if (!isInitialize && this.sessionId) {
      headers['mcp-session-id'] = this.sessionId
    }
    return headers
  }

  private async postRaw(
    payload: JsonRpcRequest | JsonRpcNotification,
    options: { signal?: AbortSignal; timeoutMs?: number; isInitialize?: boolean },
  ): Promise<Response> {
    const endpointErr = this.policy.validateEndpoint(this.server.endpoint)
    if (endpointErr) {
      throw new MCPTransportError('mcp_ssrf_blocked', endpointErr, { dispatched: false })
    }

    const timeoutMs = Math.max(500, Math.min(25_000, options.timeoutMs ?? this.server.timeoutMs))
    if (options.signal?.aborted) {
      throw new MCPTransportError('cancelled', '请求在发送前已取消', { dispatched: false })
    }

    const controller = new AbortController()
    let timedOut = false
    const onParentAbort = () => controller.abort(options.signal?.reason)
    options.signal?.addEventListener('abort', onParentAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort(new Error(`MCP 请求超时（${timeoutMs}ms）`))
    }, timeoutMs)

    let currentUrl = this.server.endpoint
    let dispatched = false
    const bodyText = JSON.stringify(payload)
    const headers = this.buildHeaders(options.isInitialize)

    try {
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
        const hopErr = validateFetchUrl(currentUrl)
        if (hopErr) {
          throw new MCPTransportError('mcp_ssrf_blocked', `URL 安全拦截：${hopErr}`, {
            dispatched,
          })
        }

        dispatched = true
        const res = await fetch(currentUrl, {
          method: 'POST',
          headers,
          body: bodyText,
          redirect: 'manual',
          signal: controller.signal,
        })

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location')
          if (!location) {
            throw new MCPTransportError('mcp_redirect_error', `HTTP ${res.status} 缺少 Location`, {
              dispatched: true,
              httpStatus: res.status,
            })
          }
          if (hop === MAX_REDIRECT_HOPS) {
            throw new MCPTransportError('mcp_redirect_limit', 'MCP 重定向次数超过安全上限', {
              dispatched: true,
            })
          }
          const nextUrl = new URL(location, currentUrl).toString()
          if (new URL(nextUrl).origin !== new URL(currentUrl).origin && this.secrets.length > 0) {
            throw new MCPTransportError(
              'mcp_cross_origin_redirect',
              '拒绝携带凭证向跨源地址重定向',
              { dispatched: true },
            )
          }
          currentUrl = nextUrl
          continue
        }

        return res
      }
      throw new MCPTransportError('mcp_redirect_limit', 'MCP 重定向次数超过安全上限', {
        dispatched,
      })
    } catch (error) {
      if (error instanceof MCPTransportError) throw error
      if (timedOut) {
        throw new MCPTransportError('timeout', `MCP 请求超时（${timeoutMs}ms）`, { dispatched })
      }
      if (options.signal?.aborted) {
        throw new MCPTransportError('cancelled', 'MCP 请求已取消', { dispatched })
      }
      const msg = error instanceof Error ? error.message : String(error)
      throw new MCPTransportError('mcp_network_error', `MCP 网络错误：${this.scrub(msg)}`, {
        dispatched,
      })
    } finally {
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onParentAbort)
    }
  }

  private async sendNotification(
    notice: JsonRpcNotification,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<void> {
    const res = await this.postRaw(notice, options)
    if (res.status >= 400) {
      const body = await this.readBoundedText(res, 4096).catch(() => '')
      throw new MCPTransportError(
        'mcp_http_error',
        `MCP notifications/initialized 返回 HTTP ${res.status}${body ? `：${this.scrub(body)}` : ''}`,
        { dispatched: true, httpStatus: res.status },
      )
    }
  }

  private async sendRpc<T>(
    request: JsonRpcRequest,
    options: { signal?: AbortSignal; timeoutMs?: number; isInitialize?: boolean },
  ): Promise<{ response: JsonRpcResponse<T>; headers: Headers }> {
    const res = await this.postRaw(request, options)
    if (res.status < 200 || res.status >= 300) {
      const errBody = await this.readBoundedText(res, 4096).catch(() => '')
      throw new MCPTransportError(
        'mcp_http_error',
        `MCP Server 返回 HTTP ${res.status}${errBody ? `：${this.scrub(errBody)}` : ''}`,
        { dispatched: true, httpStatus: res.status },
      )
    }

    const contentType = (res.headers.get('content-type') ?? '').toLowerCase()
    if (contentType.includes('text/event-stream')) {
      const response = await this.readSseRpcResponse<T>(res, request.id)
      return { response, headers: res.headers }
    }

    const rawText = await this.readBoundedText(res, this.server.maxResultBytes)
    let parsed: unknown
    try {
      parsed = JSON.parse(rawText)
    } catch {
      throw new MCPTransportError('mcp_bad_json', 'MCP Server 返回了非法的 JSON 响应', {
        dispatched: true,
      })
    }

    const rpc = pickMatchingJsonRpc<T>(parsed, request.id)
    if (!rpc) {
      throw new MCPTransportError('mcp_missing_rpc_id', 'MCP 响应缺少匹配的 JSON-RPC id', {
        dispatched: true,
      })
    }
    return { response: rpc, headers: res.headers }
  }

  /** 按 `maxBytes` 硬上限读取文本响应体，超过上限立刻中断流并报错 */
  private async readBoundedText(res: Response, maxBytes: number): Promise<string> {
    if (!res.body) return ''
    const reader = res.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) {
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel('MCP response exceeded maxResultBytes').catch(() => undefined)
            throw new MCPTransportError(
              'mcp_result_too_large',
              `MCP 响应体积超过限制（>${maxBytes} 字节）`,
              { dispatched: true },
            )
          }
          chunks.push(value)
        }
      }
    } finally {
      reader.releaseLock()
    }
    const merged = new Uint8Array(total)
    let offset = 0
    for (const c of chunks) {
      merged.set(c, offset)
      offset += c.byteLength
    }
    return new TextDecoder().decode(merged)
  }

  /** 解析 Streamable HTTP `text/event-stream` SSE 响应帧，匹配目标请求 `id` 即刻返回 */
  private async readSseRpcResponse<T>(
    res: Response,
    expectedId: number | string,
  ): Promise<JsonRpcResponse<T>> {
    if (!res.body) {
      throw new MCPTransportError('mcp_empty_sse', 'MCP SSE 响应流为空', { dispatched: true })
    }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let totalBytes = 0
    let buffer = ''
    let dataLines: string[] = []

    const tryFlushEvent = (): JsonRpcResponse<T> | null => {
      if (dataLines.length === 0) return null
      const payload = dataLines.join('\n').trim()
      dataLines = []
      if (!payload) return null
      try {
        const parsed = JSON.parse(payload) as unknown
        return pickMatchingJsonRpc<T>(parsed, expectedId)
      } catch {
        return null
      }
    }

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (value) {
          totalBytes += value.byteLength
          if (totalBytes > this.server.maxResultBytes) {
            await reader.cancel('MCP SSE exceeded maxResultBytes').catch(() => undefined)
            throw new MCPTransportError(
              'mcp_result_too_large',
              `MCP SSE 流体积超过限制（>${this.server.maxResultBytes} 字节）`,
              { dispatched: true },
            )
          }
          buffer += decoder.decode(value, { stream: !done })
        } else if (done) {
          buffer += decoder.decode()
        }

        let nlIndex: number
        while ((nlIndex = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nlIndex).replace(/\r$/, '')
          buffer = buffer.slice(nlIndex + 1)

          if (line === '') {
            const matched = tryFlushEvent()
            if (matched) {
              await reader.cancel().catch(() => undefined)
              return matched
            }
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }

        if (done) {
          if (buffer.trim().startsWith('data:')) {
            dataLines.push(buffer.trim().slice(5).trimStart())
          }
          const matched = tryFlushEvent()
          if (matched) return matched
          break
        }
      }
    } finally {
      reader.releaseLock()
    }

    throw new MCPTransportError(
      'mcp_sse_incomplete',
      'MCP SSE 响应流结束但未收到匹配的 JSON-RPC 响应帧',
      { dispatched: true },
    )
  }
}

function pickMatchingJsonRpc<T>(
  parsed: unknown,
  expectedId: number | string,
): JsonRpcResponse<T> | null {
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const found = pickMatchingJsonRpc<T>(item, expectedId)
      if (found) return found
    }
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const rec = parsed as Record<string, unknown>
  if (rec['jsonrpc'] !== '2.0') return null
  if (rec['id'] === expectedId || String(rec['id']) === String(expectedId)) {
    return rec as unknown as JsonRpcResponse<T>
  }
  // 部分服务端在顶层错误时返回 id: null
  if (rec['id'] === null && rec['error']) {
    return rec as unknown as JsonRpcResponse<T>
  }
  return null
}
