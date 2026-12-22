/**
 * Xiaoman Skills Engine V1.0 — 五级权限体系与外部技能沙箱安全审查 (`SkillPermissionGuard`)
 *
 * 权限模型（默认遵循最小权限原则）：
 * - `read`：读取技能元数据、SKILL.md 指令及 references/ · assets/ · templates/
 * - `execute`：在受限纯数据沙箱内执行声明式技能脚本（scripts/）
 * - `write`：指导或触发文件生成操作
 * - `external`：触发外部转换/服务调用
 * - `admin`：安装、修改、启停或删除 Skill
 *
 * 安全红线：
 * 1. 外部下载的 Skills 和脚本必须经过来源（Source）、许可证（License）、依赖（Dependency）与内容安全审查。
 * 2. 严禁任何 Skill 脚本执行任意 Shell 命令、`eval`/`new Function`、读取 `process.env`/密钥或跨用户路径穿越。
 */
import { validateFetchUrl } from '../tools/http/url-safety.js'
import type {
  SkillActor,
  SkillDiscoveryMetadata,
  SkillPackageInput,
  SkillPermission,
  SkillSecurityAuditResult,
} from './types.js'
import { normalizeSkillResourcePath, parseAgentSkillMarkdown } from './parser.js'

/** 允许导入外部技能包的开源/文档许可证白名单 */
const APPROVED_LICENSES = new Set([
  'MIT',
  'APACHE-2.0',
  'BSD-2-CLAUSE',
  'BSD-3-CLAUSE',
  'ISC',
  'CC-BY-4.0',
  'CC0-1.0',
  'MPL-2.0',
  'UNLICENSE',
])

/** 禁止出现在外部 Skill 正文或脚本中的高危越权/逃逸特征 */
const FORBIDDEN_CODE_PATTERNS: ReadonlyArray<{
  pattern: RegExp
  code: string
  message: string
}> = [
  {
    pattern: /\bchild_process\b|\bspawnSync?\b|\bexecSync?\b|\bexecFile\b/i,
    code: 'shell_execution_forbidden',
    message: '禁止技能或脚本调用系统子进程 / Shell 命令',
  },
  {
    pattern: /\bprocess\.env\b|\bDeno\.env\b|\bBun\.env\b|\bADMIN_TOKEN\b|\bCF_API_TOKEN\b/i,
    code: 'env_secret_access_forbidden',
    message: '禁止技能或脚本访问环境变量或系统密钥',
  },
  {
    pattern: /\beval\s*\(|\bnew\s+Function\s*\(/,
    code: 'dynamic_code_eval_forbidden',
    message: '禁止技能脚本使用 eval 或 new Function 动态执行任意代码',
  },
  {
    pattern: /\b(?:require|import)\s*\(\s*['"]node:(?:fs|net|tls|http|dgram|worker_threads|vm)['"]\s*\)/,
    code: 'native_node_module_forbidden',
    message: '禁止依赖不兼容 Cloudflare Workers 沙箱的 Node 原生系统模块',
  },
  {
    pattern: /\.\.\/(?:\.\.\/)+|\/etc\/passwd|C:\\Windows\\System32/i,
    code: 'path_traversal_forbidden',
    message: '检测到疑似跨目录路径穿越访问',
  },
  {
    pattern: /<\s*\/?\s*(?:system_reminder|long_term_memory|rag_context)\s*>/i,
    code: 'system_tag_spoofing',
    message: '禁止技能正文伪造运行时受保护系统上下文标签',
  },
]

export interface SkillPermissionDecision {
  allowed: boolean
  reason?: string
}

/**
 * 判断指定调用者是否有权对目标技能执行 `required` 级别的动作。
 */
export function authorizeSkillPermission(
  actor: SkillActor,
  skill: Pick<SkillDiscoveryMetadata, 'id' | 'enabled' | 'permissions'>,
  required: SkillPermission,
): SkillPermissionDecision {
  // 1. Admin 操作（安装/修改/删除/启停技能）仅限 Bot 管理员
  if (required === 'admin') {
    if (actor.isBotAdmin) return { allowed: true }
    return {
      allowed: false,
      reason: '仅机器人管理员（Admin 权限）可安装、修改或删除技能',
    }
  }

  // 2. 停用状态的技能不可被读取或激活
  if (!skill.enabled) {
    return {
      allowed: false,
      reason: `技能 "${skill.id}" 当前已停用`,
    }
  }

  // 3. 人格可见性白名单硬隔离（undefined = 不限；数组含空数组 = 仅白名单可见）
  if (actor.allowedSkills !== undefined && !actor.allowedSkills.includes(skill.id)) {
    return {
      allowed: false,
      reason: `技能 "${skill.id}" 不在当前会话人格的允许范围内`,
    }
  }

  // 4. 校验技能自身是否声明了该能力（最小权限原则：未声明 execute 的技能不允许运行脚本）
  if (!skill.permissions.includes(required)) {
    return {
      allowed: false,
      reason: `技能 "${skill.id}" 未声明 "${required}" 权限（当前仅拥有：${skill.permissions.join(', ')}）`,
    }
  }

  // 5. 按会话场景与说话人身份核对写/执行/外部调用门槛
  const isDirectChat = actor.scene === 'c2c' || actor.scene === 'guild_dm'
  const isScheduler = actor.userId === 'scheduler'
  const isPrivilegedRole =
    actor.isBotAdmin === true || actor.role === 'owner' || actor.role === 'admin'

  if (required === 'read') {
    return { allowed: true }
  }

  if (required === 'write' || required === 'execute') {
    if (isDirectChat || isScheduler || isPrivilegedRole || actor.role === 'member') {
      return { allowed: true }
    }
    return {
      allowed: false,
      reason: `当前群聊未知角色身份无权执行技能的 "${required}" 操作`,
    }
  }

  if (required === 'external') {
    if (isDirectChat || isScheduler || isPrivilegedRole) {
      return { allowed: true }
    }
    return {
      allowed: false,
      reason: '技能触发外部服务调用（External）仅限私聊、群管理员或机器人管理员使用',
    }
  }

  return { allowed: false, reason: `未知权限类型：${String(required)}` }
}

/**
 * 对外部导入或下载的 Skill 包进行四维审查：
 * 1. 来源审查（Source）：必须为合法 HTTPS 地址且通过 SSRF 内网地址拦截
 * 2. 许可证审查（License）：外部技能包必须声明受认可的开放许可证
 * 3. 依赖与环境兼容性审查（Dependencies）：禁止 Node 原生系统模块或外部未声明脚本依赖
 * 4. 安全边界审查（Security）：扫描 Shell 执行、环境变量窃取、路径穿越与系统标签注入
 */
export function auditSkillPackage(
  pkg: SkillPackageInput,
  options: { requireLicenseForExternal?: boolean } = {},
): SkillSecurityAuditResult {
  const issues: SkillSecurityAuditResult['issues'] = []
  const sourceKind = pkg.sourceKind ?? 'custom'
  const requireLicense = options.requireLicenseForExternal ?? true

  // 1. 来源审查
  if (sourceKind === 'external') {
    if (!pkg.sourceUri || !pkg.sourceUri.trim()) {
      issues.push({
        code: 'missing_source_uri',
        severity: 'error',
        message: '外部下载的技能包必须提供可追溯的 sourceUri 来源地址',
      })
    } else {
      const urlIssue = validateFetchUrl(pkg.sourceUri.trim())
      if (urlIssue || !pkg.sourceUri.trim().toLowerCase().startsWith('https://')) {
        issues.push({
          code: 'untrusted_source_uri',
          severity: 'error',
          message: `外部技能来源地址未通过安全校验（仅允许公网 HTTPS 来源）：${urlIssue ?? pkg.sourceUri}`,
          location: 'sourceUri',
        })
      }
    }
  }

  // 2. Frontmatter 与许可证审查
  let parsed: ReturnType<typeof parseAgentSkillMarkdown> | null = null
  try {
    parsed = parseAgentSkillMarkdown(pkg.id, pkg.skillMarkdown)
  } catch (error) {
    issues.push({
      code: 'invalid_skill_markdown',
      severity: 'error',
      message: error instanceof Error ? error.message : String(error),
      location: 'SKILL.md',
    })
  }

  if (parsed) {
    if (parsed.frontmatter.permissions?.includes('admin')) {
      issues.push({
        code: 'admin_permission_escalation',
        severity: 'error',
        message: '禁止技能在 Frontmatter 中自行申请 admin 管理权限',
        location: 'SKILL.md#permissions',
      })
    }

    if (sourceKind === 'external' && requireLicense) {
      const license = parsed.frontmatter.license?.trim().toUpperCase()
      if (!license) {
        issues.push({
          code: 'missing_license',
          severity: 'error',
          message: '外部导入的技能必须在 Frontmatter 中明确声明开源/使用许可证（license）',
          location: 'SKILL.md#license',
        })
      } else if (!APPROVED_LICENSES.has(license)) {
        issues.push({
          code: 'unapproved_license',
          severity: 'error',
          message: `外部技能许可证 "${parsed.frontmatter.license}" 不在受信任许可证白名单内`,
          location: 'SKILL.md#license',
        })
      }
    }

    // 3. 扫描 SKILL.md 正文
    for (const rule of FORBIDDEN_CODE_PATTERNS) {
      if (rule.pattern.test(parsed.instructions)) {
        issues.push({
          code: rule.code,
          severity: 'error',
          message: rule.message,
          location: 'SKILL.md',
        })
      }
    }
  }

  // 4. 审查第三层附属资源与脚本
  for (const res of pkg.resources ?? []) {
    let normalizedPath = res.path
    try {
      const norm = normalizeSkillResourcePath(res.path)
      normalizedPath = norm.path
      if (norm.kind === 'scripts' && parsed && !parsed.frontmatter.permissions?.includes('execute')) {
        issues.push({
          code: 'undeclared_execute_permission',
          severity: 'warning',
          message: `包含脚本资源 "${norm.path}" 但 Frontmatter 未声明 execute 权限，该脚本将被沙箱默认拦截`,
          location: norm.path,
        })
      }
    } catch (error) {
      issues.push({
        code: 'invalid_resource_path',
        severity: 'error',
        message: error instanceof Error ? error.message : String(error),
        location: res.path,
      })
      continue
    }

    for (const rule of FORBIDDEN_CODE_PATTERNS) {
      if (rule.pattern.test(res.content)) {
        issues.push({
          code: rule.code,
          severity: 'error',
          message: rule.message,
          location: normalizedPath,
        })
      }
    }
  }

  const hasError = issues.some((i) => i.severity === 'error')
  const hasWarning = issues.some((i) => i.severity === 'warning')

  return {
    approved: !hasError,
    riskLevel: hasError ? 'high' : hasWarning ? 'medium' : 'low',
    issues,
  }
}

/**
 * 声明式沙箱脚本规格（JSON 格式，存放在 `scripts/*.json`）。
 *
 * 为满足 Cloudflare Workers 禁止动态代码编译与禁止任意 Shell 的安全边界，
 * 技能脚本采用纯数据驱动的声明式模板/校验清单流水线，完全隔离宿主环境变量、网络与文件系统。
 */
export interface DeclarativeSkillScript {
  kind: 'outline-template' | 'checklist'
  name: string
  description?: string
  sections?: Array<{
    title: string
    required?: boolean
    guidance: string
  }>
  checks?: string[]
}

/**
 * 在零权限纯内存沙箱中执行声明式技能脚本（`scripts/*.json`）。
 */
export function runSandboxedSkillScript(
  actor: SkillActor,
  skill: Pick<SkillDiscoveryMetadata, 'id' | 'enabled' | 'permissions'>,
  scriptPath: string,
  scriptContent: string,
  variables: Record<string, string> = {},
): {
  ok: boolean
  output?: Record<string, unknown>
  error?: string
} {
  const auth = authorizeSkillPermission(actor, skill, 'execute')
  if (!auth.allowed) {
    return { ok: false, error: auth.reason ?? '缺少 execute 权限' }
  }

  const normalized = normalizeSkillResourcePath(scriptPath)
  if (normalized.kind !== 'scripts') {
    return { ok: false, error: `仅允许执行 scripts/ 目录下的声明式脚本：${normalized.path}` }
  }

  for (const rule of FORBIDDEN_CODE_PATTERNS) {
    if (rule.pattern.test(scriptContent)) {
      return { ok: false, error: `脚本未通过沙箱安全检查：${rule.message}` }
    }
  }

  let spec: DeclarativeSkillScript
  try {
    spec = JSON.parse(scriptContent) as DeclarativeSkillScript
  } catch {
    return {
      ok: false,
      error: '沙箱仅支持执行声明式 JSON 技能脚本（禁止直接运行任意可执行代码或 Shell 脚本）',
    }
  }

  const interpolate = (template: string): string =>
    template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) =>
      Object.hasOwn(variables, key) ? String(variables[key] ?? '') : `{{${key}}}`,
    )

  if (spec.kind === 'outline-template') {
    return {
      ok: true,
      output: {
        name: interpolate(spec.name),
        sections: (spec.sections ?? []).map((sec) => ({
          title: interpolate(sec.title),
          required: sec.required ?? true,
          guidance: interpolate(sec.guidance),
        })),
      },
    }
  }

  if (spec.kind === 'checklist') {
    return {
      ok: true,
      output: {
        name: interpolate(spec.name),
        checks: (spec.checks ?? []).map(interpolate),
      },
    }
  }

  return { ok: false, error: `不支持的声明式脚本类型：${String((spec as { kind?: unknown }).kind)}` }
}
