/**
 * MemoryExtractor：从授权对话中提取具有长期价值的信息、用户画像与人物关系。
 *
 * 设计亮点（借鉴 Mem0 `USER_MEMORY_EXTRACTION_PROMPT` + OpenClaw 信号门控）：
 * 1. **信号门控与低频节流**：普通群聊寒暄（「哈哈」「好的」「111」、命令、短表情）零模型调用、零 D1 写入；
 * 2. **双层提取架构**：
 *    - 第一层：**显式记忆指令即时提取器**（用户说「记住我最喜欢桂花酿」「我不喜欢桂花酿了，改喜欢龙井茶」「以后叫我师兄」时，
 *      零延迟确定性提取结构化事实与偏好键，不依赖外部异步队列即可跨重启立即生效）；
 *    - 第二层：**异步 LLM 深度提取器**（在后台 `waitUntil` 或 `cron` 批处理中运行，严格遵循 Mem0 铁律：
 *      **仅从用户本人的发言中提取个人事实与偏好，绝不把助手的猜测或系统提示词当成用户记忆落库**）。
 */
import type { Logger } from '@qqbot/sdk'
import { callLLM } from '../llm/client.js'
import type { LLMService } from '../llm/contract.js'
import type { ExtractedMemoryCandidate } from './consolidator.js'
import { MEMORY_TYPES, type MemoryScopeType, type MemoryType, type QueuedConversationTurn } from './types.js'

export interface ExtractionBatchResult {
  candidates: ExtractedMemoryCandidate[]
  profilePatch?: {
    nickname?: string
    summary?: string
    traits?: string[]
    interests?: string[]
    communicationStyle?: string
  }
}

const EXPLICIT_REMEMBER_RE = /(?:小满[，,\s]*)?(?:请|帮我|麻烦)?(?:记住|记一下|记下来|记着|别忘了)[：:，,\s]*(.+)/i
const EXPLICIT_FORGET_RE = /(?:小满[，,\s]*)?(?:请|帮我)?(?:忘掉|忘记|删掉记忆|删除记忆|别记)[：:，,\s]*(.+)/i

const HIGH_SIGNAL_RE =
  /(记住|记一下|别忘了|我最?喜欢|我爱喝|我爱吃|我讨厌|我不喜欢|我忌口|我对.+过敏|我改喜欢|不再喜欢|以后叫我|称呼我|我是.+的|我在.+学习|我在.+工作|我的专业|我们六侠|当年我们)/

const TRIVIAL_NOISE_RE = /^(?:[哈嘿呵嗯啊哦噢额好行对是否okOK1234567890?？!！。，,~～]+|收到|谢谢|多谢|早安|晚安|你好|在吗)$/

/**
 * 判断单轮用户发言是否含有值得提取的信号，以及是否属于「显式要求记住」（需即时落库）。
 */
export function evaluateExtractionSignal(userText: string): {
  worthExtracting: boolean
  explicitImmediate: boolean
} {
  const cleaned = userText.trim()
  if (!cleaned || cleaned.length < 3) return { worthExtracting: false, explicitImmediate: false }
  if (cleaned.startsWith('/')) return { worthExtracting: false, explicitImmediate: false }
  if (TRIVIAL_NOISE_RE.test(cleaned)) return { worthExtracting: false, explicitImmediate: false }

  if (EXPLICIT_REMEMBER_RE.test(cleaned) || EXPLICIT_FORGET_RE.test(cleaned)) {
    return { worthExtracting: true, explicitImmediate: true }
  }
  if (HIGH_SIGNAL_RE.test(cleaned)) {
    return { worthExtracting: true, explicitImmediate: true }
  }
  // 较长的实质性自述进入低频异步提取队列
  if (cleaned.length >= 16 && /(我|我们|六侠|师兄|师姐|师弟|师妹)/.test(cleaned)) {
    return { worthExtracting: true, explicitImmediate: false }
  }
  return { worthExtracting: false, explicitImmediate: false }
}

/** 推断偏好的细分主题键（确保同类排他偏好更新时能精准淘汰旧值！） */
export function inferPreferenceCategoryAndKey(valueText: string, rawClause: string): {
  category: string
  prefKey: string
} {
  const combined = `${rawClause} ${valueText}`
  if (/(喝|酿|酒|茶|咖啡|奶茶|拿铁|美式|可乐|果汁|汽水|水|饮)/.test(combined)) {
    return { category: 'drink', prefKey: 'favorite_drink' }
  }
  if (/(吃|菜|火锅|烧烤|面|饭|甜品|水果|肉|鱼|辣|甜|咸)/.test(combined)) {
    return { category: 'food', prefKey: 'favorite_food' }
  }
  if (/(称呼|叫我)/.test(combined)) {
    return { category: 'address', prefKey: 'preferred_title' }
  }
  if (/(颜色|色)/.test(combined)) {
    return { category: 'color', prefKey: 'favorite_color' }
  }
  return {
    category: 'general',
    prefKey: `pref_${valueText.trim().toLowerCase().slice(0, 16)}`,
  }
}

/**
 * 确定性规则即时提取器：零模型调用，毫秒级处理显式「记住 / 忘掉 / 偏好变更 / 身份自述」。
 */
export function extractExplicitCandidates(
  userText: string,
  userName = '',
): ExtractedMemoryCandidate[] {
  const cleaned = userText.trim()
  if (!cleaned) return []
  const candidates: ExtractedMemoryCandidate[] = []

  // 1. 显式要求忘掉某事
  const forgetMatch = EXPLICIT_FORGET_RE.exec(cleaned)
  if (forgetMatch?.[1]) {
    const target = forgetMatch[1].replace(/[。！!？?]+$/g, '').trim()
    if (target) {
      candidates.push({
        memoryType: 'preference',
        content: target,
        actionHint: 'retract',
        retractTarget: target,
      })
      return candidates
    }
  }

  // 剥离「小满，记住，」前缀后继续分析子句
  const rememberMatch = EXPLICIT_REMEMBER_RE.exec(cleaned)
  const coreStatement = (rememberMatch?.[1] ?? cleaned).trim()
  const isExplicitCommand = Boolean(rememberMatch)

  // 按逗号/句号/分号切分子句，支持「我现在不喜欢桂花酿了，改喜欢龙井茶」同时产出淘汰 + 新增两条动作！
  const clauses = coreStatement
    .split(/[。；;！!\n]+|[，,](?=\s*(?:我|以后|现在|改|不再|其实|而且|还有))/)
    .map((c) => c.trim())
    .filter(Boolean)

  for (const clause of clauses) {
    // A. 偏好否定 / 放弃：「我不再喜欢桂花酿了」「我不喜欢喝桂花酿了」
    const stopLike =
      /^我(?:现在|已经)?(?:不再喜欢|不喜欢|不爱喝|不爱吃|讨厌)(?:喝|吃)?(.+?)(?:了)?$/.exec(clause)
    if (stopLike?.[1]) {
      const targetVal = stopLike[1].trim()
      if (targetVal) {
        const { category, prefKey } = inferPreferenceCategoryAndKey(targetVal, clause)
        // 先撤销旧正向记忆，再记录讨厌/不再喜欢的新偏好
        candidates.push({
          memoryType: 'preference',
          content: targetVal,
          actionHint: 'retract',
          retractTarget: targetVal,
          subjectKey: `preference:${prefKey}`,
        })
        candidates.push({
          memoryType: 'preference',
          content: `不喜欢${targetVal}`,
          subjectKey: `preference:${prefKey}`,
          importance: 0.88,
          confidence: 0.95,
          preference: {
            category,
            prefKey,
            prefValue: targetVal,
            polarity: 'dislike',
          },
        })
        continue
      }
    }

    // B. 正向偏好 / 变更偏好：「我最喜欢桂花酿」「我改喜欢喝龙井茶了」「我爱喝龙井茶」
    const likeMatch =
      /^我(?:现在|其实)?(?:改喜欢|最喜欢|非常喜欢|特别喜欢|喜欢|最爱|爱喝|爱吃)(?:喝|吃)?(.+?)(?:了)?$/.exec(
        clause,
      )
    if (likeMatch?.[1]) {
      const val = likeMatch[1].replace(/^[的是]+/, '').trim()
      if (val && val.length <= 40) {
        const { category, prefKey } = inferPreferenceCategoryAndKey(val, clause)
        const isExclusiveFavorite = /(最喜欢|最爱|改喜欢)/.test(clause) || category === 'drink'
        const subjectKey = isExclusiveFavorite
          ? `preference:${prefKey}`
          : `preference:${category}:${val.toLowerCase()}`
        const speakerPrefix = userName ? `${userName}` : '用户'
        candidates.push({
          memoryType: 'preference',
          content: `${speakerPrefix}最喜欢${category === 'drink' && !val.includes('喝') ? '' : ''}${val}`,
          subjectKey,
          importance: isExplicitCommand ? 0.92 : 0.85,
          confidence: 0.95,
          preference: {
            category,
            prefKey: isExclusiveFavorite ? prefKey : `${category}_${val.toLowerCase()}`,
            prefValue: val,
            polarity: 'like',
          },
        })
        continue
      }
    }

    // C. 称呼与关系约定：「以后叫我师兄」「我是你的大师兄」
    const titleMatch = /^(?:以后|请)?(?:叫我|称呼我为?)(.+)$/.exec(clause)
    if (titleMatch?.[1]) {
      const title = titleMatch[1].trim()
      if (title && title.length <= 20) {
        candidates.push({
          memoryType: 'relationship',
          content: `希望小满称呼其为「${title}」`,
          subjectKey: 'preference:preferred_title',
          importance: 0.9,
          confidence: 0.95,
          preference: {
            category: 'address',
            prefKey: 'preferred_title',
            prefValue: title,
            polarity: 'habit',
          },
          relationship: {
            sourceEntity: '小满',
            targetEntity: userName || title,
            relationType: title,
            description: `小满称呼对方为「${title}」`,
          },
        })
        continue
      }
    }

    // D. 学习 / 工作 / 所在地客观事实：「我在杭州学习机器人工程」
    const studyWorkMatch = /^(我|[\u4e00-\u9fa5A-Za-z0-9_]{2,12})在(.{2,15})(学习|读|研究|工作|从事)(.{2,24})$/.exec(
      clause,
    )
    if (studyWorkMatch) {
      const who = studyWorkMatch[1] === '我' ? (userName || '用户') : studyWorkMatch[1]!
      const place = studyWorkMatch[2]!.trim()
      const verb = studyWorkMatch[3]!.trim()
      const field = studyWorkMatch[4]!.trim()
      candidates.push({
        memoryType: 'semantic',
        content: `${who}在${place}${verb}${field}`,
        subjectKey: `fact:${who}:location_activity`,
        importance: 0.85,
        confidence: 0.92,
      })
      continue
    }

    // E. 显式「记住：……」兜底（任何用户明确说「记住……」的句子 100% 落库，绝不漏记！）
    if (isExplicitCommand && clause.length >= 2) {
      const isGroupEvent = /(我们|大家|六侠|全群|那次|当年)/.test(clause)
      candidates.push({
        memoryType: isGroupEvent ? 'episodic' : 'semantic',
        ...(isGroupEvent ? { scopeType: 'group' as MemoryScopeType } : {}),
        content: clause,
        importance: 0.9,
        confidence: 0.95,
      })
    }
  }

  return candidates
}

const EXTRACTION_SYSTEM_PROMPT = [
  '你是「小满」的长期记忆提取引擎（借鉴 Mem0 架构）。请从以下对话中提取值得跨会话长期保存的事实、偏好、关系、事件或操作经验。',
  '',
  '【核心防幻觉铁律】：',
  '1. 个人事实、喜好、身份、关系 **只能依据用户（User）自己说出的内容提取**，严禁把助手（Assistant）的回答、猜测或角色台词当成用户的事实！',
  '2. 普通寒暄、一次性指令、临时闲聊不要提取（返回空数组 `{"memories":[]}`）。',
  '3. 每条记忆分类为以下 5 种 memoryType 之一（core 仅限管理员配置，此处不要输出 core）：',
  '   - "preference": 个人喜好、饮食习惯、称呼偏好、忌口（同时填 preference: {category, prefKey, prefValue, polarity}）',
  '   - "semantic": 稳定的个人/客观事实（如所在地、学校、专业、职业）',
  '   - "episodic": 值得纪念的重要事件或共同经历（若是群内共同事件，scopeType 填 "group"，否则填 "user"）',
  '   - "relationship": 用户与小满或同门六侠之间的关系',
  '   - "procedural": 成功解决某类复杂任务沉淀下来的可复用操作经验',
  '4. 严格只输出合法 JSON 对象，格式如下：',
  '{"memories":[{"memoryType":"preference","scopeType":"user","content":"...","subjectKey":"preference:favorite_drink","importance":0.85,"confidence":0.9,"preference":{"category":"drink","prefKey":"favorite_drink","prefValue":"桂花酿","polarity":"like"}}],"profile":{"summary":"一句话画像","traits":["..."],"interests":["..."]}}',
].join('\n')

export class MemoryExtractor {
  constructor(private readonly logger?: Logger) {}

  /**
   * 异步 LLM 批量提取（供后台 `waitUntil` 或 `cron` 队列消费）。
   */
  async extractWithLLM(input: {
    llm: LLMService
    model: string
    scene: string
    turns: readonly QueuedConversationTurn[]
  }): Promise<ExtractionBatchResult> {
    if (input.turns.length === 0) return { candidates: [] }

    const transcript = input.turns
      .map((t) => {
        const speaker = t.userName ? `${t.userName}(${t.userId})` : t.userId
        const lines = [`User [${speaker}]: ${t.userText}`]
        if (t.toolSummary) lines.push(`Tool Summary: ${t.toolSummary}`)
        if (t.assistantText) lines.push(`Assistant (仅供语境消歧，严禁将其内容作为用户事实提取): ${t.assistantText.slice(0, 200)}`)
        return lines.join('\n')
      })
      .join('\n---\n')

    try {
      const response = await callLLM(input.llm, {
        model: input.model,
        temperature: 0,
        timeoutMs: 15_000,
        messages: [
          { role: 'system', content: EXTRACTION_SYSTEM_PROMPT },
          {
            role: 'user',
            content: `当前会话场景：${input.scene}\n\n<dialogue>\n${transcript}\n</dialogue>`,
          },
        ],
      })

      return parseExtractionResponse(response.content ?? '')
    } catch (error) {
      this.logger?.warn('LLM 长期记忆异步提取失败，回退至确定性规则提取', {
        error: error instanceof Error ? error.message : String(error),
      })
      const fallback: ExtractedMemoryCandidate[] = []
      for (const turn of input.turns) {
        fallback.push(...extractExplicitCandidates(turn.userText, turn.userName))
      }
      return { candidates: fallback }
    }
  }
}

function parseExtractionResponse(raw: string): ExtractionBatchResult {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return { candidates: [] }

  try {
    const parsed = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>
    const rawList = Array.isArray(parsed['memories']) ? parsed['memories'] : []
    const candidates: ExtractedMemoryCandidate[] = []

    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      const content = typeof rec['content'] === 'string' ? rec['content'].trim() : ''
      if (!content || content.length > 500) continue
      const rawType = String(rec['memoryType'] ?? 'semantic') as MemoryType
      // 禁止自动提取产生 core 记忆（core 仅由管理员设定）
      const memoryType: MemoryType =
        MEMORY_TYPES.includes(rawType) && rawType !== 'core' ? rawType : 'semantic'
      const scopeType: MemoryScopeType = rec['scopeType'] === 'group' ? 'group' : 'user'
      const candidate: ExtractedMemoryCandidate = {
        memoryType,
        scopeType,
        content,
        ...(typeof rec['subjectKey'] === 'string' && rec['subjectKey'].trim()
          ? { subjectKey: rec['subjectKey'].trim() }
          : {}),
        ...(typeof rec['importance'] === 'number' ? { importance: rec['importance'] } : {}),
        ...(typeof rec['confidence'] === 'number' ? { confidence: rec['confidence'] } : {}),
      }

      if (rec['preference'] && typeof rec['preference'] === 'object') {
        const p = rec['preference'] as Record<string, unknown>
        const prefKey = typeof p['prefKey'] === 'string' ? p['prefKey'].trim() : ''
        const prefValue = typeof p['prefValue'] === 'string' ? p['prefValue'].trim() : ''
        if (prefKey && prefValue) {
          const polarityRaw = String(p['polarity'] ?? 'like')
          const polarity =
            polarityRaw === 'dislike' || polarityRaw === 'habit' || polarityRaw === 'constraint'
              ? polarityRaw
              : 'like'
          candidate.preference = {
            ...(typeof p['category'] === 'string' ? { category: p['category'] } : {}),
            prefKey,
            prefValue,
            polarity,
          }
        }
      }

      if (rec['relationship'] && typeof rec['relationship'] === 'object') {
        const r = rec['relationship'] as Record<string, unknown>
        const sourceEntity = typeof r['sourceEntity'] === 'string' ? r['sourceEntity'].trim() : ''
        const targetEntity = typeof r['targetEntity'] === 'string' ? r['targetEntity'].trim() : ''
        const relationType = typeof r['relationType'] === 'string' ? r['relationType'].trim() : ''
        if (sourceEntity && targetEntity && relationType) {
          candidate.relationship = {
            sourceEntity,
            targetEntity,
            relationType,
            ...(typeof r['description'] === 'string' ? { description: r['description'] } : {}),
          }
        }
      }

      candidates.push(candidate)
    }

    let profilePatch: ExtractionBatchResult['profilePatch']
    if (parsed['profile'] && typeof parsed['profile'] === 'object') {
      const prof = parsed['profile'] as Record<string, unknown>
      profilePatch = {
        ...(typeof prof['nickname'] === 'string' ? { nickname: prof['nickname'] } : {}),
        ...(typeof prof['summary'] === 'string' ? { summary: prof['summary'] } : {}),
        ...(Array.isArray(prof['traits'])
          ? { traits: prof['traits'].filter((x): x is string => typeof x === 'string') }
          : {}),
        ...(Array.isArray(prof['interests'])
          ? { interests: prof['interests'].filter((x): x is string => typeof x === 'string') }
          : {}),
        ...(typeof prof['communicationStyle'] === 'string'
          ? { communicationStyle: prof['communicationStyle'] }
          : {}),
      }
    }

    return { candidates, ...(profilePatch ? { profilePatch } : {}) }
  } catch {
    return { candidates: [] }
  }
}
