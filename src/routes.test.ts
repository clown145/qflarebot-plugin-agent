/**
 * 路由契约：页面需要的接口都必须存在、且都是 admin。
 *
 * 之前发生过「overview 返回了 schedules 但页面不渲染」；现在是反向的风险——
 * 页面渲染 tools/skills，overview 却忘了返回，页面就显示空白且不报错。
 * 这里锁住「页面用到的接口与鉴权」这一层，字段级契约由 page.test.ts 覆盖。
 */
import { describe, expect, it } from 'vitest'
import { createPageRoutes } from './routes.js'
import { defaultConfig, type AgentConfig } from './config/index.js'
import { validateConfigField } from './routes/config-validation.js'
import type { PluginContext, Route } from '@qqbot/sdk'

function findRoute(method: string, path: string): Route<AgentConfig> | undefined {
  return createPageRoutes().find((r) => r.method === method && r.path === path)
}

function makeRouteCtx(overrides: {
  config?: Partial<AgentConfig>
  kvStore?: Map<string, string>
  serviceThrows?: boolean
  audits?: Array<Record<string, unknown>>
} = {}): PluginContext<AgentConfig> {
  const kvStore = overrides.kvStore ?? new Map<string, string>()
  const audits = overrides.audits ?? []
  return {
    plugin: { name: 'agent', version: '0.2.5' },
    botId: 'b1',
    config: { ...defaultConfig, ...overrides.config },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    kv: {
      async get(key: string) {
        return kvStore.get(key) ?? null
      },
      async getJSON<T>(key: string) {
        const raw = kvStore.get(key)
        return raw ? (JSON.parse(raw) as T) : null
      },
      async put(key: string, value: unknown) {
        kvStore.set(key, typeof value === 'string' ? value : JSON.stringify(value))
      },
      async delete(key: string) {
        kvStore.delete(key)
      },
      async list() {
        return [...kvStore.keys()]
      },
    } as never,
    db: {
      async all(sql: string) {
        if (sql.includes('{tool_audit}')) return audits
        return []
      },
      async first() { return null },
      async run() { return { changes: 0 } },
    } as never,
    r2: undefined,
    api: {} as never,
    durable: {} as never,
    service: <T>() => {
      if (overrides.serviceThrows) throw new Error('llm service unavailable')
      return {
        contractVersion: 1,
        listModels: async () => [{ alias: 'chat' }],
        ping: async () => ({ ok: true, latency_ms: 5, model: 'm', provider: 'p' }),
      } as unknown as T
    },
  } as unknown as PluginContext<AgentConfig>
}

describe('overview 契约', () => {
  it('有 /api/overview 路由且是 admin', () => {
    const route = findRoute('GET', '/api/overview')
    expect(route).toBeDefined()
    expect(route?.auth).toBe('admin')
  })

  it('工具栏、技能、长期记忆与 MCP 服务路由都存在且是 admin', () => {
    for (const [method, path] of [
      ['GET', '/api/tools'],
      ['POST', '/api/tools'],
      ['GET', '/api/skills'],
      ['GET', '/api/skills/:id'],
      ['POST', '/api/skills'],
      ['DELETE', '/api/skills/:id'],
      ['GET', '/api/memories'],
      ['POST', '/api/memories'],
      ['POST', '/api/memories/settings'],
      ['POST', '/api/memories/reindex'],
      ['POST', '/api/memories/:id/status'],
      ['DELETE', '/api/memories/:id'],
      ['GET', '/api/mcp'],
      ['POST', '/api/mcp/servers'],
      ['POST', '/api/mcp/servers/:id/toggle'],
      ['POST', '/api/mcp/servers/:id/test'],
      ['DELETE', '/api/mcp/servers/:id'],
      ['POST', '/api/mcp/tools/:id'],
    ] as const) {
      const route = findRoute(method, path)
      expect(route, `${method} ${path}`).toBeDefined()
      expect(route?.auth, `${method} ${path}`).toBe('admin')
    }
  })

  it('/api/overview 使用覆盖后的 enable_audit 与 timezone（而不是静态 ctx.config）', async () => {
    const kvStore = new Map<string, string>([
      ['config:override', JSON.stringify({ enable_audit: true, timezone: 'UTC' })],
    ])
    const ctx = makeRouteCtx({
      config: { enable_audit: false, timezone: 'Asia/Shanghai' },
      kvStore,
      audits: [
        {
          id: 'a1',
          conversation: 'group:g1',
          tool_name: 'time.now',
          status: 'success',
          duration_ms: 3,
          created_at: Date.UTC(2026, 0, 1, 0, 0, 0),
        },
      ],
    })
    const route = findRoute('GET', '/api/overview')!
    const res = await route.handler({ ctx, request: new Request('https://bot.test/api/overview'), params: {} } as never)
    const data = (await res.json()) as { audits: Array<{ id: string; createdAtLocal: string }> }
    expect(data.audits).toHaveLength(1)
    expect(data.audits[0]!.id).toBe('a1')
    // UTC 00:00（若是 Asia/Shanghai 会是 08:00）
    expect(data.audits[0]!.createdAtLocal).toContain('00:00')
  })
})

describe('配置校验与 /api/settings / /api/test 健壮性', () => {
  it('defaultConfig 中的每一个字段都被 validateConfigField 覆盖，且拒绝非法类型/枚举', () => {
    const stubCtx = { service: () => { throw new Error('unused') }, kv: {} }
    for (const [key, value] of Object.entries(defaultConfig)) {
      expect(validateConfigField(key, value, stubCtx, defaultConfig), key).toBeNull()
    }
    expect(validateConfigField('isolate_sessions', 'yes', stubCtx, defaultConfig)).toBeTruthy()
    expect(validateConfigField('expose_sender_id', 1, stubCtx, defaultConfig)).toBeTruthy()
    expect(validateConfigField('expose_datetime', 'true', stubCtx, defaultConfig)).toBeTruthy()
    expect(validateConfigField('reply_mention', 'everyone', stubCtx, defaultConfig)).toBeTruthy()
    expect(validateConfigField('reply_mention', 'group', stubCtx, defaultConfig)).toBeNull()
  })

  it('POST /api/settings 支持 patch 传 null 清除覆盖，并拒绝未知字段', async () => {
    const kvStore = new Map<string, string>([
      ['config:override', JSON.stringify({ model: 'fast' })],
    ])
    const ctx = makeRouteCtx({ kvStore })
    const route = findRoute('POST', '/api/settings')!

    const clearRes = await route.handler({
      ctx,
      request: new Request('https://bot.test/api/settings', {
        method: 'POST',
        body: JSON.stringify({ patch: { model: null } }),
      }),
      params: {},
    } as never)
    expect(clearRes.status).toBe(200)
    const clearJson = (await clearRes.json()) as { ok: boolean; overriddenKeys: string[] }
    expect(clearJson.ok).toBe(true)
    expect(clearJson.overriddenKeys).toEqual([])
    expect(kvStore.has('config:override')).toBe(false)

    const badRes = await route.handler({
      ctx,
      request: new Request('https://bot.test/api/settings', {
        method: 'POST',
        body: JSON.stringify({ patch: { unknown_field: null } }),
      }),
      params: {},
    } as never)
    expect(badRes.status).toBe(400)
  })

  it('POST /api/test 在 plugin-llm 不可用时返回 { ok: false, error } 而不抛 500', async () => {
    const ctx = makeRouteCtx({ serviceThrows: true })
    const route = findRoute('POST', '/api/test')!
    const res = await route.handler({
      ctx,
      request: new Request('https://bot.test/api/test', { method: 'POST' }),
      params: {},
    } as never)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; error?: string }
    expect(body.ok).toBe(false)
    expect(body.error).toContain('llm service unavailable')
  })
})
