/**
 * Xiaoman Skills Engine V1.0 — 技能自动选择器 (`SkillSelector`)
 *
 * 设计目标：
 * 1. **零额外 LLM 调用开销**：基于高区分度意图信号（文件格式意图 + 转换关系 + 领域方法论信号 + 自定义技能触发词/场景评分），在毫秒内完成选择。
 * 2. **多 Skill 协同工作**：例如「制作商业路演 PPT」→ `['business-analyst', 'pptx']`；「将 Word 转 PDF」→ `['docx', 'pdf']`。
 * 3. **最小充分技能集合原则**：
 *    - 普通闲聊、问答、代码问答等不涉及文档交付或明确专业框架的对话 → 返回 `[]`（零技能注入，不烧额外 token）；
 *    - 纯文件格式操作（如「合并多个 PDF」「旋转 PDF 页面」）→ 仅选 `['pdf']`，不强行塞入无关的业务分析技能；
 *    - 领域技能每次默认只选得分最高且达到阈值的 1 个（除非多领域并列显式点名），再叠加本次实际涉及的目标格式/源格式技能。
 */
import type {
  ArtifactFormatHint,
  SkillDiscoveryMetadata,
  SkillSelectionInput,
  SkillSelectionResult,
} from './types.js'

/** 支持 `/skill id1[,id2] 任务` 显式单技能或多技能命令 */
export function parseExplicitMultiSkillCommand(
  text: string,
): { skillIds: string[]; userText: string } | undefined {
  const match = text.match(/^\/skill\s+([a-zA-Z0-9._,-]+)(?:\s+([\s\S]*))?$/)
  if (!match) return undefined
  const ids = (match[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => /^[a-zA-Z0-9._-]+$/.test(s))
  if (ids.length === 0) return undefined
  return {
    skillIds: [...new Set(ids)],
    userText: match[2]?.trim() ?? '',
  }
}

interface FormatIntentMatch {
  formats: ArtifactFormatHint[]
  reasons: Record<ArtifactFormatHint, string>
  isPureUtilityOp: boolean
}

const FORMAT_EXPLICIT_PATTERNS: ReadonlyArray<{
  format: ArtifactFormatHint
  regex: RegExp
  reason: string
}> = [
  {
    format: 'docx',
    regex: /\b(?:docx|word)\b|word\s*文档|生成一份\s*文档|制作一份\s*文档/i,
    reason: '命中 Word/DOCX 明确格式关键词',
  },
  {
    format: 'pdf',
    regex: /\bpdf\b/i,
    reason: '命中 PDF 明确格式关键词',
  },
  {
    format: 'pptx',
    regex: /\b(?:pptx?|powerpoint)\b|幻灯片|演示文稿|路演\s*(?:ppt|课件|材料)?|课件/i,
    reason: '命中 PPT/演示文稿明确格式关键词',
  },
  {
    format: 'xlsx',
    regex: /\b(?:xlsx?|excel)\b|电子表格|工作簿|多\s*sheet|预算表|数据分析表|经营数据(?:分析)?表|成绩统计表?|财务模型|数据看板/i,
    reason: '命中 Excel/XLSX/数据表明确格式关键词',
  },
]

/** 隐含长文档（默认落盘 DOCX）的任务信号：如「写一份课程报告」「制作商业计划书」「制作研究报告」 */
const IMPLICIT_DOCX_DELIVERABLE_REGEX =
  /(?:写|生成|制作|起草|撰写|出|做)(?:一份|一篇|个|份)?[\u4e00-\u9fa5A-Za-z0-9\s]{0,20}(?:课程报告|商业计划书|研究报告|调研报告|分析报告|可行性报告|实验报告|开题报告|项目方案|策划书|白皮书|论文)/i

/** 纯格式工具类操作（如合并/拆分/旋转/删页 PDF、单纯格式互转），不应冗余激活领域写作技能 */
const PURE_FORMAT_UTILITY_REGEX =
  /^(?:请|帮我|麻烦|小满[，,\s]*)?(?:合并|拆分|分割|旋转|删除|提取|转换|把|将)(?:刚才的|这个|这些|多个|两份|所有)?[\u4e00-\u9fa5A-Za-z0-9\s._-]*(?:pdf|word|docx|ppt|pptx|excel|xlsx)/i

const CONVERSION_REGEX =
  /(?:转成|转为|转换为|转换成|导出为|导出成|导出)\s*(?:pdf|word|docx|pptx?|excel|xlsx)|\bto\s+pdf\b/i

const DOMAIN_RULES: ReadonlyArray<{
  id: string
  strongPatterns: ReadonlyArray<{ regex: RegExp; weight: number; label: string }>
}> = [
  {
    id: 'academic-writer',
    strongPatterns: [
      { regex: /课程报告|实验报告|开题报告|毕业论文|毕业设计|学术论文|文献综述|学术报告|课程论文/i, weight: 10, label: '学术/课程报告主题' },
      { regex: /摘要|参考文献|学术规范|研究方法|理论综述/i, weight: 4, label: '学术结构要素' },
    ],
  },
  {
    id: 'business-analyst',
    strongPatterns: [
      {
        regex: /商业计划书|\bBP\b|商业路演|创业路演|商业分析|商业资料|财务数据|经营数据|财务预算|财务分析|财务模型|盈利模式|竞品分析|市场空间|月度经营|季度经营|战略规划/i,
        weight: 10,
        label: '商业分析/路演/财务经营主题',
      },
      { regex: /营收|毛利率|现金流|ROI|KPI|融资|估值|SWOT|商业化/i, weight: 4, label: '商业与财务分析指标' },
    ],
  },
  {
    id: 'research-assistant',
    strongPatterns: [
      { regex: /研究报告|调研报告|行业研究|行业调研|技术调研|深度调研|市场调研|专题研究|文献调研/i, weight: 10, label: '深度研究/调研报告主题' },
      { regex: /资料整理|多源对比|趋势研判|现状梳理/i, weight: 4, label: '研究综合要素' },
    ],
  },
]

function detectFormatFromAttachment(att: {
  filename?: string
  contentType?: string
}): ArtifactFormatHint | undefined {
  const name = (att.filename ?? '').toLowerCase()
  const mime = (att.contentType ?? '').toLowerCase()
  if (name.endsWith('.docx') || mime.includes('wordprocessingml')) return 'docx'
  if (name.endsWith('.pdf') || mime === 'application/pdf') return 'pdf'
  if (name.endsWith('.pptx') || mime.includes('presentationml')) return 'pptx'
  if (name.endsWith('.xlsx') || mime.includes('spreadsheetml')) return 'xlsx'
  return undefined
}

function analyzeFormatIntents(input: SkillSelectionInput): FormatIntentMatch {
  const text = input.text.trim()
  const formats: ArtifactFormatHint[] = []
  const reasons = {} as Record<ArtifactFormatHint, string>

  const addFormat = (fmt: ArtifactFormatHint, reason: string, prepend = false) => {
    if (!formats.includes(fmt)) {
      if (prepend) formats.unshift(fmt)
      else formats.push(fmt)
      reasons[fmt] = reason
    }
  }

  // 「四种文件」全套生成意图
  if (/四种(?:文件|格式)|全套(?:文件|文档)/.test(text)) {
    for (const fmt of ['docx', 'pdf', 'pptx', 'xlsx'] as const) {
      addFormat(fmt, '用户要求生成全部四种办公文档格式')
    }
  }

  // 按用户在话语中提及格式的先后顺序收集（如「制作 PPT 和 PDF」→ pptx 在前、pdf 在后）
  const matchedExplicit: Array<{ format: ArtifactFormatHint; reason: string; index: number }> = []
  for (const rule of FORMAT_EXPLICIT_PATTERNS) {
    const m = rule.regex.exec(text)
    if (m) {
      matchedExplicit.push({ format: rule.format, reason: rule.reason, index: m.index })
    }
  }
  matchedExplicit.sort((a, b) => a.index - b.index)
  for (const hit of matchedExplicit) {
    addFormat(hit.format, hit.reason)
  }

  // 检查转换源格式（例如「将刚才的 Word 转成 PDF」，或者上传了 .docx 说「转成 PDF」）：源格式前置
  if (CONVERSION_REGEX.test(text)) {
    if (/刚才|上一份|上面|这份/.test(text) && input.recentFormats?.length) {
      const latest = input.recentFormats[0]
      if (latest) addFormat(latest, `上下文指代上一轮文件格式 (${latest})`, true)
    }
    for (const att of input.attachments ?? []) {
      const attFmt = detectFormatFromAttachment(att)
      if (attFmt) addFormat(attFmt, `入站上传附件源格式 (${attFmt})`, true)
    }
  }

  // 若用户未点名具体扩展名，但明确要求「写一份课程报告 / 商业计划书 / 研究报告」或「分析财务数据」
  if (formats.length === 0) {
    if (IMPLICIT_DOCX_DELIVERABLE_REGEX.test(text)) {
      addFormat('docx', '正式报告/计划书任务默认采用 DOCX 文档承载')
    } else if (/(?:分析|测算|统计|整理|制作)[\u4e00-\u9fa5A-Za-z0-9]{0,12}(?:财务数据|经营数据|预算数据|销售数据|成绩数据)/i.test(text)) {
      addFormat('xlsx', '结构化财务/经营数据分析任务默认采用 XLSX 工作簿承载')
    }
  }

  const isPureUtilityOp =
    PURE_FORMAT_UTILITY_REGEX.test(text) &&
    !/(?:报告|计划书|路演|商业分析|课程|研究|经营分析|预算)/.test(text)

  return { formats, reasons, isPureUtilityOp }
}

export class SkillSelector {
  /**
   * 从当前可见的技能 Metadata 清单中，为用户需求自动选出**最小充分技能集合**。
   */
  select(
    availableSkills: readonly SkillDiscoveryMetadata[],
    input: SkillSelectionInput,
  ): SkillSelectionResult {
    const enabledById = new Map(
      availableSkills.filter((s) => s.enabled).map((s) => [s.id, s]),
    )
    const rawText = input.text.trim()

    // 1. 显式命令优先：`/skill <id>[,<id2>] <任务>`
    const explicit = parseExplicitMultiSkillCommand(rawText)
    if (explicit) {
      const validIds = explicit.skillIds.filter((id) => enabledById.has(id))
      const reasons: Record<string, string> = {}
      for (const id of validIds) reasons[id] = '用户通过 /skill 命令显式指定'
      return {
        skillIds: validIds,
        mode: 'explicit',
        cleanedUserText: explicit.userText || '请按已激活的技能说明执行任务。',
        reasons,
      }
    }

    const selected: string[] = []
    const reasons: Record<string, string> = {}
    const pushSkill = (id: string, reason: string) => {
      if (enabledById.has(id) && !selected.includes(id)) {
        selected.push(id)
        reasons[id] = reason
      }
    }

    // 2. 会话内已通过 `skills.activate` 固定的技能
    for (const pinnedId of input.pinnedSkillIds ?? []) {
      pushSkill(pinnedId, '当前会话已显式激活该技能')
    }

    // 3. 自然语言意图识别（仅分析用户本轮话语 + 附件上下文，避免闲聊误触发）
    const combinedContext = [rawText, input.quotedText ?? ''].filter(Boolean).join('\n')
    const formatIntent = analyzeFormatIntents(input)

    // 3a. 领域方法论评分（仅在非纯工具转换操作时选取最匹配的 1 个领域技能）
    if (!formatIntent.isPureUtilityOp) {
      let bestDomain: { id: string; score: number; label: string } | null = null
      for (const rule of DOMAIN_RULES) {
        if (!enabledById.has(rule.id)) continue
        let score = 0
        const labels: string[] = []
        for (const p of rule.strongPatterns) {
          if (p.regex.test(rawText)) {
            score += p.weight
            labels.push(p.label)
          } else if (input.quotedText && p.regex.test(input.quotedText) && formatIntent.formats.length > 0) {
            score += Math.ceil(p.weight * 0.5)
            labels.push(`引用上下文:${p.label}`)
          }
        }
        if (score >= 8 && (!bestDomain || score > bestDomain.score)) {
          bestDomain = { id: rule.id, score, label: labels.join(' + ') }
        }
      }

      if (bestDomain) {
        pushSkill(bestDomain.id, `命中领域方法论（${bestDomain.label}）`)
      }
    }

    // 3b. 自定义技能触发词 / 场景精准匹配（支持运维在面板新增的行业技能自动命中）
    for (const skill of enabledById.values()) {
      if (skill.sourceKind === 'builtin') continue
      const lower = combinedContext.toLowerCase()
      const hitTrigger = skill.triggers.find((t) => t.length >= 2 && lower.includes(t.toLowerCase()))
      if (hitTrigger) {
        pushSkill(skill.id, `命中自定义技能触发词 "${hitTrigger}"`)
        continue
      }
      const hitScenario = skill.scenarios.find((s) => s.length >= 3 && lower.includes(s.toLowerCase()))
      if (hitScenario) {
        pushSkill(skill.id, `命中自定义技能适用场景 "${hitScenario}"`)
      }
    }

    // 3c. 格式技能装载（保持「领域技能在前、格式技能在后」的阅读顺序）
    // 遵循最小充分原则：已具体匹配到 docx/pdf/pptx/xlsx 时，除非涉及 ≥3 种格式的全套协同编排，否则不额外叠加总控 document 技能
    if (formatIntent.formats.length >= 3 && enabledById.has('document')) {
      pushSkill('document', '多格式（≥3 种）协同生成任务启用文档总控编排规范')
    }
    for (const fmt of formatIntent.formats) {
      pushSkill(fmt, formatIntent.reasons[fmt] ?? `目标格式 ${fmt}`)
    }

    const maxSkills = Math.max(1, input.maxSkills ?? 6)
    const trimmedIds = selected.slice(0, maxSkills)

    if (trimmedIds.length === 0) {
      return {
        skillIds: [],
        mode: 'none',
        cleanedUserText: rawText,
        reasons: {},
      }
    }

    const allPinnedOnly =
      (input.pinnedSkillIds?.length ?? 0) > 0 &&
      trimmedIds.every((id) => input.pinnedSkillIds?.includes(id))

    return {
      skillIds: trimmedIds,
      mode: allPinnedOnly ? 'pinned' : 'auto',
      cleanedUserText: rawText,
      reasons,
    }
  }
}
