import type { Logger, PluginContext } from '@qqbot/sdk'
import { describe, expect, it, vi } from 'vitest'
import { buildRegistry, executeRun, type AgentStub, type ReplyFn } from '../agent/run.js'
import { defaultConfig, type AgentConfig } from '../config/index.js'
import type { LLMService } from '../llm/contract.js'
import { createToolRegistry } from '../tools/registry.js'
import type { OutboundMedia } from '../tools/types.js'
import { createTestDb } from '../store/sqlite-test-db.js'
import type { InboundMessage } from '../types.js'
import { uint8ToBase64, utf8Encode } from './binary.js'
import {
  ArtifactDelivery,
  ArtifactValidator,
  FORMAL_ARTIFACT_RETENTION_MS,
  createArtifactEngine,
  createArtifactTools,
  createDefaultArtifactRegistry,
} from './index.js'

const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
}

// 1x1 合法 PNG Base64（用于远程渲染截图校验测试）
const VALID_1X1_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

describe('Phase 4 & 5 — ArtifactValidator、ArtifactDelivery、10 项 artifact.* 工具与 Agent Loop 深度集成', () => {
  it('ArtifactValidator：执行二进制头校验、DOCX/PPTX 转 PDF 渲染级联校验与受控自动修复上限保护', async () => {
    const store = createTestDb()
    try {
      const engine = createArtifactEngine({
        db: store.db,
        r2Ready: false,
        enableRenderVerification: true,
        maxRepairAttempts: 2,
      })

      // 1. 空文件与损坏头立即拦截，绝不伪造通过
      const emptyCheck = await engine.validator.validate({
        format: 'docx',
        bytes: new Uint8Array(0),
      })
      expect(emptyCheck.valid).toBe(false)
      expect(emptyCheck.issues.some((i) => i.code === 'EMPTY_FILE')).toBe(true)

      const badPdfCheck = await engine.validator.validate({
        format: 'pdf',
        bytes: utf8Encode('not-a-pdf-header'),
      })
      expect(badPdfCheck.valid).toBe(false)
      expect(badPdfCheck.issues.some((i) => i.code === 'INVALID_PDF_MAGIC')).toBe(true)

      // 2. DOCX 与 PPTX 自动触发转 PDF 渲染级联校验，产出 renderedPdfValid 与 renderedPdfPages
      const docxProvider = engine.registry.require('docx')
      const createdDocx = await docxProvider.create({
        format: 'docx',
        filename: '渲染核验测试.docx',
        spec: {
          title: '渲染核验测试',
          headerText: '小满质量检查',
          showPageNumbers: true,
          blocks: [
            { type: 'heading', level: 1, text: '一、渲染核验背景' },
            {
              type: 'paragraph',
              text: '验证 ArtifactValidator 在 OOXML 检查之外同时完成 PDF 渲染版面与文本提取核验。',
            },
          ],
        },
      })
      const docxVal = await engine.validator.validate({
        format: 'docx',
        bytes: createdDocx.bytes,
        filename: '渲染核验测试.docx',
      })
      expect(docxVal.valid).toBe(true)
      expect(docxVal.stats['renderedPdfValid']).toBe(true)
      expect(Number(docxVal.stats['renderedPdfPages'])).toBeGreaterThanOrEqual(1)

      const pptxProvider = engine.registry.require('pptx')
      const createdPptx = await pptxProvider.create({
        format: 'pptx',
        filename: '路演渲染核验.pptx',
        spec: {
          title: '路演渲染核验',
          theme: 'executive-navy',
          slides: [
            { layout: 'cover', title: 'AI Agent 创业路演', subtitle: '渲染级联质量校验' },
            { layout: 'bullets', title: '核心壁垒', bullets: ['多格式引擎', '渲染级质检', 'QQ 直出交付'] },
          ],
        },
      })
      const pptxVal = await engine.validator.validate({
        format: 'pptx',
        bytes: createdPptx.bytes,
        filename: '路演渲染核验.pptx',
      })
      expect(pptxVal.valid).toBe(true)
      expect(pptxVal.stats['renderedPdfValid']).toBe(true)
      expect(Number(pptxVal.stats['renderedPdfPages'])).toBeGreaterThanOrEqual(2)

      // 3. 远程 /v1/render-preview 返回损坏截图时被 RENDER_SNAPSHOT_CORRUPT 精准捕获
      const badRemoteEngine = createArtifactEngine({
        db: store.db,
        r2Ready: false,
        converterConfig: {
          artifactWorkerUrl: 'https://artifact-worker.example.com',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/v1/render-preview')) {
              return Response.json({
                totalPages: 1,
                pages: [
                  {
                    pageNumber: 1,
                    summary: '损坏截图',
                    imageBase64: uint8ToBase64(new Uint8Array([1, 2, 3, 4, 5])),
                  },
                ],
              })
            }
            return new Response('not found', { status: 404 })
          },
        },
      })
      const corruptSnapVal = await badRemoteEngine.validator.validate({
        format: 'docx',
        bytes: createdDocx.bytes,
      })
      expect(corruptSnapVal.valid).toBe(false)
      expect(corruptSnapVal.issues.some((i) => i.code === 'RENDER_SNAPSHOT_CORRUPT')).toBe(true)

      // 4. 远程 /v1/render-preview 返回合法 PNG 截图时顺利通过
      const goodRemoteEngine = createArtifactEngine({
        db: store.db,
        r2Ready: false,
        converterConfig: {
          artifactWorkerUrl: 'https://artifact-worker.example.com',
          fetchImpl: async (url) => {
            if (String(url).endsWith('/v1/render-preview')) {
              return Response.json({
                totalPages: 1,
                pages: [
                  {
                    pageNumber: 1,
                    summary: '正常截图',
                    imageBase64: VALID_1X1_PNG_BASE64,
                  },
                ],
              })
            }
            return new Response('not found', { status: 404 })
          },
        },
      })
      const goodSnapVal = await goodRemoteEngine.validator.validate({
        format: 'docx',
        bytes: createdDocx.bytes,
      })
      expect(goodSnapVal.valid).toBe(true)
      expect(goodSnapVal.stats['previewSnapshotsChecked']).toBe(1)

      // 5. validateAndRepair 对不可自动修复的损坏包严格遵守 maxAttempts 上限，不伪造 valid
      const registry = createDefaultArtifactRegistry()
      const validator = new ArtifactValidator({
        registry,
        enableRenderVerification: false,
        defaultMaxRepairAttempts: 2,
      })
      const unrepairable = await validator.validateAndRepair({
        format: 'docx',
        bytes: new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x99]),
        filename: 'broken.docx',
        maxAttempts: 2,
      })
      expect(unrepairable.validation.valid).toBe(false)
      expect(unrepairable.attempts).toBeLessThanOrEqual(2)
    } finally {
      store.close()
    }
  })

  it('ArtifactDelivery：覆盖 QQ 成功发送、幂等防重复、大小超限、场景限制、超时重试、跨用户隔离与 7 天过期拦截', async () => {
    const store = createTestDb()
    try {
      const engine = createArtifactEngine({
        db: store.db,
        r2Ready: false,
        deliveryRetryDelayMs: 0,
      })

      const actorA = {
        userId: 'user_alice',
        conversationId: 'group:g100',
        scene: 'group',
        targetId: 'g100',
        runId: 'run_delivery_1',
      }

      const created = await engine.service.create(actorA, {
        format: 'docx',
        filename: '交付验收报告.docx',
        spec: {
          title: '交付验收报告',
          blocks: [
            { type: 'heading', level: 1, text: '第一章 交付测试' },
            { type: 'paragraph', text: '测试 QQ 富媒体文件交付全链路边界。' },
          ],
        },
      })

      // 1. 首次交付成功，且幂等重放不会二次触发 QQ 上传
      const sentPayloads: OutboundMedia[] = []
      const sendMedia = vi.fn(async (item: OutboundMedia) => {
        sentPayloads.push(item)
        return true
      })

      const first = await engine.delivery.deliver({
        actor: actorA,
        artifactId: created.artifact.id,
        caption: '报告已生成',
        sendMedia,
      })
      expect(first.ok).toBe(true)
      expect(first.skippedDuplicate).toBeUndefined()
      expect(sendMedia).toHaveBeenCalledTimes(1)
      expect(sentPayloads[0]?.type).toBe('file')
      expect(sentPayloads[0]?.filename).toBe('交付验收报告.docx')
      expect(sentPayloads[0]?.base64?.length).toBeGreaterThan(100)
      expect(sentPayloads[0]?.url).toBeUndefined() // 严禁暴露公开 URL

      const duplicate = await engine.delivery.deliver({
        actor: actorA,
        artifactId: created.artifact.id,
        sendMedia,
      })
      expect(duplicate.ok).toBe(true)
      expect(duplicate.skippedDuplicate).toBe(true)
      expect(sendMedia).toHaveBeenCalledTimes(1)

      // 2. 跨用户越权投递被拒绝
      const crossUser = await engine.delivery.deliver({
        actor: { ...actorA, userId: 'user_mallory', runId: 'run_mallory' },
        artifactId: created.artifact.id,
        sendMedia,
      })
      expect(crossUser.ok).toBe(false)
      expect(crossUser.errorCode).toBe('permission_denied')

      // 3. 不支持原生文件直传的场景（guild）优雅反馈
      const guildRes = await engine.delivery.deliver({
        actor: { ...actorA, scene: 'guild', runId: 'run_guild' },
        artifactId: created.artifact.id,
        sendMedia,
      })
      expect(guildRes.ok).toBe(false)
      expect(guildRes.errorCode).toBe('scene_unsupported')

      // 4. 文件超过 QQ 平台大小上限时拦截并记录账本
      const tinyLimitDelivery = new ArtifactDelivery({
        service: engine.service,
        maxFileBytes: 128,
        retryDelayMs: 0,
      })
      const tooLarge = await tinyLimitDelivery.deliver({
        actor: { ...actorA, runId: 'run_oversize' },
        artifactId: created.artifact.id,
        sendMedia,
      })
      expect(tooLarge.ok).toBe(false)
      expect(tooLarge.errorCode).toBe('file_too_large')

      // 5. 瞬时网络超时自动重试 1 次后恢复成功
      let attempts = 0
      const flakySender = vi.fn(async () => {
        attempts += 1
        if (attempts === 1) throw new Error('network timeout')
        return true
      })
      const recovered = await engine.delivery.deliver({
        actor: { ...actorA, runId: 'run_flaky_ok' },
        artifactId: created.artifact.id,
        sendMedia: flakySender,
      })
      expect(recovered.ok).toBe(true)
      expect(flakySender).toHaveBeenCalledTimes(2)

      // 6. 满 7 天后过期文件拒绝投递
      const expiredTime = created.artifact.createdAt + FORMAL_ARTIFACT_RETENTION_MS + 1_000
      await engine.service.pruneLifecycle(expiredTime)
      const afterExpire = await engine.delivery.deliver({
        actor: { ...actorA, runId: 'run_after_7d' },
        artifactId: created.artifact.id,
        sendMedia,
      })
      expect(afterExpire.ok).toBe(false)
      expect(afterExpire.errorCode).toBe('expired_or_missing')
    } finally {
      store.close()
    }
  })

  it('10 项 artifact.* 工具与 Agent executeRun 全流程打通：自动激活技能、读取上传资料、多步生成/编辑/转换并保持检查点轻量化', async () => {
    const store = createTestDb()
    try {
      const engine = createArtifactEngine({
        db: store.db,
        r2Ready: false,
        deliveryRetryDelayMs: 0,
      })

      // 构造一份用户上传的参考资料（Markdown 字节）用于测试 artifact.read(attachmentIndex=1)
      const uploadedMaterial = utf8Encode(
        '# 云原生智能客服商业资料\n\n- 2026 Q1 ARR：1280 万元\n- 毛利率：76%\n- 核心客户续费率：118%',
      )
      const uploadedBase64 = uint8ToBase64(uploadedMaterial)

      const tools = createArtifactTools({
        getService: () => engine.service,
      })
      expect(tools.map((t) => t.definition.name)).toEqual([
        'artifact.create',
        'artifact.read',
        'artifact.edit',
        'artifact.convert',
        'artifact.validate',
        'artifact.preview',
        'artifact.list',
        'artifact.get',
        'artifact.export',
        'artifact.delete',
      ])

      const registry = createToolRegistry(tools)
      const baseExecCtx = {
        db: store.db,
        logger: noopLogger,
        conversationId: 'c2c:u_founder',
        actorId: 'u_founder',
        actorRole: 'unknown' as const,
        scene: 'c2c',
        targetId: 'u_founder',
        runId: 'run_tools_e2e',
        stepId: '1',
        timezone: 'Asia/Shanghai',
        inboundAttachments: [
          {
            type: 'file' as const,
            filename: 'business-brief.md',
            contentType: 'text/markdown',
            dataBase64: uploadedBase64,
          },
        ],
      }

      // 1. 读取用户上传附件（普通未知群角色 / 单聊用户 level 1 均可正常读取自己的上传附件）
      const readUploadRes = await registry.execute('artifact.read', {
        ...baseExecCtx,
        toolCallId: 'tc_read_upload',
        input: { attachmentIndex: 1 },
      })
      expect(readUploadRes.status).toBe('success')
      expect((readUploadRes.output as { text: string }).text).toContain('1280 万元')

      // 2. 创建 DOCX（测试 markdown 宽松规格自动归一化）
      const createRes = await registry.execute('artifact.create', {
        ...baseExecCtx,
        toolCallId: 'tc_create_docx',
        input: {
          format: 'docx',
          filename: '商业分析简报.docx',
          spec: {
            title: '云原生智能客服商业分析简报',
            markdown: '# 一、核心经营指标\n- 2026 Q1 ARR 达到 1280 万元\n- 毛利率稳定在 76%',
          },
        },
      })
      expect(createRes.status).toBe('success')
      const docxId = (createRes.output as { artifactId: string }).artifactId
      expect(createRes.artifacts?.[0]).toMatchObject({
        type: 'file',
        artifactId: docxId,
        artifactVersion: 1,
        filename: '商业分析简报.docx',
      })
      // 检查点引用轻量化：ToolResult.artifacts 不直接塞入巨型 base64
      expect(createRes.artifacts?.[0]?.base64).toBeUndefined()

      // 3. 编辑 DOCX 生成 v2，并验证 v1 历史版本仍可读取且 7 天过期时间不因编辑被重置
      const beforeEdit = await engine.service.get(
        {
          userId: 'u_founder',
          conversationId: 'c2c:u_founder',
          scene: 'c2c',
          targetId: 'u_founder',
        },
        docxId,
      )
      const editRes = await registry.execute('artifact.edit', {
        ...baseExecCtx,
        toolCallId: 'tc_edit_docx',
        input: {
          artifactId: docxId,
          changeSummary: '补充第二章风险提示',
          edit: {
            appendBlocks: [
              { type: 'heading', level: 1, text: '二、风险与应对策略' },
              { type: 'paragraph', text: '持续优化算力推理成本与大客户交付周期。' },
            ],
          },
        },
      })
      expect(editRes.status).toBe('success')
      expect((editRes.output as { version: number }).version).toBe(2)
      expect((editRes.output as { expiresAt: number }).expiresAt).toBe(
        beforeEdit.artifact.expiresAt,
      )

      const readV1 = await registry.execute('artifact.read', {
        ...baseExecCtx,
        toolCallId: 'tc_read_v1',
        input: { artifactId: docxId, version: 1 },
      })
      expect((readV1.output as { text: string }).text).not.toContain('风险与应对策略')

      // 4. 转换 DOCX 为 PDF + validate + preview + list + get + export + delete
      const convertRes = await registry.execute('artifact.convert', {
        ...baseExecCtx,
        toolCallId: 'tc_convert_pdf',
        input: { artifactId: docxId, targetFormat: 'pdf', targetFilename: '商业分析简报.pdf' },
      })
      expect(convertRes.status).toBe('success')
      const pdfId = (convertRes.output as { artifactId: string }).artifactId

      const valRes = await registry.execute('artifact.validate', {
        ...baseExecCtx,
        toolCallId: 'tc_val',
        input: { artifactId: pdfId },
      })
      expect((valRes.output as { valid: boolean }).valid).toBe(true)

      const prevRes = await registry.execute('artifact.preview', {
        ...baseExecCtx,
        toolCallId: 'tc_prev',
        input: { artifactId: pdfId, maxPages: 3 },
      })
      expect((prevRes.output as { totalItems: number }).totalItems).toBeGreaterThanOrEqual(1)

      const listRes = await registry.execute('artifact.list', {
        ...baseExecCtx,
        toolCallId: 'tc_list',
        input: {},
      })
      expect((listRes.output as { count: number }).count).toBe(2)

      const getRes = await registry.execute('artifact.get', {
        ...baseExecCtx,
        toolCallId: 'tc_get',
        input: { artifactId: docxId },
      })
      expect((getRes.output as { versions: unknown[] }).versions).toHaveLength(2)

      const exportRes = await registry.execute('artifact.export', {
        ...baseExecCtx,
        toolCallId: 'tc_export',
        input: { artifactId: docxId, version: 1, caption: '初版归档' },
      })
      expect(exportRes.artifacts?.[0]).toMatchObject({
        artifactId: docxId,
        artifactVersion: 1,
      })

      const delRes = await registry.execute('artifact.delete', {
        ...baseExecCtx,
        toolCallId: 'tc_del',
        input: { artifactId: pdfId },
      })
      expect((delRes.output as { deleted: boolean }).deleted).toBe(true)

      // 5. 验证真实 executeRun 自动选择 Skill、调用 artifact.create 并通过 ArtifactDelivery 发送文件到 QQ
      const pluginCtx = {
        plugin: { name: 'agent', version: '0.1.0' },
        botId: 'bot_1',
        config: { ...defaultConfig, enable_skills: true, enable_artifacts: true, enable_vfs: false },
        logger: noopLogger,
        kv: {
          async get() { return null },
          async getJSON() { return null },
          async put() {},
          async delete() {},
          async list() { return [] },
        },
        db: store.db,
        r2: undefined,
        api: {},
        durable: {},
        botAdmins: [],
        service: () => ({}),
        waitUntil: () => {},
      } as unknown as PluginContext<AgentConfig>

      const builtReg = await buildRegistry(pluginCtx, pluginCtx.config, false)
      const regToolNames = builtReg.list().map((t) => t.definition.name)
      expect(regToolNames).toContain('artifact.create')
      expect(regToolNames).toContain('skills.activate')

      let llmStep = 0
      let capturedFirstMessages: unknown[] = []
      const fakeLlm: LLMService = {
        contractVersion: 1,
        listModels: async () => [],
        resolve: async () => ({
          alias: 'chat',
          provider: 'test',
          provider_name: 'test',
          model: 'test',
          capabilities: ['text', 'tools'],
        }),
        ping: async () => ({ ok: true, latency_ms: 1 }),
        stream: async function* () {},
        chat: async (req) => {
          llmStep += 1
          if (llmStep === 1) {
            capturedFirstMessages = req.messages
            return {
              text: '',
              tool_calls: [
                {
                  id: 'call_docx_1',
                  name: 'artifact.create',
                  arguments: JSON.stringify({
                    format: 'docx',
                    filename: '机器学习课程报告.docx',
                    spec: {
                      title: '机器学习导论课程报告',
                      headerText: '课程报告',
                      showPageNumbers: true,
                      blocks: [
                        { type: 'heading', level: 1, text: '一、研究概述' },
                        { type: 'paragraph', text: '本报告系统梳理监督学习与深度神经网络的核心原理。' },
                      ],
                    },
                  }),
                },
              ],
              alias: 'chat',
              provider: 'test',
              model: 'test',
              latency_ms: 2,
            }
          }
          return {
            text: '课程报告《机器学习课程报告.docx》已进入后台生成与交付队列。',
            alias: 'chat',
            provider: 'test',
            model: 'test',
            latency_ms: 2,
          }
        },
      }

      const savedCheckpoints: unknown[] = []
      const deliveredFiles: OutboundMedia[] = []
      const textReplies: string[] = []
      const replyFn = Object.assign(
        async (text: string) => {
          textReplies.push(text)
          return true
        },
        {
          media: async (item: OutboundMedia) => {
            deliveredFiles.push(item)
            return true
          },
        },
      ) as ReplyFn

      const stub: AgentStub = {
        history: async () => [],
        saveCheckpoint: async (_id, cp) => {
          savedCheckpoints.push(structuredClone(cp))
          return true
        },
        release: async () => ({ acquired: false }),
        retryLater: async () => ({ acquired: false }),
        stageSummary: async () => {},
        summary: async () => null,
      }

      const inboundMsg: InboundMessage = {
        conversation: 'group:g_course',
        userId: 'u_student',
        userName: '小李',
        // 模拟真实 QQ 群消息未下发角色（unknown = level 1）
        memberRole: 'unknown',
        scene: 'group',
        targetId: 'g_course',
        text: '小满，帮我写一份机器学习课程报告 Word 文档',
        displayText: '小满，帮我写一份机器学习课程报告 Word 文档',
        attachments: [],
        receivedAt: Date.now(),
      }

      const runRes = await executeRun(
        {
          ctx: pluginCtx,
          logger: noopLogger,
          config: pluginCtx.config,
          llm: fakeLlm,
          agent: stub,
          reply: replyFn,
          retryDelayMs: 0,
        },
        'run_student_1',
        inboundMsg,
      )

      expect(runRes.ok).toBe(true)
      expect(runRes.replied).toBe(true)
      // 自动选择了 academic-writer + docx 技能并注入到本轮 user 消息的 <active_skill> 中
      const firstRunDump = JSON.stringify(capturedFirstMessages)
      expect(firstRunDump).toContain('[academic-writer]')
      expect(firstRunDump).toContain('[docx]')
      // 生产 Agent 通过持久化队列异步生成文件；这里验证任务入队与检查点不携带二进制。
      const queuedJob = await pluginCtx.db.first<{ filename: string; format: string; status: string }>(
        'SELECT filename, format, status FROM {artifact_async_jobs} WHERE user_id = ? AND user_conversation = ? ORDER BY created_at DESC LIMIT 1',
        'u_student',
        'group:g_course',
      )
      expect(queuedJob).toEqual({ filename: '机器学习课程报告.docx', format: 'docx', status: 'pending' })
      expect(deliveredFiles).toHaveLength(0)
      expect(JSON.stringify(savedCheckpoints)).not.toContain('UEsDB')
      expect(textReplies[0]).toContain('后台生成与交付队列')
    } finally {
      store.close()
    }
  })
})
