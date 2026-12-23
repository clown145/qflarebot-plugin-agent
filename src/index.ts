/**
 * 插件入口。
 *
 * ## 整体形状
 *
 * ```text
 * QQ 消息 ──> events 处理器（30 秒硬窗）
 *               │
 *               ├─ DO.submit() ──> 抢到执行权？
 *               │     ├─ 是 → 立刻跑 loop（软预算 18 秒），用被动回复发出去
 *               │     └─ 否 → 入队，等 cron
 *               │
 * cron（每分钟）──> ① 兜底捡队列里的 run
 *                   ② 触发到期的定时任务
 *                   ③ 清理过期数据（节流）
 * ```
 *
 * ## 为什么事件处理器要"抢执行权"而不是无脑入队
 *
 * 用户感知上，聊天必须秒回。如果所有消息都走 cron，最坏要等 60 秒，
 * 群里体验会很差。所以处理器先尝试同步跑，跑不完才落到 cron 兜底。
 *
 * 这是双段式调度的核心：**同一个 executeRun，两个调用点**。
 */
import { definePlugin } from '@qqbot/sdk'
import type { PluginContext, Session } from '@qqbot/sdk'
import type { AgentConfig } from './config/index.js'
import { configSchema, defaultConfig } from './config/index.js'
import { Agent } from './do/agent-object.js'
import type { InboundMessage } from './types.js'
import type { LLMService } from './llm/contract.js'
import { dayKey, ensureArtifactEngineReady, executeRun, hasR2, processOneArtifactAsyncJob, replyFromSession, type ReplyFn, type RunDeps } from './agent/run.js'
import { coreTools } from './agent/plugin-tool-adapter.js'
import { conversationKey, isTextMessage, toInboundMessage } from './agent/inbound.js'
import { decideWake } from './agent/wake.js'
import { summarizeForConversation } from './agent/summarize.js'
import { resolveConfig } from './effective-config.js'
import { getPersonaBinding, setPersonaBinding } from './persona.js'
import { hydrateImageAttachments } from './agent/media.js'
import { withMention, type MentionMode } from './agent/mention.js'
import { BLOCKED_REPLY, checkContent, parseKeywords } from './agent/safety.js'
import { SCHEMA_STATEMENTS } from './store/schema.js'
import { ensureColumnMigrations } from './store/migrate.js'
import {
  advanceSchedule,
  bumpDailyStats,
  cancelSchedule,
  listDueSchedules,
  listDailyStats,
  listSchedules,
  pruneToolAudit,
} from './store/d1.js'
import { trackRecovery, dueRecovery, finishRecovery, migrateLegacyRecovery } from './store/recovery.js'
import { createPageRoutes } from './routes.js'
import {
  listAllFragments,
  removeFragment,
  setFragmentEnabled,
  upsertFragment,
} from './prompt-fragments.js'
import {
  listAllPluginTools,
  upsertPluginTool,
  pluginToolFullName,
  removePluginTool,
} from './plugin-tools.js'
import type { AgentService } from './agent-service.js'
import { getSkill, listSkills } from './skills/store.js'
import { SkillRegistry } from './skills/index.js'
import { createMemoryEngineFromContext } from './memory/engine.js'
import { MCPConfigStore } from './mcp/config-store.js'

export { Agent }

/** 18 秒提示仍在处理；24 秒前预留收尾时间，未完成的步骤交给下一次执行。 */
const INLINE_BUDGET_MS = 18_000
const INLINE_DEADLINE_MS = 24_000

/** 审计数据保留多久 */
const AUDIT_RETENTION_MS = 7 * 24 * 3600 * 1000

/** 终态 run 在 DO 里保留多久（供处理器查询结果），之后清掉 */
const RUN_RETENTION_MS = 10 * 60 * 1000

/** 清理节流：最多每 10 分钟跑一次（删除也算 D1 写入） */
const PRUNE_INTERVAL_MS = 10 * 60 * 1000

/** 管理页的最近会话列表；恢复使用独立的持久索引，不受此上限影响。 */
const MAX_TRACKED_CONVERSATIONS = 20

export default definePlugin<AgentConfig>({
  name: 'agent',
  displayName: 'Agent',
  description:
    '带工具调用的多轮对话：会话记忆、联网查资料、HTTP 请求、动态定时任务。需要配合「LLM 接口」插件使用。',
  // 2 = 用到 `ctx.db.batch()`（VFS 写入把元数据与内容合成一批）。
  // 写 1 的话装在 0.4 以前的机器人上能过安装检查，然后在第一次写文件时
  // `TypeError: db.batch is not a function`——正是 apiVersion 要防的那种「装上了才炸」。
  apiVersion: 2,
  permissions: ['net', 'kv', 'db', 'durable', 'proactive'],

  depends: { llm: '*', 'core.tools': 'optional' },

  configSchema,
  defaultConfig,

  durableObjects: { Agent: Agent },

  ui: { path: '/ui/', title: 'Agent' },

  /**
   * 对外提供服务：别的插件可以往本插件的 system prompt 里插一段话。
   *
   * 对标 AstrBot 的 `OnLLMRequestEvent`（插件能改每次 LLM 请求），
   * 但 QFlareBot 没有钩子机制，只能用 `services` + `ctx.service('agent')`。
   *
   * 用法（在**调用方**插件里）：
   *
   * ```ts
   * // 1. manifest 里声明依赖：depends: { agent: 'optional' }
   * // 2. 处理器里：
   * try {
   *   const agent = ctx.service<AgentPromptService>('agent')
   *   await agent.registerPrompt(ctx.plugin.name, '回答时优先用中文，不要用表情符号。')
   * } catch {
   *   // 没装 / 停用了 Agent 插件，按没有处理
   * }
   * ```
   *
   * **为什么 register 是写库而不是内存**：宿主对 `services` 的约定是
   * 「工厂每个请求调用一次」，内存里登记的活不过本次请求（SDK 注释明确写了）。
   *
   * 片段拼在 system prompt 末尾（稳定内容，不破坏缓存），
   * 有长度上限与去重，细节见 `src/prompt-fragments.ts`。
   */
  services: {
    agent: (ctx): AgentService => ({
      // ---- 提示词扩展 ----
      async registerPrompt(plugin, fragment, priority) {
        return upsertFragment(ctx.db, { plugin, fragment, priority })
      },
      async disablePrompt(plugin) {
        await setFragmentEnabled(ctx.db, plugin, false)
      },
      async clearPrompt(plugin) {
        await removeFragment(ctx.db, plugin)
      },
      async listPrompts() {
        return listAllFragments(ctx.db)
      },

      // ---- 工具扩展 ----
      async registerTool(plugin, tool) {
        ctx.logger.warn('registerTool 已弃用；请迁移到提供者的 tools 服务绑定声明', { plugin })
        await upsertPluginTool(ctx.db, plugin, tool)
      },
      async unregisterTool(plugin, fullNameOrName) {
        // 接受短名或全名：提供者手里通常只有短名
        const fullName = fullNameOrName.includes('.')
          ? fullNameOrName
          : pluginToolFullName(plugin, fullNameOrName)
        await removePluginTool(ctx.db, fullName)
      },
      async listTools() {
        return listAllPluginTools(ctx.db)
      },
    }),
  },

  hooks: {
    async onInstall(ctx) {
      await ensureSchema(ctx)
    },
    /**
     * 升级路径的建表兜底。
     *
     * `onInstall` 只在**首次安装**时跑（框架用 KV 里一个 marker 记住「装过了」），
     * 所以插件升级后新增的表不会自动创建——用到时才炸 `no such table`。
     * 本插件就踩过：v0.1.0 升上来新增了 `{conversations}`，`/agent persona` 直接报
     * `D1_ERROR: no such table: p_agent_conversations`。
     *
     * 全部语句都是 `IF NOT EXISTS`，所以这里每次冷启动跑一遍是安全的；
     * 但 D1 的 exec 也算一次查询，所以用一个进程内标记只跑一次（isolate 回收后重跑，无害）。
     */
    async onBoot(ctx) {
      await ensureSchema(ctx)
    },
  },

  commands: {
    ask: {
      description: '问 Agent 一个问题',
      usage: '/ask <问题>',
      async handler({ session, ctx, argText }) {
        if (!argText.trim()) return '用法：/ask <你的问题>'
        await handleMessage(session, ctx, argText)
        return undefined
      },
    },

    reset: {
      description: '清空当前会话的记忆',
      // **破坏性操作，必须有门槛**：不声明就是 `member`，群里任何人
      // 都能把整个群的记忆清掉。清空是单会话范围内不可逆的。
      permission: 'group_admin',
      async handler({ session, ctx }) {
        const cfg = await resolveConfig(ctx)
        const stub = agentStub(ctx, conversationKey(session, cfg.isolate_sessions))
        await stub.reset()
        return '这个会话的记忆已经清空了。'
      },
    },

    /**
     * 只打断当前这次回答，**不清记忆**。
     *
     * 对标 AstrBot 的 `/stop`（`conversation.py` 的 `stop()` 走
     * `active_event_registry.stop_all()`）。它和 `/agent reset` 是两件事：
     * - 用户说「别说了」→ `/agent stop`，记忆还在
     * - 用户说「忘掉之前聊的」→ `/agent reset`，清历史
     *
     * 之前只有 reset，用户想打断一句回答只能连记忆一起丢掉。
     */
    stop: {
      aliases: ['停', '别说了'],
      description: '打断正在进行的回答（保留记忆）',
      async handler({ session, ctx }) {
        const cfg = await resolveConfig(ctx)
        const stub = agentStub(ctx, conversationKey(session, cfg.isolate_sessions))
        const result = await stub.stop()
        return result.stopped
          ? '好，这次回答停下了。之前的对话记忆还在。'
          : '现在没有正在进行的回答。'
      },
    },

    /**
     * 开一段新对话：清空历史，但**不中断**正在跑的回答。
     *
     * 与 reset 的区别和 AstrBot 一致（`/new` vs `/reset`）：
     * - `reset` 会先打断再清（因为正在跑的回答还在往旧历史里写，不清干净会串味）
     * - `new` 是「这轮答完，下一句重新开始」——对用户来说更温和
     *
     * 实现上两者都落到 DO 的 reset：历史只有一份，区别在语义与提示语。
     * 如果正在跑，reset 会打断它 —— 这是必要的，否则那次回答的产物
     * 会写进「已经清空」的历史里，用户会看到记忆又冒出来。
     */
    new: {
      aliases: ['新对话'],
      description: '开始新对话（清空本次记忆）',
      // 和 reset 同档：清空是单会话范围内不可逆的
      permission: 'group_admin',
      async handler({ session, ctx }) {
        const cfg = await resolveConfig(ctx)
        const stub = agentStub(ctx, conversationKey(session, cfg.isolate_sessions))
        await stub.reset()
        return '好，重新开始。之前的对话我已经不记得了。'
      },
    },

    /**
     * 看这个会话的规模与额度使用情况。
     *
     * 对标 AstrBot 的 `/stats`（它报 token 用量）。这里报的是**我们真有的数据**：
     * 历史条数、排队数、是否在跑，以及今天的全局用量。
     *
     * AstrBot 的 token 统计来自 `ProviderStat` 表（按 conversation 聚合）；
     * 我们的 token 记在 `{daily_stats}` 里但是**全局按天**的，
     * 没有按会话分——所以这里分开报：会话维度报条数，全局维度报 token，
     * 而不是假装能给出「本会话的 token」。
     */
    stats: {
      aliases: ['用量'],
      description: '查看本会话的记忆规模与今日用量',
      async handler({ session, ctx }) {
        const cfgForKey = await resolveConfig(ctx)
        const conversation = conversationKey(session, cfgForKey.isolate_sessions)
        const stub = agentStub(ctx, conversation)
        const [size, recent] = await Promise.all([
          stub.stats().catch(() => ({ history: 0, pending: 0, locked: false })),
          listDailyStats(ctx.db, 1).catch(() => []),
        ])
        // listDailyStats 按 day 倒序，第一条就是今天（如果今天有记录）
        const today = recent[0]

        const lines = [
          '本会话：',
          `- 记忆：${size.history} 条`,
          `- 排队中：${size.pending} 条`,
          `- 正在回答：${size.locked ? '是' : '否'}`,
        ]
        if (today) {
          const cached = today.cached_tokens ?? 0
          const hitRate =
            cached > 0 && today.input_tokens > 0
              ? `（命中率 ${Math.round((cached / today.input_tokens) * 100)}%）`
              : ''
          lines.push(
            '',
            '今天（所有会话合计）：',
            `- 回答次数：${today.runs}`,
            `- 工具调用：${today.tool_calls}`,
            `- 输入 token：${today.input_tokens}`,
            ...(cached > 0 ? [`- 缓存命中 token：${cached}${hitRate}`] : []),
            `- 输出 token：${today.output_tokens}`,
          )
        } else {
          lines.push('', '今天还没有用量记录。')
        }
        return lines.join('\n')
      },
    },

    /**
     * 列出所有可用命令。
     *
     * 对标 AstrBot 的 `/help`。它那边会从**实时指令配置**生成清单
     * （支持重命名、禁用、子命令分组），我们这边没有指令管理，
     * 所以是手写清单 —— 但**自带一致性检查测试**：
     * `commands.test.ts` 会比对这里列出的每一项和实际注册的命令，
     * 少一个、多一个都会失败。这样「加了命令忘了更新帮助」不会发生。
     */
    help: {
      aliases: ['帮助', '菜单'],
      description: '列出所有可用命令',
      async handler({ ctx }) {
        const cfg = await resolveConfig(ctx)
        // 只在真有技能时列出技能命令，避免列出一个「现在用不了」的入口。
        // 技能存在 D1（页面里加的），不在插件配置里 —— 读到失败就当作没有。
        const skillCount = cfg.enable_skills
          ? (await listSkills(ctx.db).catch(() => [])).length
          : 0
        const hasSkills = skillCount > 0
        const lines = [
          'Agent 命令：',
          '/ask <问题> — 问 Agent 一个问题',
          '/reset — 清空本会话记忆（群管理员）',
          '/new — 开始新对话（群管理员）',
          '/stop — 打断正在进行的回答',
          '/stats — 查看记忆规模与今日用量',
          '/schedule [cancel <id>] — 查看/取消定时任务',
          '/persona [名字|off] — 查看/切换人格（群管理员）',
          '/status — 查看模型与工具状态',
          '/file [create|edit|convert|export|list|status] — 文件中心',
          '/help — 就是这张清单',
        ]
        if (hasSkills) {
          lines.push('/skill [<id> [任务]] — 查看或激活技能')
        }
        lines.push('', '中文别名也认：/停、/帮助、/用量、/新对话、/菜单。')
        return lines.join('\n')
      },
    },

    file: {
      aliases: ['文件'],
      description: '文件中心：创建、编辑、转换、交付及查询文件任务',
      usage: '/file [create|edit|convert|export|list|status] [任务描述或 Job ID]',
      async handler({ session, ctx, argText }) {
        const [action = '', ...rest] = argText.trim().split(/\\s+/)
        const detail = rest.join(' ').trim()
        const conversation = conversationKey(session, (await resolveConfig(ctx)).isolate_sessions)

        if (!action || action === 'help') {
          return [
            '文件中心：',
            '/file create <需求> — 创建并交付文件',
            '/file edit <需求> — 编辑已有文件',
            '/file convert <需求> — 转换文件格式',
            '/file export <需求> — 交付已有文件',
            '/file list — 查看本会话最近文件任务',
            '/file status <Job ID> — 查看任务状态',
            '也可以直接用自然语言要求小满处理文件。',
          ].join('\\n')
        }

        if (action === 'list') {
          const rows = await ctx.db.all<{
            id: string; format: string; status: string; filename: string | null; updated_at: number
          }>(
            `SELECT id, format, status, filename, updated_at
             FROM {artifact_async_jobs}
             WHERE user_conversation = ?
             ORDER BY created_at DESC LIMIT 10`,
            conversation,
          )
          if (!rows.length) return '本会话暂时没有文件任务。'
          return ['最近文件任务：', ...rows.map(row =>
            `- ${row.id} | ${row.format.toUpperCase()} | ${row.status} | ${row.filename ?? '未命名'}`,
          )].join('\\n')
        }

        if (action === 'status') {
          if (!detail) return '用法：/file status <Job ID>'
          const row = await ctx.db.first<{
            id: string; format: string; status: string; filename: string | null;
            error_message: string | null; artifact_id: string | null; updated_at: number
          }>(
            `SELECT id, format, status, filename, error_message, artifact_id, updated_at
             FROM {artifact_async_jobs}
             WHERE id = ? AND user_conversation = ? LIMIT 1`,
            detail,
            conversation,
          )
          if (!row) return '没有找到该任务，或任务不属于当前会话。'
          return [
            `任务：${row.id}`,
            `格式：${row.format.toUpperCase()}`,
            `状态：${row.status}`,
            `文件：${row.filename ?? '生成中'}`,
            ...(row.artifact_id ? [`Artifact ID：${row.artifact_id}`] : []),
            ...(row.error_message ? [`错误：${row.error_message}`] : []),
          ].join('\\n')
        }

        const operations: Record<string, string> = {
          create: '创建文件',
          edit: '编辑文件',
          convert: '转换文件格式',
          export: '交付文件',
        }
        const operation = operations[action]
        if (!operation) return '未知操作。使用 /file help 查看文件中心命令。'
        if (!detail) return `用法：/file ${action} <具体需求>`
        await handleMessage(
          session,
          ctx,
          `请通过文件引擎${operation}，按以下要求处理：\\n${detail}\\n请使用异步文件任务流程；只有在任务真实完成并成功交付后，才能报告成功。`,
        )
        return undefined
      },
    },

    schedule: {
      description: '查看本会话的定时任务',
      usage: '/schedule [cancel <id>]',
      async handler({ session, ctx, argText }) {
        const cfgForKey = await resolveConfig(ctx)
        const conversation = conversationKey(session, cfgForKey.isolate_sessions)
        const arg = argText.trim()

        // /schedule cancel <id>
        if (arg.startsWith('cancel ')) {
          const id = arg.slice('cancel '.length).trim()
          if (!id) return '用法：/schedule cancel <任务 id>'
          const cancelled = await cancelSchedule(ctx.db, id, conversation)
          return cancelled ? `已取消任务 ${id}。` : '没有找到这个任务，或者它不在本会话。'
        }

        const rows = await listSchedules(ctx.db, conversation, 20)
        if (rows.length === 0) return '本会话没有待触发的定时任务。'
        const cfg = await resolveConfig(ctx)

        const lines = rows.map((row) => {
          const when = formatScheduleTime(row.due_at, cfg.timezone)
          const repeat = row.repeat_seconds
            ? `（每 ${Math.round(row.repeat_seconds / 60)} 分钟重复）`
            : '（一次性）'
          return `${when}${repeat}：${row.prompt}\n  id: ${row.id}`
        })
        return ['本会话的定时任务：', ...lines, '', '取消用 /schedule cancel <id>'].join('\n')
      },
    },

    persona: {
      // 人格是**整群共享**的（绑定在 conversation 上），改它会影响群里所有人，
      // 所以和 reset 一样限群管理员。查询（不带参数）其实人人无害，
      // 但一条命令只有一个门槛，用「能改」的那档更安全。
      permission: 'group_admin',
      description: '查看或切换本会话的人格',
      usage: '/persona [名字]',
      async handler({ session, ctx, argText }) {
        const cfgForKey = await resolveConfig(ctx)
        const conversation = conversationKey(session, cfgForKey.isolate_sessions)
        const wanted = argText.trim()
        const cfg = await resolveConfig(ctx)
        const available = (cfg.personas ?? []).map((p) => p.name.trim()).filter(Boolean)

        // 不带参数：显示当前绑定与可选列表
        if (!wanted) {
          const bound = await getPersonaBinding(ctx.db, conversation).catch(() => undefined)
          const active = bound ?? cfg.default_persona ?? '(未设置，用系统提示词)'
          return [
            `当前人格：${active}`,
            available.length ? `可选：${available.join('、')}` : '还没有配置任何人格（插件设置 → 人格）',
            '',
            '切换用 /persona <名字>，清除用 /persona off',
          ].join('\n')
        }

        // off / 清除：解绑，回落默认人格
        if (wanted === 'off' || wanted === 'none' || wanted === '清除') {
          await setPersonaBinding(ctx.db, conversation, undefined)
          return cfg.default_persona
            ? `已清除本会话的人格绑定，回到默认人格「${cfg.default_persona}」。`
            : '已清除本会话的人格绑定，改用系统提示词。'
        }

        if (!available.includes(wanted)) {
          return available.length
            ? `没有名为「${wanted}」的人格。可选：${available.join('、')}`
            : '还没有配置任何人格，请先在插件设置里添加。'
        }

        await setPersonaBinding(ctx.db, conversation, wanted)
        return `本会话的人格已切换为「${wanted}」。`
      },
    },

    status: {
      description: '查看 Agent 状态',
      async handler({ ctx }) {
        // `ctx.service()` 在提供者被停用/卸载时会抛错。这里必须兜住：
        // 让它抛就变成「用户发了命令、什么都没收到」，而实际原因是 LLM 插件没启用。
        // 与 handleMessage 的降级保持一致，只是这里还能把本地配置照常报出来。
        let llm: LLMService | null = null
        let models: string[] = []
        let error: string | undefined
        try {
          llm = ctx.service<LLMService>('llm')
          const list = await llm.listModels()
          models = list.map((m) => m.alias)
        } catch (e) {
          error = e instanceof Error ? e.message : String(e)
        }
        const cfg = await resolveConfig(ctx)
        const changed = cfg.model !== ctx.config.model ? `（页面已改；配置里是 ${ctx.config.model}）` : ''
        const lines = [
          `模型别名：${cfg.model}${changed}`,
          !llm
            ? 'LLM 接口插件未启用——请在面板的插件页启用或安装它'
            : models.length
              ? `可用别名：${models.join('、')}`
              : `别名列表读取失败${error ? `：${error}` : ''}`,
          `工具调用：${cfg.enable_tools ? '开' : '关'}`,
          `长期记忆：${cfg.enable_memory ? '开' : '关'}`,
          `MCP 网关：${cfg.enable_mcp ? '开' : '关'}`,
          `步数上限：${cfg.max_model_steps}`,
        ]
        return lines.join('\n')
      },
    },

    /**
     * 技能：列目录 / 查看 / 激活。
     *
     * **激活的实际作用点不在这里**：真正的注入发生在 `runLoopOnce` 里，
     * 它读原始消息文本、匹配 `/skill <id> <任务>`，然后把技能正文塞进系统提示词。
     * 这条命令负责「列」和「看」，以及在不带任务时给出用法提示——
     * 因为走命令路径时那句话不会再进模型，光靠 runLoopOnce 是触发不到的。
     */
    skill: {
      description: '查看可用技能，或激活一个技能',
      usage: '/skill [<id> [任务]]',
      async handler({ session, ctx, argText }) {
        const cfg = await resolveConfig(ctx)
        if (!cfg.enable_skills) {
          return '技能功能没开。请先在插件配置里打开「启用技能」。'
        }
        const arg = argText.trim()

        // 不带参数：列目录（同时展示内置 Agent Skills 与管理页自定义技能）
        if (!arg) {
          const registry = new SkillRegistry({ db: ctx.db })
          const skills = await registry
            .listMetadata({ includeDisabled: false })
            .catch(async () => listSkills(ctx.db).catch(() => []))
          if (skills.length === 0) return '还没有配置任何技能。可以在插件页面里添加。'
          return [
            '可用技能：',
            ...skills.map((skill) => `- ${skill.id}: ${skill.description}`),
            '',
            '激活：/skill <id> <任务>',
          ].join('\n')
        }

        // 带 id 但没有任务：只展示这份技能的说明，不激活
        const [id, ...rest] = arg.split(/\s+/)
        const task = rest.join(' ').trim()
        try {
          const registry = new SkillRegistry({ db: ctx.db })
          const doc = await registry.readSkillDocument(id ?? '').catch(() => null)
          const fallback = !doc ? await getSkill(ctx.db, id ?? '').catch(() => null) : null
          const resolvedName = doc?.metadata.name ?? fallback?.metadata.name
          const resolvedDesc = doc?.metadata.description ?? fallback?.metadata.description
          const resolvedId = doc?.id ?? fallback?.id
          if (!resolvedId) return `没有找到技能「${id}」。`
          if (!task) {
            return [
              `技能：${resolvedName}（${resolvedId}）`,
              resolvedDesc ?? '',
              '',
              '用它：/skill ' + resolvedId + ' <你的任务>',
            ].join('\n')
          }
          // 命令由框架消费后不会再分发给聊天事件；带任务时直接进入同一条入站路径，保留引用和附件。
          await handleMessage(session, ctx, `/skill ${arg}`, cfg)
          return undefined
        } catch (error) {
          return error instanceof Error ? error.message : String(error)
        }
      },
    },
  },

  /**
   * 聊天入口：**没命中指令的消息就该走 Agent**（对标 AstrBot 的 waking check）。
   *
   * 这里订阅三种消息事件，由 `decideWake` 统一判定：
   * - `qq.group.at_message`：群里 @ 了机器人（平台只在 @ 时才推）
   * - `qq.group.message`：群全量消息（**需要群主在 QQ 里给机器人开启「接收全部消息」**，
   *   否则收不到；开了之后群里非 @ 消息才会到达插件（由 decideWake 再判一次））
   * - `qq.c2c.message`：私聊
   *
   * 命令（`/agent …`）默认 `block: true`，命中并返回后不会再走到这些事件——
   * 所以「命中指令」和「聊天」天然互斥，不会同一句话既执行指令又调模型。
   */
  events: {
    'qq.group.at_message': onChatMessage,
    'qq.group.message': onChatMessage,
    'qq.c2c.message': onChatMessage,
  },

  cron: {
    /** 每分钟处理到期定时任务与恢复索引，定期清理审计并检查一次性迁移。 */
    tick: {
      cron: '* * * * *',
      async handler({ ctx }) {
        const startedAt = Date.now()
        const cfg = await resolveConfig(ctx)

        const hasDueSchedule = cfg.enable_schedule
          ? (await listDueSchedules(ctx.db, Date.now(), 1)).length > 0
          : false

        if (hasDueSchedule) await fireDueSchedules(ctx, startedAt, cfg)

        const now = Date.now()
        // 节流决策只做一次，然后**显式传下去**：
        // 以前是先置 `pruneThrottle.at = now` 再让 maybePruneAudit 自己重判 `shouldPrune`，
        // 于是第二次判断永远为假，审计清理一次都没跑过（{tool_audit} 无限增长）。
        if (shouldPrune(now)) {
          pruneThrottle.at = now
          try {
            await migrateLegacyRecovery(ctx.db, () => ctx.kv.getJSON<string[]>('conversations'))
          } catch (error) {
            ctx.logger.warn('迁移旧版会话恢复索引失败', { error: String(error) })
          }
          await maybePruneAudit(ctx, now, cfg)
          await maybePruneMcpRecords(ctx)
          await maybePruneArtifacts(ctx, now)
        }
        await serviceConversationObjects(ctx, startedAt)
        if (cfg.enable_artifacts && Date.now() - startedAt < CRON_BUDGET_MS - 8_000) {
          await processOneArtifactAsyncJob(ctx).catch((error: unknown) => {
            ctx.logger.error('异步文件任务调度失败', { error: String(error) })
          })
        }
        await maybeFlushMemoryQueue(ctx, startedAt, cfg)
      },
    },
  },

  routes: createPageRoutes(),
})

/**
 * 建表 + 补列。重复执行安全（onInstall 与 onBoot 共用）。
 *
 * 两步分工：
 * - `SCHEMA_STATEMENTS` 全是 `CREATE TABLE IF NOT EXISTS`，**只能建缺失的表**。
 *   老库里表已经存在时会整条跳过，于是后来新增的**列**永远建不出来
 *   （典型后果：老部署升级后 `{tool_settings}` 缺 `config_json`，保存搜索 Key 直接 500）。
 * - `ensureColumnMigrations` 负责那些列：`SELECT <col> … LIMIT 0` 探测 + `ALTER TABLE ADD COLUMN`。
 *   不能用 `PRAGMA table_info` —— 框架的 sqlScope 把 PRAGMA 列为 BANNED，插件执行会直接抛错。
 */
let schemaReady = false
async function ensureSchema(ctx: PluginContext<AgentConfig>): Promise<void> {
  if (schemaReady) return
  for (const statement of SCHEMA_STATEMENTS) {
    await ctx.db.exec(statement)
  }
  await ensureColumnMigrations(ctx.db, ctx.logger)
  schemaReady = true
}

// ---------------------------------------------------------------- 消息处理

/**
 * 聊天消息入口：判定该不该唤醒，唤醒则进 Agent。
 *
 * 与 AstrBot 的对应关系见 `src/agent/wake.ts` 的注释。这里只做三件事：
 * 判定 → 剥前缀 → 交给 handleMessage。
 */
async function onChatMessage({
  session,
  ctx,
}: {
  session: Session
  ctx: PluginContext<AgentConfig>
}): Promise<void> {
  const config = await resolveConfig(ctx)
  const decision = decideWake(session, config)
  if (!decision.wake) {
    // not-mentioned 是常态（群全量消息里绝大多数没 @ 机器人），不打日志免得刷屏
    if (decision.reason !== 'not-mentioned' && decision.reason !== 'command' && decision.reason !== 'addressed-to-others') {
      ctx.logger.debug('消息不唤醒 Agent', { reason: decision.reason, scene: session.scene })
    }
    return
  }
  if (!isTextMessage(session) && decision.text.trim().length === 0) return

  ctx.logger.debug('唤醒 Agent', { reason: decision.reason, scene: session.scene })

  // 唤醒前缀已经剥掉（例如「/你好」→「你好」），不能再让 handleMessage 去猜
  await handleMessage(session, ctx, decision.text, config)
}

/**
 * 入站守卫：内容安全 + 依赖可用性。
 *
 * 抽出来是因为这两件事都属于「这条消息该不该继续处理」，
 * 和后面「怎么把它跑完」是两回事。混在一个 130 行的函数里时，
 * 改动投递逻辑得先读完整段守卫才敢动手。
 *
 * 返回 false = 已经处理完（拒绝并回复了），调用方直接 return。
 */
async function admitInbound(
  session: Session,
  ctx: PluginContext<AgentConfig>,
  config: AgentConfig,
  text: string,
): Promise<boolean> {
  const logger = ctx.logger

  // 内容安全（入站）。放在最前面：命中的消息不该花掉一次 LLM 调用，
  // 也不该进队列占住会话。对标 AstrBot 的 ContentSafetyCheckStage。
  // 这是**零成本**护栏：纯文本匹配，没有额外请求、没有额外存储。
  const keywords = parseKeywords(config.content_filter_keywords)
  if (keywords.length > 0) {
    const check = checkContent([text, session.quote?.content].filter(Boolean).join('\n'), keywords)
    if (check.blocked) {
      logger.warn('入站内容命中安全关键词，已拒绝', {
        conversation: conversationKey(session, config.isolate_sessions),
        // 日志里记命中的词便于运维排查，但不回给用户（否则等于交出规则）
        matched: check.matched,
      })
      await session.reply(BLOCKED_REPLY).catch(() => false)
      return false
    }
  }
  return true
}

/**
 * 解析 llm 服务。取不到时给用户一句能看懂的话，并返回 null。
 *
 * 不能让它抛：`ctx.service()` 在提供者被停用/卸载时抛错，直接抛就变成
 * 「用户发了消息、什么都没收到」。
 */
async function resolveLlmOrExplain(
  session: Session,
  ctx: PluginContext<AgentConfig>,
  config: AgentConfig,
): Promise<LLMService | null> {
  try {
    return ctx.service<LLMService>('llm')
  } catch {
    await session
      .reply('Agent 需要的「LLM 接口」插件没有启用。请在面板的插件页启用它，或者先安装。')
      .catch(() => false)
    ctx.logger.error('llm 服务不可用，无法处理消息', {
      conversation: conversationKey(session, config.isolate_sessions),
    })
    return null
  }
}

/**
 * 把 QQ 的入站消息准备成内部形状。
 *
 * 图片必须**在入站时**取回来：QQ 的图片 URL 带签名且有效期很短，
 * 等 cron 段（最坏 5 分钟后）再取可能已经 403。
 */
async function prepareInbound(
  session: Session,
  text: string,
  config: AgentConfig,
  llm: LLMService,
): Promise<InboundMessage> {
  const message = toInboundMessage(session, config.isolate_sessions)

  // 事件里拿到的正文可能带 /agent 前缀，剥掉
  const cleaned = text.replace(/^\/agent\s*/i, '').trim()
  if (cleaned || session.quote) message.text = cleaned

  // 取不到图片就把说明拼进正文，别让整条消息失败
  if (message.attachments.some((a) => a.type === 'image')) {
    // 非视觉模型只保留链接和能力说明，避免白下载、编码并持久化整张图片。
    const model = await llm.resolve(config.model).catch(() => null)
    if (!model?.capabilities.includes('image')) return message
    const hydrated = await hydrateImageAttachments(message.attachments)
    message.attachments = hydrated.attachments
    if (hydrated.notes.length) {
      const note = `（${hydrated.notes.join('；')}）`
      message.text = `${message.text}\n\n${note}`.trim()
      message.displayText = `${message.displayText}\n\n${note}`.trim()
    }
  }
  return message
}

/**
 * 聊天消息入口。
 *
 * 只做编排，三块细节各自独立（见上面的函数）：
 * 守卫 → 准备消息 → 投递到队列并尽量当场跑完。
 */
async function handleMessage(
  session: Session,
  ctx: PluginContext<AgentConfig>,
  text: string,
  resolvedConfig?: AgentConfig,
): Promise<void> {
  const deadline = Date.now() + INLINE_DEADLINE_MS
  const logger = ctx.logger
  const config = resolvedConfig ?? (await resolveConfig(ctx))

  if (!(await admitInbound(session, ctx, config, text))) return

  const llm = await resolveLlmOrExplain(session, ctx, config)
  if (!llm) return

  const message = await prepareInbound(session, text, config, llm)
  const tools = config.enable_tools ? coreTools(ctx) : null
  if (tools) {
    try { message.toolInvocation = await tools.capture() }
    catch { logger.warn('未能取得原始用户的工具调用凭据，本轮仅使用内置工具') }
  }
  const stub = agentStub(ctx, message.conversation)
  const reply = replyFromSession(session)

  // 记住这个会话，cron 兜底时要遍历。只在收到消息时记，不是每次取 stub 时记
  await rememberConversation(ctx, message.conversation)

  // 单聊先给个"正在输入"，缓解等待焦虑
  if (config.show_typing && session.scene === 'c2c') {
    void session.typing(10).catch(() => false)
  }

  const claimed = await stub.submit(message, {
    perMinute: config.rate_limit_per_minute,
  })

  // 被频率限制：明确告知用户，而不是静默丢弃。
  //
  // AstrBot 的默认策略是 `stall`（await sleep 等窗口过去），那在 Worker 里会吃光
  // 30 秒事件预算然后**用户什么都收不到** —— 比拒绝回复更糟。所以这里只用
  // 「回一句然后放弃」这一种策略。
  if (claimed.rateLimited) {
    const seconds = Math.max(1, Math.ceil(claimed.rateLimited.retryAfterMs / 1000))
    logger.info('触发频率限制，已拒绝', {
      conversation: message.conversation,
      retryAfterMs: claimed.rateLimited.retryAfterMs,
    })
    await reply(`说得有点快，等 ${seconds} 秒再继续吧。`).catch(() => false)
    return
  }

  if (!claimed.acquired || !claimed.runId || !claimed.message) {
    // 这个会话已经有人在跑，run 进了队列，**静默排队**。
    //
    // 不要回一句「上一条还在处理」：用户等一会儿自然就收到答复，
    // 中途插一条提示只会刷屏，而且同一会话连发几条时每次都要被敷衍一句。
    // 队列会由当前 run 跑完后 `release()` 链式认领（见 runUntilQueueEmpty），
    // 正常情况延迟只有几秒；执行者被掐断时由 cron 的每分钟恢复扫描兜底。
    return
  }

  // 立刻执行；软超时只结束等待，loop 在下一步之前按剩余预算保存并让出。
  const running = runUntilQueueEmpty(
    {
      ctx, logger, config, llm, agent: stub, leaseId: claimed.leaseId,
      reply: makeApiReply(ctx, claimed.message, config.reply_mention),
    },
    claimed.runId,
    claimed.message,
    deadline,
  )

  const outcome = await withBudget(running, INLINE_BUDGET_MS)

  if (outcome === 'timeout' || outcome === true) {
    logger.warn('内联执行超过等待预算，任务将按检查点接续', {
      conversation: message.conversation,
      runId: claimed.runId,
    })
    // waitUntil 只能使用原请求剩余的后台窗口，不能重置平台的 30 秒时限。
    // 达到执行条数上限后，剩余消息保留为 pending，由后续入站或 cron 兜底。
    if (outcome === 'timeout') ctx.waitUntil(running.catch(() => undefined))
  }
}

/**
 * 跑一个 run，跑完接着跑队列里的下一个，直到队列空或超出预算。
 *
 * 正常情况下上一个跑完就接着跑。达到条数/时间上限时不再认领，
 * 剩余 pending 消息由后续入站或 cron 的清理轮恢复。
 */
async function runUntilQueueEmpty(
  deps: RunDeps,
  runId: string,
  message: InboundMessage,
  deadline = Infinity,
): Promise<boolean> {
  // executeRun 内部的 release() 会顺手认领队列里的下一个并返回，
  // 所以这里循环到「没有下一个」为止。
  // 上限 5 个：防止某个会话积压几十条消息时一次请求跑太久
  for (let i = 0; i < 5; i += 1) {
    const next = await executeRun({
      ...deps,
      deadline,
      shouldClaimNext: () => i < 4 && Date.now() < deadline,
    }, runId, message)
    if (next.suspended) return true
    if (!next.next?.acquired || !next.next.runId || !next.next.message) return false
    runId = next.next.runId
    message = next.next.message
    // 同群的下一条可能来自另一个人，不能复用上一条的被动回复凭据或 @ 对象。
    deps = { ...deps, leaseId: next.next.leaseId, reply: makeApiReply(deps.ctx, message, deps.config.reply_mention) }
  }
  return false
}

// ---------------------------------------------------------------- cron 部分

/**
 * 安全地取 llm 服务。
 *
 * `ctx.service()` 在提供者被停用/卸载时会抛错。在事件处理器里让它抛是对的
 * （用户能立刻看到原因），但在 cron 里抛会让**每分钟都失败一次**、
 * 把日志刷满，还拖慢同一 invocation 里其他插件的定时任务。
 * 所以 cron 用这个：取不到就返回 null，由调用方安静跳过。
 */
function tryLLM(ctx: PluginContext<AgentConfig>): LLMService | null {
  try {
    return ctx.service<LLMService>('llm')
  } catch (error) {
    ctx.logger.warn('llm 服务不可用，本次 cron 跳过', {
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * 给一个会话补摘要（`summary` 模式，跑在 cron 里）。
 *
 * 没待摘要内容时只是一次存储读就返回——**不是每分钟都调模型**。
 * 真正调模型的频率取决于对话有多长（压缩发生得多频繁），
 * 个人机器人通常一天也就几次。
 */
async function maybeSummarize(
  ctx: PluginContext<AgentConfig>,
  stub: ReturnType<typeof agentStub>,
  config: AgentConfig,
  getLLM: () => LLMService | null,
): Promise<void> {
  try {
    const existing = await stub.summary()
    const llm = getLLM()
    if (!llm) return
    await summarizeForConversation({
      store: stub,
      llm,
      model: config.model,
      logger: ctx.logger,
      existing,
      onUsage: async (usage) => {
        await bumpDailyStats(ctx.db, dayKey(config.timezone), usage)
      },
    })
  } catch (error) {
    // 摘要失败不能拖累这个会话的滞留 run 恢复
    ctx.logger.warn('补摘要失败', { error: String(error) })
  }
}


/** cron 与其他插件共用 invocation，整轮最多使用 55 秒。 */
const CRON_BUDGET_MS = 55_000

/** 只扫描持久索引中的到期会话；按到期时间轮转，空闲会话清理后移出索引。 */
async function serviceConversationObjects(
  ctx: PluginContext<AgentConfig>,
  startedAt: number,
): Promise<void> {
  const entries = await dueRecovery(ctx.db, Date.now())
  if (!entries.length) return
  const config = await resolveConfig(ctx)
  const deadline = startedAt + CRON_BUDGET_MS
  const llm = tryLLM(ctx)
  for (const entry of entries) {
    if (Date.now() + 2_000 >= deadline) return
    // 先延后已处理的项，让后面的会话在下一轮优先被扫描。
    await finishRecovery(ctx.db, entry, Date.now() + 60_000)
    try {
      const stub = agentStub(ctx, entry.conversation)
      const picked = await stub.sweep(RUN_RETENTION_MS)
      if (picked.claimed.acquired && picked.claimed.runId && picked.claimed.message) {
        if (!llm) await stub.suspend(picked.claimed.runId, picked.claimed.leaseId)
        else await runUntilQueueEmpty({
          ctx, logger: ctx.logger, config, llm, agent: stub,
          leaseId: picked.claimed.leaseId,
          reply: makeApiReply(ctx, picked.claimed.message, config.reply_mention),
        }, picked.claimed.runId, picked.claimed.message, deadline)
      }
      if (llm && config.context_compression === 'summary' && Date.now() + 22_000 < deadline) {
        await maybeSummarize(ctx, stub, config, () => llm)
      }
      await finishRecovery(ctx.db, entry, await stub.nextWakeAt(RUN_RETENTION_MS))
    } catch (error) {
      ctx.logger.warn('恢复会话 DO 失败', { conversation: entry.conversation, error: String(error) })
    }
  }
}

/** 审计清理和迁移检查使用相同的节流间隔。 */
function shouldPrune(now: number): boolean {
  return now - pruneThrottle.at > PRUNE_INTERVAL_MS
}

/** 进程内节流状态，isolate 重建后重置。 */
const pruneThrottle = { at: 0 }

/**
 * 到期的定时任务：用保存的 prompt 重新跑一轮 agent。
 *
 * ## 关键：**提交即推进**
 *
 * `submit()` 一返回，这条提醒的责任就已经交给 DO 的队列了（入队失败会抛）。
 * 所以立刻推进 `due_at` / 标 `done`，而不是等「跑成功」。
 *
 * 以前是「跑成功才推进」，会造成同一条提醒执行两遍：
 * - 会话正忙 → 没抢到执行权，run 进了队列，`due_at` 不动 → 下一分钟 cron 又 submit 一份；
 * - 旧版本把可重试失败的 run 退回队列，`due_at` 还不动 → 同样重复。
 *
 * 推进失败（D1 抖动）时抛出去，让 cron 记录失败——宁可下一分钟重来，也不要静默吞掉。
 */
async function fireDueSchedules(
  ctx: PluginContext<AgentConfig>,
  startedAt: number,
  config: AgentConfig,
): Promise<void> {
  if (!config.enable_schedule) return

  const llm = tryLLM(ctx)
  if (!llm) return
  const due = await listDueSchedules(ctx.db, Date.now(), 3)
  if (due.length === 0) return
  // 给恢复扫描留出至少一次模型调用的预算，避免到期提醒持续饿死旧任务。
  const deadline = startedAt + 25_000

  for (const schedule of due) {
    if (Date.now() >= deadline) {
      ctx.logger.warn('cron 超出预算，剩余定时任务留待下一轮', { scheduleId: schedule.id })
      return
    }

    const message: InboundMessage = {
      conversation: schedule.conversation,
      // 定时任务由系统发起，不是「那个人正在说话」：用 `scheduler` 这个保留身份，
      // 权限层把它判成 owner 级（见 permissions/default-policy.ts）。
      // 以前传的是 created_by，但没带 memberRole → 角色 unknown → 只有 level 1，
      // 于是管理员建的、需要 http.request/schedule.* 的提醒到点会被自己拦下。
      userId: 'scheduler',
      userName: '',
      text: schedule.prompt,
      displayText: schedule.prompt,
      attachments: [],
      scene: schedule.scene,
      targetId: schedule.target_id,
      receivedAt: Date.now(),
    }

    const stub = agentStub(ctx, schedule.conversation)
    await trackRecovery(ctx.db, schedule.conversation)
    // 先入队：入队失败会抛，那就不推进，交给下一轮
    const claimed = await stub.submit(message)
    await advanceSchedule(ctx.db, schedule, Date.now())

    // 抢到执行权就当场跑（用户希望提醒准时到），没抢到就交给 DO 的队列，
    // 由 release() 链或每分钟的恢复扫描兜底。
    if (claimed.acquired && claimed.runId && claimed.message) {
      await runUntilQueueEmpty(
        {
          ctx, logger: ctx.logger, config, llm, agent: stub, leaseId: claimed.leaseId,
          reply: makeApiReply(ctx, claimed.message, config.reply_mention),
        },
        claimed.runId,
        claimed.message,
        deadline,
      )
    } else {
      ctx.logger.info('定时任务已入队，等队列执行', { scheduleId: schedule.id })
    }
  }
}

/** 清理 D1 里的工具审计。只在开了审计时才需要 */
async function maybePruneAudit(
  ctx: PluginContext<AgentConfig>,
  now: number,
  config: AgentConfig,
): Promise<void> {
  if (!config.enable_audit) return

  const removed = await pruneToolAudit(ctx.db, now - AUDIT_RETENTION_MS)
  if (removed > 0) ctx.logger.info('清理过期审计', { removed })
}

/** 清理过期的 MCP 调用日志与幂等记录（默认保留 7 天） */
async function maybePruneMcpRecords(ctx: PluginContext<AgentConfig>): Promise<void> {
  try {
    const store = new MCPConfigStore(ctx.db)
    await store.pruneOldRecords(AUDIT_RETENTION_MS)
  } catch (error) {
    ctx.logger.debug('清理过期 MCP 日志跳过', { error: String(error) })
  }
}

/**
 * 清理过期的受管正式交付文件（自 `created_at` 起保留 7 天）与临时/转换中间文件（保留 24 小时）。
 */
async function maybePruneArtifacts(ctx: PluginContext<AgentConfig>, now: number): Promise<void> {
  try {
    const r2Ok = await hasR2(ctx)
    const engine = await ensureArtifactEngineReady(ctx, r2Ok, ctx.logger)
    const pruned = await engine.service.pruneLifecycle(now)
    if (pruned.expiredArtifacts > 0 || pruned.tempObjects > 0) {
      ctx.logger.info('清理过期 Artifact 文件与临时对象', pruned)
    }
  } catch (error) {
    ctx.logger.debug('清理过期 Artifact 文件跳过', { error: String(error) })
  }
}

/** 在 cron 剩余预算内低频消费长期记忆异步提取队列，避免每条普通消息都调用模型 */
async function maybeFlushMemoryQueue(
  ctx: PluginContext<AgentConfig>,
  startedAt: number,
  config: AgentConfig,
): Promise<void> {
  if (!config.enable_memory) return
  const deadline = startedAt + CRON_BUDGET_MS
  if (Date.now() + 10_000 >= deadline) return
  const llm = tryLLM(ctx)
  if (!llm) return
  try {
    const engine = await createMemoryEngineFromContext(ctx)
    await engine.flushExtractionQueue({
      llm,
      model: config.model,
      deadline,
      limit: 2,
    })
  } catch (error) {
    ctx.logger.warn('长期记忆异步提取队列处理失败', { error: String(error) })
  }
}

// ---------------------------------------------------------------- 工具函数

/**
 * 取会话的 DO stub。
 *
 * **不再顺带记录会话列表**：上一版每次调用都读一次 KV、必要时再写一次。
 * cron 里每个会话每分钟调一次，就是每分钟 N 次 KV 读——免费版 KV 只有
 * 10 万读/日、1,000 写/日，这么用很快打满。
 *
 * 现在由 `rememberConversation()` 在**收到消息时**记一次（低频、有去重）。
 */
function agentStub(
  ctx: PluginContext<AgentConfig>,
  conversation: string,
): DurableObjectStub<Agent> {
  return ctx.durable.get<Agent>('Agent', conversation)
}

/** 每次入队前登记恢复索引；KV 只维护管理页的最近会话列表。 */
async function rememberConversation(
  ctx: PluginContext<AgentConfig>,
  conversation: string,
): Promise<void> {
  await trackRecovery(ctx.db, conversation)
  try {
    const list = (await ctx.kv.getJSON<string[]>('conversations')) ?? []
    if (list.includes(conversation)) return
    const next = [...list, conversation].slice(-MAX_TRACKED_CONVERSATIONS)
    await ctx.kv.put('conversations', JSON.stringify(next))
  } catch {
    // 记录失败不影响对话
  }
}

/**
 * 按实际认领的消息创建回复通道，供入站执行、队列接续与 cron 共用。
 *
 * 优先用被动回复（`messageId` 还在有效期内，群聊 5 分钟），过期就退回主动消息。
 * 主动消息在群里需要群主授权，失败时只能记日志——这时候用户确实收不到，
 * 但那是平台限制，不是 bug。
 */
function makeApiReply(
  ctx: PluginContext<AgentConfig>,
  message: InboundMessage,
  /** @ 说话人的模式（配置项 reply_mention） */
  mentionMode: MentionMode = 'off',
): ReplyFn {
  const target = { scene: message.scene, id: message.targetId } as Parameters<
    typeof ctx.api.sendMessage
  >[0]

  // 一次 run 里回复可能被拆成多条（媒体 + 文本），msg_seq 必须递增，
  // 否则平台会把后一条当成重复消息丢掉
  let seq = 2
  const nextOptions = () =>
    message.passiveMessageId ? { messageId: message.passiveMessageId, msgSeq: seq++ } : {}

  const reply = (async (text: string) => {
    // @ 只加在**文本**回复上：媒体消息带 @ 会变成独立一行，看着很怪
    const withAt = withMention(text, message.userId, message.scene, mentionMode)
    // 默认使用原生 Markdown；明确的 MD 权限拒绝由框架回退为文本，保留被动回复凭据。
    const result = await ctx.api.sendMessage(target, { markdown: { content: withAt } }, nextOptions())
    if (!result.ok) {
      ctx.logger.warn('主动回复失败', { conversation: message.conversation, error: result.error })
    }
    return result.ok
  }) as ReplyFn

  reply.media = async (item: import('./tools/types.js').OutboundMedia) => {
    // 拆成平台认识的形状：图片用 `image` 简写，其余走 `media`
    const payload =
      item.type === 'image'
        ? {
            ...(item.caption ? { text: item.caption } : {}),
            image: { ...(item.url ? { url: item.url } : {}), ...(item.base64 ? { base64: item.base64 } : {}) },
          }
        : {
            ...(item.caption ? { text: item.caption } : {}),
            media: {
              type: item.type,
              ...(item.url ? { url: item.url } : {}),
              ...(item.base64 ? { base64: item.base64 } : {}),
              ...(item.filename ? { filename: item.filename } : {}),
            },
          }

    const result = await ctx.api.sendMessage(target, payload, nextOptions())
    if (!result.ok) {
      // 媒体发送失败（URL 过期、格式不支持、超限）是常见情况，
      // 退化成把链接放进正文，至少用户还能自己点开
      ctx.logger.warn('媒体回复失败', {
        conversation: message.conversation,
        type: item.type,
        error: result.error,
      })
      if (item.url) return reply(`${item.caption ?? ''} ${item.url}`.trim() || item.url)
    }
    return result.ok
  }

  return reply
}

/** 把时间戳格式化成配置时区的短格式。时区写错时退回 ISO */
function formatScheduleTime(epochMs: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: timezone,
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(epochMs))
  } catch {
    return new Date(epochMs).toISOString()
  }
}

/** 给一个 Promise 套时间预算；超时不取消原任务，只是不再等它 */
async function withBudget<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
