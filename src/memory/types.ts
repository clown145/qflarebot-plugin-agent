/**
 * 长期记忆（Memory Engine V1.0）核心数据类型。
 */

/** 六大记忆类型（严格对齐小满架构规范） */
export type MemoryType =
  | 'core'          // 小满自身的身份、人格、门派背景
  | 'semantic'      // 客观事实（如：浩然酒中仙在杭州学习机器人工程）
  | 'episodic'      // 重要经历与事件（如：六侠过去共同经历的重要事件）
  | 'preference'    // 个人喜好与习惯（如：师兄最喜欢桂花酿）
  | 'relationship'  // 人物关系（如：小满与不同六侠的关系）
  | 'procedural'    // 完成任务时沉淀下来的操作经验

export const MEMORY_TYPES: readonly MemoryType[] = [
  'core',
  'semantic',
  'episodic',
  'preference',
  'relationship',
  'procedural',
] as const

/** 三层严格隔离的作用域 */
export type MemoryScopeType = 'user' | 'group' | 'global'

/**
 * 隐私与可见性等级：
 * - `private`：仅私聊（`c2c` / `guild_dm`）下对该用户本人可见，**绝不泄露到任何群聊或其他用户**
 * - `user_scoped`：用户在群聊中产生的个人事实/偏好，仅对该用户本人在同群或本人私聊中可见，**绝不跨用户越权访问**
 * - `group_shared`：群内共同事件与共识，仅在该群（`targetId` 精确匹配）内可见
 * - `global`：小满自身的全局核心设定与通用经验（仅管理员可写，全局可读）
 */
export type MemoryPrivacyLevel = 'private' | 'user_scoped' | 'group_shared' | 'global'

export type MemoryStatus = 'active' | 'superseded' | 'disabled' | 'deleted'

export type MemorySourceType = 'explicit' | 'extracted' | 'tool' | 'admin'

export type MemoryEventType = 'ADD' | 'UPDATE' | 'SUPERSEDE' | 'DELETE' | 'DISABLE' | 'ENABLE'

export interface MemoryActor {
  userId: string
  userName?: string
  scene: 'c2c' | 'group' | 'guild' | 'guild_dm' | 'unknown' | 'admin'
  targetId: string
  memberRole?: 'owner' | 'admin' | 'member' | 'unknown'
  isBotAdmin?: boolean
  isAdminPanel?: boolean
}

export interface MemoryRecord {
  id: string
  userId: string
  scopeType: MemoryScopeType
  scopeId: string
  memoryType: MemoryType
  content: string
  normalizedHash: string
  subjectKey?: string
  sourceType: MemorySourceType
  originScene: string
  originTargetId: string
  privacyLevel: MemoryPrivacyLevel
  importance: number
  confidence: number
  accessCount: number
  lastAccessedAt?: number
  supersededBy?: string
  status: MemoryStatus
  embeddingModel?: string
  vectorSynced: boolean
  createdAt: number
  updatedAt: number
}

export interface MemorySourceRecord {
  id: string
  memoryId: string
  conversation: string
  scene: string
  targetId: string
  userId: string
  messageId?: string
  excerpt: string
  createdAt: number
}

export interface MemoryEventRecord {
  id: string
  memoryId: string
  eventType: MemoryEventType
  actorId: string
  oldContent?: string
  newContent?: string
  reason?: string
  createdAt: number
}

export interface UserRecord {
  userId: string
  displayName: string
  lastScene: string
  firstSeenAt: number
  lastSeenAt: number
  interactionCount: number
  metadata: Record<string, unknown>
}

export interface UserProfileRecord {
  userId: string
  nickname: string
  summary: string
  traits: string[]
  interests: string[]
  communicationStyle: string
  updatedAt: number
}

export interface RelationshipRecord {
  id: string
  sourceEntity: string
  targetEntity: string
  relationType: string
  scopeType: MemoryScopeType
  scopeId: string
  privacyLevel: MemoryPrivacyLevel
  description: string
  affinity: number
  trust: number
  status: 'active' | 'disabled' | 'deleted'
  createdAt: number
  updatedAt: number
}

export interface PreferenceRecord {
  id: string
  userId: string
  scopeType: MemoryScopeType
  scopeId: string
  privacyLevel: MemoryPrivacyLevel
  category: string
  prefKey: string
  prefValue: string
  polarity: 'like' | 'dislike' | 'habit' | 'constraint'
  memoryId: string
  confidence: number
  status: 'active' | 'superseded' | 'deleted'
  updatedAt: number
}

export interface MemorySettings {
  enabled: boolean
  autoExtract: boolean
  extractInGroup: boolean
  extractIntervalTurns: number
  minImportance: number
  maxInjectedMemories: number
  tokenBudget: number
  embeddingProvider: 'auto' | 'workers-ai' | 'openai-http' | 'none'
  embeddingModel: string
  embeddingConfig: {
    baseUrl?: string
    apiKey?: string
    dimensions?: number
  }
  vectorProvider: 'd1' | 'vectorize-http' | 'pgvector-http'
  vectorConfig: {
    accountId?: string
    indexName?: string
    apiToken?: string
    restUrl?: string
    apiKey?: string
    tableName?: string
    rpcName?: string
  }
  updatedAt: number
}

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  enabled: true,
  autoExtract: true,
  extractInGroup: true,
  extractIntervalTurns: 3,
  minImportance: 0.45,
  maxInjectedMemories: 8,
  tokenBudget: 1200,
  embeddingProvider: 'auto',
  embeddingModel: '@cf/baai/bge-m3',
  embeddingConfig: {},
  vectorProvider: 'd1',
  vectorConfig: {},
  updatedAt: 0,
}

export interface MemoryCreateInput {
  id?: string
  userId: string
  scopeType: MemoryScopeType
  scopeId: string
  memoryType: MemoryType
  content: string
  subjectKey?: string
  sourceType?: MemorySourceType
  originScene?: string
  originTargetId?: string
  privacyLevel?: MemoryPrivacyLevel
  importance?: number
  confidence?: number
  source?: {
    conversation: string
    scene: string
    targetId: string
    userId: string
    messageId?: string
    excerpt: string
  }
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

export interface MemoryQueryFilter {
  userId?: string
  scopeType?: MemoryScopeType
  scopeId?: string
  memoryType?: MemoryType
  status?: MemoryStatus | 'all'
  search?: string
  limit?: number
  offset?: number
}

export interface MemoryStatsSummary {
  totalActive: number
  totalSuperseded: number
  totalDisabled: number
  byType: Record<MemoryType, number>
  byScope: Record<MemoryScopeType, number>
  userCount: number
  profileCount: number
  relationshipCount: number
  queuedConversations: number
}

export interface QueuedConversationTurn {
  userId: string
  userName: string
  userText: string
  assistantText?: string
  toolSummary?: string
  timestamp: number
}
