/**
 * Xiaoman Artifact Engine V1.0 — ToolRegistry 标准文件工具集 (`artifact.*`)
 *
 * 注册完整的 10 项文件工具（严格遵循现有 `ToolDefinition` / `RegisteredTool` 规范）：
 * - `artifact.create`   ：创建 DOCX / PDF / PPTX / XLSX 文件，自动执行质检、自动修复、R2+D1 持久化并排队交付 QQ
 * - `artifact.read`     ：读取已有受管文件（可指定历史版本）或直接安全读取用户在 QQ 上传/引用的文档资料
 * - `artifact.edit`     ：编辑已有受管文件并生成可追溯新版本 `v+1`
 * - `artifact.convert`  ：将 DOCX / PPTX / XLSX 转换为 PDF，执行 PDF 质检并排队交付 QQ
 * - `artifact.validate` ：对受管文件执行深度结构与渲染级联质量检查
 * - `artifact.preview`  ：生成受管文件的分页结构化预览与渲染快照信息
 * - `artifact.list`     ：列出当前用户名下未过期的文件清单
 * - `artifact.get`      ：查询文件详情、完整版本历史或后台任务耗时指标
 * - `artifact.export`   ：将已有受管文件（或指定历史版本）重新导出发送到当前 QQ 会话
 * - `artifact.delete`   ：校验归属权限后彻底删除文件及其全部 R2 版本
 */
import { validateFetchUrl } from '../tools/http/url-safety.js'
import type {
  OutboundMedia,
  RegisteredTool,
  ToolConfigField,
  ToolExecutionContext,
  ToolResult,
} from '../tools/types.js'
import type { MessageAttachment } from '../types.js'
import { base64ToUint8 } from './binary.js'
import { DEFAULT_MAX_ARTIFACT_BYTES } from './security.js'
import type { ArtifactDelivery } from './delivery.js'
import type { ArtifactAsyncJobInput } from './async-jobs.js'
import type { ArtifactService } from './service.js'
import {
  ARTIFACT_FORMATS,
  type ArtifactActor,
  type ArtifactCreateSpecByFormat,
  type ArtifactEditSpecByFormat,
  type ArtifactFormat,
  type DocxBlockSpec,
  type DocxCreateSpec,
  type PdfCreateSpec,
  type PptxCreateSpec,
  type PptxSlideSpec,
  type ReadableSourceFormat,
  type XlsxCreateSpec,
  type XlsxSheetSpec,
} from './types.js'

const ARTIFACT_SOURCE = { type: 'builtin' as const, id: 'artifact', name: '文件生成引擎' }

const CONVERTER_CONFIG_FIELDS: ToolConfigField[] = [
  {
    key: 'artifactWorkerUrl',
    label: 'Artifact Worker 服务地址',
    type: 'url',
    placeholder: 'https://artifact-worker.example.com',
    hint: '可选：独立部署的 Xiaoman Artifact Worker 地址（提供 LibreOffice 高保真转 PDF 与页面 PNG 渲染截图）；留空使用内置结构化转换器。',
  },
  {
    key: 'gotenbergUrl',
    label: 'Gotenberg 服务地址',
    type: 'url',
    placeholder: 'https://gotenberg.example.com',
    hint: '可选：独立部署的 Gotenberg 8 服务地址，用于 DOCX / PPTX / XLSX → PDF 转换。',
  },
  {
    key: 'apiKey',
    label: '转换服务 API Key',
    type: 'secret',
    placeholder: 'Bearer Token（未设鉴权可留空）',
    hint: '访问独立 Artifact Worker 或 Gotenberg 服务的鉴权密钥。',
  },
]

const DELIVERY_CONFIG_FIELDS: ToolConfigField[] = [
  {
    key: 'deliveryEngineUrl',
    label: 'Xiaoman Delivery Engine 服务地址',
    type: 'url',
    placeholder: 'https://download.xizimist.com',
    hint: '独立部署的 Xiaoman Delivery Worker 地址（私有 R2 + D1 + 256-bit 短期分享入口）；留空则默认走 QQ 原生文件直传。',
  },
  {
    key: 'deliveryApiKey',
    label: 'Delivery Engine API Key',
    type: 'secret',
    placeholder: 'Bearer 交付调用密钥',
    hint: '对应 Delivery Worker 的 DELIVERY_API_KEYS 密钥。',
  },
  {
    key: 'deliveryMode',
    label: '文件交付策略',
    type: 'text',
    placeholder: 'delivery-link | hybrid | qq-file',
    hint: 'delivery-link=统一发送安全下载入口 /s/<token>；hybrid=小文件直传、大文件或异常自动切换下载链接；qq-file=仅 QQ 富媒体直传。',
  },
]

export interface CreateArtifactToolsOptions {
  getService: () => Promise<ArtifactService> | ArtifactService
  getDelivery?: () => Promise<ArtifactDelivery> | ArtifactDelivery
  botAdmins?: readonly string[]
  /** 允许在集成测试中替换附件下载的 fetch 实现 */
  fetchImpl?: typeof fetch
  /** 本地测试允许下载 localhost 附件 URL */
  allowLocalhostAttachmentFetch?: boolean
  /** 生产环境注入持久化队列；测试或本地工具集可省略以保持同步执行。 */
  enqueueJob?: (input: ArtifactAsyncJobInput) => Promise<string>
}

function toArtifactActor(
  ctx: ToolExecutionContext,
  botAdmins: readonly string[] = [],
): ArtifactActor {
  return {
    userId: ctx.actorId,
    conversationId: ctx.conversationId,
    scene: ctx.scene,
    targetId: ctx.targetId,
    runId: ctx.runId,
    isBotAdmin: botAdmins.includes(ctx.actorId),
  }
}

function isArtifactFormat(val: unknown): val is ArtifactFormat {
  return typeof val === 'string' && (ARTIFACT_FORMATS as readonly string[]).includes(val)
}

function failResult(code: string, message: string, retryable = false): ToolResult {
  return {
    status: /无权/.test(message) ? 'permission_denied' : 'failed',
    error: { code, message, retryable },
  }
}

export function createArtifactTools(options: CreateArtifactToolsOptions): RegisteredTool[] {
  const fetchFn: typeof fetch = options.fetchImpl
    ? (input, init) => options.fetchImpl!(input, init)
    : (input, init) => fetch(input, init)

  return [
    // ================================================================
    // 1. artifact.create
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.create',
        title: '创建专业文档（Word / PDF / PPT / Excel）',
        description:
          '创建 DOCX、PDF、PPTX 或 XLSX 正式文件。生产环境先返回持久化任务 ID，由后台队列执行生成、结构与排版质检、受控自动修复、R2+D1 版本持久化（保留 7 天），并在 deliver !== false 时通过 Xiaoman Delivery Engine 创建安全下载链接并主动发送到原 QQ 会话。',
        inputSchema: {
          type: 'object',
          required: ['format', 'spec'],
          additionalProperties: true,
          properties: {
            format: {
              type: 'string',
              enum: ['docx', 'pdf', 'pptx', 'xlsx'],
              description: '目标文件格式：docx（Word）、pdf、pptx（演示文稿）、xlsx（Excel 表格）。',
            },
            filename: {
              type: 'string',
              description: '输出文件名（含扩展名），例如「AI创业商业计划书.docx」「月度经营分析.xlsx」。',
            },
            spec: {
              type: 'object',
              description:
                '按格式组织的结构化内容规格：docx/pdf 传 { title, subtitle?, headerText?, footerText?, includeToc?, showPageNumbers?, blocks: [{ type: "heading"|"paragraph"|"bulletList"|"numberedList"|"table"|"callout"|"image"|"pageBreak", ... }] }；pptx 传 { title, subtitle?, theme?, slides: [{ layout?, title, subtitle?, bullets?, metrics?, table?, chart?, diagramNodes?, notes? }] }；xlsx 传 { title?, preset?, sheets: [{ name, headers?, rows, formulas?, merges?, conditionalFormatting?, dataValidations?, autoFilter?, freezePane?, charts? }] }。',
            },
            deliver: {
              type: 'boolean',
              description: '是否在生成后自动通过 QQ 发送给用户，默认 true。若仅作为后续转换的中间文件且用户不需要该格式，可设 false。',
            },
            caption: {
              type: 'string',
              description: '可选：随文件一起发出的简短说明。',
            },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'workspace_write',
        timeoutMs: 5_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const formatRaw = typeof raw['format'] === 'string' ? raw['format'].trim().toLowerCase() : ''
          if (!isArtifactFormat(formatRaw)) {
            return failResult('invalid_format', 'format 必须是 docx、pdf、pptx 或 xlsx 之一')
          }

          const spec = normalizeCreateSpec(formatRaw, raw)
          const filename = typeof raw['filename'] === 'string' ? raw['filename'].trim() : undefined
          const deliver = raw['deliver'] !== false
          const caption = typeof raw['caption'] === 'string' ? raw['caption'].trim() : undefined

          // 生产环境将重型生成任务持久化入队，避免 DOCX/PDF 渲染占用模型工具调用窗口。
          // 测试替身未注入 enqueueJob 时仍走同步路径，保持既有单元测试契约。
          if (options.enqueueJob) {
            const jobId = await options.enqueueJob({
              userId: context.actorId,
              conversationId: context.conversationId,
              scene: context.scene,
              targetId: context.targetId,
              runId: context.runId,
              format: formatRaw,
              ...(filename ? { filename } : {}),
              spec,
              deliver,
              ...(caption ? { caption } : {}),
            })
            return {
              status: 'success',
              output: {
                jobId,
                status: 'queued',
                format: formatRaw,
                filename: filename ?? `artifact.${formatRaw}`,
                message: '文件任务已进入持久化队列。后台将生成、校验、保存并尝试交付到当前 QQ 会话；完成后会主动发送结果。',
              },
            }
          }

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)
          const outcome = await service.create(actor, {
            format: formatRaw,
            ...(filename ? { filename } : {}),
            spec,
          })

          const artifacts: OutboundMedia[] = deliver
            ? [
                {
                  type: 'file',
                  artifactId: outcome.artifact.id,
                  artifactVersion: outcome.version.version,
                  filename: outcome.artifact.filename,
                  ...(caption ? { caption } : {}),
                },
              ]
            : []

          context.logger.info('artifact.create 完成', {
            artifactId: outcome.artifact.id,
            format: outcome.artifact.format,
            filename: outcome.artifact.filename,
            fileSize: outcome.artifact.fileSize,
            score: outcome.validation.score,
            repaired: outcome.repaired,
            totalMs: outcome.metrics.totalMs,
          })

          return {
            status: 'success',
            output: {
              artifactId: outcome.artifact.id,
              filename: outcome.artifact.filename,
              format: outcome.artifact.format,
              version: outcome.version.version,
              fileSize: outcome.artifact.fileSize,
              checksum: outcome.artifact.checksum,
              expiresAt: outcome.artifact.expiresAt,
              repaired: outcome.repaired,
              repairAttempts: outcome.repairAttempts,
              validation: {
                valid: outcome.validation.valid,
                score: outcome.validation.score,
                stats: outcome.validation.stats,
                warnings: outcome.warnings,
              },
              metrics: outcome.metrics,
              willDeliverToQQ: deliver,
            },
            ...(artifacts.length ? { artifacts } : {}),
          }
        } catch (error) {
          return failResult(
            'artifact_create_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 2. artifact.read
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.read',
        title: '读取受管文件或用户上传资料',
        description:
          '读取已生成的受管文件（传 artifactId 与可选 version），或直接读取用户在当前消息/引用消息中上传的附件资料（传 attachmentIndex，从 1 开始；支持 DOCX、PDF、PPTX、XLSX、TXT、MD、CSV、JSON）。提取正文、章节、表格、幻灯片与工作表结构。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            artifactId: {
              type: 'string',
              description: '要读取的受管文件 ID（如 art_xxx）。读取用户上传附件时无需填写。',
            },
            version: {
              type: 'integer',
              minimum: 1,
              description: '可选：指定读取受管文件的历史版本号，缺省读取当前最新版本。',
            },
            attachmentIndex: {
              type: 'integer',
              minimum: 1,
              description: '可选：读取用户在当前消息或引用消息中上传的第几个非图片文件附件（1-based，默认 1）。',
            },
            maxChars: {
              type: 'integer',
              minimum: 500,
              maximum: 30000,
              description: '返回正文文本最大字符数（默认 12000，防止超大文件撑爆上下文）。',
            },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 10_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const maxChars =
            typeof raw['maxChars'] === 'number'
              ? Math.max(500, Math.min(30_000, Math.trunc(raw['maxChars'])))
              : 12_000
          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)

          const artifactId =
            typeof raw['artifactId'] === 'string' ? raw['artifactId'].trim() : ''

          if (artifactId) {
            const version =
              typeof raw['version'] === 'number' ? Math.trunc(raw['version']) : undefined
            const { artifact, version: ver, result } = await service.readStored(
              actor,
              artifactId,
              version,
            )
            return {
              status: 'success',
              output: formatReadOutput(
                {
                  source: 'stored',
                  artifactId: artifact.id,
                  filename: artifact.filename,
                  version: ver,
                },
                result,
                maxChars,
              ),
            }
          }

          // 读取当前消息 / 引用消息的用户上传附件
          const candidates = (context.inboundAttachments ?? []).filter(
            (att) => att.type !== 'image',
          )
          const allAttachments = candidates.length > 0 ? candidates : (context.inboundAttachments ?? [])
          if (allAttachments.length === 0) {
            return failResult(
              'missing_read_target',
              '未提供 artifactId，且当前消息与引用消息中没有可读取的上传文件附件',
            )
          }

          const index1 =
            typeof raw['attachmentIndex'] === 'number'
              ? Math.max(1, Math.trunc(raw['attachmentIndex']))
              : 1
          const target = allAttachments[index1 - 1]
          if (!target) {
            return failResult(
              'attachment_index_out_of_range',
              `当前仅有 ${allAttachments.length} 个可读取附件，无法读取第 ${index1} 个附件`,
            )
          }

          const bytes = await downloadInboundAttachmentBytes(
            target,
            fetchFn,
            options.allowLocalhostAttachmentFetch ?? false,
          )
          const parsed = await service.readUploadedBytes({
            bytes,
            ...(target.filename ? { filename: target.filename } : {}),
            ...(target.contentType ? { declaredMimeType: target.contentType } : {}),
          })

          return {
            status: 'success',
            output: formatReadOutput(
              {
                source: 'inbound_attachment',
                attachmentIndex: index1,
                filename: target.filename ?? `attachment-${index1}`,
              },
              parsed,
              maxChars,
            ),
          }
        } catch (error) {
          return failResult(
            'artifact_read_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 3. artifact.edit
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.edit',
        title: '编辑已有文件并生成新版本',
        description:
          '对当前用户已有的 DOCX / PDF / PPTX / XLSX 文件进行增量修改（模板替换、追加章节/幻灯片/工作表、更新单元格、PDF 合并/拆分/旋转/删页/填表），保留历史版本并生成 v+1 新版本。',
        inputSchema: {
          type: 'object',
          required: ['artifactId', 'edit'],
          additionalProperties: false,
          properties: {
            artifactId: { type: 'string', description: '要编辑的受管文件 ID。' },
            edit: {
              type: 'object',
              description:
                '按原文件格式匹配的编辑操作对象：docx 支持 { replacePlaceholders?, replaceText?, appendBlocks?, headerText?, footerText? }；pdf 支持 { operation: "merge"|"split"|"rotate"|"deletePages"|"insertImage"|"fillForm"|"appendBlocks", mergeArtifactIds?, pages?, rotationDegrees?, formValues?, appendBlocks? }；pptx 支持 { appendSlides?, replaceSlides?, updateNotes?, replaceText? }；xlsx 支持 { setCells?, appendRows?, addSheets? }。',
            },
            changeSummary: {
              type: 'string',
              description: '可选：本次版本变更说明，记录到 artifact_versions。',
            },
            deliver: {
              type: 'boolean',
              description: '编辑完成后是否自动将新版本发送到 QQ，默认 true。',
            },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'workspace_write',
        timeoutMs: 12_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const artifactId = typeof raw['artifactId'] === 'string' ? raw['artifactId'].trim() : ''
          if (!artifactId) {
            return failResult('invalid_input', 'artifactId 不能为空')
          }
          const rawEdit =
            raw['edit'] && typeof raw['edit'] === 'object' && !Array.isArray(raw['edit'])
              ? { ...(raw['edit'] as Record<string, unknown>) }
              : null
          if (!rawEdit) {
            return failResult('invalid_input', 'edit 必须是对象')
          }

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)

          // 若是 PDF merge 且传入了 `mergeArtifactIds`，先加载对应受管 PDF 的字节（同样严格校验 userId 归属）
          if (rawEdit['operation'] === 'merge' && Array.isArray(rawEdit['mergeArtifactIds'])) {
            const extraBytes: Uint8Array[] = []
            for (const extraId of rawEdit['mergeArtifactIds']) {
              if (typeof extraId !== 'string' || !extraId.trim()) continue
              const loaded = await service.loadOwnedBinary(actor, extraId.trim())
              if (loaded.artifact.format !== 'pdf') {
                return failResult(
                  'invalid_merge_format',
                  `参与合并的文件 "${loaded.artifact.filename}" 不是 PDF 格式`,
                )
              }
              extraBytes.push(loaded.bytes)
            }
            rawEdit['additionalPdfs'] = extraBytes
            delete rawEdit['mergeArtifactIds']
          }

          const changeSummary =
            typeof raw['changeSummary'] === 'string' ? raw['changeSummary'].trim() : undefined
          const deliver = raw['deliver'] !== false

          const outcome = await service.edit(actor, {
            artifactId,
            edit: rawEdit as unknown as ArtifactEditSpecByFormat[ArtifactFormat],
            ...(changeSummary ? { changeSummary } : {}),
          })

          return {
            status: 'success',
            output: {
              artifactId: outcome.artifact.id,
              filename: outcome.artifact.filename,
              format: outcome.artifact.format,
              version: outcome.version.version,
              fileSize: outcome.artifact.fileSize,
              checksum: outcome.artifact.checksum,
              expiresAt: outcome.artifact.expiresAt,
              validation: {
                valid: outcome.validation.valid,
                score: outcome.validation.score,
                warnings: outcome.warnings,
              },
              metrics: outcome.metrics,
              willDeliverToQQ: deliver,
            },
            ...(deliver
              ? {
                  artifacts: [
                    {
                      type: 'file',
                      artifactId: outcome.artifact.id,
                      artifactVersion: outcome.version.version,
                      filename: outcome.artifact.filename,
                    },
                  ],
                }
              : {}),
          }
        } catch (error) {
          return failResult(
            'artifact_edit_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 4. artifact.convert
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.convert',
        title: '文档格式转换（Word / PPT / Excel 转 PDF）',
        description:
          '将已保存的 DOCX、PPTX 或 XLSX 文件转换为 PDF 格式，自动执行 PDF 质量校验、保存为新的受管文件（保留 7 天），并在 deliver !== false 时自动发送到 QQ。',
        inputSchema: {
          type: 'object',
          required: ['artifactId'],
          additionalProperties: false,
          properties: {
            artifactId: { type: 'string', description: '源文件的受管 artifactId。' },
            targetFormat: {
              type: 'string',
              enum: ['pdf'],
              description: '目标格式，当前支持 pdf。',
            },
            targetFilename: {
              type: 'string',
              description: '可选：转换后的 PDF 文件名（例如「商业分析报告.pdf」）。',
            },
            deliver: {
              type: 'boolean',
              description: '转换完成后是否自动将 PDF 发送到 QQ，默认 true。',
            },
          },
        },
        configFields: CONVERTER_CONFIG_FIELDS,
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'workspace_write',
        timeoutMs: 15_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const artifactId = typeof raw['artifactId'] === 'string' ? raw['artifactId'].trim() : ''
          if (!artifactId) {
            return failResult('invalid_input', 'artifactId 不能为空')
          }
          const targetFilename =
            typeof raw['targetFilename'] === 'string' ? raw['targetFilename'].trim() : undefined
          const deliver = raw['deliver'] !== false

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)
          const outcome = await service.convert(actor, {
            artifactId,
            targetFormat: 'pdf',
            ...(targetFilename ? { targetFilename } : {}),
          })

          return {
            status: 'success',
            output: {
              sourceArtifactId: artifactId,
              artifactId: outcome.artifact.id,
              filename: outcome.artifact.filename,
              format: 'pdf',
              version: outcome.version.version,
              fileSize: outcome.artifact.fileSize,
              convertedVia: outcome.convertedVia,
              expiresAt: outcome.artifact.expiresAt,
              validation: {
                valid: outcome.validation.valid,
                score: outcome.validation.score,
                warnings: outcome.warnings,
              },
              metrics: outcome.metrics,
              willDeliverToQQ: deliver,
            },
            ...(deliver
              ? {
                  artifacts: [
                    {
                      type: 'file',
                      artifactId: outcome.artifact.id,
                      artifactVersion: outcome.version.version,
                      filename: outcome.artifact.filename,
                    },
                  ],
                }
              : {}),
          }
        } catch (error) {
          return failResult(
            'artifact_convert_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 5. artifact.validate
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.validate',
        title: '执行文件深度质量检查',
        description:
          '对受管文件执行格式结构、版面边界、文本溢出、公式引用与 PDF 渲染级联质量检查，返回质量评分与详细问题列表。',
        inputSchema: {
          type: 'object',
          required: ['artifactId'],
          additionalProperties: false,
          properties: {
            artifactId: { type: 'string', description: '要检查的文件 ID。' },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 10_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const artifactId = typeof raw['artifactId'] === 'string' ? raw['artifactId'].trim() : ''
          if (!artifactId) return failResult('invalid_input', 'artifactId 不能为空')

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)
          const validation = await service.validateStored(actor, artifactId)

          return {
            status: 'success',
            output: {
              artifactId,
              valid: validation.valid,
              score: validation.score,
              issues: validation.issues,
              stats: validation.stats,
              checkedAt: validation.checkedAt,
            },
          }
        } catch (error) {
          return failResult(
            'artifact_validate_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 6. artifact.preview
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.preview',
        title: '生成文件分页版面预览',
        description: '生成受管文件前 N 页/张幻灯片/工作表的版面结构摘要与渲染预览信息。',
        inputSchema: {
          type: 'object',
          required: ['artifactId'],
          additionalProperties: false,
          properties: {
            artifactId: { type: 'string', description: '要预览的文件 ID。' },
            maxPages: {
              type: 'integer',
              minimum: 1,
              maximum: 20,
              description: '最大预览页数，默认 5。',
            },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 10_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const artifactId = typeof raw['artifactId'] === 'string' ? raw['artifactId'].trim() : ''
          if (!artifactId) return failResult('invalid_input', 'artifactId 不能为空')
          const maxPages =
            typeof raw['maxPages'] === 'number'
              ? Math.max(1, Math.min(20, Math.trunc(raw['maxPages'])))
              : 5

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)
          const preview = await service.previewStored(actor, artifactId, maxPages)

          return {
            status: 'success',
            output: {
              artifactId,
              format: preview.format,
              totalItems: preview.totalItems,
              renderedVia: preview.renderedVia,
              pages: preview.pages.map((p) => ({
                pageNumber: p.pageNumber,
                ...(p.title ? { title: p.title } : {}),
                summary: p.summary,
                ...(p.widthPt ? { widthPt: p.widthPt } : {}),
                ...(p.heightPt ? { heightPt: p.heightPt } : {}),
                hasRenderedSnapshot: Boolean(p.imageBase64 || p.previewR2Key),
                ...(p.previewR2Key ? { previewR2Key: p.previewR2Key } : {}),
              })),
            },
          }
        } catch (error) {
          return failResult(
            'artifact_preview_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 7. artifact.list
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.list',
        title: '列出当前用户的文件清单',
        description: '列出当前用户名下未过期（7 天有效期内）的受管文件列表。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            format: {
              type: 'string',
              enum: ['docx', 'pdf', 'pptx', 'xlsx'],
              description: '可选：按文件格式筛选。',
            },
            currentConversationOnly: {
              type: 'boolean',
              description: '是否仅列出当前会话生成的文件，默认 false。',
            },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 50,
              description: '返回条数上限，默认 20。',
            },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 6_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const format = isArtifactFormat(raw['format']) ? raw['format'] : undefined
          const currentConversationOnly = raw['currentConversationOnly'] === true
          const limit =
            typeof raw['limit'] === 'number'
              ? Math.max(1, Math.min(50, Math.trunc(raw['limit'])))
              : 20

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)
          const items = await service.list(actor, {
            ...(format ? { format } : {}),
            currentConversationOnly,
            limit,
          })

          return {
            status: 'success',
            output: {
              count: items.length,
              artifacts: items.map((item) => ({
                artifactId: item.id,
                filename: item.filename,
                format: item.format,
                currentVersion: item.currentVersion,
                fileSize: item.fileSize,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
                expiresAt: item.expiresAt,
              })),
            },
          }
        } catch (error) {
          return failResult(
            'artifact_list_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 8. artifact.get
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.get',
        title: '查询文件版本详情或任务状态',
        description:
          '按 artifactId 查询文件元数据与完整版本修订链，或按 jobId 查询文件生成/转换任务的执行状态与耗时基准。',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            artifactId: { type: 'string', description: '要查询的受管文件 ID。' },
            jobId: { type: 'string', description: '可选：要查询的任务记录 ID（如 job_xxx）。' },
          },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 6_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const artifactId = typeof raw['artifactId'] === 'string' ? raw['artifactId'].trim() : ''
          const jobId = typeof raw['jobId'] === 'string' ? raw['jobId'].trim() : ''
          if (!artifactId && !jobId) {
            return failResult('invalid_input', '请提供 artifactId 或 jobId')
          }

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)

          if (jobId) {
            const job = await service.getJob(actor, jobId)
            if (!job) return failResult('job_not_found', `未找到任务记录 ${jobId}`)
            return { status: 'success', output: { job } }
          }

          const detail = await service.get(actor, artifactId)
          return {
            status: 'success',
            output: {
              artifact: {
                artifactId: detail.artifact.id,
                filename: detail.artifact.filename,
                format: detail.artifact.format,
                mimeType: detail.artifact.mimeType,
                fileSize: detail.artifact.fileSize,
                checksum: detail.artifact.checksum,
                currentVersion: detail.artifact.currentVersion,
                status: detail.artifact.status,
                metadata: detail.artifact.metadata,
                createdAt: detail.artifact.createdAt,
                updatedAt: detail.artifact.updatedAt,
                expiresAt: detail.artifact.expiresAt,
              },
              versions: detail.versions.map((v) => ({
                version: v.version,
                fileSize: v.fileSize,
                checksum: v.checksum,
                changeSummary: v.changeSummary,
                createdAt: v.createdAt,
              })),
            },
          }
        } catch (error) {
          return failResult(
            'artifact_get_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 9. artifact.export
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.export',
        configFields: DELIVERY_CONFIG_FIELDS,
        title: '交付受管文件或管理下载分享链接',
        description:
          '将指定受管文件发送到当前 QQ 会话，或通过 Xiaoman Delivery Engine 重新生成下载链接 (action="regenerate_link")、撤销分享链接 (action="revoke_link")、查询交付状态 (action="delivery_status")。',
        inputSchema: {
          type: 'object',
          required: ['artifactId'],
          additionalProperties: false,
          properties: {
            artifactId: { type: 'string', description: '受管文件 ID。' },
            action: {
              type: 'string',
              enum: ['export', 'regenerate_link', 'revoke_link', 'delivery_status'],
              description: '操作类型：export（默认，发送文件或下载链接）、regenerate_link（重新生成 256-bit 下载链接）、revoke_link（撤销分享链接）、delivery_status（查询文件在交付中心的状态）。',
            },
            version: {
              type: 'integer',
              minimum: 1,
              description: '可选：指定导出的历史版本号，缺省发送最新版本。',
            },
            ttlSeconds: {
              type: 'integer',
              minimum: 60,
              description: '可选：重新生成下载链接时的有效期（秒，默认 86400 = 24 小时）。',
            },
            maxDownloads: {
              type: 'integer',
              minimum: 1,
              description: '可选：重新生成下载链接时的最大下载授权次数。',
            },
            revokeExisting: {
              type: 'boolean',
              description: '可选：重新生成下载链接时是否同时撤销旧链接，默认 false。',
            },
            shareId: {
              type: 'string',
              description: '可选：撤销指定分享记录 ID（shr_xxx）。',
            },
            token: {
              type: 'string',
              description: '可选：撤销指定分享 Token。',
            },
            caption: { type: 'string', description: '可选：随文件发出的说明文本。' },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'none',
        timeoutMs: 10_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const artifactId = typeof raw['artifactId'] === 'string' ? raw['artifactId'].trim() : ''
          if (!artifactId) return failResult('invalid_input', 'artifactId 不能为空')
          const action = typeof raw['action'] === 'string' ? raw['action'].trim() : 'export'
          const version =
            typeof raw['version'] === 'number' ? Math.max(1, Math.trunc(raw['version'])) : undefined
          const caption = typeof raw['caption'] === 'string' ? raw['caption'].trim() : undefined

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)

          if (action !== 'export') {
            if (!options.getDelivery) {
              return failResult('delivery_engine_unavailable', '当前环境未挂载 Delivery Engine 接口')
            }
            const delivery = await options.getDelivery()
            if (!delivery.hasDeliveryEngine()) {
              return failResult('delivery_engine_unconfigured', '尚未配置 Xiaoman Delivery Engine 服务地址或密钥')
            }
            if (action === 'regenerate_link') {
              const ttlSeconds =
                typeof raw['ttlSeconds'] === 'number' ? Math.trunc(raw['ttlSeconds']) : undefined
              const maxDownloads =
                typeof raw['maxDownloads'] === 'number' ? Math.trunc(raw['maxDownloads']) : undefined
              const regenerated = await delivery.regenerateDownloadLink({
                actor,
                artifactId,
                ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
                ...(maxDownloads !== undefined ? { maxDownloads } : {}),
                revokeExisting: raw['revokeExisting'] === true,
              })
              return {
                status: 'success',
                output: {
                  action: 'regenerate_link',
                  artifactId,
                  ...regenerated,
                },
              }
            }
            if (action === 'revoke_link') {
              const token = typeof raw['token'] === 'string' ? raw['token'].trim() : undefined
              const shareId = typeof raw['shareId'] === 'string' ? raw['shareId'].trim() : undefined
              const revoked = await delivery.revokeDownloadLink({
                actor,
                artifactId,
                ...(token ? { token } : {}),
                ...(shareId ? { shareId } : {}),
              })
              return {
                status: 'success',
                output: {
                  action: 'revoke_link',
                  artifactId,
                  share: revoked,
                },
              }
            }
            if (action === 'delivery_status') {
              const status = await delivery.queryDeliveryStatus({ actor, artifactId })
              return {
                status: 'success',
                output: {
                  action: 'delivery_status',
                  artifactId,
                  ...status,
                },
              }
            }
            return failResult('invalid_action', `不支持的 action: ${action}`)
          }

          // 先核验所有权、有效期及底层存储可读
          const loaded = await service.loadOwnedBinary(actor, artifactId, version)

          return {
            status: 'success',
            output: {
              artifactId: loaded.artifact.id,
              filename: loaded.artifact.filename,
              format: loaded.artifact.format,
              version: loaded.version,
              fileSize: loaded.bytes.byteLength,
              willDeliverToQQ: true,
            },
            artifacts: [
              {
                type: 'file',
                artifactId: loaded.artifact.id,
                artifactVersion: loaded.version,
                filename: loaded.artifact.filename,
                ...(caption ? { caption } : {}),
              },
            ],
          }
        } catch (error) {
          return failResult(
            'artifact_export_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },

    // ================================================================
    // 10. artifact.delete
    // ================================================================
    {
      source: ARTIFACT_SOURCE,
      definition: {
        name: 'artifact.delete',
        title: '删除受管文件',
        description: '验证用户归属权限后，删除当前用户的指定文件及其全部历史版本存储对象。',
        inputSchema: {
          type: 'object',
          required: ['artifactId'],
          additionalProperties: false,
          properties: {
            artifactId: { type: 'string', description: '要删除的文件 ID。' },
          },
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
        permission: { level: 1, scopes: ['workspace:read'] },
        sideEffect: 'workspace_write',
        timeoutMs: 10_000,
      },
      execute: async (context) => {
        try {
          const raw = (context.input ?? {}) as Record<string, unknown>
          const artifactId = typeof raw['artifactId'] === 'string' ? raw['artifactId'].trim() : ''
          if (!artifactId) return failResult('invalid_input', 'artifactId 不能为空')

          const service = await options.getService()
          const actor = toArtifactActor(context, options.botAdmins)
          const res = await service.delete(actor, artifactId)

          return {
            status: 'success',
            output: {
              artifactId,
              deleted: res.deleted,
              filename: res.filename,
            },
          }
        } catch (error) {
          return failResult(
            'artifact_delete_failed',
            error instanceof Error ? error.message : String(error),
          )
        }
      },
    },
  ]
}

// ---------------------------------------------------------------- 宽松规格归一化与附件安全下载辅助

function normalizeCreateSpec<F extends ArtifactFormat>(
  format: F,
  rawInput: Record<string, unknown>,
): ArtifactCreateSpecByFormat[F] {
  const specObj =
    rawInput['spec'] && typeof rawInput['spec'] === 'object' && !Array.isArray(rawInput['spec'])
      ? (rawInput['spec'] as Record<string, unknown>)
      : rawInput

  const fallbackTitle =
    (typeof specObj['title'] === 'string' && specObj['title'].trim()) ||
    (typeof rawInput['filename'] === 'string' &&
      rawInput['filename'].replace(/\.[^.]+$/, '').trim()) ||
    '未命名文档'

  if (format === 'docx') {
    const blocks = normalizeDocBlocks(specObj)
    const spec: DocxCreateSpec = {
      ...(specObj as unknown as Partial<DocxCreateSpec>),
      title: fallbackTitle,
      blocks,
    }
    return spec as ArtifactCreateSpecByFormat[F]
  }

  if (format === 'pdf') {
    const blocks = normalizeDocBlocks(specObj)
    const spec: PdfCreateSpec = {
      ...(specObj as unknown as Partial<PdfCreateSpec>),
      title: fallbackTitle,
      blocks,
    }
    return spec as ArtifactCreateSpecByFormat[F]
  }

  if (format === 'pptx') {
    const rawSlides = Array.isArray(specObj['slides']) ? specObj['slides'] : []
    const slides: PptxSlideSpec[] =
      rawSlides.length > 0
        ? (rawSlides as PptxSlideSpec[])
        : [
            {
              layout: 'cover',
              title: fallbackTitle,
              ...(typeof specObj['subtitle'] === 'string' ? { subtitle: specObj['subtitle'] } : {}),
            },
          ]
    const spec: PptxCreateSpec = {
      ...(specObj as unknown as Partial<PptxCreateSpec>),
      title: fallbackTitle,
      slides,
    }
    return spec as ArtifactCreateSpecByFormat[F]
  }

  // xlsx
  const rawSheets = Array.isArray(specObj['sheets']) ? (specObj['sheets'] as XlsxSheetSpec[]) : []
  const spec: XlsxCreateSpec = {
    ...(specObj as unknown as Partial<XlsxCreateSpec>),
    title: fallbackTitle,
    sheets: rawSheets,
  }
  return spec as ArtifactCreateSpecByFormat[F]
}

function normalizeDocBlocks(specObj: Record<string, unknown>): DocxBlockSpec[] {
  if (Array.isArray(specObj['blocks']) && specObj['blocks'].length > 0) {
    return specObj['blocks'] as DocxBlockSpec[]
  }

  const blocks: DocxBlockSpec[] = []

  // 兼容模型传入 sections: [{ heading/title, level?, content/paragraphs/bullets }]
  if (Array.isArray(specObj['sections'])) {
    for (const item of specObj['sections']) {
      if (!item || typeof item !== 'object') continue
      const sec = item as Record<string, unknown>
      const heading =
        typeof sec['heading'] === 'string'
          ? sec['heading'].trim()
          : typeof sec['title'] === 'string'
            ? sec['title'].trim()
            : ''
      if (heading) {
        const lvl =
          typeof sec['level'] === 'number'
            ? (Math.max(1, Math.min(4, Math.trunc(sec['level']))) as 1 | 2 | 3 | 4)
            : 1
        blocks.push({ type: 'heading', level: lvl, text: heading })
      }
      if (typeof sec['content'] === 'string' && sec['content'].trim()) {
        for (const p of sec['content'].split(/\n+/).map((s) => s.trim()).filter(Boolean)) {
          blocks.push({ type: 'paragraph', text: p })
        }
      }
      if (Array.isArray(sec['paragraphs'])) {
        for (const p of sec['paragraphs']) {
          if (typeof p === 'string' && p.trim()) {
            blocks.push({ type: 'paragraph', text: p.trim() })
          }
        }
      }
      if (Array.isArray(sec['bullets'])) {
        const items = sec['bullets'].filter(
          (b): b is string => typeof b === 'string' && b.trim().length > 0,
        )
        if (items.length) blocks.push({ type: 'bulletList', items })
      }
    }
    if (blocks.length > 0) return blocks
  }

  // 兼容模型传入 markdown 或 content 纯文本
  const rawMd =
    typeof specObj['markdown'] === 'string'
      ? specObj['markdown']
      : typeof specObj['content'] === 'string'
        ? specObj['content']
        : ''
  if (rawMd.trim()) {
    for (const line of rawMd.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/)
      if (hMatch) {
        blocks.push({
          type: 'heading',
          level: hMatch[1]!.length as 1 | 2 | 3 | 4,
          text: hMatch[2]!.trim(),
        })
      } else if (/^[-*•]\s+/.test(trimmed)) {
        const item = trimmed.replace(/^[-*•]\s+/, '').trim()
        const prev = blocks[blocks.length - 1]
        if (prev && prev.type === 'bulletList') {
          prev.items.push(item)
        } else {
          blocks.push({ type: 'bulletList', items: [item] })
        }
      } else {
        blocks.push({ type: 'paragraph', text: trimmed })
      }
    }
  }

  return blocks
}

async function downloadInboundAttachmentBytes(
  attachment: MessageAttachment,
  fetchFn: typeof fetch,
  allowLocalhost: boolean,
): Promise<Uint8Array> {
  if (attachment.dataBase64) {
    const decoded = base64ToUint8(attachment.dataBase64)
    if (decoded.byteLength > DEFAULT_MAX_ARTIFACT_BYTES) {
      throw new Error(`上传附件体积超过上限（${DEFAULT_MAX_ARTIFACT_BYTES} bytes）`)
    }
    return decoded
  }

  const url = attachment.url?.trim()
  if (!url) {
    throw new Error('附件缺少可下载的 URL 或内联数据')
  }

  if (!allowLocalhost) {
    const ssrfReason = validateFetchUrl(url)
    if (ssrfReason) {
      throw new Error(`附件下载地址未通过安全校验：${ssrfReason}`)
    }
  }

  const res = await fetchFn(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
  })
  if (!res.ok) {
    throw new Error(`下载用户上传附件失败（HTTP ${res.status}）`)
  }

  const declaredLen = Number(res.headers.get('content-length') ?? '0')
  if (declaredLen > DEFAULT_MAX_ARTIFACT_BYTES) {
    throw new Error(`上传附件体积（${declaredLen} bytes）超出安全上限`)
  }

  if (!res.body) {
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength > DEFAULT_MAX_ARTIFACT_BYTES) {
      throw new Error(`上传附件体积（${buf.byteLength} bytes）超出安全上限`)
    }
    return buf
  }

  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      total += value.byteLength
      if (total > DEFAULT_MAX_ARTIFACT_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`上传附件体积超出安全上限（>${DEFAULT_MAX_ARTIFACT_BYTES} bytes）`)
      }
      chunks.push(value)
    }
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

function formatReadOutput(
  meta: Record<string, string | number>,
  result:
    | import('./types.js').ArtifactReadResult
    | { format: ReadableSourceFormat; text: string },
  maxChars: number,
): Record<string, unknown> {
  const truncated = result.text.length > maxChars
  const text = truncated ? `${result.text.slice(0, maxChars)}\n…（正文已截断）` : result.text
  const full = result as Partial<import('./types.js').ArtifactReadResult>

  return {
    ...meta,
    format: result.format,
    textLength: result.text.length,
    truncated,
    text,
    ...(full.pageCount !== undefined ? { pageCount: full.pageCount } : {}),
    ...(full.sections?.length ? { sections: full.sections.slice(0, 30) } : {}),
    ...(full.tables?.length ? { tables: full.tables.slice(0, 15) } : {}),
    ...(full.slides?.length
      ? {
          slides: full.slides.map((s) => ({
            page: s.page,
            title: s.title,
            texts: s.texts,
            hasChart: s.hasChart,
            hasTable: s.hasTable,
            imageCount: s.imageCount,
            ...(s.notes ? { notes: s.notes } : {}),
          })),
        }
      : {}),
    ...(full.sheets?.length
      ? {
          sheets: full.sheets.map((sh) => ({
            name: sh.name,
            rowCount: sh.rowCount,
            columnCount: sh.columnCount,
            sampleRows: sh.rows.slice(0, 25),
            formulas: sh.formulas.slice(0, 30),
            chartCount: sh.chartCount,
          })),
        }
      : {}),
    ...(full.images?.length ? { imageCount: full.images.length, images: full.images } : {}),
    ...(full.formFields && Object.keys(full.formFields).length ? { formFields: full.formFields } : {}),
  }
}
