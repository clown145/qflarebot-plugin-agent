/**
 * MCP Gateway 统一入口工厂：组装 `MCPConfigStore`、`MCPPolicy`、`MCPClientManager`、
 * `MCPRegistry`、`MCPExecutor` 与 `MCPToolAdapter`。
 */
import type { Logger, PluginDB } from '@qqbot/sdk'
import type { RegisteredTool } from '../tools/types.js'
import { MCPClientManager } from './client-manager.js'
import { MCPConfigStore } from './config-store.js'
import { MCPExecutor } from './executor.js'
import { MCPPolicy } from './policy.js'
import { MCPRegistry } from './registry.js'
import { MCPToolAdapter } from './tool-adapter.js'

export interface MCPGateway {
  readonly policy: MCPPolicy
  readonly store: MCPConfigStore
  readonly manager: MCPClientManager
  readonly registry: MCPRegistry
  readonly executor: MCPExecutor
  readonly adapter: MCPToolAdapter
  loadTools(options?: {
    includeDisabledForCatalog?: boolean
    autoDiscoverUntested?: boolean
  }): Promise<RegisteredTool[]>
  close(): Promise<void>
}

export function createMCPGateway(input: { db: PluginDB; logger?: Logger }): MCPGateway {
  const policy = new MCPPolicy()
  const store = new MCPConfigStore(input.db, policy)
  const manager = new MCPClientManager(store, {
    policy,
    ...(input.logger ? { logger: input.logger } : {}),
  })
  const registry = new MCPRegistry(manager, policy)
  const executor = new MCPExecutor(manager, policy)
  const adapter = new MCPToolAdapter(executor)

  return {
    policy,
    store,
    manager,
    registry,
    executor,
    adapter,
    async loadTools(options) {
      const entries = await registry.listAvailableTools(options)
      return adapter.toRegisteredTools(entries)
    },
    async close() {
      await manager.closeAll()
    },
  }
}
