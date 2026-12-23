# 小满 Artifact Engine V1.0 — Provider 开发指南

## 1. 统一接口契约 (`ArtifactProvider`)

所有文件格式 Provider 位于 `src/artifacts/providers/`，必须实现 `src/artifacts/types.ts` 中的泛型强类型接口（禁止使用 `any`）：

```ts
export interface ArtifactProvider<F extends ArtifactFormat = ArtifactFormat> {
  readonly format: F

  create(input: ArtifactCreateInput<F>): Promise<ArtifactResult>
  read(input: ArtifactReadInput): Promise<ArtifactReadResult>
  edit(input: ArtifactEditInput<F>): Promise<ArtifactResult>
  validate(input: ArtifactValidateInput): Promise<ValidationResult>
  preview(input: ArtifactPreviewInput): Promise<PreviewResult>
  repair?(input: ArtifactRepairInput): Promise<Uint8Array | null>
}
```

职责切分原则：
- **Provider 只负责纯内存字节级文档工程**（创建、解析、修改、结构校验、单页预览摘要与确定性修复）；
- **R2 存储、D1 元数据事务、版本递增、跨格式转 PDF、7 天过期生命周期与 QQ 发送** 全部由 `ArtifactService`、`ArtifactConverter` 与 `ArtifactDelivery` 统一调度，Provider 内严禁直接读写数据库或发起网络发送。

---

## 2. Cloudflare Workers 运行时约束

QFlareBot 插件构建器（`qqbot-plugin build`）强制以 `esbuild` `platform: 'browser'` 打包为单文件 Worker 模块，禁止任何未内联的裸包或 Node 原生模块（`fs`、`path`、`stream`、`canvas`、`zlib`）。

因此在编写或扩展 Provider 时必须遵守：
1. 使用 `src/artifacts/zip.ts`（基于 Web 标准 `CompressionStream('deflate-raw')` 与 `DecompressionStream`）打包和读取 OOXML（`.docx` / `.pptx` / `.xlsx`）压缩包；
2. 使用 `src/artifacts/binary.ts` 中的 `escapeXml`、`unescapeXml`、`parseImageHeader`（直接解析 PNG IHDR / JPEG SOF 帧像素尺寸）、`fitAspectRatio`、`computeSha256Hex`；
3. 解压任意外部传入字节时，必须保留 `readZipArchive` 默认开启的防 ZIP Bomb 限制（单包条目上限、解压总字节上限与压缩比阈值）及 `inspectOoxmlEntriesSecurity` 安全扫描（拦截 `<!DOCTYPE` / `<!ENTITY`、`vbaProject.bin` 及外部模板注入）。

---

## 3. 四大内置 Provider 核心技术要点

### 3.1 `DocxProvider` (`src/artifacts/providers/docx-provider.ts`)
- **中英双槽字体兼容**：所有样式与段落 Run 显式配置 `<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑" w:cs="Calibri"/>`，解决跨平台打开中文变方框或字距错乱问题；
- **版面防溢出**：根据纸张尺寸（默认 A4 `11906 × 16838 dxa`）与页边距自动计算可用版心宽度，表格列宽总和严格归一化至版心宽度，插图按 `parseImageHeader` + `fitAspectRatio` 等比缩放至版心以内；
- **跨碎片化 Run 模板填充**：`edit({ replacePlaceholders })` 支持将 Word 拆散在多个 `<w:r><w:t>` 中的 `{{variable}}` 合并匹配替换；
- **自动修复**：`repair()` 支持自动裁切超宽表格列宽、补齐缺失的东亚字体声明与清理尾部空段落造成的空白页。

### 3.2 `PdfProvider` (`src/artifacts/providers/pdf-provider.ts`)
- **原生双字体引擎**：同时挂载西文 Type1 `/Helvetica` 与中文 CIDFontType0 `/STSong-Light`（`/UniGB-UCS2-H` UTF-16BE 编码），完美支持中英文混排自动折行、自动分页、表格、PNG/JPEG 图片 XObject 嵌入与 AcroForm 表单域；
- **流式读取与全套页面操作**：内置 FlateDecode 内容流解压与 `Tj`/`TJ` 文本解码（含 UTF-16BE 十六进制串还原），`edit()` 原生支持 PDF `merge`、`split`、`rotate`、`deletePages`、`insertImage`、`fillForm` 与 `appendBlocks`。

### 3.3 `PptxProvider` (`src/artifacts/providers/pptx-provider.ts`)
- **专业设计主题与母版**：内置 5 套经过对比度校验的配色主题（`executive-navy`、`tech-slate`、`growth-emerald`、`academic-ivory`、`warm-coral`）与 13 种结构化版式（`cover`、`agenda`、`section`、`bullets`、`two-column`、`metrics`、`table`、`chart`、`flowchart`、`timeline`、`architecture`、`image-text`、`closing`）；
- **杜绝溢出与重叠**：
  - 写入前按中英文字符宽度与字号估算文本框行数容量，超出单页高度预算的要点自动拆分为 `（续）` 幻灯片，并支持字号阶梯微调；
  - `validate()` 提取每页所有形状的英寸包围盒（AABB），执行边界越界检查（`x + w <= slideW`, `y + h <= slideH`）与元素两两碰撞重叠检查；
  - `repair()` 对轻微越界或重叠形状自动执行坐标钳制与高度收缩重排。

### 3.4 `XlsxProvider` (`src/artifacts/providers/xlsx-provider.ts`)
- **公式写入与确定性求值双轨机制**：
  - 明确区分「写入公式表达式 `<f>`」与「缓存计算结果 `<v>`」：内置确定性求值引擎支持四则运算、跨 Sheet 引用（`Sheet1!B5`）及高频函数（`SUM`、`AVERAGE`、`MIN`、`MAX`、`COUNT`、`COUNTA`、`ROUND`、`IF`、`ABS`），在生成时预先算出 `<v>` 值以便预览与无 Excel 环境直读；
  - 同时在 `workbook.xml` 写入 `<calcPr fullCalcOnLoad="1"/>`，确保桌面 Excel / WPS 打开时对全量复杂函数执行完整重算；
- **企业级分析特性**：支持多 Sheet、数字格式（货币/千分位/百分比）、合并单元格、条件格式、下拉数据验证、首行冻结窗格、自动筛选、明细预排序、原生 DrawingML 图表（柱状/条形/折线/饼图）与 6 套财务/经营预设模型。

---

## 4. 新增自定义 Provider 步骤

1. 在 `src/artifacts/types.ts` 的 `ARTIFACT_FORMATS`、`ArtifactCreateSpecByFormat` 与 `ArtifactEditSpecByFormat` 中补充新格式类型；
2. 在 `src/artifacts/providers/` 下新建 `<format>-provider.ts` 并实现 `ArtifactProvider<NewFormat>`；
3. 在 `src/artifacts/providers/index.ts` 的 `createDefaultArtifactRegistry()` 中调用 `registry.register(new NewProvider())`；
4. 在 `src/artifacts/security.ts` 的 `inspectUploadedFileSecurity` 中补充新格式的扩展名、MIME 与文件头魔数三合一规则；
5. 在 `src/artifacts/providers/providers.test.ts` 中编写创建、重读、编辑、质检与自动修复闭环单测。
