/**
 * Xiaoman Artifact Engine V1.0 — DocxProvider (WordprocessingML / OOXML)
 *
 * 支持能力：
 * - 创建标准 DOCX 文档（A4 / Letter / 自定义尺寸、页边距、行距、中英双字体槽兼容）
 * - 标题、副标题、多级标题（H1–H4 含大纲级别）、正文段落、项目符号列表、编号列表、提示框
 * - 自动目录（TOC 域 + 预置书签超链接锚点，打开即见完整章节目录）
 * - 数据表格（自动限制列宽总和 ≤ 版心可用宽度防溢出、首行跨页重复表头、主题配色边框）
 * - 内嵌图片（自动解析 PNG/JPEG 像素头并等比缩放防失真）与超链接
 * - 页眉、页脚与自动页码（`PAGE / NUMPAGES`）
 * - 模板变量填充（支持跨碎片化 `<w:r><w:t>` Run 合并替换）
 * - 已有 DOCX 读取、结构提取、原地编辑、10 项深度质量检查与受控自动修复
 */
import {
  base64ToUint8,
  escapeXml,
  fitAspectRatio,
  parseImageHeader,
  unescapeXml,
  utf8Decode,
} from '../binary.js'
import {
  ARTIFACT_MIME_TYPES,
  type ArtifactCreateInput,
  type ArtifactEditInput,
  type ArtifactImageAsset,
  type ArtifactPreviewInput,
  type ArtifactProvider,
  type ArtifactReadInput,
  type ArtifactReadResult,
  type ArtifactRepairInput,
  type ArtifactResult,
  type ArtifactValidateInput,
  type DocxBlockSpec,
  type DocxCreateSpec,
  type DocxTableSpec,
  type ExtractedSection,
  type ExtractedTable,
  type PreviewResult,
  type ValidationIssue,
  type ValidationResult,
} from '../types.js'
import { inspectOoxmlEntriesSecurity, sanitizeArtifactFilename } from '../security.js'
import { createZipArchive, readZipArchive, type ZipInputEntry } from '../zip.js'

/** 1 毫米 = 56.692913 dxa (twips); 1 pt = 20 dxa; 1 pt = 12700 EMU */
const MM_TO_DXA = 56.692913
const PT_TO_EMU = 12700

interface DocxBuildContext {
  fontEastAsia: string
  fontAscii: string
  fontSizeHalfPt: number
  lineSpacingDxa: number
  printableWidthDxa: number
  templateVars: Record<string, string>
  rels: Array<{ id: string; type: string; target: string; external?: boolean }>
  mediaEntries: Array<{ path: string; bytes: Uint8Array; ext: 'png' | 'jpeg' }>
  headings: Array<{ level: 1 | 2 | 3 | 4; text: string; bookmarkName: string; bookmarkId: number }>
  nextRelSeq: number
  nextDocPrId: number
  nextBookmarkId: number
}

function mmToDxa(mm: number): number {
  return Math.max(280, Math.round(mm * MM_TO_DXA))
}

function applyTemplateVars(text: string, vars: Record<string, string>): string {
  if (!Object.keys(vars).length) return text
  return text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (full, key: string) =>
    Object.hasOwn(vars, key) ? String(vars[key] ?? '') : full,
  )
}

function resolvePageGeometry(spec: DocxCreateSpec): {
  widthDxa: number
  heightDxa: number
  topDxa: number
  rightDxa: number
  bottomDxa: number
  leftDxa: number
} {
  let widthDxa = 11906 // A4 210mm
  let heightDxa = 16838 // A4 297mm
  if (spec.pageSize === 'Letter') {
    widthDxa = 12240
    heightDxa = 15840
  } else if (spec.pageSize && typeof spec.pageSize === 'object') {
    widthDxa = mmToDxa(spec.pageSize.widthMm)
    heightDxa = mmToDxa(spec.pageSize.heightMm)
  }

  const margins = spec.marginsMm ?? { top: 25.4, right: 26, bottom: 25.4, left: 26 }
  const topDxa = mmToDxa(margins.top)
  const rightDxa = mmToDxa(margins.right)
  const bottomDxa = mmToDxa(margins.bottom)
  const leftDxa = mmToDxa(margins.left)

  return { widthDxa, heightDxa, topDxa, rightDxa, bottomDxa, leftDxa }
}

export class DocxProvider implements ArtifactProvider<'docx'> {
  readonly format = 'docx' as const

  async create(input: ArtifactCreateInput<'docx'>): Promise<ArtifactResult> {
    const spec = input.spec
    const filename = sanitizeArtifactFilename(input.filename ?? spec.title, 'docx')
    const geo = resolvePageGeometry(spec)
    const printableWidthDxa = Math.max(2880, geo.widthDxa - geo.leftDxa - geo.rightDxa)

    const fontEastAsia = spec.fontEastAsia?.trim() || '微软雅黑'
    const fontAscii = spec.fontAscii?.trim() || 'Calibri'
    const fontSizePt = Math.max(8, Math.min(28, spec.fontSizePt ?? 11))
    const fontSizeHalfPt = Math.round(fontSizePt * 2)
    const lineSpacingDxa = Math.round((spec.lineSpacing ?? 1.5) * 240)
    const templateVars = spec.templateVariables ?? {}

    const ctx: DocxBuildContext = {
      fontEastAsia,
      fontAscii,
      fontSizeHalfPt,
      lineSpacingDxa,
      printableWidthDxa,
      templateVars,
      rels: [
        {
          id: 'rIdStyles',
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
          target: 'styles.xml',
        },
        {
          id: 'rIdNumbering',
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering',
          target: 'numbering.xml',
        },
        {
          id: 'rIdSettings',
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings',
          target: 'settings.xml',
        },
        {
          id: 'rIdFontTable',
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable',
          target: 'fontTable.xml',
        },
      ],
      mediaEntries: [],
      headings: [],
      nextRelSeq: 10,
      nextDocPrId: 1,
      nextBookmarkId: 1,
    }

    const hasHeader = Boolean(spec.headerText?.trim() || spec.title.trim())
    const showPageNumbers = spec.showPageNumbers ?? true
    const hasFooter = Boolean(spec.footerText?.trim() || showPageNumbers)

    if (hasHeader) {
      ctx.rels.push({
        id: 'rIdHeader1',
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header',
        target: 'header1.xml',
      })
    }
    if (hasFooter) {
      ctx.rels.push({
        id: 'rIdFooter1',
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer',
        target: 'footer1.xml',
      })
    }

    // 先扫描所有标题以支持自动目录书签，同时自动归一化跳级标题（如 H1 直接跳 H3 → H2）
    const normalizedBlocks = normalizeHeadingHierarchyInBlocks(spec.blocks ?? [])
    const bodyXmlFragments: string[] = []

    // 文档主标题与副标题
    const resolvedTitle = applyTemplateVars(spec.title.trim() || '未命名文档', templateVars)
    bodyXmlFragments.push(buildStyledParagraphXml('Title', resolvedTitle, ctx, { align: 'center', bold: true }))
    if (spec.subtitle?.trim()) {
      bodyXmlFragments.push(
        buildStyledParagraphXml(
          'Subtitle',
          applyTemplateVars(spec.subtitle.trim(), templateVars),
          ctx,
          { align: 'center' },
        ),
      )
    }

    // 预渲染正文块，使 ctx.headings 完整收集书签信息
    const contentFragments: string[] = []
    for (const block of normalizedBlocks) {
      contentFragments.push(...renderDocxBlock(block, ctx))
    }

    if (spec.includeToc && ctx.headings.length > 0) {
      bodyXmlFragments.push(buildTocXml(ctx))
    }
    bodyXmlFragments.push(...contentFragments)

    // 确保 body 至少包含一个合法段落（空文档无法通过 Word 校验）
    if (bodyXmlFragments.length === 0) {
      bodyXmlFragments.push(buildStyledParagraphXml('Normal', ' ', ctx))
    }

    const sectPrXml = [
      '<w:sectPr>',
      hasHeader ? '<w:headerReference w:type="default" r:id="rIdHeader1"/>' : '',
      hasFooter ? '<w:footerReference w:type="default" r:id="rIdFooter1"/>' : '',
      `<w:pgSz w:w="${geo.widthDxa}" w:h="${geo.heightDxa}"/>`,
      `<w:pgMar w:top="${geo.topDxa}" w:right="${geo.rightDxa}" w:bottom="${geo.bottomDxa}" w:left="${geo.leftDxa}" w:header="708" w:footer="708" w:gutter="0"/>`,
      '</w:sectPr>',
    ]
      .filter(Boolean)
      .join('')

    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
            xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
            xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">
  <w:body>
    ${bodyXmlFragments.join('\n    ')}
    ${sectPrXml}
  </w:body>
</w:document>`

    const zipEntries: ZipInputEntry[] = [
      {
        path: '[Content_Types].xml',
        data: buildContentTypesXml(hasHeader, hasFooter, ctx.mediaEntries),
      },
      { path: '_rels/.rels', data: buildRootRelsXml() },
      {
        path: 'docProps/core.xml',
        data: buildCorePropsXml(resolvedTitle, spec.author ?? 'Xiaoman Agent'),
      },
      { path: 'docProps/app.xml', data: buildAppPropsXml() },
      { path: 'word/document.xml', data: documentXml },
      { path: 'word/_rels/document.xml.rels', data: buildDocumentRelsXml(ctx.rels) },
      { path: 'word/styles.xml', data: buildStylesXml(ctx) },
      { path: 'word/numbering.xml', data: buildNumberingXml(ctx) },
      { path: 'word/settings.xml', data: buildSettingsXml() },
      { path: 'word/fontTable.xml', data: buildFontTableXml(fontEastAsia, fontAscii) },
    ]

    if (hasHeader) {
      const headerContent = applyTemplateVars(
        spec.headerText?.trim() || resolvedTitle,
        templateVars,
      )
      zipEntries.push({
        path: 'word/header1.xml',
        data: buildHeaderXml(headerContent, ctx),
      })
    }

    if (hasFooter) {
      const footerContent = applyTemplateVars(spec.footerText?.trim() ?? '', templateVars)
      zipEntries.push({
        path: 'word/footer1.xml',
        data: buildFooterXml(footerContent, showPageNumbers, ctx),
      })
    }

    for (const media of ctx.mediaEntries) {
      zipEntries.push({
        path: media.path,
        data: media.bytes,
        store: true,
      })
    }

    const bytes = await createZipArchive(zipEntries)
    const plainTextLen = countBlocksCharacters(normalizedBlocks) + resolvedTitle.length
    const estimatedPages = Math.max(
      1,
      Math.ceil(plainTextLen / 950) +
        normalizedBlocks.filter((b) => b.type === 'pageBreak').length,
    )

    return {
      format: 'docx',
      mimeType: ARTIFACT_MIME_TYPES.docx,
      filename,
      bytes,
      pageCount: estimatedPages,
      metadata: {
        headingCount: ctx.headings.length,
        imageCount: ctx.mediaEntries.length,
        characterCount: plainTextLen,
      },
    }
  }

  async read(input: ArtifactReadInput): Promise<ArtifactReadResult> {
    const entries = await readZipArchive(input.bytes)
    const sec = inspectOoxmlEntriesSecurity(entries)
    if (!sec.ok) throw new Error(sec.reason ?? 'DOCX 安全检查未通过')

    const docRaw = entries.get('word/document.xml')
    if (!docRaw) {
      throw new Error('无效的 DOCX 文件：缺少核心 word/document.xml')
    }
    const docXml = utf8Decode(docRaw)

    // 提取所有段落与表格（按出现顺序）
    const sections: ExtractedSection[] = []
    const paragraphs: string[] = []
    let currentSection: ExtractedSection | null = null

    const pMatches = docXml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)
    for (const m of pMatches) {
      const pInner = m[1] ?? ''
      const styleVal = /<w:pStyle\b[^>]*w:val="([^"]+)"/.exec(pInner)?.[1] ?? ''
      const text = extractTextFromWordXml(pInner).trim()
      if (!text) continue
      paragraphs.push(text)

      const headingMatch = /^Heading([1-6])$/i.exec(styleVal) || /^([1-6])$/.exec(styleVal)
      if (headingMatch) {
        const level = Number(headingMatch[1])
        currentSection = { level, heading: text, content: '' }
        sections.push(currentSection)
      } else if (currentSection) {
        currentSection.content = currentSection.content
          ? `${currentSection.content}\n${text}`
          : text
      }
    }

    const tables: ExtractedTable[] = []
    const tblMatches = docXml.matchAll(/<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>/g)
    for (const tm of tblMatches) {
      const tblInner = tm[1] ?? ''
      const rows: string[][] = []
      for (const trMatch of tblInner.matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
        const cells: string[] = []
        for (const tcMatch of (trMatch[1] ?? '').matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
          cells.push(extractTextFromWordXml(tcMatch[1] ?? '').trim())
        }
        if (cells.length > 0) rows.push(cells)
      }
      if (rows.length > 0) {
        tables.push({
          headers: rows[0] ?? [],
          rows: rows.slice(1),
        })
      }
    }

    // 页眉、页脚与页面尺寸
    let headerText: string | undefined
    for (const [path, bytes] of entries) {
      if (/^word\/header\d*\.xml$/i.test(path)) {
        const t = extractTextFromWordXml(utf8Decode(bytes)).trim()
        if (t) headerText = headerText ? `${headerText} | ${t}` : t
      }
    }

    let footerText: string | undefined
    for (const [path, bytes] of entries) {
      if (/^word\/footer\d*\.xml$/i.test(path)) {
        const t = extractTextFromWordXml(utf8Decode(bytes)).trim()
        if (t) footerText = footerText ? `${footerText} | ${t}` : t
      }
    }

    const pgSzMatch = /<w:pgSz\b[^>]*w:w="(\d+)"[^>]*w:h="(\d+)"/.exec(docXml)
    const widthPt = pgSzMatch ? Math.round((Number(pgSzMatch[1]) / 20) * 100) / 100 : 595.3
    const heightPt = pgSzMatch ? Math.round((Number(pgSzMatch[2]) / 20) * 100) / 100 : 841.9

    const images: Array<{ path: string; byteSize: number; widthPx?: number; heightPx?: number }> = []
    for (const [path, data] of entries) {
      if (path.startsWith('word/media/')) {
        const dim = parseImageHeader(data)
        images.push({
          path,
          byteSize: data.byteLength,
          ...(dim ? { widthPx: dim.widthPx, heightPx: dim.heightPx } : {}),
        })
      }
    }

    const fullText = paragraphs.join('\n')
    const explicitBreaks = (docXml.match(/<w:br\b[^>]*w:type="page"/g) ?? []).length
    const pageCount = Math.max(1, Math.ceil(fullText.length / 950) + explicitBreaks)

    return {
      format: 'docx',
      text: fullText,
      pageCount,
      pageDimensionsPt: [{ widthPt, heightPt }],
      sections,
      tables,
      images,
      ...(headerText ? { headerText } : {}),
      ...(footerText ? { footerText } : {}),
      metadata: {
        paragraphCount: paragraphs.length,
        tableCount: tables.length,
        imageCount: images.length,
      },
    }
  }

  async edit(input: ArtifactEditInput<'docx'>): Promise<ArtifactResult> {
    const entries = await readZipArchive(input.bytes)
    const sec = inspectOoxmlEntriesSecurity(entries)
    if (!sec.ok) throw new Error(sec.reason ?? '原 DOCX 安全校验未通过')

    const docRaw = entries.get('word/document.xml')
    if (!docRaw) throw new Error('无效的 DOCX 文件：缺少 word/document.xml')

    let docXml = utf8Decode(docRaw)
    const placeholders = input.edit.replacePlaceholders ?? {}
    const replacements = input.edit.replaceText ?? []

    // 1. 针对跨 Run 拆碎的 {{placeholder}} 先按段落合并纯文本 Run，再精准替换
    if (Object.keys(placeholders).length > 0 || replacements.length > 0) {
      docXml = replaceTextInWordXml(docXml, placeholders, replacements)
      for (const [path, bytes] of entries) {
        if (/^word\/(?:header|footer)\d*\.xml$/i.test(path)) {
          entries.set(
            path,
            new TextEncoder().encode(
              replaceTextInWordXml(utf8Decode(bytes), placeholders, replacements),
            ),
          )
        }
      }
    }

    // 2. 更新页眉或页脚
    if (input.edit.headerText !== undefined) {
      for (const [path] of entries) {
        if (/^word\/header\d*\.xml$/i.test(path)) {
          entries.set(
            path,
            new TextEncoder().encode(
              buildHeaderXml(input.edit.headerText, createDefaultEditContext()),
            ),
          )
        }
      }
    }
    if (input.edit.footerText !== undefined) {
      for (const [path] of entries) {
        if (/^word\/footer\d*\.xml$/i.test(path)) {
          entries.set(
            path,
            new TextEncoder().encode(
              buildFooterXml(input.edit.footerText, true, createDefaultEditContext()),
            ),
          )
        }
      }
    }

    // 3. 在 `</w:sectPr>` 或 `</w:body>` 前追加新结构化块（支持标题、段落、表格、列表、图片、超链接）
    if (input.edit.appendBlocks?.length) {
      const editCtx = createDefaultEditContext(entries)
      const appendedXml: string[] = []
      for (const block of input.edit.appendBlocks) {
        appendedXml.push(...renderDocxBlock(block, editCtx))
      }

      const sectIdx = docXml.lastIndexOf('<w:sectPr')
      if (sectIdx !== -1) {
        docXml = `${docXml.slice(0, sectIdx)}${appendedXml.join('\n')}\n${docXml.slice(sectIdx)}`
      } else {
        const bodyEnd = docXml.lastIndexOf('</w:body>')
        if (bodyEnd !== -1) {
          docXml = `${docXml.slice(0, bodyEnd)}${appendedXml.join('\n')}\n${docXml.slice(bodyEnd)}`
        }
      }

      // 合并新增的图片媒体和关系
      if (editCtx.rels.length > 0) {
        const existingRelsXml = utf8Decode(
          entries.get('word/_rels/document.xml.rels') ??
            new TextEncoder().encode(
              '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>',
            ),
        )
        const extraRelTags = editCtx.rels
          .map(
            (r) =>
              `<Relationship Id="${escapeXml(r.id)}" Type="${escapeXml(r.type)}" Target="${escapeXml(r.target)}"${r.external ? ' TargetMode="External"' : ''}/>`,
          )
          .join('')
        entries.set(
          'word/_rels/document.xml.rels',
          new TextEncoder().encode(
            existingRelsXml.replace('</Relationships>', `${extraRelTags}</Relationships>`),
          ),
        )
      }

      for (const media of editCtx.mediaEntries) {
        entries.set(media.path, media.bytes)
      }
      if (editCtx.mediaEntries.length > 0 && entries.has('[Content_Types].xml')) {
        let ctXml = utf8Decode(entries.get('[Content_Types].xml')!)
        if (!/Extension="png"/i.test(ctXml)) {
          ctXml = ctXml.replace('</Types>', '<Default Extension="png" ContentType="image/png"/></Types>')
        }
        if (!/Extension="jpeg"/i.test(ctXml)) {
          ctXml = ctXml.replace('</Types>', '<Default Extension="jpeg" ContentType="image/jpeg"/></Types>')
        }
        entries.set('[Content_Types].xml', new TextEncoder().encode(ctXml))
      }
    }

    entries.set('word/document.xml', new TextEncoder().encode(docXml))

    const zipInput: ZipInputEntry[] = []
    for (const [path, data] of entries) {
      zipInput.push({
        path,
        data,
        store: path.startsWith('word/media/'),
      })
    }
    const outBytes = await createZipArchive(zipInput)
    const filename = sanitizeArtifactFilename(input.filename ?? 'edited.docx', 'docx')

    return {
      format: 'docx',
      mimeType: ARTIFACT_MIME_TYPES.docx,
      filename,
      bytes: outBytes,
    }
  }

  /**
   * Word 10 项深度质量检查（对齐任务书 6.1）：
   * 1. DOCX ZIP 包完整性
   * 2. XML 结构合法性
   * 3. 标题层级连续性（无跳级）
   * 4. 页面尺寸合法性
   * 5. 页边距合法性
   * 6. 中文字体兼容设置（eastAsia）
   * 7. 图片关系与媒体文件完整性
   * 8. 表格列宽溢出检查
   * 9. 空白页异常检查（首尾空分页或连续空白分页）
   * 10. 页眉页脚关系与结构正确性
   */
  async validate(input: ArtifactValidateInput): Promise<ValidationResult> {
    const issues: ValidationIssue[] = []
    let entries: Map<string, Uint8Array>

    try {
      entries = await readZipArchive(input.bytes)
    } catch (error) {
      return {
        valid: false,
        format: 'docx',
        score: 0,
        issues: [
          {
            code: 'docx_zip_corrupted',
            severity: 'error',
            message: `DOCX ZIP 包损坏：${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        stats: { byteSize: input.bytes.byteLength },
        checkedAt: Date.now(),
      }
    }

    const sec = inspectOoxmlEntriesSecurity(entries)
    if (!sec.ok) {
      issues.push({
        code: 'docx_security_violation',
        severity: 'error',
        message: sec.reason ?? 'OOXML 安全检查未通过',
      })
    }

    for (const requiredPart of ['[Content_Types].xml', '_rels/.rels', 'word/document.xml']) {
      if (!entries.has(requiredPart)) {
        issues.push({
          code: 'docx_missing_part',
          severity: 'error',
          message: `缺少必需的 OOXML 组件：${requiredPart}`,
          location: requiredPart,
        })
      }
    }

    const docRaw = entries.get('word/document.xml')
    if (!docRaw) {
      return {
        valid: false,
        format: 'docx',
        score: 10,
        issues,
        stats: { entryCount: entries.size },
        checkedAt: Date.now(),
      }
    }

    // 2. XML 结构闭合检查
    for (const [path, bytes] of entries) {
      if (!path.endsWith('.xml') && !path.endsWith('.rels')) continue
      const xml = utf8Decode(bytes)
      const xmlErr = checkXmlWellFormed(xml)
      if (xmlErr) {
        issues.push({
          code: 'docx_invalid_xml',
          severity: 'error',
          message: `${path} XML 结构非法：${xmlErr}`,
          location: path,
        })
      }
    }

    const docXml = utf8Decode(docRaw)
    const stylesXml = entries.has('word/styles.xml')
      ? utf8Decode(entries.get('word/styles.xml')!)
      : ''
    const relsXml = entries.has('word/_rels/document.xml.rels')
      ? utf8Decode(entries.get('word/_rels/document.xml.rels')!)
      : ''

    // 3. 标题层级检查（不允许 H1 直接跳 H3）
    const headingLevels: number[] = []
    for (const pm of docXml.matchAll(/<w:pStyle\b[^>]*w:val="Heading(\d+)"/gi)) {
      headingLevels.push(Number(pm[1]))
    }
    for (let i = 0; i < headingLevels.length; i++) {
      const prev = i === 0 ? 0 : headingLevels[i - 1]!
      const curr = headingLevels[i]!
      if (curr > prev + 1 && prev > 0) {
        issues.push({
          code: 'docx_heading_hierarchy_jump',
          severity: 'warning',
          message: `标题层级跳级：从 H${prev} 直接跳到 H${curr}`,
          location: `heading[${i}]`,
          autoRepairable: true,
        })
      }
    }

    // 4 & 5. 页面尺寸与页边距检查
    const pgSz = /<w:pgSz\b[^>]*w:w="(\d+)"[^>]*w:h="(\d+)"/.exec(docXml)
    let pageWidthDxa = 11906
    let leftMarginDxa = 1440
    let rightMarginDxa = 1440
    if (!pgSz) {
      issues.push({
        code: 'docx_missing_page_size',
        severity: 'warning',
        message: '未显式声明页面尺寸（w:pgSz）',
        autoRepairable: true,
      })
    } else {
      pageWidthDxa = Number(pgSz[1])
      const pageHeightDxa = Number(pgSz[2])
      if (pageWidthDxa < 5000 || pageHeightDxa < 5000) {
        issues.push({
          code: 'docx_abnormal_page_size',
          severity: 'error',
          message: `页面尺寸异常过小（${pageWidthDxa} × ${pageHeightDxa} dxa）`,
        })
      }
    }

    const pgMar = /<w:pgMar\b[^>]*w:right="(\d+)"[^>]*w:left="(\d+)"|<w:pgMar\b[^>]*w:left="(\d+)"[^>]*w:right="(\d+)"/.exec(
      docXml,
    )
    const rawLeft = /<w:pgMar\b[^>]*w:left="(\d+)"/.exec(docXml)?.[1]
    const rawRight = /<w:pgMar\b[^>]*w:right="(\d+)"/.exec(docXml)?.[1]
    if (!pgMar && !rawLeft) {
      issues.push({
        code: 'docx_missing_margins',
        severity: 'warning',
        message: '未显式声明页边距（w:pgMar）',
        autoRepairable: true,
      })
    } else {
      leftMarginDxa = Number(rawLeft ?? 1440)
      rightMarginDxa = Number(rawRight ?? 1440)
      if (leftMarginDxa + rightMarginDxa >= pageWidthDxa - 1440) {
        issues.push({
          code: 'docx_excessive_margins',
          severity: 'error',
          message: '左右页边距之和过大，导致正文可用版心不足',
        })
      }
    }

    // 6. 中文字体设置检查（eastAsia 槽）
    if (!/w:eastAsia="/.test(stylesXml) && !/w:eastAsia="/.test(docXml)) {
      issues.push({
        code: 'docx_missing_cjk_font',
        severity: 'warning',
        message: '未配置中文字体（w:eastAsia），跨平台打开中文可能回退为异常字体',
        autoRepairable: true,
      })
    }

    // 7. 图片关系与媒体资源检查
    const relTargetById = new Map<string, string>()
    for (const rm of relsXml.matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)) {
      relTargetById.set(rm[1]!, rm[2]!)
    }
    for (const blip of docXml.matchAll(/<a:blip\b[^>]*r:embed="([^"]+)"/g)) {
      const rId = blip[1]!
      const target = relTargetById.get(rId)
      if (!target) {
        issues.push({
          code: 'docx_broken_image_rel',
          severity: 'error',
          message: `图片引用关系 ${rId} 未在 document.xml.rels 中注册`,
        })
      } else {
        const mediaPath = target.startsWith('word/') ? target : `word/${target.replace(/^\.\//, '')}`
        const mediaBytes = entries.get(mediaPath)
        if (!mediaBytes || mediaBytes.byteLength === 0) {
          issues.push({
            code: 'docx_missing_image_binary',
            severity: 'error',
            message: `图片文件缺失或为空：${mediaPath}`,
          })
        } else if (!parseImageHeader(mediaBytes)) {
          issues.push({
            code: 'docx_corrupt_image_binary',
            severity: 'error',
            message: `图片文件头损坏（非有效 PNG/JPEG）：${mediaPath}`,
          })
        }
      }
    }

    // 8. 表格宽度溢出检查
    const printableWidth = pageWidthDxa - leftMarginDxa - rightMarginDxa
    let tableIdx = 0
    for (const tblMatch of docXml.matchAll(/<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>/g)) {
      tableIdx += 1
      const tblInner = tblMatch[1] ?? ''
      let gridSum = 0
      for (const col of tblInner.matchAll(/<w:gridCol\b[^>]*w:w="(\d+)"/g)) {
        gridSum += Number(col[1])
      }
      if (gridSum > printableWidth + 40) {
        issues.push({
          code: 'docx_table_overflow',
          severity: 'error',
          message: `第 ${tableIdx} 张表格总列宽（${gridSum} dxa）超出页面可用版心宽度（${printableWidth} dxa）`,
          location: `table[${tableIdx}]`,
          autoRepairable: true,
        })
      }
    }

    // 9. 空白页与空文档检查
    const visibleText = extractTextFromWordXml(docXml).trim()
    const hasImages = /<a:blip\b/.test(docXml)
    if (!visibleText && !hasImages) {
      issues.push({
        code: 'docx_empty_content',
        severity: 'error',
        message: 'Word 文档没有任何正文内容或图片',
      })
    }
    if (
      /<w:br\b[^>]*w:type="page"\s*\/>\s*<\/w:r>\s*<\/w:p>\s*<w:sectPr/.test(docXml) ||
      /(?:<w:br\b[^>]*w:type="page"\s*\/>[\s\S]{0,120}){2,}/.test(docXml)
    ) {
      issues.push({
        code: 'docx_blank_page_detected',
        severity: 'warning',
        message: '检测到文档尾部多余分页符或连续空白分页符，将产生空白页',
        autoRepairable: true,
      })
    }

    // 10. 页眉页脚引用完整性检查
    for (const hf of docXml.matchAll(/<w:(headerReference|footerReference)\b[^>]*r:id="([^"]+)"/g)) {
      const kind = hf[1]!
      const rId = hf[2]!
      const target = relTargetById.get(rId)
      const fullPath = target ? `word/${target.replace(/^\.\//, '')}` : ''
      if (!target || !entries.has(fullPath)) {
        issues.push({
          code: 'docx_broken_header_footer',
          severity: 'error',
          message: `${kind} 引用的组件缺失（r:id=${rId}）`,
        })
      }
    }

    const errorCount = issues.filter((i) => i.severity === 'error').length
    const warningCount = issues.filter((i) => i.severity === 'warning').length
    const score = Math.max(0, 100 - errorCount * 30 - warningCount * 10)

    return {
      valid: errorCount === 0,
      format: 'docx',
      score,
      issues,
      stats: {
        byteSize: input.bytes.byteLength,
        headingCount: headingLevels.length,
        tableCount: tableIdx,
        textLength: visibleText.length,
      },
      checkedAt: Date.now(),
    }
  }

  /**
   * 确定性自动修复：
   * - 修复表格列宽溢出（按比例缩放到页面可用版心宽度）
   * - 修复标题跳级（归一化连续层级）
   * - 移除尾部或连续产生空白页的冗余分页符
   * - 补齐缺失的中文字体槽声明
   */
  async repair(input: ArtifactRepairInput): Promise<Uint8Array | null> {
    const codes = new Set(input.issues.map((i) => i.code))
    const entries = await readZipArchive(input.bytes)
    const docRaw = entries.get('word/document.xml')
    if (!docRaw) return null

    let docXml = utf8Decode(docRaw)
    let mutated = false

    const pgSz = /<w:pgSz\b[^>]*w:w="(\d+)"/.exec(docXml)
    const pageWidth = pgSz ? Number(pgSz[1]) : 11906
    const leftMar = Number(/<w:pgMar\b[^>]*w:left="(\d+)"/.exec(docXml)?.[1] ?? 1440)
    const rightMar = Number(/<w:pgMar\b[^>]*w:right="(\d+)"/.exec(docXml)?.[1] ?? 1440)
    const printableWidth = Math.max(2880, pageWidth - leftMar - rightMar)

    if (codes.has('docx_table_overflow')) {
      docXml = docXml.replace(/<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>/g, (tblBlock) => {
        const cols = [...tblBlock.matchAll(/<w:gridCol\b[^>]*w:w="(\d+)"/g)].map((m) =>
          Number(m[1]),
        )
        const sum = cols.reduce((a, b) => a + b, 0)
        if (sum <= printableWidth) return tblBlock
        const ratio = printableWidth / sum
        let colCursor = 0
        let fixed = tblBlock.replace(/<w:gridCol\b([^>]*)w:w="(\d+)"/g, (_m, pre: string, w: string) => {
          colCursor += 1
          const scaled = Math.max(360, Math.floor(Number(w) * ratio))
          return `<w:gridCol${pre}w:w="${scaled}"`
        })
        if (colCursor > 0) {
          fixed = fixed
            .replace(/<w:tblW\b[^>]*w:w="\d+"[^>]*w:type="dxa"/g, `<w:tblW w:w="${printableWidth}" w:type="dxa"`)
            .replace(/<w:tcW\b([^>]*)w:w="(\d+)"([^>]*)w:type="dxa"/g, (_m, pre: string, w: string, post: string) => {
              const scaled = Math.max(360, Math.floor(Number(w) * ratio))
              return `<w:tcW${pre}w:w="${scaled}"${post}w:type="dxa"`
            })
          mutated = true
        }
        return fixed
      })
    }

    if (codes.has('docx_heading_hierarchy_jump')) {
      let lastLevel = 0
      docXml = docXml.replace(/<w:pStyle\b([^>]*)w:val="Heading(\d+)"/gi, (_m, pre: string, lvlStr: string) => {
        let lvl = Number(lvlStr)
        if (lastLevel > 0 && lvl > lastLevel + 1) {
          lvl = lastLevel + 1
          mutated = true
        }
        lastLevel = lvl
        return `<w:pStyle${pre}w:val="Heading${lvl}"`
      })
    }

    if (codes.has('docx_blank_page_detected')) {
      const cleaned = docXml
        .replace(
          /<w:p\b[^>]*>\s*<w:r>\s*<w:br\b[^>]*w:type="page"\s*\/>\s*<\/w:r>\s*<\/w:p>(?=\s*<w:sectPr)/g,
          '',
        )
        .replace(
          /(<w:p\b[^>]*>\s*<w:r>\s*<w:br\b[^>]*w:type="page"\s*\/>\s*<\/w:r>\s*<\/w:p>\s*){2,}/g,
          '$1',
        )
      if (cleaned !== docXml) {
        docXml = cleaned
        mutated = true
      }
    }

    if (codes.has('docx_missing_cjk_font')) {
      if (entries.has('word/styles.xml')) {
        const styles = utf8Decode(entries.get('word/styles.xml')!)
        if (!styles.includes('w:eastAsia=')) {
          entries.set(
            'word/styles.xml',
            new TextEncoder().encode(
              styles.replace(
                /<w:rFonts\b([^/]*)\/>/g,
                '<w:rFonts$1 w:eastAsia="微软雅黑"/>',
              ),
            ),
          )
          mutated = true
        }
      } else {
        docXml = docXml.replace(
          /<w:rPr>/g,
          '<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/>',
        )
        mutated = true
      }
    }

    if (!mutated) return null
    entries.set('word/document.xml', new TextEncoder().encode(docXml))

    const zipEntries: ZipInputEntry[] = []
    for (const [path, data] of entries) {
      zipEntries.push({ path, data, store: path.startsWith('word/media/') })
    }
    return createZipArchive(zipEntries)
  }

  async preview(input: ArtifactPreviewInput): Promise<PreviewResult> {
    const readRes = await this.read({
      format: 'docx',
      bytes: input.bytes,
      ...(input.filename ? { filename: input.filename } : {}),
    })
    const maxPages = Math.max(1, input.maxPages ?? 5)
    const total = readRes.pageCount ?? 1
    const lines = readRes.text.split('\n').filter(Boolean)
    const linesPerPage = Math.max(1, Math.ceil(lines.length / total))
    const dim = readRes.pageDimensionsPt?.[0] ?? { widthPt: 595.3, heightPt: 841.9 }

    const pages = []
    for (let p = 1; p <= Math.min(total, maxPages); p++) {
      const slice = lines.slice((p - 1) * linesPerPage, p * linesPerPage)
      pages.push({
        pageNumber: p,
        ...(slice[0] ? { title: slice[0].slice(0, 48) } : {}),
        summary: slice.join(' ').slice(0, 240) || `第 ${p} 页`,
        widthPt: dim.widthPt,
        heightPt: dim.heightPt,
      })
    }

    return {
      format: 'docx',
      totalItems: total,
      pages,
      renderedVia: 'native-inspector',
    }
  }
}

// ================================================================
// 内部 OOXML 组装与解析辅助函数
// ================================================================

function normalizeHeadingHierarchyInBlocks(blocks: readonly DocxBlockSpec[]): DocxBlockSpec[] {
  let lastHeadingLevel = 0
  return blocks.map((b) => {
    if (b.type !== 'heading') return b
    let level = b.level
    if (lastHeadingLevel === 0 && level > 1) {
      level = 1
    } else if (lastHeadingLevel > 0 && level > lastHeadingLevel + 1) {
      level = (lastHeadingLevel + 1) as 1 | 2 | 3 | 4
    }
    lastHeadingLevel = level
    return level === b.level ? b : { ...b, level }
  })
}

function countBlocksCharacters(blocks: readonly DocxBlockSpec[]): number {
  let count = 0
  for (const b of blocks) {
    if (b.type === 'heading' || b.type === 'paragraph' || b.type === 'callout') {
      count += b.text.length
    } else if (b.type === 'bulletList' || b.type === 'numberedList') {
      for (const item of b.items) count += item.length
    } else if (b.type === 'table') {
      for (const h of b.table.headers) count += h.length
      for (const row of b.table.rows) {
        for (const c of row) count += c.length
      }
    }
  }
  return count
}

function renderDocxBlock(block: DocxBlockSpec, ctx: DocxBuildContext): string[] {
  switch (block.type) {
    case 'heading': {
      const text = applyTemplateVars(block.text.trim(), ctx.templateVars)
      if (!text) return []
      const bmId = ctx.nextBookmarkId++
      const bmName = `_Toc${bmId}`
      ctx.headings.push({
        level: block.level,
        text,
        bookmarkName: bmName,
        bookmarkId: bmId,
      })
      return [
        `<w:p>
      <w:pPr><w:pStyle w:val="Heading${block.level}"/></w:pPr>
      <w:bookmarkStart w:id="${bmId}" w:name="${bmName}"/>
      <w:r>${buildRunPropsXml(ctx, { bold: true })}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>
      <w:bookmarkEnd w:id="${bmId}"/>
    </w:p>`,
      ]
    }

    case 'paragraph': {
      const text = applyTemplateVars(block.text, ctx.templateVars)
      const paragraphs = text.split('\n')
      const out: string[] = []
      for (let idx = 0; idx < paragraphs.length; idx++) {
        const line = paragraphs[idx]!
        const links = idx === paragraphs.length - 1 ? block.links : undefined
        out.push(
          buildStyledParagraphXml('Normal', line, ctx, {
            ...(block.bold ? { bold: true } : {}),
            ...(block.italic ? { italic: true } : {}),
            ...(block.align ? { align: block.align } : {}),
            ...(links ? { links } : {}),
          }),
        )
      }
      return out
    }

    case 'bulletList':
    case 'numberedList': {
      const numId = block.type === 'bulletList' ? 1 : 2
      return block.items
        .map((raw) => applyTemplateVars(raw.trim(), ctx.templateVars))
        .filter(Boolean)
        .map(
          (item) => `<w:p>
      <w:pPr>
        <w:pStyle w:val="Normal"/>
        <w:numPr><w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr>
        <w:spacing w:after="80" w:line="${ctx.lineSpacingDxa}" w:lineRule="auto"/>
      </w:pPr>
      <w:r>${buildRunPropsXml(ctx)}<w:t xml:space="preserve">${escapeXml(item)}</w:t></w:r>
    </w:p>`,
        )
    }

    case 'callout': {
      const title = block.title ? applyTemplateVars(block.title.trim(), ctx.templateVars) : ''
      const text = applyTemplateVars(block.text.trim(), ctx.templateVars)
      return [
        `<w:p>
      <w:pPr>
        <w:pBdr><w:left w:val="single" w:sz="24" w:space="12" w:color="2E75B6"/></w:pBdr>
        <w:shd w:val="clear" w:color="auto" w:fill="F2F7FC"/>
        <w:ind w:left="240" w:right="160"/>
        <w:spacing w:before="120" w:after="120" w:line="${ctx.lineSpacingDxa}" w:lineRule="auto"/>
      </w:pPr>
      ${title ? `<w:r>${buildRunPropsXml(ctx, { bold: true, colorHex: '1F4E79' })}<w:t xml:space="preserve">${escapeXml(title)}：</w:t></w:r>` : ''}
      <w:r>${buildRunPropsXml(ctx)}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>
    </w:p>`,
      ]
    }

    case 'table':
      return renderTableXml(block.table, ctx)

    case 'image':
      return renderImageXml(block.image, ctx)

    case 'pageBreak':
      return ['<w:p><w:r><w:br w:type="page"/></w:r></w:p>']
  }
}

function buildRunPropsXml(
  ctx: DocxBuildContext,
  opts: { bold?: boolean; italic?: boolean; colorHex?: string; sizeHalfPt?: number; underline?: boolean } = {},
): string {
  const sz = opts.sizeHalfPt ?? ctx.fontSizeHalfPt
  return [
    '<w:rPr>',
    `<w:rFonts w:ascii="${escapeXml(ctx.fontAscii)}" w:hAnsi="${escapeXml(ctx.fontAscii)}" w:eastAsia="${escapeXml(ctx.fontEastAsia)}" w:cs="${escapeXml(ctx.fontAscii)}"/>`,
    opts.bold ? '<w:b/>' : '',
    opts.italic ? '<w:i/>' : '',
    opts.underline ? '<w:u w:val="single"/>' : '',
    opts.colorHex ? `<w:color w:val="${escapeXml(opts.colorHex)}"/>` : '',
    `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`,
    '</w:rPr>',
  ]
    .filter(Boolean)
    .join('')
}

function buildStyledParagraphXml(
  styleId: string,
  text: string,
  ctx: DocxBuildContext,
  opts: {
    bold?: boolean
    italic?: boolean
    align?: 'left' | 'center' | 'right' | 'justify'
    links?: Array<{ label: string; url: string }>
  } = {},
): string {
  const jcMap = { left: 'left', center: 'center', right: 'right', justify: 'both' } as const
  const jcXml = opts.align ? `<w:jc w:val="${jcMap[opts.align]}"/>` : ''

  const linkFragments: string[] = []
  for (const link of opts.links ?? []) {
    if (!/^https?:\/\/|^mailto:/i.test(link.url.trim())) continue
    const rId = `rIdExt${ctx.nextRelSeq++}`
    ctx.rels.push({
      id: rId,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
      target: link.url.trim(),
      external: true,
    })
    linkFragments.push(
      `<w:r>${buildRunPropsXml(ctx)}<w:t xml:space="preserve"> </w:t></w:r>` +
        `<w:hyperlink r:id="${rId}" w:history="1"><w:r>${buildRunPropsXml(ctx, { colorHex: '1D70B8', underline: true })}<w:t xml:space="preserve">${escapeXml(link.label || link.url)}</w:t></w:r></w:hyperlink>`,
    )
  }

  return `<w:p>
      <w:pPr><w:pStyle w:val="${styleId}"/>${jcXml}</w:pPr>
      <w:r>${buildRunPropsXml(ctx, { ...(opts.bold ? { bold: true } : {}), ...(opts.italic ? { italic: true } : {}) })}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>${linkFragments.join('')}
    </w:p>`
}

function buildTocXml(ctx: DocxBuildContext): string {
  const entries = ctx.headings
    .filter((h) => h.level <= 3)
    .map((h) => {
      const indentLeft = (h.level - 1) * 320
      return `<w:p>
          <w:pPr><w:pStyle w:val="TOC${h.level}"/><w:ind w:left="${indentLeft}"/><w:spacing w:after="60"/></w:pPr>
          <w:hyperlink w:anchor="${h.bookmarkName}" w:history="1">
            <w:r>${buildRunPropsXml(ctx, { bold: h.level === 1, colorHex: '1F4E79' })}<w:t xml:space="preserve">${escapeXml(h.text)}</w:t></w:r>
          </w:hyperlink>
        </w:p>`
    })
    .join('\n        ')

  return `<w:sdt>
      <w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"/><w:docPartUnique/></w:docPartObj></w:sdtPr>
      <w:sdtContent>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r>${buildRunPropsXml(ctx, { bold: true })}<w:t>目录</w:t></w:r></w:p>
        <w:p><w:fldSimple w:instr=" TOC \\o &quot;1-3&quot; \\h \\z \\u "/></w:p>
        ${entries}
      </w:sdtContent>
    </w:sdt>`
}

function renderTableXml(table: DocxTableSpec, ctx: DocxBuildContext): string[] {
  const colCount = Math.max(
    table.headers.length,
    ...table.rows.map((r) => r.length),
    1,
  )

  // 计算列宽并严格锚定在 printableWidthDxa 以内，杜绝表格溢出页面边界
  const rawWeights =
    table.columnWidths && table.columnWidths.length === colCount
      ? table.columnWidths.map((w) => Math.max(1, w))
      : Array.from({ length: colCount }, (_, cIdx) => {
          const headerLen = (table.headers[cIdx] ?? '').length
          const maxCellLen = Math.max(
            headerLen,
            ...table.rows.slice(0, 20).map((r) => (r[cIdx] ?? '').length),
            4,
          )
          return Math.min(36, Math.max(4, maxCellLen))
        })

  const weightSum = rawWeights.reduce((a, b) => a + b, 0)
  const colWidthsDxa = rawWeights.map((w) =>
    Math.max(480, Math.floor((w / weightSum) * ctx.printableWidthDxa)),
  )
  // 修正取整误差确保总和 ≤ printableWidthDxa
  const actualSum = colWidthsDxa.reduce((a, b) => a + b, 0)
  if (actualSum > ctx.printableWidthDxa) {
    const scale = ctx.printableWidthDxa / actualSum
    for (let i = 0; i < colWidthsDxa.length; i++) {
      colWidthsDxa[i] = Math.floor(colWidthsDxa[i]! * scale)
    }
  }
  const totalTableDxa = colWidthsDxa.reduce((a, b) => a + b, 0)

  const gridXml = colWidthsDxa.map((w) => `<w:gridCol w:w="${w}"/>`).join('')

  const headerRowXml =
    table.headers.length > 0
      ? `<w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        ${Array.from({ length: colCount }, (_, idx) => {
          const cellText = applyTemplateVars(table.headers[idx] ?? '', ctx.templateVars)
          return `<w:tc>
          <w:tcPr>
            <w:tcW w:w="${colWidthsDxa[idx]}" w:type="dxa"/>
            <w:shd w:val="clear" w:color="auto" w:fill="1F4E79"/>
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:spacing w:before="60" w:after="60"/></w:pPr>
            <w:r>${buildRunPropsXml(ctx, { bold: true, colorHex: 'FFFFFF', sizeHalfPt: Math.max(18, ctx.fontSizeHalfPt - 2) })}<w:t xml:space="preserve">${escapeXml(cellText)}</w:t></w:r>
          </w:p>
        </w:tc>`
        }).join('')}
      </w:tr>`
      : ''

  const bodyRowsXml = table.rows
    .map((row, rIdx) => {
      const zebraFill = rIdx % 2 === 1 ? '<w:shd w:val="clear" w:color="auto" w:fill="F8FAFC"/>' : ''
      return `<w:tr>
        ${Array.from({ length: colCount }, (_, cIdx) => {
          const cellText = applyTemplateVars(row[cIdx] ?? '', ctx.templateVars)
          return `<w:tc>
          <w:tcPr>
            <w:tcW w:w="${colWidthsDxa[cIdx]}" w:type="dxa"/>
            ${zebraFill}
            <w:vAlign w:val="center"/>
          </w:tcPr>
          <w:p>
            <w:pPr><w:spacing w:before="40" w:after="40"/></w:pPr>
            <w:r>${buildRunPropsXml(ctx, { sizeHalfPt: Math.max(18, ctx.fontSizeHalfPt - 2) })}<w:t xml:space="preserve">${escapeXml(cellText)}</w:t></w:r>
          </w:p>
        </w:tc>`
        }).join('')}
      </w:tr>`
    })
    .join('\n      ')

  const out: string[] = []
  if (table.caption?.trim()) {
    out.push(
      buildStyledParagraphXml(
        'Normal',
        applyTemplateVars(table.caption.trim(), ctx.templateVars),
        ctx,
        { bold: true, align: 'center' },
      ),
    )
  }

  out.push(`<w:tbl>
      <w:tblPr>
        <w:tblStyle w:val="TableGrid"/>
        <w:tblW w:w="${totalTableDxa}" w:type="dxa"/>
        <w:tblLayout w:type="fixed"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
          <w:left w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
          <w:bottom w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
          <w:right w:val="single" w:sz="6" w:space="0" w:color="CBD5E1"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
        </w:tblBorders>
        <w:tblCellMar>
          <w:top w:w="80" w:type="dxa"/>
          <w:left w:w="120" w:type="dxa"/>
          <w:bottom w:w="80" w:type="dxa"/>
          <w:right w:w="120" w:type="dxa"/>
        </w:tblCellMar>
      </w:tblPr>
      <w:tblGrid>${gridXml}</w:tblGrid>
      ${headerRowXml}
      ${bodyRowsXml}
    </w:tbl>`)

  return out
}

function renderImageXml(image: ArtifactImageAsset, ctx: DocxBuildContext): string[] {
  const bytes = base64ToUint8(image.base64)
  const header = parseImageHeader(bytes)
  if (!header) {
    throw new Error('插入 DOCX 的图片必须是有效的 PNG 或 JPEG 格式')
  }

  const seq = ctx.nextRelSeq++
  const rId = `rIdImg${seq}`
  const filename = `image${seq}.${header.format === 'png' ? 'png' : 'jpeg'}`
  ctx.mediaEntries.push({
    path: `word/media/${filename}`,
    bytes,
    ext: header.format,
  })
  ctx.rels.push({
    id: rId,
    type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
    target: `media/${filename}`,
  })

  const maxWidthPt = Math.floor(ctx.printableWidthDxa / 20)
  const desiredWidthPt = Math.min(maxWidthPt, image.widthPt ?? Math.min(maxWidthPt, Math.round(header.widthPx * 0.75)))
  const desiredMaxHeightPt = image.heightPt ?? 360
  const fitted = fitAspectRatio(header.widthPx, header.heightPx, desiredWidthPt, desiredMaxHeightPt)

  const cx = Math.max(127000, Math.round(fitted.width * PT_TO_EMU))
  const cy = Math.max(127000, Math.round(fitted.height * PT_TO_EMU))
  const docPrId = ctx.nextDocPrId++
  const imgName = escapeXml(image.name || filename)

  const out: string[] = [
    `<w:p>
      <w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="80"/></w:pPr>
      <w:r>
        <w:drawing>
          <wp:inline distT="0" distB="0" distL="0" distR="0">
            <wp:extent cx="${cx}" cy="${cy}"/>
            <wp:docPr id="${docPrId}" name="${imgName}"/>
            <a:graphic>
              <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">
                <pic:pic>
                  <pic:nvPicPr>
                    <pic:cNvPr id="${docPrId}" name="${imgName}"/>
                    <pic:cNvPicPr/>
                  </pic:nvPicPr>
                  <pic:blipFill>
                    <a:blip r:embed="${rId}"/>
                    <a:stretch><a:fillRect/></a:stretch>
                  </pic:blipFill>
                  <pic:spPr>
                    <a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
                    <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
                  </pic:spPr>
                </pic:pic>
              </a:graphicData>
            </a:graphic>
          </wp:inline>
        </w:drawing>
      </w:r>
    </w:p>`,
  ]

  if (image.caption?.trim()) {
    out.push(
      buildStyledParagraphXml('Normal', image.caption.trim(), ctx, {
        align: 'center',
        italic: true,
      }),
    )
  }

  return out
}

function buildContentTypesXml(
  hasHeader: boolean,
  hasFooter: boolean,
  mediaEntries: ReadonlyArray<{ ext: 'png' | 'jpeg' }>,
): string {
  const hasPng = mediaEntries.some((m) => m.ext === 'png')
  const hasJpeg = mediaEntries.some((m) => m.ext === 'jpeg')
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${hasPng ? '<Default Extension="png" ContentType="image/png"/>' : ''}
  ${hasJpeg ? '<Default Extension="jpeg" ContentType="image/jpeg"/>' : ''}
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
  <Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>
  <Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/>
  ${hasHeader ? '<Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/>' : ''}
  ${hasFooter ? '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>' : ''}
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
  <Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>`
}

function buildRootRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`
}

function buildDocumentRelsXml(
  rels: ReadonlyArray<{ id: string; type: string; target: string; external?: boolean }>,
): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${rels
    .map(
      (r) =>
        `<Relationship Id="${escapeXml(r.id)}" Type="${escapeXml(r.type)}" Target="${escapeXml(r.target)}"${r.external ? ' TargetMode="External"' : ''}/>`,
    )
    .join('\n  ')}
</Relationships>`
}

function buildCorePropsXml(title: string, author: string): string {
  const nowIso = new Date().toISOString()
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
                   xmlns:dc="http://purl.org/dc/elements/1.1/"
                   xmlns:dcterms="http://purl.org/dc/terms/"
                   xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:creator>${escapeXml(author)}</dc:creator>
  <cp:lastModifiedBy>${escapeXml(author)}</cp:lastModifiedBy>
  <dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>
  <dcterms:modified xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:modified>
</cp:coreProperties>`
}

function buildAppPropsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>Xiaoman Artifact Engine V1.0</Application>
</Properties>`
}

function buildStylesXml(ctx: DocxBuildContext): string {
  const ea = escapeXml(ctx.fontEastAsia)
  const asc = escapeXml(ctx.fontAscii)
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="${asc}" w:hAnsi="${asc}" w:eastAsia="${ea}" w:cs="${asc}"/>
        <w:sz w:val="${ctx.fontSizeHalfPt}"/>
        <w:szCs w:val="${ctx.fontSizeHalfPt}"/>
        <w:lang w:val="en-US" w:eastAsia="zh-CN"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="120" w:line="${ctx.lineSpacingDxa}" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:qFormat/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:basedOn w:val="Normal"/>
    <w:qFormat/>
    <w:pPr><w:jc w:val="center"/><w:spacing w:before="120" w:after="160"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="0F2942"/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Subtitle">
    <w:name w:val="Subtitle"/>
    <w:basedOn w:val="Normal"/>
    <w:qFormat/>
    <w:pPr><w:jc w:val="center"/><w:spacing w:after="240"/></w:pPr>
    <w:rPr><w:color w:val="475569"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="280" w:after="140"/><w:outlineLvl w:val="0"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="1F4E79"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="220" w:after="100"/><w:outlineLvl w:val="1"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="2E75B6"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="160" w:after="80"/><w:outlineLvl w:val="2"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="334155"/><w:sz w:val="24"/><w:szCs w:val="24"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading4">
    <w:name w:val="heading 4"/>
    <w:basedOn w:val="Normal"/>
    <w:next w:val="Normal"/>
    <w:qFormat/>
    <w:pPr><w:keepNext/><w:spacing w:before="120" w:after="60"/><w:outlineLvl w:val="3"/></w:pPr>
    <w:rPr><w:b/><w:color w:val="475569"/><w:sz w:val="${ctx.fontSizeHalfPt}"/><w:szCs w:val="${ctx.fontSizeHalfPt}"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="TOC1"><w:name w:val="toc 1"/><w:basedOn w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="TOC2"><w:name w:val="toc 2"/><w:basedOn w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="TOC3"><w:name w:val="toc 3"/><w:basedOn w:val="Normal"/></w:style>
  <w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style>
</w:styles>`
}

function buildNumberingXml(ctx: DocxBuildContext): string {
  const asc = escapeXml(ctx.fontAscii)
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1">
    <w:multiLevelType w:val="hybridMultilevel"/>
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="bullet"/>
      <w:lvlText w:val="•"/>
      <w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr>
      <w:rPr><w:rFonts w:ascii="${asc}" w:hAnsi="${asc}" w:hint="default"/></w:rPr>
    </w:lvl>
  </w:abstractNum>
  <w:abstractNum w:abstractNumId="2">
    <w:multiLevelType w:val="hybridMultilevel"/>
    <w:lvl w:ilvl="0">
      <w:start w:val="1"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
      <w:lvlJc w:val="left"/>
      <w:pPr><w:ind w:left="480" w:hanging="240"/></w:pPr>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>
  <w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>
</w:numbering>`
}

function buildSettingsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:updateFields w:val="true"/>
  <w:compat>
    <w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/>
  </w:compat>
</w:settings>`
}

function buildFontTableXml(eastAsia: string, ascii: string): string {
  const fonts = [...new Set([eastAsia, ascii, '微软雅黑', '宋体', 'Calibri'])]
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:fonts xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  ${fonts.map((f) => `<w:font w:name="${escapeXml(f)}"><w:charset w:val="86"/></w:font>`).join('\n  ')}
</w:fonts>`
}

function buildHeaderXml(headerText: string, ctx: DocxBuildContext): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr>
      <w:jc w:val="right"/>
      <w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="CBD5E1"/></w:pBdr>
    </w:pPr>
    <w:r>${buildRunPropsXml(ctx, { colorHex: '64748B', sizeHalfPt: 18 })}<w:t xml:space="preserve">${escapeXml(headerText)}</w:t></w:r>
  </w:p>
</w:hdr>`
}

function buildFooterXml(footerText: string, showPageNumbers: boolean, ctx: DocxBuildContext): string {
  const rPr = buildRunPropsXml(ctx, { colorHex: '64748B', sizeHalfPt: 18 })
  const leftPart = footerText
    ? `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(footerText)}${showPageNumbers ? '   |   ' : ''}</w:t></w:r>`
    : ''
  const pagePart = showPageNumbers
    ? `<w:r>${rPr}<w:t xml:space="preserve">第 </w:t></w:r><w:fldSimple w:instr=" PAGE "/><w:r>${rPr}<w:t xml:space="preserve"> 页 / 共 </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "/><w:r>${rPr}<w:t xml:space="preserve"> 页</w:t></w:r>`
    : ''
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:p>
    <w:pPr><w:jc w:val="center"/></w:pPr>
    ${leftPart}${pagePart}
  </w:p>
</w:ftr>`
}

function extractTextFromWordXml(xmlFragment: string): string {
  let out = ''
  for (const tm of xmlFragment.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g)) {
    if (tm[0].startsWith('<w:tab')) out += '\t'
    else if (tm[0].startsWith('<w:br')) out += '\n'
    else out += unescapeXml(tm[1] ?? '')
  }
  return out
}

/**
 * 在已有 Word XML 中执行模板占位符与文本替换：
 * Word 编辑保存时经常把 `{{customer_name}}` 拆成 `<w:t>{{</w:t>...<w:t>customer_name}}</w:t>`。
 * 当某段合并文本命中占位符但单个 `<w:t>` 未完整包含时，将该段内连续文本折叠至首个 `<w:t>` 并清空后续碎片文本节点，实现无损替换。
 */
function replaceTextInWordXml(
  xml: string,
  placeholders: Record<string, string>,
  replacements: ReadonlyArray<{ find: string; replace: string }>,
): string {
  const transformText = (raw: string): string => {
    let next = applyTemplateVars(raw, placeholders)
    for (const item of replacements) {
      if (item.find) next = next.split(item.find).join(item.replace)
    }
    return next
  }

  return xml.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (pXml) => {
    const plain = extractTextFromWordXml(pXml)
    const replacedPlain = transformText(plain)
    if (replacedPlain === plain) return pXml

    // 先尝试在各个 <w:t> 内直接替换（保留局部加粗/颜色等精确 Run 样式）
    let directChanged = false
    const directXml = pXml.replace(
      /(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/g,
      (_m, open: string, inner: string, close: string) => {
        const decoded = unescapeXml(inner)
        const updated = transformText(decoded)
        if (updated !== decoded) directChanged = true
        return `${open}${escapeXml(updated)}${close}`
      },
    )
    if (directChanged && extractTextFromWordXml(directXml) === replacedPlain) {
      return directXml
    }

    // 存在跨 Run 拆碎的占位符：将整段替换后文本写入第一个 <w:t>，清空同段其余 <w:t>
    let firstFilled = false
    return pXml.replace(
      /(<w:t(?:\s[^>]*)?>)([\s\S]*?)(<\/w:t>)/g,
      (_m, _open: string, _inner: string, close: string) => {
        if (!firstFilled) {
          firstFilled = true
          return `<w:t xml:space="preserve">${escapeXml(replacedPlain)}${close}`
        }
        return `<w:t>${close}`
      },
    )
  })
}

function createDefaultEditContext(existingEntries?: ReadonlyMap<string, Uint8Array>): DocxBuildContext {
  let maxSeq = 50
  if (existingEntries) {
    for (const path of existingEntries.keys()) {
      const m = /image(\d+)\./.exec(path)
      if (m) maxSeq = Math.max(maxSeq, Number(m[1]) + 1)
    }
  }
  return {
    fontEastAsia: '微软雅黑',
    fontAscii: 'Calibri',
    fontSizeHalfPt: 22,
    lineSpacingDxa: 360,
    printableWidthDxa: 8732,
    templateVars: {},
    rels: [],
    mediaEntries: [],
    headings: [],
    nextRelSeq: maxSeq,
    nextDocPrId: maxSeq,
    nextBookmarkId: maxSeq,
  }
}

/** 轻量级 XML 标签开闭配对校验器（不依赖浏览器 DOMParser，Workers 原生极速执行） */
export function checkXmlWellFormed(xml: string): string | null {
  // 剔除 XML 声明、注释与 CDATA
  const stripped = xml
    .replace(/<\?[\s\S]*?\?>/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '')

  const stack: string[] = []
  const tagRegex = /<\/?([A-Za-z_][\w:.-]*)(\s[^<>]*?)?(\/?)>/g
  for (const match of stripped.matchAll(tagRegex)) {
    const full = match[0]
    const name = match[1]!
    const selfClosing = match[3] === '/' || full.endsWith('/>')
    const isClosing = full.startsWith('</')

    if (isClosing) {
      const top = stack.pop()
      if (top !== name) {
        return `闭合标签 </${name}> 与栈顶 <${top ?? '空'}> 不匹配`
      }
    } else if (!selfClosing) {
      stack.push(name)
    }
  }

  if (stack.length > 0) {
    return `存在未闭合的标签：<${stack[stack.length - 1]}>`
  }
  return null
}
