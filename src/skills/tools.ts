/**
 * Xiaoman Skills Engine V1.0 — ToolRegistry 标准技能工具集 (`skills.*`)
 *
 * 注册工具（严格遵循现有 `ToolDefinition` / `RegisteredTool` 规范）：
 * - `skills.list`：列出当前可见技能的 Layer 1 Metadata 目录
 * - `skills.get`：按需加载单个技能的 Layer 2 `SKILL.md` 正文，或读取 Layer 3 指定资源（`references/`、`scripts/`、`assets/`、`templates/`）
 * - `skills.search`：按自然语言或关键词检索匹配的技能
 * - `skills.activate`：在当前任务执行过程中激活一个或多个技能并返回其指令
 * - `skills.deactivate`：取消当前会话/运行期内激活的技能
 */
import type { RegisteredTool, ToolExecutionContext } from '../tools/types.js'
import { SkillLoader } from './loader.js'
import { runSandboxedSkillScript } from './permission.js'
import type { SkillRegistry } from './registry.js'
import type { SkillActor, SkillCategory } from './types.js'

export interface SkillRuntimeSessionState {
  activeSkillIds: Set<string>
}

export interface CreateSkillToolsOptions {
  registry: SkillRegistry
  loader?: SkillLoader
  botAdmins?: readonly string[]
  allowedSkills?: readonly string[]
  sessionState?: SkillRuntimeSessionState
}

function toSkillActor(
  ctx: ToolExecutionContext,
  options: Pick<CreateSkillToolsOptions, 'botAdmins' | 'allowedSkills'>,
): SkillActor {
  return {
    userId: ctx.actorId,
    role: ctx.actorRole ?? 'unknown',
    scene: ctx.scene,
    isBotAdmin: (options.botAdmins ?? []).includes(ctx.actorId),
    ...(options.allowedSkills !== undefined ? { allowedSkills: options.allowedSkills } : {}),
  }
}

export function createSkillTools(options: CreateSkillToolsOptions): RegisteredTool[] {
  const loader = options.loader ?? new SkillLoader(options.registry)
  const state: SkillRuntimeSessionState = options.sessionState ?? { activeSkillIds: new Set() }

  return [
    {
      source: { type: 'builtin', id: 'skills', name: '技能引擎' },
      definition: {
        name: 'skills.list',
        title: '列出可用技能目录',
        description:
          '列出当前会话可见的专业技能（第一层 Metadata：ID、名称、描述、适用场景、支持格式与权限边界），不会加载完整正文以节省上下文。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            category: {
              type: 'string',
              enum: ['format', 'domain', 'orchestrator', 'general'],
              description: '可选：按技能类别过滤（format=文档格式规范，domain=专业领域方法论）。',
            },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 5_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const category =
          typeof raw['category'] === 'string' ? (raw['category'].trim() as SkillCategory) : undefined
        const actor = toSkillActor(context, options)
        const all = await loader.discoverMetadata(actor)
        const filtered = category ? all.filter((item) => item.category === category) : all

        return {
          status: 'success',
          output: {
            count: filtered.length,
            activeSkillIds: [...state.activeSkillIds],
            skills: filtered.map((item) => ({
              id: item.id,
              name: item.name,
              description: item.description,
              category: item.category,
              scenarios: item.scenarios,
              formats: item.formats,
              permissions: item.permissions,
              hasResources: item.hasResources,
            })),
          },
        }
      },
    },

    {
      source: { type: 'builtin', id: 'skills', name: '技能引擎' },
      definition: {
        name: 'skills.search',
        title: '搜索专业技能',
        description: '按任务意图、关键词或目标文件格式检索最匹配的专业技能列表。',
        inputSchema: {
          type: 'object',
          required: ['query'],
          additionalProperties: false,
          properties: {
            query: {
              type: 'string',
              description: '要搜索的技能主题或需求，例如「商业路演 PPT」「课程报告」「财务分析 Excel」。',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 20,
              description: '返回条数上限，默认 8。',
            },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 5_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const query = typeof raw['query'] === 'string' ? raw['query'].trim() : ''
        if (!query) {
          return {
            status: 'failed',
            error: { code: 'invalid_input', message: 'query 不能为空', retryable: false },
          }
        }
        const limit =
          typeof raw['limit'] === 'number' ? Math.max(1, Math.min(20, Math.trunc(raw['limit']))) : 8
        const actor = toSkillActor(context, options)
        const visibleIds = new Set((await loader.discoverMetadata(actor)).map((m) => m.id))
        const matches = (await options.registry.searchMetadata(query, limit)).filter((m) =>
          visibleIds.has(m.id),
        )

        return {
          status: 'success',
          output: {
            count: matches.length,
            skills: matches.map((m) => ({
              id: m.id,
              name: m.name,
              description: m.description,
              category: m.category,
              scenarios: m.scenarios,
              formats: m.formats,
              permissions: m.permissions,
            })),
          },
        }
      },
    },

    {
      source: { type: 'builtin', id: 'skills', name: '技能引擎' },
      definition: {
        name: 'skills.get',
        title: '读取技能指令或第三层资源',
        description:
          '渐进式披露读取接口：不传 resource 时加载第二层 SKILL.md 正文及可用资源清单；传入 resource（如 references/ooxml-typography.md）时按需读取第三层参考文档、资产或执行声明式脚本。',
        inputSchema: {
          type: 'object',
          required: ['id'],
          additionalProperties: false,
          properties: {
            id: { type: 'string', description: '技能 ID，如 docx、pptx、xlsx、pdf、business-analyst。' },
            resource: {
              type: 'string',
              description:
                '可选：第三层资源相对路径，必须位于 references/、scripts/、assets/ 或 templates/ 下。',
            },
            execute_script: {
              type: 'boolean',
              description: '可选：当 resource 指向 scripts/*.json 时，是否在安全沙箱中渲染该声明式脚本。',
            },
            variables: {
              type: 'object',
              description: '可选：传给声明式脚本的键值参数。',
            },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 6_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const id = typeof raw['id'] === 'string' ? raw['id'].trim() : ''
        if (!id) {
          return {
            status: 'failed',
            error: { code: 'invalid_input', message: '缺少技能 id', retryable: false },
          }
        }

        const actor = toSkillActor(context, options)
        const resourcePath = typeof raw['resource'] === 'string' ? raw['resource'].trim() : ''

        try {
          if (resourcePath) {
            const res = await loader.loadResource(actor, id, resourcePath)
            if (raw['execute_script'] === true) {
              const meta = await options.registry.getMetadata(id)
              if (!meta) throw new Error(`未找到技能 "${id}"`)
              const rawVars =
                raw['variables'] && typeof raw['variables'] === 'object' && !Array.isArray(raw['variables'])
                  ? (raw['variables'] as Record<string, unknown>)
                  : {}
              const vars: Record<string, string> = {}
              for (const [k, v] of Object.entries(rawVars)) {
                if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
                  vars[k] = String(v)
                }
              }
              const executed = runSandboxedSkillScript(actor, meta, res.path, res.content, vars)
              if (!executed.ok) {
                return {
                  status: 'permission_denied',
                  error: {
                    code: 'script_execution_denied',
                    message: executed.error ?? '技能脚本执行被拒绝',
                    retryable: false,
                  },
                }
              }
              return {
                status: 'success',
                output: {
                  skillId: id,
                  resource: res.path,
                  executed: true,
                  result: executed.output,
                },
              }
            }

            return {
              status: 'success',
              output: {
                skillId: id,
                resource: {
                  path: res.path,
                  kind: res.kind,
                  mimeType: res.mimeType,
                  byteSize: res.byteSize,
                  content: res.content,
                },
              },
            }
          }

          const doc = await loader.loadSkill(actor, id)
          return {
            status: 'success',
            output: {
              id: doc.id,
              name: doc.metadata.name,
              description: doc.metadata.description,
              permissions: doc.metadata.permissions,
              instructions: doc.instructions,
              resources: doc.resources.map((r) => ({
                path: r.path,
                kind: r.kind,
                mimeType: r.mimeType,
                byteSize: r.byteSize,
              })),
            },
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          const isPerm = /无权|不在当前会话人格|已停用/.test(message)
          return {
            status: isPerm ? 'permission_denied' : 'failed',
            error: {
              code: isPerm ? 'skill_permission_denied' : 'skill_load_failed',
              message,
              retryable: false,
            },
          }
        }
      },
    },

    {
      source: { type: 'builtin', id: 'skills', name: '技能引擎' },
      definition: {
        name: 'skills.activate',
        title: '激活专业技能',
        description:
          '激活一个或多个专业技能并加载其完整 SKILL.md 工作规范。优先选择最小充分技能集合（例如写商业路演 PPT 激活 business-analyst 与 pptx）。',
        inputSchema: {
          type: 'object',
          required: ['ids'],
          additionalProperties: false,
          properties: {
            ids: {
              type: 'array',
              items: { type: 'string' },
              minItems: 1,
              maxItems: 5,
              description: '要激活的技能 ID 列表，例如 ["business-analyst", "pptx"]。',
            },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 6_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const ids = Array.isArray(raw['ids'])
          ? raw['ids'].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          : typeof raw['id'] === 'string' && raw['id'].trim()
            ? [raw['id'].trim()]
            : []

        if (ids.length === 0) {
          return {
            status: 'failed',
            error: { code: 'invalid_input', message: '请提供至少一个要激活的技能 ID', retryable: false },
          }
        }

        const actor = toSkillActor(context, options)
        const { loaded, skipped } = await loader.loadSkills(actor, ids.slice(0, 5))
        if (loaded.length === 0) {
          return {
            status: 'failed',
            error: {
              code: 'skill_activation_failed',
              message: skipped.map((s) => `${s.id}: ${s.reason}`).join('；') || '未能激活任何技能',
              retryable: false,
            },
          }
        }

        for (const doc of loaded) {
          state.activeSkillIds.add(doc.id)
        }

        return {
          status: 'success',
          output: {
            activated: loaded.map((doc) => ({
              id: doc.id,
              name: doc.metadata.name,
              permissions: doc.metadata.permissions,
              instructions: doc.instructions,
              availableResources: doc.resources.map((r) => r.path),
            })),
            ...(skipped.length ? { skipped } : {}),
            activeSkillIds: [...state.activeSkillIds],
          },
        }
      },
    },

    {
      source: { type: 'builtin', id: 'skills', name: '技能引擎' },
      definition: {
        name: 'skills.deactivate',
        title: '停用当前激活的技能',
        description: '从当前任务的激活状态中移除指定技能（传空数组或 all=true 则清空当前已激活技能）。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ids: {
              type: 'array',
              items: { type: 'string' },
              description: '要取消激活的技能 ID 列表。',
            },
            all: {
              type: 'boolean',
              description: '是否取消全部当前激活的技能。',
            },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 4_000,
      },
      execute: async (context) => {
        const raw = (context.input ?? {}) as Record<string, unknown>
        const deactivated: string[] = []
        if (raw['all'] === true) {
          deactivated.push(...state.activeSkillIds)
          state.activeSkillIds.clear()
        } else {
          const ids = Array.isArray(raw['ids'])
            ? raw['ids'].filter((v): v is string => typeof v === 'string')
            : []
          for (const id of ids) {
            if (state.activeSkillIds.delete(id.trim())) {
              deactivated.push(id.trim())
            }
          }
        }
        return {
          status: 'success',
          output: {
            deactivated,
            activeSkillIds: [...state.activeSkillIds],
          },
        }
      },
    },
  ]
}
