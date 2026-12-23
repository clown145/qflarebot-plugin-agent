/**
 * 长期记忆管理 API 路由（全部 `auth: 'admin'`）。
 *
 * 覆盖：
 * - 记忆总数、分类统计与向量索引状态
 * - 用户画像列表
 * - 按用户、群组/作用域、类别、状态查询与关键词搜索
 * - 新增、编辑、启用/禁用、删除长期记忆（删除同步清理向量索引）
 * - 记忆提取策略与 Embedding / Vector Store 配置（密钥只写不回显，自定义 URL 过 SSRF 校验）
 * - 向量索引补建（reindex）
 */
import type { PluginContext, Route } from '@qqbot/sdk'
import type { AgentConfig } from '../config/index.js'
import { resolveConfig } from '../effective-config.js'
import { createMemoryEngineFromContext } from '../memory/engine.js'
import {
  MEMORY_TYPES,
  type MemoryScopeType,
  type MemorySettings,
  type MemoryStatus,
  type MemoryType,
} from '../memory/types.js'
import { validateFetchUrl } from '../tools/http/url-safety.js'
import { formatLocal } from './format.js'

const VALID_SCOPE_TYPES: readonly MemoryScopeType[] = ['user', 'group', 'global']
const VALID_STATUSES: readonly MemoryStatus[] = ['active', 'superseded', 'disabled', 'deleted']

export interface PublicMemorySettingsView {
  enabled: boolean
  autoExtract: boolean
  extractInGroup: boolean
  extractIntervalTurns: number
  minImportance: number
  maxInjectedMemories: number
  tokenBudget: number
  embeddingProvider: MemorySettings['embeddingProvider']
  embeddingModel: string
  embeddingConfig: {
    baseUrl: string
    dimensions?: number
    hasApiKey: boolean
  }
  vectorProvider: MemorySettings['vectorProvider']
  vectorConfig: {
    accountId: string
    indexName: string
    restUrl: string
    tableName: string
    rpcName: string
    hasApiToken: boolean
    hasApiKey: boolean
  }
  updatedAt: number
}

export async function buildMemoryAdminSnapshot(
  ctx: PluginContext<AgentConfig>,
  timezone: string,
  query?: {
    userId?: string
    scopeType?: MemoryScopeType
    scopeId?: string
    memoryType?: MemoryType
    status?: MemoryStatus | 'all'
    search?: string
    limit?: number
  },
) {
  const engine = await createMemoryEngineFromContext(ctx)
  const settings = await engine.store.getSettings()

  const [stats, items, profiles, embeddingStatus, vectorStatus] = await Promise.all([
    engine.store.getStats(),
    engine.store.queryMemories({
      ...(query?.userId ? { userId: query.userId } : {}),
      ...(query?.scopeType ? { scopeType: query.scopeType } : {}),
      ...(query?.scopeId ? { scopeId: query.scopeId } : {}),
      ...(query?.memoryType ? { memoryType: query.memoryType } : {}),
      status: query?.status ?? 'active',
      ...(query?.search ? { search: query.search } : {}),
      limit: query?.limit ?? 60,
    }),
    engine.store.listUserProfiles(30),
    engine.embeddingProvider.status(),
    engine.vectorStore.status('memory'),
  ])

  const publicSettings: PublicMemorySettingsView = {
    enabled: settings.enabled,
    autoExtract: settings.autoExtract,
    extractInGroup: settings.extractInGroup,
    extractIntervalTurns: settings.extractIntervalTurns,
    minImportance: settings.minImportance,
    maxInjectedMemories: settings.maxInjectedMemories,
    tokenBudget: settings.tokenBudget,
    embeddingProvider: settings.embeddingProvider,
    embeddingModel: settings.embeddingModel,
    embeddingConfig: {
      baseUrl: settings.embeddingConfig.baseUrl ?? '',
      ...(settings.embeddingConfig.dimensions
        ? { dimensions: settings.embeddingConfig.dimensions }
        : {}),
      hasApiKey: Boolean(settings.embeddingConfig.apiKey),
    },
    vectorProvider: settings.vectorProvider,
    vectorConfig: {
      accountId: settings.vectorConfig.accountId ?? '',
      indexName: settings.vectorConfig.indexName ?? '',
      restUrl: settings.vectorConfig.restUrl ?? '',
      tableName: settings.vectorConfig.tableName ?? '',
      rpcName: settings.vectorConfig.rpcName ?? '',
      hasApiToken: Boolean(settings.vectorConfig.apiToken),
      hasApiKey: Boolean(settings.vectorConfig.apiKey),
    },
    updatedAt: settings.updatedAt,
  }

  return {
    stats,
    settings: publicSettings,
    vectorIndex: {
      embedding: embeddingStatus,
      vectorStore: vectorStatus,
    },
    profiles: profiles.map((p) => ({
      ...p,
      updatedAtLocal: formatLocal(p.updatedAt, timezone),
    })),
    items: items.map((m) => ({
      ...m,
      createdAtLocal: formatLocal(m.createdAt, timezone),
      updatedAtLocal: formatLocal(m.updatedAt, timezone),
    })),
  }
}

export function createMemoryRoutes(): Route<AgentConfig>[] {
  return [
    {
      method: 'GET',
      path: '/api/memories',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        const config = await resolveConfig(ctx)
        const url = new URL(request.url)
        const userId = url.searchParams.get('userId')?.trim() || undefined
        const rawScopeType = url.searchParams.get('scopeType')?.trim() || ''
        const scopeType = (VALID_SCOPE_TYPES as readonly string[]).includes(rawScopeType)
          ? (rawScopeType as MemoryScopeType)
          : undefined
        const scopeId = url.searchParams.get('scopeId')?.trim() || undefined
        const rawMemoryType = url.searchParams.get('memoryType')?.trim() || ''
        const memoryType = (MEMORY_TYPES as readonly string[]).includes(rawMemoryType)
          ? (rawMemoryType as MemoryType)
          : undefined
        const rawStatus = url.searchParams.get('status')?.trim() || ''
        const status: MemoryStatus | 'all' =
          rawStatus === 'all'
            ? 'all'
            : (VALID_STATUSES as readonly string[]).includes(rawStatus)
              ? (rawStatus as MemoryStatus)
              : 'active'
        const search = url.searchParams.get('search')?.trim() || undefined

        const snapshot = await buildMemoryAdminSnapshot(ctx, config.timezone, {
          ...(userId ? { userId } : {}),
          ...(scopeType ? { scopeType } : {}),
          ...(scopeId ? { scopeId } : {}),
          ...(memoryType ? { memoryType } : {}),
          status,
          ...(search ? { search } : {}),
          limit: 80,
        })
        return Response.json({ ok: true, ...snapshot })
      },
    },

    {
      method: 'POST',
      path: '/api/memories',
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

        const id = typeof body['id'] === 'string' ? body['id'].trim() : ''
        const content = typeof body['content'] === 'string' ? body['content'].trim() : ''
        if (!content) {
          return Response.json({ ok: false, error: '记忆内容不能为空' }, { status: 400 })
        }
        if (content.length > 4000) {
          return Response.json({ ok: false, error: '单条记忆内容不能超过 4000 字' }, { status: 400 })
        }

        const rawType = typeof body['memoryType'] === 'string' ? body['memoryType'].trim() : 'semantic'
        if (!(MEMORY_TYPES as readonly string[]).includes(rawType)) {
          return Response.json({ ok: false, error: `不支持的记忆类型：${rawType}` }, { status: 400 })
        }
        const memoryType = rawType as MemoryType

        const engine = await createMemoryEngineFromContext(ctx)
        const importance =
          typeof body['importance'] === 'number' && Number.isFinite(body['importance'])
            ? Math.max(0, Math.min(1, body['importance']))
            : undefined

        if (id) {
          const existing = await engine.store.getMemory(id)
          if (!existing || existing.status === 'deleted') {
            return Response.json({ ok: false, error: '未找到要编辑的记忆' }, { status: 404 })
          }
          const updated = await engine.store.updateMemory(
            id,
            {
              content,
              memoryType,
              ...(importance !== undefined ? { importance } : {}),
            },
            'admin',
            'admin_edit',
          )
          return Response.json({ ok: true, item: updated })
        }

        const rawScopeType =
          typeof body['scopeType'] === 'string' ? body['scopeType'].trim() : 'global'
        if (!(VALID_SCOPE_TYPES as readonly string[]).includes(rawScopeType)) {
          return Response.json({ ok: false, error: `不支持的作用域：${rawScopeType}` }, { status: 400 })
        }
        const scopeType = rawScopeType as MemoryScopeType
        const userId = typeof body['userId'] === 'string' ? body['userId'].trim().replace(/^user:/, '') : ''
        const rawScopeId = typeof body['scopeId'] === 'string' ? body['scopeId'].trim() : ''
        const normalizedScopeId =
          scopeType === 'global'
            ? 'bot'
            : scopeType === 'group'
              ? rawScopeId.replace(/^group:/, '')
              : rawScopeId.replace(/^user:/, '') || userId
        if (!normalizedScopeId) {
          return Response.json(
            { ok: false, error: '非全局记忆必须填写目标用户 OpenID 或群组 ID' },
            { status: 400 },
          )
        }

        const enforced = engine.policy.enforceCreateInput(
          {
            userId: 'admin',
            scene: 'admin',
            targetId: scopeType === 'group' ? normalizedScopeId : '',
            isAdminPanel: true,
          },
          {
            userId: userId || (scopeType === 'user' ? normalizedScopeId : 'admin'),
            scopeType,
            scopeId: normalizedScopeId,
            memoryType,
            content,
            importance: importance ?? 0.8,
            confidence: 0.95,
            sourceType: 'admin',
            originScene: scopeType === 'group' ? 'group' : scopeType === 'user' ? 'c2c' : 'admin',
            originTargetId: normalizedScopeId,
          },
        )

        const created = await engine.store.createMemory(enforced, 'admin')
        return Response.json({ ok: true, item: created })
      },
    },

    {
      method: 'POST',
      path: '/api/memories/settings',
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

        // 对管理员填写的自定义远程 Embedding / Vector URL 做 SSRF 校验
        const embCfg =
          body['embeddingConfig'] && typeof body['embeddingConfig'] === 'object'
            ? (body['embeddingConfig'] as Record<string, unknown>)
            : undefined
        if (typeof embCfg?.['baseUrl'] === 'string' && embCfg['baseUrl'].trim()) {
          const reason = validateFetchUrl(embCfg['baseUrl'].trim())
          if (reason) {
            return Response.json(
              { ok: false, error: `Embedding Base URL 不安全：${reason}` },
              { status: 400 },
            )
          }
        }
        const vecCfg =
          body['vectorConfig'] && typeof body['vectorConfig'] === 'object'
            ? (body['vectorConfig'] as Record<string, unknown>)
            : undefined
        if (typeof vecCfg?.['restUrl'] === 'string' && vecCfg['restUrl'].trim()) {
          const reason = validateFetchUrl(vecCfg['restUrl'].trim())
          if (reason) {
            return Response.json(
              { ok: false, error: `Vector Store REST URL 不安全：${reason}` },
              { status: 400 },
            )
          }
        }

        const rawEmbProvider = body['embeddingProvider']
        const embeddingProvider: MemorySettings['embeddingProvider'] | undefined =
          rawEmbProvider === 'auto' ||
          rawEmbProvider === 'workers-ai' ||
          rawEmbProvider === 'openai-http' ||
          rawEmbProvider === 'none'
            ? rawEmbProvider
            : rawEmbProvider === 'workers_ai'
              ? 'workers-ai'
              : rawEmbProvider === 'openai_http'
                ? 'openai-http'
                : undefined

        const rawVecProvider = body['vectorProvider']
        const vectorProvider: MemorySettings['vectorProvider'] | undefined =
          rawVecProvider === 'd1' ||
          rawVecProvider === 'vectorize-http' ||
          rawVecProvider === 'pgvector-http'
            ? rawVecProvider
            : rawVecProvider === 'vectorize_http'
              ? 'vectorize-http'
              : rawVecProvider === 'pgvector_http'
                ? 'pgvector-http'
                : undefined

        const engine = await createMemoryEngineFromContext(ctx)
        const current = await engine.store.getSettings()

        const nextEmbeddingConfig: MemorySettings['embeddingConfig'] = {
          ...current.embeddingConfig,
          ...(typeof embCfg?.['baseUrl'] === 'string' ? { baseUrl: embCfg['baseUrl'].trim() } : {}),
          ...(typeof embCfg?.['apiKey'] === 'string' && embCfg['apiKey'].trim()
            ? { apiKey: embCfg['apiKey'].trim() }
            : {}),
          ...(typeof embCfg?.['dimensions'] === 'number' && embCfg['dimensions'] > 0
            ? { dimensions: Math.trunc(embCfg['dimensions']) }
            : {}),
        }
        if (body['clearEmbeddingSecret'] === true) {
          delete nextEmbeddingConfig.apiKey
        }

        const nextVectorConfig: MemorySettings['vectorConfig'] = {
          ...current.vectorConfig,
          ...(typeof vecCfg?.['accountId'] === 'string'
            ? { accountId: vecCfg['accountId'].trim() }
            : {}),
          ...(typeof vecCfg?.['indexName'] === 'string'
            ? { indexName: vecCfg['indexName'].trim() }
            : {}),
          ...(typeof vecCfg?.['apiToken'] === 'string' && vecCfg['apiToken'].trim()
            ? { apiToken: vecCfg['apiToken'].trim() }
            : {}),
          ...(typeof vecCfg?.['restUrl'] === 'string' ? { restUrl: vecCfg['restUrl'].trim() } : {}),
          ...(typeof vecCfg?.['apiKey'] === 'string' && vecCfg['apiKey'].trim()
            ? { apiKey: vecCfg['apiKey'].trim() }
            : {}),
          ...(typeof vecCfg?.['tableName'] === 'string'
            ? { tableName: vecCfg['tableName'].trim() }
            : {}),
          ...(typeof vecCfg?.['rpcName'] === 'string' ? { rpcName: vecCfg['rpcName'].trim() } : {}),
        }
        if (body['clearVectorSecret'] === true) {
          delete nextVectorConfig.apiToken
          delete nextVectorConfig.apiKey
        }

        await engine.store.saveSettings({
          ...(typeof body['enabled'] === 'boolean' ? { enabled: body['enabled'] } : {}),
          ...(typeof body['autoExtract'] === 'boolean' ? { autoExtract: body['autoExtract'] } : {}),
          ...(typeof body['extractInGroup'] === 'boolean'
            ? { extractInGroup: body['extractInGroup'] }
            : {}),
          ...(typeof body['extractIntervalTurns'] === 'number'
            ? { extractIntervalTurns: body['extractIntervalTurns'] }
            : {}),
          ...(typeof body['maxInjectedMemories'] === 'number'
            ? { maxInjectedMemories: body['maxInjectedMemories'] }
            : {}),
          ...(typeof body['tokenBudget'] === 'number' ? { tokenBudget: body['tokenBudget'] } : {}),
          ...(embeddingProvider ? { embeddingProvider } : {}),
          ...(typeof body['embeddingModel'] === 'string'
            ? { embeddingModel: body['embeddingModel'] }
            : {}),
          embeddingConfig: nextEmbeddingConfig,
          ...(vectorProvider ? { vectorProvider } : {}),
          vectorConfig: nextVectorConfig,
        })

        const config = await resolveConfig(ctx)
        const snapshot = await buildMemoryAdminSnapshot(ctx, config.timezone)
        return Response.json({ ok: true, ...snapshot })
      },
    },

    {
      method: 'POST',
      path: '/api/memories/reindex',
      auth: 'admin',
      handler: async ({ ctx }) => {
        const engine = await createMemoryEngineFromContext(ctx)
        const result = await engine.store.rebuildMissingVectors(100)
        return Response.json({ ok: true, ...result })
      },
    },

    {
      method: 'POST',
      path: '/api/memories/:id/status',
      auth: 'admin',
      handler: async ({ ctx, params, request }) => {
        const id = params['id']?.trim() ?? ''
        if (!id) return Response.json({ ok: false, error: '缺少记忆 id' }, { status: 400 })
        let body: { status?: unknown }
        try {
          body = (await request.json()) as { status?: unknown }
        } catch {
          return Response.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400 })
        }
        const status =
          body.status === 'disabled' ? 'disabled' : body.status === 'active' ? 'active' : null
        if (!status) {
          return Response.json({ ok: false, error: 'status 只能是 active 或 disabled' }, { status: 400 })
        }
        const engine = await createMemoryEngineFromContext(ctx)
        const updated = await engine.store.updateMemory(id, { status }, 'admin', 'admin_toggle')
        if (!updated) {
          return Response.json({ ok: false, error: '未找到该记忆' }, { status: 404 })
        }
        return Response.json({ ok: true, item: updated })
      },
    },

    {
      method: 'DELETE',
      path: '/api/memories/:id',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        const id = params['id']?.trim() ?? ''
        if (!id) return Response.json({ ok: false, error: '缺少记忆 id' }, { status: 400 })
        const engine = await createMemoryEngineFromContext(ctx)
        const deleted = await engine.store.deleteMemory(id, 'admin')
        if (!deleted) {
          return Response.json({ ok: false, error: '未找到该记忆或已删除' }, { status: 404 })
        }
        return Response.json({ ok: true })
      },
    },
  ]
}
