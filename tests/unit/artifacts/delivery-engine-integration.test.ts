import { describe, expect, it } from 'vitest'
import {
  XiaomanDeliveryClient,
  applyArtifactMigrations,
  createArtifactEngine,
  createArtifactTools,
  type ArtifactFormat,
} from '../../../src/artifacts/index.js'
import { createDeliveryApp } from '../../../../QFlareBot/apps/xiaoman-delivery/src/index.js'
import {
  createTestDeliveryHarness,
} from '../../../../QFlareBot/apps/xiaoman-delivery/test/test-harness.js'
import { createSqlitePluginDb } from '../../helpers/sqlite-db.js'

describe('Xiaoman Delivery Engine V1.0 <-> Artifact Engine & QQ Bot E2E 交付集成测试', () => {
  it('1. 真实生成 DOCX / PDF / PPTX / XLSX 四种格式并在 QQ 私聊 (c2c) 与群聊 (group) 交付安全下载入口、重签与撤销', async () => {
    const deliveryHarness = createTestDeliveryHarness()
    const pluginDb = createSqlitePluginDb()
    await applyArtifactMigrations(pluginDb)

    // 将 XiaomanDeliveryClient 的 fetchImpl 直接桥接到独立 Delivery Worker 实例（模拟零耦合跨服务 HTTPS 调用）
    const deliveryClient = new XiaomanDeliveryClient({
      baseUrl: 'https://download.xizimist.com',
      apiKey: deliveryHarness.serviceKey,
      fetchImpl: (input, init) =>
        Promise.resolve(
          deliveryHarness.app.fetch(new Request(input, init), deliveryHarness.env),
        ),
    })

    const engine = createArtifactEngine({
      db: pluginDb,
      r2Ready: false,
      enableRenderVerification: false,
      deliveryRetryDelayMs: 0,
      deliveryClient,
      deliveryMode: 'delivery-link',
    })

    const actorC2C = {
      userId: 'qq_openid_alice',
      conversationId: 'c2c:qq_openid_alice',
      scene: 'c2c',
      targetId: 'qq_openid_alice',
      runId: 'run_e2e_4formats',
    }

    // 1. 真实通过 Artifact Engine 四大 Provider 生成 DOCX、PDF、PPTX、XLSX（未修改任何 Provider 生成逻辑）
    const createdDocx = await engine.service.create(actorC2C, {
      format: 'docx',
      filename: '小满AI创业商业计划书.docx',
      spec: {
        title: '小满 AI 商业计划书',
        subtitle: '2026 年度战略规划',
        blocks: [
          { type: 'heading', level: 1, text: '一、市场痛点与核心价值' },
          { type: 'paragraph', text: '小满提供私有化安全文件生产与多渠道交付闭环。' },
        ],
      },
    })

    const createdPdf = await engine.service.create(actorC2C, {
      format: 'pdf',
      filename: '小满技术架构白皮书.pdf',
      spec: {
        title: 'Xiaoman Architecture Whitepaper',
        blocks: [
          { type: 'heading', level: 1, text: '1. Private R2 & D1 Delivery Architecture' },
          { type: 'paragraph', text: 'Zero Worker byte proxy via 300s Presigned GET URL.' },
        ],
      },
    })

    const createdPptx = await engine.service.create(actorC2C, {
      format: 'pptx',
      filename: '小满种子轮融资路演.pptx',
      spec: {
        title: '小满 AI 路演',
        theme: 'executive-navy',
        slides: [
          { layout: 'cover', title: '小满个人 AI Agent 平台', subtitle: '文件生产与交付基础设施' },
          { layout: 'bullets', title: '核心壁垒', bullets: ['渐进式技能引擎', '四大专业文档引擎', '私有 256-bit 交付网关'] },
        ],
      },
    })

    const createdXlsx = await engine.service.create(actorC2C, {
      format: 'xlsx',
      filename: '月度经营财务预测.xlsx',
      spec: {
        title: '2026 月度经营分析',
        sheets: [
          {
            name: '营收概览',
            headers: ['月份', '收入', '成本', '毛利'],
            rows: [
              ['1月', 120000, 45000, { formula: '=B2-C2' }],
              ['2月', 168000, 52000, { formula: '=B3-C3' }],
            ],
          },
        ],
      },
    })

    const allCreated = [createdDocx, createdPdf, createdPptx, createdXlsx]
    const sentQQMessages: Array<{ scene: string; text: string }> = []

    // 分别在 QQ 私聊 (c2c) 与 QQ 群聊 (group) 执行交付
    for (const [idx, item] of allCreated.entries()) {
      const scene = idx % 2 === 0 ? 'c2c' : 'group'
      const actor = {
        ...actorC2C,
        scene,
        targetId: scene === 'group' ? 'group_998877' : actorC2C.userId,
        runId: `run_deliver_${item.artifact.format}`,
      }

      const outcome = await engine.delivery.deliver({
        actor,
        artifactId: item.artifact.id,
        caption: `为您生成好 ${item.artifact.format.toUpperCase()} 文件`,
        sendText: async (text) => {
          sentQQMessages.push({ scene, text })
          return true
        },
      })

      expect(outcome.ok).toBe(true)
      expect(outcome.deliveryShare).toBeDefined()
      const share = outcome.deliveryShare!
      expect(share.sharePageUrl).toMatch(
        /^https:\/\/download\.xizimist\.com\/s\/[A-Za-z0-9_-]{43}$/,
      )

      // 验证 QQ 扫描器预览 /s/<token> 不消耗下载次数，随后客户端点击 /d/<token> 302 下载的二进制与原始生成字节逐字节完全相等！
      const previewRes = await deliveryHarness.app.request(
        share.sharePageUrl,
        { headers: { 'User-Agent': 'QQUrlPreview/2.0' } },
        deliveryHarness.env,
      )
      expect(previewRes.status).toBe(200)

      const redirectRes = await deliveryHarness.app.request(
        share.directDownloadUrl,
        { headers: { 'User-Agent': 'PCQQ/9.9.16' } },
        deliveryHarness.env,
      )
      expect(redirectRes.status).toBe(302)
      const r2Res = await deliveryHarness.r2.handleS3HttpRequest(
        new Request(redirectRes.headers.get('Location')!),
      )
      expect(r2Res.status).toBe(200)
      const downloaded = new Uint8Array(await r2Res.arrayBuffer())
      expect(downloaded.byteLength).toBe(item.artifact.fileSize)
      const original = await engine.service.loadOwnedBinary(
        { userId: actorC2C.userId },
        item.artifact.id,
      )
      expect(Buffer.from(downloaded).equals(Buffer.from(original.bytes))).toBe(true)
    }

    expect(sentQQMessages).toHaveLength(4)
    expect(sentQQMessages.some((m) => m.scene === 'c2c')).toBe(true)
    expect(sentQQMessages.some((m) => m.scene === 'group')).toBe(true)

    // 2. 通过 artifact.export 工具测试：查询交付状态 -> 重新生成下载链接 -> 撤销下载链接
    const tools = createArtifactTools({
      getService: () => engine.service,
      getDelivery: () => engine.delivery,
    })
    const exportTool = tools.find((t) => t.definition.name === 'artifact.export')!

    const toolCtxBase = {
      db: pluginDb,
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      },
      conversationId: actorC2C.conversationId,
      actorId: actorC2C.userId,
      actorRole: 'member' as const,
      scene: 'c2c' as const,
      targetId: actorC2C.targetId,
      runId: 'run_manage_links',
      stepId: 'step_1',
      timezone: 'Asia/Shanghai',
    }

    // 2a. 查询文件在 Delivery Engine 的状态
    const statusResult = await exportTool.execute({
      ...toolCtxBase,
      input: { artifactId: createdDocx.artifact.id, action: 'delivery_status' },
    })
    expect(statusResult.status).toBe('success')
    const statusOut = statusResult.output as {
      file: { effectiveStatus: string }
      shares: Array<{ downloadCount: number }>
    }
    expect(statusOut.file.effectiveStatus).toBe('active')
    expect(statusOut.shares[0]!.downloadCount).toBe(1)

    // 2b. 重新生成下载链接（并撤销旧链接）
    const regenResult = await exportTool.execute({
      ...toolCtxBase,
      input: {
        artifactId: createdDocx.artifact.id,
        action: 'regenerate_link',
        ttlSeconds: 7200,
        maxDownloads: 5,
        revokeExisting: true,
      },
    })
    expect(regenResult.status).toBe('success')
    const regenOut = regenResult.output as { shareId: string; sharePageUrl: string }
    expect(regenOut.sharePageUrl).toContain('https://download.xizimist.com/s/')

    // 2c. 主动撤销刚重签的下载链接
    const revokeResult = await exportTool.execute({
      ...toolCtxBase,
      input: {
        artifactId: createdDocx.artifact.id,
        action: 'revoke_link',
        shareId: regenOut.shareId,
      },
    })
    expect(revokeResult.status).toBe('success')

    const checkRevoked = await deliveryHarness.app.request(
      regenOut.sharePageUrl,
      {},
      deliveryHarness.env,
    )
    expect(checkRevoked.status).toBe(410)
  })

  it('2. Hybrid 混合交付模式：小文件优先走 QQ 直传，超大文件 (>上限) 自动切换至 Delivery Engine 链接交付', async () => {
    const deliveryHarness = createTestDeliveryHarness()
    const pluginDb = createSqlitePluginDb()
    await applyArtifactMigrations(pluginDb)

    const deliveryClient = new XiaomanDeliveryClient({
      baseUrl: 'https://download.xizimist.com',
      apiKey: deliveryHarness.serviceKey,
      fetchImpl: (input, init) =>
        Promise.resolve(
          deliveryHarness.app.fetch(new Request(input, init), deliveryHarness.env),
        ),
    })

    const engine = createArtifactEngine({
      db: pluginDb,
      r2Ready: false,
      enableRenderVerification: false,
      deliveryClient,
      deliveryMode: 'hybrid',
    })

    const actor = {
      userId: 'qq_hybrid_user',
      conversationId: 'c2c:qq_hybrid_user',
      scene: 'c2c',
      targetId: 'qq_hybrid_user',
      runId: 'run_hybrid_fallback',
    }

    const created = await engine.service.create(actor, {
      format: 'pdf' as ArtifactFormat,
      filename: '超大附录研究报告.pdf',
      spec: {
        title: 'Hybrid Fallback Report',
        blocks: [{ type: 'paragraph', text: 'Large attachment automatic fallback to private R2 link.' }],
      },
    })

    // 构造 maxFileBytes = 100 字节的交付实例模拟超过 QQ 15MB 富媒体上限
    const { ArtifactDelivery } = await import('../../../src/artifacts/delivery.js')
    const hybridSmallCapDelivery = new ArtifactDelivery({
      service: engine.service,
      maxFileBytes: 100,
      deliveryClient,
      deliveryMode: 'hybrid',
    })

    let mediaCalled = false
    let linkCardSent = ''
    const res = await hybridSmallCapDelivery.deliver({
      actor,
      artifactId: created.artifact.id,
      sendMedia: async () => {
        mediaCalled = true
        return true
      },
      sendText: async (text) => {
        linkCardSent = text
        return true
      },
    })

    expect(res.ok).toBe(true)
    expect(mediaCalled).toBe(false)
    expect(linkCardSent).toContain('https://download.xizimist.com/s/')
    expect(createDeliveryApp).toBeTypeOf('function')
  })
})
