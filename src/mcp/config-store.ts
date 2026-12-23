/**
 * MCPConfigStore：MCP Server 配置、服务端加密/隔离凭证、动态工具目录、调用日志与持久化幂等账本的 D1 存储层。
 */
import type { PluginDB } from '@qqbot/sdk'
import type { JsonSchema, PermissionLevel, ToolAnnotations, ToolSideEffect } from '../tools/types.js'
import { defaultMCPPolicy, type MCPPolicy } from './policy.js'
import type {
  MCPAuthConfig,
  MCPCallLogRecord,
  MCPDiscoveredToolRecord,
  MCPIdempotencyRecord,
  MCPPublicServerView,
  MCPServerInfo,
  MCPServerRecord,
  MCPWireTool,
} from './types.js'

const encoder = new TextEncoder()

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return (JSON.parse(raw) as T) ?? fallback
  } catch {
    return fallback
  }
}

export async function buildMcpModelToolName(serverId: string, toolName: string): Promise<string> {
  const sanitizeSlug = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_')
  const readable = `mcp.${sanitizeSlug(serverId)}.${sanitizeSlug(toolName)}`
  if (readable.length <= 64) return readable
  const hash = (await sha256Hex(`${serverId}:${toolName}`)).slice(0, 14)
  return `${readable.slice(0, 49)}_${hash}`
}

interface RawServerRow {
  id: string
  name: string
  endpoint: string
  transport: string
  auth_json: string
  enabled: number
  timeout_ms: number
  max_calls_per_run: number
  max_result_bytes: number
  tool_whitelist_json: string
  require_confirmation: number
  protocol_version: string | null
  server_info_json: string | null
  last_status: string
  last_error: string | null
  last_connected_at: number | null
  created_at: number
  updated_at: number
}

interface RawToolRow {
  id: string
  server_id: string
  tool_name: string
  model_tool_name: string
  title: string
  description: string
  input_schema_json: string
  output_schema_json: string | null
  annotations_json: string
  enabled: number
  permission_level: number
  side_effect: ToolSideEffect
  require_confirmation: number
  revision: string
  discovered_at: number
  updated_at: number
}

function mapServerRow(row: RawServerRow): MCPServerRecord {
  const auth = parseJsonSafe<MCPAuthConfig>(row.auth_json, { type: 'none' })
  const serverInfo = parseJsonSafe<MCPServerInfo | undefined>(row.server_info_json, undefined)
  return {
    id: row.id,
    name: row.name,
    endpoint: row.endpoint,
    transport: 'streamable-http',
    auth: auth && typeof auth === 'object' && 'type' in auth ? auth : { type: 'none' },
    enabled: Boolean(row.enabled),
    timeoutMs: Number(row.timeout_ms ?? 12_000),
    maxCallsPerRun: Number(row.max_calls_per_run ?? 6),
    maxResultBytes: Number(row.max_result_bytes ?? 262_144),
    toolWhitelist: parseJsonSafe<string[]>(row.tool_whitelist_json, []),
    requireConfirmation: Boolean(row.require_confirmation),
    ...(row.protocol_version ? { protocolVersion: row.protocol_version } : {}),
    ...(serverInfo ? { serverInfo } : {}),
    lastStatus:
      row.last_status === 'healthy' || row.last_status === 'failed' ? row.last_status : 'untested',
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(row.last_connected_at ? { lastConnectedAt: Number(row.last_connected_at) } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

function mapToolRow(row: RawToolRow): MCPDiscoveredToolRecord {
  const outputSchema = parseJsonSafe<JsonSchema | undefined>(row.output_schema_json, undefined)
  return {
    id: row.id,
    serverId: row.server_id,
    toolName: row.tool_name,
    modelToolName: row.model_tool_name,
    title: row.title,
    description: row.description,
    inputSchema: parseJsonSafe<JsonSchema>(row.input_schema_json, { type: 'object', properties: {} }),
    ...(outputSchema ? { outputSchema } : {}),
    annotations: parseJsonSafe<ToolAnnotations>(row.annotations_json, {}),
    enabled: Boolean(row.enabled),
    permissionLevel: Math.max(0, Math.min(5, Number(row.permission_level ?? 2))) as PermissionLevel,
    sideEffect: row.side_effect || 'external_write',
    requireConfirmation: Boolean(row.require_confirmation),
    revision: row.revision,
    discoveredAt: Number(row.discovered_at),
    updatedAt: Number(row.updated_at),
  }
}

export class MCPConfigStore {
  private readonly policy: MCPPolicy

  constructor(
    readonly db: PluginDB,
    policy: MCPPolicy = defaultMCPPolicy,
  ) {
    this.policy = policy
  }

  toPublicServer(server: MCPServerRecord): MCPPublicServerView {
    const { auth, ...rest } = server
    return {
      ...rest,
      auth: this.policy.toPublicAuthSummary(auth),
    }
  }

  async listServers(): Promise<MCPServerRecord[]> {
    const rows = await this.db.all<RawServerRow>(
      `SELECT * FROM {mcp_servers} ORDER BY created_at ASC`,
    )
    return rows.map(mapServerRow)
  }

  async listPublicServers(): Promise<MCPPublicServerView[]> {
    const servers = await this.listServers()
    return servers.map((s) => this.toPublicServer(s))
  }

  async getServer(id: string): Promise<MCPServerRecord | null> {
    const row = await this.db.first<RawServerRow>(
      `SELECT * FROM {mcp_servers} WHERE id = ?`,
      id.trim(),
    )
    return row ? mapServerRow(row) : null
  }

  /**
   * 新增或更新 MCP Server。
   * 支持 `writeOnly` 密钥保留语义：更新已有服务且未显式传入新密钥、也未设 `clearAuth: true` 时，自动保留已存凭证。
   */
  async upsertServer(input: {
    id: string
    name: string
    endpoint: string
    auth?: Partial<MCPAuthConfig> & { type?: MCPAuthConfig['type'] }
    clearAuth?: boolean
    enabled?: boolean
    timeoutMs?: number
    maxCallsPerRun?: number
    maxResultBytes?: number
    toolWhitelist?: string[]
    requireConfirmation?: boolean
  }): Promise<MCPServerRecord> {
    const id = input.id.trim()
    const idErr = this.policy.validateServerId(id)
    if (idErr) throw new Error(idErr)

    const name = input.name.trim()
    if (!name || name.length > 64) throw new Error('服务名称需为 1–64 个字符')

    const endpoint = input.endpoint.trim()
    const endpointErr = this.policy.validateEndpoint(endpoint)
    if (endpointErr) throw new Error(endpointErr)

    const existing = await this.getServer(id)
    const now = Date.now()

    let nextAuth: MCPAuthConfig
    if (input.clearAuth) {
      nextAuth = { type: 'none' }
    } else if (!input.auth || !input.auth.type) {
      nextAuth = existing?.auth ?? { type: 'none' }
    } else if (input.auth.type === 'none') {
      nextAuth = { type: 'none' }
    } else if (input.auth.type === 'bearer') {
      const token =
        typeof input.auth.token === 'string' && input.auth.token.trim()
          ? input.auth.token.trim()
          : existing?.auth.type === 'bearer'
            ? existing.auth.token
            : ''
      nextAuth = { type: 'bearer', token }
    } else if (input.auth.type === 'header') {
      const headerName =
        typeof input.auth.headerName === 'string' && input.auth.headerName.trim()
          ? input.auth.headerName.trim()
          : existing?.auth.type === 'header'
            ? existing.auth.headerName
            : 'X-API-Key'
      const headerValue =
        typeof input.auth.headerValue === 'string' && input.auth.headerValue.trim()
          ? input.auth.headerValue.trim()
          : existing?.auth.type === 'header'
            ? existing.auth.headerValue
            : ''
      nextAuth = { type: 'header', headerName, headerValue }
    } else if (input.auth.type === 'basic') {
      const username =
        typeof input.auth.username === 'string' && input.auth.username.trim()
          ? input.auth.username.trim()
          : existing?.auth.type === 'basic'
            ? existing.auth.username
            : ''
      const password =
        typeof input.auth.password === 'string' && input.auth.password
          ? input.auth.password
          : existing?.auth.type === 'basic'
            ? existing.auth.password
            : ''
      nextAuth = { type: 'basic', username, password }
    } else {
      nextAuth = { type: 'none' }
    }

    const authErr = this.policy.validateAuthConfig(nextAuth)
    if (authErr) throw new Error(authErr)

    const timeoutMs = Math.max(1000, Math.min(25_000, Math.trunc(input.timeoutMs ?? existing?.timeoutMs ?? 12_000)))
    const maxCallsPerRun = Math.max(1, Math.min(30, Math.trunc(input.maxCallsPerRun ?? existing?.maxCallsPerRun ?? 6)))
    const maxResultBytes = Math.max(
      4096,
      Math.min(1_048_576, Math.trunc(input.maxResultBytes ?? existing?.maxResultBytes ?? 262_144)),
    )
    const toolWhitelist = input.toolWhitelist
      ? [...new Set(input.toolWhitelist.map((s) => s.trim()).filter(Boolean))]
      : (existing?.toolWhitelist ?? [])
    // 带外部副作用的写工具默认要求用户确认（只读工具不受此开关影响，由 annotations.readOnlyHint 自动豁免）
    const requireConfirmation = input.requireConfirmation ?? existing?.requireConfirmation ?? true
    const enabled = input.enabled ?? existing?.enabled ?? true

    await this.db.run(
      `INSERT INTO {mcp_servers} (
         id, name, endpoint, transport, auth_json, enabled, timeout_ms,
         max_calls_per_run, max_result_bytes, tool_whitelist_json, require_confirmation,
         protocol_version, server_info_json, last_status, last_error, last_connected_at,
         created_at, updated_at
       ) VALUES (?, ?, ?, 'streamable-http', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         endpoint = excluded.endpoint,
         auth_json = excluded.auth_json,
         enabled = excluded.enabled,
         timeout_ms = excluded.timeout_ms,
         max_calls_per_run = excluded.max_calls_per_run,
         max_result_bytes = excluded.max_result_bytes,
         tool_whitelist_json = excluded.tool_whitelist_json,
         require_confirmation = excluded.require_confirmation,
         updated_at = excluded.updated_at`,
      id,
      name,
      endpoint,
      JSON.stringify(nextAuth),
      enabled ? 1 : 0,
      timeoutMs,
      maxCallsPerRun,
      maxResultBytes,
      JSON.stringify(toolWhitelist),
      requireConfirmation ? 1 : 0,
      existing?.protocolVersion ?? null,
      existing?.serverInfo ? JSON.stringify(existing.serverInfo) : null,
      existing?.lastStatus ?? 'untested',
      existing?.lastError ?? null,
      existing?.lastConnectedAt ?? null,
      existing?.createdAt ?? now,
      now,
    )

    return (await this.getServer(id))!
  }

  async setServerEnabled(id: string, enabled: boolean): Promise<boolean> {
    const res = await this.db.run(
      `UPDATE {mcp_servers} SET enabled = ?, updated_at = ? WHERE id = ?`,
      enabled ? 1 : 0,
      Date.now(),
      id.trim(),
    )
    return res.changes > 0
  }

  async updateConnectionHealth(
    id: string,
    health: {
      status: 'healthy' | 'failed'
      protocolVersion?: string
      serverInfo?: MCPServerInfo
      error?: string
    },
  ): Promise<void> {
    const now = Date.now()
    await this.db.run(
      `UPDATE {mcp_servers}
       SET last_status = ?,
           protocol_version = COALESCE(?, protocol_version),
           server_info_json = COALESCE(?, server_info_json),
           last_error = ?,
           last_connected_at = CASE WHEN ? = 'healthy' THEN ? ELSE last_connected_at END,
           updated_at = ?
       WHERE id = ?`,
      health.status,
      health.protocolVersion ?? null,
      health.serverInfo ? JSON.stringify(health.serverInfo) : null,
      health.error ?? null,
      health.status,
      now,
      now,
      id,
    )
  }

  async deleteServer(id: string): Promise<boolean> {
    const trimmed = id.trim()
    const results = await this.db.batch([
      { sql: `DELETE FROM {mcp_tools} WHERE server_id = ?`, params: [trimmed] },
      { sql: `DELETE FROM {mcp_servers} WHERE id = ?`, params: [trimmed] },
    ])
    return (results[1]?.changes ?? 0) > 0
  }

  // ---------------------------------------------------------------- 工具发现缓存与单工具权限

  async listTools(serverId?: string): Promise<MCPDiscoveredToolRecord[]> {
    const rows = serverId
      ? await this.db.all<RawToolRow>(
          `SELECT * FROM {mcp_tools} WHERE server_id = ? ORDER BY tool_name ASC`,
          serverId,
        )
      : await this.db.all<RawToolRow>(
          `SELECT * FROM {mcp_tools} ORDER BY server_id ASC, tool_name ASC`,
        )
    return rows.map(mapToolRow)
  }

  async syncDiscoveredTools(
    server: MCPServerRecord,
    wireTools: readonly MCPWireTool[],
  ): Promise<MCPDiscoveredToolRecord[]> {
    const existingList = await this.listTools(server.id)
    const existingByName = new Map(existingList.map((t) => [t.toolName, t]))
    const now = Date.now()
    const seenIds = new Set<string>()
    const statements: Array<{ sql: string; params: unknown[] }> = []

    for (const rawTool of wireTools) {
      const sanitized = this.policy.sanitizeRemoteTool(rawTool)
      if (!sanitized.valid) continue

      const id = `${server.id}:${sanitized.name}`
      seenIds.add(id)
      const prev = existingByName.get(sanitized.name)
      const modelToolName = await buildMcpModelToolName(server.id, sanitized.name)
      const defaultSafety = this.policy.deriveDefaultToolSafety(rawTool.annotations, server)

      // 保留管理员曾对单个工具做过的开关与权限覆盖；新发现的工具遵循白名单策略
      const enabled = prev
        ? prev.enabled
        : server.toolWhitelist.length === 0 || server.toolWhitelist.includes(sanitized.name)
      const permissionLevel = prev ? prev.permissionLevel : defaultSafety.permissionLevel
      const sideEffect = prev ? prev.sideEffect : defaultSafety.sideEffect
      const requireConfirmation = prev ? prev.requireConfirmation : defaultSafety.requireConfirmation

      const revision = (
        await sha256Hex(
          JSON.stringify({
            serverId: server.id,
            endpoint: server.endpoint,
            toolName: sanitized.name,
            inputSchema: sanitized.inputSchema,
            permissionLevel,
            sideEffect,
            requireConfirmation,
          }),
        )
      ).slice(0, 24)

      statements.push({
        sql: `INSERT INTO {mcp_tools} (
                id, server_id, tool_name, model_tool_name, title, description,
                input_schema_json, output_schema_json, annotations_json,
                enabled, permission_level, side_effect, require_confirmation,
                revision, discovered_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                model_tool_name = excluded.model_tool_name,
                title = excluded.title,
                description = excluded.description,
                input_schema_json = excluded.input_schema_json,
                output_schema_json = excluded.output_schema_json,
                annotations_json = excluded.annotations_json,
                revision = excluded.revision,
                updated_at = excluded.updated_at`,
        params: [
          id,
          server.id,
          sanitized.name,
          modelToolName,
          sanitized.title,
          sanitized.description,
          JSON.stringify(sanitized.inputSchema),
          rawTool.outputSchema ? JSON.stringify(rawTool.outputSchema) : null,
          JSON.stringify(rawTool.annotations ?? {}),
          enabled ? 1 : 0,
          permissionLevel,
          sideEffect,
          requireConfirmation ? 1 : 0,
          revision,
          prev?.discoveredAt ?? now,
          now,
        ],
      })
    }

    // 清理服务端已下线的旧工具
    for (const old of existingList) {
      if (!seenIds.has(old.id)) {
        statements.push({
          sql: `DELETE FROM {mcp_tools} WHERE id = ?`,
          params: [old.id],
        })
      }
    }

    for (let offset = 0; offset < statements.length; offset += 40) {
      await this.db.batch(statements.slice(offset, offset + 40))
    }

    return this.listTools(server.id)
  }

  /** 管理员单独控制某个 MCP 工具的启用状态、权限级别、副作用级别或二次确认开关 */
  async updateToolPolicy(
    toolId: string,
    patch: {
      enabled?: boolean
      permissionLevel?: PermissionLevel
      sideEffect?: ToolSideEffect
      requireConfirmation?: boolean
    },
  ): Promise<MCPDiscoveredToolRecord | null> {
    const row = await this.db.first<RawToolRow>(`SELECT * FROM {mcp_tools} WHERE id = ?`, toolId)
    if (!row) return null
    const existing = mapToolRow(row)
    const server = await this.getServer(existing.serverId)

    const enabled = patch.enabled ?? existing.enabled
    const permissionLevel =
      patch.permissionLevel !== undefined
        ? (Math.max(0, Math.min(5, Math.trunc(patch.permissionLevel))) as PermissionLevel)
        : existing.permissionLevel
    const sideEffect = patch.sideEffect ?? existing.sideEffect
    const requireConfirmation = patch.requireConfirmation ?? existing.requireConfirmation

    const revision = (
      await sha256Hex(
        JSON.stringify({
          serverId: existing.serverId,
          endpoint: server?.endpoint ?? '',
          toolName: existing.toolName,
          inputSchema: existing.inputSchema,
          permissionLevel,
          sideEffect,
          requireConfirmation,
        }),
      )
    ).slice(0, 24)

    await this.db.run(
      `UPDATE {mcp_tools}
       SET enabled = ?, permission_level = ?, side_effect = ?, require_confirmation = ?,
           revision = ?, updated_at = ?
       WHERE id = ?`,
      enabled ? 1 : 0,
      permissionLevel,
      sideEffect,
      requireConfirmation ? 1 : 0,
      revision,
      Date.now(),
      toolId,
    )

    const updated = await this.db.first<RawToolRow>(`SELECT * FROM {mcp_tools} WHERE id = ?`, toolId)
    return updated ? mapToolRow(updated) : null
  }

  // ---------------------------------------------------------------- 调用日志与持久化幂等账本

  async recordCallLog(entry: Omit<MCPCallLogRecord, 'id' | 'createdAt'>): Promise<void> {
    await this.db.run(
      `INSERT INTO {mcp_call_logs} (
         id, server_id, tool_name, conversation, run_id, actor_id,
         args_summary, status, duration_ms, error_message, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      crypto.randomUUID(),
      entry.serverId,
      entry.toolName,
      entry.conversation,
      entry.runId,
      entry.actorId,
      entry.argsSummary,
      entry.status,
      entry.durationMs,
      entry.errorMessage ?? null,
      Date.now(),
    )
  }

  async listCallLogs(options: { serverId?: string; limit?: number } = {}): Promise<MCPCallLogRecord[]> {
    const limit = Math.max(1, Math.min(200, options.limit ?? 50))
    const rows = options.serverId
      ? await this.db.all<{
          id: string
          server_id: string
          tool_name: string
          conversation: string
          run_id: string
          actor_id: string
          args_summary: string
          status: string
          duration_ms: number
          error_message: string | null
          created_at: number
        }>(
          `SELECT * FROM {mcp_call_logs} WHERE server_id = ? ORDER BY created_at DESC LIMIT ?`,
          options.serverId,
          limit,
        )
      : await this.db.all<{
          id: string
          server_id: string
          tool_name: string
          conversation: string
          run_id: string
          actor_id: string
          args_summary: string
          status: string
          duration_ms: number
          error_message: string | null
          created_at: number
        }>(`SELECT * FROM {mcp_call_logs} ORDER BY created_at DESC LIMIT ?`, limit)

    return rows.map((r) => ({
      id: r.id,
      serverId: r.server_id,
      toolName: r.tool_name,
      conversation: r.conversation,
      runId: r.run_id,
      actorId: r.actor_id,
      argsSummary: r.args_summary,
      status: r.status,
      durationMs: Number(r.duration_ms ?? 0),
      ...(r.error_message ? { errorMessage: r.error_message } : {}),
      createdAt: Number(r.created_at),
    }))
  }

  async getIdempotency(key: string): Promise<MCPIdempotencyRecord | null> {
    const row = await this.db.first<{
      idempotency_key: string
      server_id: string
      tool_name: string
      run_id: string
      call_id: string
      args_hash: string
      side_effect: ToolSideEffect
      status: MCPIdempotencyRecord['status']
      result_json: string | null
      created_at: number
      updated_at: number
    }>(`SELECT * FROM {mcp_idempotency} WHERE idempotency_key = ?`, key)
    if (!row) return null
    return {
      idempotencyKey: row.idempotency_key,
      serverId: row.server_id,
      toolName: row.tool_name,
      runId: row.run_id,
      callId: row.call_id,
      argsHash: row.args_hash,
      sideEffect: row.side_effect,
      status: row.status,
      ...(row.result_json ? { resultJson: row.result_json } : {}),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    }
  }

  async saveIdempotency(record: Omit<MCPIdempotencyRecord, 'createdAt' | 'updatedAt'>): Promise<void> {
    const now = Date.now()
    await this.db.run(
      `INSERT INTO {mcp_idempotency} (
         idempotency_key, server_id, tool_name, run_id, call_id,
         args_hash, side_effect, status, result_json, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(idempotency_key) DO UPDATE SET
         status = excluded.status,
         result_json = excluded.result_json,
         updated_at = excluded.updated_at`,
      record.idempotencyKey,
      record.serverId,
      record.toolName,
      record.runId,
      record.callId,
      record.argsHash,
      record.sideEffect,
      record.status,
      record.resultJson ?? null,
      now,
      now,
    )
  }

  async pruneOldRecords(olderThanMs: number): Promise<void> {
    const cutoff = Date.now() - olderThanMs
    await this.db.batch([
      { sql: `DELETE FROM {mcp_call_logs} WHERE created_at < ?`, params: [cutoff] },
      { sql: `DELETE FROM {mcp_idempotency} WHERE created_at < ?`, params: [cutoff] },
    ])
  }
}
