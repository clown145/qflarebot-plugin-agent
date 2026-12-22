/**
 * Xiaoman Artifact Engine V1.0 — 跨格式转换器 (`ArtifactConverter`)
 *
 * 严格遵循开发纪律第 7 条与架构约束 1：
 * - **Gotenberg / LibreOffice 独立部署**：绝不将重型原生依赖塞入 Cloudflare Worker；
 * - Worker 通过 HTTP multipart/form-data 调用独立 Gotenberg（`/forms/libreoffice/convert` 或 `/forms/chromium/convert/html`）
 *   或独立 Artifact Microservice（`/v1/convert`）完成高保真 DOCX / PPTX / XLSX / HTML → PDF 转换；
 * - 当未配置外部 Gotenberg 服务时（如本地离线测试或轻量部署），提供确定性的高可读原生结构化 PDF 降级转换，
 *   先用源格式 `Provider.read()` 提取完整章节、幻灯片、工作表与表格，再交由 `PdfProvider.create()` 渲染为标准中文 PDF，
 *   并在返回的 `convertedVia` 元信息中如实标注转换通道。
 */
import { validateFetchUrl } from '../tools/http/url-safety.js'
import { sanitizeArtifactFilename } from './security.js'
import type { ArtifactRegistry } from './registry.js'
import type {
  ArtifactFormat,
  ArtifactReadResult,
  DocxBlockSpec,
  PdfCreateSpec,
} from './types.js'

export interface ArtifactConverterConfig {
  /** 独立部署的 Gotenberg 服务地址，例如 `https://gotenberg.example.com` */
  gotenbergUrl?: string
  /** 独立部署的 Xiaoman Artifact Worker 微服务地址 */
  artifactWorkerUrl?: string
  /** 访问独立转换服务的 Bearer Token */
  apiKey?: string
  /** 转换请求超时（毫秒，默认 25000） */
  timeoutMs?: number
  /** 允许本地联调时访问 localhost Gotenberg（生产环境默认 false 启用 SSRF 校验） */
  allowLocalhost?: boolean
  fetchImpl?: typeof fetch
}

export interface ConvertArtifactInput {
  sourceFormat: ArtifactFormat | 'html'
  targetFormat: 'pdf'
  bytes: Uint8Array
  sourceFilename: string
  targetFilename?: string
}

export interface ConvertArtifactOutput {
  format: 'pdf'
  mimeType: 'application/pdf'
  filename: string
  bytes: Uint8Array
  convertedVia: 'gotenberg' | 'artifact-worker' | 'native-structured-fallback'
  warnings: string[]
}

export class ArtifactConverter {
  private readonly fetchImpl: typeof fetch

  constructor(
    private readonly registry: ArtifactRegistry,
    private readonly config: ArtifactConverterConfig = {},
  ) {
    const impl = config.fetchImpl ?? fetch
    this.fetchImpl = (input, init) => impl(input, init)
  }

  async convert(input: ConvertArtifactInput): Promise<ConvertArtifactOutput> {
    if (input.targetFormat !== 'pdf') {
      throw new Error(`当前仅支持转换为 PDF 格式（收到目标格式：${String(input.targetFormat)}）`)
    }

    const outFilename = sanitizeArtifactFilename(
      input.targetFilename ?? input.sourceFilename,
      'pdf',
    )

    if (input.sourceFormat === 'pdf') {
      return {
        format: 'pdf',
        mimeType: 'application/pdf',
        filename: outFilename,
        bytes: input.bytes,
        convertedVia: 'native-structured-fallback',
        warnings: [],
      }
    }

    const warnings: string[] = []
    const timeoutMs = this.config.timeoutMs ?? 25_000

    // 1. 优先调度独立 Xiaoman Artifact Worker 微服务 (/v1/convert)
    if (this.config.artifactWorkerUrl?.trim()) {
      try {
        const bytes = await this.callArtifactWorker(input, timeoutMs)
        return {
          format: 'pdf',
          mimeType: 'application/pdf',
          filename: outFilename,
          bytes,
          convertedVia: 'artifact-worker',
          warnings,
        }
      } catch (error) {
        warnings.push(
          `独立 Artifact Worker 转换失败，尝试备用通道：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    // 2. 调度独立 Gotenberg 服务（LibreOffice / Chromium 路由）
    if (this.config.gotenbergUrl?.trim()) {
      try {
        const bytes = await this.callGotenberg(input, timeoutMs)
        return {
          format: 'pdf',
          mimeType: 'application/pdf',
          filename: outFilename,
          bytes,
          convertedVia: 'gotenberg',
          warnings,
        }
      } catch (error) {
        warnings.push(
          `Gotenberg 服务转换失败，已降级为内置结构化 PDF 渲染：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    // 3. 结构化原生 PDF 兜底转换（读取源文档真实章节/幻灯片/工作表后排版为 PDF 1.7）
    const pdfBytes = await this.convertViaStructuredFallback(input)
    return {
      format: 'pdf',
      mimeType: 'application/pdf',
      filename: outFilename,
      bytes: pdfBytes,
      convertedVia: 'native-structured-fallback',
      warnings,
    }
  }

  private assertEndpointAllowed(baseUrl: string): string {
    const cleaned = baseUrl.trim().replace(/\/+$/, '')
    if (!this.config.allowLocalhost) {
      const ssrf = validateFetchUrl(cleaned)
      if (ssrf) {
        throw new Error(`外部转换服务地址未通过安全校验：${ssrf}`)
      }
    }
    return cleaned
  }

  private async callGotenberg(input: ConvertArtifactInput, timeoutMs: number): Promise<Uint8Array> {
    const base = this.assertEndpointAllowed(this.config.gotenbergUrl!)
    const route =
      input.sourceFormat === 'html'
        ? '/forms/chromium/convert/html'
        : '/forms/libreoffice/convert'

    const form = new FormData()
    const uploadName =
      input.sourceFormat === 'html'
        ? 'index.html'
        : sanitizeArtifactFilename(input.sourceFilename, input.sourceFormat)
    const buffer = input.bytes.slice().buffer
    form.append('files', new Blob([buffer]), uploadName)
    if (input.sourceFormat === 'pptx') {
      form.append('landscape', 'true')
    }

    const headers: Record<string, string> = {}
    if (this.config.apiKey?.trim()) {
      headers['authorization'] = `Bearer ${this.config.apiKey.trim()}`
    }

    const res = await this.fetchImpl(`${base}${route}`, {
      method: 'POST',
      headers,
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(`Gotenberg HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`)
    }

    const out = new Uint8Array(await res.arrayBuffer())
    if (out.byteLength < 8 || out[0] !== 0x25 || out[1] !== 0x50) {
      throw new Error('Gotenberg 返回内容不是有效 PDF 文件')
    }
    return out
  }

  private async callArtifactWorker(
    input: ConvertArtifactInput,
    timeoutMs: number,
  ): Promise<Uint8Array> {
    const base = this.assertEndpointAllowed(this.config.artifactWorkerUrl!)
    const form = new FormData()
    const buffer = input.bytes.slice().buffer
    form.append('file', new Blob([buffer]), input.sourceFilename)
    form.append('sourceFormat', input.sourceFormat)
    form.append('targetFormat', input.targetFormat)

    const headers: Record<string, string> = {}
    if (this.config.apiKey?.trim()) {
      headers['authorization'] = `Bearer ${this.config.apiKey.trim()}`
    }

    const res = await this.fetchImpl(`${base}/v1/convert`, {
      method: 'POST',
      headers,
      body: form,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      throw new Error(
        `Artifact Worker HTTP ${res.status}${errText ? `: ${errText.slice(0, 200)}` : ''}`,
      )
    }
    const out = new Uint8Array(await res.arrayBuffer())
    if (out.byteLength < 8 || out[0] !== 0x25 || out[1] !== 0x50) {
      throw new Error('Artifact Worker 返回内容不是有效 PDF 文件')
    }
    return out
  }

  private async convertViaStructuredFallback(input: ConvertArtifactInput): Promise<Uint8Array> {
    const pdfProvider = this.registry.require('pdf')

    if (input.sourceFormat === 'html') {
      const rawHtml = new TextDecoder().decode(input.bytes)
      const stripped = rawHtml
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<\/(?:p|div|h[1-6]|li|tr)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
      const paragraphs = stripped
        .split('\n')
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
      const spec: PdfCreateSpec = {
        title: input.sourceFilename.replace(/\.[^.]+$/, '') || 'HTML 转换文档',
        showPageNumbers: true,
        blocks: paragraphs.map((text) => ({ type: 'paragraph', text })),
      }
      const created = await pdfProvider.create({ format: 'pdf', spec })
      return created.bytes
    }

    const sourceProvider = this.registry.require(input.sourceFormat)
    const extracted = await sourceProvider.read({
      format: input.sourceFormat,
      bytes: input.bytes,
      filename: input.sourceFilename,
    })

    const spec = buildPdfSpecFromExtracted(input.sourceFormat, input.sourceFilename, extracted)
    const created = await pdfProvider.create({ format: 'pdf', spec })
    return created.bytes
  }
}

function buildPdfSpecFromExtracted(
  sourceFormat: ArtifactFormat,
  sourceFilename: string,
  extracted: ArtifactReadResult,
): PdfCreateSpec {
  const titleBase = sourceFilename.replace(/\.[^.]+$/, '').trim() || '文档导出'
  const blocks: DocxBlockSpec[] = []

  if (sourceFormat === 'pptx' && extracted.slides?.length) {
    for (let i = 0; i < extracted.slides.length; i++) {
      const slide = extracted.slides[i]!
      if (i > 0) blocks.push({ type: 'pageBreak' })
      blocks.push({
        type: 'heading',
        level: 1,
        text: slide.title || `第 ${slide.page} 页`,
      })
      if (slide.texts.length > 0) {
        blocks.push({
          type: 'bulletList',
          items: slide.texts,
        })
      }
      if (slide.notes) {
        blocks.push({
          type: 'callout',
          title: '演讲备注',
          text: slide.notes,
        })
      }
    }
    for (const tbl of extracted.tables ?? []) {
      blocks.push({ type: 'table', table: tbl })
    }
    return {
      title: titleBase,
      pageSize: 'Slide16x9',
      showPageNumbers: true,
      ...(extracted.headerText ? { headerText: extracted.headerText } : {}),
      blocks,
    }
  }

  if (sourceFormat === 'xlsx' && extracted.sheets?.length) {
    for (let sIdx = 0; sIdx < extracted.sheets.length; sIdx++) {
      const sheet = extracted.sheets[sIdx]!
      if (sIdx > 0) blocks.push({ type: 'pageBreak' })
      blocks.push({
        type: 'heading',
        level: 1,
        text: `工作表：${sheet.name}`,
      })
      if (sheet.rows.length > 0) {
        const headers = (sheet.rows[0] ?? []).map((cell) => (cell === null ? '' : String(cell)))
        const bodyRows = sheet.rows
          .slice(1)
          .map((row) => row.map((cell) => (cell === null ? '' : String(cell))))
        blocks.push({
          type: 'table',
          table: {
            headers: headers.length ? headers : ['数据'],
            rows: bodyRows,
          },
        })
      }
    }
    return {
      title: titleBase,
      pageSize: 'A4',
      showPageNumbers: true,
      blocks,
    }
  }

  // DOCX 或通用文档结构映射
  if (extracted.sections?.length) {
    for (const sec of extracted.sections) {
      if (sec.heading) {
        const lvl = Math.max(1, Math.min(4, sec.level)) as 1 | 2 | 3 | 4
        blocks.push({ type: 'heading', level: lvl, text: sec.heading })
      }
      for (const para of sec.content.split('\n').map((l) => l.trim()).filter(Boolean)) {
        blocks.push({ type: 'paragraph', text: para })
      }
    }
  } else if (extracted.text.trim()) {
    for (const para of extracted.text.split('\n').map((l) => l.trim()).filter(Boolean)) {
      blocks.push({ type: 'paragraph', text: para })
    }
  }

  for (const tbl of extracted.tables ?? []) {
    blocks.push({ type: 'table', table: tbl })
  }

  return {
    title: titleBase,
    pageSize: 'A4',
    showPageNumbers: true,
    ...(extracted.headerText ? { headerText: extracted.headerText } : {}),
    ...(extracted.footerText ? { footerText: extracted.footerText } : {}),
    blocks,
  }
}
