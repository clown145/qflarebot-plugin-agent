/**
 * MemoryRanker：综合相关性（语义 + 词法 RRF）、重要性、置信度与类型感知时效衰减重排序。
 */
import type { RetrievalHit } from '../shared/retrieval.js'
import type { MemoryRecord, MemoryType } from './types.js'

const DAY_MS = 24 * 3600 * 1000
const LN2 = Math.LN2

/**
 * 不同记忆类型的半衰期（天）：
 * - Core（身份/门派背景）：几乎不随时间衰减（10 年）
 * - Relationship（人物关系）：长期稳定（365 天）
 * - Preference（个人喜好，如最喜欢桂花酿）：长期稳定（240 天，第 30 天仍保持 >0.91 时效分）
 * - Semantic / Procedural（客观事实与操作经验）：中长期稳定（180 天）
 * - Episodic（具体事件）：随时间自然衰减较快（60 天）
 */
const HALF_LIFE_DAYS: Record<MemoryType, number> = {
  core: 3650,
  relationship: 365,
  preference: 240,
  semantic: 180,
  procedural: 180,
  episodic: 60,
}

export interface RawMemoryCandidateScore {
  memory: MemoryRecord
  rrfScore: number
  semanticScore: number
  lexicalScore: number
}

export class MemoryRanker {
  computeRecencyScore(memory: Pick<MemoryRecord, 'memoryType' | 'updatedAt'>, now = Date.now()): number {
    const ageDays = Math.max(0, (now - memory.updatedAt) / DAY_MS)
    const halfLife = HALF_LIFE_DAYS[memory.memoryType] ?? 180
    return Math.exp((-LN2 * ageDays) / halfLife)
  }

  rank(
    candidates: readonly RawMemoryCandidateScore[],
    options: { now?: number; topK?: number; minScore?: number } = {},
  ): Array<RetrievalHit<MemoryRecord>> {
    const now = options.now ?? Date.now()
    const minScore = options.minScore ?? 0.12
    const topK = options.topK ?? 8

    const hits: Array<RetrievalHit<MemoryRecord>> = []

    for (const item of candidates) {
      const { memory, rrfScore, semanticScore, lexicalScore } = item
      const recencyScore = this.computeRecencyScore(memory, now)

      // 综合相关性：兼顾 RRF 排名融合与原始语义/词法峰值，避免单一通道高置信匹配被稀释
      const directBest = Math.max(semanticScore, lexicalScore)
      const relevance = rrfScore > 0 ? 0.55 * rrfScore + 0.45 * directBest : directBest

      const hasQueryMatch = semanticScore > 0.08 || lexicalScore > 0.05
      const isCorePinned = memory.memoryType === 'core' && memory.importance >= 0.7

      if (!hasQueryMatch && !isCorePinned) continue

      const baseScore =
        0.56 * relevance +
        0.22 * memory.importance +
        0.12 * recencyScore +
        0.10 * memory.confidence +
        (isCorePinned ? 0.15 : 0)

      if (baseScore < minScore) continue

      const matchReason: RetrievalHit<MemoryRecord>['matchReason'] =
        semanticScore > 0.08 && lexicalScore > 0.05
          ? 'hybrid'
          : semanticScore > 0.08
            ? 'semantic'
            : lexicalScore > 0.05
              ? 'lexical'
              : 'pinned'

      hits.push({
        item: memory,
        score: Number(Math.min(1, baseScore).toFixed(4)),
        semanticScore: Number(semanticScore.toFixed(4)),
        lexicalScore: Number(lexicalScore.toFixed(4)),
        recencyScore: Number(recencyScore.toFixed(4)),
        matchReason,
      })
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score
      return b.item.updatedAt - a.item.updatedAt
    })

    return hits.slice(0, topK)
  }
}

export const defaultMemoryRanker = new MemoryRanker()
