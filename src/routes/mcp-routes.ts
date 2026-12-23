/**
 * MCP 服务管理 API 路由（全部 `auth: 'admin'`）。
 *
 * 覆盖：
 * - 新增 / 编辑远程 MCP Server（Streamable HTTP Endpoint、鉴权、超时、调用限制、工具白名单）
 * - 密钥隔离：所有对外响应均经 `toPublicServer()` 脱敏，仅返回 `auth.configured: boolean`，绝不回显明文 Token/Password
 * - 服务启用 / 禁用开关与删除
 * - 真实协议握手与工具发现测试（`initialize` + `tools/list`）
 * - 单个 MCP 工具的启用开关、权限等级、副作用分类与执行前确认策略
 * - 工具调用日志与错误详情查询
 */
import type { PluginContext, Route } from '@qqbot/sdk'
import type { AgentConfig } from '../config/index.js'
import { resolveConfig } from '../effective-config.js'
import { createMCPGateway } from '../mcp/index.js'
import type { MCPAuthConfig } from '../mcp/types.js'
import type { PermissionLevel, ToolSideEffect } from '../tools/types.js'
import { formatLocal } from './format.js'

const VALID_SIDE_EFFECTS: readonly ToolSideEffect[] = [
  'none',
  'workspace_write',
  'external_write',
  'dangerous',
]

function deriveServerId(rawId: unknown, name: string): string {
  if (typeof rawId === 'string' && rawId.trim()) return rawId.trim().toLowerCase()
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
  return slug && /^[a-z0-9]/.test(slug) ? slug : `mcp-${crypto.randomUUID().slice(0, 8)}`
}

export async function buildMcpAdminSnapshot(
  ctx: PluginContext<AgentConfig>,
  timezone: string,
  serverId?: string,
) {
  const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
  const [servers, tools, logs] = await Promise.all([
    gateway.store.listPublicServers(),
    gateway.store.listTools(serverId),
    gateway.store.listCallLogs({ ...(serverId ? { serverId } : {}), limit: 40 }),
  ])

  return {
    servers: servers.map((s) => ({
      ...s,
      lastConnectedAtLocal: s.lastConnectedAt ? formatLocal(s.lastConnectedAt, timezone) : '',
      updatedAtLocal: formatLocal(s.updatedAt, timezone),
    })),
    tools: tools.map((t) => ({
      ...t,
      updatedAtLocal: formatLocal(t.updatedAt, timezone),
    })),
    logs: logs.map((l) => ({
      ...l,
      createdAtLocal: formatLocal(l.createdAt, timezone),
    })),
  }
}

export function createMcpRoutes(): Route<AgentConfig>[] {
  return [
    {
      method: 'GET',
      path: '/api/mcp',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        const config = await resolveConfig(ctx)
        const url = new URL(request.url)
        const serverId = url.searchParams.get('serverId')?.trim() || undefined
        const snapshot = await buildMcpAdminSnapshot(ctx, config.timezone, serverId)
        return Response.json({ ok: true, ...snapshot })
      },
    },

    {
      method: 'POST',
      path: '/api/mcp/servers',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        let body: Record<string, unknown>
        try {
          const parsed = await request.json()
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return Response.json({ ok: false, error: '请求体必须是 JSON 对象' }, { status: 400 })
          }
          body = parsed as Record<string, unknown>
        } catch {
          return Response.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400 })
        }

        const name = typeof body['name'] === 'string' ? body['name'].trim() : ''
        const endpoint = typeof body['endpoint'] === 'string' ? body['endpoint'].trim() : ''
        if (!name || !endpoint) {
          return Response.json({ ok: false, error: '服务名称和 Endpoint 不能为空' }, { status: 400 })
        }
        const id = deriveServerId(body['id'], name)

        let auth: (Partial<MCPAuthConfig> & { type?: MCPAuthConfig['type'] }) | undefined
        if (body['auth'] && typeof body['auth'] === 'object' && !Array.isArray(body['auth'])) {
          const rawAuth = body['auth'] as Record<string, unknown>
          const authType = rawAuth['type']
          if (authType === 'none') {
            auth = { type: 'none' }
          } else if (authType === 'bearer') {
            auth = {
              type: 'bearer',
              ...(typeof rawAuth['token'] === 'string' ? { token: rawAuth['token'] } : {}),
            }
          } else if (authType === 'header') {
            auth = {
              type: 'header',
              ...(typeof rawAuth['headerName'] === 'string'
                ? { headerName: rawAuth['headerName'] }
                : {}),
              ...(typeof rawAuth['headerValue'] === 'string'
                ? { headerValue: rawAuth['headerValue'] }
                : {}),
            }
          } else if (authType === 'basic') {
            auth = {
              type: 'basic',
              ...(typeof rawAuth['username'] === 'string' ? { username: rawAuth['username'] } : {}),
              ...(typeof rawAuth['password'] === 'string' ? { password: rawAuth['password'] } : {}),
            }
          }
        }

        const whitelist = Array.isArray(body['toolWhitelist'])
          ? body['toolWhitelist'].filter((item): item is string => typeof item === 'string')
          : undefined

        const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
        try {
          const saved = await gateway.store.upsertServer({
            id,
            name,
            endpoint,
            ...(auth ? { auth } : {}),
            ...(body['clearAuth'] === true ? { clearAuth: true } : {}),
            ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
            ...(typeof body['timeoutMs'] === 'number' ? { timeoutMs: body['timeoutMs'] } : {}),
            ...(typeof body['maxCallsPerRun'] === 'number'
              ? { maxCallsPerRun: body['maxCallsPerRun'] }
              : {}),
            ...(typeof body['maxResultBytes'] === 'number'
              ? { maxResultBytes: body['maxResultBytes'] }
              : {}),
            ...(whitelist !== undefined ? { toolWhitelist: whitelist } : {}),
            ...(typeof body['requireConfirmation'] === 'boolean'
              ? { requireConfirmation: body['requireConfirmation'] }
              : {}),
          })
          return Response.json({ ok: true, server: gateway.store.toPublicServer(saved) })
        } catch (error) {
          return Response.json(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            { status: 400 },
          )
        }
      },
    },

    {
      method: 'POST',
      path: '/api/mcp/servers/:id/toggle',
      auth: 'admin',
      handler: async ({ ctx, params, request }) => {
        const id = params['id']?.trim() ?? ''
        if (!id) return Response.json({ ok: false, error: '缺少服务 id' }, { status: 400 })
        let body: { enabled?: unknown }
        try {
          body = (await request.json()) as { enabled?: unknown }
        } catch {
          return Response.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400 })
        }
        if (typeof body.enabled !== 'boolean') {
          return Response.json({ ok: false, error: 'enabled 必须是布尔值' }, { status: 400 })
        }
        const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
        await gateway.store.setServerEnabled(id, body.enabled)
        return Response.json({ ok: true, enabled: body.enabled })
      },
    },

    {
      method: 'POST',
      path: '/api/mcp/servers/:id/test',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        const id = params['id']?.trim() ?? ''
        if (!id) return Response.json({ ok: false, error: '缺少服务 id' }, { status: 400 })
        const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
        try {
          const result = await gateway.manager.testAndSyncServer(id)
          return Response.json(result)
        } finally {
          await gateway.close().catch(() => undefined)
        }
      },
    },

    {
      method: 'DELETE',
      path: '/api/mcp/servers/:id',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        const id = params['id']?.trim() ?? ''
        if (!id) return Response.json({ ok: false, error: '缺少服务 id' }, { status: 400 })
        const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
        const deleted = await gateway.store.deleteServer(id)
        if (!deleted) {
          return Response.json({ ok: false, error: '未找到该 MCP 服务' }, { status: 404 })
        }
        return Response.json({ ok: true })
      },
    },

    {
      method: 'POST',
      path: '/api/mcp/tools/:id',
      auth: 'admin',
      handler: async ({ ctx, params, request }) => {
        const id = params['id']?.trim() ?? ''
        if (!id) return Response.json({ ok: false, error: '缺少工具 id' }, { status: 400 })
        let body: Record<string, unknown>
        try {
          const parsed = await request.json()
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return Response.json({ ok: false, error: '请求体必须是 JSON 对象' }, { status: 400 })
          }
          body = parsed as Record<string, unknown>
        } catch {
          return Response.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400 })
        }

        const rawLevel = body['permissionLevel']
        let permissionLevel: PermissionLevel | undefined
        if (rawLevel !== undefined) {
          if (
            rawLevel !== 0 &&
            rawLevel !== 1 &&
            rawLevel !== 2 &&
            rawLevel !== 3 &&
            rawLevel !== 4 &&
            rawLevel !== 5
          ) {
            return Response.json({ ok: false, error: 'permissionLevel 必须在 0–5 之间' }, { status: 400 })
          }
          permissionLevel = rawLevel
        }

        const rawSideEffect = body['sideEffect']
        let sideEffect: ToolSideEffect | undefined
        if (rawSideEffect !== undefined) {
          if (
            typeof rawSideEffect !== 'string' ||
            !(VALID_SIDE_EFFECTS as readonly string[]).includes(rawSideEffect)
          ) {
            return Response.json({ ok: false, error: '不支持的 sideEffect 类型' }, { status: 400 })
          }
          sideEffect = rawSideEffect as ToolSideEffect
        }

        const gateway = createMCPGateway({ db: ctx.db, logger: ctx.logger })
        const updated = await gateway.store.updateToolPolicy(id, {
          ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
          ...(permissionLevel !== undefined ? { permissionLevel } : {}),
          ...(sideEffect !== undefined ? { sideEffect } : {}),
          ...(typeof body['requireConfirmation'] === 'boolean'
            ? { requireConfirmation: body['requireConfirmation'] }
            : {}),
        })
        if (!updated) {
          return Response.json({ ok: false, error: '未找到该 MCP 工具' }, { status: 404 })
        }
        return Response.json({ ok: true, tool: updated })
      },
    },
  ]
}
