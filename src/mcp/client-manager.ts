/**
 * MCPClientManager：管理多个远程 MCP Server 的连接池、握手测试、工具发现同步与故障隔离（借鉴 `cloudflare/agents`）。
 */
import type { Logger } from '@qqbot/sdk'
import type { MCPConfigStore } from './config-store.js'
import { MCPConnection } from './connection.js'
import { defaultMCPPolicy, type MCPPolicy } from './policy.js'
import type { MCPConnectionTestResult, MCPDiscoveredToolRecord, MCPServerRecord } from './types.js'

export class MCPClientManager {
  private readonly connections = new Map<string, MCPConnection>()
  private readonly policy: MCPPolicy

  constructor(
    readonly store: MCPConfigStore,
    options: { policy?: MCPPolicy; logger?: Logger } = {},
  ) {
    this.policy = options.policy ?? defaultMCPPolicy
    this.logger = options.logger
  }

  private readonly logger?: Logger

  /** 获取或创建当前请求周期内的 MCPConnection（同一轮多次调用复用同一 Mcp-Session-Id，避免重复握手） */
  async getConnection(serverId: string): Promise<MCPConnection> {
    const existing = this.connections.get(serverId)
    if (existing) return existing

    const server = await this.store.getServer(serverId)
    if (!server) throw new Error(`MCP 服务不存在：${serverId}`)
    if (!server.enabled) throw new Error(`MCP 服务已停用：${server.name}`)

    const conn = new MCPConnection(server, this.policy)
    this.connections.set(serverId, conn)
    return conn
  }

  /**
   * 管理面板「测试连接」与自动工具发现：
   * 真实执行 `initialize` → `notifications/initialized` → `tools/list`，
   * 将发现的工具同步进 `{mcp_tools}`，更新健康状态，并清理临时会话。
   */
  async testAndSyncServer(
    serverId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<MCPConnectionTestResult> {
    const startedAt = Date.now()
    const server = await this.store.getServer(serverId)
    if (!server) {
      return { ok: false, serverId, latencyMs: 0, error: `MCP 服务不存在：${serverId}` }
    }

    const conn = new MCPConnection(server, this.policy)
    const secrets = this.policy.extractSecrets(server.auth)
    try {
      const initResult = await conn.connect(options)
      const wireTools = await conn.listTools(options)
      const synced = await this.store.syncDiscoveredTools(server, wireTools)
      await this.store.updateConnectionHealth(server.id, {
        status: 'healthy',
        protocolVersion: initResult.protocolVersion,
        serverInfo: initResult.serverInfo,
      })

      return {
        ok: true,
        serverId: server.id,
        latencyMs: Date.now() - startedAt,
        protocolVersion: initResult.protocolVersion,
        serverInfo: initResult.serverInfo,
        toolCount: synced.length,
        tools: synced,
        sessionIdIssued: conn.currentSessionId !== null,
      }
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error)
      const safeError = this.policy.redactText(rawMsg, secrets, 400)
      await this.store
        .updateConnectionHealth(server.id, {
          status: 'failed',
          error: safeError,
        })
        .catch(() => undefined)

      this.logger?.warn('MCP 服务连接测试失败', { serverId: server.id, error: safeError })
      return {
        ok: false,
        serverId: server.id,
        latencyMs: Date.now() - startedAt,
        error: safeError,
      }
    } finally {
      await conn.close().catch(() => undefined)
    }
  }

  /**
   * 为尚未同步过工具目录、但已开启的 MCP Server 按需首次发现（带超时与故障隔离，单个服务离线绝不拖垮整轮对话）。
   */
  async ensureCatalogLoaded(server: MCPServerRecord): Promise<MCPDiscoveredToolRecord[]> {
    const cached = await this.store.listTools(server.id)
    if (cached.length > 0 || server.lastStatus === 'failed') return cached

    const test = await this.testAndSyncServer(server.id)
    return test.tools ?? []
  }

  /** 关闭本次 run 打开的所有活跃会话 */
  async closeAll(): Promise<void> {
    const active = [...this.connections.values()]
    this.connections.clear()
    await Promise.all(active.map((conn) => conn.close().catch(() => undefined)))
  }
}
