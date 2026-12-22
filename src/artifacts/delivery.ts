/**
 * Xiaoman Artifact Engine V1.0 — 统一 QQ 文件交付系统 (`ArtifactDelivery`)
 *
 * 严格落实任务书 3.4 & 第八节要求：
 * 1. 不暴露任何公开 R2 URL，也不假设 QQ 平台支持直接拉取远程私有地址；
 * 2. 通过 `ArtifactService.loadOwnedBinary` 读取经用户权限与 7 天有效期核验的文件二进制内容，
 *    在投递瞬间编码为 Base64 并调用现有 QFlareBot `reply.media({ type: 'file', base64, filename, caption })`
 *    （底层走 QQ 官方 V2 富媒体文件上传 `POST /v2/{groups|users}/{id}/files` `file_type: 4` + `msg_type: 7`）；
 * 3. 全面处理边界故障：
 *    - **QQ 平台文件大小限制**（默认 15 MB 上限，超限返回可读说明并落账本）；
 *    - **场景兼容性核验**（`group` / `c2c` 原生支持文件富媒体，其他场景优雅反馈）；
 *    - **重复发送防护**（基于 `runId + artifactId + version + scene + targetId` 的幂等键写入 `{artifact_deliveries}`）；
 *    - **网络超时与瞬时上传失败重试**（单次上传限时 + 最多 1 次瞬时退避重试）；
 *    - **文件过期与权限校验**（超过 7 天保留期或非本人文件拒绝投递）；
 *    - **临时文件及时清理**（投递结束后清理 `temp/{runId}/` 下的临时缓冲对象）。
 */
import type { Logger } from '@qqbot/sdk'
import type { OutboundMedia } from '../tools/types.js'
import { uint8ToBase64 } from './binary.js'
import type { ArtifactService } from './service.js'
import type { ArtifactActor, ArtifactDeliveryRecord, ArtifactRecord } from './types.js'

/** QQ 官方 Bot V2 Base64 JSON 上传在 Worker 内存与网关限制下的安全文件上限（15 MB） */
export const DEFAULT_QQ_MAX_FILE_BYTES = 15 * 1024 * 1024

/** 支持 QQ 官方 V2 文件上传 (`file_type: 4`) 的会话场景 */
const QQ_FILE_SUPPORTED_SCENES = new Set(['group', 'c2c'])

export interface ArtifactMediaSender {
  (item: OutboundMedia): Promise<boolean>
}

export interface ArtifactDeliveryOptions {
  service: ArtifactService
  logger?: Logger
  /** 单文件大小上限（字节，默认 15 MB） */
  maxFileBytes?: number
  /** 单次 QQ 文件上传+发送超时（毫秒，默认 20000） */
  timeoutMs?: number
  /** 瞬时网络失败/超时的额外重试次数（默认 1） */
  maxRetries?: number
  /** 重试退避间隔（毫秒，默认 600；测试可传 0） */
  retryDelayMs?: number
}

export interface ArtifactDeliveryOutcome {
  ok: boolean
  skippedDuplicate?: boolean
  artifact?: ArtifactRecord
  version?: number
  fileSize?: number
  durationMs: number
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

  constructor(options: ArtifactDeliveryOptions) {
    this.service = options.service
    this.logger = options.logger
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_QQ_MAX_FILE_BYTES
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.maxRetries = Math.max(0, Math.min(2, options.maxRetries ?? 1))
    this.retryDelayMs = Math.max(0, options.retryDelayMs ?? 600)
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
   * 将受管 Artifact 交付到 QQ 会话。
   */
  async deliver(input: {
    actor: ArtifactActor
    artifactId: string
    version?: number
    caption?: string
    sendMedia: ArtifactMediaSender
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

      // 3. 校验会话场景是否支持 QQ V2 富媒体文件发送
      if (!QQ_FILE_SUPPORTED_SCENES.has(input.actor.scene)) {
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

      // 4. 校验 QQ 平台文件大小上限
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

      // 5. 现场编码 Base64 并调用 QQ 文件发送通道（支持超时保护与瞬时重试）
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
      // 6. 尽力清理本次 run 关联的临时对象缓冲（若有）
      if (runId && runId !== 'manual') {
        await this.service.storage.deleteByPrefix(`temp/${runId}/`).catch(() => 0)
      }
    }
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
          () => reject(new Error(`QQ 文件上传超时（>${timeoutMs}ms）`)),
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
