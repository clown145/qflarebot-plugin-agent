/**
 * Xiaoman Artifact Engine V1.0 — 文件安全边界与合规校验 (`ArtifactSecurity`)
 *
 * 严格落实任务书第八节安全红线：
 * 1. 所有存储键与操作绑定 `userId`，清洗一切路径穿越字符（`..`、`/`、`\`、控制字符）。
 * 2. 上传文件执行「扩展名 + MIME + 文件头魔数（Magic Bytes）」三合一联合检查。
 * 3. 防御恶意 OOXML 内容（拦截 XXE `<!DOCTYPE` / `<!ENTITY`、VBA 宏 `vbaProject.bin`、外部 `file://` 或内网 SSRF 关系链接）。
 * 4. 严格限制单文件体积上限（默认生成/上传上限 20 MB，QQ 直发上限 15 MB）。
 */
import { validateFetchUrl } from '../tools/http/url-safety.js'
import { ARTIFACT_FORMATS, ARTIFACT_MIME_TYPES, type ArtifactFormat, type ReadableSourceFormat } from './types.js'

/** 默认允许处理的最大文件原始字节数（20 MB，保护 Worker 128 MB 内存边界） */
export const DEFAULT_MAX_ARTIFACT_BYTES = 20 * 1024 * 1024

/** QQ 官方平台机器人 V2 富媒体 Base64 直传安全原始体积上限（15 MB） */
export const DEFAULT_QQ_MAX_FILE_BYTES = 15 * 1024 * 1024

/** 正式交付文件统一保留周期：7 天（自文件创建时间 `created_at` 起算） */
export const FORMAL_ARTIFACT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

/** 临时文件及转换中间文件统一保留周期：24 小时 */
export const TEMP_ARTIFACT_RETENTION_MS = 24 * 60 * 60 * 1000

const WINDOWS_RESERVED_NAMES = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

/**
 * 清洗用户或模型传入的文件名，防路径穿越并强制对齐目标格式扩展名。
 */
export function sanitizeArtifactFilename(rawFilename: string | undefined, format: ArtifactFormat): string {
  const ext = `.${format}`
  const cleaned = (rawFilename ?? '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[\\/]+/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/[<>:"|?*]+/g, '_')
    .trim()

  let stem = cleaned
  if (stem.toLowerCase().endsWith(ext)) {
    stem = stem.slice(0, -ext.length).trim()
  } else {
    // 剥离其他尾随文档扩展名，避免生成 `报告.pdf.docx`
    stem = stem.replace(/\.(?:docx|pdf|pptx|xlsx|doc|ppt|xls)$/i, '').trim()
  }

  stem = stem.replace(/^[._\s]+|[._\s]+$/g, '')
  if (!stem || WINDOWS_RESERVED_NAMES.test(stem)) {
    stem = `xiaoman_${format}_document`
  }
  if (stem.length > 96) {
    stem = stem.slice(0, 96).trim()
  }
  return `${stem}${ext}`
}

/** 清洗路径段标识符（用于拼装 R2 Key，严禁斜杠与 `..`） */
export function sanitizeStorageSegment(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes('\0')) {
    throw new Error(`非法的 ${label} 标识符（检测到路径穿越风险）`)
  }
  const safe = trimmed.replace(/[^a-zA-Z0-9._:@-]/g, '_')
  if (!safe || safe === '.' || safe === '..') {
    throw new Error(`非法的 ${label} 标识符`)
  }
  return safe.slice(0, 128)
}

/** 生成按用户严格隔离的私有 R2 对象键 */
export function buildArtifactR2Key(input: {
  userId: string
  artifactId: string
  version: number
  filename: string
  format: ArtifactFormat
}): string {
  const safeUser = sanitizeStorageSegment(input.userId, 'userId')
  const safeArtifact = sanitizeStorageSegment(input.artifactId, 'artifactId')
  const ver = Math.max(1, Math.trunc(input.version))
  const safeFile = sanitizeArtifactFilename(input.filename, input.format)
  return `artifacts/${safeUser}/${safeArtifact}/v${ver}/${safeFile}`
}

/** 生成按用户隔离的预览资源 R2 键 */
export function buildPreviewR2Key(input: {
  userId: string
  artifactId: string
  version: number
  page: number
}): string {
  const safeUser = sanitizeStorageSegment(input.userId, 'userId')
  const safeArtifact = sanitizeStorageSegment(input.artifactId, 'artifactId')
  return `previews/${safeUser}/${safeArtifact}/v${Math.max(1, Math.trunc(input.version))}/page-${Math.max(1, Math.trunc(input.page))}.png`
}

/** 生成临时文件或转换中间文件 R2 键（保留 24 小时后自动清理） */
export function buildTempR2Key(
  userId: string,
  tempId: string,
  kind: 'temp' | 'intermediate' = 'temp',
): string {
  const safeUser = sanitizeStorageSegment(userId, 'userId')
  const safeTemp = sanitizeStorageSegment(tempId, 'tempId')
  return `${kind}/${safeUser}/${safeTemp}`
}

export function isArtifactFormat(value: unknown): value is ArtifactFormat {
  return typeof value === 'string' && (ARTIFACT_FORMATS as readonly string[]).includes(value)
}

export function mimeTypeForFormat(format: ArtifactFormat): string {
  return ARTIFACT_MIME_TYPES[format]
}

/**
 * 上传/外部文件三合一安全校验：扩展名 + MIME + 文件头魔数（Magic Bytes）+ 大小限制。
 */
export function inspectUploadedFileSecurity(input: {
  bytes: Uint8Array
  filename?: string
  declaredMimeType?: string
  expectedFormat?: ReadableSourceFormat
  maxBytes?: number
}): {
  ok: boolean
  detectedFormat?: ReadableSourceFormat
  reason?: string
} {
  const maxBytes = input.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES
  if (input.bytes.byteLength === 0) {
    return { ok: false, reason: '文件内容为空（0 字节）' }
  }
  if (input.bytes.byteLength > maxBytes) {
    return {
      ok: false,
      reason: `文件大小（${input.bytes.byteLength} 字节）超过安全上限（${maxBytes} 字节）`,
    }
  }

  const ext = extractLowerExtension(input.filename)
  const mime = input.declaredMimeType?.split(';')[0]?.trim().toLowerCase() ?? ''
  const isZipMagic =
    input.bytes.byteLength >= 4 &&
    input.bytes[0] === 0x50 &&
    input.bytes[1] === 0x4b &&
    (input.bytes[2] === 0x03 || input.bytes[2] === 0x05) &&
    (input.bytes[3] === 0x04 || input.bytes[3] === 0x06)

  const isPdfMagic =
    input.bytes.byteLength >= 5 &&
    input.bytes[0] === 0x25 && // %
    input.bytes[1] === 0x50 && // P
    input.bytes[2] === 0x44 && // D
    input.bytes[3] === 0x46 && // F
    input.bytes[4] === 0x2d // -

  // 推断目标格式
  let format: ReadableSourceFormat | undefined = input.expectedFormat
  if (!format) {
    if (ext === 'docx' || mime.includes('wordprocessingml')) format = 'docx'
    else if (ext === 'pptx' || mime.includes('presentationml')) format = 'pptx'
    else if (ext === 'xlsx' || mime.includes('spreadsheetml')) format = 'xlsx'
    else if (ext === 'pdf' || mime === 'application/pdf') format = 'pdf'
    else if (ext === 'md' || ext === 'markdown') format = 'md'
    else if (ext === 'csv' || mime === 'text/csv') format = 'csv'
    else if (ext === 'json' || mime === 'application/json') format = 'json'
    else if (ext === 'txt' || mime.startsWith('text/')) format = 'txt'
    else if (isPdfMagic) format = 'pdf'
  }

  if (!format) {
    return {
      ok: false,
      reason: '无法识别文件格式，仅支持 docx、pdf、pptx、xlsx 及纯文本参考资料（txt/md/csv/json）',
    }
  }

  // 1. OOXML 三种格式必须具备 ZIP 魔数，且 MIME / 扩展名不得互相矛盾
  if (format === 'docx' || format === 'pptx' || format === 'xlsx') {
    if (!isZipMagic) {
      return {
        ok: false,
        reason: `文件头魔数校验失败：声称为 ${format.toUpperCase()} 但并非合法的 OOXML ZIP 容器`,
      }
    }
    if (ext && ext !== format) {
      return {
        ok: false,
        reason: `文件扩展名 (.${ext}) 与目标格式 (${format}) 不匹配`,
      }
    }
    if (
      mime &&
      mime !== 'application/octet-stream' &&
      mime !== 'application/zip' &&
      mime !== 'application/x-zip-compressed' &&
      mime !== ARTIFACT_MIME_TYPES[format]
    ) {
      return {
        ok: false,
        reason: `文件 MIME 类型 (${mime}) 与 ${format.toUpperCase()} 不一致`,
      }
    }
    return { ok: true, detectedFormat: format }
  }

  // 2. PDF 必须具备 `%PDF-` 文件头且扩展名/MIME 一致
  if (format === 'pdf') {
    if (!isPdfMagic) {
      return {
        ok: false,
        reason: '文件头魔数校验失败：缺少合法的 %PDF- 标识',
      }
    }
    if (ext && ext !== 'pdf') {
      return {
        ok: false,
        reason: `文件扩展名 (.${ext}) 与 PDF 格式不匹配`,
      }
    }
    if (mime && mime !== 'application/pdf' && mime !== 'application/octet-stream') {
      return {
        ok: false,
        reason: `文件 MIME 类型 (${mime}) 与 PDF 不一致`,
      }
    }
    return { ok: true, detectedFormat: 'pdf' }
  }

  // 3. 文本参考资料（禁止夹带二进制 NUL 字节伪装文本）
  const sampleLen = Math.min(input.bytes.byteLength, 4096)
  for (let i = 0; i < sampleLen; i++) {
    if (input.bytes[i] === 0x00) {
      return {
        ok: false,
        reason: '文本资料包含非法二进制空字节，已拒绝解析',
      }
    }
  }
  return { ok: true, detectedFormat: format }
}

/**
 * 扫描解压后的 OOXML 包条目与 XML 内容，拦截恶意构造：
 * - 拒绝含 VBA 宏工程（`vbaProject.bin`）或嵌入 OLE 可执行对象的文档
 * - 拒绝 XML `<!DOCTYPE` / `<!ENTITY`（防御 XXE 与 Billion Laughs 实体膨胀攻击）
 * - 拒绝指向本地 `file://`、UNC 路径或内网 SSRF 地址的外部 Relationship 注入（防远程模板注入攻击）
 */
export function inspectOoxmlEntriesSecurity(entries: ReadonlyMap<string, Uint8Array>): {
  ok: boolean
  reason?: string
} {
  const decoder = new TextDecoder('utf-8')

  for (const [entryPath, data] of entries) {
    const lower = entryPath.toLowerCase()
    if (
      lower.endsWith('vbaproject.bin') ||
      lower.includes('/embeddings/') && lower.endsWith('.exe') ||
      lower.endsWith('.bin') && lower.includes('activex')
    ) {
      return {
        ok: false,
        reason: `检测到潜在高危宏或可执行嵌入组件（${entryPath}），已拒绝加载`,
      }
    }

    if (lower.endsWith('.xml') || lower.endsWith('.rels')) {
      const xml = decoder.decode(data)
      if (/<!DOCTYPE\b|<!ENTITY\b/i.test(xml)) {
        return {
          ok: false,
          reason: `OOXML 条目 ${entryPath} 含有禁止的 DOCTYPE/ENTITY 声明（疑似 XXE / 实体膨胀攻击）`,
        }
      }

      if (lower.endsWith('.rels')) {
        const externalTargets = xml.matchAll(
          /<Relationship\b[^>]*\bTargetMode\s*=\s*["']External["'][^>]*>/gi,
        )
        for (const relMatch of externalTargets) {
          const tag = relMatch[0]
          const typeAttr = /\bType\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? ''
          const targetAttr = /\bTarget\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1] ?? ''

          // 严禁外部模板/子文档/框架远程拉取（CVE-2017-0199 / Follina 类远程模板注入）
          if (/attachedTemplate|subDocument|frame|oleObject|externalLinkPath/i.test(typeAttr)) {
            return {
              ok: false,
              reason: `检测到高危外部模板或远程对象引用（${entryPath}: ${typeAttr}）`,
            }
          }

          if (/^(?:file|smb|javascript|vbscript|data):/i.test(targetAttr.trim()) || targetAttr.trim().startsWith('\\\\')) {
            return {
              ok: false,
              reason: `检测到非法外部协议链接（${entryPath}: ${targetAttr}）`,
            }
          }

          if (/^https?:\/\//i.test(targetAttr.trim())) {
            const ssrf = validateFetchUrl(targetAttr.trim())
            if (ssrf) {
              return {
                ok: false,
                reason: `检测到指向内网/受限地址的外部关系链接（${entryPath}: ${ssrf}）`,
              }
            }
          }
        }
      }
    }
  }

  return { ok: true }
}

function extractLowerExtension(filename?: string): string {
  if (!filename) return ''
  const clean = filename.trim()
  const dot = clean.lastIndexOf('.')
  if (dot <= 0 || dot === clean.length - 1) return ''
  return clean.slice(dot + 1).toLowerCase()
}
