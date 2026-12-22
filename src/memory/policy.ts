/**
 * MemoryPolicy：长期记忆读写授权、隐私分级与作用域硬隔离。
 *
 * 必须死守的四条安全不变量（验收红线）：
 * 1. **私聊记忆绝不泄露到群聊**：在 `c2c` / `guild_dm` 中写入的记忆强制标记 `privacyLevel = 'private'`；
 *    任何 `scene === 'group' | 'guild'` 的检索请求一律排除 `privacyLevel = 'private'`。
 * 2. **不同 QQ 用户之间零越权访问**：用户 A 绝不能读取、搜索、修改或删除用户 B 的个人记忆（`scopeType = 'user'`），
 *    工具层身份一律从运行时可信 `actor.userId` 绑定，绝不采信模型参数里的伪造 `userId`。
 * 3. **群共享记忆不跨群串台**：`scopeType = 'group'` 的记忆严格绑定 `scopeId = targetId`，A 群不可见 B 群记忆。
 * 4. **全局 Core / Global 记忆写保护**：`scopeType = 'global'` 或 `memoryType = 'core'` 仅限 Bot 管理员或管理面板写入，
 *    防止普通群成员通过对话注入篡改小满的核心身份设定。
 */
import type { AllowedVectorScope } from '../shared/retrieval.js'
import type {
  MemoryActor,
  MemoryCreateInput,
  MemoryPrivacyLevel,
  MemoryRecord,
  MemoryScopeType,
  MemoryType,
} from './types.js'

export interface ReadableMemoryScope {
  scopeType: MemoryScopeType
  scopeId: string
  allowedPrivacyLevels: readonly MemoryPrivacyLevel[]
  /** 若设置，则仅放行来自该群或无群限定的记录，防止跨群泄露个人群内发言 */
  requireOriginTargetId?: string
}

export interface PolicyCheckResult {
  allowed: boolean
  reason?: string
  enforcedScopeType?: MemoryScopeType
  enforcedScopeId?: string
  enforcedPrivacyLevel?: MemoryPrivacyLevel
}

const DIRECT_SCENES = new Set(['c2c', 'guild_dm'])
const GROUP_SCENES = new Set(['group', 'guild'])

export function isDirectScene(scene: string): boolean {
  return DIRECT_SCENES.has(scene)
}

export function isGroupScene(scene: string): boolean {
  return GROUP_SCENES.has(scene)
}

export class MemoryPolicy {
  /**
   * 计算当前对话发起人允许检索的所有记忆作用域。
   * 检索引擎在查 D1 和查 VectorStore 之前都必须先经过此过滤。
   */
  resolveReadableScopes(actor: MemoryActor): ReadableMemoryScope[] {
    if (actor.isAdminPanel) {
      return []
    }

    // 1. 机器人全局设定与核心记忆对所有正常会话只读可见
    const scopes: ReadableMemoryScope[] = [
      {
        scopeType: 'global',
        scopeId: 'bot',
        allowedPrivacyLevels: ['global'],
      },
    ]

    const validUser = Boolean(actor.userId && actor.userId !== 'scheduler')

    // 2. 私聊场景：可读取该用户自己的私聊记忆（private）及该用户自己的个人记忆（user_scoped）
    if (isDirectScene(actor.scene)) {
      if (validUser) {
        scopes.push({
          scopeType: 'user',
          scopeId: actor.userId,
          allowedPrivacyLevels: ['private', 'user_scoped'],
        })
      }
      return scopes
    }

    // 3. 群聊/频道场景：
    //    - 可读本群的群共享记忆（group_shared）；
    //    - 可读当前发言人自己在**本群**公开表达过的个人偏好/事实（user_scoped 且 originTargetId === actor.targetId），
    //      **严禁**读取 `private`（私聊记忆绝不泄露到群聊！）也**严禁**读取其他群成员的个人记忆！
    if (isGroupScene(actor.scene) && actor.targetId) {
      scopes.push({
        scopeType: 'group',
        scopeId: actor.targetId,
        allowedPrivacyLevels: ['group_shared'],
      })
      if (validUser) {
        scopes.push({
          scopeType: 'user',
          scopeId: actor.userId,
          allowedPrivacyLevels: ['user_scoped'],
          requireOriginTargetId: actor.targetId,
        })
      }
    }

    return scopes
  }

  /** 转换为底层 VectorStore 的前置作用域过滤条件 */
  toVectorFilterScopes(actor: MemoryActor): AllowedVectorScope[] {
    return this.resolveReadableScopes(actor).map((s) => ({
      scopeType: s.scopeType,
      scopeId: s.scopeId,
      allowedPrivacyLevels: s.allowedPrivacyLevels,
    }))
  }

  /** 单条记录的精确可读性复核（防御远程向量库未按 originTargetId 细粒度过滤的情况） */
  canRead(actor: MemoryActor, record: Pick<MemoryRecord, 'scopeType' | 'scopeId' | 'privacyLevel' | 'originTargetId' | 'status'>): boolean {
    if (actor.isAdminPanel) return record.status !== 'deleted'
    if (record.status !== 'active') return false

    if (record.scopeType === 'global' && record.scopeId === 'bot' && record.privacyLevel === 'global') {
      return true
    }

    const validUser = Boolean(actor.userId && actor.userId !== 'scheduler')

    if (isDirectScene(actor.scene)) {
      return (
        validUser &&
        record.scopeType === 'user' &&
        record.scopeId === actor.userId &&
        (record.privacyLevel === 'private' || record.privacyLevel === 'user_scoped')
      )
    }

    if (isGroupScene(actor.scene) && actor.targetId) {
      // 私聊记忆在群聊中无条件拒绝
      if (record.privacyLevel === 'private') return false
      if (
        record.scopeType === 'group' &&
        record.scopeId === actor.targetId &&
        record.privacyLevel === 'group_shared'
      ) {
        return true
      }
      if (
        validUser &&
        record.scopeType === 'user' &&
        record.scopeId === actor.userId &&
        record.privacyLevel === 'user_scoped' &&
        record.originTargetId === actor.targetId
      ) {
        return true
      }
    }

    return false
  }

  /**
   * 写入记忆前的权限校验与作用域/隐私等级强制收敛。
   * 任何来自模型/提取器的请求都会被收敛到当前 `actor` 被授权的真实边界内。
   */
  authorizeWrite(
    actor: MemoryActor,
    requested: {
      scopeType?: MemoryScopeType
      scopeId?: string
      memoryType: MemoryType
      privacyLevel?: MemoryPrivacyLevel
    },
  ): PolicyCheckResult {
    // 管理面板拥有完整管理权
    if (actor.isAdminPanel) {
      const scopeType = requested.scopeType ?? (requested.memoryType === 'core' ? 'global' : 'user')
      const scopeId =
        scopeType === 'global'
          ? 'bot'
          : (requested.scopeId?.trim() || 'bot')
      const privacyLevel: MemoryPrivacyLevel =
        scopeType === 'global'
          ? 'global'
          : scopeType === 'group'
            ? 'group_shared'
            : (requested.privacyLevel ?? 'private')
      return {
        allowed: true,
        enforcedScopeType: scopeType,
        enforcedScopeId: scopeId,
        enforcedPrivacyLevel: privacyLevel,
      }
    }

    if (!actor.userId || actor.userId === 'scheduler') {
      return { allowed: false, reason: '系统定时任务无真实用户身份，禁止写入长期记忆' }
    }

    // Core / Global 记忆仅允许 Bot 管理员写入
    if (requested.scopeType === 'global' || requested.memoryType === 'core') {
      if (!actor.isBotAdmin) {
        return { allowed: false, reason: '只有机器人管理员可以写入全局或核心设定记忆' }
      }
      return {
        allowed: true,
        enforcedScopeType: 'global',
        enforcedScopeId: 'bot',
        enforcedPrivacyLevel: 'global',
      }
    }

    // 私聊场景：一切非全局记忆强制收敛为当前用户本人的 `private` 记忆，禁止写群作用域或他人作用域
    if (isDirectScene(actor.scene)) {
      if (requested.scopeType === 'group') {
        return { allowed: false, reason: '私聊中不能写入群共享记忆' }
      }
      if (requested.scopeId && requested.scopeId !== actor.userId) {
        return { allowed: false, reason: '禁止跨用户写入他人长期记忆' }
      }
      return {
        allowed: true,
        enforcedScopeType: 'user',
        enforcedScopeId: actor.userId,
        enforcedPrivacyLevel: 'private',
      }
    }

    // 群聊场景：允许写入本群的 `group_shared`（共同经历/门派事件），或发言人自己的 `user_scoped`（个人偏好/事实）
    if (isGroupScene(actor.scene) && actor.targetId) {
      if (requested.scopeType === 'group') {
        if (requested.scopeId && requested.scopeId !== actor.targetId) {
          return { allowed: false, reason: '禁止跨群写入其他群的共享记忆' }
        }
        return {
          allowed: true,
          enforcedScopeType: 'group',
          enforcedScopeId: actor.targetId,
          enforcedPrivacyLevel: 'group_shared',
        }
      }
      if (requested.scopeId && requested.scopeId !== actor.userId) {
        return { allowed: false, reason: '禁止在群聊中替其他 QQ 用户写入个人记忆' }
      }
      return {
        allowed: true,
        enforcedScopeType: 'user',
        enforcedScopeId: actor.userId,
        enforcedPrivacyLevel: 'user_scoped',
      }
    }

    return { allowed: false, reason: '未知会话场景，拒绝写入长期记忆' }
  }

  /** 修改 / 纠错 / 禁用 / 删除已有记忆的权限判定 */
  authorizeMutation(actor: MemoryActor, existing: MemoryRecord): PolicyCheckResult {
    if (actor.isAdminPanel) return { allowed: true }
    if (!actor.userId || actor.userId === 'scheduler') {
      return { allowed: false, reason: '缺少可信用户身份，无法修改长期记忆' }
    }

    if (existing.scopeType === 'global' || existing.memoryType === 'core') {
      return actor.isBotAdmin
        ? { allowed: true }
        : { allowed: false, reason: '全局或核心记忆仅允许机器人管理员修改' }
    }

    if (existing.scopeType === 'user') {
      if (existing.scopeId !== actor.userId) {
        return { allowed: false, reason: '无权修改或删除其他 QQ 用户的个人记忆' }
      }
      // 私聊产生的 private 记忆不允许在群聊里被触碰（防止侧信道探测某条私聊记忆是否存在）
      if (existing.privacyLevel === 'private' && !isDirectScene(actor.scene)) {
        return { allowed: false, reason: '私聊记忆仅可在私聊或管理面板中管理' }
      }
      return { allowed: true }
    }

    if (existing.scopeType === 'group') {
      if (!isGroupScene(actor.scene) || existing.scopeId !== actor.targetId) {
        return { allowed: false, reason: '无权跨群修改其他群的共享记忆' }
      }
      const isGroupManager =
        actor.isBotAdmin === true || actor.memberRole === 'owner' || actor.memberRole === 'admin'
      if (isGroupManager || existing.userId === actor.userId) {
        return { allowed: true }
      }
      return { allowed: false, reason: '群共享记忆仅允许创建者本人或群管理员修改/删除' }
    }

    return { allowed: false, reason: '未知记忆作用域' }
  }

  /** 将 `MemoryCreateInput` 归一化为已通过授权检查的安全参数 */
  enforceCreateInput(actor: MemoryActor, input: MemoryCreateInput): MemoryCreateInput {
    const decision = this.authorizeWrite(actor, {
      scopeType: input.scopeType,
      scopeId: input.scopeId,
      memoryType: input.memoryType,
      privacyLevel: input.privacyLevel,
    })
    if (!decision.allowed) {
      throw new Error(decision.reason ?? '记忆写入未获授权')
    }
    return {
      ...input,
      userId: actor.isAdminPanel ? (input.userId || 'admin') : actor.userId,
      scopeType: decision.enforcedScopeType!,
      scopeId: decision.enforcedScopeId!,
      privacyLevel: decision.enforcedPrivacyLevel!,
      originScene: input.originScene ?? actor.scene,
      originTargetId: input.originTargetId ?? actor.targetId,
    }
  }
}

export const defaultMemoryPolicy = new MemoryPolicy()
