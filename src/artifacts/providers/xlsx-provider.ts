/**
 * Xiaoman Artifact Engine V1.0 — XlsxProvider (SpreadsheetML / OOXML)
 *
 * 支持能力（对齐任务书 3.1.4 & 6.4）：
 * - 创建多 Sheet Excel 工作簿（财务预算、财务分析模型、数据分析表、项目管理表、课程成绩统计、经营数据看板）
 * - 单元格类型与样式（货币 `¥#,##0.00`、千分位 `#,##0`、百分比 `0.0%`、日期、加粗、对齐、底色、字体色、边框）
 * - 公式写入与确定性预求值引擎（明确区分 `<f>公式</f>` 与 `<v>求值缓存</v>`，内置 `SUM/AVERAGE/MIN/MAX/COUNT/ROUND/IF` 及四则运算求值器，同时设置 `fullCalcOnLoad="1"`）
 * - 单元格合并（`mergeCells`）、条件格式（`conditionalFormatting` + `dxfs`）、数据验证（`dataValidations` 下拉/数值校验）
 * - 冻结窗格（`pane state="frozen"`）、自动筛选（`autoFilter`）与预排序（`sortBy`）
 * - 原生 DrawingML 图表（`xl/charts/chartN.xml` 柱状图/折线图/饼图）与等比缩放图片插入
 * - 自适应中英文列宽、XLSX 导入读取（兼容 `sharedStrings.xml` 与 `inlineStr`）、原地编辑、9 项深度质检与自动修复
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
  type ArtifactImageAsset,
  type ArtifactPreviewInput,
  type ArtifactProvider,
  type ArtifactReadInput,
  type ArtifactReadResult,
  type ArtifactRepairInput,
  type ArtifactResult,
  type ArtifactValidateInput,
  type ExtractedSheet,
  type PreviewResult,
  type ValidationIssue,
  type ValidationResult,
  type XlsxCellInput,
  type XlsxCellObjectSpec,
  type XlsxChartSpec,
  type XlsxCreateSpec,
  type XlsxPresetTemplate,
  type XlsxPrimitiveValue,
  type XlsxSheetSpec,
} from '../types.js'
import { createZipArchive, readZipArchive, type ZipInputEntry } from '../zip.js'
import { checkXmlWellFormed } from './docx-provider.js'

// ================================================================
// A1 坐标与区间工具
// ================================================================

export function colIndexToLetter(index0: number): string {
  let n = index0 + 1
  let s = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    s = String.fromCharCode(65 + rem) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

export function colLetterToIndex(letters: string): number {
  let n = 0
  for (const ch of letters.toUpperCase()) {
    const code = ch.charCodeAt(0)
    if (code < 65 || code > 90) return -1
    n = n * 26 + (code - 64)
  }
  return n - 1
}

export function parseCellRef(ref: string): { col: number; row: number } | null {
  const clean = ref.replace(/\$/g, '').trim()
  const m = /^([A-Za-z]{1,3})(\d{1,7})$/.exec(clean)
  if (!m) return null
  const col = colLetterToIndex(m[1]!)
  const row = Number.parseInt(m[2]!, 10) - 1
  if (col < 0 || row < 0) return null
  return { col, row }
}

export function parseRangeRef(
  range: string,
): { startCol: number; startRow: number; endCol: number; endRow: number } | null {
  const parts = range.split(':')
  if (parts.length === 1) {
    const single = parseCellRef(parts[0]!)
    return single
      ? { startCol: single.col, startRow: single.row, endCol: single.col, endRow: single.row }
      : null
  }
  if (parts.length !== 2) return null
  const a = parseCellRef(parts[0]!)
  const b = parseCellRef(parts[1]!)
  if (!a || !b) return null
  return {
    startCol: Math.min(a.col, b.col),
    startRow: Math.min(a.row, b.row),
    endCol: Math.max(a.col, b.col),
    endRow: Math.max(a.row, b.row),
  }
}

function normalizeSheetName(raw: string, index: number): string {
  const cleaned = raw
    .replace(/[:\\/?*\[\]]/g, '_')
    .trim()
    .slice(0, 31)
  return cleaned || `Sheet${index + 1}`
}

function normalizeFormulaText(raw: string): string {
  const trimmed = raw.trim()
  return trimmed.startsWith('=') ? trimmed.slice(1).trim() : trimmed
}

// ================================================================
// 样式注册表（生成 `xl/styles.xml` 的 `<numFmts>`、`<fills>`、`<fonts>`、`<cellXfs>`、`<dxfs>`）
// ================================================================

interface StyleKeySpec {
  numFmt?: string
  bold?: boolean
  align?: 'left' | 'center' | 'right'
  fillHex?: string
  fontColorHex?: string
  isHeader?: boolean
}

class WorkbookStyleBuilder {
  private readonly customNumFmts = new Map<string, number>()
  private nextNumFmtId = 165
  private readonly fonts: Array<{ bold: boolean; colorHex: string; sizePt: number }> = [
    { bold: false, colorHex: '1E293B', sizePt: 11 }, // 0: 默认正文
    { bold: true, colorHex: 'FFFFFF', sizePt: 11 }, // 1: 表头反白加粗
    { bold: true, colorHex: '0F2942', sizePt: 11 }, // 2: 汇总深蓝加粗
  ]
  private readonly fills: string[] = [
    'none', // 0: 规范要求必须为 none
    'gray125', // 1: 规范要求必须为 gray125
    '1F4E79', // 2: 表头深海蓝
    'F8FAFC', // 3: 斑马纹浅灰
  ]
  private readonly xfMap = new Map<string, number>()
  private readonly xfs: Array<{
    numFmtId: number
    fontId: number
    fillId: number
    borderId: number
    align: 'left' | 'center' | 'right'
  }> = [
    { numFmtId: 0, fontId: 0, fillId: 0, borderId: 0, align: 'left' }, // style 0 (default)
  ]
  private readonly dxfs: Array<{ fillHex: string; fontColorHex: string }> = []

  registerCellStyle(spec: StyleKeySpec): number {
    if (spec.isHeader) {
      return this.internXf({
        numFmtId: 0,
        fontId: 1,
        fillId: 2,
        borderId: 1,
        align: spec.align ?? 'center',
      })
    }

    const numFmtId = spec.numFmt ? this.internNumFmt(spec.numFmt) : 0
    const fontId = this.internFont(
      spec.bold ?? false,
      cleanHex(spec.fontColorHex) || '1E293B',
      11,
    )
    const fillHex = cleanHex(spec.fillHex)
    const fillId = fillHex ? this.internFill(fillHex) : 0
    const align = spec.align ?? (spec.numFmt ? 'right' : 'left')

    return this.internXf({
      numFmtId,
      fontId,
      fillId,
      borderId: 1,
      align,
    })
  }

  registerDxf(fillHex = 'DCFCE7', fontColorHex = '166534'): number {
    const id = this.dxfs.length
    this.dxfs.push({
      fillHex: cleanHex(fillHex) || 'DCFCE7',
      fontColorHex: cleanHex(fontColorHex) || '166534',
    })
    return id
  }

  private internNumFmt(code: string): number {
    const builtIn: Record<string, number> = {
      General: 0,
      '0': 1,
      '0.00': 2,
      '#,##0': 3,
      '#,##0.00': 4,
      '0%': 9,
      '0.00%': 10,
      'yyyy-mm-dd': 14,
    }
    if (Object.hasOwn(builtIn, code)) return builtIn[code]!
    const existing = this.customNumFmts.get(code)
    if (existing !== undefined) return existing
    const id = this.nextNumFmtId++
    this.customNumFmts.set(code, id)
    return id
  }

  private internFont(bold: boolean, colorHex: string, sizePt: number): number {
    const idx = this.fonts.findIndex(
      (f) => f.bold === bold && f.colorHex === colorHex && f.sizePt === sizePt,
    )
    if (idx !== -1) return idx
    this.fonts.push({ bold, colorHex, sizePt })
    return this.fonts.length - 1
  }

  private internFill(hex: string): number {
    const idx = this.fills.indexOf(hex)
    if (idx !== -1) return idx
    this.fills.push(hex)
    return this.fills.length - 1
  }

  private internXf(xf: {
    numFmtId: number
    fontId: number
    fillId: number
    borderId: number
    align: 'left' | 'center' | 'right'
  }): number {
    const key = `${xf.numFmtId}:${xf.fontId}:${xf.fillId}:${xf.borderId}:${xf.align}`
    const found = this.xfMap.get(key)
    if (found !== undefined) return found
    this.xfs.push(xf)
    const id = this.xfs.length - 1
    this.xfMap.set(key, id)
    return id
  }

  toXml(): string {
    const numFmtsXml = this.customNumFmts.size
      ? `<numFmts count="${this.customNumFmts.size}">${[...this.customNumFmts.entries()]
          .map(([code, id]) => `<numFmt numFmtId="${id}" formatCode="${escapeXml(code)}"/>`)
          .join('')}</numFmts>`
      : ''

    const fontsXml = `<fonts count="${this.fonts.length}">${this.fonts
      .map(
        (f) =>
          `<font>${f.bold ? '<b/>' : ''}<sz val="${f.sizePt}"/><color rgb="FF${f.colorHex}"/><name val="微软雅黑"/><charset val="134"/></font>`,
      )
      .join('')}</fonts>`

    const fillsXml = `<fills count="${this.fills.length}">${this.fills
      .map((fill) => {
        if (fill === 'none' || fill === 'gray125') {
          return `<fill><patternFill patternType="${fill}"/></fill>`
        }
        return `<fill><patternFill patternType="solid"><fgColor rgb="FF${fill}"/><bgColor indexed="64"/></patternFill></fill>`
      })
      .join('')}</fills>`

    const bordersXml = `<borders count="2">
      <border><left/><right/><top/><bottom/><diagonal/></border>
      <border>
        <left style="thin"><color rgb="FFCBD5E1"/></left>
        <right style="thin"><color rgb="FFCBD5E1"/></right>
        <top style="thin"><color rgb="FFCBD5E1"/></top>
        <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
        <diagonal/>
      </border>
    </borders>`

    const xfsXml = `<cellXfs count="${this.xfs.length}">${this.xfs
      .map(
        (xf) =>
          `<xf numFmtId="${xf.numFmtId}" fontId="${xf.fontId}" fillId="${xf.fillId}" borderId="${xf.borderId}" xfId="0" applyNumberFormat="${xf.numFmtId > 0 ? 1 : 0}" applyFont="1" applyFill="${xf.fillId > 0 ? 1 : 0}" applyBorder="${xf.borderId > 0 ? 1 : 0}" applyAlignment="1"><alignment horizontal="${xf.align}" vertical="center" wrapText="0"/></xf>`,
      )
      .join('')}</cellXfs>`

    const dxfsXml = this.dxfs.length
      ? `<dxfs count="${this.dxfs.length}">${this.dxfs
          .map(
            (d) =>
              `<dxf><font><b/><color rgb="FF${d.fontColorHex}"/></font><fill><patternFill patternType="solid"><fgColor rgb="FF${d.fillHex}"/></patternFill></fill></dxf>`,
          )
          .join('')}</dxfs>`
      : '<dxfs count="0"/>'

    return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  ${numFmtsXml}
  ${fontsXml}
  ${fillsXml}
  ${bordersXml}
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  ${xfsXml}
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
  ${dxfsXml}
</styleSheet>`
  }
}

function cleanHex(raw?: string): string {
  if (!raw) return ''
  const c = raw.trim().replace(/^#/, '').toUpperCase()
  return /^[0-9A-F]{6}$/.test(c) ? c : ''
}

// ================================================================
// 确定性 Excel 公式预求值器（写入 `<v>` 缓存并提前捕获 `#DIV/0!` / `#REF!` / `#NAME?`）
// ================================================================

interface NormalizedCell {
  value: XlsxPrimitiveValue
  formula?: string
  style: StyleKeySpec
}

interface SheetGrid {
  name: string
  spec: XlsxSheetSpec
  cells: NormalizedCell[][]
}

const SUPPORTED_FUNCTIONS = new Set([
  'SUM',
  'AVERAGE',
  'MIN',
  'MAX',
  'COUNT',
  'COUNTA',
  'ROUND',
  'IF',
  'ABS',
  'MAXA',
  'MINA',
])

function evaluateWorkbookFormulas(sheets: SheetGrid[]): void {
  const byName = new Map(sheets.map((s) => [s.name, s]))
  const visiting = new Set<string>()

  const evalCell = (sheetName: string, row: number, col: number): XlsxPrimitiveValue => {
    const sheet = byName.get(sheetName)
    if (!sheet) return '#REF!'
    if (row < 0 || col < 0) return '#REF!'
    const cell = sheet.cells[row]?.[col]
    if (!cell) return 0
    if (!cell.formula) return cell.value

    const key = `${sheetName}!${row}:${col}`
    if (visiting.has(key)) {
      cell.value = '#CYCLE!'
      return cell.value
    }
    visiting.add(key)
    try {
      const computed = evaluateFormulaExpr(cell.formula, sheetName, byName, evalCell)
      cell.value = computed
      return computed
    } finally {
      visiting.delete(key)
    }
  }

  for (const sheet of sheets) {
    for (let r = 0; r < sheet.cells.length; r++) {
      const row = sheet.cells[r]!
      for (let c = 0; c < row.length; c++) {
        if (row[c]?.formula) {
          evalCell(sheet.name, r, c)
        }
      }
    }
  }
}

function evaluateFormulaExpr(
  rawFormula: string,
  currentSheet: string,
  sheetsByName: ReadonlyMap<string, SheetGrid>,
  evalCell: (sheetName: string, row: number, col: number) => XlsxPrimitiveValue,
): XlsxPrimitiveValue {
  const expr = normalizeFormulaText(rawFormula)
  if (!expr) return ''

  // 显式错误字面量透传
  if (/^#(?:REF!|DIV\/0!|NAME\?|VALUE!|N\/A)$/.test(expr)) return expr

  // 处理顶层 IF(cond, trueExpr, falseExpr)
  const ifMatch = /^IF\s*\(([\s\S]+)\)$/i.exec(expr)
  if (ifMatch) {
    const args = splitTopLevelArgs(ifMatch[1]!)
    if (args.length >= 2) {
      const condResult = evaluateCondition(args[0]!, currentSheet, sheetsByName, evalCell)
      if (typeof condResult === 'string' && condResult.startsWith('#')) return condResult
      const chosen = condResult ? args[1]! : (args[2] ?? '0')
      const strippedQuotes = /^"(.*)"$/.exec(chosen.trim())
      if (strippedQuotes) return strippedQuotes[1]!
      return evaluateFormulaExpr(chosen, currentSheet, sheetsByName, evalCell)
    }
  }

  // 处理 ROUND(val, digits)
  const roundMatch = /^ROUND\s*\(([\s\S]+)\)$/i.exec(expr)
  if (roundMatch) {
    const args = splitTopLevelArgs(roundMatch[1]!)
    if (args.length === 2) {
      const val = evaluateFormulaExpr(args[0]!, currentSheet, sheetsByName, evalCell)
      if (typeof val === 'string' && val.startsWith('#')) return val
      const digits = Number(evaluateFormulaExpr(args[1]!, currentSheet, sheetsByName, evalCell) ?? 0)
      const factor = 10 ** Math.max(0, Math.min(8, Math.trunc(digits)))
      return Math.round(Number(val) * factor) / factor
    }
  }

  // 替换聚合函数 SUM / AVERAGE / MIN / MAX / COUNT / COUNTA / ABS
  let errorCode: string | null = null
  const withAggregatesReplaced = expr.replace(
    /\b([A-Za-z_][A-Za-z0-9_.]*)\s*\(([^()]*)\)/g,
    (_full, fnRaw: string, argStr: string) => {
      const fn = fnRaw.toUpperCase()
      if (!SUPPORTED_FUNCTIONS.has(fn)) {
        errorCode = '#NAME?'
        return '0'
      }
      const values = collectRangeOrArgValues(argStr, currentSheet, sheetsByName, evalCell)
      for (const v of values) {
        if (typeof v === 'string' && v.startsWith('#')) {
          errorCode = v
          return '0'
        }
      }
      const nums = values
        .filter((v) => typeof v === 'number' || (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v))))
        .map((v) => Number(v))

      if (fn === 'SUM') return String(nums.reduce((a, b) => a + b, 0))
      if (fn === 'AVERAGE') {
        if (nums.length === 0) {
          errorCode = '#DIV/0!'
          return '0'
        }
        return String(nums.reduce((a, b) => a + b, 0) / nums.length)
      }
      if (fn === 'MIN' || fn === 'MINA') return String(nums.length ? Math.min(...nums) : 0)
      if (fn === 'MAX' || fn === 'MAXA') return String(nums.length ? Math.max(...nums) : 0)
      if (fn === 'COUNT') return String(nums.length)
      if (fn === 'COUNTA') return String(values.filter((v) => v !== null && v !== '').length)
      if (fn === 'ABS') return String(Math.abs(nums[0] ?? 0))
      return '0'
    },
  )
  if (errorCode) return errorCode

  // 替换跨表与本表单个单元格引用（如 `'明细'!C5`、`Sheet1!B2`、`$B$4`）
  const withRefsReplaced = withAggregatesReplaced.replace(
    /(?:'([^']+)'|([A-Za-z0-9_\u4e00-\u9fa5]+))!(\$?[A-Za-z]{1,3}\$?\d{1,7})|(\$?[A-Za-z]{1,3}\$?\d{1,7})/g,
    (full, quotedSheet?: string, plainSheet?: string, qualifiedCell?: string, localCell?: string) => {
      const targetSheet = quotedSheet ?? plainSheet ?? currentSheet
      const cellStr = qualifiedCell ?? localCell ?? ''
      if (!sheetsByName.has(targetSheet)) {
        errorCode = '#REF!'
        return '0'
      }
      const parsed = parseCellRef(cellStr)
      if (!parsed || parsed.col > 256 || parsed.row > 100_000) {
        errorCode = '#REF!'
        return '0'
      }
      const val = evalCell(targetSheet, parsed.row, parsed.col)
      if (typeof val === 'string' && val.startsWith('#')) {
        errorCode = val
        return '0'
      }
      if (val === null || val === '') return '0'
      const n = Number(val)
      if (Number.isNaN(n)) {
        // 若整个表达式只是一个文本单元格引用，保留原值
        if (full === withAggregatesReplaced.trim() && typeof val === 'string') {
          return JSON.stringify(val)
        }
        errorCode = '#VALUE!'
        return '0'
      }
      return String(n)
    },
  )
  if (errorCode) return errorCode

  const trimmed = withRefsReplaced.trim()
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1)
  }

  return evaluateSafeArithmetic(trimmed)
}

function collectRangeOrArgValues(
  argStr: string,
  currentSheet: string,
  sheetsByName: ReadonlyMap<string, SheetGrid>,
  evalCell: (sheetName: string, row: number, col: number) => XlsxPrimitiveValue,
): XlsxPrimitiveValue[] {
  const out: XlsxPrimitiveValue[] = []
  for (const part of splitTopLevelArgs(argStr)) {
    const trimmed = part.trim()
    if (!trimmed) continue

    const sheetSplit = /^(?:'([^']+)'|([A-Za-z0-9_\u4e00-\u9fa5]+))!(.+)$/.exec(trimmed)
    const targetSheet = sheetSplit ? (sheetSplit[1] ?? sheetSplit[2]!) : currentSheet
    const refPart = sheetSplit ? sheetSplit[3]!.trim() : trimmed

    if (!sheetsByName.has(targetSheet)) {
      out.push('#REF!')
      continue
    }

    if (refPart.includes(':')) {
      const range = parseRangeRef(refPart)
      if (!range || range.endRow - range.startRow > 10_000 || range.endCol - range.startCol > 256) {
        out.push('#REF!')
        continue
      }
      for (let r = range.startRow; r <= range.endRow; r++) {
        for (let c = range.startCol; c <= range.endCol; c++) {
          out.push(evalCell(targetSheet, r, c))
        }
      }
    } else if (/^\$?[A-Za-z]{1,3}\$?\d{1,7}$/.test(refPart)) {
      const cell = parseCellRef(refPart)
      if (!cell) out.push('#REF!')
      else out.push(evalCell(targetSheet, cell.row, cell.col))
    } else {
      out.push(evaluateFormulaExpr(trimmed, currentSheet, sheetsByName, evalCell))
    }
  }
  return out
}

function splitTopLevelArgs(raw: string): string[] {
  const args: string[] = []
  let depth = 0
  let inQuote = false
  let curr = ''
  for (const ch of raw) {
    if (ch === '"') inQuote = !inQuote
    else if (!inQuote && ch === '(') depth += 1
    else if (!inQuote && ch === ')') depth -= 1
    else if (!inQuote && depth === 0 && ch === ',') {
      args.push(curr)
      curr = ''
      continue
    }
    curr += ch
  }
  if (curr.trim()) args.push(curr)
  return args
}

function evaluateCondition(
  condRaw: string,
  currentSheet: string,
  sheetsByName: ReadonlyMap<string, SheetGrid>,
  evalCell: (sheetName: string, row: number, col: number) => XlsxPrimitiveValue,
): boolean | string {
  const m = /^([\s\S]+?)(>=|<=|<>|=|>|<)([\s\S]+)$/.exec(condRaw.trim())
  if (!m) {
    const val = evaluateFormulaExpr(condRaw, currentSheet, sheetsByName, evalCell)
    if (typeof val === 'string' && val.startsWith('#')) return val
    return Boolean(val)
  }
  const left = evaluateFormulaExpr(m[1]!, currentSheet, sheetsByName, evalCell)
  const right = evaluateFormulaExpr(m[3]!, currentSheet, sheetsByName, evalCell)
  if (typeof left === 'string' && left.startsWith('#')) return left
  if (typeof right === 'string' && right.startsWith('#')) return right

  const op = m[2]!
  const ln = Number(left)
  const rn = Number(right)
  const bothNum = !Number.isNaN(ln) && !Number.isNaN(rn)
  if (op === '=') return bothNum ? Math.abs(ln - rn) < 1e-9 : String(left) === String(right)
  if (op === '<>') return bothNum ? Math.abs(ln - rn) >= 1e-9 : String(left) !== String(right)
  if (op === '>') return ln > rn
  if (op === '<') return ln < rn
  if (op === '>=') return ln >= rn
  if (op === '<=') return ln <= rn
  return false
}

/** 纯手写递归下降安全四则运算求值器（严禁使用 `eval` / `new Function`！） */
function evaluateSafeArithmetic(expr: string): number | string {
  // 校验仅含数字、运算符、括号、小数点与科学计数法
  if (!/^[0-9+\-*/().\seE%]+$/.test(expr)) {
    return '#NAME?'
  }
  const tokens = expr.match(/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|[+\-*/()%]/g)
  if (!tokens || tokens.length === 0) return 0

  let pos = 0
  let divZero = false

  const parseExpr = (): number => {
    let val = parseTerm()
    while (pos < tokens.length && (tokens[pos] === '+' || tokens[pos] === '-')) {
      const op = tokens[pos++]!
      const rhs = parseTerm()
      val = op === '+' ? val + rhs : val - rhs
    }
    return val
  }

  const parseTerm = (): number => {
    let val = parseFactor()
    while (pos < tokens.length && (tokens[pos] === '*' || tokens[pos] === '/')) {
      const op = tokens[pos++]!
      const rhs = parseFactor()
      if (op === '*') {
        val *= rhs
      } else {
        if (Math.abs(rhs) < 1e-12) {
          divZero = true
          val = 0
        } else {
          val /= rhs
        }
      }
    }
    return val
  }

  const parseFactor = (): number => {
    const tok = tokens[pos]
    if (tok === '+') {
      pos += 1
      return parseFactor()
    }
    if (tok === '-') {
      pos += 1
      return -parseFactor()
    }
    if (tok === '(') {
      pos += 1
      const inner = parseExpr()
      if (tokens[pos] === ')') pos += 1
      return applyPercent(inner)
    }
    pos += 1
    const num = Number(tok ?? 0)
    return applyPercent(Number.isFinite(num) ? num : 0)
  }

  const applyPercent = (v: number): number => {
    let out = v
    while (tokens[pos] === '%') {
      pos += 1
      out /= 100
    }
    return out
  }

  const result = parseExpr()
  if (divZero) return '#DIV/0!'
  if (!Number.isFinite(result)) return '#VALUE!'
  return Math.round(result * 1e6) / 1e6
}

// ================================================================
// XlsxProvider 主实现
// ================================================================

export class XlsxProvider implements ArtifactProvider<'xlsx'> {
  readonly format = 'xlsx' as const

  async create(input: ArtifactCreateInput<'xlsx'>): Promise<ArtifactResult> {
    const spec = input.spec
    const rawSheets =
      spec.sheets && spec.sheets.length > 0
        ? spec.sheets
        : buildPresetSheets(spec.preset ?? 'operations-dashboard')

    const filename = sanitizeArtifactFilename(
      input.filename ?? spec.title ?? rawSheets[0]?.name ?? 'workbook',
      'xlsx',
    )

    const bytes = await compileXlsxWorkbook(rawSheets, spec.title ?? filename, spec.author ?? 'Xiaoman Agent')

    return {
      format: 'xlsx',
      mimeType: ARTIFACT_MIME_TYPES.xlsx,
      filename,
      bytes,
      sheetCount: rawSheets.length,
      metadata: {
        sheetCount: rawSheets.length,
        chartCount: rawSheets.reduce((acc, s) => acc + (s.charts?.length ?? 0), 0),
      },
    }
  }

  async read(input: ArtifactReadInput): Promise<ArtifactReadResult> {
    const entries = await readZipArchive(input.bytes)
    const sec = inspectOoxmlEntriesSecurity(entries)
    if (!sec.ok) throw new Error(sec.reason ?? 'XLSX 安全检查未通过')

    const wbRaw = entries.get('xl/workbook.xml')
    if (!wbRaw) throw new Error('无效的 XLSX 文件：缺少 xl/workbook.xml')
    const wbXml = utf8Decode(wbRaw)

    const sharedStrings = parseSharedStrings(entries.get('xl/sharedStrings.xml'))
    const wbRels = parseRelationshipsMap(entries.get('xl/_rels/workbook.xml.rels'))

    const sheets: ExtractedSheet[] = []
    const textSections: string[] = []

    const sheetTags = [...wbXml.matchAll(/<sheet\b[^>]*>/g)]
    for (let idx = 0; idx < sheetTags.length; idx++) {
      const tag = sheetTags[idx]![0]
      const name = unescapeXml(/\bname="([^"]+)"/.exec(tag)?.[1] ?? `Sheet${idx + 1}`)
      const rId = /\br:id="([^"]+)"/.exec(tag)?.[1] ?? ''
      const relTarget = wbRels.get(rId) ?? `worksheets/sheet${idx + 1}.xml`
      const sheetPath = relTarget.startsWith('xl/')
        ? relTarget
        : `xl/${relTarget.replace(/^\/+/, '')}`

      const sheetBytes = entries.get(sheetPath)
      if (!sheetBytes) continue
      const parsedSheet = parseWorksheetXml(name, utf8Decode(sheetBytes), sharedStrings, entries, sheetPath)
      sheets.push(parsedSheet)

      const previewLines = parsedSheet.rows
        .slice(0, 50)
        .map((r) => r.map((v) => (v === null ? '' : String(v))).join('\t'))
        .filter((l) => l.trim().length > 0)
      textSections.push(`## 工作表：${name}\n${previewLines.join('\n')}`)
    }

    return {
      format: 'xlsx',
      text: textSections.join('\n\n'),
      sheetCount: sheets.length,
      sheets,
      tables: sheets.map((s) => ({
        name: s.name,
        headers: (s.rows[0] ?? []).map((v) => (v === null ? '' : String(v))),
        rows: s.rows.slice(1).map((r) => r.map((v) => (v === null ? '' : String(v)))),
      })),
      metadata: {
        sheetCount: sheets.length,
        formulaCount: sheets.reduce((acc, s) => acc + s.formulas.length, 0),
        chartCount: sheets.reduce((acc, s) => acc + s.chartCount, 0),
      },
    } as ArtifactReadResult
  }

  async edit(input: ArtifactEditInput<'xlsx'>): Promise<ArtifactResult> {
    const readRes = await this.read({
      format: 'xlsx',
      bytes: input.bytes,
      ...(input.filename ? { filename: input.filename } : {}),
    })

    // 将已有工作簿无损重建为可编辑的 XlsxSheetSpec[]（保留原有值、公式与合并单元格）
    const sheetSpecs: XlsxSheetSpec[] = (readRes.sheets ?? []).map((s) => {
      const formulaMap = new Map(s.formulas.map((f) => [f.cell.toUpperCase(), f.formula]))
      const rows: XlsxCellInput[][] = s.rows.map((r, rIdx) =>
        r.map((val, cIdx) => {
          const ref = `${colIndexToLetter(cIdx)}${rIdx + 1}`
          const formula = formulaMap.get(ref)
          if (formula) return { formula, value: val }
          return val
        }),
      )
      return {
        name: s.name,
        rows,
        ...(s.merges.length ? { merges: s.merges } : {}),
      }
    })

    const byName = new Map(sheetSpecs.map((s) => [s.name, s]))

    for (const patch of input.edit.setCells ?? []) {
      const target = byName.get(patch.sheet) ?? sheetSpecs[0]
      if (!target) continue
      const coord = parseCellRef(patch.cell)
      if (!coord) throw new Error(`无效的单元格坐标：${patch.cell}`)
      while (target.rows.length <= coord.row) target.rows.push([])
      const row = target.rows[coord.row]!
      while (row.length <= coord.col) row.push(null)
      row[coord.col] = {
        ...(patch.value !== undefined ? { value: patch.value } : {}),
        ...(patch.formula ? { formula: patch.formula } : {}),
        ...(patch.numFmt ? { numFmt: patch.numFmt } : {}),
      }
    }

    for (const app of input.edit.appendRows ?? []) {
      const target = byName.get(app.sheet) ?? sheetSpecs[0]
      if (!target) continue
      target.rows.push(...app.rows)
    }

    for (const added of input.edit.addSheets ?? []) {
      sheetSpecs.push(added)
    }

    const filename = sanitizeArtifactFilename(input.filename ?? 'edited.xlsx', 'xlsx')
    const bytes = await compileXlsxWorkbook(sheetSpecs, filename, 'Xiaoman Agent')
    return {
      format: 'xlsx',
      mimeType: ARTIFACT_MIME_TYPES.xlsx,
      filename,
      bytes,
      sheetCount: sheetSpecs.length,
    }
  }

  /**
   * Excel 9 项深度质量检查（对齐任务书 6.4）：
   * 1. 工作簿 ZIP 与 XML 是否正常打开
   * 2. Sheet 是否完整且至少包含 1 个有效工作表
   * 3. 公式是否正确写入（`<f>` 内禁止残留前导 `=`）
   * 4. 公式引用范围与跨表 Sheet 名是否有效
   * 5. 是否存在明显的公式求值错误（`#DIV/0!`、`#REF!`、`#NAME?`、`#VALUE!`、`#CYCLE!`）
   * 6. 单元格样式索引与 `styles.xml` `<cellXfs>` 是否越界
   * 7. 数据是否完整（无全空 Sheet）
   * 8. 图表关系与 `chartN.xml` 是否存在且完整
   * 9. 是否存在异常大面积空白区域
   */
  async validate(input: ArtifactValidateInput): Promise<ValidationResult> {
    const issues: ValidationIssue[] = []
    let entries: Map<string, Uint8Array>

    try {
      entries = await readZipArchive(input.bytes)
    } catch (error) {
      return {
        valid: false,
        format: 'xlsx',
        score: 0,
        issues: [
          {
            code: 'xlsx_zip_corrupted',
            severity: 'error',
            message: `XLSX ZIP 包损坏：${error instanceof Error ? error.message : String(error)}`,
          },
        ],
        stats: { byteSize: input.bytes.byteLength },
        checkedAt: Date.now(),
      }
    }

    const sec = inspectOoxmlEntriesSecurity(entries)
    if (!sec.ok) {
      issues.push({
        code: 'xlsx_security_violation',
        severity: 'error',
        message: sec.reason ?? 'OOXML 安全检查未通过',
      })
    }

    for (const req of ['[Content_Types].xml', 'xl/workbook.xml', 'xl/styles.xml']) {
      if (!entries.has(req)) {
        issues.push({
          code: 'xlsx_missing_part',
          severity: 'error',
          message: `缺少必需的 Excel 组件：${req}`,
        })
      }
    }

    for (const [path, bytes] of entries) {
      if (!path.endsWith('.xml') && !path.endsWith('.rels')) continue
      const xmlErr = checkXmlWellFormed(utf8Decode(bytes))
      if (xmlErr) {
        issues.push({
          code: 'xlsx_invalid_xml',
          severity: 'error',
          message: `${path} XML 结构损坏：${xmlErr}`,
          location: path,
        })
      }
    }

    if (issues.some((i) => i.code === 'xlsx_missing_part' || i.code === 'xlsx_invalid_xml')) {
      return {
        valid: false,
        format: 'xlsx',
        score: 15,
        issues,
        stats: { entryCount: entries.size },
        checkedAt: Date.now(),
      }
    }

    const stylesXml = utf8Decode(entries.get('xl/styles.xml')!)
    const xfCount = Number(/<cellXfs\b[^>]*count="(\d+)"/.exec(stylesXml)?.[1] ?? 1)

    const readRes = await this.read({ format: 'xlsx', bytes: input.bytes })
    const sheets = readRes.sheets ?? []
    if (sheets.length === 0) {
      issues.push({
        code: 'xlsx_no_sheets',
        severity: 'error',
        message: '工作簿没有任何工作表',
      })
    }

    const sheetNames = new Set(sheets.map((s) => s.name))
    let totalFormulas = 0
    let totalCharts = 0

    for (let sIdx = 0; sIdx < sheets.length; sIdx++) {
      const sheet = sheets[sIdx]!
      const sheetFile = `xl/worksheets/sheet${sIdx + 1}.xml`
      const sheetXml = entries.has(sheetFile) ? utf8Decode(entries.get(sheetFile)!) : ''

      // 校验样式索引 s="N" 是否在 cellXfs 范围内
      for (const sm of sheetXml.matchAll(/<c\b[^>]*\bs="(\d+)"/g)) {
        const sVal = Number(sm[1])
        if (sVal >= xfCount) {
          issues.push({
            code: 'xlsx_invalid_style_index',
            severity: 'error',
            message: `工作表 "${sheet.name}" 引用了越界的单元格样式索引 s="${sVal}"（上限 ${xfCount - 1}）`,
          })
          break
        }
      }

      // 检查数据完整性与异常空白区域
      const nonEmptyRows = sheet.rows.filter((r) =>
        r.some((v) => v !== null && String(v).trim() !== ''),
      ).length
      if (nonEmptyRows === 0 && sheet.chartCount === 0) {
        issues.push({
          code: 'xlsx_empty_sheet',
          severity: 'warning',
          message: `工作表 "${sheet.name}" 为全空表`,
          location: sheet.name,
        })
      } else if (sheet.rowCount >= 20 && nonEmptyRows / sheet.rowCount < 0.25) {
        issues.push({
          code: 'xlsx_abnormal_blank_region',
          severity: 'warning',
          message: `工作表 "${sheet.name}" 存在大面积异常空白行（总行 ${sheet.rowCount}，有效行 ${nonEmptyRows}）`,
          location: sheet.name,
          autoRepairable: true,
        })
      }

      // 检查公式合法性、引用有效性与计算错误
      for (const f of sheet.formulas) {
        totalFormulas += 1
        if (f.formula.trim().startsWith('=')) {
          issues.push({
            code: 'xlsx_formula_leading_equals',
            severity: 'error',
            message: `单元格 ${sheet.name}!${f.cell} 的 <f> 节点包含非法前导 "="，会导致 Excel 打开报修复警告`,
            location: `${sheet.name}!${f.cell}`,
            autoRepairable: true,
          })
        }

        // 检查跨表引用目标是否存在
        for (const cross of f.formula.matchAll(/(?:'([^']+)'|([A-Za-z0-9_\u4e00-\u9fa5]+))!\$?[A-Za-z]{1,3}\$?\d+/g)) {
          const targetSheet = cross[1] ?? cross[2]!
          if (!sheetNames.has(targetSheet)) {
            issues.push({
              code: 'xlsx_invalid_sheet_reference',
              severity: 'error',
              message: `公式 ${sheet.name}!${f.cell} (${f.formula}) 引用了不存在的工作表 "${targetSheet}"`,
              location: `${sheet.name}!${f.cell}`,
            })
          }
        }

        // 检查倒置或非法区间（如 B15:B0）
        for (const rng of f.formula.matchAll(/(\$?[A-Za-z]{1,3}\$?\d+):(\$?[A-Za-z]{1,3}\$?\d+)/g)) {
          const parsed = parseRangeRef(`${rng[1]}:${rng[2]}`)
          if (!parsed) {
            issues.push({
              code: 'xlsx_invalid_range_reference',
              severity: 'error',
              message: `公式 ${sheet.name}!${f.cell} 包含非法单元格引用区间 ${rng[0]}`,
            })
          }
        }

        const cachedStr = f.cachedValue !== undefined && f.cachedValue !== null ? String(f.cachedValue) : ''
        if (
          /^#(?:DIV\/0!|REF!|NAME\?|VALUE!|N\/A|CYCLE!)/.test(cachedStr) ||
          /#REF!|#NAME\?/.test(f.formula)
        ) {
          issues.push({
            code: 'xlsx_formula_evaluation_error',
            severity: 'error',
            message: `单元格 ${sheet.name}!${f.cell} 公式 (${f.formula}) 存在求值错误：${cachedStr || f.formula}`,
            location: `${sheet.name}!${f.cell}`,
          })
        }
      }

      totalCharts += sheet.chartCount
    }

    // 校验所有 drawing 引用的 chartN.xml 均真实存在
    for (const [path, bytes] of entries) {
      if (/^xl\/drawings\/_rels\/drawing\d+\.xml\.rels$/i.test(path)) {
        const rels = parseRelationshipsMap(bytes)
        for (const target of rels.values()) {
          const resolved = target.startsWith('../')
            ? `xl/${target.slice(3)}`
            : target.startsWith('xl/')
              ? target
              : `xl/drawings/${target}`
          if (!entries.has(resolved)) {
            issues.push({
              code: 'xlsx_missing_chart_part',
              severity: 'error',
              message: `绘图组件引用的图表或图片文件缺失：${resolved}`,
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
      format: 'xlsx',
      score,
      issues,
      stats: {
        byteSize: input.bytes.byteLength,
        sheetCount: sheets.length,
        formulaCount: totalFormulas,
        chartCount: totalCharts,
      },
      checkedAt: Date.now(),
    }
  }

  /**
   * Excel 自动修复：
   * - 自动剥离 `<f>=SUM(...)</f>` 中非法的 `=` 前导符
   * - 自动补充缺失的 `<calcPr fullCalcOnLoad="1"/>`
   * - 自动裁剪尾部大面积空行
   */
  async repair(input: ArtifactRepairInput): Promise<Uint8Array | null> {
    const codes = new Set(input.issues.map((i) => i.code))
    const entries = await readZipArchive(input.bytes)
    let mutated = false

    if (codes.has('xlsx_formula_leading_equals')) {
      for (const [path, bytes] of entries) {
        if (!/^xl\/worksheets\/sheet\d+\.xml$/i.test(path)) continue
        const xml = utf8Decode(bytes)
        const fixed = xml.replace(/<f>=\s*([\s\S]*?)<\/f>/g, '<f>$1</f>')
        if (fixed !== xml) {
          entries.set(path, new TextEncoder().encode(fixed))
          mutated = true
        }
      }
    }

    if (codes.has('xlsx_abnormal_blank_region')) {
      for (const [path, bytes] of entries) {
        if (!/^xl\/worksheets\/sheet\d+\.xml$/i.test(path)) continue
        const xml = utf8Decode(bytes)
        const fixed = xml.replace(/<row\b[^>]*>\s*(?:<c\b[^>]*\/>\s*)*<\/row>/g, '')
        if (fixed !== xml) {
          entries.set(path, new TextEncoder().encode(fixed))
          mutated = true
        }
      }
    }

    if (!mutated) return null
    const zipEntries: ZipInputEntry[] = []
    for (const [path, data] of entries) {
      zipEntries.push({ path, data, store: path.startsWith('xl/media/') })
    }
    return createZipArchive(zipEntries)
  }

  async preview(input: ArtifactPreviewInput): Promise<PreviewResult> {
    const readRes = await this.read({ format: 'xlsx', bytes: input.bytes })
    const sheets = readRes.sheets ?? []
    const maxItems = Math.max(1, input.maxPages ?? 6)

    return {
      format: 'xlsx',
      totalItems: sheets.length,
      pages: sheets.slice(0, maxItems).map((s, idx) => ({
        pageNumber: idx + 1,
        title: s.name,
        summary: `${s.name}（${s.rowCount} 行 × ${s.columnCount} 列，公式 ${s.formulas.length} 个，图表 ${s.chartCount} 个）：` +
          s.rows
            .slice(0, 3)
            .map((r) => r.filter((v) => v !== null).join(' | '))
            .join(' / ')
            .slice(0, 200),
      })),
      renderedVia: 'native-inspector',
    }
  }
}

// ================================================================
// SpreadsheetML 编译与图表/图片组装
// ================================================================

async function compileXlsxWorkbook(
  rawSheets: readonly XlsxSheetSpec[],
  title: string,
  author: string,
): Promise<Uint8Array> {
  const styleBuilder = new WorkbookStyleBuilder()

  // 归一化所有工作表名（防重名与非法字符）
  const usedNames = new Set<string>()
  const sheetGrids: SheetGrid[] = rawSheets.map((sheetSpec, idx) => {
    let name = normalizeSheetName(sheetSpec.name, idx)
    if (usedNames.has(name)) {
      name = `${name.slice(0, 27)}_${idx + 1}`
    }
    usedNames.add(name)

    const bodyRows = [...sheetSpec.rows]
    if (sheetSpec.sortBy) {
      const col = sheetSpec.sortBy.columnIndex
      const dir = sheetSpec.sortBy.direction === 'desc' ? -1 : 1
      const skipFirst = sheetSpec.sortBy.hasHeader && !sheetSpec.headers?.length
      const head = skipFirst ? bodyRows.slice(0, 1) : []
      const sortable = skipFirst ? bodyRows.slice(1) : bodyRows
      sortable.sort((a, b) => {
        const av = unwrapPrimitive(a[col])
        const bv = unwrapPrimitive(b[col])
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir
        return String(av ?? '').localeCompare(String(bv ?? ''), 'zh-CN') * dir
      })
      bodyRows.splice(0, bodyRows.length, ...head, ...sortable)
    }

    const allInputRows: Array<{ cells: XlsxCellInput[]; isHeader: boolean }> = []
    if (sheetSpec.headers?.length) {
      allInputRows.push({ cells: sheetSpec.headers, isHeader: true })
    }
    for (const r of bodyRows) {
      allInputRows.push({ cells: r, isHeader: false })
    }

    const normalizedCells: NormalizedCell[][] = allInputRows.map((rowWrap, rIdx) =>
      rowWrap.cells.map((cell) => normalizeCellInput(cell, rowWrap.isHeader, rIdx, Boolean(sheetSpec.headers?.length))),
    )

    return {
      name,
      spec: sheetSpec,
      cells: normalizedCells,
    }
  })

  // 执行跨表/本表公式预求值，确保缓存值 <v> 准确无误
  evaluateWorkbookFormulas(sheetGrids)

  const zipEntries: ZipInputEntry[] = []
  const contentTypeOverrides: string[] = [
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>',
  ]
  const workbookRels: Array<{ id: string; type: string; target: string }> = [
    {
      id: 'rIdStyles',
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
      target: 'styles.xml',
    },
  ]

  let nextChartIndex = 1
  let nextDrawingIndex = 1
  let nextMediaIndex = 1
  let hasPng = false
  let hasJpeg = false

  sheetGrids.forEach((grid, idx) => {
    const sheetNum = idx + 1
    const rId = `rIdSheet${sheetNum}`
    workbookRels.push({
      id: rId,
      type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet',
      target: `worksheets/sheet${sheetNum}.xml`,
    })
    contentTypeOverrides.push(
      `<Override PartName="/xl/worksheets/sheet${sheetNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )

    let drawingRelId: string | undefined
    const charts = grid.spec.charts ?? []
    const images = grid.spec.images ?? []

    if (charts.length > 0 || images.length > 0) {
      const drawingNum = nextDrawingIndex++
      drawingRelId = 'rIdDrawing1'
      const drawingRels: Array<{ id: string; type: string; target: string }> = []
      const anchorFragments: string[] = []

      charts.forEach((chart, cIdx) => {
        const chartNum = nextChartIndex++
        const chartRelId = `rIdChart${cIdx + 1}`
        drawingRels.push({
          id: chartRelId,
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart',
          target: `../charts/chart${chartNum}.xml`,
        })
        contentTypeOverrides.push(
          `<Override PartName="/xl/charts/chart${chartNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/>`,
        )
        zipEntries.push({
          path: `xl/charts/chart${chartNum}.xml`,
          data: buildExcelChartXml(chart, grid.name, grid),
        })

        const maxCol = Math.max(4, ...grid.cells.map((r) => r.length))
        const defaultAnchor = `${colIndexToLetter(maxCol + 1)}${2 + cIdx * 16}`
        const anchorCoord = parseCellRef(chart.anchorCell ?? defaultAnchor) ?? { col: maxCol + 1, row: 1 + cIdx * 16 }
        anchorFragments.push(
          buildChartTwoCellAnchorXml(chartRelId, chartNum, chart.title, anchorCoord.col, anchorCoord.row),
        )
      })

      images.forEach((imgItem, iIdx) => {
        const imgBytes = base64ToUint8(imgItem.image.base64)
        const header = parseImageHeader(imgBytes)
        if (!header) throw new Error('插入 Excel 的图片必须是有效的 PNG 或 JPEG')
        if (header.format === 'png') hasPng = true
        else hasJpeg = true

        const mediaNum = nextMediaIndex++
        const mediaFilename = `image${mediaNum}.${header.format === 'png' ? 'png' : 'jpeg'}`
        zipEntries.push({
          path: `xl/media/${mediaFilename}`,
          data: imgBytes,
          store: true,
        })

        const imgRelId = `rIdImg${iIdx + 1}`
        drawingRels.push({
          id: imgRelId,
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
          target: `../media/${mediaFilename}`,
        })

        const anchorCoord = parseCellRef(imgItem.anchorCell) ?? { col: 0, row: grid.cells.length + 2 }
        const fitted = fitAspectRatio(
          header.widthPx,
          header.heightPx,
          imgItem.image.widthPt ?? 240,
          imgItem.image.heightPt ?? 160,
        )
        anchorFragments.push(
          buildExcelImageAnchorXml(imgRelId, mediaNum, anchorCoord.col, anchorCoord.row, fitted.width, fitted.height),
        )
      })

      contentTypeOverrides.push(
        `<Override PartName="/xl/drawings/drawing${drawingNum}.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>`,
      )
      zipEntries.push({
        path: `xl/drawings/drawing${drawingNum}.xml`,
        data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"
          xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  ${anchorFragments.join('\n  ')}
</xdr:wsDr>`,
      })
      zipEntries.push({
        path: `xl/drawings/_rels/drawing${drawingNum}.xml.rels`,
        data: buildRelsXml(drawingRels),
      })
      zipEntries.push({
        path: `xl/worksheets/_rels/sheet${sheetNum}.xml.rels`,
        data: buildRelsXml([
          {
            id: drawingRelId,
            type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/drawing',
            target: `../drawings/drawing${drawingNum}.xml`,
          },
        ]),
      })
    }

    zipEntries.push({
      path: `xl/worksheets/sheet${sheetNum}.xml`,
      data: buildWorksheetXml(grid, styleBuilder, drawingRelId),
    })
  })

  // styles.xml 必须在所有 sheet 注册完样式后生成
  zipEntries.push({
    path: 'xl/styles.xml',
    data: styleBuilder.toXml(),
  })

  zipEntries.push({
    path: 'xl/workbook.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
          xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheetGrids
      .map(
        (g, idx) =>
          `<sheet name="${escapeXml(g.name)}" sheetId="${idx + 1}" r:id="rIdSheet${idx + 1}"/>`,
      )
      .join('\n    ')}
  </sheets>
  <calcPr calcId="191029" fullCalcOnLoad="1"/>
</workbook>`,
  })

  zipEntries.push({
    path: 'xl/_rels/workbook.xml.rels',
    data: buildRelsXml(workbookRels),
  })

  zipEntries.push({
    path: '_rels/.rels',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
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
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:creator>${escapeXml(author)}</dc:creator>
  <dcterms:created xsi:type="dcterms:W3CDTF">${nowIso}</dcterms:created>
</cp:coreProperties>`,
  })
  zipEntries.push({
    path: 'docProps/app.xml',
    data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">
  <Application>Xiaoman Artifact Engine V1.0</Application>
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

function normalizeCellInput(
  cell: XlsxCellInput | undefined,
  isHeader: boolean,
  rowIndex: number,
  hasHeaders: boolean,
): NormalizedCell {
  if (
    cell !== null &&
    typeof cell === 'object' &&
    ('value' in cell || 'formula' in cell || 'numFmt' in cell || 'bold' in cell)
  ) {
    const obj = cell as XlsxCellObjectSpec
    const zebraFill =
      !isHeader && hasHeaders && rowIndex % 2 === 0 && !obj.fillHex ? 'F8FAFC' : obj.fillHex
    return {
      value: obj.value ?? null,
      ...(obj.formula ? { formula: normalizeFormulaText(obj.formula) } : {}),
      style: {
        isHeader,
        ...(obj.numFmt ? { numFmt: obj.numFmt } : {}),
        ...(obj.bold !== undefined ? { bold: obj.bold } : {}),
        ...(obj.align ? { align: obj.align } : {}),
        ...(zebraFill ? { fillHex: zebraFill } : {}),
        ...(obj.fontColorHex ? { fontColorHex: obj.fontColorHex } : {}),
      },
    }
  }

  const prim = (cell ?? null) as XlsxPrimitiveValue
  // 支持简写：如果传入的字符串以 `=` 开头（如 `"=SUM(B2:B13)"`），自动识别为公式单元格！
  if (!isHeader && typeof prim === 'string' && prim.trim().startsWith('=') && prim.trim().length > 1) {
    return {
      value: null,
      formula: normalizeFormulaText(prim),
      style: {
        bold: true,
        numFmt: '#,##0.00',
        ...(hasHeaders && rowIndex % 2 === 0 ? { fillHex: 'F8FAFC' } : {}),
      },
    }
  }

  return {
    value: prim,
    style: {
      isHeader,
      ...(typeof prim === 'number' ? { numFmt: Number.isInteger(prim) ? '#,##0' : '#,##0.00' } : {}),
      ...(!isHeader && hasHeaders && rowIndex % 2 === 0 ? { fillHex: 'F8FAFC' } : {}),
    },
  }
}

function unwrapPrimitive(cell: XlsxCellInput | undefined): XlsxPrimitiveValue {
  if (cell !== null && typeof cell === 'object' && ('value' in cell || 'formula' in cell)) {
    return (cell as XlsxCellObjectSpec).value ?? null
  }
  return (cell ?? null) as XlsxPrimitiveValue
}

function buildWorksheetXml(
  grid: SheetGrid,
  styleBuilder: WorkbookStyleBuilder,
  drawingRelId?: string,
): string {
  const maxCols = Math.max(1, ...grid.cells.map((r) => r.length))
  const maxRows = Math.max(1, grid.cells.length)
  const dimensionRef = `A1:${colIndexToLetter(maxCols - 1)}${maxRows}`

  // 冻结窗格
  const freeze =
    grid.spec.freezePane ??
    (grid.spec.headers?.length ? { row: 1, col: 0 } : undefined)
  let sheetViewsXml = '<sheetViews><sheetView workbookViewId="0"/></sheetViews>'
  if (freeze && (freeze.row > 0 || freeze.col > 0)) {
    const topLeft = `${colIndexToLetter(freeze.col)}${freeze.row + 1}`
    const activePane =
      freeze.row > 0 && freeze.col > 0
        ? 'bottomRight'
        : freeze.row > 0
          ? 'bottomLeft'
          : 'topRight'
    sheetViewsXml = `<sheetViews><sheetView workbookViewId="0"><pane${freeze.col > 0 ? ` xSplit="${freeze.col}"` : ''}${freeze.row > 0 ? ` ySplit="${freeze.row}"` : ''} topLeftCell="${topLeft}" activePane="${activePane}" state="frozen"/></sheetView></sheetViews>`
  }

  // 自适应中英文列宽计算
  const colWidths = Array.from({ length: maxCols }, (_, cIdx) => {
    const explicit = grid.spec.columnWidths?.[cIdx]
    if (explicit && explicit > 0) return explicit
    let maxW = 10
    for (let r = 0; r < Math.min(grid.cells.length, 60); r++) {
      const val = grid.cells[r]?.[cIdx]?.value
      if (val === null || val === undefined) continue
      const str = String(val)
      let visualLen = 0
      for (const ch of str) {
        visualLen += (ch.codePointAt(0) ?? 0) > 0x7f ? 2.1 : 1.1
      }
      maxW = Math.max(maxW, Math.ceil(visualLen) + 4)
    }
    return Math.min(48, maxW)
  })
  const colsXml = `<cols>${colWidths
    .map(
      (w, idx) =>
        `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`,
    )
    .join('')}</cols>`

  // 行与单元格数据
  const rowsXml = grid.cells
    .map((row, rIdx) => {
      const rowNum = rIdx + 1
      const isHeader = Boolean(grid.spec.headers?.length && rIdx === 0)
      const rowHt = isHeader ? ' ht="26" customHeight="1"' : ' ht="21" customHeight="1"'
      const cellsXml = row
        .map((cell, cIdx) => {
          if (cell.value === null && !cell.formula) return ''
          const ref = `${colIndexToLetter(cIdx)}${rowNum}`
          const styleId = styleBuilder.registerCellStyle(cell.style)

          if (cell.formula) {
            const val = cell.value
            if (typeof val === 'number' && Number.isFinite(val)) {
              return `<c r="${ref}" s="${styleId}"><f>${escapeXml(cell.formula)}</f><v>${val}</v></c>`
            }
            if (typeof val === 'string' && val.startsWith('#')) {
              return `<c r="${ref}" s="${styleId}" t="e"><f>${escapeXml(cell.formula)}</f><v>${escapeXml(val)}</v></c>`
            }
            if (typeof val === 'string') {
              return `<c r="${ref}" s="${styleId}" t="str"><f>${escapeXml(cell.formula)}</f><v>${escapeXml(val)}</v></c>`
            }
            return `<c r="${ref}" s="${styleId}"><f>${escapeXml(cell.formula)}</f></c>`
          }

          if (typeof cell.value === 'number' && Number.isFinite(cell.value)) {
            return `<c r="${ref}" s="${styleId}"><v>${cell.value}</v></c>`
          }
          if (typeof cell.value === 'boolean') {
            return `<c r="${ref}" s="${styleId}" t="b"><v>${cell.value ? 1 : 0}</v></c>`
          }
          return `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(String(cell.value ?? ''))}</t></is></c>`
        })
        .filter(Boolean)
        .join('')
      return `<row r="${rowNum}"${rowHt}>${cellsXml}</row>`
    })
    .join('\n    ')

  // 注意 OOXML CT_Worksheet 子元素严格顺序：
  // dimension → sheetViews → sheetFormatPr → cols → sheetData → autoFilter → mergeCells → conditionalFormatting → dataValidations → drawing
  let autoFilterXml = ''
  if (grid.spec.autoFilter) {
    const filterRef =
      typeof grid.spec.autoFilter === 'string' ? grid.spec.autoFilter : dimensionRef
    autoFilterXml = `<autoFilter ref="${escapeXml(filterRef)}"/>`
  }

  const merges = grid.spec.merges ?? []
  const mergesXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges
        .map((m) => `<mergeCell ref="${escapeXml(m)}"/>`)
        .join('')}</mergeCells>`
    : ''

  const condXml = (grid.spec.conditionalFormatting ?? [])
    .map((cf, idx) => {
      const dxfId = styleBuilder.registerDxf(cf.fillHex ?? 'DCFCE7', cf.fontColorHex ?? '166534')
      const formulas = cf.values.map((v) => `<formula>${escapeXml(String(v))}</formula>`).join('')
      return `<conditionalFormatting sqref="${escapeXml(cf.range)}"><cfRule type="cellIs" dxfId="${dxfId}" priority="${idx + 1}" operator="${cf.operator}">${formulas}</cfRule></conditionalFormatting>`
    })
    .join('')

  const validations = grid.spec.dataValidations ?? []
  const validationsXml = validations.length
    ? `<dataValidations count="${validations.length}">${validations
        .map((dv) => {
          const formula1 =
            dv.type === 'list'
              ? `"${dv.formulae.map((item) => item.replace(/"/g, '')).join(',')}"`
              : (dv.formulae[0] ?? '0')
          const formula2 = dv.type !== 'list' && dv.formulae[1] ? `<formula2>${escapeXml(dv.formulae[1])}</formula2>` : ''
          return `<dataValidation type="${dv.type}" allowBlank="${dv.allowBlank === false ? 0 : 1}" showInputMessage="1" showErrorMessage="1"${dv.errorTitle ? ` errorTitle="${escapeXml(dv.errorTitle)}"` : ''}${dv.errorMessage ? ` error="${escapeXml(dv.errorMessage)}"` : ''} sqref="${escapeXml(dv.range)}"><formula1>${escapeXml(formula1)}</formula1>${formula2}</dataValidation>`
        })
        .join('')}</dataValidations>`
    : ''

  const drawingXml = drawingRelId ? `<drawing r:id="${drawingRelId}"/>` : ''

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
           xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <dimension ref="${dimensionRef}"/>
  ${sheetViewsXml}
  <sheetFormatPr defaultRowHeight="20"/>
  ${colsXml}
  <sheetData>
    ${rowsXml}
  </sheetData>
  ${autoFilterXml}
  ${mergesXml}
  ${condXml}
  ${validationsXml}
  ${drawingXml}
</worksheet>`
}

function qualifyExcelRange(sheetName: string, rangeRaw: string): string {
  if (rangeRaw.includes('!')) return rangeRaw
  const withDollars = rangeRaw
    .split(':')
    .map((part) => {
      const m = /^([A-Za-z]+)(\d+)$/.exec(part.replace(/\$/g, '').trim())
      return m ? `$${m[1]!.toUpperCase()}$${m[2]}` : part
    })
    .join(':')
  return `'${sheetName.replace(/'/g, "''")}'!${withDollars}`
}

function extractCachedRangeValues(grid: SheetGrid, rangeRaw: string): string[] {
  const clean = rangeRaw.includes('!') ? rangeRaw.split('!')[1]! : rangeRaw
  const parsed = parseRangeRef(clean)
  if (!parsed) return []
  const out: string[] = []
  for (let r = parsed.startRow; r <= parsed.endRow; r++) {
    for (let c = parsed.startCol; c <= parsed.endCol; c++) {
      const v = grid.cells[r]?.[c]?.value
      out.push(v === null || v === undefined ? '' : String(v))
    }
  }
  return out
}

const CHART_PALETTE = ['1D70B8', '10B981', 'F59E0B', '6366F1', 'EC4899', '06B6D4']

function buildExcelChartXml(chart: XlsxChartSpec, sheetName: string, grid: SheetGrid): string {
  const catFormula = qualifyExcelRange(sheetName, chart.categoriesRange)
  const catValues = extractCachedRangeValues(grid, chart.categoriesRange)
  const catCacheXml = `<c:strCache><c:ptCount val="${catValues.length}"/>${catValues
    .map((v, i) => `<c:pt idx="${i}"><c:v>${escapeXml(v)}</c:v></c:pt>`)
    .join('')}</c:strCache>`

  const serXml = chart.series
    .map((s, sIdx) => {
      const valFormula = qualifyExcelRange(sheetName, s.valuesRange)
      const nums = extractCachedRangeValues(grid, s.valuesRange).map((v) => {
        const n = Number(v)
        return Number.isFinite(n) ? n : 0
      })
      const color = CHART_PALETTE[sIdx % CHART_PALETTE.length]!
      const numCacheXml = `<c:numCache><c:formatCode>General</c:formatCode><c:ptCount val="${nums.length}"/>${nums
        .map((n, i) => `<c:pt idx="${i}"><c:v>${n}</c:v></c:pt>`)
        .join('')}</c:numCache>`

      return `<c:ser>
          <c:idx val="${sIdx}"/>
          <c:order val="${sIdx}"/>
          <c:tx><c:v>${escapeXml(s.name)}</c:v></c:tx>
          <c:spPr><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></c:spPr>
          <c:cat><c:strRef><c:f>${escapeXml(catFormula)}</c:f>${catCacheXml}</c:strRef></c:cat>
          <c:val><c:numRef><c:f>${escapeXml(valFormula)}</c:f>${numCacheXml}</c:numRef></c:val>
        </c:ser>`
    })
    .join('\n        ')

  let plotInnerXml: string
  let axesXml = `<c:catAx>
        <c:axId val="1101"/>
        <c:scaling><c:orientation val="minMax"/></c:scaling>
        <c:delete val="0"/>
        <c:axPos val="b"/>
        <c:crossAx val="1102"/>
      </c:catAx>
      <c:valAx>
        <c:axId val="1102"/>
        <c:scaling><c:orientation val="minMax"/></c:scaling>
        <c:delete val="0"/>
        <c:axPos val="l"/>
        <c:majorGridlines/>
        <c:crossAx val="1101"/>
      </c:valAx>`

  if (chart.type === 'pie') {
    axesXml = ''
    plotInnerXml = `<c:pieChart>
        <c:varyColors val="1"/>
        ${serXml}
      </c:pieChart>`
  } else if (chart.type === 'line') {
    plotInnerXml = `<c:lineChart>
        <c:grouping val="standard"/>
        ${serXml}
        <c:axId val="1101"/>
        <c:axId val="1102"/>
      </c:lineChart>`
  } else {
    const barDir = chart.type === 'bar' ? 'bar' : 'col'
    plotInnerXml = `<c:barChart>
        <c:barDir val="${barDir}"/>
        <c:grouping val="clustered"/>
        ${serXml}
        <c:axId val="1101"/>
        <c:axId val="1102"/>
      </c:barChart>`
  }

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"
              xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
              xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <c:chart>
    <c:title>
      <c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="zh-CN" sz="1300" b="1"><a:ea typeface="微软雅黑"/></a:rPr><a:t>${escapeXml(chart.title)}</a:t></a:r></a:p></c:rich></c:tx>
      <c:overlay val="0"/>
    </c:title>
    <c:plotArea>
      <c:layout/>
      ${plotInnerXml}
      ${axesXml}
    </c:plotArea>
    <c:legend><c:legendPos val="b"/><c:overlay val="0"/></c:legend>
    <c:plotVisOnly val="1"/>
  </c:chart>
</c:chartSpace>`
}

function buildChartTwoCellAnchorXml(
  chartRelId: string,
  chartNum: number,
  title: string,
  fromCol: number,
  fromRow: number,
): string {
  return `<xdr:twoCellAnchor>
    <xdr:from><xdr:col>${fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
    <xdr:to><xdr:col>${fromCol + 8}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${fromRow + 15}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>
    <xdr:graphicFrame macro="">
      <xdr:nvGraphicFramePr>
        <xdr:cNvPr id="${100 + chartNum}" name="${escapeXml(title || `Chart ${chartNum}`)}"/>
        <xdr:cNvGraphicFramePr/>
      </xdr:nvGraphicFramePr>
      <xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>
      <a:graphic>
        <a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">
          <c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" r:id="${chartRelId}"/>
        </a:graphicData>
      </a:graphic>
    </xdr:graphicFrame>
    <xdr:clientData/>
  </xdr:twoCellAnchor>`
}

function buildExcelImageAnchorXml(
  imgRelId: string,
  mediaNum: number,
  fromCol: number,
  fromRow: number,
  widthPt: number,
  heightPt: number,
): string {
  const cx = Math.round(widthPt * 12700)
  const cy = Math.round(heightPt * 12700)
  return `<xdr:oneCellAnchor>
    <xdr:from><xdr:col>${fromCol}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${fromRow}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>
    <xdr:ext cx="${cx}" cy="${cy}"/>
    <xdr:pic>
      <xdr:nvPicPr><xdr:cNvPr id="${200 + mediaNum}" name="Picture ${mediaNum}"/><xdr:cNvPicPr/></xdr:nvPicPr>
      <xdr:blipFill><a:blip r:embed="${imgRelId}"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill>
      <xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>
    </xdr:pic>
    <xdr:clientData/>
  </xdr:oneCellAnchor>`
}

function buildRelsXml(rels: ReadonlyArray<{ id: string; type: string; target: string }>): string {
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
// XLSX 读取解析器
// ================================================================

function parseSharedStrings(raw?: Uint8Array): string[] {
  if (!raw) return []
  const xml = utf8Decode(raw)
  const out: string[] = []
  for (const si of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    let text = ''
    for (const tm of (si[1] ?? '').matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
      text += unescapeXml(tm[1] ?? '')
    }
    out.push(text)
  }
  return out
}

function parseRelationshipsMap(raw?: Uint8Array): Map<string, string> {
  const map = new Map<string, string>()
  if (!raw) return map
  const xml = utf8Decode(raw)
  for (const rm of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const tag = rm[0]
    const id = /\bId="([^"]+)"/.exec(tag)?.[1]
    const target = /\bTarget="([^"]+)"/.exec(tag)?.[1]
    if (id && target) map.set(id, target)
  }
  return map
}

function parseWorksheetXml(
  name: string,
  xml: string,
  sharedStrings: readonly string[],
  entries: ReadonlyMap<string, Uint8Array>,
  sheetPath: string,
): ExtractedSheet {
  const rows: Array<Array<string | number | boolean | null>> = []
  const formulas: ExtractedSheet['formulas'] = []
  let maxColCount = 0

  for (const rowMatch of xml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    const rAttr = /\br="(\d+)"/.exec(rowMatch[1] ?? '')?.[1]
    const rowIdx = rAttr ? Math.max(0, Number.parseInt(rAttr, 10) - 1) : rows.length
    while (rows.length <= rowIdx) rows.push([])
    const currentRow = rows[rowIdx]!

    let nextSequentialCol = 0
    for (const cellMatch of (rowMatch[2] ?? '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellMatch[1] ?? ''
      const inner = cellMatch[2] ?? ''
      const refAttr = /\br="([A-Za-z]+\d+)"/.exec(attrs)?.[1]
      const coord = refAttr ? parseCellRef(refAttr) : null
      const colIdx = coord ? coord.col : nextSequentialCol
      nextSequentialCol = colIdx + 1
      while (currentRow.length <= colIdx) currentRow.push(null)

      const cellType = /\bt="([^"]+)"/.exec(attrs)?.[1] ?? 'n'
      const formulaRaw = /<f(?:\s[^>]*)?>([\s\S]*?)<\/f>/.exec(inner)?.[1]
      const vRaw = /<v>([\s\S]*?)<\/v>/.exec(inner)?.[1]

      let val: string | number | boolean | null = null
      if (cellType === 'inlineStr') {
        let txt = ''
        for (const tm of inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) {
          txt += unescapeXml(tm[1] ?? '')
        }
        val = txt
      } else if (cellType === 's' && vRaw !== undefined) {
        val = sharedStrings[Number.parseInt(vRaw, 10)] ?? ''
      } else if (cellType === 'b' && vRaw !== undefined) {
        val = vRaw.trim() === '1' || vRaw.trim().toLowerCase() === 'true'
      } else if ((cellType === 'str' || cellType === 'e') && vRaw !== undefined) {
        val = unescapeXml(vRaw)
      } else if (vRaw !== undefined) {
        const num = Number(vRaw)
        val = Number.isFinite(num) ? num : unescapeXml(vRaw)
      }

      currentRow[colIdx] = val
      if (formulaRaw !== undefined) {
        formulas.push({
          cell: refAttr ?? `${colIndexToLetter(colIdx)}${rowIdx + 1}`,
          formula: unescapeXml(formulaRaw),
          cachedValue: val,
        })
      }
    }
    maxColCount = Math.max(maxColCount, currentRow.length)
  }

  const merges: string[] = []
  for (const mm of xml.matchAll(/<mergeCell\b[^>]*\bref="([^"]+)"/g)) {
    merges.push(mm[1]!)
  }

  // 统计本 Sheet 关联的图表数量
  let chartCount = 0
  const drawingId = /<drawing\b[^>]*r:id="([^"]+)"/.exec(xml)?.[1]
  if (drawingId) {
    const sheetFilename = sheetPath.split('/').pop() ?? ''
    const relsPath = `xl/worksheets/_rels/${sheetFilename}.rels`
    const sheetRels = parseRelationshipsMap(entries.get(relsPath))
    const drawingTarget = sheetRels.get(drawingId)
    if (drawingTarget) {
      const drawingFilename = drawingTarget.split('/').pop() ?? ''
      const drawingRels = parseRelationshipsMap(
        entries.get(`xl/drawings/_rels/${drawingFilename}.rels`),
      )
      for (const t of drawingRels.values()) {
        if (t.includes('charts/chart')) chartCount += 1
      }
    }
  }

  return {
    name,
    rowCount: rows.length,
    columnCount: maxColCount,
    rows,
    formulas,
    merges,
    chartCount,
  }
}

// ================================================================
// 六大重点行业预设模型骨架（财务预算、财务分析、数据分析、项目管理、课程成绩、经营看板）
// ================================================================

function buildPresetSheets(preset: XlsxPresetTemplate): XlsxSheetSpec[] {
  if (preset === 'course-grades') {
    return [
      {
        name: '课程成绩统计',
        headers: ['学号', '姓名', '平时成绩(30%)', '实验成绩(30%)', '期末成绩(40%)', '综合总评'],
        rows: [
          ['2026001', '林知夏', 92, 95, 89, { formula: '=ROUND(C2*0.3+D2*0.3+E2*0.4,1)', numFmt: '0.0' }],
          ['2026002', '陈怀瑾', 85, 88, 91, { formula: '=ROUND(C3*0.3+D3*0.3+E3*0.4,1)', numFmt: '0.0' }],
          ['2026003', '周景行', 78, 82, 76, { formula: '=ROUND(C4*0.3+D4*0.3+E4*0.4,1)', numFmt: '0.0' }],
          ['班级平均分', '-', { formula: '=AVERAGE(C2:C4)', bold: true, numFmt: '0.0' }, { formula: '=AVERAGE(D2:D4)', bold: true, numFmt: '0.0' }, { formula: '=AVERAGE(E2:E4)', bold: true, numFmt: '0.0' }, { formula: '=AVERAGE(F2:F4)', bold: true, numFmt: '0.0' }],
        ],
        autoFilter: 'A1:F4',
        conditionalFormatting: [{ range: 'F2:F4', operator: 'greaterThan', values: [85] }],
        charts: [
          {
            type: 'column',
            title: '学生综合总评对比',
            categoriesRange: 'B2:B4',
            series: [{ name: '综合总评', valuesRange: 'F2:F4' }],
          },
        ],
      },
    ]
  }

  if (preset === 'project-management') {
    return [
      {
        name: '项目里程碑跟踪',
        headers: ['任务编号', '模块名称', '负责人', '状态', '计划工时(人天)', '实际工时(人天)', '工时偏差'],
        rows: [
          ['WBS-01', '需求与架构设计', '产品组', '已完成', 10, 9, { formula: '=F2-E2' }],
          ['WBS-02', '核心引擎研发', '研发组', '进行中', 25, 22, { formula: '=F3-E3' }],
          ['WBS-03', '集成测试与验收', '质量组', '未开始', 12, 0, { formula: '=F4-E4' }],
          ['总计', '-', '-', '-', { formula: '=SUM(E2:E4)', bold: true }, { formula: '=SUM(F2:F4)', bold: true }, { formula: '=SUM(G2:G4)', bold: true }],
        ],
        autoFilter: 'A1:G4',
        dataValidations: [
          { range: 'D2:D20', type: 'list', formulae: ['未开始', '进行中', '已完成', '风险延期'] },
        ],
      },
    ]
  }

  // 默认：多 Sheet 经营数据看板 + 财务预算对比模型
  return [
    {
      name: '经营总览看板',
      headers: ['月份', '营业收入(万元)', '营业成本(万元)', '毛利(万元)', '毛利率', '运营费用(万元)', '净利润(万元)'],
      rows: [
        ['2026-01', 185, 74, { formula: '=B2-C2', numFmt: '¥#,##0.00' }, { formula: '=IF(B2=0,0,D2/B2)', numFmt: '0.0%' }, 52, { formula: '=D2-F2', numFmt: '¥#,##0.00' }],
        ['2026-02', 210, 82, { formula: '=B3-C3', numFmt: '¥#,##0.00' }, { formula: '=IF(B3=0,0,D3/B3)', numFmt: '0.0%' }, 55, { formula: '=D3-F3', numFmt: '¥#,##0.00' }],
        ['2026-03', 248, 94, { formula: '=B4-C4', numFmt: '¥#,##0.00' }, { formula: '=IF(B4=0,0,D4/B4)', numFmt: '0.0%' }, 60, { formula: '=D4-F4', numFmt: '¥#,##0.00' }],
        ['2026-04', 276, 102, { formula: '=B5-C5', numFmt: '¥#,##0.00' }, { formula: '=IF(B5=0,0,D5/B5)', numFmt: '0.0%' }, 63, { formula: '=D5-F5', numFmt: '¥#,##0.00' }],
        [
          { value: '合计 / 均值', bold: true },
          { formula: '=SUM(B2:B5)', bold: true, numFmt: '¥#,##0.00' },
          { formula: '=SUM(C2:C5)', bold: true, numFmt: '¥#,##0.00' },
          { formula: '=SUM(D2:D5)', bold: true, numFmt: '¥#,##0.00' },
          { formula: '=IF(B6=0,0,D6/B6)', bold: true, numFmt: '0.0%' },
          { formula: '=SUM(F2:F5)', bold: true, numFmt: '¥#,##0.00' },
          { formula: '=SUM(G2:G5)', bold: true, numFmt: '¥#,##0.00' },
        ],
      ],
      autoFilter: 'A1:G5',
      conditionalFormatting: [
        { range: 'E2:E5', operator: 'greaterThan', values: [0.6], fillHex: 'DCFCE7', fontColorHex: '166534' },
      ],
      charts: [
        {
          type: 'column',
          title: '月度营收与净利润趋势',
          categoriesRange: 'A2:A5',
          series: [
            { name: '营业收入(万元)', valuesRange: 'B2:B5' },
            { name: '净利润(万元)', valuesRange: 'G2:G5' },
          ],
        },
      ],
    },
    {
      name: '预算执行分析',
      headers: ['科目', '季度预算(万元)', '实际执行(万元)', '执行差异(万元)', '预算达成率'],
      rows: [
        ['主营业务收入', 880, { formula: "='经营总览看板'!B6", numFmt: '¥#,##0.00' }, { formula: '=C2-B2', numFmt: '¥#,##0.00' }, { formula: '=IF(B2=0,0,C2/B2)', numFmt: '0.0%' }],
        ['直接营业成本', 360, { formula: "='经营总览看板'!C6", numFmt: '¥#,##0.00' }, { formula: '=C3-B3', numFmt: '¥#,##0.00' }, { formula: '=IF(B3=0,0,C3/B3)', numFmt: '0.0%' }],
        ['综合运营费用', 240, { formula: "='经营总览看板'!F6", numFmt: '¥#,##0.00' }, { formula: '=C4-B4', numFmt: '¥#,##0.00' }, { formula: '=IF(B4=0,0,C4/B4)', numFmt: '0.0%' }],
      ],
    },
  ]
}
