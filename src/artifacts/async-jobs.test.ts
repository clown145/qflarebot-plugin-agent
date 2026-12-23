import { afterEach, describe, expect, it } from 'vitest'
import { createTestDb } from '../store/sqlite-test-db.js'
import {
  claimArtifactJob,
  completeArtifactJob,
  enqueueArtifactJob,
  failArtifactJob,
  setArtifactJobArtifact,
} from './async-jobs.js'

const databases: ReturnType<typeof createTestDb>[] = []
function db() {
  const created = createTestDb()
  databases.push(created)
  return created.db
}
afterEach(() => {
  for (const item of databases.splice(0)) item.close()
})

describe('artifact async job queue', () => {
  it('persists a task and claims it exactly once', async () => {
    const database = db()
    const id = await enqueueArtifactJob(database, {
      userId: 'user-1',
      conversationId: 'c2c:user-1',
      scene: 'c2c',
      targetId: 'user-1',
      runId: 'run-1',
      format: 'docx',
      deliver: true,
      filename: 'speaking-test.docx',
      spec: { title: 'Speaking test', blocks: [{ type: 'paragraph', text: 'Hello' }] },
    })

    const claimed = await claimArtifactJob(database)
    expect(claimed?.id).toBe(id)
    expect(claimed?.status).toBe('processing')
    expect(claimed?.attempts).toBe(1)
    expect(await claimArtifactJob(database)).toBeNull()
  })

  it('stores artifact id before delivery and completes the task', async () => {
    const database = db()
    const id = await enqueueArtifactJob(database, {
      userId: 'user-2',
      conversationId: 'group:1',
      scene: 'group',
      targetId: 'group-1',
      runId: 'run-2',
      format: 'docx',
      deliver: true,
      spec: { title: 'Queued', blocks: [{ type: 'paragraph', text: 'Persisted' }] },
    })
    const claimed = await claimArtifactJob(database)
    expect(claimed?.id).toBe(id)
    await setArtifactJobArtifact(database, id, 'art_persisted')
    await completeArtifactJob(database, id)
    const row = await database.first<{ status: string; artifact_id: string; lease_until: number | null }>(
      'SELECT status, artifact_id, lease_until FROM {artifact_async_jobs} WHERE id=?',
      id,
    )
    expect(row).toEqual({ status: 'succeeded', artifact_id: 'art_persisted', lease_until: null })
  })

  it('reclaims an expired worker lease after an interrupted attempt', async () => {
    const database = db()
    await enqueueArtifactJob(database, {
      userId: 'user-4',
      conversationId: 'c2c:user-4',
      scene: 'c2c',
      targetId: 'user-4',
      runId: 'run-4',
      format: 'docx',
      deliver: true,
      spec: { title: 'Lease recovery', blocks: [{ type: 'paragraph', text: 'Resume safely' }] },
    })
    const now = Date.now()
    const first = await claimArtifactJob(database, now)
    expect(first?.attempts).toBe(1)
    const recovered = await claimArtifactJob(database, now + 120_001)
    expect(recovered?.id).toBe(first?.id)
    expect(recovered?.attempts).toBe(2)
  })

  it('marks an expired lease on the final attempt as failed', async () => {
    const database = db()
    const id = await enqueueArtifactJob(database, {
      userId: 'user-5',
      conversationId: 'c2c:user-5',
      scene: 'c2c',
      targetId: 'user-5',
      runId: 'run-5',
      format: 'docx',
      deliver: true,
      spec: { title: 'Final lease', blocks: [{ type: 'paragraph', text: 'Do not remain stuck' }] },
    })

    const start = Date.now()
    const first = await claimArtifactJob(database, start)
    if (!first) throw new Error('expected first claim')
    await failArtifactJob(database, first, 'attempt one failed')

    const second = await claimArtifactJob(database, Date.now() + 10_001)
    if (!second) throw new Error('expected second claim')
    await failArtifactJob(database, second, 'attempt two failed')

    const third = await claimArtifactJob(database, Date.now() + 20_001)
    if (!third) throw new Error('expected third claim')
    expect(third.attempts).toBe(3)

    // Simulate Worker termination: no failArtifactJob call, only lease expiry.
    expect(await claimArtifactJob(database, Date.now() + 150_001)).toBeNull()
    const row = await database.first<{ status: string; attempts: number; lease_until: number | null; error_message: string }>(
      'SELECT status, attempts, lease_until, error_message FROM {artifact_async_jobs} WHERE id=?',
      id,
    )
    expect(row?.status).toBe('failed')
    expect(row?.attempts).toBe(3)
    expect(row?.lease_until).toBeNull()
    expect(row?.error_message).toBe('attempt two failed')
  })

  it('requeues retryable failures and preserves attempt count', async () => {
    const database = db()
    await enqueueArtifactJob(database, {
      userId: 'user-3',
      conversationId: 'c2c:user-3',
      scene: 'c2c',
      targetId: 'user-3',
      runId: 'run-3',
      format: 'docx',
      deliver: false,
      spec: { title: 'Retry', blocks: [{ type: 'paragraph', text: 'Retry me' }] },
    })
    const claimed = await claimArtifactJob(database)
    if (!claimed) throw new Error('expected queued job')
    await failArtifactJob(database, claimed, 'temporary delivery outage')
    const row = await database.first<{ status: string; attempts: number; error_message: string }>(
      'SELECT status, attempts, error_message FROM {artifact_async_jobs} WHERE id=?',
      claimed.id,
    )
    expect(row?.status).toBe('pending')
    expect(row?.attempts).toBe(1)
    expect(row?.error_message).toBe('temporary delivery outage')
  })
})
