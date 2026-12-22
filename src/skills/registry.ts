/**
 * Xiaoman Skills Engine V1.0 — 技能注册中心 (`SkillRegistry`)
 *
 * 融合两类数据源而零重复建设：
 * 1. **内置专业技能包**（`BUILTIN_SKILL_PACKAGES`，进程内零 D1 写冷启动，开箱即用）；
 * 2. **D1 持久化技能**（兼容原有 `{skills}` 表 + 扩展表 `{skill_meta}` 与 `{skill_resources}`）：
 *    - 管理员在现有面板「技能」页保存的自定义技能或对内置技能的覆盖，自动优先生效；
 *    - 外部导入的技能包在入库前强制经过 `auditSkillPackage`（来源、许可证、依赖与安全审查）。
 */
import type { PluginDB } from '@qqbot/sdk'
import { assertSkillId } from './frontmatter.js'
import { BUILTIN_SKILL_PACKAGES } from './builtin.js'
import { normalizeSkillResourcePath, parseAgentSkillMarkdown } from './parser.js'
import { auditSkillPackage, authorizeSkillPermission } from './permission.js'
import type {
  ArtifactFormatHint,
  SkillActor,
  SkillCategory,
  SkillDiscoveryMetadata,
  SkillDocument,
  SkillPackageInput,
  SkillPermission,
  SkillResource,
  SkillResourceDescriptor,
  SkillResourceKind,
  SkillSourceKind,
} from './types.js'

interface CompiledBuiltinSkill {
  metadata: SkillDiscoveryMetadata
  instructions: string
  resources: Map<string, SkillResource>
}

interface D1SkillRow {
  id: string
  name: string
  description: string
  body: string
  updated_at: number
}

interface D1SkillMetaRow {
  id: string
  logical_path: string
  category: string
  scenarios_json: string
  triggers_json: string
  formats_json: string
  permissions_json: string
  tags_json: string
  source_kind: string
  source_uri: string | null
  license: string | null
  version: string
  author: string | null
  enabled: number
  audit_status: string
  audit_notes: string | null
  updated_at: number
}

interface D1SkillResourceRow {
  skill_id: string
  path: string
  kind: string
  mime_type: string
  content: string
  byte_size: number
  updated_at: number
}

let cachedBuiltins: Map<string, CompiledBuiltinSkill> | null = null

function getCompiledBuiltins(): Map<string, CompiledBuiltinSkill> {
  if (cachedBuiltins) return cachedBuiltins
  const map = new Map<string, CompiledBuiltinSkill>()
  const encoder = new TextEncoder()
  for (const pkg of BUILTIN_SKILL_PACKAGES) {
    const parsed = parseAgentSkillMarkdown(pkg.id, pkg.skillMarkdown)
    const resources = new Map<string, SkillResource>()
    for (const rawRes of pkg.resources ?? []) {
      const norm = normalizeSkillResourcePath(rawRes.path)
      resources.set(norm.path, {
        skillId: parsed.id,
        path: norm.path,
        kind: norm.kind,
        mimeType: rawRes.mimeType ?? norm.mimeType,
        byteSize: encoder.encode(rawRes.content).byteLength,
        content: rawRes.content,
        updatedAt: 0,
      })
    }
    const resourcePaths = [...resources.keys()].sort()
    const fm = parsed.frontmatter
    const metadata: SkillDiscoveryMetadata = {
      id: parsed.id,
      name: fm.name,
      description: fm.description,
      logicalPath: pkg.logicalPath ?? fm.logicalPath ?? `skills/${parsed.id}/SKILL.md`,
      category: fm.category ?? 'general',
      scenarios: fm.scenarios ?? [],
      triggers: fm.triggers ?? [],
      formats: fm.formats ?? [],
      permissions: fm.permissions ?? ['read'],
      tags: fm.tags ?? [],
      sourceKind: 'builtin',
      ...(fm.license ? { license: fm.license } : {}),
      version: fm.version ?? '1.0.0',
      ...(fm.author ? { author: fm.author } : {}),
      enabled: true,
      hasResources: resourcePaths.length > 0,
      ...(resourcePaths.length ? { resourcePaths } : {}),
      updatedAt: 0,
    }
    map.set(parsed.id, {
      metadata,
      instructions: parsed.instructions,
      resources,
    })
  }
  cachedBuiltins = map
  return map
}

function hasQueryableDb(db: PluginDB | undefined): db is PluginDB {
  if (!db || typeof db !== 'object') return false
  const candidate = db as unknown as Record<string, unknown>
  return (
    typeof candidate['all'] === 'function' &&
    typeof candidate['first'] === 'function' &&
    typeof candidate['run'] === 'function'
  )
}

function safeJsonArray<T extends string>(raw: string | null | undefined, fallback: T[] = []): T[] {
  if (!raw) return fallback
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return fallback
    return parsed.filter((v): v is T => typeof v === 'string' && v.trim().length > 0)
  } catch {
    return fallback
  }
}

export interface SkillRegistryOptions {
  db?: PluginDB
  /** 是否包含内置技能（默认 true） */
  includeBuiltins?: boolean
}

export class SkillRegistry {
  private readonly db: PluginDB | undefined
  private readonly includeBuiltins: boolean

  constructor(options: SkillRegistryOptions = {}) {
    this.db = hasQueryableDb(options.db) ? options.db : undefined
    this.includeBuiltins = options.includeBuiltins ?? true
  }

  /**
   * 第一层（Layer 1）：发现全部技能的轻量 Metadata。
   * **绝不查询 `{skills}.body` 或 `{skill_resources}.content` 大字段**，严格遵守渐进披露规范。
   */
  async listMetadata(options: { includeDisabled?: boolean } = {}): Promise<SkillDiscoveryMetadata[]> {
    const includeDisabled = options.includeDisabled ?? false
    const byId = new Map<string, SkillDiscoveryMetadata>()

    if (this.includeBuiltins) {
      for (const [id, builtin] of getCompiledBuiltins()) {
        byId.set(id, { ...builtin.metadata })
      }
    }

    if (this.db) {
      const [skillRows, metaRows, resourceRows] = await Promise.all([
        this.db
          .all<Pick<D1SkillRow, 'id' | 'name' | 'description' | 'updated_at'>>(
            `SELECT id, name, description, updated_at FROM {skills} ORDER BY id ASC LIMIT 200`,
          )
          .catch(() => []),
        this.db
          .all<D1SkillMetaRow>(`SELECT * FROM {skill_meta} ORDER BY id ASC LIMIT 200`)
          .catch(() => []),
        this.db
          .all<{ skill_id: string; path: string }>(
            `SELECT skill_id, path FROM {skill_resources} ORDER BY skill_id ASC, path ASC LIMIT 500`,
          )
          .catch(() => []),
      ])

      const metaById = new Map(metaRows.map((m) => [m.id, m]))
      const resPathsBySkill = new Map<string, string[]>()
      for (const r of resourceRows) {
        const list = resPathsBySkill.get(r.skill_id) ?? []
        list.push(r.path)
        resPathsBySkill.set(r.skill_id, list)
      }

      // 处理管理面板在 `{skills}` 表中新增或覆盖的技能
      for (const row of skillRows) {
        const existingBuiltin = byId.get(row.id)
        const ext = metaById.get(row.id)
        const dbResPaths = resPathsBySkill.get(row.id)
        const mergedResPaths = dbResPaths?.length
          ? dbResPaths
          : (existingBuiltin?.resourcePaths ?? [])

        byId.set(row.id, {
          id: row.id,
          name: row.name,
          description: row.description,
          logicalPath: ext?.logical_path || existingBuiltin?.logicalPath || `skills/${row.id}/SKILL.md`,
          category: (ext?.category as SkillCategory | undefined) || existingBuiltin?.category || 'general',
          scenarios: ext ? safeJsonArray(ext.scenarios_json) : (existingBuiltin?.scenarios ?? []),
          triggers: ext ? safeJsonArray(ext.triggers_json) : (existingBuiltin?.triggers ?? []),
          formats: ext
            ? safeJsonArray<ArtifactFormatHint>(ext.formats_json)
            : (existingBuiltin?.formats ?? []),
          permissions: ext
            ? safeJsonArray<SkillPermission>(ext.permissions_json, ['read'])
            : (existingBuiltin?.permissions ?? ['read']),
          tags: ext ? safeJsonArray(ext.tags_json) : (existingBuiltin?.tags ?? []),
          sourceKind: (ext?.source_kind as SkillSourceKind | undefined) ?? 'custom',
          ...(ext?.source_uri ? { sourceUri: ext.source_uri } : {}),
          ...(ext?.license ? { license: ext.license } : existingBuiltin?.license ? { license: existingBuiltin.license } : {}),
          version: ext?.version || existingBuiltin?.version || '1.0.0',
          ...(ext?.author ? { author: ext.author } : existingBuiltin?.author ? { author: existingBuiltin.author } : {}),
          enabled: ext ? ext.enabled !== 0 : true,
          hasResources: mergedResPaths.length > 0,
          ...(mergedResPaths.length ? { resourcePaths: mergedResPaths } : {}),
          updatedAt: row.updated_at,
        })
      }

      // 允许仅通过 `{skill_meta}` 停用某个内置技能而不复制整份正文
      for (const ext of metaRows) {
        if (skillRows.some((r) => r.id === ext.id)) continue
        const builtin = byId.get(ext.id)
        if (builtin) {
          byId.set(ext.id, {
            ...builtin,
            enabled: ext.enabled !== 0,
            updatedAt: ext.updated_at,
          })
        }
      }
    }

    return [...byId.values()]
      .filter((item) => includeDisabled || item.enabled)
      .sort((a, b) => a.id.localeCompare(b.id))
  }

  /** 按 ID 查询单个技能的 Layer 1 Metadata */
  async getMetadata(id: string, options: { includeDisabled?: boolean } = {}): Promise<SkillDiscoveryMetadata | null> {
    assertSkillId(id)
    const all = await this.listMetadata({ includeDisabled: true })
    const found = all.find((item) => item.id === id) ?? null
    if (!found) return null
    if (!options.includeDisabled && !found.enabled) return null
    return found
  }

  /** 按关键词搜索技能目录（匹配 ID、名称、描述、适用场景、标签与触发词） */
  async searchMetadata(query: string, limit = 10): Promise<SkillDiscoveryMetadata[]> {
    const all = await this.listMetadata()
    const trimmed = query.trim().toLowerCase()
    if (!trimmed) return all.slice(0, limit)

    const terms = trimmed.split(/\s+/).filter(Boolean)
    const scored: Array<{ item: SkillDiscoveryMetadata; score: number }> = []

    for (const item of all) {
      let score = 0
      const idLower = item.id.toLowerCase()
      const nameLower = item.name.toLowerCase()
      const descLower = item.description.toLowerCase()
      const haystack = [
        idLower,
        nameLower,
        descLower,
        ...item.scenarios.map((s) => s.toLowerCase()),
        ...item.triggers.map((t) => t.toLowerCase()),
        ...item.tags.map((t) => t.toLowerCase()),
        ...item.formats,
      ].join(' ')

      for (const term of terms) {
        if (idLower === term) score += 12
        else if (idLower.includes(term)) score += 6
        if (nameLower.includes(term)) score += 5
        if (item.triggers.some((t) => t.toLowerCase().includes(term))) score += 5
        if (item.scenarios.some((s) => s.toLowerCase().includes(term))) score += 4
        if (descLower.includes(term)) score += 3
        if (haystack.includes(term)) score += 1
      }
      if (score > 0) scored.push({ item, score })
    }

    return scored
      .sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id))
      .slice(0, Math.max(1, limit))
      .map((s) => s.item)
  }

  /**
   * 内部供 `SkillLoader` 调用：读取第二层 `SKILL.md` 正文与关联资源清单（不加载资源内容）。
   */
  async readSkillDocument(id: string): Promise<SkillDocument | null> {
    assertSkillId(id)
    const metadata = await this.getMetadata(id, { includeDisabled: false })
    if (!metadata) return null

    const builtin = this.includeBuiltins ? getCompiledBuiltins().get(id) : undefined
    let instructions: string | undefined

    if (this.db) {
      const row = await this.db
        .first<D1SkillRow>(
          `SELECT id, name, description, body, updated_at FROM {skills} WHERE id = ?`,
          id,
        )
        .catch(() => null)
      if (row) {
        instructions = row.body
      }
    }

    instructions ??= builtin?.instructions
    if (!instructions) return null

    const resources = await this.listSkillResources(id)
    return {
      id,
      metadata,
      instructions,
      resources,
    }
  }

  /** 列出某个技能下的第三层资源目录（不含正文） */
  async listSkillResources(id: string, kind?: SkillResourceKind): Promise<SkillResourceDescriptor[]> {
    assertSkillId(id)
    const byPath = new Map<string, SkillResourceDescriptor>()

    const builtin = this.includeBuiltins ? getCompiledBuiltins().get(id) : undefined
    if (builtin) {
      for (const res of builtin.resources.values()) {
        byPath.set(res.path, {
          skillId: id,
          path: res.path,
          kind: res.kind,
          mimeType: res.mimeType,
          byteSize: res.byteSize,
        })
      }
    }

    if (this.db) {
      const rows = await this.db
        .all<Omit<D1SkillResourceRow, 'content'>>(
          `SELECT skill_id, path, kind, mime_type, byte_size, updated_at
           FROM {skill_resources} WHERE skill_id = ? ORDER BY path ASC`,
          id,
        )
        .catch(() => [])
      for (const row of rows) {
        byPath.set(row.path, {
          skillId: row.skill_id,
          path: row.path,
          kind: row.kind as SkillResourceKind,
          mimeType: row.mime_type,
          byteSize: row.byte_size,
        })
      }
    }

    return [...byPath.values()]
      .filter((r) => !kind || r.kind === kind)
      .sort((a, b) => a.path.localeCompare(b.path))
  }

  /** 按需读取单个第三层资源的完整内容 */
  async readSkillResource(id: string, resourcePath: string): Promise<SkillResource | null> {
    assertSkillId(id)
    const normalized = normalizeSkillResourcePath(resourcePath)

    if (this.db) {
      const row = await this.db
        .first<D1SkillResourceRow>(
          `SELECT skill_id, path, kind, mime_type, content, byte_size, updated_at
           FROM {skill_resources} WHERE skill_id = ? AND path = ?`,
          id,
          normalized.path,
        )
        .catch(() => null)
      if (row) {
        return {
          skillId: row.skill_id,
          path: row.path,
          kind: row.kind as SkillResourceKind,
          mimeType: row.mime_type,
          byteSize: row.byte_size,
          content: row.content,
          updatedAt: row.updated_at,
        }
      }
    }

    const builtin = this.includeBuiltins ? getCompiledBuiltins().get(id) : undefined
    return builtin?.resources.get(normalized.path) ?? null
  }

  /**
   * 安装或更新一个完整的 Agent Skill 包（需要 Admin 权限，且外部包强制通过安全与许可证审查）。
   */
  async registerSkillPackage(
    actor: SkillActor,
    pkg: SkillPackageInput,
  ): Promise<SkillDiscoveryMetadata> {
    if (!this.db) {
      throw new Error('当前环境未绑定 D1 数据库，无法持久化写入自定义技能包')
    }

    const adminCheck = authorizeSkillPermission(
      actor,
      { id: pkg.id, enabled: true, permissions: ['admin'] },
      'admin',
    )
    if (!adminCheck.allowed) {
      throw new Error(adminCheck.reason ?? '缺少 Admin 权限')
    }

    const audit = auditSkillPackage(pkg)
    if (!audit.approved) {
      const details = audit.issues
        .filter((i) => i.severity === 'error')
        .map((i) => `[${i.code}] ${i.message}`)
        .join('；')
      throw new Error(`技能包安全审查未通过：${details}`)
    }

    const parsed = parseAgentSkillMarkdown(pkg.id, pkg.skillMarkdown)
    const fm = parsed.frontmatter
    const now = Date.now()
    const encoder = new TextEncoder()

    const statements: Array<{ sql: string; params: unknown[] }> = [
      {
        sql: `INSERT INTO {skills} (id, name, description, body, updated_at)
              VALUES (?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                name = excluded.name,
                description = excluded.description,
                body = excluded.body,
                updated_at = excluded.updated_at`,
        params: [parsed.id, fm.name, fm.description, parsed.instructions, now],
      },
      {
        sql: `INSERT INTO {skill_meta} (
                id, logical_path, category, scenarios_json, triggers_json, formats_json,
                permissions_json, tags_json, source_kind, source_uri, license, version,
                author, enabled, audit_status, audit_notes, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET
                logical_path = excluded.logical_path,
                category = excluded.category,
                scenarios_json = excluded.scenarios_json,
                triggers_json = excluded.triggers_json,
                formats_json = excluded.formats_json,
                permissions_json = excluded.permissions_json,
                tags_json = excluded.tags_json,
                source_kind = excluded.source_kind,
                source_uri = excluded.source_uri,
                license = excluded.license,
                version = excluded.version,
                author = excluded.author,
                enabled = excluded.enabled,
                audit_status = excluded.audit_status,
                audit_notes = excluded.audit_notes,
                updated_at = excluded.updated_at`,
        params: [
          parsed.id,
          pkg.logicalPath ?? fm.logicalPath ?? `skills/${parsed.id}/SKILL.md`,
          fm.category ?? 'general',
          JSON.stringify(fm.scenarios ?? []),
          JSON.stringify(fm.triggers ?? []),
          JSON.stringify(fm.formats ?? []),
          JSON.stringify(fm.permissions ?? ['read']),
          JSON.stringify(fm.tags ?? []),
          pkg.sourceKind ?? 'custom',
          pkg.sourceUri ?? null,
          fm.license ?? null,
          fm.version ?? '1.0.0',
          fm.author ?? null,
          pkg.enabled === false ? 0 : 1,
          'approved',
          audit.issues.length ? JSON.stringify(audit.issues) : null,
          now,
        ],
      },
      {
        sql: `DELETE FROM {skill_resources} WHERE skill_id = ?`,
        params: [parsed.id],
      },
    ]

    for (const rawRes of pkg.resources ?? []) {
      const norm = normalizeSkillResourcePath(rawRes.path)
      const byteSize = encoder.encode(rawRes.content).byteLength
      if (byteSize > 128 * 1024) {
        throw new Error(`技能资源 ${norm.path} 体积超过 128KB 上限`)
      }
      statements.push({
        sql: `INSERT INTO {skill_resources} (skill_id, path, kind, mime_type, content, byte_size, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: [
          parsed.id,
          norm.path,
          norm.kind,
          rawRes.mimeType ?? norm.mimeType,
          rawRes.content,
          byteSize,
          now,
        ],
      })
    }

    await this.db.batch(statements)
    const saved = await this.getMetadata(parsed.id, { includeDisabled: true })
    if (!saved) throw new Error(`技能 ${parsed.id} 保存后读取失败`)
    return saved
  }

  /** 启用或停用指定技能（Admin 权限） */
  async setSkillEnabled(actor: SkillActor, id: string, enabled: boolean): Promise<boolean> {
    assertSkillId(id)
    if (!this.db) throw new Error('当前环境未绑定 D1 数据库')
    const adminCheck = authorizeSkillPermission(
      actor,
      { id, enabled: true, permissions: ['admin'] },
      'admin',
    )
    if (!adminCheck.allowed) throw new Error(adminCheck.reason ?? '缺少 Admin 权限')

    const existing = await this.getMetadata(id, { includeDisabled: true })
    if (!existing) return false

    await this.db.run(
      `INSERT INTO {skill_meta} (
         id, logical_path, category, scenarios_json, triggers_json, formats_json,
         permissions_json, tags_json, source_kind, source_uri, license, version,
         author, enabled, audit_status, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?)
       ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      existing.id,
      existing.logicalPath,
      existing.category,
      JSON.stringify(existing.scenarios),
      JSON.stringify(existing.triggers),
      JSON.stringify(existing.formats),
      JSON.stringify(existing.permissions),
      JSON.stringify(existing.tags),
      existing.sourceKind,
      existing.sourceUri ?? null,
      existing.license ?? null,
      existing.version,
      existing.author ?? null,
      enabled ? 1 : 0,
      Date.now(),
    )
    return true
  }

  /** 删除自定义技能（或清除对内置技能的自定义覆盖，Admin 权限） */
  async removeSkill(actor: SkillActor, id: string): Promise<boolean> {
    assertSkillId(id)
    if (!this.db) throw new Error('当前环境未绑定 D1 数据库')
    const adminCheck = authorizeSkillPermission(
      actor,
      { id, enabled: true, permissions: ['admin'] },
      'admin',
    )
    if (!adminCheck.allowed) throw new Error(adminCheck.reason ?? '缺少 Admin 权限')

    const results = await this.db.batch([
      { sql: `DELETE FROM {skill_resources} WHERE skill_id = ?`, params: [id] },
      { sql: `DELETE FROM {skill_meta} WHERE id = ?`, params: [id] },
      { sql: `DELETE FROM {skills} WHERE id = ?`, params: [id] },
    ])
    return results.some((r) => r.changes > 0)
  }
}
