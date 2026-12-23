/**
 * Xiaoman Skills Engine V1.0 — 内置专业技能库（Built-in Agent Skills）
 *
 * 逻辑目录结构严格对齐任务书 4.1：
 * skills/
 * ├── document/SKILL.md
 * │   ├── docx/ (SKILL.md + references/ + scripts/ + assets/)
 * │   ├── pdf/  (SKILL.md + references/)
 * │   ├── pptx/ (SKILL.md + references/)
 * │   └── xlsx/ (SKILL.md + references/)
 * ├── academic-writer/SKILL.md
 * ├── business-analyst/SKILL.md
 * └── research-assistant/SKILL.md
 *
 * 架构边界：Skills 只负责专业方法论、结构规范、版式约束与工具编排指引；
 * 真正的文件读写、转换与交付由 `artifact.*` 工具执行，两者完全解耦。
 */
import type { SkillPackageInput } from './types.js'

export const BUILTIN_SKILL_PACKAGES: readonly SkillPackageInput[] = [
  {
    id: 'document',
    logicalPath: 'skills/document/SKILL.md',
    sourceKind: 'builtin',
    skillMarkdown: `---
name: "文档工程总控规范"
description: "跨格式文档交付总控技能：统筹多源资料读取、大纲规划、格式选择、质量校验与多文件协同交付。"
version: "1.0.0"
license: "MIT"
author: "Xiaoman Team"
category: "orchestrator"
logical_path: "skills/document/SKILL.md"
formats: ["docx", "pdf", "pptx", "xlsx"]
permissions: ["read", "write"]
scenarios: ["制作全套办公文档", "多格式报告同时生成与导出", "读取上传资料并产出正式文件"]
triggers: ["四种文件", "全套文档", "多格式导出"]
tags: ["document", "workflow", "orchestration"]
---

# 文档工程总控工作流

1. **先读后写**：若用户附带或引用了上传资料，必须先调用 \`artifact.read\` 提取原文正文、表格数据与关键指标，严禁凭空捏造数据。
2. **结构先行**：生成任何文件前，先确定目标读者、核心结论、章节/页面/工作表结构。
3. **工具解耦**：按目标格式调用 \`artifact.create\`、\`artifact.edit\` 或 \`artifact.convert\`；若需同时交付原格式与 PDF，优先先生成源文档（DOCX/PPTX/XLSX）并通过质检，再调用 \`artifact.convert\` 转成 PDF。
4. **质检闭环**：观察工具返回的 \`validation\` 结果；若存在未自动修复的告警或失败，必须修正参数重新生成或如实告知用户，严禁在文件尚未成功生成时声称已完成交付。`,
  },

  {
    id: 'docx',
    logicalPath: 'skills/document/docx/SKILL.md',
    sourceKind: 'builtin',
    skillMarkdown: `---
name: "Word 专业文档排版规范 (DOCX)"
description: "创建、读取与编辑专业 Word (.docx) 文档：支持多级标题、自动目录、数据表格、插图、页眉页脚页码与中文标准排版。"
version: "1.0.0"
license: "MIT"
author: "Xiaoman Team"
category: "format"
logical_path: "skills/document/docx/SKILL.md"
formats: ["docx"]
permissions: ["read", "execute", "write"]
scenarios: ["生成 Word 文档", "撰写正式报告与方案", "读取或修改已有 DOCX 文档", "模板填充导出 Word"]
triggers: ["word", "docx", "文档", "报告", "计划书", "论文", "方案"]
tags: ["docx", "word", "ooxml", "typography"]
---

# Word (DOCX) 专业生成与编辑指南

## 一、版式与中文字体规范
- **标准纸张与页边距**：默认使用 A4 纵向（210mm × 297mm），常规页边距上下 25.4mm、左右 31.8mm（或均衡 25.4mm）。
- **中西文双字体兼容**：中文主字体默认指定 \`微软雅黑\` 或 \`宋体\`（东亚字体槽 \`eastAsia\`），西文与数字搭配 \`Calibri\` 或 \`Times New Roman\`，确保在 Windows / macOS / WPS / LibreOffice 中均不出现方块乱码。
- **层级与目录**：长文档（≥ 3 节或 ≥ 1200 字）应开启 \`includeToc: true\` 自动生成目录，并严格保持 H1 → H2 → H3 连续递增，禁止跳级（如 H1 直接跳 H3）。
- **页眉页脚与页码**：正式报告必须配置页眉（文档标题/章节标识）与页脚页码（\`showPageNumbers: true\`）。

## 二、结构化调用 \`artifact.create\` (format: \`"docx"\`)
- 在 \`spec\` 中传入清晰的 \`title\`、\`subtitle\`、\`headerText\`、\`footerText\`、\`includeToc\` 以及结构化 \`sections\`（支持 \`heading\`、\`paragraph\`、\`bulletList\`、\`numberedList\`、\`table\`、\`callout\`、\`image\`、\`pageBreak\`）。
- **表格防溢出**：列数建议控制在 2–7 列，表头文字精炼，单元格内容避免超长无空格串。
- **编辑已有文档**：先调用 \`artifact.read\` 查看现有段落与占位符，再调用 \`artifact.edit\` 进行模板填充（\`placeholders\`）或章节追加/替换。
- 详细 OOXML 排版参数可按需通过 \`skills.get\` 读取 \`references/ooxml-typography.md\`，标准大纲脚本见 \`scripts/outline-checklist.json\`，主题配色见 \`assets/report-theme.json\`。`,
    resources: [
      {
        path: 'references/ooxml-typography.md',
        mimeType: 'text/markdown',
        content: `# OOXML 中文排版细节参考
- A4 尺寸：\`w:pgSz w:w="11906" w:h="16838"\`（单位 dxa，1 pt = 20 dxa）
- 正文推荐字号：小四（12pt / \`w:sz w:val="24"\`），1.5 倍行距（\`w:spacing w:line="360" w:lineRule="auto"\`）
- 一级标题：16pt 加粗，段前 12pt、段后 6pt，大纲级别 \`outlineLvl=0\`
- 二级标题：14pt 加粗，段前 10pt、段后 4pt，大纲级别 \`outlineLvl=1\`
- 三级标题：12pt 加粗，段前 6pt、段后 2pt，大纲级别 \`outlineLvl=2\`
- 表格必须显式写出 \`w:tblGrid\` 列宽与 \`w:tblHeader\` 跨页重复表头`,
      },
      {
        path: 'scripts/outline-checklist.json',
        mimeType: 'application/json',
        content: JSON.stringify(
          {
            kind: 'checklist',
            name: '{{topic}} Word 交付前排版核对单',
            checks: [
              '标题层级从 H1 连续递增，无跳级标题',
              '正文采用中文东亚字体兼容配置（微软雅黑/宋体 + 西文 Calibri）',
              '包含页眉标题与页脚自动页码',
              '所有表格列宽总和不超过版心可用宽度',
            ],
          },
          null,
          2,
        ),
      },
      {
        path: 'assets/report-theme.json',
        mimeType: 'application/json',
        content: JSON.stringify(
          {
            primaryColor: '1F4E79',
            accentColor: '2E75B6',
            tableHeaderFill: 'EAF1F8',
            borderColor: 'D0D7DE',
            fontEastAsia: '微软雅黑',
            fontAscii: 'Calibri',
          },
          null,
          2,
        ),
      },
    ],
  },

  {
    id: 'pdf',
    logicalPath: 'skills/document/pdf/SKILL.md',
    sourceKind: 'builtin',
    skillMarkdown: `---
name: "PDF 文档处理与转换规范 (PDF)"
description: "PDF 创建、文本提取、合并、拆分、页面旋转与删除、表单填写，以及将 Word/PPT/Excel 转换为排版一致的 PDF。"
version: "1.0.0"
license: "MIT"
author: "Xiaoman Team"
category: "format"
logical_path: "skills/document/pdf/SKILL.md"
formats: ["pdf"]
permissions: ["read", "write", "external"]
scenarios: ["创建或导出 PDF", "合并或拆分多个 PDF", "旋转或删除 PDF 页面", "Word/PPT/Excel 转 PDF", "提取 PDF 正文"]
triggers: ["pdf", "转pdf", "转成pdf", "导出pdf", "合并pdf", "拆分pdf"]
tags: ["pdf", "conversion", "gotenberg", "acroform"]
---

# PDF 处理与高保真转换指南

## 一、典型任务路由
1. **Office 文档转 PDF**（推荐用于复杂排版报告或幻灯片导出）：
   - 若已有 DOCX / PPTX / XLSX 的 \`artifactId\`，直接调用 \`artifact.convert\`（\`targetFormat: "pdf"\`）。系统优先调度独立 Gotenberg / LibreOffice 转换服务，确保分页、表格与中文字体一致。
2. **直接创建 PDF**：
   - 调用 \`artifact.create\`（\`format: "pdf"\`），提供结构化标题、段落、表格、页眉页脚或表单域定义；引擎内置中日韩 CIDFont（UTF-16BE）双编码，确保中文在各类 PDF 阅读器中正常显示与提取。
3. **已有 PDF 编辑操作**：
   - 调用 \`artifact.edit\`，通过 \`operation\` 执行 \`merge\`（合并多份 PDF）、\`split\`（按页码区间拆分）、\`rotate\`（旋转指定页 90/180/270 度）、\`deletePages\`（删除指定页）、\`insertImage\`（插入印章/配图）或 \`fillForm\`（填写 AcroForm 表单字段）。
4. **PDF 读取与校验**：
   - 调用 \`artifact.read\` 提取分页文本、页数与页面尺寸；调用 \`artifact.validate\` 检查损坏、空白页、页面越界与文本可提取性。详见 \`references/pdf-layout-checklist.md\`。`,
    resources: [
      {
        path: 'references/pdf-layout-checklist.md',
        mimeType: 'text/markdown',
        content: `# PDF 质量检查标准
- PDF Header 必须为 \`%PDF-1.x\` 且尾部包含合法 \`xref\` / \`%%EOF\`
- 页面尺寸一致（A4 为 595.28 × 841.89 pt；16:9 幻灯片版为 960 × 540 pt）
- 中英文文本流可通过 \`artifact.read\` 正常提取，无空页或越界截断`,
      },
    ],
  },

  {
    id: 'pptx',
    logicalPath: 'skills/document/pptx/SKILL.md',
    sourceKind: 'builtin',
    skillMarkdown: `---
name: "专业演示文稿设计规范 (PPTX)"
description: "设计并生成符合商业与学术视觉规范的 PPT (.pptx)：支持统一主题母版、多版式混排、原生图表、表格、流程图、时间轴、架构图与演讲备注。"
version: "1.0.0"
license: "MIT"
author: "Xiaoman Team"
category: "format"
logical_path: "skills/document/pptx/SKILL.md"
formats: ["pptx"]
permissions: ["read", "write"]
scenarios: ["制作商业路演 PPT", "生成汇报演示文稿", "将资料转化为多页幻灯片与图表"]
triggers: ["ppt", "pptx", "幻灯片", "演示文稿", "路演", "课件"]
tags: ["pptx", "presentation", "design", "charts"]
---

# PPTX 专业视觉与版式设计规范

## 一、核心设计铁律（严禁文字平均堆砌）
1. **一页一核心观点（One Slide, One Message）**：每页标题应为凝练的结论句（≤ 24 字），禁止整段长文硬塞进单页文本框。
2. **版式多样化节奏**：一套 8–12 页的专业 PPT 必须交替组合多种版式（\`cover\` 封面 → \`agenda\` 目录/执行摘要 → \`metrics\` 核心 KPI 卡片 → \`two-column\` 双栏对比 → \`chart\` 数据图表+洞察 → \`architecture\` / \`flowchart\` 架构或流程图 → \`timeline\` 路线图 → \`table\` 结构化矩阵 → \`closing\` 总结展望），绝不能每页都是单调的项目符号列表！
3. **严格的边界与防重叠预算（16:9 宽屏 \`13.333" × 7.5"\`）**：
   - 安全边距：左右 ≥ \`0.6"\`，顶部标题区 \`0.4"–1.35"\`，底部页脚区 \`7.05"–7.4"\`，正文内容区严格落在 \`y: 1.45"–6.85"\`。
   - 单页要点控制在 3–5 条，每条 ≤ 38 字；字号层级清晰（封面主标题 32–36pt、内页标题 22–24pt、正文 13–15pt、图注 10–11pt）。
   - 图表页必须采用「左图右结论」或「上图下洞察」分区布局，严禁图表与文字框坐标重叠；图片必须保持原始宽高比（\`contain\` 等比缩放）。
4. **演讲者备注**：重要幻灯片应在 \`notes\` 字段补充口头讲述要点与数据口径说明。
5. 更多版式栅格规范可按需读取 \`references/slide-design-system.md\`。`,
    resources: [
      {
        path: 'references/slide-design-system.md',
        mimeType: 'text/markdown',
        content: `# 16:9 幻灯片栅格与配色系统
- 画布尺寸：13.333 in × 7.5 in（12192000 × 6858000 EMU）
- 内置主题：
  - \`executive-navy\`：深海蓝 \`#0F2942\` + 科技青 \`#1D70B8\` + 浅灰底 \`#F8FAFC\`（适合商业路演/战略汇报）
  - \`tech-slate\`：石墨黑 \`#111827\` + 靛蓝 \`#4F46E5\`（适合 AI/科技产品发布）
  - \`growth-emerald\`：墨绿 \`#064E3B\` + 翡翠绿 \`#10B981\`（适合财务增长/ESG 报告）
  - \`academic-ivory\`：学院蓝 \`#1E3A5F\` + 暖白底 \`#FCFBF9\`（适合学术答辩/课程汇报）`,
      },
    ],
  },

  {
    id: 'xlsx',
    logicalPath: 'skills/document/xlsx/SKILL.md',
    sourceKind: 'builtin',
    skillMarkdown: `---
name: "Excel 数据建模与看板规范 (XLSX)"
description: "创建与分析多 Sheet Excel (.xlsx) 工作簿：支持财务预算、经营分析、项目管理、成绩统计、动态公式、条件格式、数据验证、冻结窗格与原生图表。"
version: "1.0.0"
license: "MIT"
author: "Xiaoman Team"
category: "format"
logical_path: "skills/document/xlsx/SKILL.md"
formats: ["xlsx"]
permissions: ["read", "write"]
scenarios: ["制作财务预算与经营分析表", "创建多 Sheet 数据报表与图表", "读取和编辑 Excel 表格"]
triggers: ["excel", "xlsx", "电子表格", "工作簿", "预算表", "数据分析表", "成绩统计", "数据看板"]
tags: ["xlsx", "excel", "spreadsheet", "financial-model"]
---

# Excel (XLSX) 专业建模与制表规范

## 一、多工作表分层架构
专业分析工作簿应至少拆分为清晰的多个 Sheet（如 \`经营总览看板\`、\`明细数据\`、\`预算与测算模型\`）：
1. **禁止硬编码汇总值**：合计、均值、环比增长率、毛利率、占比等派生指标**必须写入真实 Excel 公式**（如 \`=SUM(B4:B15)\`、\`=AVERAGE(C4:C15)\`、\`=IF(B4=0,0,(C4-B4)/B4)\`），不得手算死数字填入汇总行！
2. **格式与可读性**：
   - 货币列使用 \`¥#,##0.00\` 或 \`#,##0\`，百分比列使用 \`0.0%\`，日期列使用 \`yyyy-mm-dd\`。
   - 默认冻结表头首行（\`freezePane: { row: 1, col: 0 }\` 或标题块下首行），开启自动筛选（\`autoFilter: true\`）与自适应中英文列宽。
   - 为核心异常/达标指标配置条件格式（\`conditionalFormatting\`）及输入列数据验证（\`dataValidations\`）。
3. **图表联动**：经营看板与数据分析表应配置原生图表（\`charts\`：柱状图 \`bar\` / 折线图 \`line\` / 饼图 \`pie\`），绑定工作表真实数据区间。
4. **公式校验**：生成后由 \`ArtifactValidator\` 检查公式引用范围合法性、预求值缓存值与 \`#DIV/0!\` / \`#REF!\` / \`#NAME?\` 错误。详见 \`references/spreadsheet-modeling-guide.md\`。`,
    resources: [
      {
        path: 'references/spreadsheet-modeling-guide.md',
        mimeType: 'text/markdown',
        content: `# Excel 财务与经营建模速查
- 公式写法统一不带前导空格，可写 \`=SUM(C2:C13)\` 或 \`SUM(C2:C13)\`（Provider 自动规范化）
- 跨表引用语法：\`'明细数据'!C14\`
- 常用函数：\`SUM\`、\`AVERAGE\`、\`MIN\`、\`MAX\`、\`COUNT\`、\`ROUND\`、\`IF\`
- 所有含公式工作簿均自动标记 \`fullCalcOnLoad="1"\` 并写入确定性预计算缓存值`,
      },
    ],
  },

  {
    id: 'academic-writer',
    logicalPath: 'skills/academic-writer/SKILL.md',
    sourceKind: 'builtin',
    skillMarkdown: `---
name: "学术报告与课程论文写作规范"
description: "学术写作与课程报告方法论：规范摘要、引言、文献/理论综述、研究方法、实验或案例分析、结论展望与参考文献结构。"
version: "1.0.0"
license: "MIT"
author: "Xiaoman Team"
category: "domain"
logical_path: "skills/academic-writer/SKILL.md"
permissions: ["read"]
scenarios: ["撰写大学课程报告", "组织学术论文与文献综述", "课程设计说明书与学术答辩材料"]
triggers: ["课程报告", "学术", "论文", "文献综述", "开题报告", "实验报告", "毕业设计"]
tags: ["academic", "course-report", "writing"]
---

# 学术写作与课程报告组织方法论

## 一、内容结构规范
1. **标准章节脉络**：
   - **摘要与关键词**：150–300 字概括研究背景、核心方法、关键发现与结论，附 3–5 个关键词。
   - **一、引言 / 研究背景与意义**：界定问题边界、现实背景与研究目标。
   - **二、相关理论与技术综述**：梳理核心概念、主流方法对比（推荐使用结构化对比表格呈现）。
   - **三、核心方法 / 系统设计与案例分析**：详述推导逻辑、架构层次、实证数据或典型案例，论据需具体扎实，避免空泛套话。
   - **四、讨论、局限性与未来展望**：客观评估方法优缺点与演进方向。
   - **五、结论与参考文献格式说明**：总结核心贡献；**严禁编造虚假的 DOI、页码或不存在的论文引用**，若无外部检索文献应标注通用权威教材/标准方向而非伪造具体引文。
2. **字数与深度控制**：若用户指定字数（如「2000 字的课程报告」），必须保证各章节论述充实、分段合理、包含对比分析表格，实打实达到目标篇幅量级，不得用简短提纲敷衍。
3. **与格式工具解耦**：本技能仅指导学术内容组织；文件落盘请配合 \`docx\` / \`pptx\` / \`pdf\` 格式规范调用 \`artifact.create\`。`,
  },

  {
    id: 'business-analyst',
    logicalPath: 'skills/business-analyst/SKILL.md',
    sourceKind: 'builtin',
    skillMarkdown: `---
name: "商业分析与战略咨询规范"
description: "商业计划书、创业路演、财务与经营数据分析方法论：涵盖执行摘要、市场规模、竞争格局、商业模式、单元经济模型与财务预测。"
version: "1.0.0"
license: "MIT"
author: "Xiaoman Team"
category: "domain"
logical_path: "skills/business-analyst/SKILL.md"
permissions: ["read"]
scenarios: ["制作商业计划书 (BP)", "设计创业路演 PPT", "月度/季度经营与财务数据分析", "商业资料提炼与多格式报告生成"]
triggers: ["商业计划书", "商业路演", "创业路演", "商业分析", "财务数据", "经营数据", "财务预算", "竞品分析", "市场分析", "商业资料"]
tags: ["business", "finance", "strategy", "pitch-deck"]
---

# 商业分析与战略汇报方法论

## 一、金字塔原理与结论先行
- 所有商业文档遵循 **SCQA 与金字塔原理**：先给出可执行的核心判断（Executive Summary），再用定量指标、对比矩阵和趋势图表支撑。
- 若用户提供了上传资料，必须先完整读取资料中的营收、成本、用户增长、转化率等原始数据，保持多份输出文件（Word/PPT/Excel/PDF）之间的**核心口径与数字 100% 一致**。

## 二、不同交付载体的专业侧重
1. **商业计划书 / 商业分析报告（配合 \`docx\`）**：
   - 覆盖执行摘要、行业痛点与市场空间（TAM/SAM/SOM）、产品与技术壁垒、竞争格局对比表、商业化路径与盈利模式、财务测算表、风险对策与里程碑。
2. **创业路演 / 战略汇报幻灯片（配合 \`pptx\`）**：
   - 典型 10 页路演黄金结构：① 封面定位 → ② 核心痛点与机会 → ③ 产品/解决方案 → ④ 核心技术与产品架构图 → ⑤ 市场规模与增长驱动 → ⑥ 商业模式与单元经济指标（KPI 卡片）→ ⑦ 竞争壁垒对比表 → ⑧ 运营进展与财务增长图表 → ⑨ 发展路线图（时间轴）→ ⑩ 融资规划与团队愿景。
3. **财务与经营数据分析模型（配合 \`xlsx\`）**：
   - 构建「核心指标看板 + 月度经营明细 + 预算/敏感性测算」多 Sheet 结构，使用公式自动计算营收合计、毛利、毛利率、净利率、环比增速与预算达成率，并配柱状/折线趋势图。`,
  },

  {
    id: 'research-assistant',
    logicalPath: 'skills/research-assistant/SKILL.md',
    sourceKind: 'builtin',
    skillMarkdown: `---
name: "深度研究与资料综合分析规范"
description: "多源资料整理、行业/技术调研报告与事实核查方法论：支持信息抽取、证据交叉印证、结构化归纳与可执行建议。"
version: "1.0.0"
license: "MIT"
author: "Xiaoman Team"
category: "domain"
logical_path: "skills/research-assistant/SKILL.md"
permissions: ["read"]
scenarios: ["撰写行业或技术研究报告", "综合多份资料提炼结构化洞察", "调研纪要与对比评估报告"]
triggers: ["研究报告", "调研报告", "行业研究", "技术调研", "资料整理", "深度调研"]
tags: ["research", "synthesis", "report"]
---

# 深度研究与证据综合方法论

1. **事实与推断分离**：明确区分「已知资料/工具查证的客观事实」与「基于事实的分析推论」，严禁编造未经核实的统计数字或外部来源。
2. **标准研究报告框架**：
   - 核心发现摘要（Key Takeaways，3–5 条高信息密度结论）
   - 研究背景、范围与评估维度
   - 现状梳理与多维对比分析（必须包含至少一张结构化对比表）
   - 关键趋势、瓶颈与深层归因
   - 分阶段行动建议与风险提示
3. **多源检索联动**：如用户要求包含最新公开动态且当前环境开启了联网检索（\`search.web\` / \`web.fetch_page\`），先检索核实关键事实，再结合对应格式技能生成正式交付文件。`,
  },
] as const
