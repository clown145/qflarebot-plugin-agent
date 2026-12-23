/**
 * MCPRegistry：汇总当前所有已启用 MCP Server 及其被授权的工具清单，供 `MCPToolAdapter` 注入 Agent 工具中心。
 */
import type { MCPClientManager } from './client-manager.js'
import { defaultMCPPolicy, type MCPPolicy } from './policy.js'
import type { MCPDiscoveredToolRecord, MCPServerRecord } from './types.js'

export interface ActiveMCPToolEntry {
  server: MCPServerRecord
  tool: MCPDiscoveredToolRecord
}

export class MCPRegistry {
  private readonly policy: MCPPolicy

  constructor(
    private readonly manager: MCPClientManager,
    policy: MCPPolicy = defaultMCPPolicy,
  ) {
    this.policy = policy
  }

  /**
   * 加载运行时可向模型开放的活跃 MCP 工具（遵守服务开关、白名单与单工具开关）。
   * `includeDisabledForCatalog = true` 时返回已启用服务下的全部已发现工具（供管理页工具目录统一展示）。
   */
  async listAvailableTools(options: {
    includeDisabledForCatalog?: boolean
    autoDiscoverUntested?: boolean
  } = {}): Promise<ActiveMCPToolEntry[]> {
    const servers = await this.manager.store.listServers()
    const activeServers = options.includeDisabledForCatalog
      ? servers
      : servers.filter((s) => s.enabled)
    if (activeServers.length === 0) return []

    const entries: ActiveMCPToolEntry[] = []

    for (const server of activeServers) {
      let tools = await this.manager.store.listTools(server.id)
      if (
        tools.length === 0 &&
        server.enabled &&
        options.autoDiscoverUntested &&
        server.lastStatus === 'untested'
      ) {
        tools = await this.manager.ensureCatalogLoaded(server).catch(() => [])
      }

      for (const tool of tools) {
        if (options.includeDisabledForCatalog) {
          entries.push({ server, tool })
          continue
        }
        if (this.policy.isToolAllowedByServer(server, tool)) {
          entries.push({ server, tool })
        }
      }
    }

    return entries
  }
}
