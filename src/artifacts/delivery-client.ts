/**
 * Xiaoman Delivery Engine V1.0 — 解耦文件交付接口客户端 (`XiaomanDeliveryClient`)
 *
 * 严格遵循系统边界解耦规范：
 * - 仅对接独立部署的 Xiaoman Delivery Worker (`download.xizimist.com`) REST 接口；
 * - 接收 Artifact Engine 已生成并通过质检的文件二进制与 SHA-256，登记至私有 R2 + D1；
 * - 签发 256-bit 短期分享授权入口 `/s/<token>`（防 QQ 链接预览消耗下载次数）；
 * - 支持重新生成下载链接、主动撤销分享/文件以及查询文件与分享状态；
 * - 完全不耦合也不修改任何 `providers/*` 文件生成逻辑。
 */
import { uint8ToBase64 } from './binary.js'
import type { ArtifactFormat } from './types.js'

export type DeliveryMode = 'qq-file' | 'delivery-link' | 'hybrid'

export interface XiaomanDeliveryClientConfig {
  /** Delivery Worker 服务根地址，如 `https://download.xizimist.com` */
  baseUrl: string
  /** 访问 `/api/*` 的服务端密钥（对应 Delivery Worker `DELIVERY_API_KEYS`） */
  apiKey: string
  /** 默认分享链接有效期（秒，默认 86400 = 24 小时） */
  defaultShareTtlSeconds?: number
  /** 默认单链接最大下载授权次数（默认 null = 有效期内不限） */
  defaultMaxDownloads?: number | null
  /** 请求超时（毫秒，默认 15000） */
  timeoutMs?: number
  /** 可选：注入自定义 fetch（支持 Cloudflare Service Binding 或本地测试直调） */
  fetchImpl?: typeof fetch
}

export interface DeliveryRemoteFileInfo {
  id: string
  ownerId: string
  filename: string
  format: string
  mimeType: string
  sizeBytes: number
  sha256: string
  storageKey: string
  currentVersion: number
  status: string
  effectiveStatus: string
  createdAt: number
  expiresAt: number
}

export interface DeliveryRemoteShareInfo {
  id: string
  fileId: string
  token?: string
  tokenPrefix: string
  sharePageUrl?: string
  directDownloadUrl?: string
  expiresAt: number
  maxDownloads: number | null
  downloadCount: number
  remainingDownloads: number | null
  revokedAt: number | null
  revokeReason: string | null
  isActive: boolean
}

export interface DeliveredShareReceipt {
  deliveryFileId: string
  filename: string
  format: string
  sizeBytes: number
  sha256: string
  fileExpiresAt: number
  shareId: string
  token: string
  tokenPrefix: string
  sharePageUrl: string
  directDownloadUrl: string
  shareExpiresAt: number
  maxDownloads: number | null
}

export interface DeliveryFileStatusDetail {
  file: DeliveryRemoteFileInfo
  shares: DeliveryRemoteShareInfo[]
  versions: Array<{
    id: string
    version: number
    sizeBytes: number
    sha256: string
    changeSummary: string | null
    createdAt: number
  }>
}

export class XiaomanDeliveryClient {
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly defaultShareTtlSeconds: number
  private readonly defaultMaxDownloads: number | null
  private readonly timeoutMs: number
  private readonly fetchFn: typeof fetch

  constructor(config: XiaomanDeliveryClientConfig) {
    this.baseUrl = config.baseUrl.trim().replace(/\/+$/g, '')
    this.apiKey = config.apiKey.trim()
    this.defaultShareTtlSeconds = config.defaultShareTtlSeconds ?? 86_400
    this.defaultMaxDownloads =
      config.defaultMaxDownloads !== undefined ? config.defaultMaxDownloads : null
    this.timeoutMs = config.timeoutMs ?? 15_000
    this.fetchFn = config.fetchImpl
      ? (input, init) => config.fetchImpl!(input, init)
      : (input, init) => fetch(input, init)
  }

  /**
   * 上传已生成文件至私有 R2，在 D1 登记元数据，并一次性创建 256-bit 分享下载入口。
   */
  async ingestAndCreateShare(input: {
    ownerId: string
    filename: string
    format: ArtifactFormat
    mimeType: string
    bytes: Uint8Array
    sha256: string
    conversationId?: string
    taskId?: string
    sourceChannel?: 'qq_c2c' | 'qq_group' | 'api'
    shareTtlSeconds?: number
    maxDownloads?: number | null
  }): Promise<DeliveredShareReceipt> {
    const payload = {
      ownerId: input.ownerId,
      filename: input.filename,
      format: input.format,
      mimeType: input.mimeType,
      category: 'generated',
      contentBase64: uint8ToBase64(input.bytes),
      sha256: input.sha256,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      sourceChannel: input.sourceChannel ?? 'api',
      autoCreateShare: {
        ttlSeconds: input.shareTtlSeconds ?? this.defaultShareTtlSeconds,
        maxDownloads:
          input.maxDownloads !== undefined ? input.maxDownloads : this.defaultMaxDownloads,
      },
    }

    const resp = await this.requestJson<{
      ok: boolean
      file: DeliveryRemoteFileInfo
      share: Required<
        Pick<
          DeliveryRemoteShareInfo,
          'id' | 'token' | 'tokenPrefix' | 'sharePageUrl' | 'directDownloadUrl' | 'expiresAt'
        >
      > &
        DeliveryRemoteShareInfo
    }>('/api/files', {
      method: 'POST',
      ownerId: input.ownerId,
      body: JSON.stringify(payload),
    })

    return {
      deliveryFileId: resp.file.id,
      filename: resp.file.filename,
      format: resp.file.format,
      sizeBytes: resp.file.sizeBytes,
      sha256: resp.file.sha256,
      fileExpiresAt: resp.file.expiresAt,
      shareId: resp.share.id,
      token: resp.share.token,
      tokenPrefix: resp.share.tokenPrefix,
      sharePageUrl: resp.share.sharePageUrl,
      directDownloadUrl: resp.share.directDownloadUrl,
      shareExpiresAt: resp.share.expiresAt,
      maxDownloads: resp.share.maxDownloads,
    }
  }

  /**
   * 为仍在 7 天有效期内但分享已过期/已达上限的文件重新签发新的 256-bit 下载链接。
   */
  async regenerateShareLink(input: {
    ownerId: string
    deliveryFileId: string
    ttlSeconds?: number
    maxDownloads?: number | null
    revokeExisting?: boolean
  }): Promise<{
    shareId: string
    token: string
    tokenPrefix: string
    sharePageUrl: string
    directDownloadUrl: string
    expiresAt: number
    maxDownloads: number | null
  }> {
    const resp = await this.requestJson<{
      ok: boolean
      share: Required<
        Pick<
          DeliveryRemoteShareInfo,
          'id' | 'token' | 'tokenPrefix' | 'sharePageUrl' | 'directDownloadUrl' | 'expiresAt'
        >
      > &
        DeliveryRemoteShareInfo
    }>(`/api/files/${encodeURIComponent(input.deliveryFileId)}/shares`, {
      method: 'POST',
      ownerId: input.ownerId,
      body: JSON.stringify({
        ttlSeconds: input.ttlSeconds ?? this.defaultShareTtlSeconds,
        maxDownloads:
          input.maxDownloads !== undefined ? input.maxDownloads : this.defaultMaxDownloads,
        revokeExisting: Boolean(input.revokeExisting),
      }),
    })

    return {
      shareId: resp.share.id,
      token: resp.share.token,
      tokenPrefix: resp.share.tokenPrefix,
      sharePageUrl: resp.share.sharePageUrl,
      directDownloadUrl: resp.share.directDownloadUrl,
      expiresAt: resp.share.expiresAt,
      maxDownloads: resp.share.maxDownloads,
    }
  }

  /**
   * 按分享 Token 立即撤销下载入口。
   */
  async revokeShareByToken(input: {
    ownerId: string
    token: string
    reason?: string
  }): Promise<DeliveryRemoteShareInfo> {
    const resp = await this.requestJson<{ ok: boolean; share: DeliveryRemoteShareInfo }>(
      `/api/shares/${encodeURIComponent(input.token)}/revoke`,
      {
        method: 'POST',
        ownerId: input.ownerId,
        body: JSON.stringify({ reason: input.reason ?? 'qq_user_revoke' }),
      },
    )
    return resp.share
  }

  /**
   * 按分享记录 ID (`shr_xxx`) 立即撤销下载入口（无需持有明文 Token）。
   */
  async revokeShareById(input: {
    ownerId: string
    shareId: string
    reason?: string
  }): Promise<DeliveryRemoteShareInfo> {
    const resp = await this.requestJson<{ ok: boolean; share: DeliveryRemoteShareInfo }>(
      `/api/shares/id/${encodeURIComponent(input.shareId)}/revoke`,
      {
        method: 'POST',
        ownerId: input.ownerId,
        body: JSON.stringify({ reason: input.reason ?? 'qq_user_revoke' }),
      },
    )
    return resp.share
  }

  /**
   * 删除或撤销整个远程交付文件（级联失效全部关联下载链接并清理私有 R2 对象）。
   */
  async deleteFile(input: { ownerId: string; deliveryFileId: string }): Promise<{ deleted: boolean }> {
    const resp = await this.requestJson<{ ok: boolean; deleted: boolean }>(
      `/api/files/${encodeURIComponent(input.deliveryFileId)}`,
      {
        method: 'DELETE',
        ownerId: input.ownerId,
      },
    )
    return { deleted: resp.deleted }
  }

  /**
   * 查询远程交付文件的当前生命周期状态、活跃分享与版本列表。
   */
  async getFileStatus(input: {
    ownerId: string
    deliveryFileId: string
  }): Promise<DeliveryFileStatusDetail> {
    const resp = await this.requestJson<{
      ok: boolean
      file: DeliveryRemoteFileInfo
      shares: DeliveryRemoteShareInfo[]
      versions: DeliveryFileStatusDetail['versions']
    }>(`/api/files/${encodeURIComponent(input.deliveryFileId)}`, {
      method: 'GET',
      ownerId: input.ownerId,
    })
    return {
      file: resp.file,
      shares: resp.shares,
      versions: resp.versions,
    }
  }

  private async requestJson<T>(
    path: string,
    options: { method: string; ownerId: string; body?: string },
  ): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.apiKey}`,
        'X-Owner-Id': options.ownerId,
        Accept: 'application/json',
      }
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json'
      }

      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: options.method,
        headers,
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal: controller.signal,
      })

      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
      if (!res.ok) {
        const errMsg =
          typeof data['message'] === 'string'
            ? data['message']
            : `Delivery Engine 请求失败 (HTTP ${res.status})`
        throw new Error(errMsg)
      }
      return data as unknown as T
    } finally {
      clearTimeout(timer)
    }
  }
}

function formatHumanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

/**
 * 格式化发送至 QQ 私聊 (`c2c`) 或群聊 (`group`) 的安全下载入口卡片文本。
 * 统一引导至 `/s/<token>` 落地页，确保 QQ 链接安全扫描器预览时不消耗下载次数。
 */
export function formatQQDeliveryLinkCard(
  receipt: DeliveredShareReceipt,
  caption?: string,
): string {
  const shareHours = Math.max(1, Math.round((receipt.shareExpiresAt - Date.now()) / 3_600_000))
  const lines: string[] = []
  if (caption?.trim()) {
    lines.push(caption.trim(), '')
  }
  lines.push(
    `文件已生成并通过安全校验：${receipt.filename}`,
    `- 格式 / 大小：${receipt.format.toUpperCase()} · ${formatHumanSize(receipt.sizeBytes)}`,
    `- 下载入口：${receipt.sharePageUrl}`,
    `- 有效期：分享链接 ${shareHours} 小时内有效（原始文件保留 7 天）`,
    `- SHA-256：${receipt.sha256.slice(0, 16)}…`,
  )
  return lines.join('\n')
}
