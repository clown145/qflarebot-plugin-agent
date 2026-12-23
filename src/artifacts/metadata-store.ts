/**
 * Xiaoman Artifact Engine V1.0 — D1 元数据、版本、任务与交付账本存储 (`ArtifactMetadataStore`)
 *
 * 严格落实任务书 3.3 & 第八节要求：
 * - 每个用户的数据严格绑定 `user_id` 隔离；跨用户读取、修改、删除直接抛出权限拒绝错误；
 * - 所有新生成与编辑均通过 `db.batch()` 在单个 D1 事务内原子写入 `{artifacts}` + `{artifact_versions}` + `{artifact_jobs}`；
 * - 完整保留版本链可追溯（`artifact_versions`）与失败任务诊断日志（`artifact_jobs`）；
 * - 支持生命周期管理（过期标记与清理）及交付幂等账本（`artifact_deliveries`）。
 */
import type { PluginDB } from '@qqbot/sdk'
import { FORMAL_ARTIFACT_RETENTION_MS, sanitizeStorageSegment } from './security.js'
import type {
  ArtifactDeliveryRecord,
  ArtifactFormat,
  ArtifactJobRecord,
  ArtifactJobStatus,
  ArtifactMetrics,
  ArtifactOperation,
  ArtifactRecord,
  ArtifactStatus,
  ArtifactVersionRecord,
} from './types.js'

interface ArtifactRow {
  id: string
  user_id: string
  conversation_id: string
  filename: string
  format: string
  mime_type: string
  r2_key: string
  file_size: number
  checksum: string
  current_version: number
  status: string
  expires_at: number | null
  metadata_json: string
  created_at: number
  updated_at: number
}

interface ArtifactVersionRow {
  id: string
  artifact_id: string
  version: number
  r2_key: string
  file_size: number
  checksum: string
  change_summary: string
  created_at: number
}

interface ArtifactJobRow {
  id: string
  user_id: string
  conversation_id: string
  artifact_id: string | null
  operation: string
  status: string
  duration_ms: number
  metrics_json: string
  error_message: string | null
  started_at: number
  completed_at: number | null
}

interface ArtifactDeliveryRow {
  delivery_key: string
  artifact_id: string
  version: number
  user_id: string
  target_id: string
  scene: string
  run_id: string
  status: string
  message_id: string | null
  file_size: number
  duration_ms: number
  error_message: string | null
  created_at: number
}

export class ArtifactPermissionError extends Error {
  constructor(message = '无权访问或操作其他用户的文件') {
    super(message)
    this.name = 'ArtifactPermissionError'
  }
}

export class ArtifactNotFoundError extends Error {
  constructor(artifactId: string) {
    super(`未找到文件（id=${artifactId}），可能不存在或已被删除`)
    this.name = 'ArtifactNotFoundError'
  }
}

function parseJsonRecord<T extends Record<string, unknown>>(raw: string | null | undefined): T {
  if (!raw) return {} as T
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as T)
      : ({} as T)
  } catch {
    return {} as T
  }
}

function toArtifactRecord(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    filename: row.filename,
    format: row.format as ArtifactFormat,
    mimeType: row.mime_type,
    r2Key: row.r2_key,
    fileSize: row.file_size,
    checksum: row.checksum,
    currentVersion: row.current_version,
    status: row.status as ArtifactStatus,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    metadata: parseJsonRecord<Record<string, string | number | boolean>>(row.metadata_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toVersionRecord(row: ArtifactVersionRow): ArtifactVersionRecord {
  return {
    id: row.id,
    artifactId: row.artifact_id,
    version: row.version,
    r2Key: row.r2_key,
    fileSize: row.file_size,
    checksum: row.checksum,
    changeSummary: row.change_summary,
    createdAt: row.created_at,
  }
}

function toJobRecord(row: ArtifactJobRow): ArtifactJobRecord {
  return {
    id: row.id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    ...(row.artifact_id ? { artifactId: row.artifact_id } : {}),
    operation: row.operation as ArtifactOperation,
    status: row.status as ArtifactJobStatus,
    durationMs: row.duration_ms,
    metrics: parseJsonRecord<Partial<ArtifactMetrics>>(row.metrics_json),
    ...(row.error_message ? { errorMessage: row.error_message } : {}),
    startedAt: row.started_at,
    ...(row.completed_at !== null ? { completedAt: row.completed_at } : {}),
  }
}

export class ArtifactMetadataStore {
  constructor(private readonly db: PluginDB) {}

  // ---------------------------------------------------------------- 任务账本 (artifact_jobs)

  async startJob(input: {
    id?: string
    userId: string
    conversationId: string
    artifactId?: string
    operation: ArtifactOperation
  }): Promise<ArtifactJobRecord> {
    const id = input.id ?? `job_${crypto.randomUUID()}`
    const startedAt = Date.now()
    await this.db.run(
      `INSERT INTO {artifact_jobs} (
         id, user_id, conversation_id, artifact_id, operation, status, duration_ms, metrics_json, error_message, started_at, completed_at
       ) VALUES (?, ?, ?, ?, ?, 'running', 0, '{}', NULL, ?, NULL)`,
      id,
      input.userId,
      input.conversationId,
      input.artifactId ?? null,
      input.operation,
      startedAt,
    )
    return {
      id,
      userId: input.userId,
      conversationId: input.conversationId,
      ...(input.artifactId ? { artifactId: input.artifactId } : {}),
      operation: input.operation,
      status: 'running',
      durationMs: 0,
      metrics: {},
      startedAt,
    }
  }

  async failJob(
    jobId: string,
    errorMessage: string,
    startedAt: number,
    metrics: Partial<ArtifactMetrics> = {},
  ): Promise<void> {
    const completedAt = Date.now()
    await this.db.run(
      `UPDATE {artifact_jobs}
       SET status = 'failed',
           error_message = ?,
           duration_ms = ?,
           metrics_json = ?,
           completed_at = ?
       WHERE id = ?`,
      errorMessage.slice(0, 1000),
      Math.max(0, completedAt - startedAt),
      JSON.stringify(metrics),
      completedAt,
      jobId,
    )
  }

  async completeJob(
    jobId: string,
    startedAt: number,
    artifactId?: string,
    metrics: Partial<ArtifactMetrics> = {},
  ): Promise<void> {
    const completedAt = Date.now()
    await this.db.run(
      `UPDATE {artifact_jobs}
       SET status = 'succeeded',
           artifact_id = COALESCE(?, artifact_id),
           duration_ms = ?,
           metrics_json = ?,
           completed_at = ?
       WHERE id = ?`,
      artifactId ?? null,
      Math.max(0, completedAt - startedAt),
      JSON.stringify(metrics),
      completedAt,
      jobId,
    )
  }

  async getJob(jobId: string, actorUserId: string, isBotAdmin = false): Promise<ArtifactJobRecord | null> {
    const row = await this.db.first<ArtifactJobRow>(
      `SELECT * FROM {artifact_jobs} WHERE id = ?`,
      jobId,
    )
    if (!row) return null
    if (!isBotAdmin && row.user_id !== actorUserId) {
      throw new ArtifactPermissionError('无权查询其他用户的文件任务记录')
    }
    return toJobRecord(row)
  }

  async listJobs(
    actorUserId: string,
    options: { limit?: number; status?: ArtifactJobStatus } = {},
  ): Promise<ArtifactJobRecord[]> {
    const limit = Math.max(1, Math.min(100, options.limit ?? 20))
    const rows = options.status
      ? await this.db.all<ArtifactJobRow>(
          `SELECT * FROM {artifact_jobs}
           WHERE user_id = ? AND status = ?
           ORDER BY started_at DESC LIMIT ?`,
          actorUserId,
          options.status,
          limit,
        )
      : await this.db.all<ArtifactJobRow>(
          `SELECT * FROM {artifact_jobs}
           WHERE user_id = ?
           ORDER BY started_at DESC LIMIT ?`,
          actorUserId,
          limit,
        )
    return rows.map(toJobRecord)
  }

  // ---------------------------------------------------------------- 文件主表与版本表原子写入

  /**
   * 创建新文件的元数据 + 版本 v1 + 任务完成状态（单次 `db.batch` 事务提交）。
   */
  async commitCreatedArtifact(input: {
    id: string
    userId: string
    conversationId: string
    filename: string
    format: ArtifactFormat
    mimeType: string
    r2Key: string
    fileSize: number
    checksum: string
    createdAt?: number
    expiresAt?: number
    metadata?: Record<string, string | number | boolean>
    changeSummary?: string
    jobId?: string
    jobStartedAt?: number
    metrics?: Partial<ArtifactMetrics>
  }): Promise<{ artifact: ArtifactRecord; version: ArtifactVersionRecord }> {
    const now = input.createdAt ?? Date.now()
    // 正式交付文件统一自创建时间起保留 7 天
    const expiresAt = input.expiresAt ?? now + FORMAL_ARTIFACT_RETENTION_MS
    const versionId = `ver_${crypto.randomUUID()}`
    const metadataJson = JSON.stringify(input.metadata ?? {})

    const statements: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: `INSERT INTO {artifacts} (
                id, user_id, conversation_id, filename, format, mime_type,
                r2_key, file_size, checksum, current_version, status,
                expires_at, metadata_json, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'ready', ?, ?, ?, ?)`,
        params: [
          input.id,
          input.userId,
          input.conversationId,
          input.filename,
          input.format,
          input.mimeType,
          input.r2Key,
          input.fileSize,
          input.checksum,
          expiresAt,
          metadataJson,
          now,
          now,
        ],
      },
      {
        sql: `INSERT INTO {artifact_versions} (
                id, artifact_id, version, r2_key, file_size, checksum, change_summary, created_at
              ) VALUES (?, ?, 1, ?, ?, ?, ?, ?)`,
        params: [
          versionId,
          input.id,
          input.r2Key,
          input.fileSize,
          input.checksum,
          input.changeSummary ?? '初始创建 v1',
          now,
        ],
      },
    ]

    if (input.jobId) {
      const durationMs = Math.max(0, now - (input.jobStartedAt ?? now))
      statements.push({
        sql: `UPDATE {artifact_jobs}
              SET status = 'succeeded',
                  artifact_id = ?,
                  duration_ms = ?,
                  metrics_json = ?,
                  completed_at = ?
              WHERE id = ?`,
        params: [input.id, durationMs, JSON.stringify(input.metrics ?? {}), now, input.jobId],
      })
    }

    await this.db.batch(statements)

    return {
      artifact: {
        id: input.id,
        userId: input.userId,
        conversationId: input.conversationId,
        filename: input.filename,
        format: input.format,
        mimeType: input.mimeType,
        r2Key: input.r2Key,
        fileSize: input.fileSize,
        checksum: input.checksum,
        currentVersion: 1,
        status: 'ready',
        expiresAt,
        metadata: input.metadata ?? {},
        createdAt: now,
        updatedAt: now,
      },
      version: {
        id: versionId,
        artifactId: input.id,
        version: 1,
        r2Key: input.r2Key,
        fileSize: input.fileSize,
        checksum: input.checksum,
        changeSummary: input.changeSummary ?? '初始创建 v1',
        createdAt: now,
      },
    }
  }

  /**
   * 为已有文件提交新版本（编辑/修复后递增版本号，保留历史版本可追溯）。
   */
  async commitNewVersion(input: {
    artifactId: string
    actorUserId: string
    isBotAdmin?: boolean
    version: number
    filename?: string
    r2Key: string
    fileSize: number
    checksum: string
    metadata?: Record<string, string | number | boolean>
    changeSummary?: string
    jobId?: string
    jobStartedAt?: number
    metrics?: Partial<ArtifactMetrics>
  }): Promise<{ artifact: ArtifactRecord; version: ArtifactVersionRecord }> {
    const existing = await this.requireOwnedArtifact(
      input.artifactId,
      input.actorUserId,
      input.isBotAdmin,
    )
    const now = Date.now()
    const versionId = `ver_${crypto.randomUUID()}`
    const mergedMeta = {
      ...existing.metadata,
      ...(input.metadata ?? {}),
    }
    const nextFilename = input.filename ?? existing.filename

    const statements: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: `UPDATE {artifacts}
              SET filename = ?,
                  r2_key = ?,
                  file_size = ?,
                  checksum = ?,
                  current_version = ?,
                  status = 'ready',
                  metadata_json = ?,
                  updated_at = ?
              WHERE id = ? AND user_id = ?`,
        params: [
          nextFilename,
          input.r2Key,
          input.fileSize,
          input.checksum,
          input.version,
          JSON.stringify(mergedMeta),
          now,
          existing.id,
          existing.userId,
        ],
      },
      {
        sql: `INSERT INTO {artifact_versions} (
                id, artifact_id, version, r2_key, file_size, checksum, change_summary, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          versionId,
          existing.id,
          input.version,
          input.r2Key,
          input.fileSize,
          input.checksum,
          input.changeSummary ?? `更新至 v${input.version}`,
          now,
        ],
      },
    ]

    if (input.jobId) {
      const durationMs = Math.max(0, now - (input.jobStartedAt ?? now))
      statements.push({
        sql: `UPDATE {artifact_jobs}
              SET status = 'succeeded',
                  artifact_id = ?,
                  duration_ms = ?,
                  metrics_json = ?,
                  completed_at = ?
              WHERE id = ?`,
        params: [existing.id, durationMs, JSON.stringify(input.metrics ?? {}), now, input.jobId],
      })
    }

    await this.db.batch(statements)

    return {
      artifact: {
        ...existing,
        filename: nextFilename,
        r2Key: input.r2Key,
        fileSize: input.fileSize,
        checksum: input.checksum,
        currentVersion: input.version,
        status: 'ready',
        metadata: mergedMeta,
        updatedAt: now,
      },
      version: {
        id: versionId,
        artifactId: existing.id,
        version: input.version,
        r2Key: input.r2Key,
        fileSize: input.fileSize,
        checksum: input.checksum,
        changeSummary: input.changeSummary ?? `更新至 v${input.version}`,
        createdAt: now,
      },
    }
  }

  /**
   * 获取指定文件并强制校验 `user_id` 归属（以及是否已删除/已过期）。
   */
  async requireOwnedArtifact(
    artifactId: string,
    actorUserId: string,
    isBotAdmin = false,
  ): Promise<ArtifactRecord> {
    const row = await this.db.first<ArtifactRow>(
      `SELECT * FROM {artifacts} WHERE id = ?`,
      artifactId,
    )
    if (!row || row.status === 'deleted') {
      throw new ArtifactNotFoundError(artifactId)
    }
    if (!isBotAdmin && row.user_id !== actorUserId) {
      throw new ArtifactPermissionError()
    }
    const record = toArtifactRecord(row)
    const effectiveExpiresAt = record.expiresAt ?? record.createdAt + FORMAL_ARTIFACT_RETENTION_MS
    if (effectiveExpiresAt <= Date.now()) {
      await this.db
        .run(
          `UPDATE {artifacts} SET status = 'expired', updated_at = ? WHERE id = ?`,
          Date.now(),
          artifactId,
        )
        .catch(() => undefined)
      throw new Error(`文件 "${record.filename}" 已超过 7 天保留期并过期清理，请重新生成`)
    }
    if (record.status === 'expired') {
      throw new Error(`文件 "${record.filename}" 已过期，请重新生成`)
    }
    return record
  }

  /**
   * 在完成归属校验后更新文件的非内容元数据。
   * Delivery Engine 映射信息属于文件元数据，不能绕过 owner 检查直接写入。
   */
  async updateArtifactMetadata(
    artifactId: string,
    actorUserId: string,
    isBotAdmin: boolean | undefined,
    patch: { metadata: Record<string, string | number | boolean>; updatedAt?: number },
  ): Promise<ArtifactRecord> {
    const existing = await this.requireOwnedArtifact(artifactId, actorUserId, isBotAdmin)
    const updatedAt = patch.updatedAt ?? Date.now()
    const metadata = { ...existing.metadata, ...patch.metadata }
    const result = await this.db.run(
      `UPDATE {artifacts}
       SET metadata_json = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND status = 'ready'`,
      JSON.stringify(metadata),
      updatedAt,
      artifactId,
      existing.userId,
    )
    if (result.changes !== 1) {
      throw new ArtifactNotFoundError(artifactId)
    }
    return { ...existing, metadata, updatedAt }
  }

  async getArtifact(
    artifactId: string,
    actorUserId: string,
    isBotAdmin = false,
  ): Promise<ArtifactRecord | null> {
    const row = await this.db.first<ArtifactRow>(
      `SELECT * FROM {artifacts} WHERE id = ?`,
      artifactId,
    )
    if (!row || row.status === 'deleted') return null
    if (!isBotAdmin && row.user_id !== actorUserId) {
      throw new ArtifactPermissionError()
    }
    return toArtifactRecord(row)
  }

  /** 列出当前用户自己的有效文件（按更新时间倒序，严格绑定 `user_id`） */
  async listUserArtifacts(
    actorUserId: string,
    options: {
      conversationId?: string
      format?: ArtifactFormat
      limit?: number
    } = {},
  ): Promise<ArtifactRecord[]> {
    const limit = Math.max(1, Math.min(100, options.limit ?? 20))
    const conditions = [`user_id = ?`, `status = 'ready'`]
    const params: unknown[] = [actorUserId]

    if (options.conversationId) {
      conditions.push(`conversation_id = ?`)
      params.push(options.conversationId)
    }
    if (options.format) {
      conditions.push(`format = ?`)
      params.push(options.format)
    }
    params.push(limit)

    const rows = await this.db.all<ArtifactRow>(
      `SELECT * FROM {artifacts}
       WHERE ${conditions.join(' AND ')}
       ORDER BY updated_at DESC LIMIT ?`,
      ...params,
    )
    const now = Date.now()
    return rows
      .map(toArtifactRecord)
      .filter((r) => (r.expiresAt ?? r.createdAt + FORMAL_ARTIFACT_RETENTION_MS) > now)
  }

  /** 获取文件的全部历史版本（先验证用户权限） */
  async listVersions(
    artifactId: string,
    actorUserId: string,
    isBotAdmin = false,
  ): Promise<ArtifactVersionRecord[]> {
    await this.requireOwnedArtifact(artifactId, actorUserId, isBotAdmin)
    const rows = await this.db.all<ArtifactVersionRow>(
      `SELECT * FROM {artifact_versions} WHERE artifact_id = ? ORDER BY version ASC`,
      artifactId,
    )
    return rows.map(toVersionRecord)
  }

  /** 获取指定版本号的记录 */
  async getVersion(
    artifactId: string,
    version: number,
    actorUserId: string,
    isBotAdmin = false,
  ): Promise<ArtifactVersionRecord | null> {
    await this.requireOwnedArtifact(artifactId, actorUserId, isBotAdmin)
    const row = await this.db.first<ArtifactVersionRow>(
      `SELECT * FROM {artifact_versions} WHERE artifact_id = ? AND version = ?`,
      artifactId,
      version,
    )
    return row ? toVersionRecord(row) : null
  }

  /**
   * 标记删除文件并返回所有关联版本的 `r2Key` 供 `ArtifactStorage` 彻底物理删除（严格检查用户归属）。
   */
  async markDeletedAndCollectKeys(
    artifactId: string,
    actorUserId: string,
    isBotAdmin = false,
  ): Promise<{ artifact: ArtifactRecord; r2Keys: string[] }> {
    const row = await this.db.first<ArtifactRow>(
      `SELECT * FROM {artifacts} WHERE id = ?`,
      artifactId,
    )
    if (!row || row.status === 'deleted') {
      throw new ArtifactNotFoundError(artifactId)
    }
    if (!isBotAdmin && row.user_id !== actorUserId) {
      throw new ArtifactPermissionError('无权删除其他用户的文件')
    }

    const verRows = await this.db.all<{ r2_key: string }>(
      `SELECT r2_key FROM {artifact_versions} WHERE artifact_id = ?`,
      artifactId,
    )
    const r2Keys = [...new Set([row.r2_key, ...verRows.map((v) => v.r2_key)].filter(Boolean))]
    const now = Date.now()

    await this.db.batch([
      {
        sql: `UPDATE {artifacts} SET status = 'deleted', updated_at = ? WHERE id = ?`,
        params: [now, artifactId],
      },
      {
        sql: `DELETE FROM {artifact_versions} WHERE artifact_id = ?`,
        params: [artifactId],
      },
    ])

    return {
      artifact: { ...toArtifactRecord(row), status: 'deleted', updatedAt: now },
      r2Keys,
    }
  }

  /**
   * 扫描并回收达到 7 天保留期（自 `created_at` 起计算）的正式文件记录，
   * 返回需要从 R2 物理清理的对象键与预览图目录前缀。
   */
  async collectExpiredArtifacts(
    now = Date.now(),
    limit = 50,
  ): Promise<{ r2Keys: string[]; previewPrefixes: string[]; expiredCount: number }> {
    const expiredRows = await this.db.all<Pick<ArtifactRow, 'id' | 'user_id' | 'r2_key'>>(
      `SELECT id, user_id, r2_key FROM {artifacts}
       WHERE status = 'ready'
         AND (
           (expires_at IS NOT NULL AND expires_at <= ?)
           OR (expires_at IS NULL AND created_at + ? <= ?)
         )
       LIMIT ?`,
      now,
      FORMAL_ARTIFACT_RETENTION_MS,
      now,
      limit,
    )
    if (expiredRows.length === 0) {
      return { r2Keys: [], previewPrefixes: [], expiredCount: 0 }
    }

    const r2Keys = new Set<string>()
    const previewPrefixes: string[] = []
    const statements: Array<{ sql: string; params: unknown[] }> = []

    for (const row of expiredRows) {
      if (row.r2_key) r2Keys.add(row.r2_key)
      try {
        const safeUser = sanitizeStorageSegment(row.user_id, 'userId')
        const safeArt = sanitizeStorageSegment(row.id, 'artifactId')
        previewPrefixes.push(`previews/${safeUser}/${safeArt}/`)
      } catch {
        // ignore malformed legacy ids
      }
      const vers = await this.db.all<{ r2_key: string }>(
        `SELECT r2_key FROM {artifact_versions} WHERE artifact_id = ?`,
        row.id,
      )
      for (const v of vers) {
        if (v.r2_key) r2Keys.add(v.r2_key)
      }
      statements.push({
        sql: `UPDATE {artifacts} SET status = 'expired', updated_at = ? WHERE id = ?`,
        params: [now, row.id],
      })
      statements.push({
        sql: `DELETE FROM {artifact_versions} WHERE artifact_id = ?`,
        params: [row.id],
      })
    }

    await this.db.batch(statements)
    return {
      r2Keys: [...r2Keys],
      previewPrefixes,
      expiredCount: expiredRows.length,
    }
  }

  // ---------------------------------------------------------------- QQ 交付幂等账本

  async getDeliveryRecord(deliveryKey: string): Promise<ArtifactDeliveryRecord | null> {
    const row = await this.db.first<ArtifactDeliveryRow>(
      `SELECT * FROM {artifact_deliveries} WHERE delivery_key = ?`,
      deliveryKey,
    )
    if (!row) return null
    return {
      deliveryKey: row.delivery_key,
      artifactId: row.artifact_id,
      version: row.version,
      userId: row.user_id,
      targetId: row.target_id,
      scene: row.scene,
      runId: row.run_id,
      status: row.status as ArtifactDeliveryRecord['status'],
      ...(row.message_id ? { messageId: row.message_id } : {}),
      fileSize: row.file_size,
      durationMs: row.duration_ms,
      ...(row.error_message ? { errorMessage: row.error_message } : {}),
      createdAt: row.created_at,
    }
  }

  async saveDeliveryRecord(record: ArtifactDeliveryRecord): Promise<void> {
    await this.db.run(
      `INSERT INTO {artifact_deliveries} (
         delivery_key, artifact_id, version, user_id, target_id, scene, run_id,
         status, message_id, file_size, duration_ms, error_message, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(delivery_key) DO UPDATE SET
         status = excluded.status,
         message_id = excluded.message_id,
         duration_ms = excluded.duration_ms,
         error_message = excluded.error_message`,
      record.deliveryKey,
      record.artifactId,
      record.version,
      record.userId,
      record.targetId,
      record.scene,
      record.runId,
      record.status,
      record.messageId ?? null,
      record.fileSize,
      record.durationMs,
      record.errorMessage ?? null,
      record.createdAt,
    )
  }
}
