/**
 * Xiaoman Skills Engine V1.0 — 类型与契约定义
 *
 * 对齐 Agent Skills 开放规范 (https://github.com/agentskills/agentskills)：
 * - 第一层（Metadata Discovery）：仅加载 id / name / description / scenarios / permissions，常驻或按轮低开销注入
 * - 第二层（SKILL.md Instructions）：仅在命中选择或显式激活时加载完整指令正文
 * - 第三层（Resources）：仅在任务确实需要时按需读取 references/ · scripts/ · assets/ · templates/
 *
 * 核心原则：Skills 决定「如何思考与组织专业内容」，Artifact Tools 负责「如何生成与操作文件」，两者严格解耦。
 */

/** 五级技能执行权限（默认最小权限：仅 read） */
export const SKILL_PERMISSIONS = ['read', 'execute', 'write', 'external', 'admin'] as const
export type SkillPermission = (typeof SKILL_PERMISSIONS)[number]

/** 第三层按需披露资源目录分类 */
export const SKILL_RESOURCE_KINDS = ['references', 'scripts', 'assets', 'templates'] as const
export type SkillResourceKind = (typeof SKILL_RESOURCE_KINDS)[number]

/** 技能功能领域分类 */
export type SkillCategory = 'format' | 'domain' | 'orchestrator' | 'general'

/** 技能来源类型 */
export type SkillSourceKind = 'builtin' | 'custom' | 'external'

/** 支持的文档格式标识 */
export type ArtifactFormatHint = 'docx' | 'pdf' | 'pptx' | 'xlsx'

/** Agent Skills YAML Frontmatter 结构化字段 */
export interface AgentSkillFrontmatter {
  name: string
  description: string
  version?: string
  license?: string
  author?: string
  category?: SkillCategory
  logicalPath?: string
  scenarios?: string[]
  triggers?: string[]
  formats?: ArtifactFormatHint[]
  permissions?: SkillPermission[]
  tags?: string[]
  compatibility?: string
}

/** 第三层资源目录项（仅元信息，不含内容正文） */
export interface SkillResourceDescriptor {
  skillId: string
  /** 规范化相对路径，如 `references/ooxml-typography.md` */
  path: string
  kind: SkillResourceKind
  mimeType: string
  byteSize: number
}

/** 第三层资源完整内容（按需读取） */
export interface SkillResource extends SkillResourceDescriptor {
  content: string
  updatedAt: number
}

/**
 * 第一层（Layer 1）：Metadata Discovery 条目。
 * Agent 初始化与目录展示仅读取此结构，绝不携带 SKILL.md 正文或资源文件内容。
 */
export interface SkillDiscoveryMetadata {
  id: string
  name: string
  description: string
  logicalPath: string
  category: SkillCategory
  scenarios: string[]
  triggers: string[]
  formats: ArtifactFormatHint[]
  permissions: SkillPermission[]
  tags: string[]
  sourceKind: SkillSourceKind
  sourceUri?: string
  license?: string
  version: string
  author?: string
  enabled: boolean
  hasResources: boolean
  resourcePaths?: string[]
  updatedAt: number
}

/**
 * 第二层（Layer 2）：激活后的完整 SKILL.md 指令对象（仍不预载第三层资源正文）。
 */
export interface SkillDocument {
  id: string
  metadata: SkillDiscoveryMetadata
  /** 剥离 YAML frontmatter 后的完整 Markdown 指令 */
  instructions: string
  /** 可按需通过第三层读取的关联资源清单 */
  resources: SkillResourceDescriptor[]
}

/** 注册或导入一个完整 Skill 包的输入 */
export interface SkillPackageInput {
  id: string
  /** 完整 SKILL.md 原文（含 YAML Frontmatter 与 Markdown 正文） */
  skillMarkdown: string
  logicalPath?: string
  sourceKind?: SkillSourceKind
  sourceUri?: string
  enabled?: boolean
  /** 可选：第三层附属资源文件 */
  resources?: Array<{
    path: string
    content: string
    mimeType?: string
  }>
}

/** 调用技能引擎的平台身份上下文 */
export interface SkillActor {
  userId: string
  role?: 'owner' | 'admin' | 'member' | 'unknown'
  scene: string
  isBotAdmin?: boolean
  /** 当前人格允许的技能白名单（undefined = 不限；[] = 全部禁止） */
  allowedSkills?: readonly string[]
}

/** 外部下载技能包的安全审查报告 */
export interface SkillSecurityAuditResult {
  approved: boolean
  riskLevel: 'low' | 'medium' | 'high'
  issues: Array<{
    code: string
    severity: 'warning' | 'error'
    message: string
    location?: string
  }>
}

/** Skill 自动选择的输入上下文 */
export interface SkillSelectionInput {
  /** 用户当前自然语言消息（或显式 `/skill ...` 指令） */
  text: string
  /** 引用消息正文（仅作辅助上下文，不触发显式命令覆盖） */
  quotedText?: string
  /** 当前入站附件的文件名或 MIME 列表（例如上传了 `.docx` 或 `.xlsx`） */
  attachments?: ReadonlyArray<{
    filename?: string
    contentType?: string
    type?: string
  }>
  /** 最近一轮会话中刚操作过的文件格式（用于解析「把刚才的 Word 转成 PDF」） */
  recentFormats?: readonly ArtifactFormatHint[]
  /** 当前会话通过 `skills.activate` 手动保持激活的技能 ID 集合 */
  pinnedSkillIds?: readonly string[]
  /** 最大同时激活技能数（默认 4，遵循最小充分技能集合原则） */
  maxSkills?: number
}

/** Skill 自动选择结果 */
export interface SkillSelectionResult {
  /** 选中的最小充分技能 ID 列表（稳定排序：领域方法论在前，格式技能在后） */
  skillIds: string[]
  /** 选择方式：explicit（显式命令）、auto（自然语言意图识别）、pinned（工具激活）、none（普通对话无需技能） */
  mode: 'explicit' | 'auto' | 'pinned' | 'none'
  /** 若由显式 `/skill` 触发，剥离命令头后的真实用户任务文本 */
  cleanedUserText: string
  /** 命中理由（便于日志审计与单测断言） */
  reasons: Record<string, string>
}
