/**
 * 技能的增删改查
 *
 * 保存时的校验错误（id 非法 / 超 32KB / 缺 description）**直接回给页面**，
 * 运维当场知道写漏了什么，而不是等某次对话才发现技能「消失」。
 */
import type { Route } from '@qqbot/sdk'
import type { AgentConfig } from '../config/index.js'
import { serializeAgentSkillMarkdown } from '../skills/parser.js'
import { SkillRegistry } from '../skills/registry.js'
import {
  deleteSkill,
  getSkill,
  getSkillMarkdown,
  upsertSkill,
} from '../skills/store.js'

export function createSkillsRoutes(): Route<AgentConfig>[] {
  return [
    {
      method: 'GET',
      path: '/api/skills',
      auth: 'admin',
      handler: async ({ ctx }) => {
        const registry = new SkillRegistry({ db: ctx.db })
        const all = await registry.listMetadata({ includeDisabled: true }).catch(() => [])
        const skills = all.map((s) => ({
          id: s.id,
          name: s.name,
          description: s.description,
          category: s.category,
          sourceKind: s.sourceKind,
          permissions: s.permissions,
          enabled: s.enabled,
        }))
        return Response.json({ ok: true, skills })
      },
    },

    {
      method: 'GET',
      path: '/api/skills/:id',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        // assertSkillId 遇到非法 id 会抛，所以这里要 catch：
        // 一个乱填的 URL 不该打出 500
        try {
          const id = params['id'] ?? ''
          const [customSkill, customContent] = await Promise.all([
            getSkill(ctx.db, id),
            getSkillMarkdown(ctx.db, id),
          ])
          if (customSkill) {
            return Response.json({ ok: true, skill: customSkill, content: customContent })
          }
          const registry = new SkillRegistry({ db: ctx.db })
          const doc = await registry.readSkillDocument(id)
          if (!doc) {
            return Response.json({ ok: false, error: '技能不存在' }, { status: 404 })
          }
          const content = serializeAgentSkillMarkdown({
            frontmatter: {
              name: doc.metadata.name,
              description: doc.metadata.description,
              version: doc.metadata.version,
              ...(doc.metadata.license ? { license: doc.metadata.license } : {}),
              ...(doc.metadata.author ? { author: doc.metadata.author } : {}),
              category: doc.metadata.category,
              logicalPath: doc.metadata.logicalPath,
              formats: doc.metadata.formats,
              permissions: doc.metadata.permissions,
              scenarios: doc.metadata.scenarios,
              triggers: doc.metadata.triggers,
              tags: doc.metadata.tags,
            },
            instructions: doc.instructions,
          })
          return Response.json({
            ok: true,
            skill: {
              id: doc.id,
              metadata: {
                id: doc.id,
                name: doc.metadata.name,
                description: doc.metadata.description,
              },
              instructions: doc.instructions,
              resources: doc.resources,
              updatedAt: doc.metadata.updatedAt,
            },
            content,
          })
        } catch (error) {
          return Response.json(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            { status: 400 },
          )
        }
      },
    },

    {
      method: 'POST',
      path: '/api/skills',
      auth: 'admin',
      handler: async ({ ctx, request }) => {
        let body: { id?: unknown; content?: unknown }
        try {
          body = (await request.json()) as { id?: unknown; content?: unknown }
        } catch {
          return Response.json({ ok: false, error: '请求体不是合法 JSON' }, { status: 400 })
        }
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        const content = typeof body.content === 'string' ? body.content : ''
        if (!id || !content) {
          return Response.json({ ok: false, error: '缺少 id 或 content' }, { status: 400 })
        }
        // 校验错误（id 非法 / 超 32KB / 缺 description）直接把消息回给页面，
        // 运维当场知道写漏了什么，而不是等某次对话才发现技能「消失」
        try {
          const skill = await upsertSkill(ctx.db, { id, content })
          return Response.json({ ok: true, skill })
        } catch (error) {
          return Response.json(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            { status: 400 },
          )
        }
      },
    },

    {
      method: 'DELETE',
      path: '/api/skills/:id',
      auth: 'admin',
      handler: async ({ ctx, params }) => {
        try {
          const removed = await deleteSkill(ctx.db, params['id'] ?? '')
          return removed
            ? Response.json({ ok: true })
            : Response.json({ ok: false, error: '技能不存在' }, { status: 404 })
        } catch (error) {
          return Response.json(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            { status: 400 },
          )
        }
      },
    },
  ]
}
