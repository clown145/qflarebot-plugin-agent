/**
 * Xiaoman Artifact Engine V1.0 — 独立文件质量检查与受控自动修复器 (`ArtifactValidator`)
 *
 * 严格落实任务书第六节 & 架构建议第 3 条：
 * 1. 质量检查绝不只检查文件是否存在或包结构是否能解压：
 *    - **Word (`.docx`)**：ZIP 完整性、OOXML 语法与安全（防 XXE/宏注入）、标题层级连续性、页面尺寸、页边距、中英双槽字体、图片尺寸与完整性、表格列宽溢出、尾部空白页、页眉页脚关系；
 *    - **PDF (`.pdf`)**：`%PDF-` 头与 `%%EOF` 尾、交叉引用流、页数、MediaBox 页面尺寸与内容越界、文本可提取性、图片 XObject 尺寸、空白页检测、中西文字体字典完整性；
 *    - **PPT (`.pptx`)**：幻灯片页数、`<p:sldSz>` 尺寸、所有元素 AABB 边界越界检测、文本框容量溢出、图片宽高比失真、元素两两重叠检测、中文字体兼容、图表 XML 与引用完整性；
 *    - **Excel (`.xlsx`)**：工作簿关系与打开完整性、Sheet 完整性、公式语法与单元格引用区间有效性、公式错误值（`#REF!` / `#DIV/0!` / `#VALUE!` / `#NAME?` 等）扫描、样式索引与数字格式、数据完整性、图表存在性、异常大面积空白区检测。
 * 2. **真实渲染级联校验（Render Verification）**：
 *    - 针对 Word 与 PPT，除 OOXML 结构校验外，自动通过 `ArtifactConverter`（优先调度独立 Artifact Worker / Gotenberg LibreOffice，未配置时走结构化 PDF 渲染器）转换为 PDF，并对渲染产出的 PDF 二次执行页面尺寸、页数一致性、空白页与文本提取校验；
 *    - 若配置了独立渲染截图服务（`ArtifactPreview` 远程 `/v1/render-preview`），进一步核验渲染出的 PNG 页面截图魔数、分辨率与非空白像素体积。
 * 3. **受控自动修复闭环（Bounded Auto-Repair）**：
 *    - `Generate → Validate → Find Issues → Repair → Validate Again → Pass / Fail`
 *    - 严格限制最大修复次数（默认 `2`，硬上限 `5`），杜绝死循环；
 *    - 对于无法自动修复的错误，如实返回 `valid: false` 与具体 `issues`，绝不伪造通过结果。
 */
import { base64ToUint8, parseImageHeader } from './binary.js'
import type { ArtifactConverter } from './converter.js'
import type { ArtifactPreview } from './preview.js'
import type { ArtifactRegistry } from './registry.js'
import { DEFAULT_MAX_ARTIFACT_BYTES } from './security.js'
import type { ArtifactValidatorLike } from './service.js'
import type {
  ArtifactFormat,
  ArtifactValidateInput,
  ValidationIssue,
  ValidationResult,
} from './types.js'

export interface ArtifactValidatorOptions {
  registry: ArtifactRegistry
  converter?: ArtifactConverter
  previewer?: ArtifactPreview
  /** 是否对 DOCX / PPTX 执行转 PDF 渲染级联校验（默认 true） */
  enableRenderVerification?: boolean
  /** 自动修复默认最大尝试次数（默认 2，硬上限 5） */
  defaultMaxRepairAttempts?: number
}

const HARD_MAX_REPAIR_ATTEMPTS = 5

export class ArtifactValidator implements ArtifactValidatorLike {
  private readonly registry: ArtifactRegistry
  private readonly converter: ArtifactConverter | undefined
  private readonly previewer: ArtifactPreview | undefined
  private readonly enableRenderVerification: boolean
  private readonly defaultMaxRepairAttempts: number

  constructor(options: ArtifactValidatorOptions) {
    this.registry = options.registry
    this.converter = options.converter
    this.previewer = options.previewer
    this.enableRenderVerification = options.enableRenderVerification ?? true
    this.defaultMaxRepairAttempts = Math.max(
      0,
      Math.min(HARD_MAX_REPAIR_ATTEMPTS, options.defaultMaxRepairAttempts ?? 2),
    )
  }

  async validate(input: ArtifactValidateInput): Promise<ValidationResult> {
    const checkedAt = Date.now()
    const envelopeIssues = this.checkBinaryEnvelope(input.format, input.bytes)
    if (envelopeIssues.some((issue) => issue.severity === 'error')) {
      return {
        valid: false,
        format: input.format,
        score: 0,
        issues: envelopeIssues,
        stats: {
          byteSize: input.bytes.byteLength,
          envelopeValid: false,
        },
        checkedAt,
      }
    }

    const provider = this.registry.require(input.format)

    // 1. 准备渲染 PDF（若开启渲染级联校验且目标为 Word / PPT）
    let renderedPdfBytes = input.renderedPdfBytes
    let renderedVia: string | undefined
    let previewSnapshotsChecked = 0
    const renderIssues: ValidationIssue[] = []

    if (
      this.enableRenderVerification &&
      (input.format === 'docx' || input.format === 'pptx') &&
      !renderedPdfBytes
    ) {
      // 若配置了远程渲染预览服务，优先获取真实 LibreOffice + pdftoppm 页面截图与 PDF
      if (this.previewer) {
        try {
          const preview = await this.previewer.generatePreview({
            format: input.format,
            bytes: input.bytes,
            ...(input.filename ? { filename: input.filename } : {}),
            maxPages: 10,
          })
          if (preview.renderedPdfBytes) {
            renderedPdfBytes = preview.renderedPdfBytes
            renderedVia = preview.renderedVia
          }
          for (const page of preview.pages) {
            if (!page.imageBase64) continue
            previewSnapshotsChecked += 1
            const imgBytes = base64ToUint8(page.imageBase64)
            const dims = parseImageHeader(imgBytes)
            if (!dims || dims.widthPx <= 0 || dims.heightPx <= 0) {
              renderIssues.push({
                code: 'RENDER_SNAPSHOT_CORRUPT',
                severity: 'error',
                message: `第 ${page.pageNumber} 页渲染截图损坏，无法解析图像尺寸`,
                location: `page:${page.pageNumber}`,
              })
            } else if (imgBytes.byteLength < 120) {
              renderIssues.push({
                code: 'RENDER_SNAPSHOT_BLANK',
                severity: 'warning',
                message: `第 ${page.pageNumber} 页渲染截图体积异常偏小，疑似空白渲染页`,
                location: `page:${page.pageNumber}`,
              })
            }
          }
        } catch {
          // 预览通道异常时继续走 Converter 校验
        }
      }

      if (!renderedPdfBytes && this.converter && this.registry.has('pdf')) {
        try {
          const converted = await this.converter.convert({
            sourceFormat: input.format,
            targetFormat: 'pdf',
            bytes: input.bytes,
            sourceFilename: input.filename ?? `render-check.${input.format}`,
          })
          renderedPdfBytes = converted.bytes
          renderedVia = converted.convertedVia
        } catch (error) {
          renderIssues.push({
            code: 'RENDER_PDF_CONVERSION_FAILED',
            severity: 'warning',
            message: `转 PDF 渲染核验未能完成：${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
    }

    // 2. 执行格式专属 Provider 深度结构/排版校验
    const baseResult = await provider.validate({
      format: input.format,
      bytes: input.bytes,
      ...(input.filename ? { filename: input.filename } : {}),
      ...(renderedPdfBytes ? { renderedPdfBytes } : {}),
    })

    // 3. 对渲染出的 PDF 执行二次版面与文本提取核验
    const extraStats: Record<string, number | string | boolean> = {}
    if (renderedPdfBytes && input.format !== 'pdf' && this.registry.has('pdf')) {
      const pdfProvider = this.registry.require('pdf')
      const pdfVal = await pdfProvider.validate({
        format: 'pdf',
        bytes: renderedPdfBytes,
        filename: `${input.filename ?? input.format}.rendered.pdf`,
      })
      const pdfRead = await pdfProvider
        .read({
          format: 'pdf',
          bytes: renderedPdfBytes,
        })
        .catch(() => null)

      extraStats['renderedPdfValid'] = pdfVal.valid
      extraStats['renderedPdfByteSize'] = renderedPdfBytes.byteLength
      if (renderedVia) extraStats['renderedVia'] = renderedVia
      if (previewSnapshotsChecked > 0) {
        extraStats['previewSnapshotsChecked'] = previewSnapshotsChecked
      }
      if (pdfRead?.pageCount !== undefined) {
        extraStats['renderedPdfPages'] = pdfRead.pageCount
      }

      if (!pdfVal.valid) {
        renderIssues.push({
          code: 'RENDER_PDF_INVALID',
          severity: 'error',
          message: `文档渲染为 PDF 后未通过版面校验：${pdfVal.issues.map((i) => i.message).join('；')}`,
        })
      }

      if (pdfRead) {
        if ((pdfRead.pageCount ?? 0) === 0) {
          renderIssues.push({
            code: 'RENDER_PDF_ZERO_PAGES',
            severity: 'error',
            message: '文档渲染为 PDF 后页数为 0',
          })
        }
        // PPTX 幻灯片数应与渲染 PDF 页数一致（允许自动续页，但不应少于幻灯片数）
        const slideCount = Number(baseResult.stats['slideCount'] ?? 0)
        if (
          input.format === 'pptx' &&
          slideCount > 0 &&
          pdfRead.pageCount !== undefined &&
          pdfRead.pageCount < slideCount
        ) {
          renderIssues.push({
            code: 'RENDER_PPTX_PAGE_MISMATCH',
            severity: 'warning',
            message: `PPT 共 ${slideCount} 页，但渲染 PDF 仅生成 ${pdfRead.pageCount} 页，可能存在空白或丢失页`,
          })
        }
        if (!pdfRead.text.trim()) {
          renderIssues.push({
            code: 'RENDER_PDF_NO_TEXT',
            severity: 'warning',
            message: '文档渲染为 PDF 后未能提取到可读文本，请检查字体映射或纯图片内容',
          })
        }
      }
    }

    const mergedIssues = [...envelopeIssues, ...baseResult.issues, ...renderIssues]
    const errorCount = mergedIssues.filter((i) => i.severity === 'error').length
    const warningCount = mergedIssues.filter((i) => i.severity === 'warning').length
    const penalty = errorCount * 30 + warningCount * 6
    const score = Math.max(0, Math.min(100, Math.min(baseResult.score, 100 - penalty)))

    return {
      valid: baseResult.valid && errorCount === 0,
      format: input.format,
      score,
      issues: mergedIssues,
      stats: {
        ...baseResult.stats,
        ...extraStats,
      },
      checkedAt,
    }
  }

  /**
   * 受控自动修复闭环：
   * `Validate → Find Issues → Repair → Validate Again → Pass / Fail`
   */
  async validateAndRepair(input: {
    format: ArtifactFormat
    bytes: Uint8Array
    filename: string
    maxAttempts?: number
  }): Promise<{
    bytes: Uint8Array
    validation: ValidationResult
    repaired: boolean
    attempts: number
  }> {
    const maxAttempts = Math.max(
      0,
      Math.min(HARD_MAX_REPAIR_ATTEMPTS, input.maxAttempts ?? this.defaultMaxRepairAttempts),
    )

    let currentBytes = input.bytes
    let validation = await this.validate({
      format: input.format,
      bytes: currentBytes,
      filename: input.filename,
    })

    const provider = this.registry.require(input.format)
    if (!provider.repair || maxAttempts === 0) {
      return { bytes: currentBytes, validation, repaired: false, attempts: 0 }
    }

    let attempts = 0
    let repaired = false

    while (
      attempts < maxAttempts &&
      validation.issues.some((issue) => issue.autoRepairable || issue.severity === 'error')
    ) {
      attempts += 1
      const candidate = await provider
        .repair({
          format: input.format,
          bytes: currentBytes,
          filename: input.filename,
          issues: validation.issues,
          attempt: attempts,
        })
        .catch(() => null)

      if (!candidate || areBytesIdentical(currentBytes, candidate)) {
        // Provider 明确表示当前问题不可自动修复，立即退出循环，不伪造通过结果
        break
      }

      currentBytes = candidate
      repaired = true
      validation = await this.validate({
        format: input.format,
        bytes: currentBytes,
        filename: input.filename,
      })

      if (validation.valid && !validation.issues.some((i) => i.autoRepairable)) {
        break
      }
    }

    return {
      bytes: currentBytes,
      validation,
      repaired,
      attempts,
    }
  }

  private checkBinaryEnvelope(format: ArtifactFormat, bytes: Uint8Array): ValidationIssue[] {
    const issues: ValidationIssue[] = []
    if (!bytes || bytes.byteLength === 0) {
      issues.push({
        code: 'EMPTY_FILE',
        severity: 'error',
        message: '生成的文件字节为空（0 bytes）',
      })
      return issues
    }

    if (bytes.byteLength > DEFAULT_MAX_ARTIFACT_BYTES) {
      issues.push({
        code: 'FILE_TOO_LARGE',
        severity: 'error',
        message: `文件体积（${bytes.byteLength} bytes）超出系统安全上限（${DEFAULT_MAX_ARTIFACT_BYTES} bytes）`,
      })
    }

    if (format === 'pdf') {
      const isPdf =
        bytes.byteLength >= 5 &&
        bytes[0] === 0x25 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x44 &&
        bytes[3] === 0x46 &&
        bytes[4] === 0x2d
      if (!isPdf) {
        issues.push({
          code: 'INVALID_PDF_MAGIC',
          severity: 'error',
          message: '文件头部缺少 %PDF- 签名，已损坏或不是合法 PDF 文件',
        })
      }
    } else {
      const isZip =
        bytes.byteLength >= 4 &&
        bytes[0] === 0x50 &&
        bytes[1] === 0x4b &&
        bytes[2] === 0x03 &&
        bytes[3] === 0x04
      if (!isZip) {
        issues.push({
          code: 'INVALID_OOXML_ZIP_MAGIC',
          severity: 'error',
          message: `${format.toUpperCase()} 文件头部缺少 PKZIP 签名，OOXML 压缩包损坏`,
        })
      }
    }

    return issues
  }
}

function areBytesIdentical(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}
