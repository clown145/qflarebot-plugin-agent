/**
 * MCP Gateway（V1.1）协议与存储类型定义。
 * 遵循官方 Model Context Protocol（Streamable HTTP `2025-06-18` / `2025-03-26` 及向后兼容 `2024-11-05`）。
 */
import type { JsonSchema, PermissionLevel, ToolAnnotations, ToolSideEffect } from '../tools/types.js'

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = [
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const

export type MCPProtocolVersion = (typeof SUPPORTED_MCP_PROTOCOL_VERSIONS)[number] | string

// ---------------------------------------------------------------- JSON-RPC 2.0

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number | string
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: Record<string, unknown>
}

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcResponse<T = unknown> {
  jsonrpc: '2.0'
  id: number | string | null
  result?: T
  error?: JsonRpcErrorObject
}

// ---------------------------------------------------------------- MCP Wire Shapes

export interface MCPServerInfo {
  name: string
  version: string
  title?: string
}

export interface MCPServerCapabilities {
  tools?: { listChanged?: boolean }
  resources?: Record<string, unknown>
  prompts?: Record<string, unknown>
  [key: string]: unknown
}

export interface MCPInitializeResult {
  protocolVersion: string
  capabilities: MCPServerCapabilities
  serverInfo: MCPServerInfo
  instructions?: string
}

export interface MCPWireTool {
  name: string
  title?: string
  description?: string
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  annotations?: ToolAnnotations
}

export interface MCPListToolsResult {
  tools: MCPWireTool[]
  nextCursor?: string
}

export type MCPContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'audio'; data: string; mimeType: string }
  | {
      type: 'resource'
      resource: { uri: string; mimeType?: string; text?: string; blob?: string }
    }
  | { type: 'resource_link'; uri: string; name?: string; description?: string; mimeType?: string }

export interface MCPCallToolResult {
  content?: MCPContentBlock[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

// ---------------------------------------------------------------- 鉴权与持久化配置

export type MCPAuthConfig =
  | { type: 'none' }
  | { type: 'bearer'; token: string }
  | { type: 'header'; headerName: string; headerValue: string }
  | { type: 'basic'; username: string; password: string }

/** 对外（管理面板 GET / 日志 / 导出）安全脱敏后的鉴权摘要，绝不含明文密钥 */
export interface MCPPublicAuthSummary {
  type: 'none' | 'bearer' | 'header' | 'basic'
  hasSecret: boolean
  headerName?: string
  username?: string
}

export interface MCPServerRecord {
  id: string
  name: string
  endpoint: string
  transport: 'streamable-http'
  auth: MCPAuthConfig
  enabled: boolean
  timeoutMs: number
  maxCallsPerRun: number
  maxResultBytes: number
  toolWhitelist: string[]
  requireConfirmation: boolean
  protocolVersion?: string
  serverInfo?: MCPServerInfo
  lastStatus: 'untested' | 'healthy' | 'failed'
  lastError?: string
  lastConnectedAt?: number
  createdAt: number
  updatedAt: number
}

/** 剥离 `auth` 明文凭证后的公开服务端视图 */
export interface MCPPublicServerView extends Omit<MCPServerRecord, 'auth'> {
  auth: MCPPublicAuthSummary
}

export interface MCPDiscoveredToolRecord {
  id: string
  serverId: string
  toolName: string
  modelToolName: string
  title: string
  description: string
  inputSchema: JsonSchema
  outputSchema?: JsonSchema
  annotations: ToolAnnotations
  enabled: boolean
  permissionLevel: PermissionLevel
  sideEffect: ToolSideEffect
  requireConfirmation: boolean
  revision: string
  discoveredAt: number
  updatedAt: number
}

export interface MCPCallLogRecord {
  id: string
  serverId: string
  toolName: string
  conversation: string
  runId: string
  actorId: string
  argsSummary: string
  status: string
  durationMs: number
  errorMessage?: string
  createdAt: number
}

export interface MCPIdempotencyRecord {
  idempotencyKey: string
  serverId: string
  toolName: string
  runId: string
  callId: string
  argsHash: string
  sideEffect: ToolSideEffect
  status: 'in_flight' | 'completed' | 'failed' | 'unknown'
  resultJson?: string
  createdAt: number
  updatedAt: number
}

export interface MCPConnectionTestResult {
  ok: boolean
  serverId: string
  latencyMs: number
  protocolVersion?: string
  serverInfo?: MCPServerInfo
  toolCount?: number
  tools?: MCPDiscoveredToolRecord[]
  sessionIdIssued?: boolean
  error?: string
}
