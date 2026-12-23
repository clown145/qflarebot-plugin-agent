/**
 * RAG Engine（V1.2）数据模型与接口预留契约。
 *
 * 架构边界（重要）：
 * - **长期记忆（Memory Engine）**回答「我们经历过什么 / 对方是谁 / 有何偏好与关系」，按对话演化、去重、合并与时间衰减；
 * - **知识库（RAG Engine）**回答「外部资料与文档里写了什么」（如《鳗门六侠传》第一回、技术手册、规章文档），
 *   按文档版本、版面结构切片（借鉴 RAGFlow）与原文引用溯源组织，未来可叠加实体关系索引（借鉴 LightRAG）。
 *
 * 两者严禁混用同一张主表，拥有独立的数据生命周期、权限模型与清理策略；
 * 但通过 `src/shared/retrieval.ts` 共享底层的 `EmbeddingProvider`、`VectorStore` 与 `RetrievalProvider` 抽象，
 * 并在 V1.0 数据库迁移中一次性预留 `{knowledge_bases}`、`{knowledge_documents}`、`{document_chunks}`、`{chunk_vectors}`，
 * 保证进入 V1.2 时无需推翻或破坏性修改数据库结构。
 */
import type {
  EmbeddingProvider,
  RetrievalHit,
  RetrievalProvider,
  RetrievalQuery,
  VectorStore,
} from '../shared/retrieval.js'

export type KnowledgeScopeType = 'user' | 'group' | 'global'

export type KnowledgeDocumentStatus =
  | 'pending'
  | 'parsing'
  | 'chunked'
  | 'indexed'
  | 'failed'
  | 'archived'

export type SupportedDocumentFormat =
  | 'pdf'
  | 'docx'
  | 'xlsx'
  | 'pptx'
  | 'markdown'
  | 'txt'
  | 'code'
  | 'image'

export type ChunkingStrategy = 'recursive' | 'markdown_heading' | 'table_layout' | 'code_ast' | 'fixed'

export interface KnowledgeBase {
  id: string
  name: string
  description: string
  scopeType: KnowledgeScopeType
  scopeId: string
  ownerUserId: string
  chunkStrategy: ChunkingStrategy
  chunkSizeTokens: number
  chunkOverlapTokens: number
  status: 'active' | 'disabled' | 'archived'
  documentCount: number
  createdAt: number
  updatedAt: number
}

export interface KnowledgeDocument {
  id: string
  kbId: string
  title: string
  filename: string
  format: SupportedDocumentFormat
  mimeType: string
  byteSize: number
  sha256: string
  /** 原始大文件在 R2 中的对象键（未绑 R2 的纯文本小文档可为空） */
  r2Key?: string
  scopeType: KnowledgeScopeType
  scopeId: string
  uploadedBy: string
  status: KnowledgeDocumentStatus
  parserVersion: string
  chunkCount: number
  errorMessage?: string
  metadata?: Record<string, unknown>
  createdAt: number
  updatedAt: number
}

export interface DocumentChunk {
  id: string
  documentId: string
  kbId: string
  chunkIndex: number
  content: string
  tokenEstimate: number
  /** 章节路径，如 `["第一回", "风起钱塘"]`（借鉴 RAGFlow 结构化切片溯源） */
  headingPath?: string[]
  /** 页码（PDF / PPTX 溯源用，1-based） */
  pageNumber?: number
  charStart?: number
  charEnd?: number
  /** 预留给 V1.3 LightRAG 升级的局部实体/关系标签 */
  entities?: string[]
  scopeType: KnowledgeScopeType
  scopeId: string
  embeddingModel?: string
  vectorSynced: boolean
  createdAt: number
}

export interface ChunkCitation {
  chunkId: string
  documentId: string
  documentTitle: string
  filename: string
  pageNumber?: number
  headingPath?: string[]
  excerpt: string
  score: number
}

export interface RAGRetrievalScope {
  actorUserId: string
  scene: 'c2c' | 'group' | 'guild' | 'guild_dm' | 'unknown'
  targetId: string
  kbIds?: readonly string[]
}

export interface DocumentChunker {
  chunk(
    document: Pick<KnowledgeDocument, 'id' | 'kbId' | 'format' | 'scopeType' | 'scopeId'>,
    rawText: string,
    options?: { chunkSizeTokens?: number; chunkOverlapTokens?: number },
  ): DocumentChunk[]
}

export interface KnowledgeRetriever extends RetrievalProvider<DocumentChunk, RAGRetrievalScope> {
  readonly embeddingProvider: EmbeddingProvider
  readonly vectorStore: VectorStore
  toCitation(hit: RetrievalHit<DocumentChunk>): ChunkCitation
}
