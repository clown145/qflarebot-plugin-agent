/**
 * Xiaoman Artifact Engine V1.0 — PptxProvider (PresentationML / OOXML)
 *
 * 支持能力（对齐任务书 3.1.3 & 6.3）：
 * - 创建 16:9 / 4:3 专业演示文稿，包含统一主题配色系统（`executive-navy`、`tech-slate`、`growth-emerald`、`academic-ivory`、`warm-coral`）与统一母版（`slideMaster1.xml`）
 * - 12 种专业视觉版式：封面（`cover`）、议程（`agenda`）、章节过渡（`section`）、要点卡片（`bullets`）、双栏对比（`two-column`）、
 *   核心指标看板（`metrics`）、数据表格（`table`）、左图右洞察原生图表（`chart`）、流程图（`flowchart`）、时间轴路线图（`timeline`）、
 *   分层技术架构图（`architecture`）、图文混排（`image-text`）、总结封底（`closing`）
 * - 严格解决六大排版痛点：
 *   1. 元素超出幻灯片边界 → 所有形状坐标严格约束在安全栅格内（左右边距 0.65"，底部页脚之上 ≤ 6.95"）
 *   2. 图片比例失真 → 自动读取 PNG/JPEG 像素头并执行 `fitAspectRatio` 等比居中缩放
 *   3. 文本溢出 → 自动按字数与行高预算自适应缩放字号，超出单页容量时**自动拆分为「（续）」幻灯片**，绝不让文字溢出文本框！
 *   4. 字体不兼容 → 所有文本段落与主题统一绑定 `<a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/>`
 *   5. 页面布局不统一 → 母版统一顶部品牌色带、页眉导览与页码徽标
 *   6. 图表和文字重叠 → 图表与配图版式采用无交集双分区坐标栅格，且 `validate()` 执行两两包围盒 AABB 碰撞检测
 * - 支持演讲备注（`notesSlideN.xml`）、PPTX 读取、编辑、8 项深度质检与受控自动修复
 */
import {
  base64ToUint8,
  escapeXml,
  fitAspectRatio,
  parseImageHeader,
  unescapeXml,
  utf8Decode,
} from '../binary.js'
import { inspectOoxmlEntriesSecurity, sanitizeArtifactFilename } from '../security.js'
import {
  ARTIFACT_MIME_TYPES,
  type ArtifactCreateInput,
  type ArtifactEditInput,
  type ArtifactPreviewInput,
  type ArtifactProvider,
  type ArtifactReadInput,
  type ArtifactReadResult,
  type ArtifactRepairInput,
  type ArtifactResult,
  type ArtifactValidateInput,
  type DocxTableSpec,
  type ExtractedSlide,
  type PptxChartSpec,
  type PptxCreateSpec,
  type PptxDiagramNode,
  type PptxSlideLayout,
  type PptxSlideSpec,
  type PptxThemeName,
  type PreviewResult,
  type ValidationIssue,
  type ValidationResult,
} from '../types.js'
import { createZipArchive, readZipArchive, type ZipInputEntry } from '../zip.js'
import { checkXmlWellFormed } from './docx-provider.js'

/** 1 英寸 = 914400 EMU; 1 pt = 12700 EMU */
const INCH_TO_EMU = 914400

function inToEmu(inches: number): number {
  return Math.round(inches * INCH_TO_EMU)
}

function emuToIn(emu: number): number {
  return Math.round((emu / INCH_TO_EMU) * 1000) / 1000
}

interface SlideThemePalette {
  name: PptxThemeName
  primaryHex: string
  secondaryHex: string
  accentHex: string
  darkBgHex: string
  canvasBgHex: string
  cardBgHex: string
  cardBorderHex: string
  titleTextHex: string
  bodyTextHex: string
  mutedTextHex: string
  chartSeries: readonly string[]
}

const THEMES: Readonly<Record<PptxThemeName, SlideThemePalette>> = {
  'executive-navy': {
    name: 'executive-navy',
    primaryHex: '0F2942',
    secondaryHex: '1D70B8',
    accentHex: '0EA5E9',
    darkBgHex: '0B1F33',
    canvasBgHex: 'F8FAFC',
    cardBgHex: 'FFFFFF',
    cardBorderHex: 'DCE5F0',
    titleTextHex: '0F2942',
    bodyTextHex: '1E293B',
    mutedTextHex: '64748B',
    chartSeries: ['1D70B8', '0EA5E9', '10B981', 'F59E0B', '6366F1'],
  },
  'tech-slate': {
    name: 'tech-slate',
    primaryHex: '1E1B4B',
    secondaryHex: '4F46E5',
    accentHex: '06B6D4',
    darkBgHex: '0F172A',
    canvasBgHex: 'F8FAFC',
    cardBgHex: 'FFFFFF',
    cardBorderHex: 'E2E8F0',
    titleTextHex: '0F172A',
    bodyTextHex: '1E293B',
    mutedTextHex: '64748B',
    chartSeries: ['4F46E5', '06B6D4', '8B5CF6', '10B981', 'F43F5E'],
  },
  'growth-emerald': {
    name: 'growth-emerald',
    primaryHex: '064E3B',
    secondaryHex: '059669',
    accentHex: '10B981',
    darkBgHex: '022C22',
    canvasBgHex: 'F7FBF9',
    cardBgHex: 'FFFFFF',
    cardBorderHex: 'D1FAE5',
    titleTextHex: '064E3B',
    bodyTextHex: '1E293B',
    mutedTextHex: '64748B',
    chartSeries: ['059669', '10B981', '0EA5E9', 'F59E0B', '6366F1'],
  },
  'academic-ivory': {
    name: 'academic-ivory',
    primaryHex: '1E3A5F',
    secondaryHex: '3B6998',
    accentHex: 'B45309',
    darkBgHex: '172B46',
    canvasBgHex: 'FCFBF9',
    cardBgHex: 'FFFFFF',
    cardBorderHex: 'E5E0D8',
    titleTextHex: '1E3A5F',
    bodyTextHex: '27272A',
    mutedTextHex: '71717A',
    chartSeries: ['1E3A5F', '3B6998', 'B45309', '059669', '6D28D9'],
  },
  'warm-coral': {
    name: 'warm-coral',
    primaryHex: '7C2D12',
    secondaryHex: 'EA580C',
    accentHex: 'F97316',
    darkBgHex: '431407',
    canvasBgHex: 'FFFBF7',
    cardBgHex: 'FFFFFF',
    cardBorderHex: 'FED7AA',
    titleTextHex: '7C2D12',
    bodyTextHex: '292524',
    mutedTextHex: '78716C',
    chartSeries: ['EA580C', 'F97316', '0EA5E9', '10B981', '8B5CF6'],
  },
}

interface SlideCanvasSize {
  widthIn: number
  heightIn: number
  widthEmu: number
  heightEmu: number
}

function resolveSlideCanvas(aspectRatio?: '16:9' | '4:3'): SlideCanvasSize {
  if (aspectRatio === '4:3') {
    return { widthIn: 10, heightIn: 7.5, widthEmu: 9144000, heightEmu: 6858000 }
  }
  return { widthIn: 13.333, heightIn: 7.5, widthEmu: 12192000, heightEmu: 6858000 }
}

/**
 * 预处理幻灯片序列：
 * 1. 若首张不是封面，且未显式指定 layout，为第一页智能匹配或保留；
 * 2. **自动文本防溢出分片**：当单页 `bullets` 条数超过 6 条或总字数超过单页安全容量（>380 字）时，
 *    自动拆分为多张连续幻灯片（标题追加 `（续）`），从源头杜绝文本溢出幻灯片底边！
 */
function normalizeAndPaginateSlides(slides: readonly PptxSlideSpec[], deckTitle: string): PptxSlideSpec[] {
  if (slides.length === 0) {
    return [{ layout: 'cover', title: deckTitle || '演示文稿' }]
  }

  const expanded: PptxSlideSpec[] = []
  slides.forEach((slide, idx) => {
    const inferredLayout = inferSlideLayout(slide, idx, slides.length)
    const normalized: PptxSlideSpec = { ...slide, layout: inferredLayout }

    if (
      (inferredLayout === 'bullets' || inferredLayout === 'agenda' || inferredLayout === 'closing') &&
      normalized.bullets &&
      normalized.bullets.length > 0
    ) {
      const chunks = splitBulletsForSafeCapacity(normalized.bullets, 6, 340)
      chunks.forEach((chunk, cIdx) => {
        const baseSpec: PptxSlideSpec = {
          ...normalized,
          title: cIdx === 0 ? normalized.title : `${normalized.title}（续 ${cIdx + 1}）`,
          bullets: chunk,
        }
        if (cIdx > 0) {
          delete baseSpec.notes
        }
        expanded.push(baseSpec)
      })
      return
    }

    expanded.push(normalized)
  })

  return expanded
}

function inferSlideLayout(slide: PptxSlideSpec, index: number, total: number): PptxSlideLayout {
  if (slide.layout) return slide.layout
  if (slide.chart) return 'chart'
  if (slide.image) return 'image-text'
  if (slide.table) return 'table'
  if (slide.metrics?.length) return 'metrics'
  if (slide.diagramNodes?.length) {
    const hasLayer = slide.diagramNodes.some((n) => Boolean(n.layer))
    if (hasLayer) return 'architecture'
    if (/路线|时间|阶段|里程碑|timeline|roadmap/i.test(slide.title)) return 'timeline'
    return 'flowchart'
  }
  if (slide.leftBullets?.length || slide.rightBullets?.length) return 'two-column'
  if (index === 0 && !slide.bullets?.length) return 'cover'
  if (index === total - 1 && total >= 4 && (!slide.bullets || slide.bullets.length <= 3)) {
    return 'closing'
  }
  return 'bullets'
}

function splitBulletsForSafeCapacity(
  bullets: readonly string[],
  maxItemsPerSlide: number,
  maxCharsPerSlide: number,
): string[][] {
  const pages: string[][] = []
  let current: string[] = []
  let chars = 0

  for (const raw of bullets) {
    const clean = raw.trim()
    if (!clean) continue
    // 超长单条要点软截断保护（防止一条 800 字长段落撑破单框）
    const clipped = clean.length > 180 ? `${clean.slice(0, 178)}…` : clean
    if (
      current.length > 0 &&
      (current.length >= maxItemsPerSlide || chars + clipped.length > maxCharsPerSlide)
    ) {
      pages.push(current)
      current = [clipped]
      chars = clipped.length
    } else {
      current.push(clipped)
      chars += clipped.length
    }
  }
  if (current.length > 0) pages.push(current)
  return pages.length ? pages : [[]]
}

export class PptxProvider implements ArtifactProvider<'pptx'> {
  readonly format = 'pptx' as const

  async create(input: ArtifactCreateInput<'pptx'>): Promise<ArtifactResult> {
    const spec = input.spec
    const filename = sanitizeArtifactFilename(input.filename ?? spec.title, 'pptx')
    const bytes = await compilePptxDeck(spec)
    const slides = normalizeAndPaginateSlides(spec.slides, spec.title)

    return {
      format: 'pptx',
      mimeType: ARTIFACT_MIME_TYPES.pptx,
      filename,
      bytes,
      slideCount: slides.length,
      metadata: {
        slideCount: slides.length,
        theme: spec.theme ?? 'executive-navy',
        aspectRatio: spec.aspectRatio ?? '16:9',
      },
    }
  }

  async read(input: ArtifactReadInput): Promise<ArtifactReadResult> {
    const entries = await readZipArchive(input.bytes)
    const sec = inspectOoxmlEntriesSecurity(entries)
    if (!sec.ok) throw new Error(sec.reason ?? 'PPTX 安全检查未通过')

    const presRaw = entries.get('ppt/presentation.xml')
    if (!presRaw) throw new Error('无效的 PPTX 文件：缺少 ppt/presentation.xml')
    const presXml = utf8Decode(presRaw)

    const sldSzMatch = /<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/.exec(presXml)
    const widthEmu = sldSzMatch ? Number(sldSzMatch[1]) : 12192000
    const heightEmu = sldSzMatch ? Number(sldSzMatch[2]) : 6858000
    const widthPt = Math.round((widthEmu / 12700) * 100) / 100
    const heightPt = Math.round((heightEmu / 12700) * 100) / 100

    // 按 slide1.xml .. slideN.xml 顺序解析
    const slidePaths = [...entries.keys()]
      .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml/i.exec(a)?.[1] ?? 0)
        const nb = Number(/slide(\d+)\.xml/i.exec(b)?.[1] ?? 0)
        return na - nb
      })

    const slides: ExtractedSlide[] = []
    const tables: DocxTableSpec[] = []
    const textBlocks: string[] = []

    for (let idx = 0; idx < slidePaths.length; idx++) {
      const slidePath = slidePaths[idx]!
      const slideNum = idx + 1
      const slideXml = utf8Decode(entries.get(slidePath)!)
      const relsPath = `ppt/slides/_rels/slide${/slide(\d+)\.xml/i.exec(slidePath)?.[1] ?? slideNum}.xml.rels`
      const relsXml = entries.has(relsPath) ? utf8Decode(entries.get(relsPath)!) : ''

      let notesText: string | undefined
      const notesTarget = /Type="[^"]*\/notesSlide"[^>]*Target="([^"]+)"/.exec(relsXml)?.[1]
      if (notesTarget) {
        const notesFile = `ppt/notesSlides/${notesTarget.split('/').pop()}`
        if (entries.has(notesFile)) {
          notesText = extractDrawingTexts(utf8Decode(entries.get(notesFile)!)).join('\n').trim() || undefined
        }
      }

      const parsedSlide = parseSlideXml(slideNum, slideXml, notesText, tables)
      slides.push(parsedSlide)
      textBlocks.push(
        `[Slide ${slideNum}] ${parsedSlide.title}\n${parsedSlide.texts.join('\n')}${notesText ? `\n(备注: ${notesText})` : ''}`.trim(),
      )
    }

    const images: Array<{ path: string; byteSize: number; widthPx?: number; heightPx?: number }> = []
    for (const [path, data] of entries) {
      if (path.startsWith('ppt/media/')) {
        const dim = parseImageHeader(data)
        images.push({
          path,
          byteSize: data.byteLength,
          ...(dim ? { widthPx: dim.widthPx, heightPx: dim.heightPx } : {}),
        })
      }
    }

    return {
      format: 'pptx',
      text: textBlocks.join('\n\n'),
      pageCount: slides.length,
      pageDimensionsPt: [{ widthPt, heightPt }],
      slides,
      tables,
      images,
      metadata: {
        slideCount: slides.length,
        widthIn: emuToIn(widthEmu),
        heightIn: emuToIn(heightEmu),
      },
    }
  }

  async edit(input: ArtifactEditInput<'pptx'>): Promise<ArtifactResult> {
    const entries = await readZipArchive(input.bytes)
    const sec = inspectOoxmlEntriesSecurity(entries)
    if (!sec.ok) throw new Error(sec.reason ?? '原 PPTX 安全检查未通过')

    // 1. 文本查找替换
    if (input.edit.replaceText?.length) {
      for (const [path, bytes] of entries) {
        if (!/^ppt\/(?:slides\/slide|notesSlides\/notesSlide)\d+\.xml$/i.test(path)) continue
        let xml = utf8Decode(bytes)
        for (const item of input.edit.replaceText) {
          if (!item.find) continue
          xml = xml.replace(/(<a:t>)([\s\S]*?)(<\/a:t>)/g, (_m, o: string, inner: string, c: string) => {
            const updated = unescapeXml(inner).split(item.find).join(item.replace)
            return `${o}${escapeXml(updated)}${c}`
          })
        }
        entries.set(path, new TextEncoder().encode(xml))
      }
    }

    // 2. 更新演讲备注
    if (input.edit.updateNotes?.length) {
      for (const item of input.edit.updateNotes) {
        const notesPath = `ppt/notesSlides/notesSlide${item.page}.xml`
        if (entries.has(notesPath)) {
          entries.set(notesPath, new TextEncoder().encode(buildNotesSlideXml(item.notes)))
        }
      }
    }

    // 3. 若有追加或替换完整幻灯片，读取已有结构合并后重新编译整套主题一致的 PPTX
    if (input.edit.appendSlides?.length || input.edit.replaceSlides?.length) {
      const readRes = await this.read({ format: 'pptx', bytes: await repackMapToZip(entries) })
      const rebuiltSlides: PptxSlideSpec[] = (readRes.slides ?? []).map((s) => ({
        title: s.title,
        bullets: s.texts,
        ...(s.notes ? { notes: s.notes } : {}),
      }))

      for (const rep of input.edit.replaceSlides ?? []) {
        const idx = rep.page - 1
        if (idx >= 0 && idx < rebuiltSlides.length) {
          rebuiltSlides[idx] = rep.slide
        }
      }
      for (const app of input.edit.appendSlides ?? []) {
        rebuiltSlides.push(app)
      }

      const filename = sanitizeArtifactFilename(input.filename ?? 'edited.pptx', 'pptx')
      const bytes = await compilePptxDeck({
        title: rebuiltSlides[0]?.title ?? 'Presentation',
        slides: rebuiltSlides,
      })
      return {
        format: 'pptx',
        mimeType: ARTIFACT_MIME_TYPES.pptx,
        filename,
        bytes,
        slideCount: rebuiltSlides.length,
      }
    }

    const filename = sanitizeArtifactFilename(input.filename ?? 'edited.pptx', 'pptx')
    const outBytes = await repackMapToZip(entries)
    return {
      format: 'pptx',
      mimeType: ARTIFACT_MIME_TYPES.pptx,
      filename,
      bytes: outBytes,
    }
  }

  /**
   * PPT 8 项深度质量检查（对齐任务书 6.3）：
   * 1. 幻灯片数量与 ZIP/XML 结构合法性
   * 2. 页面尺寸（16:9 / 4:3 标准画布校验）
   * 3. 元素边界检查（是否有形状/图表/图片超出画布宽或高）
   * 4. 文本溢出检查（根据框面积、字号与字符数计算容纳上限）
   * 5. 图片比例失真检查（渲染宽高比 vs PNG/JPEG 真实像素宽高比偏差 > 8% 告警）
   * 6. 元素重叠检查（排除背景装饰底板后，内容框/图表/表格/图片两两 AABB 碰撞面积检查）
   * 7. 中文字体兼容检查（`<a:ea typeface="..."/>`）
   * 8. 图表完整性检查（`ppt/charts/chartN.xml` 存在且系列有效）
   */
  async validate(input: ArtifactValidateInput): Promise<ValidationResult> {
    const issues: ValidationIssue[] = []
    let entries: Map<string, Uint8Array>

    try {
      entries = await readZipArchive(input.bytes)
    } catch (error) {
      return {
        valid: false,
        format: 'pptx',
        score: 0,
        issues: [
          {
            code: 'pptx_zip_corrupted',
            severity: 'error',
            message: `PPTX ZIP 包损坏：${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        stats: { byteSize: input.bytes.byteLength },
        checkedAt: Date.now(),
      }
    }

    const sec = inspectOoxmlEntriesSecurity(entries)
    if (!sec.ok) {
      issues.push({
        code: 'pptx_security_violation',
        severity: 'error',
        message: sec.reason ?? 'OOXML 安全检查未通过',
      })
    }

    for (const req of ['[Content_Types].xml', 'ppt/presentation.xml', 'ppt/theme/theme1.xml']) {
      if (!entries.has(req)) {
        issues.push({
          code: 'pptx_missing_part',
          severity: 'error',
          message: `缺少必需的 PPTX 组件：${req}`,
        })
      }
    }

    for (const [path, bytes] of entries) {
      if (!path.endsWith('.xml') && !path.endsWith('.rels')) continue
      const xmlErr = checkXmlWellFormed(utf8Decode(bytes))
      if (xmlErr) {
        issues.push({
          code: 'pptx_invalid_xml',
          severity: 'error',
          message: `${path} XML 结构损坏：${xmlErr}`,
          location: path,
        })
      }
    }

    if (issues.some((i) => i.code === 'pptx_missing_part' || i.code === 'pptx_invalid_xml')) {
      return {
        valid: false,
        format: 'pptx',
        score: 10,
        issues,
        stats: { entryCount: entries.size },
        checkedAt: Date.now(),
      }
    }

    const presXml = utf8Decode(entries.get('ppt/presentation.xml')!)
    const sldSz = /<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/.exec(presXml)
    const slideWIn = sldSz ? emuToIn(Number(sldSz[1])) : 13.333
    const slideHIn = sldSz ? emuToIn(Number(sldSz[2])) : 7.5

    if (slideWIn < 6 || slideHIn < 4) {
      issues.push({
        code: 'pptx_abnormal_slide_size',
        severity: 'error',
        message: `幻灯片画布尺寸异常（${slideWIn}" × ${slideHIn}"）`,
      })
    }

    const themeXml = utf8Decode(entries.get('ppt/theme/theme1.xml')!)
    if (!/<a:ea\b[^>]*typeface="[^"]+"/.test(themeXml)) {
      issues.push({
        code: 'pptx_missing_cjk_font',
        severity: 'warning',
        message: 'PPT 主题未声明东亚中文字体（a:ea），跨设备放映可能出现字体回退错位',
        autoRepairable: true,
      })
    }

    const readRes = await this.read({ format: 'pptx', bytes: input.bytes })
    const slides = readRes.slides ?? []
    if (slides.length === 0) {
      issues.push({
        code: 'pptx_no_slides',
        severity: 'error',
        message: 'PPTX 不包含任何幻灯片',
      })
    }

    // 逐页检查：边界、文本溢出、元素重叠、图片比例与图表完整性
    for (const slide of slides) {
      const slideFile = `ppt/slides/slide${slide.page}.xml`
      const slideXml = entries.has(slideFile) ? utf8Decode(entries.get(slideFile)!) : ''
      const relsFile = `ppt/slides/_rels/slide${slide.page}.xml.rels`
      const relsMap = parseRelsTargetMap(entries.get(relsFile))

      const elements = slide.elements ?? []

      // 3. 元素边界检查
      for (const el of elements) {
        if (
          el.xIn < -0.05 ||
          el.yIn < -0.05 ||
          el.xIn + el.wIn > slideWIn + 0.08 ||
          el.yIn + el.hIn > slideHIn + 0.08
        ) {
          issues.push({
            code: 'pptx_element_out_of_bounds',
            severity: 'error',
            message: `第 ${slide.page} 页元素 "${el.label ?? el.kind}" 超出幻灯片边界（x=${el.xIn}", y=${el.yIn}", w=${el.wIn}", h=${el.hIn}"，画布 ${slideWIn}"×${slideHIn}"）`,
            location: `slide[${slide.page}]`,
            autoRepairable: true,
          })
        }

        // 4. 文本溢出容量检查
        if (el.kind === 'text' && (el.textLength ?? 0) > 0 && el.wIn > 0.3 && el.hIn > 0.2) {
          const fontPt = el.fontSizePt ?? 14
          const charWidthIn = (fontPt * 1.05) / 72
          const lineHeightIn = (fontPt * 1.4) / 72
          const charsPerLine = Math.max(1, Math.floor((el.wIn - 0.15) / charWidthIn))
          const maxLines = Math.max(1, Math.floor((el.hIn + 0.12) / lineHeightIn))
          const capacity = charsPerLine * maxLines
          if ((el.textLength ?? 0) > capacity * 1.35 && (el.textLength ?? 0) > 28) {
            issues.push({
              code: 'pptx_text_overflow',
              severity: 'warning',
              message: `第 ${slide.page} 页文本框 "${el.label ?? '正文'}" 字数（${el.textLength}）超过框体安全容量（约 ${capacity} 字），存在溢出风险`,
              location: `slide[${slide.page}]`,
              autoRepairable: true,
            })
          }
        }
      }

      // 5. 图片宽高比失真检查
      for (const picMatch of slideXml.matchAll(/<p:pic\b[\s\S]*?<\/p:pic>/g)) {
        const picXml = picMatch[0]
        const rId = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(picXml)?.[1]
        const extMatch = /<a:ext\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/.exec(picXml)
        if (!rId || !extMatch) continue
        const target = relsMap.get(rId)
        const mediaPath = target ? `ppt/media/${target.split('/').pop()}` : ''
        const mediaBytes = mediaPath ? entries.get(mediaPath) : undefined
        if (!mediaBytes) {
          issues.push({
            code: 'pptx_missing_image_binary',
            severity: 'error',
            message: `第 ${slide.page} 页引用的图片资源缺失（${rId}）`,
          })
          continue
        }
        const imgDim = parseImageHeader(mediaBytes)
        const cx = Number(extMatch[1])
        const cy = Number(extMatch[2])
        if (imgDim && cx > 0 && cy > 0) {
          const boxRatio = cx / cy
          const imgRatio = imgDim.widthPx / imgDim.heightPx
          const drift = Math.abs(boxRatio - imgRatio) / imgRatio
          if (drift > 0.08) {
            issues.push({
              code: 'pptx_image_aspect_distortion',
              severity: 'warning',
              message: `第 ${slide.page} 页图片宽高比失真（偏差 ${Math.round(drift * 100)}%）`,
              location: `slide[${slide.page}]`,
              autoRepairable: true,
            })
          }
        }
      }

      // 6. 元素碰撞重叠检查（检查前景内容元素：chart / table / image / text 之间是否大面积重叠）
      const foreground = elements.filter((el) => el.kind !== 'shape')
      for (let i = 0; i < foreground.length; i++) {
        for (let j = i + 1; j < foreground.length; j++) {
          const a = foreground[i]!
          const b = foreground[j]!
          const ix = Math.max(0, Math.min(a.xIn + a.wIn, b.xIn + b.wIn) - Math.max(a.xIn, b.xIn))
          const iy = Math.max(0, Math.min(a.yIn + a.hIn, b.yIn + b.hIn) - Math.max(a.yIn, b.yIn))
          const interArea = ix * iy
          if (interArea <= 0.08) continue
          const minArea = Math.min(a.wIn * a.hIn, b.wIn * b.hIn)
          if (minArea > 0 && interArea / minArea > 0.15) {
            const involvesChartOrMedia =
              a.kind === 'chart' || b.kind === 'chart' || a.kind === 'image' || b.kind === 'image' || a.kind === 'table' || b.kind === 'table'
            issues.push({
              code: 'pptx_element_overlap',
              severity: involvesChartOrMedia ? 'error' : 'warning',
              message: `第 ${slide.page} 页元素 "${a.label ?? a.kind}" 与 "${b.label ?? b.kind}" 发生重叠（重叠占比 ${Math.round((interArea / minArea) * 100)}%）`,
              location: `slide[${slide.page}]`,
              autoRepairable: true,
            })
          }
        }
      }

      // 8. 图表完整性检查
      for (const chartRef of slideXml.matchAll(/<c:chart\b[^>]*r:id="([^"]+)"/g)) {
        const rId = chartRef[1]!
        const target = relsMap.get(rId)
        const chartPath = target ? `ppt/charts/${target.split('/').pop()}` : ''
        if (!chartPath || !entries.has(chartPath)) {
          issues.push({
            code: 'pptx_broken_chart_reference',
            severity: 'error',
            message: `第 ${slide.page} 页图表组件缺失（${rId}）`,
          })
        } else {
          const chartXml = utf8Decode(entries.get(chartPath)!)
          if (!/<c:ser\b/.test(chartXml)) {
            issues.push({
              code: 'pptx_empty_chart_series',
              severity: 'error',
              message: `第 ${slide.page} 页图表缺少任何有效数据系列 (<c:ser>)`,
            })
          }
        }
      }
    }

    const errorCount = issues.filter((i) => i.severity === 'error').length
    const warningCount = issues.filter((i) => i.severity === 'warning').length
    const score = Math.max(0, 100 - errorCount * 30 - warningCount * 10)

    return {
      valid: errorCount === 0,
      format: 'pptx',
      score,
      issues,
      stats: {
        byteSize: input.bytes.byteLength,
        slideCount: slides.length,
        slideWidthIn: slideWIn,
        slideHeightIn: slideHIn,
      },
      checkedAt: Date.now(),
    }
  }

  /**
   * PPTX 受控自动修复：
   * - 越界元素自动收敛回画布安全边界 `[0.4", slideW - 0.4"] × [0.3", slideH - 0.35"]`
   * - 文本溢出自动缩小 `<a:rPr sz="..."/>` 字号（按比例下调至最小 10pt）
   * - 图片比例失真自动按原始像素宽高比修正 `cy`
   * - 补齐主题东亚中文字体槽
   */
  async repair(input: ArtifactRepairInput): Promise<Uint8Array | null> {
    const codes = new Set(input.issues.map((i) => i.code))
    const entries = await readZipArchive(input.bytes)
    const presRaw = entries.get('ppt/presentation.xml')
    if (!presRaw) return null

    const presXml = utf8Decode(presRaw)
    const sldSz = /<p:sldSz\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/.exec(presXml)
    const maxW = sldSz ? Number(sldSz[1]) : 12192000
    const maxH = sldSz ? Number(sldSz[2]) : 6858000
    const pad = inToEmu(0.35)

    let mutated = false

    if (codes.has('pptx_missing_cjk_font') && entries.has('ppt/theme/theme1.xml')) {
      const themeXml = utf8Decode(entries.get('ppt/theme/theme1.xml')!)
      const fixedTheme = themeXml.replace(/<a:ea\s+typeface=""\s*\/>/g, '<a:ea typeface="微软雅黑"/>')
      if (fixedTheme !== themeXml) {
        entries.set('ppt/theme/theme1.xml', new TextEncoder().encode(fixedTheme))
        mutated = true
      }
    }

    for (const [path, bytes] of entries) {
      if (!/^ppt\/slides\/slide\d+\.xml$/i.test(path)) continue
      let xml = utf8Decode(bytes)
      let slideChanged = false

      if (codes.has('pptx_element_out_of_bounds')) {
        xml = xml.replace(
          /<a:xfrm>(\s*)<a:off\s+x="(-?\d+)"\s+y="(-?\d+)"\s*\/>(\s*)<a:ext\s+cx="(\d+)"\s+cy="(\d+)"\s*\/>(\s*)<\/a:xfrm>/g,
          (_m, s1: string, xStr: string, yStr: string, s2: string, cxStr: string, cyStr: string, s3: string) => {
            let x = Number(xStr)
            let y = Number(yStr)
            let cx = Number(cxStr)
            let cy = Number(cyStr)
            if (x >= 0 && y >= 0 && x + cx <= maxW && y + cy <= maxH) return _m

            x = Math.max(pad, Math.min(x, maxW - pad * 2))
            y = Math.max(pad, Math.min(y, maxH - pad * 2))
            if (x + cx > maxW - pad) cx = Math.max(inToEmu(1), maxW - pad - x)
            if (y + cy > maxH - pad) cy = Math.max(inToEmu(0.5), maxH - pad - y)
            slideChanged = true
            return `<a:xfrm>${s1}<a:off x="${x}" y="${y}"/>${s2}<a:ext cx="${cx}" cy="${cy}"/>${s3}</a:xfrm>`
          },
        )
      }

      if (codes.has('pptx_text_overflow')) {
        xml = xml.replace(/\bsz="(\d+)"/g, (full, szStr: string) => {
          const sz = Number(szStr)
          if (sz <= 1100 || sz >= 2600) return full
          slideChanged = true
          return `sz="${Math.max(1050, Math.round(sz * 0.82))}"`
        })
      }

      if (codes.has('pptx_image_aspect_distortion')) {
        const slideNum = /slide(\d+)\.xml/i.exec(path)?.[1] ?? '1'
        const relsMap = parseRelsTargetMap(entries.get(`ppt/slides/_rels/slide${slideNum}.xml.rels`))
        xml = xml.replace(/<p:pic\b[\s\S]*?<\/p:pic>/g, (picXml) => {
          const rId = /<a:blip\b[^>]*r:embed="([^"]+)"/.exec(picXml)?.[1]
          const target = rId ? relsMap.get(rId) : undefined
          const mediaBytes = target ? entries.get(`ppt/media/${target.split('/').pop()}`) : undefined
          const dim = mediaBytes ? parseImageHeader(mediaBytes) : null
          if (!dim) return picXml
          return picXml.replace(
            /<a:ext\s+cx="(\d+)"\s+cy="(\d+)"\s*\/>/,
            (_m, cxStr: string, cyStr: string) => {
              const fitted = fitAspectRatio(dim.widthPx, dim.heightPx, Number(cxStr), Number(cyStr))
              slideChanged = true
              return `<a:ext cx="${Math.round(fitted.width)}" cy="${Math.round(fitted.height)}"/>`
            },
          )
        })
      }

      if (slideChanged) {
        entries.set(path, new TextEncoder().encode(xml))
        mutated = true
      }
    }

    if (!mutated) return null
    return repackMapToZip(entries)
  }

  async preview(input: ArtifactPreviewInput): Promise<PreviewResult> {
    const readRes = await this.read({ format: 'pptx', bytes: input.bytes })
    const slides = readRes.slides ?? []
    const maxPages = Math.max(1, input.maxPages ?? 10)
    const dim = readRes.pageDimensionsPt?.[0] ?? { widthPt: 960, heightPt: 540 }

    return {
      format: 'pptx',
      totalItems: slides.length,
      pages: slides.slice(0, maxPages).map((s) => ({
        pageNumber: s.page,
        title: s.title,
        summary: s.texts.join(' · ').slice(0, 220) || s.title,
        widthPt: dim.widthPt,
        heightPt: dim.heightPt,
      })),
      renderedVia: 'native-inspector',
    }
  }
}

// ================================================================
// PresentationML 编译器与 12 套专业视觉版式引擎
// ================================================================

async function compilePptxDeck(spec: PptxCreateSpec): Promise<Uint8Array> {
  const theme = THEMES[spec.theme ?? 'executive-navy'] ?? THEMES['executive-navy']
  const canvas = resolveSlideCanvas(spec.aspectRatio)
  const slides = normalizeAndPaginateSlides(spec.slides, spec.title)
  const brandText = spec.masterBrandText?.trim() || spec.title.trim() || 'Xiaoman Presentation'

  const zipEntries: ZipInputEntry[] = []
  const contentTypeOverrides: string[] = [
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/presProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presProps+xml"/>',
    '<Override PartName="/ppt/viewProps.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.viewProps+xml"/>',
    '<Override PartName="/ppt/tableStyles.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.tableStyles+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
  ]

  const presRels: Array<{ id: string; type: string; target: string }> = [
    {
      id: 'rIdMaster1',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
      target: 'slideMasters/slideMaster1.xml',
    },
    {
      id: 'rIdPresProps',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/presProps',
      target: 'presProps.xml',
    },
    {
      id: 'rIdViewProps',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/viewProps',
      target: 'viewProps.xml',
    },
    {
      id: 'rIdTheme1',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
      target: 'theme/theme1.xml',
    },
    {
      id: 'rIdTableStyles',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/tableStyles',
      target: 'tableStyles.xml',
    },
  ]

  let nextChartSeq = 1
  let nextMediaSeq = 1
  let hasPng = false
  let hasJpeg = false

  slides.forEach((slide, idx) => {
    const slideNum = idx + 1
    const slideRelId = `rIdSlide${slideNum}`
    presRels.push({
      id: slideRelId,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
      target: `slides/slide${slideNum}.xml`,
    })
    contentTypeOverrides.push(
      `<Override PartName="/ppt/slides/slide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    )

    const slideRels: Array<{ id: string; type: string; target: string }> = [
      {
        id: 'rIdLayout1',
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout',
        target: '../slideLayouts/slideLayout1.xml',
      },
    ]

    let chartRelId: string | undefined
    if (slide.chart) {
      const chartNum = nextChartSeq++
      chartRelId = 'rIdChart1'
      slideRels.push({
        id: chartRelId,
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart',
        target: `../charts/chart${chartNum}.xml`,
      })
      contentTypeOverrides.push(
        `<Override PartName="/ppt/charts/chart${chartNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
      )
      zipEntries.push({
        path: `ppt/charts/chart${chartNum}.xml`,
        data: buildPptxChartXml(slide.chart, theme),
      })
    }

    let imageMeta: { relId: string; widthPx: number; heightPx: number } | undefined
    if (slide.image) {
      const imgBytes = base64ToUint8(slide.image.base64)
      const header = parseImageHeader(imgBytes)
      if (!header) throw new Error(`第 ${slideNum} 页幻灯片包含无效的 PNG/JPEG 图片数据`)
      if (header.format === 'png') hasPng = true
      else hasJpeg = true

      const mediaNum = nextMediaSeq++
      const mediaFilename = `image${mediaNum}.${header.format === 'png' ? 'png' : 'jpeg'}`
      zipEntries.push({
        path: `ppt/media/${mediaFilename}`,
        data: imgBytes,
        store: true,
      })
      const relId = 'rIdImg1'
      slideRels.push({
        id: relId,
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
        target: `../media/${mediaFilename}`,
      })
      imageMeta = { relId, widthPx: header.widthPx, heightPx: header.heightPx }
    }

    if (slide.notes?.trim()) {
      slideRels.push({
        id: 'rIdNotes1',
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide',
        target: `../notesSlides/notesSlide${slideNum}.xml`,
      })
      contentTypeOverrides.push(
        `<Override PartName="/ppt/notesSlides/notesSlide${slideNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
      )
      zipEntries.push({
        path: `ppt/notesSlides/notesSlide${slideNum}.xml`,
        data: buildNotesSlideXml(slide.notes.trim()),
      })
      zipEntries.push({
        path: `ppt/notesSlides/_rels/notesSlide${slideNum}.xml.rels`,
        data: buildPptRelsXml([
          {
            id: 'rIdSlideRef',
            type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide',
            target: `../slides/slide${slideNum}.xml`,
          },
        ]),
      })
    }

    zipEntries.push({
      path: `ppt/slides/slide${slideNum}.xml`,
      data: renderSlideXml({
        slide,
        slideNumber: slideNum,
        totalSlides: slides.length,
        brandText,
        author: spec.author ?? 'Xiaoman Agent',
        theme,
        canvas,
        ...(chartRelId ? { chartRelId } : {}),
        ...(imageMeta ? { imageMeta } : {}),
      }),
    })

    zipEntries.push({
      path: `ppt/slides/_rels/slide${slideNum}.xml.rels`,
      data: buildPptRelsXml(slideRels),
    })
  })

  // 母版、版式与主题文件
  zipEntries.push({
    path: 'ppt/theme/theme1.xml',
    data: buildPptxThemeXml(theme),
  })
  zipEntries.push({
    path: 'ppt/slideMasters/slideMaster1.xml',
    data: buildSlideMasterXml(theme, canvas),
  })
  zipEntries.push({
    path: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
    data: buildPptRelsXml([
      {
        id: 'rIdLayout1',
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout',
        target: '../slideLayouts/slideLayout1.xml',
      },
      {
        id: 'rIdTheme1',
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
        target: '../theme/theme1.xml',
      },
    ]),
  })
  zipEntries.push({
    path: 'ppt/slideLayouts/slideLayout1.xml',
    data: buildSlideLayoutXml(),
  })
  zipEntries.push({
    path: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
    data: buildPptRelsXml([
      {
        id: 'rIdMaster1',
        type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster',
        target: '../slideMasters/slideMaster1.xml',
      },
    ]),
  })

  zipEntries.push({
    path: 'ppt/presProps.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:presentationPr xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`,
  })
  zipEntries.push({
    path: 'ppt/viewProps.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><p:viewPr xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"/>`,
  })
  zipEntries.push({
    path: 'ppt/tableStyles.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><a:tblStyleLst xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`,
  })

  zipEntries.push({
    path: 'ppt/presentation.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
                xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst>
    <p:sldMasterId id="2147483648" r:id="rIdMaster1"/>
  </p:sldMasterIdLst>
  <p:sldIdLst>
    ${slides.map((_, idx) => `<p:sldId id="${256 + idx}" r:id="rIdSlide${idx + 1}"/>`).join('\n    ')}
  </p:sldIdLst>
  <p:sldSz cx="${canvas.widthEmu}" cy="${canvas.heightEmu}"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
  })

  zipEntries.push({
    path: 'ppt/_rels/presentation.xml.rels',
    data: buildPptRelsXml(presRels),
  })

  zipEntries.push({
    path: '_rels/.rels',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>`,
  })

  const nowIso = new Date().toISOString()
  zipEntries.push({
    path: 'docProps/core.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
                   xmlns:dc="http://purl.org/dc/elements/1.1/"
                   xmlns:dcterms="http://purl.org/dc/terms/"
                   xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <dc:title>${escapeXml(spec.title)}</dc:title>
  <dc:creator>${escapeXml(spec.author ?? 'Xiaoman Agent')}</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>
</cp:coreProperties>`,
  })
  zipEntries.push({
    path: 'docProps/app.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>Xiaoman Artifact Engine V1.0</Application>
  <Slides>${slides.length}</Slides>
</Properties>`,
  })

  zipEntries.push({
    path: '[Content_Types].xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  ${hasPng ? '<Default Extension="png" ContentType="image/png"/>' : ''}
  ${hasJpeg ? '<Default Extension="jpeg" ContentType="image/jpeg"/>' : ''}
  ${contentTypeOverrides.join('\n  ')}
</Types>`,
  })

  return createZipArchive(zipEntries)
}

interface SlideRenderParams {
  slide: PptxSlideSpec
  slideNumber: number
  totalSlides: number
  brandText: string
  author: string
  theme: SlideThemePalette
  canvas: SlideCanvasSize
  chartRelId?: string
  imageMeta?: { relId: string; widthPx: number; heightPx: number }
}

function renderSlideXml(params: SlideRenderParams): string {
  const { slide, slideNumber, totalSlides, brandText, author, theme, canvas } = params
  const layout = slide.layout ?? 'bullets'
  const shapes: string[] = []
  let nextShapeId = 2
  const W = canvas.widthIn
  const H = canvas.heightIn
  const marginX = 0.65
  const usableW = W - marginX * 2

  // 1. 封面 / 章节过渡 / 封底：深色沉浸英雄版式
  if (layout === 'cover' || layout === 'section' || (layout === 'closing' && !(slide.bullets?.length))) {
    shapes.push(
      drawSolidRect(nextShapeId++, 'HeroBg', 0, 0, W, H, theme.darkBgHex),
      drawSolidRect(nextShapeId++, 'AccentBarLeft', 0, 0, 0.22, H, theme.accentHex),
      drawSolidRect(nextShapeId++, 'AccentStripe', marginX + 0.2, 2.05, 1.4, 0.08, theme.accentHex),
      drawTextBox(nextShapeId++, 'CoverTitle', marginX + 0.2, 2.35, usableW - 0.6, 1.6, [
        { text: slide.title, fontSizePt: 34, bold: true, colorHex: 'FFFFFF' },
      ]),
    )
    if (slide.subtitle?.trim()) {
      shapes.push(
        drawTextBox(nextShapeId++, 'CoverSubtitle', marginX + 0.2, 4.15, usableW - 1.0, 1.1, [
          { text: slide.subtitle.trim(), fontSizePt: 17, colorHex: 'CBD5E1' },
        ]),
      )
    }
    shapes.push(
      drawTextBox(nextShapeId++, 'CoverMeta', marginX + 0.2, H - 0.95, usableW - 0.4, 0.45, [
        {
          text: `${brandText}   ·   ${author}   ·   ${slideNumber} / ${totalSlides}`,
          fontSizePt: 11,
          colorHex: '94A3B8',
        },
      ]),
    )
    return wrapSlideDocument(shapes)
  }

  // 2. 标准内页母版头部与页脚栅格（标题区 y: 0.35"–1.35"；内容安全区 y: 1.50"–6.82"；页脚区 y: 7.00"–7.38"）
  shapes.push(
    drawSolidRect(nextShapeId++, 'CanvasBg', 0, 0, W, H, theme.canvasBgHex),
    drawSolidRect(nextShapeId++, 'TopRibbon', 0, 0, W, 0.1, theme.primaryHex),
    drawTextBox(nextShapeId++, 'SlideTitle', marginX, 0.35, usableW - 1.2, 0.62, [
      { text: slide.title, fontSizePt: 23, bold: true, colorHex: theme.titleTextHex },
    ]),
  )

  if (slide.subtitle?.trim()) {
    shapes.push(
      drawTextBox(nextShapeId++, 'SlideSubtitle', marginX, 0.98, usableW - 1.2, 0.36, [
        { text: slide.subtitle.trim(), fontSizePt: 12.5, colorHex: theme.mutedTextHex },
      ]),
    )
  }
  shapes.push(
    drawSolidRect(nextShapeId++, 'HeaderDivider', marginX, 1.38, usableW, 0.02, theme.cardBorderHex),
  )

  const contentTop = 1.56
  const contentHeight = H - contentTop - 0.68 // 约 5.26"

  // 3. 按具体专业版式精确计算无重叠分区坐标
  if (layout === 'metrics' && slide.metrics?.length) {
    const cards = slide.metrics.slice(0, 4)
    const gap = 0.28
    const cardW = (usableW - gap * (cards.length - 1)) / cards.length
    const cardH = slide.bullets?.length ? 2.15 : 3.1

    cards.forEach((m, i) => {
      const x = marginX + i * (cardW + gap)
      shapes.push(
        drawSolidRect(nextShapeId++, `MetricCard_${i}`, x, contentTop + 0.1, cardW, cardH, theme.cardBgHex, theme.cardBorderHex, true),
        drawSolidRect(nextShapeId++, `MetricBar_${i}`, x, contentTop + 0.1, cardW, 0.08, theme.chartSeries[i % theme.chartSeries.length]!),
        drawTextBox(nextShapeId++, `MetricText_${i}`, x + 0.2, contentTop + 0.35, cardW - 0.4, cardH - 0.45, [
          { text: m.label, fontSizePt: 12.5, bold: true, colorHex: theme.mutedTextHex },
          { text: m.value, fontSizePt: 26, bold: true, colorHex: theme.primaryHex },
          ...(m.delta ? [{ text: m.delta, fontSizePt: 11.5, bold: true, colorHex: theme.secondaryHex }] : []),
        ]),
      )
    })

    if (slide.bullets?.length) {
      const bottomY = contentTop + cardH + 0.38
      const bottomH = contentTop + contentHeight - bottomY
      shapes.push(
        drawSolidRect(nextShapeId++, 'MetricSummaryCard', marginX, bottomY, usableW, bottomH, theme.cardBgHex, theme.cardBorderHex, true),
        drawBulletsBox(nextShapeId++, 'MetricInsights', marginX + 0.25, bottomY + 0.15, usableW - 0.5, bottomH - 0.3, slide.bullets, theme),
      )
    }
  } else if (layout === 'two-column') {
    const gap = 0.4
    const colW = (usableW - gap) / 2
    const leftX = marginX
    const rightX = marginX + colW + gap

    shapes.push(
      drawSolidRect(nextShapeId++, 'LeftColCard', leftX, contentTop, colW, contentHeight, theme.cardBgHex, theme.cardBorderHex, true),
      drawSolidRect(nextShapeId++, 'LeftColHeaderBg', leftX, contentTop, colW, 0.52, theme.primaryHex),
      drawTextBox(nextShapeId++, 'LeftColTitle', leftX + 0.2, contentTop + 0.08, colW - 0.4, 0.38, [
        { text: slide.leftColumnTitle || '核心维度 A', fontSizePt: 14, bold: true, colorHex: 'FFFFFF' },
      ]),
      drawBulletsBox(
        nextShapeId++,
        'LeftColBullets',
        leftX + 0.22,
        contentTop + 0.68,
        colW - 0.44,
        contentHeight - 0.85,
        slide.leftBullets ?? slide.bullets?.slice(0, Math.ceil((slide.bullets.length || 2) / 2)) ?? [],
        theme,
      ),

      drawSolidRect(nextShapeId++, 'RightColCard', rightX, contentTop, colW, contentHeight, theme.cardBgHex, theme.cardBorderHex, true),
      drawSolidRect(nextShapeId++, 'RightColHeaderBg', rightX, contentTop, colW, 0.52, theme.secondaryHex),
      drawTextBox(nextShapeId++, 'RightColTitle', rightX + 0.2, contentTop + 0.08, colW - 0.4, 0.38, [
        { text: slide.rightColumnTitle || '核心维度 B', fontSizePt: 14, bold: true, colorHex: 'FFFFFF' },
      ]),
      drawBulletsBox(
        nextShapeId++,
        'RightColBullets',
        rightX + 0.22,
        contentTop + 0.68,
        colW - 0.44,
        contentHeight - 0.85,
        slide.rightBullets ?? slide.bullets?.slice(Math.ceil((slide.bullets.length || 2) / 2)) ?? [],
        theme,
      ),
    )
  } else if (layout === 'chart' && params.chartRelId) {
    // 左图右洞察分区栅格：严格零交集，彻底消灭图表与文字重叠！
    const hasInsights = Boolean(slide.bullets?.length)
    const chartW = hasInsights ? usableW * 0.6 : usableW
    shapes.push(
      drawChartFrame(nextShapeId++, 'SlideChart', params.chartRelId, marginX, contentTop, chartW, contentHeight - 0.1),
    )
    if (hasInsights) {
      const rightX = marginX + chartW + 0.32
      const rightW = usableW - chartW - 0.32
      shapes.push(
        drawSolidRect(nextShapeId++, 'InsightCard', rightX, contentTop, rightW, contentHeight - 0.1, theme.cardBgHex, theme.cardBorderHex, true),
        drawTextBox(nextShapeId++, 'InsightHeader', rightX + 0.2, contentTop + 0.16, rightW - 0.4, 0.4, [
          { text: '关键数据洞察', fontSizePt: 14.5, bold: true, colorHex: theme.primaryHex },
        ]),
        drawBulletsBox(
          nextShapeId++,
          'InsightBullets',
          rightX + 0.2,
          contentTop + 0.62,
          rightW - 0.4,
          contentHeight - 0.85,
          slide.bullets!,
          theme,
        ),
      )
    }
  } else if (layout === 'image-text' && params.imageMeta) {
    // 左等比配图 + 右结构化说明，严格分区零重叠、图片零失真
    const boxW = usableW * 0.46
    const boxH = contentHeight - 0.1
    const fitted = fitAspectRatio(params.imageMeta.widthPx, params.imageMeta.heightPx, boxW, boxH)
    const imgX = marginX + (boxW - fitted.width) / 2
    const imgY = contentTop + (boxH - fitted.height) / 2

    shapes.push(
      drawPictureShape(nextShapeId++, 'SlideImage', params.imageMeta.relId, imgX, imgY, fitted.width, fitted.height),
    )
    const textX = marginX + boxW + 0.36
    const textW = usableW - boxW - 0.36
    shapes.push(
      drawSolidRect(nextShapeId++, 'ImageTextCard', textX, contentTop, textW, boxH, theme.cardBgHex, theme.cardBorderHex, true),
      drawBulletsBox(
        nextShapeId++,
        'ImageTextBullets',
        textX + 0.24,
        contentTop + 0.22,
        textW - 0.48,
        boxH - 0.44,
        slide.bullets?.length ? slide.bullets : [slide.subtitle || slide.title],
        theme,
      ),
    )
  } else if (layout === 'table' && slide.table) {
    shapes.push(
      drawTableFrame(nextShapeId++, 'SlideTable', slide.table, marginX, contentTop, usableW, contentHeight - 0.15, theme),
    )
  } else if (layout === 'flowchart' || layout === 'timeline') {
    const nodes: PptxDiagramNode[] = slide.diagramNodes?.length
      ? slide.diagramNodes.slice(0, 6)
      : (slide.bullets ?? []).slice(0, 5).map((b, i) => ({
          title: `阶段 ${i + 1}`,
          subtitle: b,
        }))
    const count = Math.max(1, nodes.length)
    const arrowW = count > 1 ? 0.26 : 0
    const gap = count > 1 ? 0.12 : 0
    const nodeW = (usableW - (count - 1) * (arrowW + gap * 2)) / count
    const cardY = layout === 'timeline' ? contentTop + 0.95 : contentTop + 0.65
    const cardH = layout === 'timeline' ? 3.2 : 3.6

    if (layout === 'timeline') {
      shapes.push(
        drawSolidRect(nextShapeId++, 'TimelineAxis', marginX, contentTop + 0.55, usableW, 0.06, theme.secondaryHex),
      )
    }

    nodes.forEach((node, idx) => {
      const x = marginX + idx * (nodeW + arrowW + gap * 2)
      const color = theme.chartSeries[idx % theme.chartSeries.length]!
      if (layout === 'timeline') {
        shapes.push(
          drawSolidRect(nextShapeId++, `TimelineDot_${idx}`, x + nodeW / 2 - 0.12, contentTop + 0.46, 0.24, 0.24, color, undefined, true),
        )
      }
      shapes.push(
        drawSolidRect(nextShapeId++, `FlowCard_${idx}`, x, cardY, nodeW, cardH, theme.cardBgHex, theme.cardBorderHex, true),
        drawSolidRect(nextShapeId++, `FlowBadge_${idx}`, x, cardY, nodeW, 0.48, color),
        drawTextBox(nextShapeId++, `FlowHead_${idx}`, x + 0.1, cardY + 0.06, nodeW - 0.2, 0.36, [
          { text: `${idx + 1}. ${node.title}`, fontSizePt: 12.5, bold: true, colorHex: 'FFFFFF', align: 'center' },
        ]),
        drawTextBox(nextShapeId++, `FlowBody_${idx}`, x + 0.14, cardY + 0.62, nodeW - 0.28, cardH - 0.78, [
          { text: node.subtitle ?? '', fontSizePt: 11.5, colorHex: theme.bodyTextHex },
        ]),
      )

      if (idx < count - 1 && layout === 'flowchart') {
        const arrowX = x + nodeW + gap
        shapes.push(
          drawPresetShape(nextShapeId++, `FlowArrow_${idx}`, 'rightArrow', arrowX, cardY + cardH / 2 - 0.18, arrowW, 0.36, theme.secondaryHex),
        )
      }
    })
  } else if (layout === 'architecture') {
    const nodes: PptxDiagramNode[] = slide.diagramNodes?.length
      ? slide.diagramNodes
      : (slide.bullets ?? []).map((b, i) => ({
          layer: `第 ${i + 1} 层`,
          title: b,
        }))

    // 按 layer 分组形成 2–4 层水平技术架构图
    const layerMap = new Map<string, PptxDiagramNode[]>()
    for (const n of nodes) {
      const layerName = n.layer?.trim() || '核心架构层'
      const list = layerMap.get(layerName) ?? []
      list.push(n)
      layerMap.set(layerName, list)
    }
    const layers = [...layerMap.entries()].slice(0, 4)
    const rowGap = 0.2
    const layerH = (contentHeight - rowGap * (layers.length - 1)) / Math.max(1, layers.length)

    layers.forEach(([layerTitle, items], lIdx) => {
      const y = contentTop + lIdx * (layerH + rowGap)
      const labelW = 1.95
      const color = theme.chartSeries[lIdx % theme.chartSeries.length]!
      shapes.push(
        drawSolidRect(nextShapeId++, `ArchLayerBg_${lIdx}`, marginX, y, usableW, layerH, theme.cardBgHex, theme.cardBorderHex, true),
        drawSolidRect(nextShapeId++, `ArchLayerTag_${lIdx}`, marginX, y, labelW, layerH, color),
        drawTextBox(nextShapeId++, `ArchLayerTitle_${lIdx}`, marginX + 0.12, y + layerH / 2 - 0.22, labelW - 0.24, 0.44, [
          { text: layerTitle, fontSizePt: 13, bold: true, colorHex: 'FFFFFF', align: 'center' },
        ]),
      )

      const mods = items.slice(0, 5)
      const modAreaX = marginX + labelW + 0.22
      const modAreaW = usableW - labelW - 0.4
      const modGap = 0.16
      const modW = (modAreaW - modGap * (mods.length - 1)) / Math.max(1, mods.length)
      mods.forEach((mod, mIdx) => {
        const mx = modAreaX + mIdx * (modW + modGap)
        shapes.push(
          drawSolidRect(nextShapeId++, `ArchMod_${lIdx}_${mIdx}`, mx, y + 0.14, modW, layerH - 0.28, theme.canvasBgHex, theme.cardBorderHex, true),
          drawTextBox(nextShapeId++, `ArchModTxt_${lIdx}_${mIdx}`, mx + 0.1, y + 0.2, modW - 0.2, layerH - 0.4, [
            { text: mod.title, fontSizePt: 12, bold: true, colorHex: theme.primaryHex, align: 'center' },
            ...(mod.subtitle ? [{ text: mod.subtitle, fontSizePt: 10, colorHex: theme.mutedTextHex, align: 'center' as const }] : []),
          ]),
        )
      })
    })
  } else if (layout === 'agenda') {
    const items = (slide.bullets ?? []).slice(0, 6)
    const cols = items.length > 3 ? 2 : 1
    const rowsPerCol = Math.ceil(Math.max(1, items.length) / cols)
    const colGap = 0.36
    const rowGap = 0.24
    const cardW = (usableW - (cols - 1) * colGap) / cols
    const cardH = Math.min(1.35, (contentHeight - (rowsPerCol - 1) * rowGap) / rowsPerCol)

    items.forEach((item, i) => {
      const col = Math.floor(i / rowsPerCol)
      const row = i % rowsPerCol
      const x = marginX + col * (cardW + colGap)
      const y = contentTop + row * (cardH + rowGap)
      shapes.push(
        drawSolidRect(nextShapeId++, `AgendaCard_${i}`, x, y, cardW, cardH, theme.cardBgHex, theme.cardBorderHex, true),
        drawSolidRect(nextShapeId++, `AgendaNumBg_${i}`, x + 0.18, y + cardH / 2 - 0.26, 0.52, 0.52, theme.secondaryHex, undefined, true),
        drawTextBox(nextShapeId++, `AgendaNum_${i}`, x + 0.18, y + cardH / 2 - 0.2, 0.52, 0.4, [
          { text: String(i + 1).padStart(2, '0'), fontSizePt: 13, bold: true, colorHex: 'FFFFFF', align: 'center' },
        ]),
        drawTextBox(nextShapeId++, `AgendaTxt_${i}`, x + 0.86, y + 0.2, cardW - 1.04, cardH - 0.4, [
          { text: item, fontSizePt: 14, bold: true, colorHex: theme.bodyTextHex },
        ]),
      )
    })
  } else {
    // 标准结构化要点卡片版式（bullets / closing）
    shapes.push(
      drawSolidRect(nextShapeId++, 'MainContentCard', marginX, contentTop, usableW, contentHeight - 0.1, theme.cardBgHex, theme.cardBorderHex, true),
      drawSolidRect(nextShapeId++, 'CardLeftAccent', marginX, contentTop, 0.08, contentHeight - 0.1, theme.secondaryHex),
      drawBulletsBox(
        nextShapeId++,
        'MainBullets',
        marginX + 0.34,
        contentTop + 0.24,
        usableW - 0.64,
        contentHeight - 0.55,
        slide.bullets?.length ? slide.bullets : [slide.subtitle || slide.title],
        theme,
      ),
    )
  }

  // 统一底部品牌栏与页码
  shapes.push(
    drawTextBox(nextShapeId++, 'FooterBrand', marginX, H - 0.42, usableW * 0.7, 0.3, [
      { text: brandText, fontSizePt: 9.5, colorHex: theme.mutedTextHex },
    ]),
    drawTextBox(nextShapeId++, 'FooterPageNum', W - marginX - 1.4, H - 0.42, 1.4, 0.3, [
      {
        text: `${slideNumber} / ${totalSlides}`,
        fontSizePt: 9.5,
        bold: true,
        colorHex: theme.primaryHex,
        align: 'right',
      },
    ]),
  )

  return wrapSlideDocument(shapes)
}

function wrapSlideDocument(shapes: readonly string[]): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
       xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
       xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr>
        <p:cNvPr id="1" name=""/>
        <p:cNvGrpSpPr/>
        <p:nvPr/>
      </p:nvGrpSpPr>
      <p:grpSpPr>
        <a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm>
      </p:grpSpPr>
      ${shapes.join('\n      ')}
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sld>`
}

function drawSolidRect(
  id: number,
  name: string,
  xIn: number,
  yIn: number,
  wIn: number,
  hIn: number,
  fillHex: string,
  borderHex?: string,
  rounded = false,
): string {
  return drawPresetShape(
    id,
    name,
    rounded ? 'roundRect' : 'rect',
    xIn,
    yIn,
    wIn,
    hIn,
    fillHex,
    borderHex,
  )
}

function drawPresetShape(
  id: number,
  name: string,
  prst: 'rect' | 'roundRect' | 'rightArrow',
  xIn: number,
  yIn: number,
  wIn: number,
  hIn: number,
  fillHex: string,
  borderHex?: string,
): string {
  const lnXml = borderHex
    ? `<a:ln w="9525"><a:solidFill><a:srgbClr val="${borderHex}"/></a:solidFill></a:ln>`
    : '<a:ln><a:noFill/></a:ln>'
  const avLst = prst === 'roundRect' ? '<a:avLst><a:gd name="adj" fmla="val 6000"/></a:avLst>' : '<a:avLst/>'

  return `<p:sp>
        <p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="${inToEmu(xIn)}" y="${inToEmu(yIn)}"/><a:ext cx="${inToEmu(wIn)}" cy="${inToEmu(hIn)}"/></a:xfrm>
          <a:prstGeom prst="${prst}">${avLst}</a:prstGeom>
          <a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>
          ${lnXml}
        </p:spPr>
      </p:sp>`
}

function drawTextBox(
  id: number,
  name: string,
  xIn: number,
  yIn: number,
  wIn: number,
  hIn: number,
  paragraphs: ReadonlyArray<{
    text: string
    fontSizePt: number
    bold?: boolean
    colorHex: string
    align?: 'left' | 'center' | 'right'
    bullet?: boolean
  }>,
): string {
  const alignMap = { left: 'l', center: 'ctr', right: 'r' } as const
  const parasXml = paragraphs
    .map((p) => {
      const algn = alignMap[p.align ?? 'left']
      const sz = Math.round(p.fontSizePt * 100)
      const bulletXml = p.bullet
        ? `<a:pPr marL="228600" indent="-171450" algn="${algn}"><a:lnSpc><a:spcPct val="130000"/></a:lnSpc><a:spcAft><a:spcPts val="600"/></a:spcAft><a:buClr><a:srgbClr val="1D70B8"/></a:buClr><a:buChar char="•"/></a:pPr>`
        : `<a:pPr algn="${algn}"><a:lnSpc><a:spcPct val="125000"/></a:lnSpc><a:spcAft><a:spcPts val="400"/></a:spcAft></a:pPr>`
      return `<a:p>
            ${bulletXml}
            <a:r>
              <a:rPr lang="zh-CN" altLang="en-US" sz="${sz}"${p.bold ? ' b="1"' : ''} dirty="0">
                <a:solidFill><a:srgbClr val="${p.colorHex}"/></a:solidFill>
                <a:latin typeface="Calibri"/>
                <a:ea typeface="微软雅黑"/>
                <a:cs typeface="Calibri"/>
              </a:rPr>
              <a:t>${escapeXml(p.text)}</a:t>
            </a:r>
          </a:p>`
    })
    .join('\n          ')

  return `<p:sp>
        <p:nvSpPr><p:cNvPr id="${id}" name="${escapeXml(name)}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr>
          <a:xfrm><a:off x="${inToEmu(xIn)}" y="${inToEmu(yIn)}"/><a:ext cx="${inToEmu(wIn)}" cy="${inToEmu(hIn)}"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
          <a:noFill/>
        </p:spPr>
        <p:txBody>
          <a:bodyPr wrap="square" lIns="45720" tIns="45720" rIns="45720" bIns="45720"><a:normAutofit/></a:bodyPr>
          <a:lstStyle/>
          ${parasXml}
        </p:txBody>
      </p:sp>`
}

/** 按文本框尺寸与总字数自适应计算最舒适字号（11.5pt – 15.5pt），配合 `<a:normAutofit/>` 双重防溢出 */
function drawBulletsBox(
  id: number,
  name: string,
  xIn: number,
  yIn: number,
  wIn: number,
  hIn: number,
  bullets: readonly string[],
  theme: SlideThemePalette,
): string {
  const cleaned = bullets.map((b) => b.trim()).filter(Boolean)
  const totalChars = cleaned.reduce((acc, s) => acc + s.length, 0)
  const area = wIn * hIn
  let fontSizePt = 15
  if (totalChars > 240 || cleaned.length >= 6 || area < 15) fontSizePt = 12
  else if (totalChars > 150 || cleaned.length >= 5 || area < 22) fontSizePt = 13.5

  return drawTextBox(
    id,
    name,
    xIn,
    yIn,
    wIn,
    hIn,
    (cleaned.length ? cleaned : ['']).map((text) => ({
      text,
      fontSizePt,
      colorHex: theme.bodyTextHex,
      bullet: Boolean(text),
    })),
  )
}

function drawPictureShape(
  id: number,
  name: string,
  relId: string,
  xIn: number,
  yIn: number,
  wIn: number,
  hIn: number,
): string {
  return `<p:pic>
        <p:nvPicPr>
          <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
          <p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr>
          <p:nvPr/>
        </p:nvPicPr>
        <p:blipFill>
          <a:blip r:embed="${relId}"/>
          <a:stretch><a:fillRect/></a:stretch>
        </p:blipFill>
        <p:spPr>
          <a:xfrm><a:off x="${inToEmu(xIn)}" y="${inToEmu(yIn)}"/><a:ext cx="${inToEmu(wIn)}" cy="${inToEmu(hIn)}"/></a:xfrm>
          <a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
        </p:spPr>
      </p:pic>`
}

function drawChartFrame(
  id: number,
  name: string,
  chartRelId: string,
  xIn: number,
  yIn: number,
  wIn: number,
  hIn: number,
): string {
  return `<p:graphicFrame>
        <p:nvGraphicFramePr>
          <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
          <p:cNvGraphicFramePr/>
          <p:nvPr/>
        </p:nvGraphicFramePr>
        <p:xfrm><a:off x="${inToEmu(xIn)}" y="${inToEmu(yIn)}"/><a:ext cx="${inToEmu(wIn)}" cy="${inToEmu(hIn)}"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">
            <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="${chartRelId}"/>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>`
}

function drawTableFrame(
  id: number,
  name: string,
  table: DocxTableSpec,
  xIn: number,
  yIn: number,
  wIn: number,
  hIn: number,
  theme: SlideThemePalette,
): string {
  const colCount = Math.max(table.headers.length, ...table.rows.map((r) => r.length), 1)
  const colW = Math.floor(inToEmu(wIn) / colCount)
  const allRows = table.headers.length ? [table.headers, ...table.rows] : table.rows
  const rowH = Math.min(inToEmu(0.62), Math.floor(inToEmu(hIn) / Math.max(1, allRows.length)))

  const gridXml = Array.from({ length: colCount }, () => `<a:gridCol w="${colW}"/>`).join('')
  const rowsXml = allRows
    .slice(0, 10)
    .map((row, rIdx) => {
      const isHeader = table.headers.length > 0 && rIdx === 0
      const bgHex = isHeader
        ? theme.primaryHex
        : rIdx % 2 === 1
          ? theme.cardBgHex
          : theme.canvasBgHex
      const textColor = isHeader ? 'FFFFFF' : theme.bodyTextHex

      const cellsXml = Array.from({ length: colCount }, (_, cIdx) => {
        const txt = row[cIdx] ?? ''
        return `<a:tc>
                <a:txBody>
                  <a:bodyPr/>
                  <a:lstStyle/>
                  <a:p>
                    <a:pPr algn="${isHeader || cIdx > 0 ? 'ctr' : 'l'}"/>
                    <a:r>
                      <a:rPr lang="zh-CN" sz="1200"${isHeader ? ' b="1"' : ''}>
                        <a:solidFill><a:srgbClr val="${textColor}"/></a:solidFill>
                        <a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/>
                      </a:rPr>
                      <a:t>${escapeXml(txt)}</a:t>
                    </a:r>
                  </a:p>
                </a:txBody>
                <a:tcPr marL="91440" marR="91440" marT="45720" marB="45720" anchor="ctr">
                  <a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill>
                </a:tcPr>
              </a:tc>`
      }).join('')
      return `<a:tr h="${rowH}">${cellsXml}</a:tr>`
    })
    .join('\n            ')

  return `<p:graphicFrame>
        <p:nvGraphicFramePr>
          <p:cNvPr id="${id}" name="${escapeXml(name)}"/>
          <p:cNvGraphicFramePr><a:graphicFrameLocks noGrp="1"/></p:cNvGraphicFramePr>
          <p:nvPr/>
        </p:nvGraphicFramePr>
        <p:xfrm><a:off x="${inToEmu(xIn)}" y="${inToEmu(yIn)}"/><a:ext cx="${inToEmu(wIn)}" cy="${rowH * Math.min(10, Math.max(1, allRows.length))}"/></p:xfrm>
        <a:graphic>
          <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table">
            <a:tbl>
              <a:tblPr firstRow="1" bandRow="1"/>
              <a:tblGrid>${gridXml}</a:tblGrid>
              ${rowsXml}
            </a:tbl>
          </a:graphicData>
        </a:graphic>
      </p:graphicFrame>`
}

function buildPptxChartXml(chart: PptxChartSpec, theme: SlideThemePalette): string {
  const catPts = chart.categories
    .map((c, idx) => `<c:pt idx="${idx}"><c:v>${escapeXml(c)}</c:v></c:pt>`)
    .join('')
  const catXml = `<c:cat><c:strLit><c:ptCount val="${chart.categories.length}"/>${catPts}</c:strLit></c:cat>`

  const serXml = chart.series
    .map((s, sIdx) => {
      const color = theme.chartSeries[sIdx % theme.chartSeries.length]!
      const numPts = s.values
        .map((v, idx) => `<c:pt idx="${idx}"><c:v>${Number.isFinite(v) ? v : 0}</c:v></c:pt>`)
        .join('')
      return `<c:ser>
          <c:idx val="${sIdx}"/>
          <c:order val="${sIdx}"/>
          <c:tx><c:v>${escapeXml(s.name)}</c:v></c:tx>
          <c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr>
          ${catXml}
          <c:val><c:numLit><c:formatCode>General</c:formatCode><c:ptCount val="${s.values.length}"/>${numPts}</c:numLit></c:val>
        </c:ser>`
    })
    .join('\n        ')

  let plotXml: string
  let axesXml = `<c:catAx><c:axId val="2101"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/><c:crossAx val="2102"/></c:catAx>
      <c:valAx><c:axId val="2102"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="l"/><c:majorGridlines/><c:crossAx val="2101"/></c:valAx>`

  if (chart.type === 'pie') {
    axesXml = ''
    plotXml = `<c:pieChart><c:varyColors val="1"/>${serXml}</c:pieChart>`
  } else if (chart.type === 'line') {
    plotXml = `<c:lineChart><c:grouping val="standard"/>${serXml}<c:axId val="2101"/><c:axId val="2102"/></c:lineChart>`
  } else {
    const dir = chart.type === 'bar' ? 'bar' : 'col'
    plotXml = `<c:barChart><c:barDir val="${dir}"/><c:grouping val="clustered"/>${serXml}<c:axId val="2101"/><c:axId val="2102"/></c:barChart>`
  }

  const titleXml = chart.title
    ? `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1300" b="1"><a:ea typeface="微软雅黑"/></a:rPr><a:t>${escapeXml(chart.title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`
    : '<c:autoTitleDeleted val="1"/>'

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"
              xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <c:chart>
    ${titleXml}
    <c:plotArea>
      <c:layout/>
      ${plotXml}
      ${axesXml}
    </c:plotArea>
    <c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>
    <c:plotVisOnly val="1"/>
  </c:chart>
</c:chartSpace>`
}

function buildPptxThemeXml(theme: SlideThemePalette): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="${theme.name}">
  <a:themeElements>
    <a:clrScheme name="${theme.name}">
      <a:dk1><a:srgbClr val="${theme.bodyTextHex}"/></a:dk1>
      <a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
      <a:dk2><a:srgbClr val="${theme.primaryHex}"/></a:dk2>
      <a:lt2><a:srgbClr val="${theme.canvasBgHex}"/></a:lt2>
      <a:accent1><a:srgbClr val="${theme.secondaryHex}"/></a:accent1>
      <a:accent2><a:srgbClr val="${theme.accentHex}"/></a:accent2>
      <a:accent3><a:srgbClr val="10B981"/></a:accent3>
      <a:accent4><a:srgbClr val="F59E0B"/></a:accent4>
      <a:accent5><a:srgbClr val="6366F1"/></a:accent5>
      <a:accent6><a:srgbClr val="EC4899"/></a:accent6>
      <a:hlink><a:srgbClr val="${theme.secondaryHex}"/></a:hlink>
      <a:folHlink><a:srgbClr val="${theme.primaryHex}"/></a:folHlink>
    </a:clrScheme>
    <a:fontScheme name="XiaomanFonts">
      <a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/><a:cs typeface="Calibri"/></a:majorFont>
      <a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="微软雅黑"/><a:cs typeface="Calibri"/></a:minorFont>
    </a:fontScheme>
    <a:fmtScheme name="XiaomanFormat">
      <a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
      <a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
      <a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
      <a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
    </a:fmtScheme>
  </a:themeElements>
</a:theme>`
}

function buildSlideMasterXml(theme: SlideThemePalette, _canvas: SlideCanvasSize): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="${theme.canvasBgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst>
    <p:sldLayoutId id="2147483649" r:id="rIdLayout1"/>
  </p:sldLayoutIdLst>
</p:sldMaster>`
}

function buildSlideLayoutXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
             xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
             xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
             type="blank" preserve="1">
  <p:cSld name="Blank">
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
    </p:spTree>
  </p:cSld>
  <p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>
</p:sldLayout>`
}

function buildNotesSlideXml(notes: string): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
         xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
         xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="NotesBody"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="1143000"/><a:ext cx="5486400" cy="6858000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody>
          <a:bodyPr/>
          <a:lstStyle/>
          <a:p><a:r><a:rPr lang="zh-CN" sz="1200"><a:ea typeface="微软雅黑"/></a:rPr><a:t>${escapeXml(notes)}</a:t></a:r></a:p>
        </p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:notes>`
}

function buildPptRelsXml(rels: ReadonlyArray<{ id: string; type: string; target: string }>): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${rels
    .map(
      (r) =>
        `<Relationship Id="${escapeXml(r.id)}" Type="${escapeXml(r.type)}" Target="${escapeXml(r.target)}"/>`,
    )
    .join('\n  ')}
</Relationships>`
}

// ================================================================
// PPTX 读取与几何布局检查辅助函数
// ================================================================

function extractDrawingTexts(xmlFragment: string): string[] {
  const paras: string[] = []
  for (const pm of xmlFragment.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
    let line = ''
    for (const tm of (pm[1] ?? '').matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)) {
      line += unescapeXml(tm[1] ?? '')
    }
    if (line.trim()) paras.push(line.trim())
  }
  return paras
}

function parseSlideXml(
  page: number,
  xml: string,
  notes: string | undefined,
  tablesSink: DocxTableSpec[],
): ExtractedSlide {
  const elements: NonNullable<ExtractedSlide['elements']> = []
  const allTexts: string[] = []
  let title = ''
  let hasChart = false
  let hasTable = false
  let imageCount = 0

  // 1. 解析文本与几何形状 (<p:sp>)
  for (const sp of xml.matchAll(/<p:sp\b[\s\S]*?<\/p:sp>/g)) {
    const spXml = sp[0]
    const name = /<p:cNvPr\b[^>]*name="([^"]*)"/.exec(spXml)?.[1] ?? ''
    const box = parseXfrmBox(spXml)
    const texts = extractDrawingTexts(spXml)
    const joinedText = texts.join('\n').trim()

    if (joinedText) {
      if (!title && (name.includes('Title') || texts.length === 1)) {
        title = texts[0]!
      } else if (!name.startsWith('Footer') && !name.startsWith('CoverMeta')) {
        allTexts.push(...texts)
      }
      const szRaw = /<a:rPr\b[^>]*\bsz="(\d+)"/.exec(spXml)?.[1]
      if (box) {
        elements.push({
          kind: 'text',
          label: name || texts[0]?.slice(0, 16),
          ...box,
          fontSizePt: szRaw ? Number(szRaw) / 100 : 14,
          textLength: joinedText.length,
        })
      }
    } else if (box) {
      elements.push({
        kind: 'shape',
        label: name,
        ...box,
      })
    }
  }

  // 2. 解析图片 (<p:pic>)
  for (const pic of xml.matchAll(/<p:pic\b[\s\S]*?<\/p:pic>/g)) {
    imageCount += 1
    const picXml = pic[0]
    const name = /<p:cNvPr\b[^>]*name="([^"]*)"/.exec(picXml)?.[1] ?? `Image_${imageCount}`
    const box = parseXfrmBox(picXml)
    if (box) {
      elements.push({ kind: 'image', label: name, ...box })
    }
  }

  // 3. 解析图表与表格 (<p:graphicFrame>)
  for (const gf of xml.matchAll(/<p:graphicFrame\b[\s\S]*?<\/p:graphicFrame>/g)) {
    const gfXml = gf[0]
    const name = /<p:cNvPr\b[^>]*name="([^"]*)"/.exec(gfXml)?.[1] ?? 'GraphicFrame'
    const box = parseXfrmBox(gfXml)
    if (/<c:chart\b/.test(gfXml)) {
      hasChart = true
      if (box) elements.push({ kind: 'chart', label: name, ...box })
    } else if (/<a:tbl\b/.test(gfXml)) {
      hasTable = true
      if (box) elements.push({ kind: 'table', label: name, ...box })
      const rows: string[][] = []
      for (const tr of gfXml.matchAll(/<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g)) {
        const cells: string[] = []
        for (const tc of (tr[1] ?? '').matchAll(/<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g)) {
          cells.push(extractDrawingTexts(tc[1] ?? '').join(' '))
        }
        if (cells.length) rows.push(cells)
      }
      if (rows.length) {
        tablesSink.push({ headers: rows[0] ?? [], rows: rows.slice(1) })
      }
    }
  }

  if (!title && allTexts.length > 0) {
    title = allTexts.shift()!
  }

  return {
    page,
    title: title || `Slide ${page}`,
    texts: allTexts,
    ...(notes ? { notes } : {}),
    hasChart,
    hasTable,
    imageCount,
    elements,
  }
}

function parseXfrmBox(
  xmlFragment: string,
): { xIn: number; yIn: number; wIn: number; hIn: number } | null {
  const off = /<a:off\b[^>]*x="(-?\d+)"[^>]*y="(-?\d+)"/.exec(xmlFragment)
  const ext = /<a:ext\b[^>]*cx="(\d+)"[^>]*cy="(\d+)"/.exec(xmlFragment)
  if (!off || !ext) return null
  return {
    xIn: emuToIn(Number(off[1])),
    yIn: emuToIn(Number(off[2])),
    wIn: emuToIn(Number(ext[1])),
    hIn: emuToIn(Number(ext[2])),
  }
}

function parseRelsTargetMap(raw?: Uint8Array): Map<string, string> {
  const map = new Map<string, string>()
  if (!raw) return map
  const xml = utf8Decode(raw)
  for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(m[0])?.[1]
    const target = /\bTarget="([^"]+)"/.exec(m[0])?.[1]
    if (id && target) map.set(id, target)
  }
  return map
}

async function repackMapToZip(entries: ReadonlyMap<string, Uint8Array>): Promise<Uint8Array> {
  const list: ZipInputEntry[] = []
  for (const [path, data] of entries) {
    list.push({ path, data, store: path.startsWith('ppt/media/') })
  }
  return createZipArchive(list)
}
