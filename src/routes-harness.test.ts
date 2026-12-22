import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockContext } from '@qqbot/sdk/testing'
import plugin from './index.js'
import { defaultConfig, type AgentConfig } from './config/index.js'
import { createPageRoutes } from './routes.js'
import { createTestDb } from './store/sqlite-test-db.js'
import type { Route } from '@qqbot/sdk'

const cleanup: Array<() => void> = []
afterEach(() => {
  cleanup.splice(0).forEach((fn) => fn())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function findRoute(method: string, path: string): Route<AgentConfig> {
  const found = createPageRoutes().find((r) => r.method === method && r.path === path)
  if (!found) throw new Error(`Route not found: ${method} ${path}`)
  return found
}

describe('管理面板 API 路由集成测试（长期记忆 + MCP 服务）', () => {
  it('/api/memories 完整生命周期：新增、查询过滤、停用/启用、删除及策略密钥脱敏', async () => {
    const store = createTestDb()
    cleanup.push(() => store.close())

    const ctx = createMockContext<AgentConfig>(plugin, {
      config: defaultConfig,
      db: store.db,
    })

    // 1. 新增记忆
    const postMem = findRoute('POST', '/api/memories')
    const createRes = await postMem.handler({
      ctx,
      request: new Request('https://bot.test/api/memories', {
        method: 'POST',
        body: JSON.stringify({
          userId: 'shixiong-1',
          scopeType: 'user',
          memoryType: 'preference',
          content: '浩然酒中仙最喜欢喝桂花酿',
          importance: 0.9,
        }),
      }),
      params: {},
    } as never)
    expect(createRes.status).toBe(200)
    const createdJson = (await createRes.json()) as { ok: boolean; item: { id: string; content: string } }
    expect(createdJson.ok).toBe(true)
    const memId = createdJson.item.id

    // 2. 按用户与关键词搜索记忆
    const getMem = findRoute('GET', '/api/memories')
    const listRes = await getMem.handler({
      ctx,
      request: new Request('https://bot.test/api/memories?userId=shixiong-1&search=%E6%A1%82%E8%8A%B1%E9%85%BF'),
      params: {},
    } as never)
    const listJson = (await listRes.json()) as {
      ok: boolean
      stats: { totalActive: number }
      items: Array<{ id: string; content: string }>
    }
    expect(listJson.ok).toBe(true)
    expect(listJson.stats.totalActive).toBe(1)
    expect(listJson.items[0]?.id).toBe(memId)

    // 3. 保存记忆策略（验证 SSRF 拒绝内网 Embedding URL + 密钥只写不回显）
    const postSettings = findRoute('POST', '/api/memories/settings')
    const ssrfRes = await postSettings.handler({
      ctx,
      request: new Request('https://bot.test/api/memories/settings', {
        method: 'POST',
        body: JSON.stringify({
          embeddingProvider: 'openai_http',
          embeddingConfig: { baseUrl: 'http://127.0.0.1:11434/v1', apiKey: 'sk-secret-embed-123' },
        }),
      }),
      params: {},
    } as never)
    expect(ssrfRes.status).toBe(400)

    const okSettingsRes = await postSettings.handler({
      ctx,
      request: new Request('https://bot.test/api/memories/settings', {
        method: 'POST',
        body: JSON.stringify({
          tokenBudget: 1200,
          embeddingProvider: 'openai_http',
          embeddingConfig: { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-secret-embed-123' },
        }),
      }),
      params: {},
    } as never)
    expect(okSettingsRes.status).toBe(200)
    const settingsText = await okSettingsRes.text()
    expect(settingsText).not.toContain('sk-secret-embed-123')
    const settingsJson = JSON.parse(settingsText) as {
      settings: { tokenBudget: number; embeddingConfig: { hasApiKey: boolean } }
    }
    expect(settingsJson.settings.tokenBudget).toBe(1200)
    expect(settingsJson.settings.embeddingConfig.hasApiKey).toBe(true)

    // 4. 停用再删除
    const toggleStatus = findRoute('POST', '/api/memories/:id/status')
    const disableRes = await toggleStatus.handler({
      ctx,
      request: new Request(`https://bot.test/api/memories/${memId}/status`, {
        method: 'POST',
        body: JSON.stringify({ status: 'disabled' }),
      }),
      params: { id: memId },
    } as never)
    expect(disableRes.status).toBe(200)

    const delMem = findRoute('DELETE', '/api/memories/:id')
    const delRes = await delMem.handler({
      ctx,
      request: new Request(`https://bot.test/api/memories/${memId}`, { method: 'DELETE' }),
      params: { id: memId },
    } as never)
    expect(delRes.status).toBe(200)
  })

  it('/api/mcp 完整生命周期：新增服务、连接测试、工具权限调整、启停与删除', async () => {
    const store = createTestDb()
    cleanup.push(() => store.close())

    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        const body = init?.body ? (JSON.parse(String(init.body)) as { id?: number; method?: string }) : {}
        if (body.method === 'initialize') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'demo-mcp', version: '1.0.0' },
            },
          })
        }
        if (body.method === 'notifications/initialized') {
          return new Response(null, { status: 202 })
        }
        if (body.method === 'tools/list') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'query_docs',
                  description: 'Search docs',
                  inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
                  annotations: { readOnlyHint: true },
                },
              ],
            },
          })
        }
        return new Response(null, { status: 204 })
      }),
    )

    const ctx = createMockContext<AgentConfig>(plugin, {
      config: defaultConfig,
      db: store.db,
    })

    // 1. 新增服务（带 Bearer 密钥）
    const upsertSrv = findRoute('POST', '/api/mcp/servers')
    const srvRes = await upsertSrv.handler({
      ctx,
      request: new Request('https://bot.test/api/mcp/servers', {
        method: 'POST',
        body: JSON.stringify({
          id: 'docs',
          name: 'Docs MCP',
          endpoint: 'https://docs.mcp.example/mcp',
          auth: { type: 'bearer', token: 'mcp-secret-999' },
        }),
      }),
      params: {},
    } as never)
    expect(srvRes.status).toBe(200)
    const srvText = await srvRes.text()
    expect(srvText).not.toContain('mcp-secret-999')

    // 2. 测试连接发现工具
    const testSrv = findRoute('POST', '/api/mcp/servers/:id/test')
    const testRes = await testSrv.handler({
      ctx,
      request: new Request('https://bot.test/api/mcp/servers/docs/test', { method: 'POST' }),
      params: { id: 'docs' },
    } as never)
    const testJson = (await testRes.json()) as { ok: boolean; toolCount: number }
    expect(testJson.ok).toBe(true)
    expect(testJson.toolCount).toBe(1)

    // 3. 修改工具权限等级与开关
    const getMcp = findRoute('GET', '/api/mcp')
    const snapshot = (await (
      await getMcp.handler({
        ctx,
        request: new Request('https://bot.test/api/mcp'),
        params: {},
      } as never)
    ).json()) as { tools: Array<{ id: string; permissionLevel: number }> }
    const toolId = snapshot.tools[0]!.id

    const updateTool = findRoute('POST', '/api/mcp/tools/:id')
    const toolUpdateRes = await updateTool.handler({
      ctx,
      request: new Request(`https://bot.test/api/mcp/tools/${encodeURIComponent(toolId)}`, {
        method: 'POST',
        body: JSON.stringify({ permissionLevel: 3, requireConfirmation: true, enabled: false }),
      }),
      params: { id: toolId },
    } as never)
    expect(toolUpdateRes.status).toBe(200)
    const updatedToolJson = (await toolUpdateRes.json()) as {
      tool: { permissionLevel: number; requireConfirmation: boolean; enabled: boolean }
    }
    expect(updatedToolJson.tool.permissionLevel).toBe(3)
    expect(updatedToolJson.tool.requireConfirmation).toBe(true)
    expect(updatedToolJson.tool.enabled).toBe(false)

    // 4. 切换服务启停并删除
    const toggleSrv = findRoute('POST', '/api/mcp/servers/:id/toggle')
    const toggleRes = await toggleSrv.handler({
      ctx,
      request: new Request('https://bot.test/api/mcp/servers/docs/toggle', {
        method: 'POST',
        body: JSON.stringify({ enabled: false }),
      }),
      params: { id: 'docs' },
    } as never)
    expect(toggleRes.status).toBe(200)

    const delSrv = findRoute('DELETE', '/api/mcp/servers/:id')
    const delRes = await delSrv.handler({
      ctx,
      request: new Request('https://bot.test/api/mcp/servers/docs', { method: 'DELETE' }),
      params: { id: 'docs' },
    } as never)
    expect(delRes.status).toBe(200)
  })
})
