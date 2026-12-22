import { describe, expect, it } from 'vitest'
import { uint8ToBase64, utf8Decode, utf8Encode } from '../binary.js'
import { ArtifactConverter } from '../converter.js'
import { createZipArchive, deflateBytes, readZipArchive } from '../zip.js'
import {
  DocxProvider,
  PdfProvider,
  PptxProvider,
  XlsxProvider,
  createDefaultArtifactRegistry,
} from './index.js'

/** 构造一张真实的 4×2 像素 8-bit RGB PNG 图片（宽高比 2:1，含标准 CRC 与 zlib IDAT 流）用于测试图片插入与宽高比保护 */
async function makeValidPngBase64(width = 4, height = 2): Promise<string> {
  const crcTable = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crcTable[i] = c >>> 0
  }
  const crc32Buf = (buf: Uint8Array): number => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + data.length)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, data.length, false)
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
    out.set(data, 8)
    dv.setUint32(8 + data.length, crc32Buf(out.subarray(4, 8 + data.length)), false)
    return out
  }

  const ihdr = new Uint8Array(13)
  const iv = new DataView(ihdr.buffer)
  iv.setUint32(0, width, false)
  iv.setUint32(4, height, false)
  ihdr[8] = 8 // 8-bit
  ihdr[9] = 2 // Truecolor RGB

  const rawScan = new Uint8Array(height * (1 + width * 3))
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * 3)
    rawScan[rowOff] = 0 // filter None
    for (let x = 0; x < width; x++) {
      rawScan[rowOff + 1 + x * 3] = 31
      rawScan[rowOff + 2 + x * 3] = 78
      rawScan[rowOff + 3 + x * 3] = 121
    }
  }
  const idatCompressed = await deflateBytes(rawScan, 'deflate')

  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const c1 = makeChunk('IHDR', ihdr)
  const c2 = makeChunk('IDAT', idatCompressed)
  const c3 = makeChunk('IEND', new Uint8Array(0))
  const png = new Uint8Array(sig.length + c1.length + c2.length + c3.length)
  png.set(sig, 0)
  png.set(c1, sig.length)
  png.set(c2, sig.length + c1.length)
  png.set(c3, sig.length + c1.length + c2.length)
  return uint8ToBase64(png)
}

describe('Phase 3.1: DocxProvider（创建、目录、表格、图片、页眉页脚、跨 Run 模板填充、质检与自动修复）', () => {
  it('创建 2000+ 字级别课程报告 DOCX，包含多级标题、目录、表格、图片、超链接、页眉页脚并通过 10 项质检', async () => {
    const provider = new DocxProvider()
    const pngBase64 = await makeValidPngBase64(80, 40)

    const longAcademicBody =
      '在具身智能与大型语言模型深度融合的背景下，个人智能体逐步从纯对话形态演进为具备规划、记忆、专业技能调度与结构化文档交付能力的工程系统。'.repeat(
        18,
      )

    const created = await provider.create({
      format: 'docx',
      filename: '人工智能导论课程报告.docx',
      spec: {
        title: '{{course_name}}课程报告：智能体文档工程架构研究',
        subtitle: '作者：{{student_name}}   学号：20260109',
        includeToc: true,
        headerText: '浙江高校计算机学院 · 课程报告',
        footerText: '机密学术材料',
        showPageNumbers: true,
        templateVariables: {
          course_name: '人工智能导论',
          student_name: '浩然',
        },
        blocks: [
          { type: 'heading', level: 1, text: '一、研究背景与核心问题' },
          {
            type: 'paragraph',
            text: longAcademicBody,
            links: [{ label: 'Agent Skills 开放规范', url: 'https://github.com/agentskills/agentskills' }],
          },
          { type: 'heading', level: 2, text: '1.1 关键技术需求拆解' },
          {
            type: 'bulletList',
            items: ['渐进式技能披露机制，控制上下文 Token 预算', 'R2 与 D1 非原子写入的补偿一致性', '真实渲染级质量检查与自动修复闭环'],
          },
          { type: 'heading', level: 1, text: '二、系统架构与对比实验' },
          {
            type: 'table',
            table: {
              caption: '表 1：不同文档生成方案对比',
              headers: ['评估维度', '传统单模块脚本', 'Xiaoman Artifact Engine V1.0', '提升幅度'],
              rows: [
                ['中文排版兼容性', '易缺字或无东亚字体槽', '双字体槽 + UTF-16BE CID 原生支持', '100% 跨端兼容'],
                ['质量检查深度', '仅判断文件非空', '结构 + 边界 + 公式 + 渲染全检', '缺陷拦截率 > 95%'],
              ],
            },
          },
          {
            type: 'image',
            image: {
              name: 'arch-diagram.png',
              base64: pngBase64,
              widthPt: 240,
              caption: '图 1：系统分层架构示意图',
            },
          },
          { type: 'heading', level: 1, text: '三、结论与展望' },
          { type: 'paragraph', text: longAcademicBody },
        ],
      },
    })

    expect(created.bytes.byteLength).toBeGreaterThan(3000)
    const validation = await provider.validate({ format: 'docx', bytes: created.bytes })
    expect(validation.valid).toBe(true)
    expect(validation.score).toBe(100)

    const readRes = await provider.read({ format: 'docx', bytes: created.bytes })
    expect(readRes.text).toContain('人工智能导论课程报告')
    expect(readRes.text).toContain('目录')
    expect(readRes.text.length).toBeGreaterThan(2000)
    expect(readRes.sections?.length).toBeGreaterThanOrEqual(4)
    expect(readRes.tables?.[0]?.headers).toContain('Xiaoman Artifact Engine V1.0')
    expect(readRes.images).toHaveLength(1)
    expect(readRes.headerText).toContain('课程报告')
    expect(readRes.footerText).toContain('机密学术材料')

    // 测试已有 DOCX 编辑与「被 Word 拆碎成多个 <w:t> 的模板占位符」无损填充
    const entries = await readZipArchive(created.bytes)
    const docXml = utf8Decode(entries.get('word/document.xml')!)
    const splitRunParagraph =
      '<w:p><w:r><w:t>{{</w:t></w:r><w:r><w:t>reviewer</w:t></w:r><w:r><w:t>_comment}}</w:t></w:r></w:p>'
    entries.set(
      'word/document.xml',
      utf8Encode(docXml.replace('<w:sectPr>', `${splitRunParagraph}<w:sectPr>`)),
    )
    const withSplitRunBytes = await createZipArchive(
      [...entries.entries()].map(([path, data]) => ({ path, data })),
    )

    const edited = await provider.edit({
      format: 'docx',
      bytes: withSplitRunBytes,
      edit: {
        replacePlaceholders: { reviewer_comment: '评审结论：架构扎实，同意通过！' },
        appendBlocks: [{ type: 'callout', title: '附录说明', text: '全部自动化测试已核验。' }],
      },
    })
    const editedRead = await provider.read({ format: 'docx', bytes: edited.bytes })
    expect(editedRead.text).toContain('评审结论：架构扎实，同意通过！')
    expect(editedRead.text).toContain('全部自动化测试已核验')
  })

  it('准确识别表格宽度溢出与标题跳级，并执行确定性自动修复', async () => {
    const provider = new DocxProvider()
    const base = await provider.create({
      format: 'docx',
      spec: {
        title: '待修复文档',
        blocks: [{ type: 'paragraph', text: '正文' }],
      },
    })

    // 注入一张列宽 15000 dxa（超出 A4 版心 ~8732 dxa）的溢出表格及 H1->H3 跳级标题
    const entries = await readZipArchive(base.bytes)
    let docXml = utf8Decode(entries.get('word/document.xml')!)
    const badFragment = `
      <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>第一章</w:t></w:r></w:p>
      <w:p><w:pPr><w:pStyle w:val="Heading3"/></w:pPr><w:r><w:t>跳级小节</w:t></w:r></w:p>
      <w:tbl>
        <w:tblPr><w:tblW w:w="15000" w:type="dxa"/></w:tblPr>
        <w:tblGrid><w:gridCol w:w="7500"/><w:gridCol w:w="7500"/></w:tblGrid>
        <w:tr><w:tc><w:tcPr><w:tcW w:w="7500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc><w:tc><w:tcPr><w:tcW w:w="7500" w:type="dxa"/></w:tcPr><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc></w:tr>
      </w:tbl>`
    docXml = docXml.replace('<w:sectPr>', `${badFragment}<w:sectPr>`)
    entries.set('word/document.xml', utf8Encode(docXml))
    const brokenBytes = await createZipArchive(
      [...entries.entries()].map(([path, data]) => ({ path, data })),
    )

    const vBefore = await provider.validate({ format: 'docx', bytes: brokenBytes })
    expect(vBefore.valid).toBe(false)
    expect(vBefore.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(['docx_table_overflow', 'docx_heading_hierarchy_jump']),
    )

    const repairedBytes = await provider.repair({
      format: 'docx',
      bytes: brokenBytes,
      filename: 'fixed.docx',
      issues: vBefore.issues,
      attempt: 1,
    })
    expect(repairedBytes).not.toBeNull()
    const vAfter = await provider.validate({ format: 'docx', bytes: repairedBytes! })
    expect(vAfter.valid).toBe(true)
    expect(vAfter.issues).toHaveLength(0)
  })
})

describe('Phase 3.2: PdfProvider & Word/PPT/Excel 转 PDF（创建、提取、合并、拆分、旋转、删页、插图、表单填写）', () => {
  it('创建含中文正文、表格、PNG 图片与 AcroForm 表单的 PDF，并完成读取提取与全套页面编辑操作', async () => {
    const pdfProvider = new PdfProvider()
    const pngBase64 = await makeValidPngBase64(32, 16)

    const docA = await pdfProvider.create({
      format: 'pdf',
      filename: '项目立项审批单.pdf',
      spec: {
        title: '小满智能体项目立项审批单',
        subtitle: '2026 年度核心研发专项',
        blocks: [
          { type: 'heading', level: 1, text: '一、立项概述' },
          { type: 'paragraph', text: '本项目旨在构建支持 Word、PDF、PPT、Excel 全链路生成、质检与交付的企业级个人智能体。' },
          {
            type: 'table',
            table: {
              headers: ['阶段', '交付目标', '负责人'],
              rows: [
                ['Phase 1', 'Skills Engine 渐进披露', '小满'],
                ['Phase 3', '四大文件 Provider', '浩然'],
              ],
            },
          },
          { type: 'pageBreak' },
          { type: 'heading', level: 1, text: '二、签署确认页' },
          { type: 'paragraph', text: '请核对下方表单信息并盖章确认。' },
        ],
        formFields: [
          { name: 'applicant', label: '申请人', value: '待填写' },
          { name: 'department', label: '所属部门', value: 'AI 架构部' },
        ],
      },
    })

    expect(docA.pageCount).toBe(2)
    const valA = await pdfProvider.validate({ format: 'pdf', bytes: docA.bytes })
    expect(valA.valid).toBe(true)

    const readA = await pdfProvider.read({ format: 'pdf', bytes: docA.bytes })
    expect(readA.pageCount).toBe(2)
    expect(readA.text).toContain('小满智能体项目立项审批单')
    expect(readA.text).toContain('四大文件 Provider')
    expect(readA.formFields?.['department']).toBe('AI 架构部')

    // 1. 填写 PDF 表单
    const filled = await pdfProvider.edit({
      format: 'pdf',
      bytes: docA.bytes,
      edit: {
        operation: 'fillForm',
        formValues: { applicant: '浩然酒中仙' },
      },
    })
    const readFilled = await pdfProvider.read({ format: 'pdf', bytes: filled.bytes })
    expect(readFilled.formFields?.['applicant']).toBe('浩然酒中仙')

    // 2. 插入图片印章
    const withImage = await pdfProvider.edit({
      format: 'pdf',
      bytes: filled.bytes,
      edit: {
        operation: 'insertImage',
        imageInsert: {
          page: 2,
          image: { base64: pngBase64, widthPt: 120 },
          xPt: 360,
          yPt: 160,
        },
      },
    })
    expect((await pdfProvider.validate({ format: 'pdf', bytes: withImage.bytes })).valid).toBe(true)

    // 3. 合并第二份 PDF（2 页 + 1 页 = 3 页）
    const docB = await pdfProvider.create({
      format: 'pdf',
      spec: {
        title: '附件：财务预算批复',
        blocks: [{ type: 'paragraph', text: '核定专项算力预算人民币 50 万元整。' }],
      },
    })
    const merged = await pdfProvider.edit({
      format: 'pdf',
      bytes: withImage.bytes,
      edit: {
        operation: 'merge',
        additionalPdfs: [docB.bytes],
      },
    })
    const readMerged = await pdfProvider.read({ format: 'pdf', bytes: merged.bytes })
    expect(readMerged.pageCount).toBe(3)
    expect(readMerged.text).toContain('核定专项算力预算人民币 50 万元整')

    // 4. 旋转第 3 页 90 度
    const rotated = await pdfProvider.edit({
      format: 'pdf',
      bytes: merged.bytes,
      edit: {
        operation: 'rotate',
        pages: [3],
        rotationDegrees: 90,
      },
    })
    const readRotated = await pdfProvider.read({ format: 'pdf', bytes: rotated.bytes })
    expect(readRotated.pageDimensionsPt?.[2]?.widthPt).toBeGreaterThan(800) // 旋转后宽高互换

    // 5. 拆分提取第 1, 3 页 & 删除页面
    const split = await pdfProvider.edit({
      format: 'pdf',
      bytes: rotated.bytes,
      edit: {
        operation: 'split',
        pages: [1, 3],
      },
    })
    expect((await pdfProvider.read({ format: 'pdf', bytes: split.bytes })).pageCount).toBe(2)

    const deleted = await pdfProvider.edit({
      format: 'pdf',
      bytes: split.bytes,
      edit: {
        operation: 'deletePages',
        pages: [2],
      },
    })
    expect((await pdfProvider.read({ format: 'pdf', bytes: deleted.bytes })).pageCount).toBe(1)
  })

  it('支持将刚才生成的 Word (DOCX) 转换为中文排版完整的 PDF', async () => {
    const registry = createDefaultArtifactRegistry()
    const converter = new ArtifactConverter(registry)
    const docx = await registry.require('docx').create({
      format: 'docx',
      filename: '产品白皮书.docx',
      spec: {
        title: '小满企业级文档引擎产品白皮书',
        blocks: [
          { type: 'heading', level: 1, text: '核心价值主张' },
          { type: 'paragraph', text: '在 QQ 对话中一句话生成可交付的正式办公文档。' },
        ],
      },
    })

    const pdfOut = await converter.convert({
      sourceFormat: 'docx',
      targetFormat: 'pdf',
      bytes: docx.bytes,
      sourceFilename: docx.filename,
    })
    expect(pdfOut.filename).toBe('产品白皮书.pdf')
    const pdfVal = await registry.require('pdf').validate({ format: 'pdf', bytes: pdfOut.bytes })
    expect(pdfVal.valid).toBe(true)
    const pdfRead = await registry.require('pdf').read({ format: 'pdf', bytes: pdfOut.bytes })
    expect(pdfRead.text).toContain('小满企业级文档引擎产品白皮书')
    expect(pdfRead.text).toContain('核心价值主张')
  })
})

describe('Phase 3.3: XlsxProvider（多 Sheet 经营分析表、公式求值与跨表引用、条件格式、数据验证、冻结窗格、原生图表与错误检查）', () => {
  it('创建多 Sheet 月度经营数据分析工作簿，验证公式预求值、图表生成、读取编辑与公式错误拦截', async () => {
    const xlsxProvider = new XlsxProvider()
    const pngBase64 = await makeValidPngBase64(20, 10)

    const created = await xlsxProvider.create({
      format: 'xlsx',
      filename: '月度经营数据分析表.xlsx',
      spec: {
        title: '2026 上半年经营数据分析模型',
        preset: 'operations-dashboard',
        sheets: [],
      },
    })

    expect(created.sheetCount).toBe(2)
    const val = await xlsxProvider.validate({ format: 'xlsx', bytes: created.bytes })
    expect(val.valid).toBe(true)
    expect(val.score).toBe(100)

    const readRes = await xlsxProvider.read({ format: 'xlsx', bytes: created.bytes })
    expect(readRes.sheets).toHaveLength(2)
    const mainSheet = readRes.sheets![0]!
    const budgetSheet = readRes.sheets![1]!

    expect(mainSheet.name).toBe('经营总览看板')
    expect(mainSheet.chartCount).toBe(1)
    expect(mainSheet.formulas.length).toBeGreaterThanOrEqual(12)

    // 校验确定性公式预求值结果：185 + 210 + 248 + 276 = 919
    const sumFormula = mainSheet.formulas.find((f) => f.cell === 'B6')
    expect(sumFormula?.formula).toBe('SUM(B2:B5)')
    expect(sumFormula?.cachedValue).toBe(919)

    // 校验跨表公式引用求值：'经营总览看板'!B6 === 919
    const crossSheetFormula = budgetSheet.formulas.find((f) => f.cell === 'C2')
    expect(crossSheetFormula?.cachedValue).toBe(919)

    // 编辑工作簿：修改 1 月收入并新增带图片的工作表，重算后合计自动变为 200+210+248+276 = 934
    const edited = await xlsxProvider.edit({
      format: 'xlsx',
      bytes: created.bytes,
      edit: {
        setCells: [{ sheet: '经营总览看板', cell: 'B2', value: 200 }],
        addSheets: [
          {
            name: '品牌标识页',
            headers: ['项目', '说明'],
            rows: [['品牌图', '见右侧嵌入Logo']],
            merges: ['A1:B1'],
            images: [{ anchorCell: 'D2', image: { base64: pngBase64, widthPt: 120 } }],
          },
        ],
      },
    })
    const editedRead = await xlsxProvider.read({ format: 'xlsx', bytes: edited.bytes })
    expect(editedRead.sheets).toHaveLength(3)
    expect(editedRead.sheets![0]!.formulas.find((f) => f.cell === 'B6')?.cachedValue).toBe(934)
    expect(editedRead.sheets![1]!.formulas.find((f) => f.cell === 'C2')?.cachedValue).toBe(934)

    // 验证公式错误检查（除以 0 -> #DIV/0! 被质检精准捕获且绝不伪造通过）
    const badWorkbook = await xlsxProvider.create({
      format: 'xlsx',
      spec: {
        sheets: [
          {
            name: '错误公式测试',
            headers: ['分子', '分母', '比率'],
            rows: [[100, 0, { formula: '=A2/B2' }]],
          },
        ],
      },
    })
    const badVal = await xlsxProvider.validate({ format: 'xlsx', bytes: badWorkbook.bytes })
    expect(badVal.valid).toBe(false)
    expect(badVal.issues.some((i) => i.code === 'xlsx_formula_evaluation_error')).toBe(true)
  })
})

describe('Phase 3.4: PptxProvider（10 页 AI 创业路演 PPT、多版式设计、图表/流程图/时间轴/架构图、图文防失真、零重叠零越界质检与修复）', () => {
  it('生成 10 页 AI 创业路演专业 PPTX，涵盖全部核心版式与演讲备注，且通过零越界、零重叠、零溢出质检', async () => {
    const pptxProvider = new PptxProvider()
    const pngBase64 = await makeValidPngBase64(320, 160) // 2:1 宽图

    const deck = await pptxProvider.create({
      format: 'pptx',
      filename: '小满AI创业路演.pptx',
      spec: {
        title: '小满 AI：新一代可交付成果的企业级个人智能体',
        subtitle: '2026 天使轮商业路演演示文稿',
        author: '小满创始团队',
        theme: 'tech-slate',
        aspectRatio: '16:9',
        slides: [
          {
            layout: 'cover',
            title: '小满 AI：从聊天机器人到成果交付智能体',
            subtitle: '一句话完成专业研究、数据分析与四格式办公文档交付',
            notes: '开场用 30 秒点明传统聊天机器人只给文字、不给正式交付件的痛点。',
          },
          {
            layout: 'agenda',
            title: '路演核心目录',
            bullets: ['行业痛点与代际机遇', '产品核心定位与演示', '分层技术架构壁垒', '商业模式与核心经营指标', '竞争格局与差异化', '未来 18 个月路线图与融资规划'],
          },
          {
            layout: 'two-column',
            title: '行业痛点 vs 小满解决方案',
            leftColumnTitle: '传统 AI 助手局限',
            leftBullets: ['仅输出零散 Markdown 文本，需人工二次排版两小时', '缺乏渲染级质检，表格溢出与公式错误频发', '全量塞入提示词导致上下文昂贵且不稳定'],
            rightColumnTitle: '小满 Harness + Artifact 引擎',
            rightBullets: ['三级渐进披露 Skills，自动协同领域方法论与格式规范', '原生生成 DOCX / PDF / PPTX / XLSX 并直投即时通讯', 'Generate → Validate → Repair 闭环确保专业品质'],
          },
          {
            layout: 'image-text',
            title: '真实产品交互体验',
            image: { base64: pngBase64, name: 'product-ui.png' },
            bullets: ['自然语言免命令激活多技能协同', '支持直接读取用户上传的参考资料与历史版本追踪', 'QQ 群聊与私聊一键直发正式文档'],
          },
          {
            layout: 'architecture',
            title: '小满 V1.0 分层技术架构图',
            diagramNodes: [
              { layer: '交互与交付层', title: 'QQ 即时通讯网关', subtitle: '入站资料解析 / 文件直投' },
              { layer: '交互与交付层', title: '管理控制台', subtitle: '技能 / 记忆 / MCP 运维' },
              { layer: '智能体内核层', title: 'Agent Loop & DO', subtitle: '双段预算续跑 / 检查点' },
              { layer: '智能体内核层', title: 'Skills Engine V1.0', subtitle: '三级渐进披露 / 最小集合选择' },
              { layer: '文档与存储层', title: 'Artifact Engine & Validator', subtitle: '四格式生成 / 渲染质检修复' },
              { layer: '文档与存储层', title: 'Cloudflare D1 + R2 + Gotenberg', subtitle: '7天生命周期 / 独立重算服务' },
            ],
          },
          {
            layout: 'flowchart',
            title: '端到端自动质检与交付工作流',
            diagramNodes: [
              { title: '意图与技能检索', subtitle: '自动装载领域与格式规范' },
              { title: '资料提取规划', subtitle: '解析上传附件核心指标' },
              { title: '多格式文件生成', subtitle: '调用四大 Provider' },
              { title: '渲染质检与修复', subtitle: '边界/重叠/公式自动修复' },
              { title: 'R2 落盘与 QQ 交付', subtitle: '幂等防重直达用户' },
            ],
          },
          {
            layout: 'metrics',
            title: '核心商业化与北极星指标',
            metrics: [
              { label: '月度活跃专业用户', value: '12.8 万', delta: '环比 +38.5%' },
              { label: '单次文档交付成功率', value: '99.2%', delta: '自动修复率 94%' },
              { label: '付费订阅毛利率', value: '76.4%', delta: '前缀缓存省 62% 成本' },
              { label: '净收入留存率 (NDR)', value: '128%', delta: '高频办公刚需复购' },
            ],
            bullets: ['单用户平均每周触发 9.4 次正式办公文件生成任务，粘性远超纯闲聊机器人。'],
          },
          {
            layout: 'chart',
            title: '季度 ARR 营收增长预测（百万元）',
            chart: {
              type: 'column',
              title: '2026Q1 - 2027Q2 ARR 增长趋势',
              categories: ['26Q1', '26Q2', '26Q3', '26Q4', '27Q1', '27Q2'],
              series: [
                { name: '个人专业版 ARR', values: [2.4, 4.8, 8.5, 14.2, 21.0, 29.5] },
                { name: '团队协作版 ARR', values: [0.8, 2.1, 5.2, 10.6, 18.4, 28.0] },
              ],
            },
            bullets: ['企业团队版从 2026Q3 起成为第二增长曲线', '至 2027Q2 合计 ARR 预计突破 5,750 万元', '获客回本周期（CAC Payback）控制在 4.2 个月以内'],
          },
          {
            layout: 'table',
            title: '竞争格局与核心壁垒对比矩阵',
            table: {
              headers: ['对比维度', '通用网页大模型', '传统 RPA 文档工具', '小满 AI Agent'],
              rows: [
                ['IM 原生触达', '需切出聊天复制粘贴', '不支持自然语言对话', 'QQ 群聊/私聊原位一句话交付'],
                ['跨格式一致性', '单次单文件易脱节', '仅支持死板固定模板', '四格式同源数据 100% 口径一致'],
                ['边缘低成本架构', '重型常驻服务器昂贵', '私有部署运维复杂', 'Workers + D1/R2 + 独立转换按需弹性'],
              ],
            },
          },
          {
            layout: 'timeline',
            title: '未来 18 个月研发与商业化里程碑',
            diagramNodes: [
              { title: '2026 Q4', subtitle: 'V1.0 四大文档引擎与 Skills 开放规范全面上线' },
              { title: '2027 Q1', subtitle: '上线 RAG 企业知识库深度联动与多端协同批注' },
              { title: '2027 Q2', subtitle: '开放第三方认证 Skills 生态与行业垂直套件' },
              { title: '2027 Q4', subtitle: '服务 1,000+ 付费组织团队，实现正向经营现金流' },
            ],
            notes: '结尾重申本轮融资 1,500 万元主要用于模型推理优化与企业级安全合规建设。',
          },
        ],
      },
    })

    expect(deck.slideCount).toBe(10)
    const validation = await pptxProvider.validate({ format: 'pptx', bytes: deck.bytes })
    expect(validation.valid).toBe(true)
    expect(validation.issues).toEqual([])
    expect(validation.score).toBe(100)

    const readRes = await pptxProvider.read({ format: 'pptx', bytes: deck.bytes })
    expect(readRes.slides).toHaveLength(10)
    expect(readRes.slides?.[0]?.notes).toContain('30 秒点明')
    expect(readRes.slides?.[7]?.hasChart).toBe(true)
    expect(readRes.slides?.[8]?.hasTable).toBe(true)
    expect(readRes.slides?.[3]?.imageCount).toBe(1)

    // 验证当单页塞入过多要点时，自动拆分为续页而非溢出边界
    const denseDeck = await pptxProvider.create({
      format: 'pptx',
      spec: {
        title: '高密度防溢出测试',
        slides: [
          {
            layout: 'bullets',
            title: '十条超长技术细节',
            bullets: Array.from({ length: 10 }, (_, i) => `要点 ${i + 1}：这是一段用于验证自动续页分片防文本溢出的较长技术说明内容。`),
          },
        ],
      },
    })
    expect(denseDeck.slideCount).toBe(2)
    expect((await pptxProvider.validate({ format: 'pptx', bytes: denseDeck.bytes })).valid).toBe(true)
  })
})
