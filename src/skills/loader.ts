/**
 * Xiaoman Skills Engine V1.0 — 三级渐进式披露加载器 (`SkillLoader`)
 *
 * 严格实施 Progressive Disclosure，禁止每次对话把全部 Skills、脚本与参考资料塞进 Context：
 * - **Layer 1 (`discoverMetadata`)**：仅返回当前身份可见的轻量 Metadata（id / name / description / scenarios / permissions）。
 * - **Layer 2 (`loadSkill` / `loadSkills`)**：仅在任务命中自动选择或调用 `skills.activate` 时才加载完整 `SKILL.md` 指令。
 * - **Layer 3 (`loadResource`)**：仅在模型显式请求具体 `references/*`、`scripts/*`、`assets/*`、`templates/*` 时才读取该文件。
 */
import { authorizeSkillPermission } from './permission.js'
import type { SkillRegistry } from './registry.js'
import type {
  SkillActor,
  SkillDiscoveryMetadata,
  SkillDocument,
  SkillResource,
  SkillResourceDescriptor,
  SkillResourceKind,
} from './types.js'

const MAX_CATALOG_ITEMS = 40
const MAX_CATALOG_DESC_CHARS = 120

export class SkillLoader {
  constructor(private readonly registry: SkillRegistry) {}

  /**
   * 第一层（Layer 1）：发现当前身份与人格白名单下可见的技能元数据清单。
   */
  async discoverMetadata(actor: SkillActor): Promise<SkillDiscoveryMetadata[]> {
    const all = await this.registry.listMetadata({ includeDisabled: false })
    return all.filter(
      (meta) => authorizeSkillPermission(actor, meta, 'read').allowed,
    )
  }

  /**
   * 第二层（Layer 2）：按需加载单个已授权技能的完整 `SKILL.md` 指令（不加载第三层资源内容）。
   */
  async loadSkill(actor: SkillActor, skillId: string): Promise<SkillDocument> {
    const meta = await this.registry.getMetadata(skillId, { includeDisabled: true })
    if (!meta) {
      throw new Error(`未找到技能 "${skillId}"`)
    }
    const decision = authorizeSkillPermission(actor, meta, 'read')
    if (!decision.allowed) {
      throw new Error(decision.reason ?? `无权加载技能 "${skillId}"`)
    }
    const doc = await this.registry.readSkillDocument(skillId)
    if (!doc) {
      throw new Error(`技能 "${skillId}" 的指令正文不可用`)
    }
    return doc
  }

  /**
   * 第二层（Layer 2）：批量加载选中的最小充分技能集合（自动去重并跳过无权限项）。
   */
  async loadSkills(
    actor: SkillActor,
    skillIds: readonly string[],
  ): Promise<{ loaded: SkillDocument[]; skipped: Array<{ id: string; reason: string }> }> {
    const seen = new Set<string>()
    const loaded: SkillDocument[] = []
    const skipped: Array<{ id: string; reason: string }> = []

    for (const rawId of skillIds) {
      const id = rawId.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      try {
        loaded.push(await this.loadSkill(actor, id))
      } catch (error) {
        skipped.push({
          id,
          reason: error instanceof Error ? error.message : String(error),
        })
      }
    }

    return { loaded, skipped }
  }

  /**
   * 第三层（Layer 3）：列出某个技能可按需读取的资源清单（仅路径与体积，不含内容）。
   */
  async listResources(
    actor: SkillActor,
    skillId: string,
    kind?: SkillResourceKind,
  ): Promise<SkillResourceDescriptor[]> {
    const meta = await this.registry.getMetadata(skillId, { includeDisabled: true })
    if (!meta) throw new Error(`未找到技能 "${skillId}"`)
    const decision = authorizeSkillPermission(actor, meta, 'read')
    if (!decision.allowed) throw new Error(decision.reason ?? `无权读取技能 "${skillId}"`)
    return this.registry.listSkillResources(skillId, kind)
  }

  /**
   * 第三层（Layer 3）：仅在确实需要时读取指定 `references/`、`scripts/`、`assets/` 或 `templates/` 文件内容。
   */
  async loadResource(
    actor: SkillActor,
    skillId: string,
    resourcePath: string,
  ): Promise<SkillResource> {
    const meta = await this.registry.getMetadata(skillId, { includeDisabled: true })
    if (!meta) throw new Error(`未找到技能 "${skillId}"`)

    const decision = authorizeSkillPermission(actor, meta, 'read')
    if (!decision.allowed) throw new Error(decision.reason ?? `无权读取技能 "${skillId}" 的资源`)

    const resource = await this.registry.readSkillResource(skillId, resourcePath)
    if (!resource) {
      throw new Error(`技能 "${skillId}" 中不存在资源 "${resourcePath}"`)
    }
    return resource
  }
}

/**
 * 构建第一层（Layer 1）跨轮稳定的紧凑目录块，供 System Prompt 注入（不破坏前缀缓存）。
 */
export function buildSkillDiscoveryCatalogPrompt(
  metadataList: readonly SkillDiscoveryMetadata[],
): string | undefined {
  if (metadataList.length === 0) return undefined
  const sorted = [...metadataList].sort((a, b) => a.id.localeCompare(b.id))
  const shown = sorted.slice(0, MAX_CATALOG_ITEMS)
  const omitted = sorted.length - shown.length
  const omittedNote = omitted > 0 ? `（另有 ${omitted} 个技能可通过 skills.search 检索）` : ''

  const lines = [
    `## 可用专业技能目录${omittedNote}（渐进式加载：此处仅列出 Metadata；需要某项技能正文时系统会自动激活或由你调用 \`skills.activate\` / \`skills.get\` 按需加载，切勿凭空假设未加载的细则）：`,
  ]
  for (const item of shown) {
    const desc = clipSingleLine(item.description, MAX_CATALOG_DESC_CHARS)
    const perms = item.permissions.join('/')
    const scenarioHint = item.scenarios.length
      ? ` [场景: ${clipSingleLine(item.scenarios.slice(0, 2).join('、'), 48)}]`
      : ''
    lines.push(`- ${item.id} (${item.name}, 权限:${perms}): ${desc}${scenarioHint}`)
  }
  return lines.join('\n')
}

/**
 * 构建第二层（Layer 2）已激活的多技能协同指令块（附于本轮 user 消息，不污染 system 前缀缓存）。
 */
export function buildLoadedSkillsPrompt(skills: readonly SkillDocument[]): string | undefined {
  if (skills.length === 0) return undefined
  const sections: string[] = [
    `## 本轮激活专业技能（共 ${skills.length} 项；若与用户明确要求冲突，以用户要求为准）`,
  ]

  for (const skill of skills) {
    const resHint = skill.resources.length
      ? `\n可按需通过 \`skills.get\` 读取的第三层资源：${skill.resources.map((r) => `\`${r.path}\``).join('、')}`
      : ''
    sections.push(
      [
        `### [${skill.id}] ${skill.metadata.name}`,
        `权限边界：${skill.metadata.permissions.join(', ')}${resHint}`,
        '',
        neutralizeProtectedTags(skill.instructions.trim()),
      ].join('\n'),
    )
  }

  return sections.join('\n\n')
}

function clipSingleLine(value: string, maxChars: number): string {
  const clean = value.trim().replace(/\s+/g, ' ')
  return clean.length > maxChars ? `${clean.slice(0, maxChars)}…` : clean
}

function neutralizeProtectedTags(text: string): string {
  return text
    .replace(/<(\/?)\s*system_reminder\s*>/gi, (_m, s: string) =>
      s ? '＜/system_reminder＞' : '＜system_reminder＞',
    )
    .replace(/<(\/?)\s*active_skill\s*>/gi, (_m, s: string) =>
      s ? '＜/active_skill＞' : '＜active_skill＞',
    )
    .replace(/<(\/?)\s*long_term_memory\s*>/gi, (_m, s: string) =>
      s ? '＜/long_term_memory＞' : '＜long_term_memory＞',
    )
    .replace(/<(\/?)\s*rag_context\s*>/gi, (_m, s: string) =>
      s ? '＜/rag_context＞' : '＜rag_context＞',
    )
}
