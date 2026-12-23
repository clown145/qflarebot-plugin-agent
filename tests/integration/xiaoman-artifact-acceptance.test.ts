/**
 * Xiaoman Artifact Engine V1.0 + Skills Engine V1.0
 * Phase 6 — 真实 QQ 协议框架全链路验收测试与性能基准套件
 *
 * 覆盖任务书第九节（9.2 六大集成测试 + 9.3 性能基准）与第十二节（终极四格式商业分析演示）：
 * - 使用真实 QFlareBot 框架 `buildSession` + `dispatch` + `ContextFactory` + `PluginRegistry`
 * - 使用真实 `QQBotClient` V2 富媒体协议（`POST /v2/groups/{id}/files` `file_type: 4` + `POST /v2/groups/{id}/messages` `msg_type: 7`）
 * - 使用真实 `Agent` Durable Object + 真实 SQLite D1 存储
 * - 从拦截到的 QQ HTTP 上传请求体中直接解码 `file_data` Base64 二进制，重新用四大 Provider 打开解析并验证内容、排版、公式、图表与多版本可追溯性。
 */
import { QQBotClient } from '@qqbot/api'
import { buildSession, dispatch } from '@qqbot/runtime/testing'
import { describe, expect, it, vi } from 'vitest'
import { base64ToUint8 } from '../../src/artifacts/binary.js'
import { processOneArtifactAsyncJob } from '../../src/agent/run.js'
import {
  DocxProvider,
  FORMAL_ARTIFACT_RETENTION_MS,
  PdfProvider,
  PptxProvider,
  XlsxProvider,
  createArtifactEngine,
} from '../../src/artifacts/index.js'
import type { LLMChatRequest } from '../../src/llm/contract.js'
import { config as baseHarnessConfig, harness, logger, result, setupIntegrationTests } from './harness.js'

setupIntegrationTests()

interface CapturedQqUploadedFile {
  targetPath: string
  fileName: string
  fileType: number
  bytes: Uint8Array
  fileInfo: string
}

interface CapturedQqMessage {
  targetPath: string
  body: Record<string, unknown>
}

interface BenchmarkEntry {
  scenario: string
  totalWallMs: number
  filesDelivered: Array<{
    filename: string
    format: string
    byteSize: number
  }>
}

const benchmarkResults: BenchmarkEntry[] = []

function createBinaryR2Bucket(): R2Bucket & { readonly objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>()
  const uploadedTimes = new Map<string, Date>()
  const metadataMap = new Map<string, Record<string, string> | undefined>()

  const toR2Obj = (key: string, data: Uint8Array) => ({
    key,
    size: data.byteLength,
    uploaded: uploadedTimes.get(key) ?? new Date(),
    customMetadata: metadataMap.get(key),
    arrayBuffer: async () => data.slice().buffer,
    text: async () => new TextDecoder().decode(data),
    json: async () => JSON.parse(new TextDecoder().decode(data)) as unknown,
    body: new Response(data.slice().buffer).body,
  })

  return {
    objects,
    async get(key: string) {
      const val = objects.get(key)
      return val ? toR2Obj(key, val) : null
    },
    async head(key: string) {
      const val = objects.get(key)
      return val ? toR2Obj(key, val) : null
    },
    async put(
      key: string,
      value: unknown,
      opts?: { customMetadata?: Record<string, string> },
    ) {
      let bytes: Uint8Array
      if (value instanceof Uint8Array) {
        bytes = value.slice()
      } else if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value.slice(0))
      } else {
        bytes = new TextEncoder().encode(String(value))
      }
      objects.set(key, bytes)
      uploadedTimes.set(key, new Date())
      metadataMap.set(key, opts?.customMetadata)
      return toR2Obj(key, bytes)
    },
    async delete(keys: string | string[]) {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        objects.delete(k)
        uploadedTimes.delete(k)
        metadataMap.delete(k)
      }
    },
    async list(opts?: { prefix?: string; limit?: number; cursor?: string }) {
      const prefix = opts?.prefix ?? ''
      const allKeys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort()
      const start = opts?.cursor ? Number(opts.cursor) : 0
      const limit = opts?.limit ?? 1000
      const slice = allKeys.slice(start, start + limit)
      const next = start + slice.length
      return {
        objects: slice.map((k) => toR2Obj(k, objects.get(k)!)),
        delimitedPrefixes: [],
        truncated: next < allKeys.length,
        ...(next < allKeys.length ? { cursor: String(next) } : {}),
      }
    },
  } as unknown as R2Bucket & { readonly objects: Map<string, Uint8Array> }
}

/**
 * 搭建带真实 `QQBotClient` HTTP 富媒体上传与外部附件下载路由的完整 QQ 会话测试环境。
 */
async function createQqAcceptanceApp(
  chatImpl: (req: LLMChatRequest, stepIndex: number) => Promise<ReturnType<typeof result>>,
  externalFiles: Record<string, { bytes: Uint8Array; contentType: string }> = {},
) {
  let stepCounter = 0
  const chat = vi.fn(async (req: LLMChatRequest) => {
    stepCounter += 1
    return chatImpl(req, stepCounter)
  })

  const h = await harness(chat, [])
  // 替换 `@qqbot/runtime/testing` 默认只按 UTF-8 字符串解码的简易 createR2()，
  // 挂载与真实 Cloudflare R2 一致的二进制无损 R2Bucket，以通过 ArtifactStorage 的 SHA-256 严格完整性校验。
  const binaryBucket = createBinaryR2Bucket()
  ;(h.env as unknown as { R2: R2Bucket }).R2 = binaryBucket

  h.snapshot.plugins['agent']!.config = {
    ...baseHarnessConfig,
    enable_tools: true,
    enable_skills: true,
    enable_artifacts: true,
    enable_memory: true,
    max_model_steps: 15,
    max_tool_calls: 20,
  }
  Object.assign(h, h.fresh())

  const uploadedFiles: CapturedQqUploadedFile[] = []
  const sentMessages: CapturedQqMessage[] = []
  let fileSeq = 0
  let simulateNextUploadFailure = false

  const unifiedFetch = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url

    // 1. 外部用户上传资料下载（如 QQ CDN 上的用户上传 .docx / .xlsx 资料）
    const ext = externalFiles[url]
    if (ext) {
      const buf = ext.bytes.slice().buffer
      return new Response(buf, {
        status: 200,
        headers: {
          'content-type': ext.contentType,
          'content-length': String(ext.bytes.byteLength),
        },
      })
    }

    // 2. QQ 官方 V2 富媒体文件上传接口：POST /v2/groups/{id}/files 或 /v2/users/{id}/files
    if (/\/v2\/(?:groups|users)\/[^/]+\/files$/.test(url)) {
      if (simulateNextUploadFailure) {
        simulateNextUploadFailure = false
        return Response.json({ code: 50001, message: 'transient gateway timeout' }, { status: 502 })
      }
      const payload = JSON.parse(String(init?.body ?? '{}')) as {
        file_type: number
        srv_send_msg: boolean
        file_data?: string
        file_name?: string
      }
      fileSeq += 1
      const fileInfo = `qq_file_info_token_${fileSeq}`
      const bytes = payload.file_data ? base64ToUint8(payload.file_data) : new Uint8Array(0)
      uploadedFiles.push({
        targetPath: new URL(url).pathname,
        fileName: payload.file_name ?? `unnamed_${fileSeq}`,
        fileType: payload.file_type,
        bytes,
        fileInfo,
      })
      return Response.json({
        file_info: fileInfo,
        file_uuid: `uuid_${fileSeq}`,
        ttl: 3600,
      })
    }

    // 3. QQ 官方 V2 消息发送接口：POST /v2/groups/{id}/messages 或 /v2/users/{id}/messages
    if (/\/v2\/(?:groups|users)\/[^/]+\/messages$/.test(url)) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      sentMessages.push({
        targetPath: new URL(url).pathname,
        body,
      })
      return Response.json({ id: `qq_msg_${sentMessages.length}` })
    }

    return new Response('unexpected url: ' + url, { status: 404 })
  })

  vi.stubGlobal('fetch', unifiedFetch)

  const qqClient = new QQBotClient({
    appId: '102030405',
    secret: 'xiaoman-test-secret',
    fetchImpl: unifiedFetch,
    tokenProvider: {
      get: async () => 'qq-access-token',
      invalidate: async () => {},
    },
  })
  h.sendMessage.mockImplementation(qqClient.sendMessage.bind(qqClient))

  const sendGroupAtMessage = async (
    msgId: string,
    content: string,
    extraEventFields: Record<string, unknown> = {},
    userId = 'u_xiaoman_tester',
  ) => {
    stepCounter = 0
    const session = buildSession(
      {
        op: 0,
        t: 'GROUP_AT_MESSAGE_CREATE',
        d: {
          id: msgId,
          group_openid: 'group_xiaoman_demo',
          author: { member_openid: userId, username: '测试同学' },
          content,
          ...extraEventFields,
        },
      },
      {
        botId: '102030405',
        maxPassiveReplies: 10,
        sender: h.api,
      },
    )
    const report = await dispatch(session, {
      contexts: h.factory,
      registry: h.registry,
      snapshot: h.snapshot,
      logger,
      commandPrefixes: ['/'],
    })
    expect(report.errors).toEqual([])
    // Artifact creation is deliberately queued outside the LLM request window.
    // Drive the same persistent worker used by cron so this test covers generation + QQ delivery.
    for (let attempt = 0; attempt < 10; attempt++) {
      const processed = await processOneArtifactAsyncJob(h.ctx)
      if (!processed) break
    }
    return report
  }

  return {
    ...h,
    chat,
    unifiedFetch,
    uploadedFiles,
    sentMessages,
    sendGroupAtMessage,
    triggerSingleUploadFailure: () => {
      simulateNextUploadFailure = true
    },
  }
}

describe('Phase 6 — 小满 Artifact Engine V1.0 + Skills Engine V1.0 全链路 QQ 对话集成验收', () => {
  const docxProvider = new DocxProvider()
  const pdfProvider = new PdfProvider()
  const pptxProvider = new PptxProvider()
  const xlsxProvider = new XlsxProvider()

  it('集成测试一（Word 2000字课程报告） & 集成测试二（将刚才的 Word 转成 PDF）：跨轮上下文衔接与真实 QQ 交付', async () => {
    // 构造超过 2200 个中文字符的严谨学术课程报告章节
    const paragraphBlock = (topic: string) =>
      `${topic}：深度神经网络与多模态表征学习在近年来取得了突破性进展。通过自注意力机制（Self-Attention）与层次化特征提取，模型能够在大规模非结构化语料与图像信号之间建立高维语义对齐空间。在实验评估环节，我们采用交叉验证策略对比了基线卷积架构与混合 Transformer 架构在准确率、召回率、F1 分数及推理延迟四个维度的表现，结果表明结构化先验正则项能够显著降低小样本场景下的过拟合风险，并提升跨分布泛化鲁棒性。`

    let createdDocxArtifactId = ''

    const app = await createQqAcceptanceApp(async (req, step) => {
      const userPrompt = JSON.stringify(req.messages.at(-1))

      // 第一轮对话：「小满，帮我生成一份 2000 字的课程报告。」
      if (userPrompt.includes('2000 字的课程报告') || (step === 2 && !createdDocxArtifactId)) {
        if (step === 1) {
          // 验证 Skills Engine 自动选择了 academic-writer + docx
          expect(userPrompt).toContain('[academic-writer]')
          expect(userPrompt).toContain('[docx]')
          return result({
            text: '',
            tool_calls: [
              {
                id: 'tc_word_2000',
                name: 'artifact.create',
                arguments: JSON.stringify({
                  format: 'docx',
                  filename: '多模态深度学习导论课程报告.docx',
                  spec: {
                    title: '多模态深度学习表征与泛化机制课程报告',
                    subtitle: '2026 秋季学期人工智能核心课程结课报告',
                    author: '测试同学',
                    includeToc: true,
                    headerText: '人工智能导论课程报告',
                    footerText: '计算机科学与技术学院',
                    showPageNumbers: true,
                    blocks: [
                      { type: 'heading', level: 1, text: '一、摘要与研究背景' },
                      { type: 'paragraph', text: paragraphBlock('研究背景与学术动机') },
                      { type: 'paragraph', text: paragraphBlock('国内外研究现状综述') },
                      { type: 'heading', level: 1, text: '二、核心理论与模型架构' },
                      { type: 'heading', level: 2, text: '2.1 跨模态注意力对齐机制' },
                      { type: 'paragraph', text: paragraphBlock('跨模态注意力数学建模') },
                      { type: 'paragraph', text: paragraphBlock('多尺度特征金字塔融合') },
                      { type: 'heading', level: 2, text: '2.2 正则化约束与损失函数设计' },
                      { type: 'paragraph', text: paragraphBlock('对比学习温度系数自适应调节') },
                      { type: 'paragraph', text: paragraphBlock('梯度裁剪与混合精度收敛稳定性分析') },
                      { type: 'heading', level: 1, text: '三、实验设计与定量评估' },
                      { type: 'paragraph', text: paragraphBlock('数据集划分与基线模型配置') },
                      {
                        type: 'table',
                        table: {
                          caption: '表 1：不同模型架构在基准测试集上的性能对比',
                          headers: ['模型架构', '参数量(M)', '准确率(%)', '宏平均 F1(%)', '单样本延迟(ms)'],
                          rows: [
                            ['ResNet-50 + BiLSTM', '42.6', '84.3', '83.7', '11.4'],
                            ['ViT-Base + RoBERTa', '198.2', '91.8', '91.2', '24.6'],
                            ['本文混合对齐网络 (Ours)', '86.5', '93.4', '93.1', '14.2'],
                          ],
                        },
                      },
                      { type: 'paragraph', text: paragraphBlock('消融实验与误差来源剖析') },
                      { type: 'paragraph', text: paragraphBlock('低资源长尾类别鲁棒性验证') },
                      { type: 'heading', level: 1, text: '四、结论与未来展望' },
                      { type: 'paragraph', text: paragraphBlock('研究结论总结与工程部署启示') },
                      {
                        type: 'numberedList',
                        items: [
                          'Vaswani A, et al. Attention Is All You Need. NeurIPS.',
                          'Radford A, et al. Learning Transferable Visual Models From Natural Language Supervision. ICML.',
                          'He K, et al. Deep Residual Learning for Image Recognition. CVPR.',
                        ],
                      },
                    ],
                  },
                }),
              },
            ],
          })
        }
        const toolMsg = req.messages.find((m) => m.role === 'tool')
        const parsedOut = JSON.parse(String(toolMsg?.content ?? '{}')) as { artifactId: string }
        createdDocxArtifactId = parsedOut.artifactId
        return result({
          text: '已为您撰写并质检通过 2000 字以上的《多模态深度学习导论课程报告.docx》，文件已发送至群聊。',
        })
      }

      // 第二轮对话：「将刚才的 Word 转成 PDF。」
      if (step === 1) {
        // Async create returns a jobId, so resolve the finished artifact through the real list tool.
        expect(userPrompt).toContain('[docx]')
        expect(userPrompt).toContain('[pdf]')
        return result({
          text: '',
          tool_calls: [{
            id: 'tc_list_recent_artifacts',
            name: 'artifact.list',
            arguments: JSON.stringify({ currentConversationOnly: true, limit: 10 }),
          }],
        })
      }
      if (step === 2) {
        const listMessage = req.messages.find(
          (m) => m.role === 'tool' && m.tool_call_id === 'tc_list_recent_artifacts',
        )
        const listed = JSON.parse(String(listMessage?.content ?? '{}')) as {
          artifacts?: Array<{ artifactId: string; filename: string }>
        }
        const docx = listed.artifacts?.find((item) => item.filename === '多模态深度学习导论课程报告.docx')
        expect(docx?.artifactId).toBeTruthy()
        createdDocxArtifactId = docx!.artifactId
        return result({
          text: '',
          tool_calls: [{
            id: 'tc_word_to_pdf',
            name: 'artifact.convert',
            arguments: JSON.stringify({
              artifactId: createdDocxArtifactId,
              targetFormat: 'pdf',
              targetFilename: '多模态深度学习导论课程报告.pdf',
            }),
          }],
        })
      }
      return result({
        text: '已将刚才的课程报告转换为《多模态深度学习导论课程报告.pdf》并发送给您！',
      })
    })

    // --- 执行测试一：Word 生成 ---
    const tWord0 = performance.now()
    await app.sendGroupAtMessage('msg_test1_word', '小满，帮我生成一份 2000 字的课程报告。')
    const wordWallMs = Math.round(performance.now() - tWord0)
    const docxJob = await app.ctx.db.first<{ artifact_id: string | null }>(
      'SELECT artifact_id FROM {artifact_async_jobs} WHERE filename = ? ORDER BY created_at DESC LIMIT 1',
      '多模态深度学习导论课程报告.docx',
    )
    expect(docxJob?.artifact_id).toBeTruthy()
    createdDocxArtifactId = docxJob!.artifact_id!

    expect(app.uploadedFiles).toHaveLength(1)
    const deliveredDocx = app.uploadedFiles[0]!
    expect(deliveredDocx.fileName).toBe('多模态深度学习导论课程报告.docx')
    expect(deliveredDocx.fileType).toBe(4) // QQ V2 file_type=4 (FILE)
    expect(
      app.sentMessages.some(
        (m) =>
          m.body['msg_type'] === 7 &&
          (m.body['media'] as { file_info?: string })?.file_info === deliveredDocx.fileInfo,
      ),
    ).toBe(true)

    // 从 QQ 实际接收到的二进制字节重新打开验证
    const readDocx = await docxProvider.read({
      format: 'docx',
      bytes: deliveredDocx.bytes,
      filename: deliveredDocx.fileName,
    })
    expect(readDocx.text.length).toBeGreaterThanOrEqual(2000)
    expect(readDocx.sections?.length).toBeGreaterThanOrEqual(5)
    expect(readDocx.headerText).toContain('人工智能导论课程报告')
    expect(readDocx.footerText).toContain('计算机科学与技术学院')
    expect(readDocx.tables).toHaveLength(1)

    benchmarkResults.push({
      scenario: '测试一：2000字课程报告 DOCX 生成+质检+QQ交付',
      totalWallMs: wordWallMs,
      filesDelivered: [
        {
          filename: deliveredDocx.fileName,
          format: 'docx',
          byteSize: deliveredDocx.bytes.byteLength,
        },
      ],
    })

    // --- 执行测试二：Word 转 PDF ---
    const tPdf0 = performance.now()
    await app.sendGroupAtMessage('msg_test2_pdf', '将刚才的 Word 转成 PDF。')
    const pdfWallMs = Math.round(performance.now() - tPdf0)

    expect(app.uploadedFiles).toHaveLength(2)
    const deliveredPdf = app.uploadedFiles[1]!
    expect(deliveredPdf.fileName).toBe('多模态深度学习导论课程报告.pdf')
    expect(deliveredPdf.fileType).toBe(4)

    const readPdf = await pdfProvider.read({
      format: 'pdf',
      bytes: deliveredPdf.bytes,
      filename: deliveredPdf.fileName,
    })
    expect(readPdf.pageCount).toBeGreaterThanOrEqual(2)
    expect(readPdf.text).toContain('多模态深度学习')
    expect(readPdf.text).toContain('跨模态注意力')

    const valPdf = await pdfProvider.validate({
      format: 'pdf',
      bytes: deliveredPdf.bytes,
    })
    expect(valPdf.valid).toBe(true)

    benchmarkResults.push({
      scenario: '测试二：课程报告 DOCX 转 PDF+质检+QQ交付',
      totalWallMs: pdfWallMs,
      filesDelivered: [
        {
          filename: deliveredPdf.fileName,
          format: 'pdf',
          byteSize: deliveredPdf.bytes.byteLength,
        },
      ],
    })
  })

  it('集成测试三（10页 AI 创业路演 PPT） & 集成测试四（月度经营数据分析 Excel）', async () => {
    const app = await createQqAcceptanceApp(async (req, step) => {
      const userPrompt = JSON.stringify(req.messages.at(-1))

      // 测试三：10 页 AI 创业路演 PPT
      if (userPrompt.includes('10 页的 AI 创业路演 PPT') || (step === 2 && JSON.stringify(req.messages).includes('AI 创业路演'))) {
        if (step === 1) {
          expect(userPrompt).toContain('[business-analyst]')
          expect(userPrompt).toContain('[pptx]')
          return result({
            text: '',
            tool_calls: [
              {
                id: 'tc_pitch_10',
                name: 'artifact.create',
                arguments: JSON.stringify({
                  format: 'pptx',
                  filename: '星澜智能Agent企业级路演.pptx',
                  spec: {
                    title: '星澜智能：下一代企业级自主交付 AI Agent 平台',
                    subtitle: 'Pre-A 轮融资商业路演 · 2026',
                    author: '星澜创始团队',
                    aspectRatio: '16:9',
                    theme: 'executive-navy',
                    masterBrandText: 'XINGLAN AI · 2026 PITCH DECK',
                    slides: [
                      {
                        layout: 'cover',
                        title: '星澜智能 XINGLAN AI',
                        subtitle: '从「对话问答」迈向「端到端专业成果交付」的企业级 Agent 引擎',
                        notes: '开场 30 秒点明企业 AI 从 Copilot 走向可交付 Artifact Agent 的代际跃迁。',
                      },
                      {
                        layout: 'agenda',
                        title: '路演核心目录',
                        bullets: [
                          '行业痛点：传统大模型停留在聊天框，最后一公里办公文档仍靠人工拼贴',
                          '产品方案：Skills Engine + 四大格式原生 Artifact Engine 闭环架构',
                          '商业化验证：ARR 高速增长、118% 净留存率与健康单元经济模型',
                          '竞争壁垒与 Pre-A 轮融资规划',
                        ],
                      },
                      {
                        layout: 'two-column',
                        title: '市场痛点 vs 星澜解决方案',
                        leftColumnTitle: '传统 AI 助手局限',
                        leftBullets: [
                          '仅输出纯文本或 Markdown，排版耗费 70% 人工时间',
                          '缺少渲染级质量校验，PPT 重叠溢出、Excel 公式频频报错',
                          '无法在即时通讯群聊内一键完成多格式交付',
                        ],
                        rightColumnTitle: '星澜智能核心突破',
                        rightBullets: [
                          '领域方法论 Skill 与文件生成 Provider 解耦协同',
                          '内置自动修复与 PDF 渲染级联质检，零坏包交付',
                          '原生打通企业群聊 / IM 即时文件闭环投递',
                        ],
                      },
                      {
                        layout: 'metrics',
                        title: '核心商业化验证指标（2026 Q3）',
                        metrics: [
                          { label: '年度经常性收入 (ARR)', value: '¥2,460 万', delta: 'QoQ +68%' },
                          { label: '付费企业客户数', value: '186 家', delta: '含 24 家上市公司' },
                          { label: '净收入留存率 (NDR)', value: '124%', delta: '行业 Top 5%' },
                          { label: '综合毛利率', value: '78.5%', delta: '+4.2 pct' },
                        ],
                      },
                      {
                        layout: 'architecture',
                        title: '产品核心技术架构',
                        diagramNodes: [
                          { title: 'IM 交互与多模态入站层', subtitle: 'QQ / 企微 / 飞书消息与附件安全接入', layer: '接入层' },
                          { title: 'Skills Engine 渐进披露层', subtitle: '三级按需披露与多技能最小充分组合', layer: '认知层' },
                          { title: 'Artifact Engine 四大引擎', subtitle: 'DOCX / PDF / PPTX / XLSX + 渲染级质检', layer: '执行层' },
                          { title: 'Cloudflare R2 + D1 隔离存储', subtitle: '租户级权限边界、版本追溯与 7 天生命周期', layer: '底座层' },
                        ],
                      },
                      {
                        layout: 'flowchart',
                        title: '端到端自主任务执行闭环',
                        diagramNodes: [
                          { title: '资料解析', subtitle: '提取上传文档表格' },
                          { title: '技能激活', subtitle: '匹配行业分析框架' },
                          { title: '多端生成', subtitle: '并行构建四类文档' },
                          { title: '渲染质检', subtitle: '自动修复越界溢出' },
                        ],
                      },
                      {
                        layout: 'chart',
                        title: '未来三年营收增长预测（百万元）',
                        chart: {
                          type: 'column',
                          title: '2025-2028E ARR 增长曲线',
                          categories: ['2025A', '2026E', '2027E', '2028E'],
                          series: [
                            { name: '订阅 ARR', values: [8.5, 28.0, 76.0, 168.0] },
                            { name: '私有化增值', values: [2.1, 6.5, 15.0, 32.0] },
                          ],
                        },
                      },
                      {
                        layout: 'table',
                        title: '竞争格局对比矩阵',
                        table: {
                          headers: ['对比维度', '通用聊天大模型', '传统办公模板软件', '星澜智能 Agent'],
                          rows: [
                            ['多步自主规划', '弱（仅单轮文本）', '无', '强（检查点恢复闭环）'],
                            ['原生四格式直出', '不支持或易损坏', '需纯手工填表', '原生生成 + 渲染质检'],
                            ['企业私有数据隔离', '公网混用风险', '本地单机孤岛', 'D1/R2 严格绑定 user_id'],
                          ],
                        },
                      },
                      {
                        layout: 'timeline',
                        title: '产品与商业化里程碑路线图',
                        diagramNodes: [
                          { title: '2026 Q1', subtitle: 'V1.0 四大引擎上线' },
                          { title: '2026 Q3', subtitle: '突破 180 家付费企业' },
                          { title: '2027 Q1', subtitle: '发布跨组织协同工作流' },
                          { title: '2027 Q4', subtitle: '拓展亚太与海外企业市场' },
                        ],
                      },
                      {
                        layout: 'closing',
                        title: '本轮融资规划与致谢',
                        subtitle: 'Pre-A 轮融资 ¥3,000 万 · 60% 投入核心研发 / 25% 行业大客户拓展 / 15% 算力底座',
                        bullets: ['感谢聆听，期待与您携手定义企业级交付型 AI Agent 新范式！'],
                      },
                    ],
                  },
                }),
              },
            ],
          })
        }
        return result({ text: '10 页《星澜智能Agent企业级路演.pptx》已制作完成并通过版面防重叠校验，请查收！' })
      }

      // 测试四：月度经营数据分析 Excel
      if (step === 1) {
        expect(userPrompt).toContain('[business-analyst]')
        expect(userPrompt).toContain('[xlsx]')
        return result({
          text: '',
          tool_calls: [
            {
              id: 'tc_excel_ops',
              name: 'artifact.create',
              arguments: JSON.stringify({
                format: 'xlsx',
                filename: '2026年度月度经营数据分析表.xlsx',
                spec: {
                  title: '2026 年度月度经营数据分析模型',
                  author: '小满经营分析引擎',
                  sheets: [
                    {
                      name: '月度经营总览',
                      headers: ['月份', '营业收入(万元)', '营业成本(万元)', '毛利额(万元)', '毛利率', '达标状态'],
                      rows: [
                        ['1月', 320, 96, { formula: '=B2-C2', numFmt: '#,##0.00' }, { formula: '=D2/B2', numFmt: '0.0%' }, { formula: '=IF(D2>=200,"达标","待提升")' }],
                        ['2月', 355, 102, { formula: '=B3-C3', numFmt: '#,##0.00' }, { formula: '=D3/B3', numFmt: '0.0%' }, { formula: '=IF(D3>=200,"达标","待提升")' }],
                        ['3月', 410, 115, { formula: '=B4-C4', numFmt: '#,##0.00' }, { formula: '=D4/B4', numFmt: '0.0%' }, { formula: '=IF(D4>=200,"达标","待提升")' }],
                        ['4月', 468, 124, { formula: '=B5-C5', numFmt: '#,##0.00' }, { formula: '=D5/B5', numFmt: '0.0%' }, { formula: '=IF(D5>=200,"达标","待提升")' }],
                        [
                          { value: 'Q1-Q2合计', bold: true },
                          { formula: '=SUM(B2:B5)', bold: true, numFmt: '#,##0.00' },
                          { formula: '=SUM(C2:C5)', bold: true, numFmt: '#,##0.00' },
                          { formula: '=SUM(D2:D5)', bold: true, numFmt: '#,##0.00' },
                          { formula: '=AVERAGE(E2:E5)', bold: true, numFmt: '0.0%' },
                          '汇总',
                        ],
                      ],
                      freezePane: { row: 1, col: 1 },
                      autoFilter: true,
                      conditionalFormatting: [
                        {
                          range: 'D2:D5',
                          operator: 'greaterThan',
                          values: [300],
                          fillHex: 'DCFCE7',
                          fontColorHex: '166534',
                        },
                      ],
                      charts: [
                        {
                          type: 'column',
                          title: '月度营收与毛利趋势图',
                          categoriesRange: 'A2:A5',
                          series: [
                            { name: '营业收入', valuesRange: 'B2:B5' },
                            { name: '毛利额', valuesRange: 'D2:D5' },
                          ],
                          anchorCell: 'H2',
                        },
                      ],
                    },
                    {
                      name: '渠道贡献明细',
                      headers: ['渠道名称', '获客线索数', '签约客户数', '贡献营收(万元)', '状态校验'],
                      rows: [
                        ['直销大客户', 180, 36, 820, '正常'],
                        ['云市场生态', 520, 68, 445, '正常'],
                        ['口碑转介绍', 140, 41, 288, '正常'],
                        ['渠道合计', { formula: '=SUM(B2:B4)' }, { formula: '=SUM(C2:C4)' }, { formula: '=SUM(D2:D4)' }, '汇总'],
                      ],
                      freezePane: { row: 1, col: 0 },
                      autoFilter: true,
                      dataValidations: [
                        {
                          range: 'E2:E20',
                          type: 'list',
                          formulae: ['正常', '预警', '复盘中'],
                        },
                      ],
                    },
                  ],
                },
              }),
            },
          ],
        })
      }
      return result({ text: '多工作表《2026年度月度经营数据分析表.xlsx》（含公式自动核算与图表）已生成并发送！' })
    })

    // --- 执行测试三：10 页路演 PPT ---
    const tPpt0 = performance.now()
    await app.sendGroupAtMessage('msg_test3_ppt', '帮我做一份 10 页的 AI 创业路演 PPT。')
    const pptWallMs = Math.round(performance.now() - tPpt0)

    expect(app.uploadedFiles).toHaveLength(1)
    const deliveredPptx = app.uploadedFiles[0]!
    expect(deliveredPptx.fileName).toBe('星澜智能Agent企业级路演.pptx')

    const readPptx = await pptxProvider.read({
      format: 'pptx',
      bytes: deliveredPptx.bytes,
      filename: deliveredPptx.fileName,
    })
    expect(readPptx.slides).toHaveLength(10)
    expect(readPptx.slides?.some((s) => s.hasChart)).toBe(true)
    expect(readPptx.slides?.some((s) => s.hasTable)).toBe(true)
    expect(readPptx.slides?.[0]?.notes).toContain('Copilot')

    const valPptx = await pptxProvider.validate({
      format: 'pptx',
      bytes: deliveredPptx.bytes,
    })
    expect(valPptx.valid).toBe(true)
    expect(valPptx.issues.filter((i) => i.severity === 'error')).toHaveLength(0)

    benchmarkResults.push({
      scenario: '测试三：10页 AI 创业路演 PPTX 生成+防溢出质检+QQ交付',
      totalWallMs: pptWallMs,
      filesDelivered: [
        {
          filename: deliveredPptx.fileName,
          format: 'pptx',
          byteSize: deliveredPptx.bytes.byteLength,
        },
      ],
    })

    // --- 执行测试四：月度经营数据分析 Excel ---
    const tXlsx0 = performance.now()
    await app.sendGroupAtMessage('msg_test4_xlsx', '帮我制作一份月度经营数据分析表。')
    const xlsxWallMs = Math.round(performance.now() - tXlsx0)

    expect(app.uploadedFiles).toHaveLength(2)
    const deliveredXlsx = app.uploadedFiles[1]!
    expect(deliveredXlsx.fileName).toBe('2026年度月度经营数据分析表.xlsx')

    const readXlsx = await xlsxProvider.read({
      format: 'xlsx',
      bytes: deliveredXlsx.bytes,
      filename: deliveredXlsx.fileName,
    })
    expect(readXlsx.sheets).toHaveLength(2)
    const sheet1 = readXlsx.sheets![0]!
    expect(sheet1.formulas.length).toBeGreaterThanOrEqual(10)
    expect(sheet1.chartCount).toBe(1)
    // 验证 SUM(B2:B5) = 320 + 355 + 410 + 468 = 1553 已正确求值写入缓存值
    const sumB = sheet1.formulas.find((f) => f.cell === 'B6')
    expect(sumB?.formula).toBe('SUM(B2:B5)')
    expect(Number(sumB?.cachedValue)).toBe(1553)

    const valXlsx = await xlsxProvider.validate({
      format: 'xlsx',
      bytes: deliveredXlsx.bytes,
    })
    expect(valXlsx.valid).toBe(true)

    benchmarkResults.push({
      scenario: '测试四：多Sheet带公式与图表经营分析 XLSX 生成+质检+QQ交付',
      totalWallMs: xlsxWallMs,
      filesDelivered: [
        {
          filename: deliveredXlsx.fileName,
          format: 'xlsx',
          byteSize: deliveredXlsx.bytes.byteLength,
        },
      ],
    })
  })

  it('集成测试五（上传资料多 Skill 制作 PPT + PDF） & 集成测试六（终极四格式全套商业分析报告 + 版本管理 + 瞬时故障恢复）', async () => {
    // 先用 DocxProvider 生成一份真实的「用户上传的商业原始资料.docx」托管在外部模拟 CDN
    const sourceMaterialUrl = 'https://cdn.example.com/uploads/q3-business-raw.docx'
    const rawSourceDoc = await docxProvider.create({
      format: 'docx',
      filename: 'q3-business-raw.docx',
      spec: {
        title: '华东区智慧零售业务 2026 Q3 原始经营资料',
        blocks: [
          { type: 'heading', level: 1, text: '一、业务概况' },
          {
            type: 'paragraph',
            text: '华东区智慧零售 SaaS 平台 2026 Q3 实现营收 1,860 万元，同比增长 54.2%，签约门店突破 3,200 家，客单价提升至 5,812 元。',
          },
          {
            type: 'table',
            table: {
              headers: ['区域分部', 'Q3营收(万元)', '同比增长', '活跃门店数'],
              rows: [
                ['上海分部', '820', '61.0%', '1,280'],
                ['杭州分部', '610', '52.5%', '1,060'],
                ['南京分部', '430', '44.8%', '860'],
              ],
            },
          },
        ],
      },
    })

    let test5PptId = ''
    let test6DocxId = ''
    let activeScenario: 'test5' | 'test5-convert' | 'test6' = 'test5'

    const app = await createQqAcceptanceApp(
      async (req, step) => {
        const userPrompt = JSON.stringify(req.messages.at(-1))

        if (activeScenario === 'test5-convert') {
          if (step === 1) {
            expect(test5PptId).toBeTruthy()
            return result({
              text: '',
              tool_calls: [{
                id: 't5_pdf',
                name: 'artifact.convert',
                arguments: JSON.stringify({
                  artifactId: test5PptId,
                  targetFormat: 'pdf',
                  targetFilename: '华东智慧零售Q3商业汇报.pdf',
                }),
              }],
            })
          }
          return result({ text: 'PPT 已转换为 PDF，并完成两份文件的交付。' })
        }

        if (activeScenario === 'test5') {
          if (step === 1) {
            // 自动选择 business-analyst + pptx + pdf
            expect(userPrompt).toContain('[business-analyst]')
            expect(userPrompt).toContain('[pptx]')
            expect(userPrompt).toContain('[pdf]')
            return result({
              text: '',
              tool_calls: [
                {
                  id: 't5_read',
                  name: 'artifact.read',
                  arguments: JSON.stringify({ attachmentIndex: 1 }),
                },
              ],
            })
          }
          if (step === 2) {
            const readOut = JSON.stringify(req.messages.at(-1))
            expect(readOut).toContain('1,860 万元')
            expect(readOut).toContain('上海分部')
            return result({
              text: '',
              tool_calls: [
                {
                  id: 't5_ppt',
                  name: 'artifact.create',
                  arguments: JSON.stringify({
                    format: 'pptx',
                    filename: '华东智慧零售Q3商业汇报.pptx',
                    spec: {
                      title: '华东区智慧零售 2026 Q3 商业汇报',
                      theme: 'growth-emerald',
                      slides: [
                        {
                          layout: 'cover',
                          title: '华东区智慧零售 2026 Q3 经营复盘',
                          subtitle: '总营收 ¥1,860 万元 · 同比增长 54.2%',
                        },
                        {
                          layout: 'metrics',
                          title: 'Q3 核心业绩亮点',
                          metrics: [
                            { label: 'Q3 总营收', value: '¥1,860 万', delta: 'YoY +54.2%' },
                            { label: '签约活跃门店', value: '3,200 家', delta: '三大核心分部' },
                            { label: '门店平均客单价', value: '¥5,812', delta: '持续提升' },
                          ],
                        },
                        {
                          layout: 'table',
                          title: '华东三大分部业绩拆解',
                          table: {
                            headers: ['区域分部', 'Q3营收(万元)', '同比增长', '活跃门店数'],
                            rows: [
                              ['上海分部', '820', '61.0%', '1,280'],
                              ['杭州分部', '610', '52.5%', '1,060'],
                              ['南京分部', '430', '44.8%', '860'],
                            ],
                          },
                        },
                      ],
                    },
                  }),
                },
              ],
            })
          }
          if (step === 3) {
            // artifact.create is asynchronous: the tool returns a jobId, not artifactId.
            // The test drains the worker after this turn and converts in a follow-up turn.
            return result({ text: 'PPT 生成任务已入队，完成后会发送文件。' })
          }
          return result({
            text: '已读取您上传的 Q3 资料，为您生成了《华东智慧零售Q3商业汇报.pptx》并导出《华东智慧零售Q3商业汇报.pdf》，两份文件均已发送！',
          })
        }

        // 测试六：终极真实演示 —— 读取上传资料，一次生成并交付 Word、PDF、PPT、Excel 四种文件！
        if (test6DocxId) {
          if (step === 1) {
            return result({
              text: '',
              tool_calls: [{
                id: 't6_pdf',
                name: 'artifact.convert',
                arguments: JSON.stringify({
                  artifactId: test6DocxId,
                  targetFormat: 'pdf',
                  targetFilename: '华东智慧零售商业分析报告.pdf',
                }),
              }],
            })
          }
          return result({ text: 'Word、PDF、PPT 和 Excel 四种文件均已生成并交付。' })
        }
        if (step === 1) {
          expect(userPrompt).toContain('[business-analyst]')
          expect(userPrompt).toContain('[docx]')
          expect(userPrompt).toContain('[pdf]')
          expect(userPrompt).toContain('[pptx]')
          expect(userPrompt).toContain('[xlsx]')
          return result({
            text: '',
            tool_calls: [
              {
                id: 't6_read',
                name: 'artifact.read',
                arguments: JSON.stringify({ attachmentIndex: 1 }),
              },
            ],
          })
        }
        if (step === 2) {
          const readContent = JSON.stringify(req.messages.at(-1))
          expect(readContent).toContain('1,860 万元')
          return result({
            text: '',
            tool_calls: [
              {
                id: 't6_docx',
                name: 'artifact.create',
                arguments: JSON.stringify({
                  format: 'docx',
                  filename: '华东智慧零售商业分析报告.docx',
                  spec: {
                    title: '华东区智慧零售 2026 Q3 深度商业分析报告',
                    headerText: '商业分析报告',
                    showPageNumbers: true,
                    blocks: [
                      { type: 'heading', level: 1, text: '一、核心经营综述' },
                      {
                        type: 'paragraph',
                        text: '2026 Q3 华东区实现总营收 1,860 万元（YoY +54.2%），活跃门店总数达 3,200 家。',
                      },
                      {
                        type: 'table',
                        table: {
                          headers: ['分部', 'Q3营收(万元)', '同比增长', '门店数'],
                          rows: [
                            ['上海分部', '820', '61.0%', '1,280'],
                            ['杭州分部', '610', '52.5%', '1,060'],
                            ['南京分部', '430', '44.8%', '860'],
                          ],
                        },
                      },
                    ],
                  },
                }),
              },
              {
                id: 't6_pptx',
                name: 'artifact.create',
                arguments: JSON.stringify({
                  format: 'pptx',
                  filename: '华东智慧零售商业分析演示.pptx',
                  spec: {
                    title: '华东智慧零售 Q3 商业分析演示',
                    theme: 'executive-navy',
                    slides: [
                      {
                        layout: 'cover',
                        title: '华东智慧零售 Q3 商业分析报告',
                        subtitle: '营收 ¥1,860 万 · 门店 3,200 家',
                      },
                      {
                        layout: 'chart',
                        title: '各分部 Q3 营收对比（万元）',
                        chart: {
                          type: 'bar',
                          categories: ['上海分部', '杭州分部', '南京分部'],
                          series: [{ name: 'Q3营收', values: [820, 610, 430] }],
                        },
                      },
                    ],
                  },
                }),
              },
              {
                id: 't6_xlsx',
                name: 'artifact.create',
                arguments: JSON.stringify({
                  format: 'xlsx',
                  filename: '华东智慧零售商业分析数据表.xlsx',
                  spec: {
                    title: '华东智慧零售 Q3 数据模型',
                    sheets: [
                      {
                        name: '区域业绩核算',
                        headers: ['分部', 'Q3营收(万元)', '活跃门店数', '单店产出(元)'],
                        rows: [
                          ['上海分部', 820, 1280, { formula: '=ROUND(B2*10000/C2,2)' }],
                          ['杭州分部', 610, 1060, { formula: '=ROUND(B3*10000/C3,2)' }],
                          ['南京分部', 430, 860, { formula: '=ROUND(B4*10000/C4,2)' }],
                          ['合计', { formula: '=SUM(B2:B4)' }, { formula: '=SUM(C2:C4)' }, { formula: '=ROUND(B5*10000/C5,2)' }],
                        ],
                        charts: [
                          {
                            type: 'pie',
                            title: '各分部营收占比',
                            categoriesRange: 'A2:A4',
                            series: [{ name: '营收', valuesRange: 'B2:B4' }],
                          },
                        ],
                      },
                    ],
                  },
                }),
              },
            ],
          })
        }
        if (step === 3) {
          // All three create operations return durable job IDs. The worker completes
          // them after this turn; PDF conversion is deliberately a follow-up turn.
          return result({ text: 'Word、PPT 和 Excel 生成任务已入队。' })
        }
        return result({
          text: '已根据您上传的华东区 Q3 经营资料完成了商业分析，并分别生成了 Word、PDF、PPT 和 Excel 四种正式文件，已全部通过质量检查并发送至当前对话！',
        })
      },
      {
        [sourceMaterialUrl]: {
          bytes: rawSourceDoc.bytes,
          contentType:
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        },
      },
    )

    // --- 执行测试五：多 Skill 协作（上传资料 → PPT + PDF） ---
    const t5Start = performance.now()
    await app.sendGroupAtMessage(
      'msg_test5_multi',
      '根据我上传的商业资料制作 PPT 和 PDF。',
      {
        attachments: [
          {
            url: sourceMaterialUrl,
            filename: 'q3-business-raw.docx',
            content_type:
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          },
        ],
      },
    )
    const pptJob = await app.ctx.db.first<{ artifact_id: string | null }>(
      'SELECT artifact_id FROM {artifact_async_jobs} WHERE filename = ? ORDER BY created_at DESC LIMIT 1',
      '华东智慧零售Q3商业汇报.pptx',
    )
    expect(pptJob?.artifact_id).toBeTruthy()
    test5PptId = pptJob!.artifact_id!
    activeScenario = 'test5-convert'
    await app.sendGroupAtMessage('msg_test5_pdf', '将刚才的 PPT 转成 PDF。')
    const t5WallMs = Math.round(performance.now() - t5Start)

    expect(app.uploadedFiles).toHaveLength(2)
    expect(app.uploadedFiles.map((f) => f.fileName)).toEqual([
      '华东智慧零售Q3商业汇报.pptx',
      '华东智慧零售Q3商业汇报.pdf',
    ])

    benchmarkResults.push({
      scenario: '测试五：读取上传资料 + 多Skill协作生成 PPTX & PDF 双文件交付',
      totalWallMs: t5WallMs,
      filesDelivered: app.uploadedFiles.map((f) => ({
        filename: f.fileName,
        format: f.fileName.split('.').pop()!,
        byteSize: f.bytes.byteLength,
      })),
    })

    // --- 执行测试六：终极四格式全套演示 + 模拟一次 QQ 上传网关 502 自动恢复 ---
    app.uploadedFiles.length = 0
    app.sentMessages.length = 0
    activeScenario = 'test6'
    // 注入一次 QQ /files 接口瞬时 502 故障，验证客户端 + ArtifactDelivery 自动重试恢复，零丢包完成 4 文件投递！
    app.triggerSingleUploadFailure()

    const t6Start = performance.now()
    await app.sendGroupAtMessage(
      'msg_test6_all4',
      '小满，请根据我上传的资料，帮我制作一份专业的商业分析报告，分别生成 Word、PDF、PPT 和 Excel 四种文件。',
      {
        attachments: [
          {
            url: sourceMaterialUrl,
            filename: 'q3-business-raw.docx',
            content_type:
              'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          },
        ],
      },
    )
    const docxJob6 = await app.ctx.db.first<{ artifact_id: string | null }>(
      'SELECT artifact_id FROM {artifact_async_jobs} WHERE filename = ? ORDER BY created_at DESC LIMIT 1',
      '华东智慧零售商业分析报告.docx',
    )
    expect(docxJob6?.artifact_id).toBeTruthy()
    test6DocxId = docxJob6!.artifact_id!
    await app.sendGroupAtMessage('msg_test6_pdf', '将刚才的 Word 报告转换为 PDF。')
    const t6WallMs = Math.round(performance.now() - t6Start)

    expect(app.uploadedFiles).toHaveLength(4)
    // The three initial create jobs are independently claimed by the worker; assert the delivered set,
    // not an ordering guarantee across jobs queued within the same millisecond.
    expect(app.uploadedFiles.map((f) => f.fileName).sort()).toEqual([
      '华东智慧零售商业分析报告.docx',
      '华东智慧零售商业分析演示.pptx',
      '华东智慧零售商业分析数据表.xlsx',
      '华东智慧零售商业分析报告.pdf',
    ].sort())

    // 逐一重读校验四份通过 QQ 发送的文件内容均含 1,860 / 820 核心数据且结构 100% 合法
    const [fDocx, fPptx, fXlsx, fPdf] = app.uploadedFiles as [
      CapturedQqUploadedFile,
      CapturedQqUploadedFile,
      CapturedQqUploadedFile,
      CapturedQqUploadedFile,
    ]
    expect((await docxProvider.read({ format: 'docx', bytes: fDocx.bytes })).text).toContain('1,860')
    expect((await pptxProvider.read({ format: 'pptx', bytes: fPptx.bytes })).slides).toHaveLength(2)
    const xlsxParsed = await xlsxProvider.read({ format: 'xlsx', bytes: fXlsx.bytes })
    expect(Number(xlsxParsed.sheets?.[0]?.formulas.find((f) => f.cell === 'B5')?.cachedValue)).toBe(
      1860,
    )
    expect((await pdfProvider.read({ format: 'pdf', bytes: fPdf.bytes })).text).toContain('1,860')

    // 异步文件由后台 Worker 主动交付，不再占用原始消息的被动 msg_seq；
    // 仍验证四份文件均走 QQ V2 富媒体消息，且显式序号保持为正整数。
    const mediaMsgs = app.sentMessages.filter((m) => m.body['msg_type'] === 7)
    expect(mediaMsgs).toHaveLength(4)
    const explicitSeqs = app.sentMessages
      .map((m) => m.body['msg_seq'])
      .filter((value): value is number => typeof value === 'number')
    expect(explicitSeqs.length).toBeGreaterThan(0)
    expect(explicitSeqs.every((value) => Number.isInteger(value) && value > 0)).toBe(true)

    // 验证版本管理与 7 天保留策略落地在真实 SQLite D1 中
    const engine = createArtifactEngine({ db: app.ctx.db, r2Ready: false })
    const userArtifacts = await engine.service.list({
      userId: 'u_xiaoman_tester',
      conversationId: 'group:group_xiaoman_demo',
      scene: 'group',
      targetId: 'group_xiaoman_demo',
    })
    expect(userArtifacts.length).toBeGreaterThanOrEqual(6)
    for (const art of userArtifacts) {
      expect(art.expiresAt).toBe(art.createdAt + FORMAL_ARTIFACT_RETENTION_MS)
    }

    benchmarkResults.push({
      scenario: '测试六：终极演示（读取资料 + Word/PDF/PPT/Excel 四格式生成 + 502瞬时故障恢复 + QQ交付）',
      totalWallMs: t6WallMs,
      filesDelivered: app.uploadedFiles.map((f) => ({
        filename: f.fileName,
        format: f.fileName.split('.').pop()!,
        byteSize: f.bytes.byteLength,
      })),
    })

    // 输出结构化基准日志供测试报告核对
    console.info('[XIAOMAN_BENCHMARK_SUMMARY]', JSON.stringify(benchmarkResults))
  })
})
