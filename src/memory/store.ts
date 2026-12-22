/**
 * MemoryStore：长期记忆 D1 权威持久化与向量索引强一致同步。
 *
 * 覆盖的数据表：
 * - `{users}` / `{user_profiles}`：用户身份与长期画像
 * - `{memories}`：长期记忆权威主表
 * - `{memory_sources}`：对话来源溯源
 * - `{memory_events}`：ADD / UPDATE / SUPERSEDE / DELETE / DISABLE 审计历史
 * - `{relationships}`：人物与小满关系
 * - `{memory_preferences}`：结构化个人偏好（支撑旧偏好精准覆盖）
 * - `{memory_settings}`：记忆提取策略与向量配置
 * - `{memory_vectors}` / 外部 `VectorStore`：语义向量索引（删除/禁用/替换记忆时同步清理！）
 * - `{memory_queue}`：异步低频提取队列
 */
import type { Logger, PluginDB } from '@qqbot/sdk'
import {
  D1VectorStore,
  NullEmbeddingProvider,
  type EmbeddingProvider,
  type VectorStore,
} from '../shared/retrieval.js'
import {
  DEFAULT_MEMORY_SETTINGS,
  MEMORY_TYPES,
  type MemoryCreateInput,
  type MemoryEventRecord,
  type MemoryEventType,
  type MemoryPrivacyLevel,
  type MemoryQueryFilter,
  type MemoryRecord,
  type MemoryScopeType,
  type MemorySettings,
  type MemorySourceRecord,
  type MemoryStatsSummary,
  type MemoryStatus,
  type MemoryType,
  type PreferenceRecord,
  type QueuedConversationTurn,
  type RelationshipRecord,
  type UserProfileRecord,
} from './types.js'
import type { ReadableMemoryScope } from './policy.js'

const SETTINGS_ID = 'default'
const encoder = new TextEncoder()

export async function hashNormalizedMemory(text: string): Promise<string> {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(normalized || text.trim()))
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 32)
}

function clamp01(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(1, Number(value.toFixed(3))))
}

function escapeLike(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return (JSON.parse(raw) as T) ?? fallback
  } catch {
    return fallback
  }
}

interface RawMemoryRow {
  id: string
  user_id: string
  scope_type: MemoryScopeType
  scope_id: string
  memory_type: MemoryType
  content: string
  normalized_hash: string
  subject_key: string | null
  source_type: MemoryRecord['sourceType']
  origin_scene: string
  origin_target_id: string
  privacy_level: MemoryPrivacyLevel
  importance: number
  confidence: number
  access_count: number
  last_accessed_at: number | null
  superseded_by: string | null
  status: MemoryStatus
  embedding_model: string | null
  vector_synced: number
  created_at: number
  updated_at: number
}

function mapMemoryRow(row: RawMemoryRow): MemoryRecord {
  return {
    id: row.id,
    userId: row.user_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    memoryType: row.memory_type,
    content: row.content,
    normalizedHash: row.normalized_hash,
    ...(row.subject_key ? { subjectKey: row.subject_key } : {}),
    sourceType: row.source_type,
    originScene: row.origin_scene,
    originTargetId: row.origin_target_id,
    privacyLevel: row.privacy_level,
    importance: Number(row.importance ?? 0.5),
    confidence: Number(row.confidence ?? 0.8),
    accessCount: Number(row.access_count ?? 0),
    ...(row.last_accessed_at ? { lastAccessedAt: Number(row.last_accessed_at) } : {}),
    ...(row.superseded_by ? { supersededBy: row.superseded_by } : {}),
    status: row.status,
    ...(row.embedding_model ? { embeddingModel: row.embedding_model } : {}),
    vectorSynced: Boolean(row.vector_synced),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export class MemoryStore {
  readonly vectorStore: VectorStore
  readonly embeddingProvider: EmbeddingProvider

  constructor(
    readonly db: PluginDB,
    options: {
      vectorStore?: VectorStore
      embeddingProvider?: EmbeddingProvider
      logger?: Logger
    } = {},
  ) {
    this.vectorStore = options.vectorStore ?? new D1VectorStore(db)
    this.embeddingProvider = options.embeddingProvider ?? new NullEmbeddingProvider()
    this.logger = options.logger
  }

  private readonly logger?: Logger

  // ---------------------------------------------------------------- 设置管理

  async getSettings(): Promise<MemorySettings> {
    const row = await this.db.first<{
      enabled: number
      auto_extract: number
      extract_in_group: number
      extract_interval_turns: number
      min_importance: number
      max_injected_memories: number
      token_budget: number
      embedding_provider: MemorySettings['embeddingProvider']
      embedding_model: string
      embedding_config_json: string
      vector_provider: MemorySettings['vectorProvider']
      vector_config_json: string
      updated_at: number
    }>(`SELECT * FROM {memory_settings} WHERE id = ?`, SETTINGS_ID)

    if (!row) return { ...DEFAULT_MEMORY_SETTINGS }

    return {
      enabled: Boolean(row.enabled),
      autoExtract: Boolean(row.auto_extract),
      extractInGroup: Boolean(row.extract_in_group),
      extractIntervalTurns: Math.max(1, Math.min(20, Number(row.extract_interval_turns ?? 3))),
      minImportance: clamp01(Number(row.min_importance), 0.45),
      maxInjectedMemories: Math.max(1, Math.min(25, Number(row.max_injected_memories ?? 8))),
      tokenBudget: Math.max(200, Math.min(6000, Number(row.token_budget ?? 1200))),
      embeddingProvider: row.embedding_provider || 'auto',
      embeddingModel: row.embedding_model || '@cf/baai/bge-m3',
      embeddingConfig: parseJsonSafe(row.embedding_config_json, {}),
      vectorProvider: row.vector_provider || 'd1',
      vectorConfig: parseJsonSafe(row.vector_config_json, {}),
      updatedAt: Number(row.updated_at ?? 0),
    }
  }

  async saveSettings(patch: Partial<MemorySettings>): Promise<MemorySettings> {
    const current = await this.getSettings()
    const merged: MemorySettings = {
      ...current,
      ...patch,
      embeddingConfig: patch.embeddingConfig
        ? { ...current.embeddingConfig, ...patch.embeddingConfig }
        : current.embeddingConfig,
      vectorConfig: patch.vectorConfig
        ? { ...current.vectorConfig, ...patch.vectorConfig }
        : current.vectorConfig,
      updatedAt: Date.now(),
    }

    await this.db.run(
      `INSERT INTO {memory_settings} (
         id, enabled, auto_extract, extract_in_group, extract_interval_turns,
         min_importance, max_injected_memories, token_budget,
         embedding_provider, embedding_model, embedding_config_json,
         vector_provider, vector_config_json, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         enabled = excluded.enabled,
         auto_extract = excluded.auto_extract,
         extract_in_group = excluded.extract_in_group,
         extract_interval_turns = excluded.extract_interval_turns,
         min_importance = excluded.min_importance,
         max_injected_memories = excluded.max_injected_memories,
         token_budget = excluded.token_budget,
         embedding_provider = excluded.embedding_provider,
         embedding_model = excluded.embedding_model,
         embedding_config_json = excluded.embedding_config_json,
         vector_provider = excluded.vector_provider,
         vector_config_json = excluded.vector_config_json,
         updated_at = excluded.updated_at`,
      SETTINGS_ID,
      merged.enabled ? 1 : 0,
      merged.autoExtract ? 1 : 0,
      merged.extractInGroup ? 1 : 0,
      merged.extractIntervalTurns,
      merged.minImportance,
      merged.maxInjectedMemories,
      merged.tokenBudget,
      merged.embeddingProvider,
      merged.embeddingModel,
      JSON.stringify(merged.embeddingConfig),
      merged.vectorProvider,
      JSON.stringify(merged.vectorConfig),
      merged.updatedAt,
    )
    return merged
  }

  // ---------------------------------------------------------------- 用户与画像

  async touchUser(input: { userId: string; displayName?: string; scene?: string }): Promise<void> {
    const userId = input.userId.trim()
    if (!userId || userId === 'scheduler' || userId === 'bot' || userId === 'admin') return
    const now = Date.now()
    const name = input.displayName?.trim() ?? ''
    const scene = input.scene?.trim() || 'unknown'
    await this.db.run(
      `INSERT INTO {users} (user_id, display_name, last_scene, first_seen_at, last_seen_at, interaction_count, metadata_json)
       VALUES (?, ?, ?, ?, ?, 1, '{}')
       ON CONFLICT(user_id) DO UPDATE SET
         display_name = CASE WHEN excluded.display_name != '' THEN excluded.display_name ELSE {users}.display_name END,
         last_scene = excluded.last_scene,
         last_seen_at = excluded.last_seen_at,
         interaction_count = {users}.interaction_count + 1`,
      userId,
      name,
      scene,
      now,
      now,
    )
  }

  async getUserProfile(userId: string): Promise<UserProfileRecord | null> {
    const row = await this.db.first<{
      user_id: string
      nickname: string
      summary: string
      traits_json: string
      interests_json: string
      communication_style: string
      updated_at: number
    }>(`SELECT * FROM {user_profiles} WHERE user_id = ?`, userId)
    if (!row) return null
    return {
      userId: row.user_id,
      nickname: row.nickname,
      summary: row.summary,
      traits: parseJsonSafe<string[]>(row.traits_json, []),
      interests: parseJsonSafe<string[]>(row.interests_json, []),
      communicationStyle: row.communication_style,
      updatedAt: Number(row.updated_at),
    }
  }

  async upsertUserProfile(input: {
    userId: string
    nickname?: string
    summary?: string
    traits?: string[]
    interests?: string[]
    communicationStyle?: string
  }): Promise<UserProfileRecord> {
    const existing = await this.getUserProfile(input.userId)
    const now = Date.now()
    const record: UserProfileRecord = {
      userId: input.userId,
      nickname: input.nickname?.trim() || existing?.nickname || '',
      summary: input.summary?.trim() ?? existing?.summary ?? '',
      traits: input.traits
        ? [...new Set(input.traits.map((t) => t.trim()).filter(Boolean))].slice(0, 20)
        : (existing?.traits ?? []),
      interests: input.interests
        ? [...new Set(input.interests.map((t) => t.trim()).filter(Boolean))].slice(0, 20)
        : (existing?.interests ?? []),
      communicationStyle: input.communicationStyle?.trim() ?? existing?.communicationStyle ?? '',
      updatedAt: now,
    }
    await this.db.run(
      `INSERT INTO {user_profiles} (user_id, nickname, summary, traits_json, interests_json, communication_style, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         nickname = excluded.nickname,
         summary = excluded.summary,
         traits_json = excluded.traits_json,
         interests_json = excluded.interests_json,
         communication_style = excluded.communication_style,
         updated_at = excluded.updated_at`,
      record.userId,
      record.nickname,
      record.summary,
      JSON.stringify(record.traits),
      JSON.stringify(record.interests),
      record.communicationStyle,
      record.updatedAt,
    )
    return record
  }

  async listUserProfiles(limit = 50): Promise<Array<UserProfileRecord & { displayName?: string; interactionCount?: number }>> {
    const rows = await this.db.all<{
      user_id: string
      nickname: string
      summary: string
      traits_json: string
      interests_json: string
      communication_style: string
      updated_at: number
      display_name: string | null
      interaction_count: number | null
    }>(
      `SELECT p.*, u.display_name, u.interaction_count
       FROM {user_profiles} p
       LEFT JOIN {users} u ON u.user_id = p.user_id
       ORDER BY p.updated_at DESC
       LIMIT ?`,
      limit,
    )
    return rows.map((row) => ({
      userId: row.user_id,
      nickname: row.nickname || row.display_name || '',
      summary: row.summary,
      traits: parseJsonSafe<string[]>(row.traits_json, []),
      interests: parseJsonSafe<string[]>(row.interests_json, []),
      communicationStyle: row.communication_style,
      updatedAt: Number(row.updated_at),
      ...(row.display_name ? { displayName: row.display_name } : {}),
      ...(row.interaction_count !== null ? { interactionCount: Number(row.interaction_count) } : {}),
    }))
  }

  // ---------------------------------------------------------------- 核心记忆 CRUD 与向量同步

  async createMemory(input: MemoryCreateInput, actorId = input.userId): Promise<MemoryRecord> {
    const content = input.content.trim()
    if (!content) throw new Error('记忆内容不能为空')
    if (!MEMORY_TYPES.includes(input.memoryType)) {
      throw new Error(`不支持的记忆类型：${String(input.memoryType)}`)
    }

    const now = Date.now()
    const id = input.id?.trim() || crypto.randomUUID()
    const normalizedHash = await hashNormalizedMemory(content)
    const privacyLevel: MemoryPrivacyLevel =
      input.privacyLevel ??
      (input.scopeType === 'global'
        ? 'global'
        : input.scopeType === 'group'
          ? 'group_shared'
          : input.originScene === 'group' || input.originScene === 'guild'
            ? 'user_scoped'
            : 'private')
    const importance = clamp01(input.importance, input.sourceType === 'explicit' ? 0.85 : 0.6)
    const confidence = clamp01(input.confidence, input.sourceType === 'explicit' ? 0.95 : 0.8)

    const statements = [
      {
        sql: `INSERT INTO {memories} (
                id, user_id, scope_type, scope_id, memory_type, content, normalized_hash,
                subject_key, source_type, origin_scene, origin_target_id, privacy_level,
                importance, confidence, access_count, status, vector_synced, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'active', 0, ?, ?)`,
        params: [
          id,
          input.userId,
          input.scopeType,
          input.scopeId,
          input.memoryType,
          content,
          normalizedHash,
          input.subjectKey?.trim() || null,
          input.sourceType ?? 'extracted',
          input.originScene ?? 'unknown',
          input.originTargetId ?? '',
          privacyLevel,
          importance,
          confidence,
          now,
          now,
        ],
      },
      {
        sql: `INSERT INTO {memory_events} (id, memory_id, event_type, actor_id, old_content, new_content, reason, created_at)
              VALUES (?, ?, 'ADD', ?, NULL, ?, ?, ?)`,
        params: [
          crypto.randomUUID(),
          id,
          actorId,
          content,
          input.sourceType ?? 'extracted',
          now,
        ],
      },
    ]

    if (input.source) {
      statements.push({
        sql: `INSERT INTO {memory_sources} (id, memory_id, conversation, scene, target_id, user_id, message_id, excerpt, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          crypto.randomUUID(),
          id,
          input.source.conversation,
          input.source.scene,
          input.source.targetId,
          input.source.userId,
          input.source.messageId ?? null,
          input.source.excerpt.slice(0, 500),
          now,
        ],
      })
    }

    if (input.preference) {
      statements.push({
        sql: `INSERT INTO {memory_preferences} (
                id, user_id, scope_type, scope_id, privacy_level, category,
                pref_key, pref_value, polarity, memory_id, confidence, status, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
        params: [
          crypto.randomUUID(),
          input.userId,
          input.scopeType,
          input.scopeId,
          privacyLevel,
          input.preference.category?.trim() || 'general',
          input.preference.prefKey.trim().toLowerCase(),
          input.preference.prefValue.trim(),
          input.preference.polarity ?? 'like',
          id,
          confidence,
          now,
        ],
      })
    }

    if (input.relationship) {
      statements.push({
        sql: `INSERT INTO {relationships} (
                id, source_entity, target_entity, relation_type, scope_type, scope_id,
                privacy_level, description, affinity, trust, status, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        params: [
          crypto.randomUUID(),
          input.relationship.sourceEntity.trim(),
          input.relationship.targetEntity.trim(),
          input.relationship.relationType.trim(),
          input.scopeType,
          input.scopeId,
          privacyLevel,
          input.relationship.description?.trim() ?? content,
          clamp01(input.relationship.affinity, 0.6),
          clamp01(input.relationship.trust, 0.6),
          now,
          now,
        ],
      })
    }

    await this.db.batch(statements)

    const created: MemoryRecord = {
      id,
      userId: input.userId,
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      memoryType: input.memoryType,
      content,
      normalizedHash,
      ...(input.subjectKey?.trim() ? { subjectKey: input.subjectKey.trim() } : {}),
      sourceType: input.sourceType ?? 'extracted',
      originScene: input.originScene ?? 'unknown',
      originTargetId: input.originTargetId ?? '',
      privacyLevel,
      importance,
      confidence,
      accessCount: 0,
      status: 'active',
      vectorSynced: false,
      createdAt: now,
      updatedAt: now,
    }

    await this.syncVectorForMemory(created)
    return (await this.getMemory(id)) ?? created
  }

  async getMemory(id: string): Promise<MemoryRecord | null> {
    const row = await this.db.first<RawMemoryRow>(`SELECT * FROM {memories} WHERE id = ?`, id)
    return row ? mapMemoryRow(row) : null
  }

  /**
   * 按精确归一化哈希查找同一作用域内的激活记忆（快速幂等去重，零模型调用）。
   */
  async findByHash(
    scopeType: MemoryScopeType,
    scopeId: string,
    normalizedHash: string,
    privacyLevel?: MemoryPrivacyLevel,
  ): Promise<MemoryRecord | null> {
    const row = privacyLevel
      ? await this.db.first<RawMemoryRow>(
          `SELECT * FROM {memories}
           WHERE scope_type = ? AND scope_id = ? AND privacy_level = ? AND normalized_hash = ? AND status = 'active'
           LIMIT 1`,
          scopeType,
          scopeId,
          privacyLevel,
          normalizedHash,
        )
      : await this.db.first<RawMemoryRow>(
          `SELECT * FROM {memories}
           WHERE scope_type = ? AND scope_id = ? AND normalized_hash = ? AND status = 'active'
           LIMIT 1`,
          scopeType,
          scopeId,
          normalizedHash,
        )
    return row ? mapMemoryRow(row) : null
  }

  /**
   * 更新/纠错一条记忆内容（保持原 ID，重算向量索引，记入 `{memory_events}`）。
   */
  async updateMemory(
    id: string,
    patch: {
      content?: string
      memoryType?: MemoryType
      importance?: number
      confidence?: number
      subjectKey?: string | null
      status?: MemoryStatus
    },
    actorId: string,
    reason = 'update',
  ): Promise<MemoryRecord | null> {
    const existing = await this.getMemory(id)
    if (!existing) return null

    const nextContent = patch.content !== undefined ? patch.content.trim() : existing.content
    if (!nextContent) throw new Error('记忆内容不能为空')
    const nextType = patch.memoryType ?? existing.memoryType
    const nextImportance = patch.importance !== undefined ? clamp01(patch.importance, existing.importance) : existing.importance
    const nextConfidence = patch.confidence !== undefined ? clamp01(patch.confidence, existing.confidence) : existing.confidence
    const nextSubject =
      patch.subjectKey === null
        ? null
        : patch.subjectKey !== undefined
          ? patch.subjectKey.trim() || null
          : (existing.subjectKey ?? null)
    const nextStatus = patch.status ?? existing.status
    const normalizedHash =
      nextContent !== existing.content ? await hashNormalizedMemory(nextContent) : existing.normalizedHash
    const now = Date.now()
    const eventType: MemoryEventType =
      nextStatus !== existing.status
        ? nextStatus === 'disabled'
          ? 'DISABLE'
          : nextStatus === 'active'
            ? 'ENABLE'
            : 'UPDATE'
        : 'UPDATE'

    await this.db.batch([
      {
        sql: `UPDATE {memories}
              SET content = ?, normalized_hash = ?, memory_type = ?, importance = ?,
                  confidence = ?, subject_key = ?, status = ?, updated_at = ?
              WHERE id = ?`,
        params: [
          nextContent,
          normalizedHash,
          nextType,
          nextImportance,
          nextConfidence,
          nextSubject,
          nextStatus,
          now,
          id,
        ],
      },
      {
        sql: `INSERT INTO {memory_events} (id, memory_id, event_type, actor_id, old_content, new_content, reason, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [crypto.randomUUID(), id, eventType, actorId, existing.content, nextContent, reason, now],
      },
    ])

    const updated = await this.getMemory(id)
    if (!updated) return null

    if (updated.status !== 'active') {
      await this.removeVectorForMemory(id)
    } else if (nextContent !== existing.content || !updated.vectorSynced) {
      await this.syncVectorForMemory(updated)
    }

    return (await this.getMemory(id)) ?? updated
  }

  /**
   * 偏好或事实发生冲突更新时：将旧记忆标记为 `superseded`、指向新记忆 ID，
   * 并**立即从向量索引与活动偏好表中移除旧记忆**，确保旧偏好绝不继续干扰回复！
   */
  async supersedeMemory(oldId: string, newMemoryId: string, actorId: string, reason = 'preference_updated'): Promise<boolean> {
    const existing = await this.getMemory(oldId)
    if (!existing) return false
    const now = Date.now()
    await this.db.batch([
      {
        sql: `UPDATE {memories} SET status = 'superseded', superseded_by = ?, vector_synced = 0, updated_at = ? WHERE id = ?`,
        params: [newMemoryId, now, oldId],
      },
      {
        sql: `UPDATE {memory_preferences} SET status = 'superseded', updated_at = ? WHERE memory_id = ?`,
        params: [now, oldId],
      },
      {
        sql: `INSERT INTO {memory_events} (id, memory_id, event_type, actor_id, old_content, new_content, reason, created_at)
              VALUES (?, ?, 'SUPERSEDE', ?, ?, ?, ?, ?)`,
        params: [crypto.randomUUID(), oldId, actorId, existing.content, `superseded_by:${newMemoryId}`, reason, now],
      },
    ])
    await this.removeVectorForMemory(oldId)
    return true
  }

  /**
   * 删除记忆（支持软删除留审计或物理删除），并**同步清理向量索引与结构化偏好**。
   * 保证验收要求：「删除记忆后不会从向量索引再次召回」。
   */
  async deleteMemory(id: string, actorId: string, hard = false): Promise<boolean> {
    const existing = await this.getMemory(id)
    if (!existing) {
      await this.removeVectorForMemory(id)
      return false
    }
    const now = Date.now()
    await this.removeVectorForMemory(id)

    if (hard) {
      await this.db.batch([
        { sql: `DELETE FROM {memories} WHERE id = ?`, params: [id] },
        { sql: `DELETE FROM {memory_sources} WHERE memory_id = ?`, params: [id] },
        { sql: `DELETE FROM {memory_preferences} WHERE memory_id = ?`, params: [id] },
        {
          sql: `INSERT INTO {memory_events} (id, memory_id, event_type, actor_id, old_content, new_content, reason, created_at)
                VALUES (?, ?, 'DELETE', ?, ?, NULL, 'hard_delete', ?)`,
          params: [crypto.randomUUID(), id, actorId, existing.content, now],
        },
      ])
      return true
    }

    await this.db.batch([
      {
        sql: `UPDATE {memories} SET status = 'deleted', vector_synced = 0, updated_at = ? WHERE id = ?`,
        params: [now, id],
      },
      {
        sql: `UPDATE {memory_preferences} SET status = 'deleted', updated_at = ? WHERE memory_id = ?`,
        params: [now, id],
      },
      {
        sql: `INSERT INTO {memory_events} (id, memory_id, event_type, actor_id, old_content, new_content, reason, created_at)
              VALUES (?, ?, 'DELETE', ?, ?, NULL, 'delete', ?)`,
        params: [crypto.randomUUID(), id, actorId, existing.content, now],
      },
    ])
    return true
  }

  async syncVectorForMemory(memory: MemoryRecord): Promise<boolean> {
    if (memory.status !== 'active') {
      await this.removeVectorForMemory(memory.id)
      return false
    }
    try {
      const vec = await this.embeddingProvider.embedQuery(memory.content)
      if (!vec || vec.length === 0) return false
      await this.vectorStore.upsert([
        {
          id: memory.id,
          namespace: 'memory',
          scopeType: memory.scopeType,
          scopeId: memory.scopeId,
          privacyLevel: memory.privacyLevel,
          model: this.embeddingProvider.model,
          vector: vec,
        },
      ])
      await this.db.run(
        `UPDATE {memories} SET embedding_model = ?, vector_synced = 1 WHERE id = ?`,
        this.embeddingProvider.model,
        memory.id,
      )
      return true
    } catch (error) {
      this.logger?.warn('记忆向量同步失败，回退至词法索引', {
        memoryId: memory.id,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  async removeVectorForMemory(memoryId: string): Promise<void> {
    await this.vectorStore.delete([memoryId], 'memory').catch(() => 0)
  }

  /** 管理面板调用：为尚未建立向量的活动记忆批量重建向量索引 */
  async rebuildMissingVectors(limit = 50): Promise<{ processed: number; synced: number }> {
    const rows = await this.db.all<RawMemoryRow>(
      `SELECT * FROM {memories} WHERE status = 'active' AND vector_synced = 0 ORDER BY updated_at DESC LIMIT ?`,
      limit,
    )
    let synced = 0
    for (const row of rows) {
      if (await this.syncVectorForMemory(mapMemoryRow(row))) synced += 1
    }
    return { processed: rows.length, synced }
  }

  // ---------------------------------------------------------------- 查询与作用域候选拉取

  /**
   * 仅拉取已通过 `MemoryPolicy` 授权的作用域内的活动记忆候选池。
   */
  async listAuthorizedActiveMemories(
    scopes: readonly ReadableMemoryScope[],
    limit = 300,
  ): Promise<MemoryRecord[]> {
    if (scopes.length === 0) return []
    const clauses: string[] = []
    const params: unknown[] = []

    for (const s of scopes) {
      const privPh = s.allowedPrivacyLevels.map(() => '?').join(', ')
      if (s.requireOriginTargetId) {
        clauses.push(
          `(scope_type = ? AND scope_id = ? AND privacy_level IN (${privPh}) AND origin_target_id = ?)`,
        )
        params.push(s.scopeType, s.scopeId, ...s.allowedPrivacyLevels, s.requireOriginTargetId)
      } else {
        clauses.push(`(scope_type = ? AND scope_id = ? AND privacy_level IN (${privPh}))`)
        params.push(s.scopeType, s.scopeId, ...s.allowedPrivacyLevels)
      }
    }

    const rows = await this.db.all<RawMemoryRow>(
      `SELECT * FROM {memories}
       WHERE status = 'active' AND (${clauses.join(' OR ')})
       ORDER BY importance DESC, updated_at DESC
       LIMIT ?`,
      ...params,
      limit,
    )
    return rows.map(mapMemoryRow)
  }

  /** 管理面板与按条件分页查询 */
  async queryMemories(filter: MemoryQueryFilter = {}): Promise<MemoryRecord[]> {
    const clauses: string[] = []
    const params: unknown[] = []

    if (filter.status === 'all') {
      clauses.push(`status != 'deleted'`)
    } else {
      clauses.push(`status = ?`)
      params.push(filter.status ?? 'active')
    }

    if (filter.userId?.trim()) {
      clauses.push(`user_id = ?`)
      params.push(filter.userId.trim())
    }
    if (filter.scopeType) {
      clauses.push(`scope_type = ?`)
      params.push(filter.scopeType)
    }
    if (filter.scopeId?.trim()) {
      clauses.push(`scope_id = ?`)
      params.push(filter.scopeId.trim())
    }
    if (filter.memoryType) {
      clauses.push(`memory_type = ?`)
      params.push(filter.memoryType)
    }
    if (filter.search?.trim()) {
      clauses.push(`content LIKE ? ESCAPE '\\'`)
      params.push(`%${escapeLike(filter.search.trim())}%`)
    }

    const limit = Math.max(1, Math.min(200, filter.limit ?? 50))
    const offset = Math.max(0, filter.offset ?? 0)
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''

    const rows = await this.db.all<RawMemoryRow>(
      `SELECT * FROM {memories} ${whereSql} ORDER BY updated_at DESC LIMIT ? OFFSET ?`,
      ...params,
      limit,
      offset,
    )
    return rows.map(mapMemoryRow)
  }

  async findPreferencesByKey(
    userId: string,
    prefKey: string,
    scopeType?: MemoryScopeType,
    scopeId?: string,
  ): Promise<PreferenceRecord[]> {
    const key = prefKey.trim().toLowerCase()
    if (!key) return []
    const rows =
      scopeType && scopeId
        ? await this.db.all<{
            id: string
            user_id: string
            scope_type: MemoryScopeType
            scope_id: string
            privacy_level: MemoryPrivacyLevel
            category: string
            pref_key: string
            pref_value: string
            polarity: PreferenceRecord['polarity']
            memory_id: string
            confidence: number
            status: PreferenceRecord['status']
            updated_at: number
          }>(
            `SELECT * FROM {memory_preferences}
             WHERE user_id = ? AND pref_key = ? AND scope_type = ? AND scope_id = ? AND status = 'active'`,
            userId,
            key,
            scopeType,
            scopeId,
          )
        : await this.db.all<{
            id: string
            user_id: string
            scope_type: MemoryScopeType
            scope_id: string
            privacy_level: MemoryPrivacyLevel
            category: string
            pref_key: string
            pref_value: string
            polarity: PreferenceRecord['polarity']
            memory_id: string
            confidence: number
            status: PreferenceRecord['status']
            updated_at: number
          }>(
            `SELECT * FROM {memory_preferences}
             WHERE user_id = ? AND pref_key = ? AND status = 'active'`,
            userId,
            key,
          )
    return rows.map((r) => ({
      id: r.id,
      userId: r.user_id,
      scopeType: r.scope_type,
      scopeId: r.scope_id,
      privacyLevel: r.privacy_level,
      category: r.category,
      prefKey: r.pref_key,
      prefValue: r.pref_value,
      polarity: r.polarity,
      memoryId: r.memory_id,
      confidence: Number(r.confidence),
      status: r.status,
      updatedAt: Number(r.updated_at),
    }))
  }

  async listRelationshipsForScopes(scopes: readonly ReadableMemoryScope[], limit = 20): Promise<RelationshipRecord[]> {
    if (scopes.length === 0) return []
    const clauses: string[] = []
    const params: unknown[] = []
    for (const s of scopes) {
      const ph = s.allowedPrivacyLevels.map(() => '?').join(', ')
      clauses.push(`(scope_type = ? AND scope_id = ? AND privacy_level IN (${ph}))`)
      params.push(s.scopeType, s.scopeId, ...s.allowedPrivacyLevels)
    }
    const rows = await this.db.all<{
      id: string
      source_entity: string
      target_entity: string
      relation_type: string
      scope_type: MemoryScopeType
      scope_id: string
      privacy_level: MemoryPrivacyLevel
      description: string
      affinity: number
      trust: number
      status: RelationshipRecord['status']
      created_at: number
      updated_at: number
    }>(
      `SELECT * FROM {relationships}
       WHERE status = 'active' AND (${clauses.join(' OR ')})
       ORDER BY updated_at DESC
       LIMIT ?`,
      ...params,
      limit,
    )
    return rows.map((r) => ({
      id: r.id,
      sourceEntity: r.source_entity,
      targetEntity: r.target_entity,
      relationType: r.relation_type,
      scopeType: r.scope_type,
      scopeId: r.scope_id,
      privacyLevel: r.privacy_level,
      description: r.description,
      affinity: Number(r.affinity),
      trust: Number(r.trust),
      status: r.status,
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }))
  }

  async listMemoryEvents(memoryId: string, limit = 20): Promise<MemoryEventRecord[]> {
    const rows = await this.db.all<{
      id: string
      memory_id: string
      event_type: MemoryEventType
      actor_id: string
      old_content: string | null
      new_content: string | null
      reason: string | null
      created_at: number
    }>(
      `SELECT * FROM {memory_events} WHERE memory_id = ? ORDER BY created_at DESC LIMIT ?`,
      memoryId,
      limit,
    )
    return rows.map((r) => ({
      id: r.id,
      memoryId: r.memory_id,
      eventType: r.event_type,
      actorId: r.actor_id,
      ...(r.old_content !== null ? { oldContent: r.old_content } : {}),
      ...(r.new_content !== null ? { newContent: r.new_content } : {}),
      ...(r.reason !== null ? { reason: r.reason } : {}),
      createdAt: Number(r.created_at),
    }))
  }

  async listMemorySources(memoryId: string): Promise<MemorySourceRecord[]> {
    const rows = await this.db.all<{
      id: string
      memory_id: string
      conversation: string
      scene: string
      target_id: string
      user_id: string
      message_id: string | null
      excerpt: string
      created_at: number
    }>(`SELECT * FROM {memory_sources} WHERE memory_id = ? ORDER BY created_at DESC`, memoryId)
    return rows.map((r) => ({
      id: r.id,
      memoryId: r.memory_id,
      conversation: r.conversation,
      scene: r.scene,
      targetId: r.target_id,
      userId: r.user_id,
      ...(r.message_id ? { messageId: r.message_id } : {}),
      excerpt: r.excerpt,
      createdAt: Number(r.created_at),
    }))
  }

  // ---------------------------------------------------------------- 低频异步提取缓冲队列

  async enqueueConversationTurn(input: {
    conversation: string
    scene: string
    targetId: string
    turn: QueuedConversationTurn
    delayMs?: number
  }): Promise<number> {
    const now = Date.now()
    const existing = await this.db.first<{ turns_json: string; turn_count: number }>(
      `SELECT turns_json, turn_count FROM {memory_queue} WHERE conversation = ?`,
      input.conversation,
    )
    const turns = parseJsonSafe<QueuedConversationTurn[]>(existing?.turns_json, [])
    turns.push(input.turn)
    const bounded = turns.slice(-12)
    const dueAt = now + (input.delayMs ?? 30_000)
    await this.db.run(
      `INSERT INTO {memory_queue} (conversation, scene, target_id, turns_json, turn_count, queued_at, due_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation) DO UPDATE SET
         scene = excluded.scene,
         target_id = excluded.target_id,
         turns_json = excluded.turns_json,
         turn_count = excluded.turn_count,
         due_at = excluded.due_at`,
      input.conversation,
      input.scene,
      input.targetId,
      JSON.stringify(bounded),
      bounded.length,
      now,
      dueAt,
    )
    return bounded.length
  }

  async claimDueQueues(
    now: number,
    minTurns: number,
    limit = 3,
  ): Promise<
    Array<{
      conversation: string
      scene: string
      targetId: string
      turns: QueuedConversationTurn[]
    }>
  > {
    const rows = await this.db.all<{
      conversation: string
      scene: string
      target_id: string
      turns_json: string
      turn_count: number
      due_at: number
    }>(
      `SELECT * FROM {memory_queue}
       WHERE due_at <= ? OR turn_count >= ?
       ORDER BY due_at ASC
       LIMIT ?`,
      now,
      Math.max(1, minTurns),
      limit,
    )
    const claimed: Array<{
      conversation: string
      scene: string
      targetId: string
      turns: QueuedConversationTurn[]
    }> = []
    for (const row of rows) {
      await this.db.run(`DELETE FROM {memory_queue} WHERE conversation = ?`, row.conversation)
      const turns = parseJsonSafe<QueuedConversationTurn[]>(row.turns_json, [])
      if (turns.length > 0) {
        claimed.push({
          conversation: row.conversation,
          scene: row.scene,
          targetId: row.target_id,
          turns,
        })
      }
    }
    return claimed
  }

  // ---------------------------------------------------------------- 统计总览（管理面板用）

  async getStats(): Promise<MemoryStatsSummary> {
    const [statusRows, typeRows, scopeRows, usersCnt, profilesCnt, relCnt, queueCnt] =
      await Promise.all([
        this.db.all<{ status: string; cnt: number }>(
          `SELECT status, COUNT(*) AS cnt FROM {memories} GROUP BY status`,
        ),
        this.db.all<{ memory_type: MemoryType; cnt: number }>(
          `SELECT memory_type, COUNT(*) AS cnt FROM {memories} WHERE status = 'active' GROUP BY memory_type`,
        ),
        this.db.all<{ scope_type: MemoryScopeType; cnt: number }>(
          `SELECT scope_type, COUNT(*) AS cnt FROM {memories} WHERE status = 'active' GROUP BY scope_type`,
        ),
        this.db.first<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM {users}`),
        this.db.first<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM {user_profiles}`),
        this.db.first<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM {relationships} WHERE status = 'active'`),
        this.db.first<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM {memory_queue}`),
      ])

    const byStatus = new Map(statusRows.map((r) => [r.status, Number(r.cnt)]))
    const byType: Record<MemoryType, number> = {
      core: 0,
      semantic: 0,
      episodic: 0,
      preference: 0,
      relationship: 0,
      procedural: 0,
    }
    for (const r of typeRows) {
      if (r.memory_type in byType) byType[r.memory_type] = Number(r.cnt)
    }

    const byScope: Record<MemoryScopeType, number> = {
      user: 0,
      group: 0,
      global: 0,
    }
    for (const r of scopeRows) {
      if (r.scope_type in byScope) byScope[r.scope_type] = Number(r.cnt)
    }

    return {
      totalActive: byStatus.get('active') ?? 0,
      totalSuperseded: byStatus.get('superseded') ?? 0,
      totalDisabled: byStatus.get('disabled') ?? 0,
      byType,
      byScope,
      userCount: Number(usersCnt?.cnt ?? 0),
      profileCount: Number(profilesCnt?.cnt ?? 0),
      relationshipCount: Number(relCnt?.cnt ?? 0),
      queuedConversations: Number(queueCnt?.cnt ?? 0),
    }
  }
}
