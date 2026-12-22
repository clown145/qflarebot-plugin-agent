/**
 * MCPToolAdapter：将动态发现的远程 MCP 工具转换为 Agent 标准 `RegisteredTool`（LLM Function Calling 格式），
 * 完整接入现有 `ToolRegistry`、权限层级、单工具开关（`{tool_settings}`）、人格白名单与检查点 `revision` 校验。
 */
import type { RegisteredTool } from '../tools/types.js'
import type { MCPExecutor } from './executor.js'
import type { ActiveMCPToolEntry } from './registry.js'

export class MCPToolAdapter {
  constructor(private readonly executor: MCPExecutor) {}

  toRegisteredTool(entry: ActiveMCPToolEntry): RegisteredTool {
    const { server, tool } = entry
    // 只读工具（level <= 1）使用 workspace:read（所有已知角色均可读），
    // 有外部写入或高权限要求的工具使用 plugin:use（群里陌生人角色默认无此 scope，群成员/单聊/管理员具备）
    const scopes = tool.permissionLevel <= 1 ? ['workspace:read'] : ['plugin:use']

    return {
      compatibility: {
        aliases: [`mcp.${server.id}.${tool.toolName}`],
        disabled: !server.enabled || !tool.enabled,
      },
      source: {
        type: 'mcp',
        id: server.id,
        name: `MCP · ${server.name}`,
      },
      definition: {
        name: tool.modelToolName,
        title: `${server.name} · ${tool.title || tool.toolName}`,
        description: `[MCP:${server.name}] ${tool.description}`,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
        permission: {
          level: tool.permissionLevel,
          scopes,
          confirmationRequired: tool.requireConfirmation,
        },
        sideEffect: tool.sideEffect,
        timeoutMs: server.timeoutMs,
        binding: {
          id: tool.id,
          revision: tool.revision,
        },
      },
      execute: (context) => this.executor.execute(server, tool, context),
    }
  }

  toRegisteredTools(entries: readonly ActiveMCPToolEntry[]): RegisteredTool[] {
    return entries.map((e) => this.toRegisteredTool(e))
  }
}
