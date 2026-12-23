/**
 * 长期记忆自管理工具集（借鉴 Letta & OpenClaw 的 Agent Memory Tools）：
 * - `memory.remember`：当用户要求小满记住偏好、事实、经历或关系时，即时持久化并完成去重/旧偏好淘汰；
 * - `memory.search`：按语义与关键词混合搜索当前会话授权可见的长期记忆；
 * - `memory.update`：纠错或更新已有记忆；
 * - `memory.forget`：按记忆 ID 或关键词删除当前用户有权管理的记忆，并同步清理向量索引。
 *
 * 安全红线：所有工具调用的 `actor` 均强制绑定自 `ToolExecutionContext` 的真实平台身份（`actorId` / `scene` / `targetId`），
 * 模型无法通过工具参数伪造他人 `userId` 或跨会话读取私聊记忆！
 */
import type { RegisteredTool, ToolExecutionContext } from '../tools/types.js'
import { inferPreferenceCategoryAndKey } from './extractor.js'
import type { MemoryEngine } from './engine.js'
import { MEMORY_TYPES, type MemoryActor, type MemoryScopeType, type MemoryType } from './types.js'

function actorFromToolContext(ctx: ToolExecutionContext, botAdmins: readonly string[] = []): MemoryActor {
  return {
    userId: ctx.actorId,
    scene: (ctx.scene as MemoryActor['scene']) || 'unknown',
    targetId: ctx.targetId,
    memberRole: ctx.actorRole ?? 'unknown',
    isBotAdmin: botAdmins.includes(ctx.actorId),
  }
}

export function createMemoryTools(
  getEngine: () => Promise<MemoryEngine>,
  botAdmins: readonly string[] = [],
): RegisteredTool[] {
  return [
    {
      source: { type: 'builtin', id: 'memory', name: '长期记忆' },
      definition: {
        name: 'memory.remember',
        title: '记住长期记忆',
        description:
          '将用户明确要求记住的个人喜好、事实、人物关系、重要事件或操作经验写入长期记忆数据库，并自动淘汰冲突的旧偏好。仅在信息具有跨会话长期价值时调用。',
        inputSchema: {
          type: 'object',
          required: ['content'],
          additionalProperties: false,
          properties: {
            content: {
              type: 'string',
              description: '清晰完整的陈述句事实，例如「最喜欢桂花酿」「在杭州学习机器人工程」。',
            },
            memory_type: {
              type: 'string',
              enum: ['preference', 'semantic', 'episodic', 'relationship', 'procedural', 'core'],
              description: '记忆类别：preference（喜好习惯）、semantic（客观事实）、episodic（重要事件）、relationship（人物关系）、procedural（操作经验）。',
            },
            scope: {
              type: 'string',
              enum: ['user', 'group', 'global'],
              description: '作用域：默认 user（说话人个人）；群共同经历填 group；global 仅限机器人管理员。',
            },
            preference_key: {
              type: 'string',
              description: '可选：偏好主题键（如 favorite_drink、favorite_food、preferred_title），用于自动替换同主题的旧偏好。',
            },
            preference_value: {
              type: 'string',
              description: '可选：偏好的具体值（如「桂花酿」）。',
            },
            polarity: {
              type: 'string',
              enum: ['like', 'dislike', 'habit', 'constraint'],
              description: '可选：偏好极性，默认 like；若用户表示讨厌/忌口填 dislike 或 constraint。',
            },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'workspace_write',
        timeoutMs: 10_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const content = typeof raw['content'] === 'string' ? raw['content'].trim() : ''
        if (!content) {
          return {
            status: 'failed',
            error: { code: 'invalid_input', message: 'content 不能为空', retryable: false },
          }
        }
        const rawType = String(raw['memory_type'] ?? 'preference') as MemoryType
        const memoryType: MemoryType = MEMORY_TYPES.includes(rawType) ? rawType : 'semantic'
        const scopeType: MemoryScopeType =
          raw['scope'] === 'group' ? 'group' : raw['scope'] === 'global' ? 'global' : 'user'

        const actor = actorFromToolContext(context, botAdmins)
        const engine = await getEngine()

        const prefValue = typeof raw['preference_value'] === 'string' ? raw['preference_value'].trim() : ''
        const inferred = inferPreferenceCategoryAndKey(prefValue || content, content)
        const prefKey =
          typeof raw['preference_key'] === 'string' && raw['preference_key'].trim()
            ? raw['preference_key'].trim().toLowerCase()
            : memoryType === 'preference'
              ? inferred.prefKey
              : ''
        const polarity =
          raw['polarity'] === 'dislike' || raw['polarity'] === 'habit' || raw['polarity'] === 'constraint'
            ? raw['polarity']
            : 'like'

        const outcome = await engine.consolidator.consolidate({
          actor,
          sourceType: 'tool',
          source: {
            conversation: context.conversationId,
            scene: context.scene,
            targetId: context.targetId,
            userId: context.actorId,
            excerpt: content,
          },
          candidates: [
            {
              memoryType,
              scopeType,
              content,
              importance: 0.9,
              confidence: 0.95,
              ...(prefKey ? { subjectKey: `preference:${prefKey}` } : {}),
              ...(memoryType === 'preference' && prefKey
                ? {
                    preference: {
                      category: inferred.category,
                      prefKey,
                      prefValue: prefValue || content,
                      polarity,
                    },
                  }
                : {}),
            },
          ],
        })

        if (
          outcome.added.length === 0 &&
          outcome.updated.length === 0 &&
          outcome.skippedCount > 0 &&
          !engine.policy.authorizeWrite(actor, { scopeType, memoryType }).allowed
        ) {
          return {
            status: 'permission_denied',
            error: {
              code: 'memory_permission_denied',
              message: '当前身份无权写入该作用域的长期记忆',
              retryable: false,
            },
          }
        }

        return {
          status: 'success',
          output: {
            saved: outcome.added.length + outcome.updated.length > 0 || outcome.skippedCount > 0,
            memoryIds: [...outcome.added.map((m) => m.id), ...outcome.updated.map((m) => m.id)],
            supersededOldCount: outcome.supersededIds.length,
            deduplicated: outcome.skippedCount > 0 && outcome.added.length === 0,
          },
        }
      },
    },

    {
      source: { type: 'builtin', id: 'memory', name: '长期记忆' },
      definition: {
        name: 'memory.search',
        title: '检索长期记忆',
        description:
          '按关键词或语义问题检索当前会话权限范围内的长期记忆（如用户的过往偏好、约定、人物关系或共同经历）。',
        inputSchema: {
          type: 'object',
          required: ['query'],
          additionalProperties: false,
          properties: {
            query: { type: 'string', description: '要回忆的问题或关键词，如「喜欢喝什么」「杭州 专业」。' },
            limit: { type: 'integer', minimum: 1, maximum: 15, description: '最多返回条数，默认 6。' },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 8_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const query = typeof raw['query'] === 'string' ? raw['query'].trim() : ''
        const limit = typeof raw['limit'] === 'number' ? Math.max(1, Math.min(15, Math.trunc(raw['limit']))) : 6
        const actor = actorFromToolContext(context, botAdmins)
        const engine = await getEngine()
        const hits = await engine.retriever.retrieve({ query, topK: limit, minScore: 0.08 }, actor)
        return {
          status: 'success',
          output: {
            count: hits.length,
            memories: hits.map((h) => ({
              id: h.item.id,
              type: h.item.memoryType,
              scope: h.item.scopeType,
              content: h.item.content,
              score: h.score,
              updatedAt: h.item.updatedAt,
            })),
          },
        }
      },
    },

    {
      source: { type: 'builtin', id: 'memory', name: '长期记忆' },
      definition: {
        name: 'memory.update',
        title: '纠错或更新长期记忆',
        description: '按记忆 ID 修正或更新一条已有的长期记忆内容（先通过 memory.search 获取 id）。',
        inputSchema: {
          type: 'object',
          required: ['id', 'content'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: '要修改的记忆 ID。' },
            content: { type: 'string', description: '修正后的完整记忆文本。' },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'workspace_write',
        timeoutMs: 8_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
        const content = typeof raw['content'] === 'string' ? raw['content'].trim() : ''
        if (!id || !content) {
          return {
            status: 'failed',
            error: { code: 'invalid_input', message: '缺少 id 或 content', retryable: false },
          }
        }
        const actor = actorFromToolContext(context, botAdmins)
        const engine = await getEngine()
        const existing = await engine.store.getMemory(id)
        if (!existing || existing.status === 'deleted') {
          return {
            status: 'failed',
            error: { code: 'not_found', message: '未找到对应的长期记忆', retryable: false },
          }
        }
        const auth = engine.policy.authorizeMutation(actor, existing)
        if (!auth.allowed) {
          return {
            status: 'permission_denied',
            error: { code: 'permission_denied', message: auth.reason ?? '无权修改该记忆', retryable: false },
          }
        }
        const updated = await engine.store.updateMemory(id, { content }, actor.userId, 'tool_update')
        return {
          status: 'success',
          output: { updated: Boolean(updated), id, content: updated?.content },
        }
      },
    },

    {
      source: { type: 'builtin', id: 'memory', name: '长期记忆' },
      definition: {
        name: 'memory.forget',
        title: '删除长期记忆',
        description:
          '当用户要求忘掉某条记忆时，按记忆 ID 或关键词删除当前用户有权管理的记忆，并同步从向量索引中清除。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: '要删除的记忆 ID（优先使用）。' },
            keyword: { type: 'string', description: '若未知 ID，可按关键词匹配当前用户自己的记忆并删除。' },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'workspace_write',
        timeoutMs: 8_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
        const keyword = typeof raw['keyword'] === 'string' ? raw['keyword'].trim() : ''
        if (!id && !keyword) {
          return {
            status: 'failed',
            error: { code: 'invalid_input', message: '请提供要删除的记忆 id 或 keyword', retryable: false },
          }
        }
        const actor = actorFromToolContext(context, botAdmins)
        const engine = await getEngine()

        if (id) {
          const existing = await engine.store.getMemory(id)
          if (!existing || existing.status === 'deleted') {
            return {
              status: 'failed',
              error: { code: 'not_found', message: '未找到该记忆或已被删除', retryable: false },
            }
          }
          const auth = engine.policy.authorizeMutation(actor, existing)
          if (!auth.allowed) {
            return {
              status: 'permission_denied',
              error: { code: 'permission_denied', message: auth.reason ?? '无权删除该记忆', retryable: false },
            }
          }
          await engine.store.deleteMemory(id, actor.userId)
          return { status: 'success', output: { deletedIds: [id] } }
        }

        const scopes = engine.policy.resolveReadableScopes(actor)
        const active = await engine.store.listAuthorizedActiveMemories(scopes, 100)
        const lower = keyword.toLowerCase()
        const deletedIds: string[] = []
        for (const mem of active) {
          if (!mem.content.toLowerCase().includes(lower)) continue
          if (!engine.policy.authorizeMutation(actor, mem).allowed) continue
          await engine.store.deleteMemory(mem.id, actor.userId)
          deletedIds.push(mem.id)
        }
        return {
          status: 'success',
          output: { deletedCount: deletedIds.length, deletedIds },
        }
      },
    },
  ]
}
