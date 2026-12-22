/**
 * Xiaoman Artifact Engine V1.0 — 二进制文件存储层 (`ArtifactStorage`)
 *
 * 优先使用 Cloudflare R2 (`ctx.r2`) 存储 DOCX / PDF / PPTX / XLSX、预览图片及临时文件；
 * 当本地开发或轻量环境未绑定 R2 时，对 ≤ 1.5 MB 的小文件安全回落至 D1 `{artifact_inline_blobs}`，
 * 超过内联阈值时返回清晰可读的「请绑定 R2 存储」错误，绝不静默丢数据。
 *
 * 安全性：
 * - 所有写入自动计算 SHA-256 校验和；
 * - 读取时可选校验期望 SHA-256，防止底层对象损坏或被篡改；
 * - 绝不暴露任何公开对象直链 URL（遵循开发纪律第 8 条）。
 */
import type { PluginDB, ScopedR2 } from '@qqbot/sdk'
import { base64ToUint8, computeSha256Hex, uint8ToBase64 } from './binary.js'
import { DEFAULT_MAX_ARTIFACT_BYTES, TEMP_ARTIFACT_RETENTION_MS } from './security.js'

/** 未绑定 R2 时允许内联写入 D1 的单文件上限（1.5 MB 原始字节） */
const INLINE_BLOB_LIMIT_BYTES = 1_536 * 1024

export interface StoredBinaryInfo {
  r2Key: string
  byteSize: number
  checksum: string
  backend: 'r2' | 'd1-inline'
}

export interface ArtifactStorageOptions {
  r2?: ScopedR2
  db?: PluginDB
  maxBytes?: number
}

export class ArtifactStorage {
  private readonly r2: ScopedR2 | undefined
  private readonly db: PluginDB | undefined
  private readonly maxBytes: number

  constructor(options: ArtifactStorageOptions) {
    this.r2 = options.r2
    this.db = options.db
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES
  }

  get hasR2Backend(): boolean {
    return this.r2 !== undefined
  }

  /**
   * 写入二进制内容至 R2（或本地内联回退），返回字节数与 SHA-256 校验和。
   */
  async putBinary(input: {
    r2Key: string
    bytes: Uint8Array
    contentType: string
    metadata?: Record<string, string>
  }): Promise<StoredBinaryInfo> {
    if (input.bytes.byteLength === 0) {
      throw new Error('禁止存储空的 0 字节文件')
    }
    if (input.bytes.byteLength > this.maxBytes) {
      throw new Error(
        `文件体积（${input.bytes.byteLength} 字节）超过存储上限（${this.maxBytes} 字节）`,
      )
    }

    const checksum = await computeSha256Hex(input.bytes)

    if (this.r2) {
      await this.r2.put(input.r2Key, input.bytes, {
        contentType: input.contentType,
        metadata: {
          checksum,
          ...(input.metadata ?? {}),
        },
      })
      return {
        r2Key: input.r2Key,
        byteSize: input.bytes.byteLength,
        checksum,
        backend: 'r2',
      }
    }

    if (!this.db) {
      throw new Error('当前环境既未绑定 Cloudflare R2 也无可用 D1 数据库，无法保存文件')
    }
    if (input.bytes.byteLength > INLINE_BLOB_LIMIT_BYTES) {
      throw new Error(
        `文件大小（${Math.round(input.bytes.byteLength / 1024)} KB）超过轻量模式上限（${Math.round(INLINE_BLOB_LIMIT_BYTES / 1024)} KB），请为机器人绑定 Cloudflare R2 存储桶`,
      )
    }

    const encoded = uint8ToBase64(input.bytes)
    await this.db.run(
      `INSERT INTO {artifact_inline_blobs} (r2_key, data_base64, content_type, byte_size, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(r2_key) DO UPDATE SET
         data_base64 = excluded.data_base64,
         content_type = excluded.content_type,
         byte_size = excluded.byte_size,
         created_at = excluded.created_at`,
      input.r2Key,
      encoded,
      input.contentType,
      input.bytes.byteLength,
      Date.now(),
    )
    return {
      r2Key: input.r2Key,
      byteSize: input.bytes.byteLength,
      checksum,
      backend: 'd1-inline',
    }
  }

  /**
   * 读取二进制对象，并在提供 `expectedChecksum` 时强制验证完整性。
   */
  async getBinary(r2Key: string, expectedChecksum?: string): Promise<Uint8Array | null> {
    let bytes: Uint8Array | null = null

    if (this.r2) {
      const buffer = await this.r2.get(r2Key)
      if (buffer) {
        bytes = new Uint8Array(buffer)
      }
    }

    if (!bytes && this.db) {
      const row = await this.db
        .first<{ data_base64: string }>(
          `SELECT data_base64 FROM {artifact_inline_blobs} WHERE r2_key = ?`,
          r2Key,
        )
        .catch(() => null)
      if (row) {
        bytes = base64ToUint8(row.data_base64)
      }
    }

    if (!bytes) return null

    if (expectedChecksum) {
      const actual = await computeSha256Hex(bytes)
      if (actual !== expectedChecksum) {
        throw new Error(
          `文件完整性校验失败（key=${r2Key}）：期望 SHA-256 ${expectedChecksum}，实际 ${actual}`,
        )
      }
    }

    return bytes
  }

  /** 检查对象是否存在 */
  async exists(r2Key: string): Promise<boolean> {
    if (this.r2) {
      const meta = await this.r2.head(r2Key)
      if (meta) return true
    }
    if (this.db) {
      const row = await this.db
        .first<{ r2_key: string }>(
          `SELECT r2_key FROM {artifact_inline_blobs} WHERE r2_key = ?`,
          r2Key,
        )
        .catch(() => null)
      return row !== null
    }
    return false
  }

  /** 删除单个或批量二进制对象（用于文件删除、孤儿补偿回滚与临时文件清理） */
  async deleteBinary(r2KeyOrKeys: string | readonly string[]): Promise<void> {
    const keys = (Array.isArray(r2KeyOrKeys) ? r2KeyOrKeys : [r2KeyOrKeys]).filter(Boolean)
    if (keys.length === 0) return

    if (this.r2) {
      await this.r2.delete([...keys]).catch(() => undefined)
    }

    if (this.db) {
      const statements = keys.map((k) => ({
        sql: `DELETE FROM {artifact_inline_blobs} WHERE r2_key = ?`,
        params: [k],
      }))
      await this.db.batch(statements).catch(() => undefined)
    }
  }

  /** 清理超过保留期（默认 24 小时）的 `temp/` 临时文件与 `intermediate/` 转换中间文件 */
  async cleanupTempObjects(
    olderThanMs = TEMP_ARTIFACT_RETENTION_MS,
    now = Date.now(),
  ): Promise<number> {
    const cutoff = now - olderThanMs
    let removed = 0

    if (this.r2) {
      for (const prefix of ['temp/', 'intermediate/'] as const) {
        const objs = await this.r2.list(prefix, { limit: 200 }).catch(() => [])
        const expiredKeys = objs
          .filter((o) => o.uploadedAt.getTime() <= cutoff)
          .map((o) => o.key)
        if (expiredKeys.length > 0) {
          await this.r2.delete(expiredKeys).catch(() => undefined)
          removed += expiredKeys.length
        }
      }
    }

    if (this.db) {
      const res = await this.db
        .run(
          `DELETE FROM {artifact_inline_blobs}
           WHERE (r2_key LIKE 'temp/%' OR r2_key LIKE 'intermediate/%') AND created_at <= ?`,
          cutoff,
        )
        .catch(() => ({ changes: 0 }))
      removed += res.changes
    }

    return removed
  }

  /** 按前缀清理某个过期文件的所有预览图对象（如 `previews/{userId}/{artifactId}/`） */
  async deleteByPrefix(prefix: string): Promise<number> {
    let removed = 0
    if (this.r2) {
      const objs = await this.r2.list(prefix, { limit: 200 }).catch(() => [])
      if (objs.length > 0) {
        await this.r2.delete(objs.map((o) => o.key)).catch(() => undefined)
        removed += objs.length
      }
    }
    if (this.db) {
      const escaped = prefix.replace(/[%_\\]/g, (c) => `\\${c}`)
      const res = await this.db
        .run(
          `DELETE FROM {artifact_inline_blobs} WHERE r2_key LIKE ? ESCAPE '\\'`,
          `${escaped}%`,
        )
        .catch(() => ({ changes: 0 }))
      removed += res.changes
    }
    return removed
  }
}
