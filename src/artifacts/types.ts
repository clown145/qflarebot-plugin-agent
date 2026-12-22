/**
 * Xiaoman Artifact Engine V1.0 — 统一强类型契约定义
 *
 * 严格约束：全模块零 `any`，统一定义：
 * - `ArtifactProvider`
 * - `ArtifactService`
 * - `ArtifactRegistry`
 * - `ArtifactStorage`
 * - `ArtifactMetadataStore`
 * - `ArtifactValidator`
 * - `ArtifactConverter`
 * - `ArtifactPreview`
 * - `ArtifactDelivery`
 */

export const ARTIFACT_FORMATS = ['docx', 'pdf', 'pptx', 'xlsx'] as const
export type ArtifactFormat = (typeof ARTIFACT_FORMATS)[number]

/** 读取辅助支持的扩展文本格式（如用户上传的参考资料 `.txt` / `.md` / `.csv` / `.json`） */
export type ReadableSourceFormat = ArtifactFormat | 'txt' | 'md' | 'csv' | 'json'

export type ArtifactStatus = 'pending' | 'ready' | 'failed' | 'deleted' | 'expired'

export type ArtifactOperation =
  | 'create'
  | 'read'
  | 'edit'
  | 'convert'
  | 'validate'
  | 'preview'
  | 'export'
  | 'delete'
  | 'repair'

export type ArtifactJobStatus = 'running' | 'succeeded' | 'failed'

export const ARTIFACT_MIME_TYPES: Readonly<Record<ArtifactFormat, string>> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pdf: 'application/pdf',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

// ================================================================
// 1. 四大格式结构化内容描述 Schema (Create & Edit)
// ================================================================

export interface ArtifactImageAsset {
  /** 图片名称或引用键 */
  name?: string
  /** Base64 编码的 PNG / JPEG 数据（不含 data:... 前缀，或含前缀由引擎自动剥离） */
  base64: string
  mimeType?: 'image/png' | 'image/jpeg'
  /** 目标显示宽度（像素或磅，Provider 按比例自动换算高度以杜绝失真） */
  widthPt?: number
  heightPt?: number
  caption?: string
}

export interface DocxTableSpec {
  headers: string[]
  rows: string[][]
  /** 可选：列宽比例（总和自动归一化） */
  columnWidths?: number[]
  caption?: string
}

export type DocxBlockSpec =
  | {
      type: 'heading'
      level: 1 | 2 | 3 | 4
      text: string
    }
  | {
      type: 'paragraph'
      text: string
      bold?: boolean
      italic?: boolean
      align?: 'left' | 'center' | 'right' | 'justify'
      links?: Array<{ label: string; url: string }>
    }
  | {
      type: 'bulletList' | 'numberedList'
      items: string[]
    }
  | {
      type: 'table'
      table: DocxTableSpec
    }
  | {
      type: 'image'
      image: ArtifactImageAsset
    }
  | {
      type: 'callout'
      title?: string
      text: string
    }
  | {
      type: 'pageBreak'
    }

export interface DocxCreateSpec {
  title: string
  subtitle?: string
  author?: string
  /** 页面尺寸：默认 A4 */
  pageSize?: 'A4' | 'Letter' | { widthMm: number; heightMm: number }
  /** 页边距（毫米）：默认上下 25.4mm，左右 28mm */
  marginsMm?: { top: number; right: number; bottom: number; left: number }
  /** 行距倍数：默认 1.5 */
  lineSpacing?: number
  /** 中文字体：默认 微软雅黑 */
  fontEastAsia?: string
  /** 西文字体：默认 Calibri */
  fontAscii?: string
  /** 正文字号（磅）：默认 11 */
  fontSizePt?: number
  /** 是否自动生成目录及章节大纲 */
  includeToc?: boolean
  headerText?: string
  footerText?: string
  showPageNumbers?: boolean
  /** 模板变量填充表（将正文中的 `{{key}}` 替换为对应值） */
  templateVariables?: Record<string, string>
  blocks: DocxBlockSpec[]
}

export interface DocxEditSpec {
  /** 模板占位符替换（支持跨 `<w:t>` 碎片化 Run 拼接替换） */
  replacePlaceholders?: Record<string, string>
  /** 纯文本查找替换 */
  replaceText?: Array<{ find: string; replace: string }>
  /** 在文档末尾追加的结构化块 */
  appendBlocks?: DocxBlockSpec[]
  /** 更新页眉或页脚文本 */
  headerText?: string
  footerText?: string
}

export interface PdfFormFieldSpec {
  name: string
  label?: string
  value?: string
  xPt?: number
  yPt?: number
  widthPt?: number
  heightPt?: number
}

export interface PdfCreateSpec {
  title: string
  subtitle?: string
  author?: string
  pageSize?: 'A4' | 'Letter' | 'Slide16x9'
  marginsPt?: { top: number; right: number; bottom: number; left: number }
  headerText?: string
  footerText?: string
  showPageNumbers?: boolean
  blocks?: DocxBlockSpec[]
  formFields?: PdfFormFieldSpec[]
}

export interface PdfEditSpec {
  operation:
    | 'merge'
    | 'split'
    | 'rotate'
    | 'deletePages'
    | 'insertImage'
    | 'fillForm'
    | 'appendBlocks'
  /** `merge`：要追加合并的其他 PDF 二进制列表 */
  additionalPdfs?: Uint8Array[]
  /** `split` / `rotate` / `deletePages`：1-based 页码列表 */
  pages?: number[]
  /** `rotate`：旋转角度（顺时针） */
  rotationDegrees?: 90 | 180 | 270
  /** `insertImage`：插入图片及位置（1-based 页码） */
  imageInsert?: {
    page: number
    image: ArtifactImageAsset
    xPt?: number
    yPt?: number
  }
  /** `fillForm`：表单字段键值填充 */
  formValues?: Record<string, string>
  /** `appendBlocks`：追加新章节内容页 */
  appendBlocks?: DocxBlockSpec[]
}

export type PptxThemeName =
  | 'executive-navy'
  | 'tech-slate'
  | 'growth-emerald'
  | 'academic-ivory'
  | 'warm-coral'

export type PptxSlideLayout =
  | 'cover'
  | 'agenda'
  | 'section'
  | 'bullets'
  | 'two-column'
  | 'metrics'
  | 'table'
  | 'chart'
  | 'flowchart'
  | 'timeline'
  | 'architecture'
  | 'image-text'
  | 'closing'

export interface PptxChartSeries {
  name: string
  values: number[]
}

export interface PptxChartSpec {
  type: 'bar' | 'column' | 'line' | 'pie'
  title?: string
  categories: string[]
  series: PptxChartSeries[]
}

export interface PptxDiagramNode {
  id?: string
  title: string
  subtitle?: string
  layer?: string
}

export interface PptxSlideSpec {
  layout?: PptxSlideLayout
  title: string
  subtitle?: string
  /** 核心要点（自动执行行高预算、字号缩放与跨页续排防溢出） */
  bullets?: string[]
  leftColumnTitle?: string
  leftBullets?: string[]
  rightColumnTitle?: string
  rightBullets?: string[]
  /** KPI 指标卡（适合 `metrics` 版式） */
  metrics?: Array<{ label: string; value: string; delta?: string }>
  table?: DocxTableSpec
  chart?: PptxChartSpec
  /** 用于 `flowchart` / `timeline` / `architecture` 版式的节点列表 */
  diagramNodes?: PptxDiagramNode[]
  image?: ArtifactImageAsset
  /** 演讲者备注 */
  notes?: string
}

export interface PptxCreateSpec {
  title: string
  subtitle?: string
  author?: string
  aspectRatio?: '16:9' | '4:3'
  theme?: PptxThemeName
  masterBrandText?: string
  slides: PptxSlideSpec[]
}

export interface PptxEditSpec {
  /** 追加新幻灯片 */
  appendSlides?: PptxSlideSpec[]
  /** 按 1-based 页码替换指定幻灯片 */
  replaceSlides?: Array<{ page: number; slide: PptxSlideSpec }>
  /** 按 1-based 页码更新演讲备注 */
  updateNotes?: Array<{ page: number; notes: string }>
  /** 全局文本查找替换 */
  replaceText?: Array<{ find: string; replace: string }>
}

export type XlsxPrimitiveValue = string | number | boolean | null

export interface XlsxCellObjectSpec {
  value?: XlsxPrimitiveValue
  /** Excel 公式，如 `=SUM(B2:B13)` 或 `SUM(B2:B13)` */
  formula?: string
  numFmt?: string
  bold?: boolean
  align?: 'left' | 'center' | 'right'
  fillHex?: string
  fontColorHex?: string
}

export type XlsxCellInput = XlsxPrimitiveValue | XlsxCellObjectSpec

export interface XlsxConditionalFormatSpec {
  /** 单元格区间，如 `D2:D13` */
  range: string
  operator: 'greaterThan' | 'lessThan' | 'between' | 'equal'
  values: [number | string] | [number | string, number | string]
  fillHex?: string
  fontColorHex?: string
}

export interface XlsxDataValidationSpec {
  /** 单元格区间，如 `C2:C50` */
  range: string
  type: 'list' | 'whole' | 'decimal'
  /** `list` 时提供选项列表，如 `["已完成", "进行中", "延期"]` */
  formulae: string[]
  allowBlank?: boolean
  errorTitle?: string
  errorMessage?: string
}

export interface XlsxChartSpec {
  type: 'bar' | 'column' | 'line' | 'pie'
  title: string
  /** 类别标签区间，如 `A2:A13` */
  categoriesRange: string
  /** 数据系列列表 */
  series: Array<{
    name: string
    valuesRange: string
  }>
  /** 图表锚点起始单元格，如 `G2` */
  anchorCell?: string
}

export interface XlsxSheetSpec {
  name: string
  /** 可选表头行（若提供，自动作为第 1 行并启用专业表头样式） */
  headers?: string[]
  rows: XlsxCellInput[][]
  /** 显式列宽（字符数）；未指定列由引擎按中英文宽度自动计算 */
  columnWidths?: number[]
  /** 合并单元格区间列表，如 `["A1:E1"]` */
  merges?: string[]
  /** 冻结窗格：默认若有 headers 则自动冻结首行 `{ row: 1, col: 0 }` */
  freezePane?: { row: number; col: number }
  /** 自动筛选区间：传 `true` 自动覆盖表头与数据区，或传 `"A1:F20"` */
  autoFilter?: boolean | string
  /** 静态预排序（按 0-based 列号在写入前对明细行排序） */
  sortBy?: { columnIndex: number; direction: 'asc' | 'desc'; hasHeader?: boolean }
  conditionalFormatting?: XlsxConditionalFormatSpec[]
  dataValidations?: XlsxDataValidationSpec[]
  charts?: XlsxChartSpec[]
  images?: Array<{ anchorCell: string; image: ArtifactImageAsset }>
}

export type XlsxPresetTemplate =
  | 'financial-budget'
  | 'financial-model'
  | 'data-analysis'
  | 'project-management'
  | 'course-grades'
  | 'operations-dashboard'

export interface XlsxCreateSpec {
  title?: string
  author?: string
  /** 可选：内置行业场景预设骨架（传入 sheets 时以传入数据优先，未传时用预设生成带公式与图表的标准模型） */
  preset?: XlsxPresetTemplate
  sheets: XlsxSheetSpec[]
}

export interface XlsxEditSpec {
  /** 更新指定工作表的指定单元格（如 `{ sheet: "明细", cell: "C5", value: 12800 }` 或写公式） */
  setCells?: Array<{
    sheet: string
    cell: string
    value?: XlsxPrimitiveValue
    formula?: string
    numFmt?: string
  }>
  /** 向指定工作表末尾追加行 */
  appendRows?: Array<{
    sheet: string
    rows: XlsxCellInput[][]
  }>
  /** 新增完整工作表 */
  addSheets?: XlsxSheetSpec[]
}

export type ArtifactCreateSpecByFormat = {
  docx: DocxCreateSpec
  pdf: PdfCreateSpec
  pptx: PptxCreateSpec
  xlsx: XlsxCreateSpec
}

export type ArtifactEditSpecByFormat = {
  docx: DocxEditSpec
  pdf: PdfEditSpec
  pptx: PptxEditSpec
  xlsx: XlsxEditSpec
}

// ================================================================
// 2. 统一 Provider 接口 (ArtifactProvider)
// ================================================================

export interface ArtifactCreateInput<F extends ArtifactFormat = ArtifactFormat> {
  format: F
  filename?: string
  spec: ArtifactCreateSpecByFormat[F]
}

export interface ArtifactResult {
  format: ArtifactFormat
  mimeType: string
  filename: string
  bytes: Uint8Array
  pageCount?: number
  sheetCount?: number
  slideCount?: number
  warnings?: string[]
  metadata?: Record<string, string | number | boolean>
}

export interface ExtractedSection {
  level: number
  heading: string
  content: string
}

export interface ExtractedTable {
  name?: string
  headers: string[]
  rows: string[][]
}

export interface ExtractedSlide {
  page: number
  title: string
  texts: string[]
  notes?: string
  hasChart: boolean
  hasTable: boolean
  imageCount: number
  /** 用于边界/重叠校验的元素包围盒（单位：英寸） */
  elements?: Array<{
    kind: 'text' | 'table' | 'chart' | 'image' | 'shape'
    label?: string
    xIn: number
    yIn: number
    wIn: number
    hIn: number
    fontSizePt?: number
    textLength?: number
  }>
}

export interface ExtractedSheet {
  name: string
  rowCount: number
  columnCount: number
  rows: Array<Array<string | number | boolean | null>>
  formulas: Array<{ cell: string; formula: string; cachedValue?: string | number | boolean | null }>
  merges: string[]
  chartCount: number
}

export interface ArtifactReadInput {
  format: ArtifactFormat
  bytes: Uint8Array
  filename?: string
}

export interface ArtifactReadResult {
  format: ArtifactFormat
  text: string
  pageCount?: number
  pageDimensionsPt?: Array<{ widthPt: number; heightPt: number }>
  sections?: ExtractedSection[]
  tables?: ExtractedTable[]
  slides?: ExtractedSlide[]
  sheets?: ExtractedSheet[]
  images?: Array<{ path: string; byteSize: number; widthPx?: number; heightPx?: number }>
  headerText?: string
  footerText?: string
  formFields?: Record<string, string>
  metadata?: Record<string, string | number | boolean>
}

export interface ArtifactEditInput<F extends ArtifactFormat = ArtifactFormat> {
  format: F
  bytes: Uint8Array
  filename?: string
  edit: ArtifactEditSpecByFormat[F]
}

export interface ValidationIssue {
  code: string
  severity: 'error' | 'warning'
  message: string
  location?: string
  autoRepairable?: boolean
}

export interface ArtifactValidateInput {
  format: ArtifactFormat
  bytes: Uint8Array
  filename?: string
  /** 可选：渲染为 PDF 后的视觉/版面辅助字节 */
  renderedPdfBytes?: Uint8Array
}

export interface ValidationResult {
  valid: boolean
  format: ArtifactFormat
  score: number
  issues: ValidationIssue[]
  stats: Record<string, number | string | boolean>
  checkedAt: number
}

export interface ArtifactPreviewInput {
  format: ArtifactFormat
  bytes: Uint8Array
  filename?: string
  maxPages?: number
}

export interface PreviewPageItem {
  pageNumber: number
  title?: string
  summary: string
  widthPt?: number
  heightPt?: number
  /** 可选：独立渲染服务生成的 PNG 截图 Base64 或 R2 预览键 */
  imageBase64?: string
  previewR2Key?: string
}

export interface PreviewResult {
  format: ArtifactFormat
  totalItems: number
  pages: PreviewPageItem[]
  renderedVia: 'gotenberg' | 'artifact-worker' | 'native-inspector'
}

export interface ArtifactRepairInput {
  format: ArtifactFormat
  bytes: Uint8Array
  filename: string
  issues: readonly ValidationIssue[]
  attempt: number
}

/**
 * 所有四大文件 Provider 必须严格实现的统一接口。
 */
export interface ArtifactProvider<F extends ArtifactFormat = ArtifactFormat> {
  readonly format: F

  create(input: ArtifactCreateInput<F>): Promise<ArtifactResult>

  read(input: ArtifactReadInput): Promise<ArtifactReadResult>

  edit(input: ArtifactEditInput<F>): Promise<ArtifactResult>

  validate(input: ArtifactValidateInput): Promise<ValidationResult>

  preview(input: ArtifactPreviewInput): Promise<PreviewResult>

  /** 可选：针对校验发现的可修复版式/结构问题执行受控确定性修复 */
  repair?(input: ArtifactRepairInput): Promise<Uint8Array | null>
}

// ================================================================
// 3. 存储、元数据、版本与任务记录类型 (D1 + R2)
// ================================================================

export interface ArtifactRecord {
  id: string
  userId: string
  conversationId: string
  filename: string
  format: ArtifactFormat
  mimeType: string
  r2Key: string
  fileSize: number
  checksum: string
  currentVersion: number
  status: ArtifactStatus
  expiresAt?: number
  metadata: Record<string, string | number | boolean>
  createdAt: number
  updatedAt: number
}

export interface ArtifactVersionRecord {
  id: string
  artifactId: string
  version: number
  r2Key: string
  fileSize: number
  checksum: string
  changeSummary: string
  createdAt: number
}

export interface ArtifactMetrics {
  generateMs?: number
  validateMs?: number
  repairMs?: number
  convertMs?: number
  storageMs?: number
  deliveryMs?: number
  totalMs: number
  fileSize: number
  repairAttempts?: number
}

export interface ArtifactJobRecord {
  id: string
  userId: string
  conversationId: string
  artifactId?: string
  operation: ArtifactOperation
  status: ArtifactJobStatus
  durationMs: number
  metrics: Partial<ArtifactMetrics>
  errorMessage?: string
  startedAt: number
  completedAt?: number
}

export interface ArtifactDeliveryRecord {
  deliveryKey: string
  artifactId: string
  version: number
  userId: string
  targetId: string
  scene: string
  runId: string
  status: 'delivered' | 'failed' | 'skipped_duplicate'
  messageId?: string
  fileSize: number
  durationMs: number
  errorMessage?: string
  createdAt: number
}

export interface ArtifactActor {
  userId: string
  conversationId: string
  scene: string
  targetId: string
  runId?: string
  isBotAdmin?: boolean
}
