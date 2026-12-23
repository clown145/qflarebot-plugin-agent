/**
 * Xiaoman Artifact Engine V1.0 — 可回滚数据库迁移管理器
 *
 * 严格遵循开发纪律第 5 条：「新增数据库迁移必须可回滚」。
 * - `applyArtifactMigrations(db)`：幂等创建 Artifact Engine 与 Skills Engine 扩展表并登记 `{migrations}`；
 * - `rollbackArtifactMigrations(db)`：按依赖逆序安全回滚本阶段新增表与迁移记录，完全不影响原有 Agent / Memory / MCP 表。
 */
import type { PluginDB } from '@qqbot/sdk'

export const ARTIFACT_MIGRATION_ID = '20261222_xiaoman_artifact_and_skills_v1'

export const ARTIFACT_UP_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS {skill_meta} (
     id TEXT PRIMARY KEY,
     logical_path TEXT NOT NULL DEFAULT '',
     category TEXT NOT NULL DEFAULT 'general',
     scenarios_json TEXT NOT NULL DEFAULT '[]',
     triggers_json TEXT NOT NULL DEFAULT '[]',
     formats_json TEXT NOT NULL DEFAULT '[]',
     permissions_json TEXT NOT NULL DEFAULT '["read"]',
     tags_json TEXT NOT NULL DEFAULT '[]',
     source_kind TEXT NOT NULL DEFAULT 'custom',
     source_uri TEXT,
     license TEXT,
     version TEXT NOT NULL DEFAULT '1.0.0',
     author TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     audit_status TEXT NOT NULL DEFAULT 'approved',
     audit_notes TEXT,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS {skill_resources} (
     skill_id TEXT NOT NULL,
     path TEXT NOT NULL,
     kind TEXT NOT NULL,
     mime_type TEXT NOT NULL DEFAULT 'text/markdown',
     content TEXT NOT NULL,
     byte_size INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (skill_id, path)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS {artifacts} (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     conversation_id TEXT NOT NULL,
     filename TEXT NOT NULL,
     format TEXT NOT NULL,
     mime_type TEXT NOT NULL,
     r2_key TEXT NOT NULL,
     file_size INTEGER NOT NULL,
     checksum TEXT NOT NULL,
     current_version INTEGER NOT NULL DEFAULT 1,
     status TEXT NOT NULL DEFAULT 'ready',
     expires_at INTEGER,
     metadata_json TEXT NOT NULL DEFAULT '{}',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifacts_user_idx} ON {artifacts}(user_id, status, updated_at)`,
  `CREATE INDEX IF NOT EXISTS {artifacts_conv_idx} ON {artifacts}(conversation_id, status, updated_at)`,
  `CREATE TABLE IF NOT EXISTS {artifact_versions} (
     id TEXT PRIMARY KEY,
     artifact_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     r2_key TEXT NOT NULL,
     file_size INTEGER NOT NULL,
     checksum TEXT NOT NULL,
     change_summary TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifact_versions_art_idx} ON {artifact_versions}(artifact_id, version)`,
  `CREATE TABLE IF NOT EXISTS {artifact_jobs} (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     conversation_id TEXT NOT NULL DEFAULT '',
     artifact_id TEXT,
     operation TEXT NOT NULL,
     status TEXT NOT NULL,
     duration_ms INTEGER NOT NULL DEFAULT 0,
     metrics_json TEXT NOT NULL DEFAULT '{}',
     error_message TEXT,
     started_at INTEGER NOT NULL,
     completed_at INTEGER
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifact_jobs_user_idx} ON {artifact_jobs}(user_id, started_at)`,
  `CREATE TABLE IF NOT EXISTS {artifact_deliveries} (
     delivery_key TEXT PRIMARY KEY,
     artifact_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     user_id TEXT NOT NULL,
     target_id TEXT NOT NULL,
     scene TEXT NOT NULL,
     run_id TEXT NOT NULL,
     status TEXT NOT NULL,
     message_id TEXT,
     file_size INTEGER NOT NULL DEFAULT 0,
     duration_ms INTEGER NOT NULL DEFAULT 0,
     error_message TEXT,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifact_deliveries_time_idx} ON {artifact_deliveries}(created_at)`,
  `CREATE TABLE IF NOT EXISTS {artifact_inline_blobs} (
     r2_key TEXT PRIMARY KEY,
     data_base64 TEXT NOT NULL,
     content_type TEXT NOT NULL,
     byte_size INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
]

export const ARTIFACT_DOWN_STATEMENTS: readonly string[] = [
  `DROP INDEX IF EXISTS {artifact_deliveries_time_idx}`,
  `DROP TABLE IF EXISTS {artifact_deliveries}`,
  `DROP TABLE IF EXISTS {artifact_inline_blobs}`,
  `DROP INDEX IF EXISTS {artifact_jobs_user_idx}`,
  `DROP TABLE IF EXISTS {artifact_jobs}`,
  `DROP INDEX IF EXISTS {artifact_versions_art_idx}`,
  `DROP TABLE IF EXISTS {artifact_versions}`,
  `DROP INDEX IF EXISTS {artifacts_conv_idx}`,
  `DROP INDEX IF EXISTS {artifacts_user_idx}`,
  `DROP TABLE IF EXISTS {artifacts}`,
  `DROP TABLE IF EXISTS {skill_resources}`,
  `DROP TABLE IF EXISTS {skill_meta}`,
]

export async function applyArtifactMigrations(db: PluginDB): Promise<{ applied: boolean }> {
  await db.exec(`CREATE TABLE IF NOT EXISTS {migrations} (id TEXT PRIMARY KEY) WITHOUT ROWID`)
  for (const sql of ARTIFACT_UP_STATEMENTS) {
    await db.exec(sql)
  }
  const existing = await db.first<{ id: string }>(
    `SELECT id FROM {migrations} WHERE id = ?`,
    ARTIFACT_MIGRATION_ID,
  )
  if (!existing) {
    await db.run(`INSERT INTO {migrations} (id) VALUES (?)`, ARTIFACT_MIGRATION_ID)
    return { applied: true }
  }
  return { applied: false }
}

export async function rollbackArtifactMigrations(db: PluginDB): Promise<{ rolledBack: boolean }> {
  for (const sql of ARTIFACT_DOWN_STATEMENTS) {
    await db.exec(sql)
  }
  const res = await db
    .run(`DELETE FROM {migrations} WHERE id = ?`, ARTIFACT_MIGRATION_ID)
    .catch(() => ({ changes: 0 }))
  return { rolledBack: res.changes > 0 }
}
