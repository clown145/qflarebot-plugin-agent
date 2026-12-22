/**
 * MemoryConsolidator：长期记忆去重、合并与偏好冲突消解。
 *
 * 借鉴 Mem0（Apache-2.0）的四动作状态机（ADD / UPDATE / DELETE / NONE），
 * 并针对 Cloudflare Workers 环境做两级工程强化：
 * 1. **第一级：零 LLM 确定性去重与冲突替换**（< 1ms CPU，100% 可靠）：
 *    - 归一化哈希完全命中 → `NONE`（幂等跳过，零多余 D1 写入）；
 *    - 显式否定/遗忘（如「我不喜欢桂花酿了」「忘掉我喜欢桂花酿」）→ 自动淘汰/删除匹配的旧记忆并清理向量索引；
 *    - 同一 `subjectKey` / `prefKey`（如 `preference:drink`）出现新偏好 → 创建新记忆并将旧记忆标记 `superseded`，
 *      同时从向量库同步移除旧向量，确保「更新偏好后旧记忆绝不持续干扰回复」。
 * 2. **第二级：LLM 语义合并决策（可选增强）**：
 *    - 当作用域内存在高度相似但文本不同的旧记忆且传入了 `llm` 服务时，将候选映射为整数编号 `0..k-1`（防止模型幻觉篡改 UUID），
 *      由模型判定 `ADD` / `UPDATE` / `DELETE` / `NONE`；调用超时或失败时安全回落第一级确定性结果。
 */
import type { Logger } from '@qqbot/sdk'
import { callLLM } from '../llm/client.js'
import type { LLMService } from '../llm/contract.js'
import { computeBm25Scores } from '../shared/retrieval.js'
import { defaultMemoryPolicy, type MemoryPolicy } from './policy.js'
import { hashNormalizedMemory, type MemoryStore } from './store.js'
import type {
  MemoryActor,
  MemoryCreateInput,
  MemoryRecord,
  MemoryScopeType,
  MemoryType,
} from './types.js'

export interface ExtractedMemoryCandidate {
  memoryType: MemoryType
  content: string
  scopeType?: MemoryScopeType
  subjectKey?: string
  importance?: number
  confidence?: number
  actionHint?: 'upsert' | 'retract'
  retractTarget?: string
  preference?: {
    category?: string
    prefKey: string
    prefValue: string
    polarity?: 'like' | 'dislike' | 'habit' | 'constraint'
  }
  relationship?: {
    sourceEntity: string
    targetEntity: string
    relationType: string
    description?: string
    affinity?: number
    trust?: number
  }
}

export interface ConsolidationOutcome {
  added: MemoryRecord[]
  updated: MemoryRecord[]
  supersededIds: string[]
  deletedIds: string[]
  skippedCount: number
}

const CONSOLIDATION_SYSTEM_PROMPT = [
  '你是长期记忆合并管理器。对比「已有记忆」与「新提取事实」，为每条新事实输出 JSON 动作。',
  '只允许四种动作：',
  '- "NONE": 新事实与某条已有记忆含义重复，无需修改；',
  '- "UPDATE": 新事实补充、修正或更新了某条已有记忆（提供 targetIndex 与合并后的 text）；',
  '- "DELETE": 新事实明确推翻或要求忘记某条已有记忆（提供 targetIndex）；',
  '- "ADD": 全新事实，不与任何已有记忆重复或冲突（提供 text）。',
  '注意：targetIndex 必须取自输入列表中的整数编号，绝不编造编号。',
  '严格只输出 JSON 对象：{"decisions":[{"action":"ADD|UPDATE|DELETE|NONE","targetIndex":0,"text":"..."}]}',
].join('\n')

export class MemoryConsolidator {
  private readonly policy: MemoryPolicy

  constructor(
    private readonly store: MemoryStore,
    options: { policy?: MemoryPolicy; logger?: Logger } = {},
  ) {
    this.policy = options.policy ?? defaultMemoryPolicy
    this.logger = options.logger
  }

  private readonly logger?: Logger

  async consolidate(input: {
    actor: MemoryActor
    candidates: readonly ExtractedMemoryCandidate[]
    source?: MemoryCreateInput['source']
    sourceType?: MemoryCreateInput['sourceType']
    llm?: LLMService | null
    model?: string
  }): Promise<ConsolidationOutcome> {
    const outcome: ConsolidationOutcome = {
      added: [],
      updated: [],
      supersededIds: [],
      deletedIds: [],
      skippedCount: 0,
    }
    if (input.candidates.length === 0) return outcome

    for (const candidate of input.candidates) {
      const text = candidate.content.trim()
      if (!text && candidate.actionHint !== 'retract') continue

      // 1. 处理显式撤销/遗忘（如「我不喜欢桂花酿了」「忘掉桂花酿」）
      if (candidate.actionHint === 'retract' && candidate.retractTarget) {
        const removed = await this.retractMatchingMemories(
          input.actor,
          candidate.retractTarget,
          candidate.subjectKey,
        )
        outcome.deletedIds.push(...removed)
        continue
      }

      // 2. 权限与作用域强制收敛
      let safeInput: MemoryCreateInput
      try {
        safeInput = this.policy.enforceCreateInput(input.actor, {
          userId: input.actor.userId,
          scopeType: candidate.scopeType ?? 'user',
          scopeId:
            candidate.scopeType === 'global'
              ? 'bot'
              : candidate.scopeType === 'group'
                ? input.actor.targetId
                : input.actor.userId,
          memoryType: candidate.memoryType,
          content: text,
          ...(candidate.subjectKey ? { subjectKey: candidate.subjectKey } : {}),
          sourceType: input.sourceType ?? 'extracted',
          ...(candidate.importance !== undefined ? { importance: candidate.importance } : {}),
          ...(candidate.confidence !== undefined ? { confidence: candidate.confidence } : {}),
          ...(input.source ? { source: input.source } : {}),
          ...(candidate.preference ? { preference: candidate.preference } : {}),
          ...(candidate.relationship ? { relationship: candidate.relationship } : {}),
        })
      } catch (error) {
        this.logger?.debug('记忆候选未通过策略授权，已跳过', {
          reason: error instanceof Error ? error.message : String(error),
        })
        outcome.skippedCount += 1
        continue
      }

      // 3. 快速归一化哈希精确去重（零模型调用、零多余写入）
      const hash = await hashNormalizedMemory(safeInput.content)
      const exact = await this.store.findByHash(
        safeInput.scopeType,
        safeInput.scopeId,
        hash,
        safeInput.privacyLevel,
      )
      if (exact) {
        outcome.skippedCount += 1
        continue
      }

      // 4. 结构化偏好与同主题（subjectKey / prefKey）确定性冲突淘汰
      const conflictingIds = await this.findDeterministicConflicts(safeInput)
      if (conflictingIds.length > 0) {
        const created = await this.store.createMemory(safeInput, input.actor.userId)
        outcome.added.push(created)
        for (const oldId of conflictingIds) {
          if (oldId === created.id) continue
          await this.store.supersedeMemory(oldId, created.id, input.actor.userId, 'subject_conflict_superseded')
          outcome.supersededIds.push(oldId)
        }
        continue
      }

      // 5. 若有 LLM 服务，对同作用域高相似现有记忆执行 Mem0 语义合并
      const similar = await this.findSimilarInSameScope(safeInput)
      if (similar.length > 0 && input.llm && input.model) {
        const applied = await this.tryLlmConsolidation({
          llm: input.llm,
          model: input.model,
          actor: input.actor,
          safeInput,
          similar,
          outcome,
        })
        if (applied) continue
      }

      // 6. 默认新增记忆
      const created = await this.store.createMemory(safeInput, input.actor.userId)
      outcome.added.push(created)
    }

    return outcome
  }

  private async retractMatchingMemories(
    actor: MemoryActor,
    targetKeyword: string,
    subjectKey?: string,
  ): Promise<string[]> {
    const scopes = this.policy.resolveReadableScopes(actor)
    const active = await this.store.listAuthorizedActiveMemories(scopes, 200)
    const kw = targetKeyword.trim().toLowerCase()
    const deleted: string[] = []

    for (const mem of active) {
      if (!this.policy.authorizeMutation(actor, mem).allowed) continue
      const matchText = kw.length >= 2 && mem.content.toLowerCase().includes(kw)
      const matchSubject = Boolean(subjectKey && mem.subjectKey === subjectKey && mem.content.toLowerCase().includes(kw))
      if (matchText || matchSubject) {
        await this.store.deleteMemory(mem.id, actor.userId)
        deleted.push(mem.id)
      }
    }
    return deleted
  }

  private async findDeterministicConflicts(safeInput: MemoryCreateInput): Promise<string[]> {
    const conflicts = new Set<string>()

    // A. 结构化偏好表同 prefKey 冲突（例如同为 drink / favorite_drink，新值替换旧值，或喜欢变讨厌）
    if (safeInput.preference?.prefKey) {
      const existingPrefs = await this.store.findPreferencesByKey(
        safeInput.userId,
        safeInput.preference.prefKey,
        safeInput.scopeType,
        safeInput.scopeId,
      )
      for (const pref of existingPrefs) {
        if (
          pref.prefValue.toLowerCase() !== safeInput.preference.prefValue.toLowerCase() ||
          pref.polarity !== (safeInput.preference.polarity ?? 'like')
        ) {
          conflicts.add(pref.memoryId)
        }
      }
    }

    // B. 同作用域同 subjectKey 排他主题冲突（如 `preference:favorite_drink`、`fact:study_location`）
    if (safeInput.subjectKey) {
      const sameScope = await this.store.queryMemories({
        scopeType: safeInput.scopeType,
        scopeId: safeInput.scopeId,
        status: 'active',
        limit: 100,
      })
      for (const mem of sameScope) {
        if (
          mem.subjectKey === safeInput.subjectKey &&
          mem.privacyLevel === safeInput.privacyLevel &&
          mem.content.trim() !== safeInput.content.trim()
        ) {
          conflicts.add(mem.id)
        }
      }
    }

    return [...conflicts]
  }

  private async findSimilarInSameScope(safeInput: MemoryCreateInput): Promise<MemoryRecord[]> {
    const pool = await this.store.queryMemories({
      scopeType: safeInput.scopeType,
      scopeId: safeInput.scopeId,
      status: 'active',
      limit: 80,
    })
    const samePrivacy = pool.filter((m) => m.privacyLevel === safeInput.privacyLevel)
    if (samePrivacy.length === 0) return []
    const scores = computeBm25Scores(
      safeInput.content,
      samePrivacy.map((m) => ({ id: m.id, text: m.content })),
    )
    return samePrivacy
      .filter((m) => (scores.get(m.id) ?? 0) >= 0.42)
      .sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0))
      .slice(0, 5)
  }

  private async tryLlmConsolidation(input: {
    llm: LLMService
    model: string
    actor: MemoryActor
    safeInput: MemoryCreateInput
    similar: MemoryRecord[]
    outcome: ConsolidationOutcome
  }): Promise<boolean> {
    try {
      const indexed = input.similar.map((m, index) => ({ index, text: m.content, type: m.memoryType }))
      const response = await callLLM(input.llm, {
        model: input.model,
        temperature: 0,
        timeoutMs: 10_000,
        messages: [
          { role: 'system', content: CONSOLIDATION_SYSTEM_PROMPT },
          {
            role: 'user',
            content: JSON.stringify({
              existingMemories: indexed,
              newFact: { text: input.safeInput.content, type: input.safeInput.memoryType },
            }),
          },
        ],
      })

      const parsed = extractJsonObject(response.content ?? '')
      const decisions = Array.isArray(parsed?.['decisions'])
        ? (parsed['decisions'] as Array<Record<string, unknown>>)
        : []
      if (decisions.length === 0) return false

      for (const d of decisions) {
        const action = String(d['action'] ?? '').toUpperCase()
        const idx = typeof d['targetIndex'] === 'number' ? Math.trunc(d['targetIndex']) : -1
        const target = idx >= 0 && idx < input.similar.length ? input.similar[idx] : undefined
        const nextText = typeof d['text'] === 'string' ? d['text'].trim() : ''

        if (action === 'NONE') {
          input.outcome.skippedCount += 1
          return true
        }
        if (action === 'UPDATE' && target && nextText) {
          if (!this.policy.authorizeMutation(input.actor, target).allowed) return false
          const updated = await this.store.updateMemory(
            target.id,
            { content: nextText },
            input.actor.userId,
            'llm_consolidate_update',
          )
          if (updated) input.outcome.updated.push(updated)
          return true
        }
        if (action === 'DELETE' && target) {
          if (!this.policy.authorizeMutation(input.actor, target).allowed) return false
          await this.store.deleteMemory(target.id, input.actor.userId)
          input.outcome.deletedIds.push(target.id)
          return true
        }
        if (action === 'ADD') {
          const created = await this.store.createMemory(
            { ...input.safeInput, content: nextText || input.safeInput.content },
            input.actor.userId,
          )
          input.outcome.added.push(created)
          return true
        }
      }
      return false
    } catch {
      return false
    }
  }
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  try {
    const obj = JSON.parse(trimmed.slice(start, end + 1)) as unknown
    return obj && typeof obj === 'object' && !Array.isArray(obj)
      ? (obj as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}
