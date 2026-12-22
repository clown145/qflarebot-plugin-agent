/**
 * 认知基础设施共享检索与向量层（Memory Engine V1.0 与 RAG Engine V1.2 共用）。
 *
 * 设计约束（基于 QFlareBot 运行时源码审计）：
 * 1. QFlareBot 插件上下文 `PluginContext` 当前暴露 `db`、`kv`、`r2`、`ai?`，**未暴露** `ctx.vectorize`。
 *    因此绝不能假设 `ctx.vectorize` 存在，必须通过可替换的 `VectorStore` 接口抽象：
 *    - `D1VectorStore`（默认，零外部依赖）：D1 先按作用域强过滤，再在 V8 内用 `Float32Array` 精确算余弦相似度，删除记忆时同步强一致清理索引。
 *    - `VectorizeHttpStore`：通过 Cloudflare Vectorize v2 HTTP API 接入独立远程向量索引。
 *    - `PgVectorHttpStore`：通过 Supabase / PostgREST RPC 接入 PostgreSQL `pgvector` HNSW 检索。
 * 2. `qflarebot-plugin-llm` 的 `LLMService` 仅暴露 `chat/stream/image/stt/tts/ping`，不提供 `embed`。
 *    因此 `EmbeddingProvider` 优先支持原生 `ctx.ai`（Workers AI，如 `@cf/baai/bge-m3`）与兼容 OpenAI `/v1/embeddings` 的 HTTP 接口；
 *    均不可用时优雅退化为 `NullEmbeddingProvider`，由上层混合检索引擎自动无缝回落至 BM25 + CJK n-gram 词法检索。
 */
import type { PluginDB } from '@qqbot/sdk'
import { validateFetchUrl } from '../tools/http/url-safety.js'

export type VectorNamespace = 'memory' | 'rag'

export interface EmbeddingProviderStatus {
  available: boolean
  provider: 'workers-ai' | 'openai-http' | 'none'
  model: string
  dimensions?: number
  reason?: string
}

export interface EmbeddingOptions {
  signal?: AbortSignal
  timeoutMs?: number
}

export interface EmbeddingProvider {
  readonly providerType: 'workers-ai' | 'openai-http' | 'none'
  readonly model: string
  status(): Promise<EmbeddingProviderStatus>
  embedTexts(texts: readonly string[], options?: EmbeddingOptions): Promise<number[][]>
  embedQuery(text: string, options?: EmbeddingOptions): Promise<number[] | null>
}

export interface AllowedVectorScope {
  scopeType: 'user' | 'group' | 'global'
  scopeId: string
  allowedPrivacyLevels?: readonly string[]
}

export interface VectorScopeFilter {
  namespace: VectorNamespace
  allowedScopes: readonly AllowedVectorScope[]
}

export interface VectorRecord {
  id: string
  namespace: VectorNamespace
  scopeType: 'user' | 'group' | 'global'
  scopeId: string
  privacyLevel: string
  model: string
  vector: readonly number[]
  metadata?: Record<string, string | number | boolean>
}

export interface VectorMatch {
  id: string
  score: number
  scopeType: string
  scopeId: string
  privacyLevel: string
}

export interface VectorStoreStatus {
  available: boolean
  provider: 'd1' | 'vectorize-http' | 'pgvector-http'
  indexedCount: number
  dimensions?: number
  model?: string
  detail?: string
}

export interface VectorStore {
  readonly providerType: 'd1' | 'vectorize-http' | 'pgvector-http'
  upsert(records: readonly VectorRecord[]): Promise<void>
  query(
    queryVector: readonly number[],
    filter: VectorScopeFilter,
    topK: number,
  ): Promise<VectorMatch[]>
  delete(ids: readonly string[], namespace?: VectorNamespace): Promise<number>
  status(namespace?: VectorNamespace): Promise<VectorStoreStatus>
}

export interface RetrievalQuery {
  query: string
  topK?: number
  minScore?: number
  signal?: AbortSignal
}

export interface RetrievalHit<T> {
  item: T
  score: number
  semanticScore: number
  lexicalScore: number
  recencyScore?: number
  matchReason: 'hybrid' | 'semantic' | 'lexical' | 'pinned'
}

/** Memory Engine 与未来 RAG Engine 共用的统一检索接口（数据生命周期与权限由各自实现独立控制） */
export interface RetrievalProvider<T, TScope = unknown> {
  retrieve(query: RetrievalQuery, scope: TScope): Promise<Array<RetrievalHit<T>>>
}

// ---------------------------------------------------------------- 数学与分词工具

/** 归一化为单位向量，使后续点积等价于余弦相似度，且防止不同模型模长差异污染分数 */
export function normalizeVector(input: readonly number[]): number[] {
  let normSq = 0
  for (let i = 0; i < input.length; i++) {
    const v = Number(input[i] ?? 0)
    if (Number.isFinite(v)) normSq += v * v
  }
  if (normSq <= 1e-12) return input.map(() => 0)
  const inv = 1 / Math.sqrt(normSq)
  return input.map((v) => {
    const n = Number(v ?? 0)
    return Number.isFinite(n) ? Number((n * inv).toFixed(6)) : 0
  })
}

/** 精确余弦相似度（输入已归一化时退化为 O(d) 点积，未归一化时亦自动兜底） */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const va = a[i] ?? 0
    const vb = b[i] ?? 0
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  if (normA <= 1e-12 || normB <= 1e-12) return 0
  return dot / Math.sqrt(normA * normB)
}

const CJK_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/
const WORD_TOKEN_RE = /[a-z0-9_#@.-]{2,}|[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]+/gi

const ZH_STOP_CHARS = new Set([
  '的', '了', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那', '有', '和',
  '与', '就', '都', '而', '及', '着', '或', '把', '被', '让', '给', '向', '从', '到',
  '吗', '呢', '吧', '啊', '呀', '哦', '嘛', '么', '个', '什么', '怎么', '小满',
])

/**
 * 中英混合免依赖分词：
 * - 英文/数字连续词保留完整词元（小写）；
 * - 中文连续片段同时提取二元切分（bigram）与有效单字（unigram），保证「桂花酿」「浩然酒中仙」「机器人工程」等专名精准命中。
 */
export function tokenizeForSearch(text: string): string[] {
  const cleaned = text.trim().toLowerCase()
  if (!cleaned) return []
  const tokens: string[] = []
  const matches = cleaned.match(WORD_TOKEN_RE) ?? []
  for (const segment of matches) {
    if (!CJK_CHAR_RE.test(segment)) {
      if (segment.length >= 2) tokens.push(segment)
      continue
    }
    if (segment.length <= 4 && !ZH_STOP_CHARS.has(segment)) {
      tokens.push(segment)
    }
    for (let i = 0; i < segment.length - 1; i++) {
      const bi = segment.slice(i, i + 2)
      if (!ZH_STOP_CHARS.has(bi)) tokens.push(bi)
    }
    for (const ch of segment) {
      if (!ZH_STOP_CHARS.has(ch)) tokens.push(ch)
    }
  }
  return tokens
}

/**
 * 轻量级 BM25 + 精确短语加权评分（零外部依赖，兼容 Cloudflare Workers 10ms CPU 预算）。
 */
export function computeBm25Scores(
  query: string,
  documents: ReadonlyArray<{ id: string; text: string }>,
  options: { k1?: number; b?: number } = {},
): Map<string, number> {
  const scores = new Map<string, number>()
  const queryTokens = [...new Set(tokenizeForSearch(query))]
  const trimmedQuery = query.trim().toLowerCase()
  if (documents.length === 0 || (queryTokens.length === 0 && !trimmedQuery)) return scores

  const k1 = options.k1 ?? 1.2
  const b = options.b ?? 0.75
  const docTokensList: Array<{ id: string; lower: string; counts: Map<string, number>; len: number }> = []
  const docFreq = new Map<string, number>()
  let totalLen = 0

  for (const doc of documents) {
    const lower = doc.text.toLowerCase()
    const toks = tokenizeForSearch(lower)
    const counts = new Map<string, number>()
    for (const t of toks) counts.set(t, (counts.get(t) ?? 0) + 1)
    for (const uniqueTok of counts.keys()) {
      docFreq.set(uniqueTok, (docFreq.get(uniqueTok) ?? 0) + 1)
    }
    const len = Math.max(1, toks.length)
    totalLen += len
    docTokensList.push({ id: doc.id, lower, counts, len })
  }

  const avgLen = Math.max(1, totalLen / documents.length)
  const N = documents.length

  for (const doc of docTokensList) {
    let raw = 0
    for (const qt of queryTokens) {
      const tf = doc.counts.get(qt) ?? 0
      if (tf === 0) continue
      const df = docFreq.get(qt) ?? 0
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5))
      const weight = qt.length >= 2 ? 1.25 : 0.65
      const num = tf * (k1 + 1)
      const denom = tf + k1 * (1 - b + b * (doc.len / avgLen))
      raw += idf * (num / denom) * weight
    }
    // 完整查询短语直命加分
    if (trimmedQuery.length >= 2 && doc.lower.includes(trimmedQuery)) {
      raw += 2.5
    }
    if (raw > 0) {
      // 压缩到 (0, 1) 区间便于与语义分融合展示
      scores.set(doc.id, raw / (raw + 3.0))
    }
  }
  return scores
}

/** Reciprocal Rank Fusion（借鉴 pgvector / OpenClaw 混合检索融合公式 `1 / (k + rank)`） */
export function reciprocalRankFusion(
  rankedLists: ReadonlyArray<{ weight: number; ids: readonly string[] }>,
  k = 60,
): Map<string, number> {
  const fused = new Map<string, number>()
  let maxPossible = 0
  for (const list of rankedLists) {
    if (list.ids.length > 0 && list.weight > 0) {
      maxPossible += list.weight * (1 / (k + 1))
    }
    for (let index = 0; index < list.ids.length; index++) {
      const id = list.ids[index]!
      const prev = fused.get(id) ?? 0
      fused.set(id, prev + list.weight * (1 / (k + index + 1)))
    }
  }
  if (maxPossible > 0) {
    for (const [id, score] of fused) {
      fused.set(id, Math.min(1, score / maxPossible))
    }
  }
  return fused
}

// ---------------------------------------------------------------- 安全 HTTP 辅助（SSRF + 逐跳校验 + 密钥脱敏）

const MAX_REDIRECT_HOPS = 3

export async function safeJsonFetch(
  url: string,
  init: RequestInit & { timeoutMs?: number; redactSecrets?: readonly string[] },
): Promise<{ status: number; headers: Headers; text: string }> {
  const { timeoutMs = 10_000, redactSecrets = [], ...rest } = init
  let currentUrl = url
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(rest.signal?.reason)
  if (rest.signal) {
    if (rest.signal.aborted) throw new Error('请求已取消')
    rest.signal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(() => controller.abort(new Error(`请求超时（${timeoutMs}ms）`)), timeoutMs)

  const scrub = (msg: string): string => {
    let out = msg
    for (const secret of redactSecrets) {
      if (secret && secret.length >= 4) out = out.split(secret).join('[REDACTED]')
    }
    return out
  }

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const urlErr = validateFetchUrl(currentUrl)
      if (urlErr) throw new Error(`URL 安全拦截：${urlErr}`)

      const res = await fetch(currentUrl, {
        ...rest,
        redirect: 'manual',
        signal: controller.signal,
      })

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')
        if (!location) throw new Error(`HTTP ${res.status} 重定向缺少 Location`)
        if (hop === MAX_REDIRECT_HOPS) throw new Error('重定向次数超过安全上限')
        const nextUrl = new URL(location, currentUrl).toString()
        // 跨域重定向时剥离敏感鉴权头，防止凭证泄露给第三方主机
        if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
          throw new Error('禁止跨源重定向携带鉴权凭证')
        }
        currentUrl = nextUrl
        continue
      }

      const text = scrub(await res.text())
      return { status: res.status, headers: res.headers, text }
    }
    throw new Error('重定向次数超过安全上限')
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error)
    throw new Error(scrub(raw))
  } finally {
    clearTimeout(timer)
    if (rest.signal) rest.signal.removeEventListener('abort', onParentAbort)
  }
}

// ---------------------------------------------------------------- Embedding Providers

export class NullEmbeddingProvider implements EmbeddingProvider {
  readonly providerType = 'none' as const
  readonly model = 'none'
  constructor(private readonly reason = '未配置向量嵌入模型，使用词法混合检索') {}

  async status(): Promise<EmbeddingProviderStatus> {
    return { available: false, provider: 'none', model: 'none', reason: this.reason }
  }

  async embedTexts(): Promise<number[][]> {
    return []
  }

  async embedQuery(): Promise<number[] | null> {
    return null
  }
}

/**
 * 原生 Cloudflare Workers AI 嵌入提供者（通过 `ctx.ai.run(model, { text })` 调用）。
 * 默认使用多语种 `@cf/baai/bge-m3`（原生支持中文与英文）。
 */
export class WorkersAIEmbeddingProvider implements EmbeddingProvider {
  readonly providerType = 'workers-ai' as const
  readonly model: string

  constructor(
    private readonly ai: { run(model: string, inputs: Record<string, unknown>): Promise<unknown> },
    model = '@cf/baai/bge-m3',
  ) {
    this.model = model.trim() || '@cf/baai/bge-m3'
  }

  async status(): Promise<EmbeddingProviderStatus> {
    return {
      available: true,
      provider: 'workers-ai',
      model: this.model,
    }
  }

  async embedTexts(texts: readonly string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    const cleaned = texts.map((t) => t.trim().slice(0, 4000) || ' ')
    const raw = await this.ai.run(this.model, { text: cleaned })
    const vectors = extractWorkersAIVectors(raw, cleaned.length)
    return vectors.map((v) => normalizeVector(v))
  }

  async embedQuery(text: string): Promise<number[] | null> {
    const trimmed = text.trim()
    if (!trimmed) return null
    const [first] = await this.embedTexts([trimmed])
    return first && first.length > 0 ? first : null
  }
}

function extractWorkersAIVectors(raw: unknown, expectedCount: number): number[][] {
  if (!raw || typeof raw !== 'object') return []
  const rec = raw as Record<string, unknown>
  const data = rec['data']
  if (Array.isArray(data)) {
    if (data.length > 0 && Array.isArray(data[0])) {
      return (data as unknown[][]).map((row) => row.map((v) => Number(v ?? 0)))
    }
    if (data.every((n) => typeof n === 'number') && expectedCount === 1) {
      return [(data as number[]).map((v) => Number(v))]
    }
  }
  return []
}

/**
 * OpenAI 兼容 HTTP Embedding 提供者（支持 OpenAI / SiliconFlow / 智谱 / DashScope 等 `/v1/embeddings`）。
 */
export class OpenAIHttpEmbeddingProvider implements EmbeddingProvider {
  readonly providerType = 'openai-http' as const
  readonly model: string
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly dimensions?: number

  constructor(config: {
    baseUrl: string
    apiKey: string
    model: string
    dimensions?: number
  }) {
    this.baseUrl = config.baseUrl.trim().replace(/\/+$/, '')
    this.apiKey = config.apiKey.trim()
    this.model = config.model.trim() || 'text-embedding-3-small'
    this.dimensions = config.dimensions
  }

  async status(): Promise<EmbeddingProviderStatus> {
    const urlErr = validateFetchUrl(this.baseUrl)
    if (urlErr) {
      return { available: false, provider: 'openai-http', model: this.model, reason: urlErr }
    }
    if (!this.apiKey) {
      return { available: false, provider: 'openai-http', model: this.model, reason: '缺少 Embedding API Key' }
    }
    return {
      available: true,
      provider: 'openai-http',
      model: this.model,
      ...(this.dimensions ? { dimensions: this.dimensions } : {}),
    }
  }

  async embedTexts(texts: readonly string[], options: EmbeddingOptions = {}): Promise<number[][]> {
    if (texts.length === 0) return []
    const st = await this.status()
    if (!st.available) return []

    const endpoint = this.baseUrl.endsWith('/embeddings')
      ? this.baseUrl
      : `${this.baseUrl}/embeddings`

    const payload: Record<string, unknown> = {
      model: this.model,
      input: texts.map((t) => t.trim().slice(0, 6000) || ' '),
    }
    if (this.dimensions && this.dimensions > 0) payload['dimensions'] = this.dimensions

    const res = await safeJsonFetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(payload),
      timeoutMs: options.timeoutMs ?? 10_000,
      ...(options.signal ? { signal: options.signal } : {}),
      redactSecrets: [this.apiKey],
    })

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Embedding 请求失败（HTTP ${res.status}）`)
    }

    const parsed = JSON.parse(res.text) as {
      data?: Array<{ index?: number; embedding?: number[] }>
    }
    if (!Array.isArray(parsed.data)) return []
    const sorted = [...parsed.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    return sorted
      .map((item) => (Array.isArray(item.embedding) ? normalizeVector(item.embedding) : []))
      .filter((vec) => vec.length > 0)
  }

  async embedQuery(text: string, options?: EmbeddingOptions): Promise<number[] | null> {
    const trimmed = text.trim()
    if (!trimmed) return null
    const [first] = await this.embedTexts([trimmed], options)
    return first && first.length > 0 ? first : null
  }
}

export function createEmbeddingProvider(input: {
  mode: 'auto' | 'workers-ai' | 'openai-http' | 'none'
  model?: string
  ai?: unknown
  httpConfig?: { baseUrl?: string; apiKey?: string; dimensions?: number }
}): EmbeddingProvider {
  const aiBinding =
    input.ai && typeof (input.ai as { run?: unknown }).run === 'function'
      ? (input.ai as { run(model: string, inputs: Record<string, unknown>): Promise<unknown> })
      : null

  if (input.mode === 'none') {
    return new NullEmbeddingProvider('已手动关闭向量嵌入，仅使用词法检索')
  }

  if (input.mode === 'openai-http') {
    const baseUrl = input.httpConfig?.baseUrl?.trim() ?? ''
    const apiKey = input.httpConfig?.apiKey?.trim() ?? ''
    if (!baseUrl || !apiKey) {
      return new NullEmbeddingProvider('OpenAI HTTP Embedding 缺少 baseUrl 或 apiKey')
    }
    return new OpenAIHttpEmbeddingProvider({
      baseUrl,
      apiKey,
      model: input.model || 'text-embedding-3-small',
      ...(input.httpConfig?.dimensions ? { dimensions: input.httpConfig.dimensions } : {}),
    })
  }

  if (input.mode === 'workers-ai') {
    if (!aiBinding) return new NullEmbeddingProvider('宿主未绑定 Workers AI（ctx.ai 不可用）')
    return new WorkersAIEmbeddingProvider(aiBinding, input.model || '@cf/baai/bge-m3')
  }

  // auto：优先 HTTP 自定义配置，其次原生 Workers AI，最后优雅降级词法检索
  if (input.httpConfig?.baseUrl?.trim() && input.httpConfig?.apiKey?.trim()) {
    return new OpenAIHttpEmbeddingProvider({
      baseUrl: input.httpConfig.baseUrl,
      apiKey: input.httpConfig.apiKey,
      model: input.model || 'text-embedding-3-small',
      ...(input.httpConfig.dimensions ? { dimensions: input.httpConfig.dimensions } : {}),
    })
  }
  if (aiBinding) {
    return new WorkersAIEmbeddingProvider(aiBinding, input.model || '@cf/baai/bge-m3')
  }
  return new NullEmbeddingProvider('未检测到 Workers AI 绑定或 HTTP Embedding 配置，自动使用词法检索')
}

// ---------------------------------------------------------------- Vector Stores

function scopeMatches(
  row: { scopeType: string; scopeId: string; privacyLevel: string },
  allowedScopes: readonly AllowedVectorScope[],
): boolean {
  return allowedScopes.some(
    (s) =>
      s.scopeType === row.scopeType &&
      s.scopeId === row.scopeId &&
      (!s.allowedPrivacyLevels || s.allowedPrivacyLevels.includes(row.privacyLevel)),
  )
}

/**
 * 默认权威向量存储：基于 D1 `{memory_vectors}` / `{chunk_vectors}` + V8 余弦计算。
 *
 * 优势：
 * - 零外部配置，所有 QFlareBot 部署开箱即用；
 * - SQL 层先按 `(scope_type, scope_id)` 强隔离过滤，绝不跨用户/跨群扫描无关向量；
 * - 删除或覆盖记忆时与 D1 主表同步删除，100% 杜绝「主表已删但向量索引仍能召回」的幻影问题。
 */
export class D1VectorStore implements VectorStore {
  readonly providerType = 'd1' as const

  constructor(private readonly db: PluginDB) {}

  private tableFor(ns: VectorNamespace): '{memory_vectors}' | '{chunk_vectors}' {
    return ns === 'rag' ? '{chunk_vectors}' : '{memory_vectors}'
  }

  private idColFor(ns: VectorNamespace): 'memory_id' | 'chunk_id' {
    return ns === 'rag' ? 'chunk_id' : 'memory_id'
  }

  async upsert(records: readonly VectorRecord[]): Promise<void> {
    if (records.length === 0) return
    const now = Date.now()
    const statements = records
      .filter((r) => r.vector.length > 0)
      .map((rec) => {
        const normalized = normalizeVector(rec.vector)
        const table = this.tableFor(rec.namespace)
        const idCol = this.idColFor(rec.namespace)
        return {
          sql: `INSERT INTO ${table} (${idCol}, scope_type, scope_id, privacy_level, dimensions, model, vector_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(${idCol}) DO UPDATE SET
                  scope_type = excluded.scope_type,
                  scope_id = excluded.scope_id,
                  privacy_level = excluded.privacy_level,
                  dimensions = excluded.dimensions,
                  model = excluded.model,
                  vector_json = excluded.vector_json,
                  updated_at = excluded.updated_at`,
          params: [
            rec.id,
            rec.scopeType,
            rec.scopeId,
            rec.privacyLevel,
            normalized.length,
            rec.model,
            JSON.stringify(normalized),
            now,
          ],
        }
      })

    for (let offset = 0; offset < statements.length; offset += 40) {
      await this.db.batch(statements.slice(offset, offset + 40))
    }
  }

  async query(
    queryVector: readonly number[],
    filter: VectorScopeFilter,
    topK: number,
  ): Promise<VectorMatch[]> {
    if (queryVector.length === 0 || filter.allowedScopes.length === 0 || topK <= 0) return []
    const normalizedQuery = normalizeVector(queryVector)
    const table = this.tableFor(filter.namespace)
    const idCol = this.idColFor(filter.namespace)

    const clauses: string[] = []
    const params: unknown[] = []
    for (const s of filter.allowedScopes) {
      if (s.allowedPrivacyLevels && s.allowedPrivacyLevels.length > 0) {
        const ph = s.allowedPrivacyLevels.map(() => '?').join(', ')
        clauses.push(`(scope_type = ? AND scope_id = ? AND privacy_level IN (${ph}))`)
        params.push(s.scopeType, s.scopeId, ...s.allowedPrivacyLevels)
      } else {
        clauses.push(`(scope_type = ? AND scope_id = ?)`)
        params.push(s.scopeType, s.scopeId)
      }
    }

    const rows = await this.db.all<{
      id: string
      scope_type: string
      scope_id: string
      privacy_level: string
      dimensions: number
      vector_json: string
    }>(
      `SELECT ${idCol} AS id, scope_type, scope_id, privacy_level, dimensions, vector_json
       FROM ${table}
       WHERE (${clauses.join(' OR ')}) AND dimensions = ?
       ORDER BY updated_at DESC
       LIMIT 1000`,
      ...params,
      normalizedQuery.length,
    )

    const matches: VectorMatch[] = []
    for (const row of rows) {
      if (
        !scopeMatches(
          { scopeType: row.scope_type, scopeId: row.scope_id, privacyLevel: row.privacy_level },
          filter.allowedScopes,
        )
      ) {
        continue
      }
      let vec: number[]
      try {
        vec = JSON.parse(row.vector_json) as number[]
      } catch {
        continue
      }
      if (!Array.isArray(vec) || vec.length !== normalizedQuery.length) continue
      const score = cosineSimilarity(normalizedQuery, vec)
      if (score > 0.05) {
        matches.push({
          id: row.id,
          score,
          scopeType: row.scope_type,
          scopeId: row.scope_id,
          privacyLevel: row.privacy_level,
        })
      }
    }

    matches.sort((a, b) => b.score - a.score)
    return matches.slice(0, topK)
  }

  async delete(ids: readonly string[], namespace: VectorNamespace = 'memory'): Promise<number> {
    if (ids.length === 0) return 0
    const table = this.tableFor(namespace)
    const idCol = this.idColFor(namespace)
    let removed = 0
    for (let offset = 0; offset < ids.length; offset += 40) {
      const slice = ids.slice(offset, offset + 40)
      const ph = slice.map(() => '?').join(', ')
      const res = await this.db.run(`DELETE FROM ${table} WHERE ${idCol} IN (${ph})`, ...slice)
      removed += res.changes
    }
    return removed
  }

  async status(namespace: VectorNamespace = 'memory'): Promise<VectorStoreStatus> {
    const table = this.tableFor(namespace)
    const row = await this.db.first<{ cnt: number; dims: number | null; model: string | null }>(
      `SELECT COUNT(*) AS cnt, MAX(dimensions) AS dims, MAX(model) AS model FROM ${table}`,
    )
    return {
      available: true,
      provider: 'd1',
      indexedCount: Number(row?.cnt ?? 0),
      ...(row?.dims ? { dimensions: Number(row.dims) } : {}),
      ...(row?.model ? { model: row.model } : {}),
      detail: 'D1 内置向量存储（支持作用域前置过滤与强一致删除）',
    }
  }
}

/**
 * 远程 Cloudflare Vectorize v2 HTTP API 适配器（无需修改 QFlareBot 核心绑定）。
 * 同时在本地 D1 同步一份索引摘要作为回退与精确计数。
 */
export class VectorizeHttpStore implements VectorStore {
  readonly providerType = 'vectorize-http' as const
  private readonly accountId: string
  private readonly indexName: string
  private readonly apiToken: string
  private readonly localMirror: D1VectorStore

  constructor(
    db: PluginDB,
    config: { accountId: string; indexName: string; apiToken: string },
  ) {
    this.accountId = config.accountId.trim()
    this.indexName = config.indexName.trim()
    this.apiToken = config.apiToken.trim()
    this.localMirror = new D1VectorStore(db)
  }

  private baseUrl(): string {
    return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(this.accountId)}/vectorize/v2/indexes/${encodeURIComponent(this.indexName)}`
  }

  private isConfigured(): boolean {
    return Boolean(this.accountId && this.indexName && this.apiToken)
  }

  async upsert(records: readonly VectorRecord[]): Promise<void> {
    await this.localMirror.upsert(records)
    if (!this.isConfigured() || records.length === 0) return
    const ndjson = records
      .map((r) =>
        JSON.stringify({
          id: `${r.namespace}:${r.id}`,
          values: normalizeVector(r.vector),
          metadata: {
            rawId: r.id,
            namespace: r.namespace,
            scopeType: r.scopeType,
            scopeId: r.scopeId,
            privacyLevel: r.privacyLevel,
            ...(r.metadata ?? {}),
          },
        }),
      )
      .join('\n')
    const res = await safeJsonFetch(`${this.baseUrl()}/upsert`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiToken}`,
        'content-type': 'application/x-ndjson',
      },
      body: ndjson,
      redactSecrets: [this.apiToken],
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Vectorize upsert 失败（HTTP ${res.status}）`)
    }
  }

  async query(
    queryVector: readonly number[],
    filter: VectorScopeFilter,
    topK: number,
  ): Promise<VectorMatch[]> {
    if (!this.isConfigured()) return this.localMirror.query(queryVector, filter, topK)
    try {
      const res = await safeJsonFetch(`${this.baseUrl()}/query`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.apiToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          vector: normalizeVector(queryVector),
          topK: Math.min(50, Math.max(topK * 3, 15)),
          returnMetadata: 'all',
        }),
        redactSecrets: [this.apiToken],
      })
      if (res.status < 200 || res.status >= 300) {
        return this.localMirror.query(queryVector, filter, topK)
      }
      const parsed = JSON.parse(res.text) as {
        result?: {
          matches?: Array<{
            id: string
            score: number
            metadata?: Record<string, unknown>
          }>
        }
      }
      const matches: VectorMatch[] = []
      for (const m of parsed.result?.matches ?? []) {
        const meta = m.metadata ?? {}
        if (meta['namespace'] !== filter.namespace) continue
        const scopeType = String(meta['scopeType'] ?? '')
        const scopeId = String(meta['scopeId'] ?? '')
        const privacyLevel = String(meta['privacyLevel'] ?? '')
        // 纵深防御：在本地二次强校验作用域与隐私级别，绝不盲信远程元数据过滤
        if (!scopeMatches({ scopeType, scopeId, privacyLevel }, filter.allowedScopes)) continue
        const rawId = typeof meta['rawId'] === 'string' ? meta['rawId'] : m.id.replace(/^[^:]+:/, '')
        matches.push({ id: rawId, score: Number(m.score ?? 0), scopeType, scopeId, privacyLevel })
      }
      matches.sort((a, b) => b.score - a.score)
      return matches.slice(0, topK)
    } catch {
      return this.localMirror.query(queryVector, filter, topK)
    }
  }

  async delete(ids: readonly string[], namespace: VectorNamespace = 'memory'): Promise<number> {
    const localDeleted = await this.localMirror.delete(ids, namespace)
    if (!this.isConfigured() || ids.length === 0) return localDeleted
    await safeJsonFetch(`${this.baseUrl()}/delete_by_ids`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.apiToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ids: ids.map((id) => `${namespace}:${id}`) }),
      redactSecrets: [this.apiToken],
    }).catch(() => undefined)
    return localDeleted
  }

  async status(namespace: VectorNamespace = 'memory'): Promise<VectorStoreStatus> {
    const local = await this.localMirror.status(namespace)
    if (!this.isConfigured()) {
      return {
        ...local,
        available: false,
        provider: 'vectorize-http',
        detail: '缺少 Cloudflare Vectorize accountId / indexName / apiToken，已自动降级为 D1 向量检索',
      }
    }
    return {
      ...local,
      available: true,
      provider: 'vectorize-http',
      detail: `Cloudflare Vectorize REST (${this.indexName}) + D1 本地镜像`,
    }
  }
}

/**
 * 远程 Supabase / PostgREST `pgvector` HTTP 适配器（借鉴 `pgvector` HNSW `<=>` 余弦检索）。
 */
export class PgVectorHttpStore implements VectorStore {
  readonly providerType = 'pgvector-http' as const
  private readonly restUrl: string
  private readonly apiKey: string
  private readonly tableName: string
  private readonly rpcName: string
  private readonly localMirror: D1VectorStore

  constructor(
    db: PluginDB,
    config: { restUrl: string; apiKey: string; tableName?: string; rpcName?: string },
  ) {
    this.restUrl = config.restUrl.trim().replace(/\/+$/, '')
    this.apiKey = config.apiKey.trim()
    this.tableName = config.tableName?.trim() || 'xiaoman_vectors'
    this.rpcName = config.rpcName?.trim() || 'match_xiaoman_vectors'
    this.localMirror = new D1VectorStore(db)
  }

  private isConfigured(): boolean {
    return Boolean(this.restUrl && this.apiKey && !validateFetchUrl(this.restUrl))
  }

  async upsert(records: readonly VectorRecord[]): Promise<void> {
    await this.localMirror.upsert(records)
    if (!this.isConfigured() || records.length === 0) return
    const rows = records.map((r) => ({
      id: `${r.namespace}:${r.id}`,
      raw_id: r.id,
      namespace: r.namespace,
      scope_type: r.scopeType,
      scope_id: r.scopeId,
      privacy_level: r.privacyLevel,
      model: r.model,
      embedding: normalizeVector(r.vector),
      updated_at: new Date().toISOString(),
    }))
    await safeJsonFetch(`${this.restUrl}/rest/v1/${encodeURIComponent(this.tableName)}`, {
      method: 'POST',
      headers: {
        apikey: this.apiKey,
        authorization: `Bearer ${this.apiKey}`,
        'content-type': 'application/json',
        prefer: 'resolution=merge-duplicates',
      },
      body: JSON.stringify(rows),
      redactSecrets: [this.apiKey],
    })
  }

  async query(
    queryVector: readonly number[],
    filter: VectorScopeFilter,
    topK: number,
  ): Promise<VectorMatch[]> {
    if (!this.isConfigured()) return this.localMirror.query(queryVector, filter, topK)
    try {
      const res = await safeJsonFetch(`${this.restUrl}/rest/v1/rpc/${encodeURIComponent(this.rpcName)}`, {
        method: 'POST',
        headers: {
          apikey: this.apiKey,
          authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          query_embedding: normalizeVector(queryVector),
          match_namespace: filter.namespace,
          match_count: Math.min(50, Math.max(topK * 3, 15)),
        }),
        redactSecrets: [this.apiKey],
      })
      if (res.status < 200 || res.status >= 300) {
        return this.localMirror.query(queryVector, filter, topK)
      }
      const rows = JSON.parse(res.text) as Array<Record<string, unknown>>
      if (!Array.isArray(rows)) return this.localMirror.query(queryVector, filter, topK)
      const matches: VectorMatch[] = []
      for (const row of rows) {
        const scopeType = String(row['scope_type'] ?? '')
        const scopeId = String(row['scope_id'] ?? '')
        const privacyLevel = String(row['privacy_level'] ?? '')
        if (!scopeMatches({ scopeType, scopeId, privacyLevel }, filter.allowedScopes)) continue
        const rawId = String(row['raw_id'] ?? row['id'] ?? '').replace(/^[^:]+:/, '')
        if (!rawId) continue
        matches.push({
          id: rawId,
          score: Number(row['similarity'] ?? row['score'] ?? 0),
          scopeType,
          scopeId,
          privacyLevel,
        })
      }
      matches.sort((a, b) => b.score - a.score)
      return matches.slice(0, topK)
    } catch {
      return this.localMirror.query(queryVector, filter, topK)
    }
  }

  async delete(ids: readonly string[], namespace: VectorNamespace = 'memory'): Promise<number> {
    const localDeleted = await this.localMirror.delete(ids, namespace)
    if (!this.isConfigured() || ids.length === 0) return localDeleted
    const inList = ids.map((id) => `"${namespace}:${id.replace(/"/g, '')}"`).join(',')
    await safeJsonFetch(
      `${this.restUrl}/rest/v1/${encodeURIComponent(this.tableName)}?id=in.(${encodeURIComponent(inList)})`,
      {
        method: 'DELETE',
        headers: {
          apikey: this.apiKey,
          authorization: `Bearer ${this.apiKey}`,
        },
        redactSecrets: [this.apiKey],
      },
    ).catch(() => undefined)
    return localDeleted
  }

  async status(namespace: VectorNamespace = 'memory'): Promise<VectorStoreStatus> {
    const local = await this.localMirror.status(namespace)
    if (!this.isConfigured()) {
      return {
        ...local,
        available: false,
        provider: 'pgvector-http',
        detail: '缺少合法的 Supabase/PostgREST 地址或密钥，已自动降级为 D1 向量检索',
      }
    }
    return {
      ...local,
      available: true,
      provider: 'pgvector-http',
      detail: `PostgreSQL pgvector (${this.tableName}) + D1 本地镜像`,
    }
  }
}

export function createVectorStore(
  db: PluginDB,
  input: {
    provider: 'd1' | 'vectorize-http' | 'pgvector-http'
    config?: Record<string, string>
  },
): VectorStore {
  const cfg = input.config ?? {}
  if (input.provider === 'vectorize-http') {
    return new VectorizeHttpStore(db, {
      accountId: cfg['accountId'] ?? '',
      indexName: cfg['indexName'] ?? '',
      apiToken: cfg['apiToken'] ?? '',
    })
  }
  if (input.provider === 'pgvector-http') {
    return new PgVectorHttpStore(db, {
      restUrl: cfg['restUrl'] ?? '',
      apiKey: cfg['apiKey'] ?? '',
      ...(cfg['tableName'] ? { tableName: cfg['tableName'] } : {}),
      ...(cfg['rpcName'] ? { rpcName: cfg['rpcName'] } : {}),
    })
  }
  return new D1VectorStore(db)
}
