/**
 * Xiaoman Artifact Engine V1.0 + Delivery Engine V1.0 — 统一 QQ 文件交付适配器 (`ArtifactDelivery`)
 *
 * 同时支持三种解耦交付模式：
 * 1. `qq-file`（默认向后兼容模式）：通过 QFlareBot `reply.media` 发送 QQ V2 原生富媒体文件（≤ 15 MB）；
 * 2. `delivery-link`（独立 Delivery Engine 模式）：将已生成且通过质检的文件推送至独立私有 R2 + D1
 *    `XiaomanDeliveryClient`，创建 256-bit 防扫描分享入口 `https://download.xizimist.com/s/<token>` 发送到 QQ 私聊/群聊；
 * 3. `hybrid`（混合增强模式）：≤ 15 MB 优先走 QQ 原生文件直发，若文件超过 15 MB 或原生富媒体通道受限/失败，
 *    自动无缝切换至 `XiaomanDeliveryClient` 签发统一下载链接入口。
 *
 * 同时提供下载链接重签发 (`regenerateDownloadLink`)、撤销 (`revokeDownloadLink`) 与状态查询 (`queryDeliveryStatus`) 接口。
 */
import type { Logger } from '@qqbot/sdk'
import type { OutboundMedia } from '../tools/types.js'
import { uint8ToBase64 } from './binary.js'
import {
  formatQQDeliveryLinkCard,
  type DeliveredShareReceipt,
  type DeliveryFileStatusDetail,
  type DeliveryMode,
  type DeliveryRemoteShareInfo,
  type XiaomanDeliveryClient,
} from './delivery-client.js'
import type { ArtifactService } from './service.js'
import type { ArtifactActor, ArtifactDeliveryRecord, ArtifactRecord } from './types.js'

/** QQ 官方 Bot V2 Base64 JSON 上传在 Worker 内存与网关限制下的安全文件上限（15 MB） */
export const DEFAULT_QQ_MAX_FILE_BYTES = 15 * 1024 * 1024

/** 支持 QQ 官方 V2 文件上传 (`file_type: 4`) 的会话场景 */
const QQ_FILE_SUPPORTED_SCENES = new Set(['group', 'c2c'])

export interface ArtifactMediaSender {
  (item: OutboundMedia): Promise<boolean>
}

export interface ArtifactTextSender {
  (text: string): Promise<boolean>
}

export interface ArtifactDeliveryOptions {
  service: ArtifactService
  logger?: Logger
  /** 单文件 QQ 直传大小上限（字节，默认 15 MB） */
  maxFileBytes?: number
  /** 单次 QQ 文件上传+发送超时（毫秒，默认 20000） */
  timeoutMs?: number
  /** 瞬时网络失败/超时的额外重试次数（默认 1） */
  maxRetries?: number
  /** 重试退避间隔（毫秒，默认 600；测试可传 0） */
  retryDelayMs?: number
  /** 可选：独立部署的 Xiaoman Delivery Engine 客户端 */
  deliveryClient?: XiaomanDeliveryClient
  /** 交付模式：配置了 deliveryClient 时默认 `delivery-link`，未配置时默认 `qq-file` */
  deliveryMode?: DeliveryMode
}

export interface ArtifactDeliveryOutcome {
  ok: boolean
  skippedDuplicate?: boolean
  artifact?: ArtifactRecord
  version?: number
  fileSize?: number
  durationMs: number
  deliveryShare?: DeliveredShareReceipt
  errorCode?:
    | 'file_too_large'
    | 'scene_unsupported'
    | 'expired_or_missing'
    | 'permission_denied'
    | 'upload_timeout'
    | 'upload_failed'
  errorMessage?: string
}

export class ArtifactDelivery {
  private readonly service: ArtifactService
  private readonly logger: Logger | undefined
  private readonly maxFileBytes: number
  private readonly timeoutMs: number
  private readonly maxRetries: number
  private readonly retryDelayMs: number
  private readonly deliveryClient: XiaomanDeliveryClient | undefined
  private readonly deliveryMode: DeliveryMode

  constructor(options: ArtifactDeliveryOptions) {
    this.service = options.service
    this.logger = options.logger
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_QQ_MAX_FILE_BYTES
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.maxRetries = Math.max(0, Math.min(2, options.maxRetries ?? 1))
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 600)
    this.deliveryClient = options.deliveryClient
    this.deliveryMode =
      options.deliveryMode ?? (options.deliveryClient ? 'delivery-link' : 'qq-file')
  }

  hasDeliveryEngine(): boolean {
    return Boolean(this.deliveryClient)
  }

  /**
   * 构建跨检查点恢复稳定的交付幂等键。
   */
  static buildDeliveryKey(input: {
    runId: string
    artifactId: string
    version: number
    scene: string
    targetId: string
  }): string {
    return `${input.runId}:${input.artifactId}:v${input.version}:${input.scene}:${input.targetId}`
  }

  /**
   * 将受管 Artifact 交付到 QQ 会话（支持 Delivery Engine 安全链接入口或 QQ 原生富媒体文件）。
   */
  async deliver(input: {
    actor: ArtifactActor
    artifactId: string
    version?: number
    caption?: string
    sendMedia?: ArtifactMediaSender
    sendText?: ArtifactTextSender
  }): Promise<ArtifactDeliveryOutcome> {
    const startedAt = Date.now()
    const runId = input.actor.runId ?? 'manual'

    try {
      // 1. 校验用户权限、7 天保留有效期并读取二进制内容与 SHA-256 校验
      const loaded = await this.service.loadOwnedBinary(
        {
          userId: input.actor.userId,
          ...(input.actor.isBotAdmin !== undefined ? { isBotAdmin: input.actor.isBotAdmin } : {}),
        },
        input.artifactId,
        input.version,
      )
      const { artifact, version, bytes } = loaded

      const deliveryKey = ArtifactDelivery.buildDeliveryKey({
        runId,
        artifactId: artifact.id,
        version,
        scene: input.actor.scene,
        targetId: input.actor.targetId,
      })

      // 2. 幂等防重检查：若同一 run 已成功投递过同一版本，直接跳过重复上传
      const existing = await this.service.metadataStore
        .getDeliveryRecord(deliveryKey)
        .catch(() => null)
      if (existing && existing.status === 'delivered') {
        this.logger?.info('检测到同一任务内文件已投递，跳过重复发送', {
          deliveryKey,
          filename: artifact.filename,
        })
        return {
          ok: true,
          skippedDuplicate: true,
          artifact,
          version,
          fileSize: bytes.byteLength,
          durationMs: Date.now() - startedAt,
        }
      }

      // 3. 若启用了独立 Delivery Engine (`delivery-link` 模式，或 `hybrid` 下超大文件/无媒体通道)
      const preferLink =
        Boolean(this.deliveryClient) &&
        Boolean(input.sendText) &&
        (this.deliveryMode === 'delivery-link' ||
          (this.deliveryMode === 'hybrid' &&
            (!input.sendMedia ||
              !QQ_FILE_SUPPORTED_SCENES.has(input.actor.scene) ||
              bytes.byteLength > this.maxFileBytes)))

      if (preferLink && this.deliveryClient && input.sendText) {
        return await this.deliverViaLinkInternal({
          actor: input.actor,
          artifact,
          version,
          bytes,
          deliveryKey,
          runId,
          startedAt,
          caption: input.caption,
          sendText: input.sendText,
        })
      }

      // 4. 校验会话场景是否支持 QQ V2 富媒体文件发送
      if (!QQ_FILE_SUPPORTED_SCENES.has(input.actor.scene) || !input.sendMedia) {
        const errorMessage = `当前会话场景（${input.actor.scene}）暂不支持 QQ 原生文件直传，请在私聊或群聊中获取文件`
        await this.recordDelivery({
          deliveryKey,
          artifactId: artifact.id,
          version,
          actor: input.actor,
          runId,
          status: 'failed',
          fileSize: bytes.byteLength,
          durationMs: Date.now() - startedAt,
          errorMessage,
        })
        return {
          ok: false,
          artifact,
          version,
          fileSize: bytes.byteLength,
          durationMs: Date.now() - startedAt,
          errorCode: 'scene_unsupported',
          errorMessage,
        }
      }

      // 5. 校验 QQ 平台文件大小上限
      if (bytes.byteLength > this.maxFileBytes) {
        const mb = (bytes.byteLength / (1024 * 1024)).toFixed(2)
        const maxMb = (this.maxFileBytes / (1024 * 1024)).toFixed(0)
        const errorMessage = `文件 "${artifact.filename}" 大小为 ${mb} MB，超出 QQ 机器人单文件发送上限（${maxMb} MB）`
        await this.recordDelivery({
          deliveryKey,
          artifactId: artifact.id,
          version,
          actor: input.actor,
          runId,
          status: 'failed',
          fileSize: bytes.byteLength,
          durationMs: Date.now() - startedAt,
          errorMessage,
        })
        return {
          ok: false,
          artifact,
          version,
          fileSize: bytes.byteLength,
          durationMs: Date.now() - startedAt,
          errorCode: 'file_too_large',
          errorMessage,
        }
      }

      // 6. 现场编码 Base64 并调用 QQ 文件发送通道（支持超时保护与瞬时重试）
      const base64 = uint8ToBase64(bytes)
      const mediaPayload: OutboundMedia = {
        type: 'file',
        base64,
        filename: artifact.filename,
        ...(input.caption ? { caption: input.caption } : {}),
      }

      let lastError: string | undefined
      let timedOut = false

      for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
        if (attempt > 0 && this.retryDelayMs > 0) {
          await sleep(this.retryDelayMs)
        }
        try {
          const sent = await withDeliveryTimeout(
            input.sendMedia(mediaPayload),
            this.timeoutMs,
          )
          if (sent) {
            const durationMs = Date.now() - startedAt
            await this.recordDelivery({
              deliveryKey,
              artifactId: artifact.id,
              version,
              actor: input.actor,
              runId,
              status: 'delivered',
              fileSize: bytes.byteLength,
              durationMs,
            })
            return {
              ok: true,
              artifact,
              version,
              fileSize: bytes.byteLength,
              durationMs,
            }
          }
          lastError = 'QQ 富媒体文件接口返回发送失败'
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          lastError = msg
          timedOut = /timeout|超时/i.test(msg)
          this.logger?.warn('QQ 文件交付尝试失败', {
            artifactId: artifact.id,
            filename: artifact.filename,
            attempt: attempt + 1,
            error: msg,
          })
        }
      }

      // 6b. Hybrid 兜底：若 QQ 富媒体上传失败且配置了独立 Delivery Engine，则降级签发安全下载链接入口
      if (this.deliveryMode === 'hybrid' && this.deliveryClient && input.sendText) {
        this.logger?.info('QQ 原生文件直传失败，自动切换至 Delivery Engine 安全链接交付', {
          artifactId: artifact.id,
        })
        return await this.deliverViaLinkInternal({
          actor: input.actor,
          artifact,
          version,
          bytes,
          deliveryKey,
          runId,
          startedAt,
          caption: input.caption,
          sendText: input.sendText,
        })
      }

      const durationMs = Date.now() - startedAt
      await this.recordDelivery({
        deliveryKey,
        artifactId: artifact.id,
        version,
        actor: input.actor,
        runId,
        status: 'failed',
        fileSize: bytes.byteLength,
        durationMs,
        errorMessage: lastError ?? 'QQ 文件上传失败',
      })

      return {
        ok: false,
        artifact,
        version,
        fileSize: bytes.byteLength,
        durationMs,
        errorCode: timedOut ? 'upload_timeout' : 'upload_failed',
        errorMessage: lastError ?? 'QQ 文件上传失败',
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const isPerm = /无权/.test(msg)
      return {
        ok: false,
        durationMs: Date.now() - startedAt,
        errorCode: isPerm ? 'permission_denied' : 'expired_or_missing',
        errorMessage: msg,
      }
    } finally {
      // 7. 尽力清理本次 run 关联的临时对象缓冲（若有）
      if (runId && runId !== 'manual') {
        await this.service.storage.deleteByPrefix(`temp/${runId}/`).catch(() => 0)
      }
    }
  }

  /**
   * 仅上传到独立 Delivery Engine 并签发统一下载链接（供工具或 API 主动调用）。
   */
  async publishToDeliveryEngine(input: {
    actor: ArtifactActor
    artifactId: string
    version?: number
    shareTtlSeconds?: number
    maxDownloads?: number | null
  }): Promise<DeliveredShareReceipt> {
    if (!this.deliveryClient) {
      throw new Error('尚未配置 Xiaoman Delivery Engine 服务地址或 API Key')
    }
    const loaded = await this.service.loadOwnedBinary(
      {
        userId: input.actor.userId,
        ...(input.actor.isBotAdmin !== undefined ? { isBotAdmin: input.actor.isBotAdmin } : {}),
      },
      input.artifactId,
      input.version,
    )
    const verRecord = await this.service.metadataStore.getVersion(
      loaded.artifact.id,
      loaded.version,
      input.actor.userId,
      input.actor.isBotAdmin,
    )
    const sha256 = verRecord?.checksum ?? loaded.artifact.checksum
    const sourceChannel =
      input.actor.scene === 'group'
        ? 'qq_group'
        : input.actor.scene === 'c2c'
          ? 'qq_c2c'
          : 'api'

    const receipt = await this.deliveryClient.ingestAndCreateShare({
      ownerId: input.actor.userId,
      filename: loaded.artifact.filename,
      format: loaded.artifact.format,
      mimeType: loaded.artifact.mimeType,
      bytes: loaded.bytes,
      sha256,
      conversationId: input.actor.conversationId,
      ...(input.actor.runId ? { taskId: input.actor.runId } : {}),
      sourceChannel,
      ...(input.shareTtlSeconds !== undefined ? { shareTtlSeconds: input.shareTtlSeconds } : {}),
      ...(input.maxDownloads !== undefined ? { maxDownloads: input.maxDownloads } : {}),
    })

    await this.saveRemoteMapping(input.actor, loaded.artifact, receipt.deliveryFileId, receipt.shareId)
    return receipt
  }

  /**
   * 为已交付至 Delivery Engine 的文件重新生成新的 256-bit 下载链接（若尚未同步则自动补传登记）。
   */
  async regenerateDownloadLink(input: {
    actor: ArtifactActor
    artifactId: string
    ttlSeconds?: number
    maxDownloads?: number | null
    revokeExisting?: boolean
  }): Promise<{
    deliveryFileId: string
    shareId: string
    sharePageUrl: string
    directDownloadUrl: string
    expiresAt: number
    maxDownloads: number | null
  }> {
    if (!this.deliveryClient) {
      throw new Error('尚未配置 Xiaoman Delivery Engine 服务地址或 API Key')
    }
    const detail = await this.service.get(input.actor, input.artifactId)
    const mappedFileId =
      typeof detail.artifact.metadata['deliveryFileId'] === 'string'
        ? detail.artifact.metadata['deliveryFileId']
        : null

    if (!mappedFileId) {
      const published = await this.publishToDeliveryEngine({
        actor: input.actor,
        artifactId: input.artifactId,
        shareTtlSeconds: input.ttlSeconds,
        maxDownloads: input.maxDownloads,
      })
      return {
        deliveryFileId: published.deliveryFileId,
        shareId: published.shareId,
        sharePageUrl: published.sharePageUrl,
        directDownloadUrl: published.directDownloadUrl,
        expiresAt: published.shareExpiresAt,
        maxDownloads: published.maxDownloads,
      }
    }

    const share = await this.deliveryClient.regenerateShareLink({
      ownerId: detail.artifact.userId,
      deliveryFileId: mappedFileId,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.maxDownloads !== undefined ? { maxDownloads: input.maxDownloads } : {}),
      ...(input.revokeExisting !== undefined ? { revokeExisting: input.revokeExisting } : {}),
    })

    await this.saveRemoteMapping(input.actor, detail.artifact, mappedFileId, share.shareId)
    return {
      deliveryFileId: mappedFileId,
      shareId: share.shareId,
      sharePageUrl: share.sharePageUrl,
      directDownloadUrl: share.directDownloadUrl,
      expiresAt: share.expiresAt,
      maxDownloads: share.maxDownloads,
    }
  }

  /**
   * 撤销文件的分享下载链接（支持按 token、shareId 或直接撤销关联文件最新分享）。
   */
  async revokeDownloadLink(input: {
    actor: ArtifactActor
    artifactId?: string
    token?: string
    shareId?: string
    reason?: string
  }): Promise<DeliveryRemoteShareInfo> {
    if (!this.deliveryClient) {
      throw new Error('尚未配置 Xiaoman Delivery Engine 服务地址或 API Key')
    }
    if (input.token) {
      return this.deliveryClient.revokeShareByToken({
        ownerId: input.actor.userId,
        token: input.token,
        ...(input.reason ? { reason: input.reason } : {}),
      })
    }
    let targetShareId = input.shareId
    let ownerId = input.actor.userId
    if (!targetShareId && input.artifactId) {
      const detail = await this.service.get(input.actor, input.artifactId)
      ownerId = detail.artifact.userId
      targetShareId =
        typeof detail.artifact.metadata['lastDeliveryShareId'] === 'string'
          ? detail.artifact.metadata['lastDeliveryShareId']
          : undefined
    }
    if (!targetShareId) {
      throw new Error('未找到可撤销的分享记录，请提供 token、shareId 或已交付的 artifactId')
    }
    return this.deliveryClient.revokeShareById({
      ownerId,
      shareId: targetShareId,
      ...(input.reason ? { reason: input.reason } : {}),
    })
  }

  /**
   * 查询文件在独立 Delivery Engine 中的状态、剩余有效期与分享审计统计。
   */
  async queryDeliveryStatus(input: {
    actor: ArtifactActor
    artifactId: string
  }): Promise<DeliveryFileStatusDetail> {
    if (!this.deliveryClient) {
      throw new Error('尚未配置 Xiaoman Delivery Engine 服务地址或 API Key')
    }
    const detail = await this.service.get(input.actor, input.artifactId)
    const mappedFileId =
      typeof detail.artifact.metadata['deliveryFileId'] === 'string'
        ? detail.artifact.metadata['deliveryFileId']
        : null
    if (!mappedFileId) {
      throw new Error('该文件尚未同步登记至 Delivery Engine')
    }
    return this.deliveryClient.getFileStatus({
      ownerId: detail.artifact.userId,
      deliveryFileId: mappedFileId,
    })
  }

  private async deliverViaLinkInternal(params: {
    actor: ArtifactActor
    artifact: ArtifactRecord
    version: number
    bytes: Uint8Array
    deliveryKey: string
    runId: string
    startedAt: number
    caption?: string
    sendText: ArtifactTextSender
  }): Promise<ArtifactDeliveryOutcome> {
    try {
      const verRecord = await this.service.metadataStore.getVersion(
        params.artifact.id,
        params.version,
        params.actor.userId,
        params.actor.isBotAdmin,
      )
      const sha256 = verRecord?.checksum ?? params.artifact.checksum
      const sourceChannel =
        params.actor.scene === 'group'
          ? 'qq_group'
          : params.actor.scene === 'c2c'
            ? 'qq_c2c'
            : 'api'

      const receipt = await this.deliveryClient!.ingestAndCreateShare({
        ownerId: params.actor.userId,
        filename: params.artifact.filename,
        format: params.artifact.format,
        mimeType: params.artifact.mimeType,
        bytes: params.bytes,
        sha256,
        conversationId: params.actor.conversationId,
        taskId: params.runId,
        sourceChannel,
      })

      await this.saveRemoteMapping(params.actor, params.artifact, receipt.deliveryFileId, receipt.shareId)

      const cardText = formatQQDeliveryLinkCard(receipt, params.caption)
      const sent = await withDeliveryTimeout(params.sendText(cardText), this.timeoutMs)
      const durationMs = Date.now() - params.startedAt

      if (!sent) {
        const errorMessage = 'QQ 消息通道发送下载链接入口失败'
        await this.recordDelivery({
          deliveryKey: params.deliveryKey,
          artifactId: params.artifact.id,
          version: params.version,
          actor: params.actor,
          runId: params.runId,
          status: 'failed',
          fileSize: params.bytes.byteLength,
          durationMs,
          errorMessage,
        })
        return {
          ok: false,
          artifact: params.artifact,
          version: params.version,
          fileSize: params.bytes.byteLength,
          durationMs,
          deliveryShare: receipt,
          errorCode: 'upload_failed',
          errorMessage,
        }
      }

      await this.recordDelivery({
        deliveryKey: params.deliveryKey,
        artifactId: params.artifact.id,
        version: params.version,
        actor: params.actor,
        runId: params.runId,
        status: 'delivered',
        fileSize: params.bytes.byteLength,
        durationMs,
      })

      return {
        ok: true,
        artifact: params.artifact,
        version: params.version,
        fileSize: params.bytes.byteLength,
        durationMs,
        deliveryShare: receipt,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      const timedOut = /timeout|abort|超时/i.test(msg)
      const durationMs = Date.now() - params.startedAt
      await this.recordDelivery({
        deliveryKey: params.deliveryKey,
        artifactId: params.artifact.id,
        version: params.version,
        actor: params.actor,
        runId: params.runId,
        status: 'failed',
        fileSize: params.bytes.byteLength,
        durationMs,
        errorMessage: msg,
      })
      return {
        ok: false,
        artifact: params.artifact,
        version: params.version,
        fileSize: params.bytes.byteLength,
        durationMs,
        errorCode: timedOut ? 'upload_timeout' : 'upload_failed',
        errorMessage: msg,
      }
    }
  }

  private async saveRemoteMapping(
    actor: ArtifactActor,
    artifact: ArtifactRecord,
    deliveryFileId: string,
    shareId: string,
  ): Promise<void> {
    await this.service.metadataStore
      .updateArtifactMetadata(artifact.id, actor.userId, actor.isBotAdmin, {
        metadata: {
          ...artifact.metadata,
          deliveryFileId,
          lastDeliveryShareId: shareId,
        },
        updatedAt: Date.now(),
      })
      .catch(() => undefined)
  }

  private async recordDelivery(input: {
    deliveryKey: string
    artifactId: string
    version: number
    actor: ArtifactActor
    runId: string
    status: ArtifactDeliveryRecord['status']
    fileSize: number
    durationMs: number
    errorMessage?: string
  }): Promise<void> {
    await this.service.metadataStore
      .saveDeliveryRecord({
        deliveryKey: input.deliveryKey,
        artifactId: input.artifactId,
        version: input.version,
        userId: input.actor.userId,
        targetId: input.actor.targetId,
        scene: input.actor.scene,
        runId: input.runId,
        status: input.status,
        fileSize: input.fileSize,
        durationMs: input.durationMs,
        ...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
        createdAt: Date.now(),
      })
      .catch((err: unknown) => {
        this.logger?.warn('记录文件交付账本失败', { error: String(err) })
      })
  }
}

async function withDeliveryTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`QQ 文件交付超时（>${timeoutMs}ms）`)),
          timeoutMs,
        )
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
