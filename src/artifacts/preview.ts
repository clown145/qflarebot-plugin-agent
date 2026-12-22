/**
 * Xiaoman Artifact Engine V1.0 — 文档预览与渲染快照器 (`ArtifactPreview`)
 *
 * 支持双通道预览与视觉质检输入：
 * 1. 当配置了独立 `artifactWorkerUrl` 时，先将 DOCX/PPTX/XLSX 转成 PDF 并渲染页面 PNG 截图，
 *    将预览图片持久化至私有 R2（`previews/{userId}/{artifactId}/v{ver}/page-{n}.png`）；
 * 2. 未配置外部渲染服务时，结合 `ArtifactConverter`（转 PDF 核验分页）与对应 `Provider.preview()`
 *    产出每页/每张幻灯片/每个工作表的结构化版面预览摘要。
 */
import { validateFetchUrl } from '../tools/http/url-safety.js'
import { base64ToUint8 } from './binary.js'
import type { ArtifactConverter } from './converter.js'
import type { ArtifactRegistry } from './registry.js'
import { buildPreviewR2Key } from './security.js'
import type { ArtifactStorage } from './storage.js'
import type { ArtifactFormat, PreviewPageItem, PreviewResult } from './types.js'

export interface ArtifactPreviewConfig {
  artifactWorkerUrl?: string
  apiKey?: string
  timeoutMs?: number
  allowLocalhost?: boolean
  fetchImpl?: typeof fetch
}

export class ArtifactPreview {
  private readonly fetchImpl: typeof fetch

  constructor(
    private readonly registry: ArtifactRegistry,
    private readonly converter: ArtifactConverter,
    private readonly storage?: ArtifactStorage,
    private readonly config: ArtifactPreviewConfig = {},
  ) {
    const impl = config.fetchImpl ?? fetch
    this.fetchImpl = (input, init) => impl(input, init)
  }

  async generatePreview(input: {
    format: ArtifactFormat
    bytes: Uint8Array
    filename?: string
    maxPages?: number
    persistFor?: { userId: string; artifactId: string; version: number }
  }): Promise<PreviewResult & { renderedPdfBytes?: Uint8Array }> {
    const maxPages = Math.max(1, Math.min(20, input.maxPages ?? 5))

    // 1. 若配置了独立 Artifact Worker，尝试调用远程真实页面渲染截图接口 (/v1/render-preview)
    if (this.config.artifactWorkerUrl?.trim()) {
      try {
        const remote = await this.callRemoteRenderPreview(input.format, input.bytes, maxPages)
        const pages = await this.maybePersistPreviewImages(remote.pages, input.persistFor)
        return {
          format: input.format,
          totalItems: remote.totalPages,
          pages,
          renderedVia: 'artifact-worker',
          ...(remote.pdfBytes ? { renderedPdfBytes: remote.pdfBytes } : {}),
        }
      } catch {
        // 降级至本地 Provider + PDF 转换预览
      }
    }

    // 2. 调用对应 Provider 的原生结构化预览
    const provider = this.registry.require(input.format)
    const basePreview = await provider.preview({
      format: input.format,
      bytes: input.bytes,
      ...(input.filename ? { filename: input.filename } : {}),
      maxPages,
    })

    // 对非 PDF 文档（特别是 Word 与 PPT），同时生成渲染 PDF 以核对实际分页与版面尺寸
    let renderedPdfBytes: Uint8Array | undefined
    if (input.format !== 'pdf' && this.registry.has('pdf')) {
      try {
        const converted = await this.converter.convert({
          sourceFormat: input.format,
          targetFormat: 'pdf',
          bytes: input.bytes,
          sourceFilename: input.filename ?? `preview.${input.format}`,
        })
        renderedPdfBytes = converted.bytes
      } catch {
        // 转换辅助失败不阻断结构化预览
      }
    }

    return {
      ...basePreview,
      ...(renderedPdfBytes ? { renderedPdfBytes } : {}),
    }
  }

  private async maybePersistPreviewImages(
    pages: PreviewPageItem[],
    persistFor?: { userId: string; artifactId: string; version: number },
  ): Promise<PreviewPageItem[]> {
    if (!this.storage || !persistFor) return pages
    const out: PreviewPageItem[] = []
    for (const page of pages) {
      if (!page.imageBase64) {
        out.push(page)
        continue
      }
      const r2Key = buildPreviewR2Key({
        userId: persistFor.userId,
        artifactId: persistFor.artifactId,
        version: persistFor.version,
        page: page.pageNumber,
      })
      try {
        await this.storage.putBinary({
          r2Key,
          bytes: base64ToUint8(page.imageBase64),
          contentType: 'image/png',
        })
        out.push({ ...page, previewR2Key: r2Key })
      } catch {
        out.push(page)
      }
    }
    return out
  }

  private async callRemoteRenderPreview(
    format: ArtifactFormat,
    bytes: Uint8Array,
    maxPages: number,
  ): Promise<{ totalPages: number; pages: PreviewPageItem[]; pdfBytes?: Uint8Array }> {
    const base = this.config.artifactWorkerUrl!.trim().replace(/\/+$/, '')
    if (!this.config.allowLocalhost) {
      const ssrf = validateFetchUrl(base)
      if (ssrf) throw new Error(`预览服务地址被拒绝：${ssrf}`)
    }

    const form = new FormData()
    const buffer = bytes.slice().buffer
    form.append('file', new Blob([buffer]), `source.${format}`)
    form.append('format', format)
    form.append('maxPages', String(maxPages))

    const headers: Record<string, string> = {}
    if (this.config.apiKey?.trim()) {
      headers['authorization'] = `Bearer ${this.config.apiKey.trim()}`
    }

    const res = await this.fetchImpl(`${base}/v1/render-preview`, {
      method: 'POST',
      headers,
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 25_000),
    })
    if (!res.ok) {
      throw new Error(`Render Preview HTTP ${res.status}`)
    }
    const data = (await res.json()) as {
      totalPages?: number
      pdfBase64?: string
      pages?: Array<{
        pageNumber: number
        title?: string
        summary?: string
        widthPt?: number
        heightPt?: number
        imageBase64?: string
      }>
    }

    const pages: PreviewPageItem[] = (data.pages ?? []).map((p) => ({
      pageNumber: p.pageNumber,
      ...(p.title ? { title: p.title } : {}),
      summary: p.summary ?? `第 ${p.pageNumber} 页渲染预览`,
      ...(p.widthPt ? { widthPt: p.widthPt } : {}),
      ...(p.heightPt ? { heightPt: p.heightPt } : {}),
      ...(p.imageBase64 ? { imageBase64: p.imageBase64 } : {}),
    }))

    return {
      totalPages: data.totalPages ?? pages.length,
      pages,
      ...(data.pdfBase64 ? { pdfBytes: base64ToUint8(data.pdfBase64) } : {}),
    }
  }
}
