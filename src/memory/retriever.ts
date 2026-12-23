/**
 * MemoryRetriever：作用域强隔离前置 + 向量语义与 BM25/CJK 关键词混合检索引擎。
 * 实现共享 `RetrievalProvider<MemoryRecord, MemoryActor>` 接口。
 */
import {
  computeBm25Scores,
  reciprocalRankFusion,
  type RetrievalHit,
  type RetrievalProvider,
  type RetrievalQuery,
} from '../shared/retrieval.js'
import { defaultMemoryPolicy, type MemoryPolicy } from './policy.js'
import { defaultMemoryRanker, type MemoryRanker } from './ranker.js'
import type { MemoryStore } from './store.js'
import type { MemoryActor, MemoryRecord } from './types.js'

/**
 * 为隐含领域概念补充检索同义词标签（使得即使在未绑定 Embedding 模型的纯词法降级模式下，
 * 诸如「我喜欢喝什么」也能精准命中「最喜欢桂花酿」，「我在哪上学」也能命中「在杭州学习机器人工程」）。
 */
export function inferSemanticTags(text: string, subjectKey?: string): string {
  const tags: string[] = []
  if (subjectKey) tags.push(subjectKey.replace(/[:_]/g, ' '))
  if (/(酿|酒|茶|咖啡|奶茶|可乐|果汁|汽水|拿铁|美式|饮品|喝)/.test(text)) {
    tags.push('drink 饮品 饮料 喝 喜欢喝')
  }
  if (/(吃|菜|火锅|烧烤|面|饭|甜品|水果|美食|辣|甜|口味)/.test(text)) {
    tags.push('food 食物 美食 吃 喜欢吃 口味')
  }
  if (/(学习|专业|大学|学院|读书|研究|工程|计算机|机器人)/.test(text)) {
    tags.push('study 专业 学习 学校 研究 职业')
  }
  if (/(住在|来自|在.{1,6}(工作|学习|生活|定居)|杭州|北京|上海|深圳|广州|成都|武汉|南京)/.test(text)) {
    tags.push('location 城市 地点 哪里 在哪')
  }
  if (/(师兄|师姐|师弟|师妹|同门|六侠|朋友|搭档|关系|称呼)/.test(text)) {
    tags.push('relationship 关系 称呼 同门 六侠')
  }
  return tags.join(' ')
}

const BROAD_RECALL_RE = /(记得|记住|喜好|喜欢什么|讨厌什么|偏好|我是谁|了解我|关于我|喝什么|吃什么)/

export class MemoryRetriever implements RetrievalProvider<MemoryRecord, MemoryActor> {
  private readonly policy: MemoryPolicy
  private readonly ranker: MemoryRanker

  constructor(
    private readonly store: MemoryStore,
    options: { policy?: MemoryPolicy; ranker?: MemoryRanker } = {},
  ) {
    this.policy = options.policy ?? defaultMemoryPolicy
    this.ranker = options.ranker ?? defaultMemoryRanker
  }

  async retrieve(
    request: RetrievalQuery,
    actor: MemoryActor,
  ): Promise<Array<RetrievalHit<MemoryRecord>>> {
    const readableScopes = this.policy.resolveReadableScopes(actor)
    if (readableScopes.length === 0 && !actor.isAdminPanel) return []

    // 1. 先按授权作用域拉取候选记忆池，并逐条二次校验 canRead（确保私聊绝不外泄群聊、跨用户零越权）
    const pool = actor.isAdminPanel
      ? await this.store.queryMemories({ status: 'active', limit: 300 })
      : (await this.store.listAuthorizedActiveMemories(readableScopes, 300)).filter((m) =>
          this.policy.canRead(actor, m),
        )

    if (pool.length === 0) return []
    const topK = request.topK ?? 8
    const queryText = request.query.trim()

    // 空查询时直接返回当前作用域内最重要的激活记忆
    if (!queryText) {
      return pool.slice(0, topK).map((m) => ({
        item: m,
        score: m.importance,
        semanticScore: 0,
        lexicalScore: 0,
        recencyScore: this.ranker.computeRecencyScore(m),
        matchReason: 'pinned' as const,
      }))
    }

    const byId = new Map(pool.map((m) => [m.id, m]))

    // 2. 词法 BM25 + 领域概念标签评分
    const enrichedQuery = `${queryText} ${inferSemanticTags(queryText)}`.trim()
    const bm25Docs = pool.map((m) => ({
      id: m.id,
      text: `${m.content} ${inferSemanticTags(m.content, m.subjectKey)}`,
    }))
    const lexicalScores = computeBm25Scores(enrichedQuery, bm25Docs)

    // 当用户主动发起泛化回忆提问（如「你还记得我的喜好吗」「还记得我喜欢喝什么吗」）时，
    // 给该用户本人的 preference / relationship / semantic 记忆保底相关性，防止措辞泛化漏召回
    if (BROAD_RECALL_RE.test(queryText)) {
      for (const m of pool) {
        if (
          m.userId === actor.userId &&
          (m.memoryType === 'preference' || m.memoryType === 'relationship' || m.memoryType === 'semantic')
        ) {
          const prev = lexicalScores.get(m.id) ?? 0
          if (prev < 0.28) lexicalScores.set(m.id, 0.28)
        }
      }
    }

    // 3. 向量语义检索（若已配置 Workers AI 或 HTTP Embedding）
    const semanticScores = new Map<string, number>()
    try {
      const queryVec = await this.store.embeddingProvider.embedQuery(queryText, {
        ...(request.signal ? { signal: request.signal } : {}),
      })
      if (queryVec && queryVec.length > 0) {
        const allowedScopes = actor.isAdminPanel
          ? [
              ...new Map(
                pool.map((m) => [`${m.scopeType}:${m.scopeId}`, { scopeType: m.scopeType, scopeId: m.scopeId }]),
              ).values(),
            ]
          : this.policy.toVectorFilterScopes(actor)

        const vectorMatches = await this.store.vectorStore.query(
          queryVec,
          { namespace: 'memory', allowedScopes },
          Math.min(50, topK * 4),
        )
        for (const match of vectorMatches) {
          const record = byId.get(match.id)
          // 必须存在于已通过 canRead 审核的活跃池中（已删除/已替换/私聊隔离的向量即使残留也绝不放行）
          if (!record) continue
          semanticScores.set(match.id, Math.max(0, Math.min(1, match.score)))
        }
      }
    } catch {
      // 向量检索故障隔离：自动降级为纯词法混合排序，绝不中断正常对话
    }

    // 4. RRF（Reciprocal Rank Fusion）合并两路排序列表
    const semanticRanked = [...semanticScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id)
    const lexicalRanked = [...lexicalScores.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id)

    const rrf = reciprocalRankFusion([
      { weight: semanticRanked.length > 0 ? 0.6 : 0, ids: semanticRanked },
      { weight: 0.4, ids: lexicalRanked },
    ])

    // 5. 交给 MemoryRanker 做多维重排序
    const scoredCandidates = pool.map((memory) => ({
      memory,
      rrfScore: rrf.get(memory.id) ?? 0,
      semanticScore: semanticScores.get(memory.id) ?? 0,
      lexicalScore: lexicalScores.get(memory.id) ?? 0,
    }))

    return this.ranker.rank(scoredCandidates, {
      topK,
      ...(request.minScore !== undefined ? { minScore: request.minScore } : {}),
    })
  }
}
