/**
 * Xiaoman Artifact Engine V1.0 — 核心编排服务 (`ArtifactService`)
 *
 * 统一调度四大文件格式的：
 * - 创建（`create`）：生成 → 质量检查 → 受控自动修复闭环 → R2 持久化 → D1 原子提交（带失败补偿回滚）
 * - 读取（`read` / `readBinary`）：支持按 `artifactId`（可指定历史 `version`）读取，或读取用户上传附件字节（含三合一魔数安全校验）
 * - 编辑（`edit`）：权限核验 → 读取当前字节 → Provider 编辑 → 质检与修复 → 生成不可变新版本 `v+1`
 * - 转换（`convert`）：DOCX / PPTX / XLSX / HTML → PDF 转换、质检并落库新文件
 * - 质检与预览（`validate` / `preview`）
 * - 版本管理、任务记录查询、权限删除与过期生命周期回收（`list` / `get` / `listVersions` / `getJob` / `delete` / `pruneExpired`）
 */
import { utf8Decode } from './binary.js'
import { ArtifactConverter, type ArtifactConverterConfig } from './converter.js'
import { ArtifactMetadataStore } from './metadata-store.js'
import { ArtifactPreview, type ArtifactPreviewConfig } from './preview.js'
import type { ArtifactRegistry } from './registry.js'
import {
  FORMAL_ARTIFACT_RETENTION_MS,
  TEMP_ARTIFACT_RETENTION_MS,
  buildArtifactR2Key,
  inspectUploadedFileSecurity,
  mimeTypeForFormat,
  sanitizeArtifactFilename,
} from './security.js'
import type { ArtifactStorage } from './storage.js'
import type {
  ArtifactActor,
  ArtifactCreateSpecByFormat,
  ArtifactEditSpecByFormat,
  ArtifactFormat,
  ArtifactJobRecord,
  ArtifactMetrics,
  ArtifactReadResult,
  ArtifactRecord,
  ArtifactVersionRecord,
  PreviewResult,
  ReadableSourceFormat,
  ValidationResult,
} from './types.js'

/** 独立校验器契约（Phase 5 注入深度 `ArtifactValidator`；未注入时回退调用各 Provider 自带 `validate`） */
export interface ArtifactValidatorLike {
  validate(input: {
    format: ArtifactFormat
    bytes: Uint8Array
    filename?: string
    renderedPdfBytes?: Uint8Array
  }): Promise<ValidationResult>

  validateAndRepair?(input: {
    format: ArtifactFormat
    bytes: Uint8Array
    filename: string
    maxAttempts?: number
  }): Promise<{
    bytes: Uint8Array
    validation: ValidationResult
    repaired: boolean
    attempts: number
  }>
}

export interface ArtifactServiceOptions {
  registry: ArtifactRegistry
  storage: ArtifactStorage
  metadataStore: ArtifactMetadataStore
  converter?: ArtifactConverter
  preview?: ArtifactPreview
  validator?: ArtifactValidatorLike
  converterConfig?: ArtifactConverterConfig
  previewConfig?: ArtifactPreviewConfig
  /** 自动修复最大尝试次数（默认 2，严格防止无限循环） */
  maxRepairAttempts?: number
  /** 正式交付文件保留有效期（毫秒；默认 7 天，自文件创建时间起算） */
  defaultTtlMs?: number
  /** 临时文件及转换中间文件保留有效期（毫秒；默认 24 小时） */
  tempRetentionMs?: number
}

export interface ManagedArtifactOutcome {
  artifact: ArtifactRecord
  version: ArtifactVersionRecord
  validation: ValidationResult
  jobId: string
  repaired: boolean
  repairAttempts: number
  warnings: string[]
  metrics: ArtifactMetrics
}

export class ArtifactService {
  readonly registry: ArtifactRegistry
  readonly storage: ArtifactStorage
  readonly metadataStore: ArtifactMetadataStore
  readonly converter: ArtifactConverter
  readonly previewer: ArtifactPreview
  private validator: ArtifactValidatorLike | undefined
  private readonly maxRepairAttempts: number
  private readonly defaultTtlMs: number
  private readonly tempRetentionMs: number

  constructor(options: ArtifactServiceOptions) {
    this.registry = options.registry
    this.storage = options.storage
    this.metadataStore = options.metadataStore
    this.converter =
      options.converter ?? new ArtifactConverter(options.registry, options.converterConfig)
    this.previewer =
      options.preview ??
      new ArtifactPreview(
        options.registry,
        this.converter,
        options.storage,
        options.previewConfig,
      )
    this.validator = options.validator
    this.maxRepairAttempts = Math.max(0, Math.min(5, options.maxRepairAttempts ?? 2))
    this.defaultTtlMs = options.defaultTtlMs ?? FORMAL_ARTIFACT_RETENTION_MS
    this.tempRetentionMs = options.tempRetentionMs ?? TEMP_ARTIFACT_RETENTION_MS
  }

  setValidator(validator: ArtifactValidatorLike): void {
    this.validator = validator
  }

  /**
   * 创建新文档：Generate → Validate → Bounded Auto-Repair → Store R2 → Commit D1 (带失败补偿回滚)
   */
  async create<F extends ArtifactFormat>(
    actor: ArtifactActor,
    input: {
      format: F
      filename?: string
      spec: ArtifactCreateSpecByFormat[F]
      ttlMs?: number
    },
  ): Promise<ManagedArtifactOutcome> {
    const startedAt = Date.now()
    const provider = this.registry.require(input.format)
    const safeFilename = sanitizeArtifactFilename(input.filename, input.format)
    const artifactId = `art_${crypto.randomUUID()}`

    const job = await this.metadataStore.startJob({
      userId: actor.userId,
      conversationId: actor.conversationId,
      artifactId,
      operation: 'create',
    })

    try {
      const genStart = Date.now()
      const created = await provider.create({
        format: input.format,
        filename: safeFilename,
        spec: input.spec,
      })
      const generateMs = Date.now() - genStart

      const qaOutcome = await this.runValidateAndRepairLoop(
        input.format,
        created.bytes,
        safeFilename,
      )

      if (!qaOutcome.validation.valid) {
        const errReasons = qaOutcome.validation.issues
          .filter((i) => i.severity === 'error')
          .map((i) => `[${i.code}] ${i.message}`)
          .join('；')
        throw new Error(`文件生成未通过质量检查（已尝试修复 ${qaOutcome.attempts} 次）：${errReasons}`)
      }

      const r2Key = buildArtifactR2Key({
        userId: actor.userId,
        artifactId,
        version: 1,
        filename: safeFilename,
        format: input.format,
      })

      const storeStart = Date.now()
      const stored = await this.storage.putBinary({
        r2Key,
        bytes: qaOutcome.bytes,
        contentType: mimeTypeForFormat(input.format),
        metadata: {
          artifactId,
          userId: actor.userId,
          format: input.format,
          version: '1',
        },
      })
      const storageMs = Date.now() - storeStart

      const totalMs = Date.now() - startedAt
      const metrics: ArtifactMetrics = {
        generateMs,
        validateMs: qaOutcome.validateMs,
        repairMs: qaOutcome.repairMs,
        storageMs,
        totalMs,
        fileSize: stored.byteSize,
        repairAttempts: qaOutcome.attempts,
      }

      const createdAt = Date.now()
      const ttl = input.ttlMs && input.ttlMs > 0 ? input.ttlMs : this.defaultTtlMs
      const expiresAt = createdAt + ttl

      // D1 提交若失败，立即补偿删除已上传的 R2 对象，防止留下孤儿文件
      try {
        const committed = await this.metadataStore.commitCreatedArtifact({
          id: artifactId,
          userId: actor.userId,
          conversationId: actor.conversationId,
          filename: safeFilename,
          format: input.format,
          mimeType: mimeTypeForFormat(input.format),
          r2Key,
          fileSize: stored.byteSize,
          checksum: stored.checksum,
          createdAt,
          expiresAt,
          metadata: {
            ...(created.metadata ?? {}),
            ...(created.pageCount !== undefined ? { pageCount: created.pageCount } : {}),
            ...(created.sheetCount !== undefined ? { sheetCount: created.sheetCount } : {}),
            ...(created.slideCount !== undefined ? { slideCount: created.slideCount } : {}),
            validationScore: qaOutcome.validation.score,
            repaired: qaOutcome.repaired,
          },
          changeSummary: '初始创建 v1',
          jobId: job.id,
          jobStartedAt: job.startedAt,
          metrics,
        })

        return {
          artifact: committed.artifact,
          version: committed.version,
          validation: qaOutcome.validation,
          jobId: job.id,
          repaired: qaOutcome.repaired,
          repairAttempts: qaOutcome.attempts,
          warnings: [
            ...(created.warnings ?? []),
            ...qaOutcome.validation.issues
              .filter((i) => i.severity === 'warning')
              .map((i) => i.message),
          ],
          metrics,
        }
      } catch (dbError) {
        await this.storage.deleteBinary(r2Key)
        throw dbError
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      await this.metadataStore
        .failJob(job.id, msg, job.startedAt, { totalMs: Date.now() - startedAt })
        .catch(() => undefined)
      throw error
    }
  }

  /**
   * 读取已有受管文件（按 `artifactId` + 可选 `version`，强制校验 `user_id` 权限与 SHA-256 完整性）。
   */
  async readStored(
    actor: ArtifactActor,
    artifactId: string,
    version?: number,
  ): Promise<{ artifact: ArtifactRecord; version: number; result: ArtifactReadResult }> {
    const artifact = await this.metadataStore.requireOwnedArtifact(
      artifactId,
      actor.userId,
      actor.isBotAdmin,
    )
    let r2Key = artifact.r2Key
    let checksum = artifact.checksum
    let targetVersion = artifact.currentVersion

    if (version !== undefined && version !== artifact.currentVersion) {
      const verRecord = await this.metadataStore.getVersion(
        artifactId,
        version,
        actor.userId,
        actor.isBotAdmin,
      )
      if (!verRecord) {
        throw new Error(`文件 "${artifact.filename}" 不存在版本 v${version}`)
      }
      r2Key = verRecord.r2Key
      checksum = verRecord.checksum
      targetVersion = verRecord.version
    }

    const bytes = await this.storage.getBinary(r2Key, checksum)
    if (!bytes) {
      throw new Error(`文件 "${artifact.filename}" 的底层存储内容丢失（key=${r2Key}）`)
    }

    const provider = this.registry.require(artifact.format)
    const result = await provider.read({
      format: artifact.format,
      bytes,
      filename: artifact.filename,
    })

    return { artifact, version: targetVersion, result }
  }

  /**
   * 读取外部/用户上传的原始文件字节（执行 MIME + 扩展名 + 文件头魔数联合校验，支持四大格式及 txt/md/csv/json 资料提取）。
   */
  async readUploadedBytes(input: {
    bytes: Uint8Array
    filename?: string
    declaredMimeType?: string
    expectedFormat?: ReadableSourceFormat
  }): Promise<ArtifactReadResult | { format: ReadableSourceFormat; text: string }> {
    const check = inspectUploadedFileSecurity({
      bytes: input.bytes,
      ...(input.filename ? { filename: input.filename } : {}),
      ...(input.declaredMimeType ? { declaredMimeType: input.declaredMimeType } : {}),
      ...(input.expectedFormat ? { expectedFormat: input.expectedFormat } : {}),
    })
    if (!check.ok || !check.detectedFormat) {
      throw new Error(check.reason ?? '上传文件未通过安全格式校验')
    }

    const fmt = check.detectedFormat
    if (fmt === 'docx' || fmt === 'pdf' || fmt === 'pptx' || fmt === 'xlsx') {
      const provider = this.registry.require(fmt)
      return provider.read({
        format: fmt,
        bytes: input.bytes,
        ...(input.filename ? { filename: input.filename } : {}),
      })
    }

    // 纯文本/CSV/Markdown/JSON 辅助资料提取
    const text = utf8Decode(input.bytes).trim()
    return { format: fmt, text }
  }

  /**
   * 编辑已有文件并生成新版本 `v+1`（原版本保留在 `artifact_versions`，支持完整追溯）。
   */
  async edit<F extends ArtifactFormat>(
    actor: ArtifactActor,
    input: {
      artifactId: string
      format?: F
      edit: ArtifactEditSpecByFormat[F]
      changeSummary?: string
    },
  ): Promise<ManagedArtifactOutcome> {
    const startedAt = Date.now()
    const existing = await this.metadataStore.requireOwnedArtifact(
      input.artifactId,
      actor.userId,
      actor.isBotAdmin,
    )
    if (input.format && existing.format !== input.format) {
      throw new Error(
        `文件实际格式为 ${existing.format}，与请求的编辑格式 ${input.format} 不一致`,
      )
    }
    const format = existing.format as F
    const provider = this.registry.require(format)

    const job = await this.metadataStore.startJob({
      userId: actor.userId,
      conversationId: actor.conversationId,
      artifactId: existing.id,
      operation: 'edit',
    })

    try {
      const sourceBytes = await this.storage.getBinary(existing.r2Key, existing.checksum)
      if (!sourceBytes) {
        throw new Error(`无法读取原文件内容（key=${existing.r2Key}）`)
      }

      const editStart = Date.now()
      const edited = await provider.edit({
        format,
        bytes: sourceBytes,
        filename: existing.filename,
        edit: input.edit,
      })
      const generateMs = Date.now() - editStart

      const qaOutcome = await this.runValidateAndRepairLoop(
        format,
        edited.bytes,
        existing.filename,
      )
      if (!qaOutcome.validation.valid) {
        const errReasons = qaOutcome.validation.issues
          .filter((i) => i.severity === 'error')
          .map((i) => `[${i.code}] ${i.message}`)
          .join('；')
        throw new Error(`文件编辑后未通过质量检查：${errReasons}`)
      }

      const nextVersion = existing.currentVersion + 1
      const r2Key = buildArtifactR2Key({
        userId: existing.userId,
        artifactId: existing.id,
        version: nextVersion,
        filename: existing.filename,
        format,
      })

      const storeStart = Date.now()
      const stored = await this.storage.putBinary({
        r2Key,
        bytes: qaOutcome.bytes,
        contentType: existing.mimeType,
        metadata: {
          artifactId: existing.id,
          userId: existing.userId,
          format,
          version: String(nextVersion),
        },
      })
      const storageMs = Date.now() - storeStart

      const metrics: ArtifactMetrics = {
        generateMs,
        validateMs: qaOutcome.validateMs,
        repairMs: qaOutcome.repairMs,
        storageMs,
        totalMs: Date.now() - startedAt,
        fileSize: stored.byteSize,
        repairAttempts: qaOutcome.attempts,
      }

      try {
        const committed = await this.metadataStore.commitNewVersion({
          artifactId: existing.id,
          actorUserId: actor.userId,
          isBotAdmin: actor.isBotAdmin,
          version: nextVersion,
          r2Key,
          fileSize: stored.byteSize,
          checksum: stored.checksum,
          metadata: {
            ...(edited.metadata ?? {}),
            ...(edited.pageCount !== undefined ? { pageCount: edited.pageCount } : {}),
            ...(edited.sheetCount !== undefined ? { sheetCount: edited.sheetCount } : {}),
            ...(edited.slideCount !== undefined ? { slideCount: edited.slideCount } : {}),
            validationScore: qaOutcome.validation.score,
          },
          changeSummary: input.changeSummary ?? `编辑生成 v${nextVersion}`,
          jobId: job.id,
          jobStartedAt: job.startedAt,
          metrics,
        })

        return {
          artifact: committed.artifact,
          version: committed.version,
          validation: qaOutcome.validation,
          jobId: job.id,
          repaired: qaOutcome.repaired,
          repairAttempts: qaOutcome.attempts,
          warnings: [
            ...(edited.warnings ?? []),
            ...qaOutcome.validation.issues
              .filter((i) => i.severity === 'warning')
              .map((i) => i.message),
          ],
          metrics,
        }
      } catch (dbError) {
        await this.storage.deleteBinary(r2Key)
        throw dbError
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      await this.metadataStore
        .failJob(job.id, msg, job.startedAt, { totalMs: Date.now() - startedAt })
        .catch(() => undefined)
      throw error
    }
  }

  /**
   * 转换已有文件为 PDF（如 Word 转 PDF、PPT 转 PDF、Excel 转 PDF），执行 PDF 质量检查并落库保存。
   */
  async convert(
    actor: ArtifactActor,
    input: {
      artifactId: string
      targetFormat: 'pdf'
      targetFilename?: string
    },
  ): Promise<ManagedArtifactOutcome & { convertedVia: string }> {
    const startedAt = Date.now()
    const source = await this.metadataStore.requireOwnedArtifact(
      input.artifactId,
      actor.userId,
      actor.isBotAdmin,
    )
    const targetArtifactId = `art_${crypto.randomUUID()}`

    const job = await this.metadataStore.startJob({
      userId: actor.userId,
      conversationId: actor.conversationId,
      artifactId: targetArtifactId,
      operation: 'convert',
    })

    try {
      const sourceBytes = await this.storage.getBinary(source.r2Key, source.checksum)
      if (!sourceBytes) {
        throw new Error(`源文件内容丢失（id=${source.id}）`)
      }

      const convStart = Date.now()
      const converted = await this.converter.convert({
        sourceFormat: source.format,
        targetFormat: input.targetFormat,
        bytes: sourceBytes,
        sourceFilename: source.filename,
        ...(input.targetFilename ? { targetFilename: input.targetFilename } : {}),
      })
      const convertMs = Date.now() - convStart

      const qaOutcome = await this.runValidateAndRepairLoop(
        'pdf',
        converted.bytes,
        converted.filename,
      )
      if (!qaOutcome.validation.valid) {
        const errReasons = qaOutcome.validation.issues
          .filter((i) => i.severity === 'error')
          .map((i) => `[${i.code}] ${i.message}`)
          .join('；')
        throw new Error(`转换生成的 PDF 未通过质量检查：${errReasons}`)
      }

      const r2Key = buildArtifactR2Key({
        userId: actor.userId,
        artifactId: targetArtifactId,
        version: 1,
        filename: converted.filename,
        format: 'pdf',
      })

      const storeStart = Date.now()
      const stored = await this.storage.putBinary({
        r2Key,
        bytes: qaOutcome.bytes,
        contentType: 'application/pdf',
        metadata: {
          artifactId: targetArtifactId,
          sourceArtifactId: source.id,
          userId: actor.userId,
          format: 'pdf',
          version: '1',
        },
      })
      const storageMs = Date.now() - storeStart

      const metrics: ArtifactMetrics = {
        convertMs,
        validateMs: qaOutcome.validateMs,
        repairMs: qaOutcome.repairMs,
        storageMs,
        totalMs: Date.now() - startedAt,
        fileSize: stored.byteSize,
        repairAttempts: qaOutcome.attempts,
      }

      try {
        const createdAt = Date.now()
        const committed = await this.metadataStore.commitCreatedArtifact({
          id: targetArtifactId,
          userId: actor.userId,
          conversationId: actor.conversationId,
          filename: converted.filename,
          format: 'pdf',
          mimeType: 'application/pdf',
          r2Key,
          fileSize: stored.byteSize,
          checksum: stored.checksum,
          createdAt,
          expiresAt: createdAt + this.defaultTtlMs,
          metadata: {
            sourceArtifactId: source.id,
            sourceFormat: source.format,
            convertedVia: converted.convertedVia,
            validationScore: qaOutcome.validation.score,
          },
          changeSummary: `由 ${source.filename} (v${source.currentVersion}) 转换为 PDF`,
          jobId: job.id,
          jobStartedAt: job.startedAt,
          metrics,
        })

        return {
          artifact: committed.artifact,
          version: committed.version,
          validation: qaOutcome.validation,
          jobId: job.id,
          repaired: qaOutcome.repaired,
          repairAttempts: qaOutcome.attempts,
          warnings: [
            ...converted.warnings,
            ...qaOutcome.validation.issues
              .filter((i) => i.severity === 'warning')
              .map((i) => i.message),
          ],
          metrics,
          convertedVia: converted.convertedVia,
        }
      } catch (dbError) {
        await this.storage.deleteBinary(r2Key)
        throw dbError
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      await this.metadataStore
        .failJob(job.id, msg, job.startedAt, { totalMs: Date.now() - startedAt })
        .catch(() => undefined)
      throw error
    }
  }

  /** 对已保存文件执行独立质量检查 */
  async validateStored(actor: ArtifactActor, artifactId: string): Promise<ValidationResult> {
    const artifact = await this.metadataStore.requireOwnedArtifact(
      artifactId,
      actor.userId,
      actor.isBotAdmin,
    )
    const bytes = await this.storage.getBinary(artifact.r2Key, artifact.checksum)
    if (!bytes) throw new Error(`文件内容丢失（id=${artifactId}）`)
    return this.validateBytes(artifact.format, bytes, artifact.filename)
  }

  /** 生成已保存文件的分页预览 */
  async previewStored(
    actor: ArtifactActor,
    artifactId: string,
    maxPages = 5,
  ): Promise<PreviewResult> {
    const artifact = await this.metadataStore.requireOwnedArtifact(
      artifactId,
      actor.userId,
      actor.isBotAdmin,
    )
    const bytes = await this.storage.getBinary(artifact.r2Key, artifact.checksum)
    if (!bytes) throw new Error(`文件内容丢失（id=${artifactId}）`)

    const preview = await this.previewer.generatePreview({
      format: artifact.format,
      bytes,
      filename: artifact.filename,
      maxPages,
      persistFor: {
        userId: artifact.userId,
        artifactId: artifact.id,
        version: artifact.currentVersion,
      },
    })
    return {
      format: preview.format,
      totalItems: preview.totalItems,
      pages: preview.pages,
      renderedVia: preview.renderedVia,
    }
  }

  /** 读取已保存文件的原始二进制字节（供 `ArtifactDelivery` 发送到 QQ 用） */
  async loadOwnedBinary(
    actor: Pick<ArtifactActor, 'userId' | 'isBotAdmin'>,
    artifactId: string,
    version?: number,
  ): Promise<{ artifact: ArtifactRecord; version: number; bytes: Uint8Array }> {
    const artifact = await this.metadataStore.requireOwnedArtifact(
      artifactId,
      actor.userId,
      actor.isBotAdmin,
    )
    let r2Key = artifact.r2Key
    let checksum = artifact.checksum
    let ver = artifact.currentVersion

    if (version !== undefined && version !== artifact.currentVersion) {
      const verRec = await this.metadataStore.getVersion(
        artifactId,
        version,
        actor.userId,
        actor.isBotAdmin,
      )
      if (!verRec) throw new Error(`未找到文件版本 v${version}`)
      r2Key = verRec.r2Key
      checksum = verRec.checksum
      ver = verRec.version
    }

    const bytes = await this.storage.getBinary(r2Key, checksum)
    if (!bytes) throw new Error(`文件内容不存在或已过期清理（key=${r2Key}）`)
    return { artifact, version: ver, bytes }
  }

  async list(
    actor: ArtifactActor,
    options: { format?: ArtifactFormat; currentConversationOnly?: boolean; limit?: number } = {},
  ): Promise<ArtifactRecord[]> {
    return this.metadataStore.listUserArtifacts(actor.userId, {
      ...(options.currentConversationOnly ? { conversationId: actor.conversationId } : {}),
      ...(options.format ? { format: options.format } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    })
  }

  async get(
    actor: ArtifactActor,
    artifactId: string,
  ): Promise<{ artifact: ArtifactRecord; versions: ArtifactVersionRecord[] }> {
    const artifact = await this.metadataStore.requireOwnedArtifact(
      artifactId,
      actor.userId,
      actor.isBotAdmin,
    )
    const versions = await this.metadataStore.listVersions(
      artifactId,
      actor.userId,
      actor.isBotAdmin,
    )
    return { artifact, versions }
  }

  async getJob(actor: ArtifactActor, jobId: string): Promise<ArtifactJobRecord | null> {
    return this.metadataStore.getJob(jobId, actor.userId, actor.isBotAdmin)
  }

  /**
   * 删除用户文件（强制校验 `user_id` 归属，连带清除所有历史版本的 R2 对象并记入任务审计）。
   */
  async delete(actor: ArtifactActor, artifactId: string): Promise<{ deleted: boolean; filename: string }> {
    const startedAt = Date.now()
    const job = await this.metadataStore.startJob({
      userId: actor.userId,
      conversationId: actor.conversationId,
      artifactId,
      operation: 'delete',
    })
    try {
      const { artifact, r2Keys } = await this.metadataStore.markDeletedAndCollectKeys(
        artifactId,
        actor.userId,
        actor.isBotAdmin,
      )
      await this.storage.deleteBinary(r2Keys)
      await this.metadataStore.completeJob(job.id, startedAt, artifactId, {
        totalMs: Date.now() - startedAt,
        fileSize: artifact.fileSize,
      })
      return { deleted: true, filename: artifact.filename }
    } catch (error) {
      await this.metadataStore
        .failJob(job.id, error instanceof Error ? error.message : String(error), startedAt)
        .catch(() => undefined)
      throw error
    }
  }

  /**
   * 定期生命周期清理：
   * - 正式交付文件自 `created_at` 起满 7 天自动标记 `expired` 并清理所有版本与预览图；
   * - 临时文件（`temp/`）及转换中间文件（`intermediate/`）满 24 小时自动清理。
   */
  async pruneLifecycle(
    now = Date.now(),
  ): Promise<{ expiredArtifacts: number; tempObjects: number }> {
    const expired = await this.metadataStore.collectExpiredArtifacts(now)
    if (expired.r2Keys.length > 0) {
      await this.storage.deleteBinary(expired.r2Keys)
    }
    for (const prefix of expired.previewPrefixes) {
      await this.storage.deleteByPrefix(prefix)
    }
    const tempObjects = await this.storage.cleanupTempObjects(this.tempRetentionMs, now)
    return { expiredArtifacts: expired.expiredCount, tempObjects }
  }

  // ---------------------------------------------------------------- 内部质检与受控自动修复循环

  private async validateBytes(
    format: ArtifactFormat,
    bytes: Uint8Array,
    filename: string,
  ): Promise<ValidationResult> {
    if (this.validator) {
      return this.validator.validate({ format, bytes, filename })
    }
    return this.registry.require(format).validate({ format, bytes, filename })
  }

  private async runValidateAndRepairLoop(
    format: ArtifactFormat,
    initialBytes: Uint8Array,
    filename: string,
  ): Promise<{
    bytes: Uint8Array
    validation: ValidationResult
    repaired: boolean
    attempts: number
    validateMs: number
    repairMs: number
  }> {
    let validateMs = 0
    let repairMs = 0

    if (this.validator?.validateAndRepair) {
      const t0 = Date.now()
      const res = await this.validator.validateAndRepair({
        format,
        bytes: initialBytes,
        filename,
        maxAttempts: this.maxRepairAttempts,
      })
      validateMs = Date.now() - t0
      return {
        ...res,
        validateMs,
        repairMs: 0,
      }
    }

    let currentBytes = initialBytes
    const provider = this.registry.require(format)

    const vStart0 = Date.now()
    let validation = await this.validateBytes(format, currentBytes, filename)
    validateMs += Date.now() - vStart0

    let attempts = 0
    let repaired = false

    while (
      attempts < this.maxRepairAttempts &&
      provider.repair &&
      validation.issues.some((issue) => issue.autoRepairable || issue.severity === 'error')
    ) {
      attempts += 1
      const rStart = Date.now()
      const nextBytes = await provider.repair({
        format,
        bytes: currentBytes,
        filename,
        issues: validation.issues,
        attempt: attempts,
      })
      repairMs += Date.now() - rStart
      if (!nextBytes) break

      currentBytes = nextBytes
      repaired = true

      const vStart = Date.now()
      validation = await this.validateBytes(format, currentBytes, filename)
      validateMs += Date.now() - vStart

      if (validation.valid && !validation.issues.some((i) => i.autoRepairable)) {
        break
      }
    }

    return {
      bytes: currentBytes,
      validation,
      repaired,
      attempts,
      validateMs,
      repairMs,
    }
  }
}
