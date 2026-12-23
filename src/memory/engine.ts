/**
 * MemoryEngine：统一组装 MemoryStore、MemoryPolicy、MemoryRanker、MemoryRetriever、
 * MemoryConsolidator、MemoryExtractor 与 MemoryContextBuilder，供对话编排（`run.ts`）、
 * 后台低频提取（`index.ts` cron / `waitUntil`）及管理页路由统一调用。
 */
import type { Logger, PluginContext, PluginDB } from '@qqbot/sdk'
import type { LLMService } from '../llm/contract.js'
import {
  createEmbeddingProvider,
  createVectorStore,
  type EmbeddingProvider,
  type VectorStore,
} from '../shared/retrieval.js'
import { MemoryConsolidator } from './consolidator.js'
import { MemoryContextBuilder, type BuiltMemoryContext } from './context-builder.js'
import {
  evaluateExtractionSignal,
  extractExplicitCandidates,
  MemoryExtractor,
} from './extractor.js'
import { MemoryPolicy } from './policy.js'
import { MemoryRanker } from './ranker.js'
import { MemoryRetriever } from './retriever.js'
import { MemoryStore } from './store.js'
import type { MemoryActor, MemorySettings } from './types.js'

export interface MemoryEngine {
  readonly settings: MemorySettings
  readonly store: MemoryStore
  readonly policy: MemoryPolicy
  readonly ranker: MemoryRanker
  readonly retriever: MemoryRetriever
  readonly consolidator: MemoryConsolidator
  readonly extractor: MemoryExtractor
  readonly contextBuilder: MemoryContextBuilder
  readonly embeddingProvider: EmbeddingProvider
  readonly vectorStore: VectorStore

  /** 在装配 LLM 消息前检索并构建当前对话授权可见的 `<long_term_memory>` 块 */
  buildPromptContext(input: {
    actor: MemoryActor
    query: string
    signal?: AbortSignal
  }): Promise<BuiltMemoryContext>

  /**
   * 对话完成后的记忆写入管道：
   * - 显式「记住 / 忘掉 / 偏好变更」立即做确定性提取与去重落库（确保下一秒重启也能召回）；
   * - 其余有长期信号的长对话压入 `{memory_queue}`，由后台 `cron` 低频合并调用 LLM 提取，避免每条群消息都调模型。
   */
  ingestCompletedTurn(input: {
    actor: MemoryActor
    conversation: string
    userText: string
    assistantText?: string
    toolSummary?: string
    messageId?: string
    llm?: LLMService | null
    model?: string
  }): Promise<{ immediateSaved: number; queued: boolean }>

  /** 消费到期的异步提取队列（在 `cron` 中低频调用） */
  flushExtractionQueue(input: {
    llm: LLMService
    model: string
    deadline?: number
    limit?: number
  }): Promise<{ batches: number; added: number; updated: number }>
}

export async function createMemoryEngine(input: {
  db: PluginDB
  ai?: unknown
  logger?: Logger
}): Promise<MemoryEngine> {
  const probeStore = new MemoryStore(input.db, { ...(input.logger ? { logger: input.logger } : {}) })
  const settings = await probeStore.getSettings().catch(() => probeStore.getSettings())

  const embeddingProvider = createEmbeddingProvider({
    mode: settings.embeddingProvider,
    model: settings.embeddingModel,
    ai: input.ai,
    httpConfig: settings.embeddingConfig,
  })

  const vectorConfigMap: Record<string, string> = {}
  for (const [k, v] of Object.entries(settings.vectorConfig)) {
    if (typeof v === 'string' && v.trim()) vectorConfigMap[k] = v.trim()
  }
  const vectorStore = createVectorStore(input.db, {
    provider: settings.vectorProvider,
    config: vectorConfigMap,
  })

  const policy = new MemoryPolicy()
  const ranker = new MemoryRanker()
  const store = new MemoryStore(input.db, {
    embeddingProvider,
    vectorStore,
    ...(input.logger ? { logger: input.logger } : {}),
  })
  const retriever = new MemoryRetriever(store, { policy, ranker })
  const consolidator = new MemoryConsolidator(store, {
    policy,
    ...(input.logger ? { logger: input.logger } : {}),
  })
  const extractor = new MemoryExtractor(input.logger)
  const contextBuilder = new MemoryContextBuilder()

  const flushExtractionQueue: MemoryEngine['flushExtractionQueue'] = async ({
    llm,
    model,
    deadline,
    limit = 2,
  }) => {
    if (!settings.enabled || !settings.autoExtract) {
      return { batches: 0, added: 0, updated: 0 }
    }
    const due = await store.claimDueQueues(Date.now(), settings.extractIntervalTurns, limit)
    let batches = 0
    let added = 0
    let updated = 0

    for (const item of due) {
      if (deadline !== undefined && Date.now() + 8_000 >= deadline) break
      const lastTurn = item.turns[item.turns.length - 1]
      if (!lastTurn) continue

      const extracted = await extractor.extractWithLLM({
        llm,
        model,
        scene: item.scene,
        turns: item.turns,
      })
      batches += 1

      // 按最后发言人身份做授权校验（群内多人的个人事实只归属对应单人发言时才落个人作用域）
      const uniqueSpeakers = [...new Set(item.turns.map((t) => t.userId).filter(Boolean))]
      const primarySpeaker = uniqueSpeakers.length === 1 ? uniqueSpeakers[0]! : lastTurn.userId
      const actor: MemoryActor = {
        userId: primarySpeaker,
        userName: lastTurn.userName,
        scene: (item.scene as MemoryActor['scene']) || 'unknown',
        targetId: item.targetId,
      }

      // 多人混杂的群聊批次中，仅允许提取群共享事件（group），避免把 A 的偏好错记到 B 名下
      const safeCandidates =
        uniqueSpeakers.length > 1
          ? extracted.candidates.filter((c) => c.scopeType === 'group')
          : extracted.candidates

      if (safeCandidates.length > 0) {
        const outcome = await consolidator.consolidate({
          actor,
          candidates: safeCandidates,
          sourceType: 'extracted',
          source: {
            conversation: item.conversation,
            scene: item.scene,
            targetId: item.targetId,
            userId: primarySpeaker,
            excerpt: item.turns.map((t) => t.userText).join(' / ').slice(0, 400),
          },
          llm,
          model,
        })
        added += outcome.added.length
        updated += outcome.updated.length
      }

      if (uniqueSpeakers.length === 1 && extracted.profilePatch && (item.scene === 'c2c' || item.scene === 'guild_dm')) {
        await store
          .upsertUserProfile({
            userId: primarySpeaker,
            ...(lastTurn.userName ? { nickname: lastTurn.userName } : {}),
            ...extracted.profilePatch,
          })
          .catch(() => undefined)
      }
    }

    return { batches, added, updated }
  }

  return {
    settings,
    store,
    policy,
    ranker,
    retriever,
    consolidator,
    extractor,
    contextBuilder,
    embeddingProvider,
    vectorStore,

    async buildPromptContext({ actor, query, signal }) {
      if (!settings.enabled) {
        return { block: '', usedTokens: 0, includedMemoryIds: [] }
      }
      const readableScopes = policy.resolveReadableScopes(actor)
      const [hits, userProfile, relationships] = await Promise.all([
        retriever.retrieve(
          {
            query,
            topK: settings.maxInjectedMemories,
            ...(signal ? { signal } : {}),
          },
          actor,
        ),
        // 私聊或同用户群聊时取该用户本人画像（群聊中绝不注入私聊私密摘要，只展示非敏感昵称/兴趣）
        actor.userId && actor.userId !== 'scheduler' && (actor.scene === 'c2c' || actor.scene === 'guild_dm')
          ? store.getUserProfile(actor.userId).catch(() => null)
          : Promise.resolve(null),
        store.listRelationshipsForScopes(readableScopes, 5).catch(() => []),
      ])

      return contextBuilder.build({
        hits,
        userProfile,
        relationships,
        tokenBudget: settings.tokenBudget,
        maxItems: settings.maxInjectedMemories,
      })
    },

    async ingestCompletedTurn({
      actor,
      conversation,
      userText,
      assistantText,
      toolSummary,
      messageId,
      llm,
      model,
    }) {
      if (!settings.enabled) return { immediateSaved: 0, queued: false }
      if (!actor.userId || actor.userId === 'scheduler') return { immediateSaved: 0, queued: false }

      // 记录活跃用户表
      await store
        .touchUser({
          userId: actor.userId,
          ...(actor.userName ? { displayName: actor.userName } : {}),
          scene: actor.scene,
        })
        .catch(() => undefined)

      if ((actor.scene === 'group' || actor.scene === 'guild') && !settings.extractInGroup) {
        // 即使关闭群自动提取，用户显式说「小满，记住……」仍然响应
        const sig = evaluateExtractionSignal(userText)
        if (!sig.explicitImmediate) return { immediateSaved: 0, queued: false }
      }

      const signal = evaluateExtractionSignal(userText)
      if (!signal.worthExtracting) return { immediateSaved: 0, queued: false }

      // 1. 显式记忆指令与明确偏好语句：立即通过确定性提取器 + 合并器落库
      let immediateSaved = 0
      const explicitCandidates = extractExplicitCandidates(userText, actor.userName)
      if (explicitCandidates.length > 0) {
        const res = await consolidator.consolidate({
          actor,
          candidates: explicitCandidates,
          sourceType: 'explicit',
          source: {
            conversation,
            scene: actor.scene,
            targetId: actor.targetId,
            userId: actor.userId,
            ...(messageId ? { messageId } : {}),
            excerpt: userText.slice(0, 400),
          },
          llm: null, // 即时路径零额外 LLM 调用，100% 确定性低延迟
        })
        immediateSaved = res.added.length + res.updated.length + res.deletedIds.length
      }

      // 2. 开启自动提取且当前语句尚未被确定性规则完全吸收时，入队等待低频 LLM 提取
      if (settings.autoExtract && explicitCandidates.length === 0) {
        const count = await store.enqueueConversationTurn({
          conversation,
          scene: actor.scene,
          targetId: actor.targetId,
          turn: {
            userId: actor.userId,
            userName: actor.userName ?? '',
            userText: userText.slice(0, 1000),
            ...(assistantText ? { assistantText: assistantText.slice(0, 300) } : {}),
            ...(toolSummary ? { toolSummary: toolSummary.slice(0, 300) } : {}),
            timestamp: Date.now(),
          },
        })
        // 达到批处理轮数阈值且手头已有 llm 时可顺手在后台 waitUntil 中消费一批
        if (llm && model && count >= settings.extractIntervalTurns) {
          await flushExtractionQueue({ llm, model, limit: 1 }).catch(() => undefined)
        }
        return { immediateSaved, queued: true }
      }

      return { immediateSaved, queued: false }
    },

    flushExtractionQueue,
  }
}

export function createMemoryEngineFromContext<C>(ctx: PluginContext<C>): Promise<MemoryEngine> {
  return createMemoryEngine({
    db: ctx.db,
    ai: ctx.ai,
    logger: ctx.logger,
  })
}
