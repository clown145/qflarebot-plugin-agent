/**
 * Xiaoman Artifact Engine V1.0 — 统一导出与运行时装配入口
 */
import type { Logger, PluginDB, ScopedR2 } from '@qqbot/sdk'
import { ArtifactConverter, type ArtifactConverterConfig } from './converter.js'
import {
  ArtifactDelivery,
  DEFAULT_QQ_MAX_FILE_BYTES,
  type ArtifactDeliveryOptions,
  type ArtifactDeliveryOutcome,
  type ArtifactMediaSender,
  type ArtifactTextSender,
} from './delivery.js'
import {
  XiaomanDeliveryClient,
  formatQQDeliveryLinkCard,
  type DeliveredShareReceipt,
  type DeliveryFileStatusDetail,
  type DeliveryMode,
  type DeliveryRemoteFileInfo,
  type DeliveryRemoteShareInfo,
  type XiaomanDeliveryClientConfig,
} from './delivery-client.js'
import {
  ArtifactMetadataStore,
  ArtifactNotFoundError,
  ArtifactPermissionError,
} from './metadata-store.js'
import { applyArtifactMigrations, rollbackArtifactMigrations } from './migrations.js'
import { ArtifactPreview, type ArtifactPreviewConfig } from './preview.js'
import {
  DocxProvider,
  PdfProvider,
  PptxProvider,
  XlsxProvider,
  createDefaultArtifactRegistry,
} from './providers/index.js'
import { ArtifactRegistry } from './registry.js'
import {
  DEFAULT_MAX_ARTIFACT_BYTES,
  FORMAL_ARTIFACT_RETENTION_MS,
  TEMP_ARTIFACT_RETENTION_MS,
  buildArtifactR2Key,
  buildPreviewR2Key,
  buildTempR2Key,
  inspectOoxmlEntriesSecurity,
  inspectUploadedFileSecurity,
  mimeTypeForFormat,
  sanitizeArtifactFilename,
  sanitizeStorageSegment,
} from './security.js'
import {
  ArtifactService,
  type ArtifactServiceOptions,
  type ArtifactValidatorLike,
  type ManagedArtifactOutcome,
} from './service.js'
import { ArtifactStorage } from './storage.js'
import { createArtifactTools, type CreateArtifactToolsOptions } from './tools.js'
import { ArtifactValidator, type ArtifactValidatorOptions } from './validator.js'

export * from './types.js'
export {
  ArtifactConverter,
  ArtifactDelivery,
  ArtifactMetadataStore,
  ArtifactNotFoundError,
  ArtifactPermissionError,
  ArtifactPreview,
  ArtifactRegistry,
  ArtifactService,
  ArtifactStorage,
  ArtifactValidator,
  DEFAULT_MAX_ARTIFACT_BYTES,
  DEFAULT_QQ_MAX_FILE_BYTES,
  DocxProvider,
  FORMAL_ARTIFACT_RETENTION_MS,
  PdfProvider,
  PptxProvider,
  TEMP_ARTIFACT_RETENTION_MS,
  XiaomanDeliveryClient,
  XlsxProvider,
  applyArtifactMigrations,
  buildArtifactR2Key,
  buildPreviewR2Key,
  buildTempR2Key,
  createArtifactTools,
  createDefaultArtifactRegistry,
  formatQQDeliveryLinkCard,
  inspectOoxmlEntriesSecurity,
  inspectUploadedFileSecurity,
  mimeTypeForFormat,
  rollbackArtifactMigrations,
  sanitizeArtifactFilename,
  sanitizeStorageSegment,
}
export type {
  ArtifactConverterConfig,
  ArtifactDeliveryOptions,
  ArtifactDeliveryOutcome,
  ArtifactMediaSender,
  ArtifactTextSender,
  ArtifactPreviewConfig,
  ArtifactServiceOptions,
  ArtifactValidatorLike,
  ArtifactValidatorOptions,
  CreateArtifactToolsOptions,
  DeliveredShareReceipt,
  DeliveryFileStatusDetail,
  DeliveryMode,
  DeliveryRemoteFileInfo,
  DeliveryRemoteShareInfo,
  ManagedArtifactOutcome,
  XiaomanDeliveryClientConfig,
}

export interface CreateArtifactEngineInput {
  db: PluginDB
  r2?: ScopedR2
  r2Ready?: boolean
  logger?: Logger
  converterConfig?: ArtifactConverterConfig
  previewConfig?: ArtifactPreviewConfig
  enableRenderVerification?: boolean
  maxRepairAttempts?: number
  deliveryRetryDelayMs?: number
  deliveryClient?: XiaomanDeliveryClient
  deliveryMode?: DeliveryMode
}

export interface ArtifactEngineBundle {
  registry: ArtifactRegistry
  storage: ArtifactStorage
  metadataStore: ArtifactMetadataStore
  converter: ArtifactConverter
  previewer: ArtifactPreview
  validator: ArtifactValidator
  service: ArtifactService
  delivery: ArtifactDelivery
}

/**
 * 一次性装配完整 Artifact Engine（四大 Provider + R2/D1 双模存储 + 独立转换/预览 + 渲染级联校验器 + QQ 交付系统）。
 */
export function createArtifactEngine(input: CreateArtifactEngineInput): ArtifactEngineBundle {
  const registry = createDefaultArtifactRegistry()
  const storage = new ArtifactStorage({
    db: input.db,
    ...(input.r2 && (input.r2Ready ?? true) ? { r2: input.r2 } : {}),
  })
  const metadataStore = new ArtifactMetadataStore(input.db)
  const converter = new ArtifactConverter(registry, input.converterConfig)
  const previewer = new ArtifactPreview(
    registry,
    converter,
    storage,
    input.previewConfig ?? {
      ...(input.converterConfig?.artifactWorkerUrl
        ? { artifactWorkerUrl: input.converterConfig.artifactWorkerUrl }
        : {}),
      ...(input.converterConfig?.apiKey ? { apiKey: input.converterConfig.apiKey } : {}),
      ...(input.converterConfig?.allowLocalhost !== undefined
        ? { allowLocalhost: input.converterConfig.allowLocalhost }
        : {}),
      ...(input.converterConfig?.fetchImpl ? { fetchImpl: input.converterConfig.fetchImpl } : {}),
    },
  )
  const validator = new ArtifactValidator({
    registry,
    converter,
    previewer,
    ...(input.enableRenderVerification !== undefined
      ? { enableRenderVerification: input.enableRenderVerification }
      : {}),
    ...(input.maxRepairAttempts !== undefined
      ? { defaultMaxRepairAttempts: input.maxRepairAttempts }
      : {}),
  })
  const service = new ArtifactService({
    registry,
    storage,
    metadataStore,
    converter,
    preview: previewer,
    validator,
    ...(input.maxRepairAttempts !== undefined
      ? { maxRepairAttempts: input.maxRepairAttempts }
      : {}),
  })
  const delivery = new ArtifactDelivery({
    service,
    ...(input.logger ? { logger: input.logger } : {}),
    ...(input.deliveryRetryDelayMs !== undefined
      ? { retryDelayMs: input.deliveryRetryDelayMs }
      : {}),
    ...(input.deliveryClient ? { deliveryClient: input.deliveryClient } : {}),
    ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
  })

  return {
    registry,
    storage,
    metadataStore,
    converter,
    previewer,
    validator,
    service,
    delivery,
  }
}
