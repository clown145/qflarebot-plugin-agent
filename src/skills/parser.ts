/**
 * Xiaoman Skills Engine V1.0 — Agent Skills 开放规范解析器 (`SkillParser`)
 *
 * 兼容 https://github.com/agentskills/agentskills：
 * - 解析 `SKILL.md` 的 YAML Frontmatter（标量、行内数组 `[a, b]`、多行列表 `- item` 及 `metadata:` 子块）
 * - 校验字节体积、必填字段、权限列表归一化（默认最小权限 `['read']`）
 * - 校验并归一化第三层资源路径（`references/`、`scripts/`、`assets/`、`templates/`），严防路径穿越
 * - 提取正文中引用的附属资源路径以便发现与按需加载
 */
import { assertSkillId } from './frontmatter.js'
import { MAX_SKILL_BYTES } from './store.js'
import {
  SKILL_PERMISSIONS,
  SKILL_RESOURCE_KINDS,
  type AgentSkillFrontmatter,
  type ArtifactFormatHint,
  type SkillCategory,
  type SkillPermission,
  type SkillResourceKind,
} from './types.js'

const VALID_FORMATS = new Set<ArtifactFormatHint>(['docx', 'pdf', 'pptx', 'xlsx'])
const VALID_CATEGORIES = new Set<SkillCategory>(['format', 'domain', 'orchestrator', 'general'])
const VALID_PERMISSIONS = new Set<SkillPermission>(SKILL_PERMISSIONS)
const VALID_RESOURCE_KINDS = new Set<SkillResourceKind>(SKILL_RESOURCE_KINDS)

export interface ParsedAgentSkill {
  id: string
  frontmatter: AgentSkillFrontmatter
  instructions: string
  referencedResources: string[]
  byteSize: number
}

/**
 * 校验并规范化第三层资源路径：
 * - 必须以 `references/`、`scripts/`、`assets/` 或 `templates/` 开头
 * - 禁止空字节、反斜杠越界、绝对路径、`..` 父级穿越与双斜杠
 */
export function normalizeSkillResourcePath(rawPath: string): {
  path: string
  kind: SkillResourceKind
  mimeType: string
} {
  const trimmed = rawPath.trim().replace(/\\/g, '/')
  if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
    throw new Error(`非法的技能资源路径（禁止绝对路径或空路径）：${JSON.stringify(rawPath)}`)
  }
  const segments = trimmed.split('/')
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new Error(`非法的技能资源路径（禁止 .. 或空路径段）：${JSON.stringify(rawPath)}`)
  }
  if (segments.length < 2) {
    throw new Error(
      `技能资源必须位于 references/、scripts/、assets/ 或 templates/ 子目录下：${JSON.stringify(rawPath)}`,
    )
  }
  const kindCandidate = segments[0] as SkillResourceKind
  if (!VALID_RESOURCE_KINDS.has(kindCandidate)) {
    throw new Error(
      `不支持的技能资源目录 "${segments[0]}"（仅允许 ${SKILL_RESOURCE_KINDS.join(' / ')}）`,
    )
  }
  const normalizedPath = segments.join('/')
  return {
    path: normalizedPath,
    kind: kindCandidate,
    mimeType: inferResourceMimeType(normalizedPath),
  }
}

function inferResourceMimeType(path: string): string {
  const lower = path.toLowerCase()
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown'
  if (lower.endsWith('.json')) return 'application/json'
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) return 'application/yaml'
  if (lower.endsWith('.csv')) return 'text/csv'
  if (lower.endsWith('.svg')) return 'image/svg+xml'
  return 'text/plain'
}

/**
 * 解析完整 Agent Skills `SKILL.md` 文本。
 */
export function parseAgentSkillMarkdown(id: string, content: string): ParsedAgentSkill {
  const normalizedId = id.trim()
  assertSkillId(normalizedId)

  if (!content.trim()) {
    throw new Error(`技能 ${normalizedId} 的 SKILL.md 不能为空`)
  }

  const byteSize = new TextEncoder().encode(content).byteLength
  if (byteSize > MAX_SKILL_BYTES) {
    throw new Error(
      `技能 ${normalizedId} 的 SKILL.md 体积（${byteSize} 字节）超过上限 ${MAX_SKILL_BYTES} 字节，请将参考细则拆分至 references/ 目录按需加载`,
    )
  }

  const text = content.replace(/\r\n/g, '\n')
  if (!text.startsWith('---\n')) {
    throw new Error(`技能 ${normalizedId} 的 SKILL.md 缺少 YAML Frontmatter（需以 --- 开头）`)
  }
  const end = text.indexOf('\n---', 4)
  if (end === -1) {
    throw new Error(`技能 ${normalizedId} 的 YAML Frontmatter 未闭合（缺少结束 ---）`)
  }

  const rawYaml = text.slice(4, end)
  const bodyStart = text.indexOf('\n', end + 4)
  const instructions = text.slice(bodyStart === -1 ? end + 4 : bodyStart + 1).trim()
  if (!instructions) {
    throw new Error(`技能 ${normalizedId} 的 SKILL.md 缺少指令正文`)
  }

  const rawMap = parseAgentSkillYaml(rawYaml)
  const description = readNonEmptyString(rawMap['description'])
  if (!description) {
    throw new Error(`技能 ${normalizedId} 的 Frontmatter 必须包含非空 description`)
  }

  const name = readNonEmptyString(rawMap['name']) ?? normalizedId
  const version = readNonEmptyString(rawMap['version']) ?? '1.0.0'
  const license = readNonEmptyString(rawMap['license'])
  const author = readNonEmptyString(rawMap['author'])
  const compatibility = readNonEmptyString(rawMap['compatibility'])
  const logicalPath = readNonEmptyString(rawMap['logical_path'] ?? rawMap['logicalPath'])

  const rawCategory = readNonEmptyString(rawMap['category']) as SkillCategory | undefined
  const category: SkillCategory =
    rawCategory && VALID_CATEGORIES.has(rawCategory) ? rawCategory : 'general'

  const scenarios = readStringArray(rawMap['scenarios'])
  const triggers = readStringArray(rawMap['triggers'])
  const tags = readStringArray(rawMap['tags'])

  const formats = readStringArray(rawMap['formats']).filter((f): f is ArtifactFormatHint =>
    VALID_FORMATS.has(f.toLowerCase() as ArtifactFormatHint),
  ).map((f) => f.toLowerCase() as ArtifactFormatHint)

  const rawPerms = readStringArray(rawMap['permissions'] ?? rawMap['allowed-tools-permissions'])
  const permissions: SkillPermission[] = []
  for (const p of rawPerms) {
    const lower = p.toLowerCase() as SkillPermission
    if (VALID_PERMISSIONS.has(lower) && !permissions.includes(lower)) {
      permissions.push(lower)
    }
  }
  // 默认遵循最小权限原则：未显式声明任何权限时仅授予 Read
  if (!permissions.includes('read')) {
    permissions.unshift('read')
  }

  const frontmatter: AgentSkillFrontmatter = {
    name,
    description,
    version,
    ...(license ? { license } : {}),
    ...(author ? { author } : {}),
    ...(compatibility ? { compatibility } : {}),
    ...(logicalPath ? { logicalPath } : {}),
    category,
    scenarios,
    triggers,
    formats,
    permissions,
    tags,
  }

  return {
    id: normalizedId,
    frontmatter,
    instructions,
    referencedResources: extractReferencedResources(instructions),
    byteSize,
  }
}

/**
 * 序列化结构化字段与正文为标准 Agent Skills `SKILL.md`。
 */
export function serializeAgentSkillMarkdown(input: {
  frontmatter: AgentSkillFrontmatter
  instructions: string
}): string {
  const fm = input.frontmatter
  const lines: string[] = [
    '---',
    `name: ${JSON.stringify(fm.name)}`,
    `description: ${JSON.stringify(fm.description)}`,
  ]
  if (fm.version) lines.push(`version: ${JSON.stringify(fm.version)}`)
  if (fm.license) lines.push(`license: ${JSON.stringify(fm.license)}`)
  if (fm.author) lines.push(`author: ${JSON.stringify(fm.author)}`)
  if (fm.category) lines.push(`category: ${JSON.stringify(fm.category)}`)
  if (fm.logicalPath) lines.push(`logical_path: ${JSON.stringify(fm.logicalPath)}`)
  if (fm.formats?.length) lines.push(`formats: [${fm.formats.map((v) => JSON.stringify(v)).join(', ')}]`)
  if (fm.permissions?.length) {
    lines.push(`permissions: [${fm.permissions.map((v) => JSON.stringify(v)).join(', ')}]`)
  }
  if (fm.scenarios?.length) {
    lines.push(`scenarios: [${fm.scenarios.map((v) => JSON.stringify(v)).join(', ')}]`)
  }
  if (fm.triggers?.length) {
    lines.push(`triggers: [${fm.triggers.map((v) => JSON.stringify(v)).join(', ')}]`)
  }
  if (fm.tags?.length) {
    lines.push(`tags: [${fm.tags.map((v) => JSON.stringify(v)).join(', ')}]`)
  }
  lines.push('---', '', input.instructions.trim())
  return lines.join('\n')
}

/**
 * 轻量零外部依赖 YAML Frontmatter 解析器：
 * 支持单行键值、行内数组 `[a, b]`、缩进列表 `- item` 以及 `metadata:` 二级键值提升。
 */
function parseAgentSkillYaml(raw: string): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  const lines = raw.split('\n')
  let activeListKey: string | null = null
  let inMetadataBlock = false

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue

    const indent = line.length - line.trimStart().length

    // 多行列表项：  - value
    if (activeListKey && trimmed.startsWith('- ')) {
      const itemText = trimmed.slice(2).trim()
      if (itemText) {
        const arr = (result[activeListKey] as unknown[]) ?? []
        arr.push(parseScalar(itemText))
        result[activeListKey] = arr
      }
      continue
    }

    if (indent === 0) {
      inMetadataBlock = false
      activeListKey = null
    }

    const colonIdx = trimmed.indexOf(':')
    if (colonIdx === -1) continue

    const key = trimmed.slice(0, colonIdx).trim()
    const rest = trimmed.slice(colonIdx + 1).trim()
    if (!key) continue

    if (indent === 0 && key === 'metadata' && !rest) {
      inMetadataBlock = true
      activeListKey = null
      continue
    }

    if (inMetadataBlock && indent > 0) {
      if (!rest) {
        activeListKey = key
        result[key] ??= []
      } else {
        activeListKey = null
        result[key] = parseValue(rest)
      }
      continue
    }

    if (!rest) {
      activeListKey = key
      result[key] = []
      continue
    }

    activeListKey = null
    result[key] = parseValue(rest)
  }

  return result
}

function parseValue(raw: string): unknown {
  if (raw.startsWith('[') && raw.endsWith(']')) {
    const inner = raw.slice(1, -1).trim()
    if (!inner) return []
    return splitInlineArray(inner).map((part) => parseScalar(part.trim()))
  }
  return parseScalar(raw)
}

function splitInlineArray(inner: string): string[] {
  const out: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false

  for (const ch of inner) {
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote === '"') {
      current += ch
      escaped = true
      continue
    }
    if ((ch === '"' || ch === "'") && !quote) {
      quote = ch
      current += ch
      continue
    }
    if (ch === quote) {
      quote = null
      current += ch
      continue
    }
    if (ch === ',' && !quote) {
      if (current.trim()) out.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  if (current.trim()) out.push(current.trim())
  return out
}

function parseScalar(raw: string): unknown {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      const parsed = JSON.parse(raw)
      return typeof parsed === 'string' ? parsed : raw.slice(1, -1)
    } catch {
      return raw.slice(1, -1)
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1)
  }
  if (raw === 'true') return true
  if (raw === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Number(raw)
  return raw
}

function readNonEmptyString(val: unknown): string | undefined {
  if (typeof val === 'string' && val.trim()) return val.trim()
  return undefined
}

function readStringArray(val: unknown): string[] {
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === 'string' ? item.trim() : String(item ?? '').trim()))
      .filter(Boolean)
  }
  if (typeof val === 'string' && val.trim()) {
    return val
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return []
}

function extractReferencedResources(markdown: string): string[] {
  const matches = markdown.matchAll(
    /\b((?:references|scripts|assets|templates)\/[A-Za-z0-9._/-]+)\b/g,
  )
  const seen = new Set<string>()
  for (const match of matches) {
    const candidate = match[1]?.replace(/[.,;:)`]+$/, '') ?? ''
    if (!candidate) continue
    try {
      const normalized = normalizeSkillResourcePath(candidate)
      seen.add(normalized.path)
    } catch {
      // 忽略正文中非法的示例路径
    }
  }
  return [...seen].sort()
}
