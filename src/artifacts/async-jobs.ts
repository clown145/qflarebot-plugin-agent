import type { PluginDB } from '@qqbot/sdk'
import type { ArtifactFormat, ArtifactCreateSpecByFormat } from './types.js'

export interface ArtifactAsyncJobInput {
  userId: string
  conversationId: string
  scene: string
  targetId: string
  runId: string
  filename?: string
  format: ArtifactFormat
  spec: ArtifactCreateSpecByFormat[ArtifactFormat]
  caption?: string
  deliver: boolean
}

export interface ArtifactAsyncJob {
  id: string
  user_id: string
  user_conversation: string
  scene: string
  target_id: string
  run_id: string
  format: ArtifactFormat
  filename: string | null
  spec_json: string
  caption: string | null
  deliver: number
  status: 'pending' | 'processing' | 'succeeded' | 'failed'
  attempts: number
  artifact_id: string | null
  error_message: string | null
  created_at: number
  updated_at: number
  next_attempt_at: number
  lease_until: number | null
}

const MAX_SPEC_BYTES = 512 * 1024
const MAX_ATTEMPTS = 3
const LEASE_MS = 2 * 60_000

export async function enqueueArtifactJob(db: PluginDB, input: ArtifactAsyncJobInput): Promise<string> {
  const specJson = JSON.stringify(input.spec)
  if (new TextEncoder().encode(specJson).byteLength > MAX_SPEC_BYTES) {
    throw new Error('文件任务规格超过 512 KB，请减少正文或拆分文档')
  }
  const id = `afj_${crypto.randomUUID()}`
  const now = Date.now()
  await db.run(
    `INSERT INTO {artifact_async_jobs}
      (id,user_id,user_conversation,scene,target_id,run_id,format,filename,spec_json,caption,deliver,status,attempts,artifact_id,error_message,created_at,updated_at,next_attempt_at,lease_until)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',0,NULL,NULL,?,?,?,NULL)`,
    id, input.userId, input.conversationId, input.scene, input.targetId, input.runId,
    input.format, input.filename ?? null, specJson, input.caption ?? null, input.deliver ? 1 : 0, now, now, now,
  )
  return id
}

export async function claimArtifactJob(db: PluginDB, now = Date.now()): Promise<ArtifactAsyncJob | null> {
  // A worker may crash on its final allowed attempt. Once that lease expires,
  // terminalize the row instead of leaving it stuck in "processing" forever.
  await db.run(
    `UPDATE {artifact_async_jobs}
     SET status='failed', lease_until=NULL, error_message=COALESCE(error_message, ?), updated_at=?
     WHERE status='processing' AND attempts >= ? AND lease_until IS NOT NULL AND lease_until <= ?`,
    '任务在最后一次尝试期间中断，租约到期后停止重试', now, MAX_ATTEMPTS, now,
  )

  const candidate = await db.first<ArtifactAsyncJob>(
    `SELECT * FROM {artifact_async_jobs}
     WHERE attempts < ? AND (
       (status = 'pending' AND next_attempt_at <= ?) OR
       (status = 'processing' AND lease_until IS NOT NULL AND lease_until <= ?)
     )
     ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    MAX_ATTEMPTS, now, now,
  )
  if (!candidate) return null
  const claimed = await db.run(
    `UPDATE {artifact_async_jobs}
     SET status='processing', attempts=attempts+1, lease_until=?, updated_at=?
     WHERE id=? AND attempts < ? AND (
       (status='pending' AND next_attempt_at <= ?) OR
       (status='processing' AND lease_until IS NOT NULL AND lease_until <= ?)
     )`,
    now + LEASE_MS, now, candidate.id, MAX_ATTEMPTS, now, now,
  )
  if (claimed.changes !== 1) return null
  return { ...candidate, status: 'processing', attempts: candidate.attempts + 1, lease_until: now + LEASE_MS }
}

export async function setArtifactJobArtifact(db: PluginDB, id: string, artifactId: string): Promise<void> {
  await db.run(
    `UPDATE {artifact_async_jobs} SET artifact_id=?, updated_at=? WHERE id=? AND status='processing'`,
    artifactId, Date.now(), id,
  )
}

export async function completeArtifactJob(db: PluginDB, id: string): Promise<void> {
  const now = Date.now()
  await db.run(
    `UPDATE {artifact_async_jobs} SET status='succeeded', lease_until=NULL, error_message=NULL, updated_at=? WHERE id=? AND status='processing'`,
    now, id,
  )
}

export async function failArtifactJob(db: PluginDB, job: ArtifactAsyncJob, message: string): Promise<void> {
  const now = Date.now()
  const retry = job.attempts < MAX_ATTEMPTS
  await db.run(
    `UPDATE {artifact_async_jobs}
     SET status=?, error_message=?, next_attempt_at=?, lease_until=NULL, updated_at=?
     WHERE id=? AND status='processing'`,
    retry ? 'pending' : 'failed',
    message.slice(0, 1000),
    now + Math.min(60_000, job.attempts * 10_000),
    now,
    job.id,
  )
}

export function parseArtifactJobSpec(job: ArtifactAsyncJob): ArtifactCreateSpecByFormat[ArtifactFormat] {
  return JSON.parse(job.spec_json) as ArtifactCreateSpecByFormat[ArtifactFormat]
}
