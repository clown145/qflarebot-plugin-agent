# 小满 Artifact Engine V1.0 + Skills Engine V1.0 API 与工具参考文档

## 1. Agent ToolRegistry 工具集参考

所有工具均遵循 `ToolDefinition` 标准契约，自动纳入权限策略校验、超时控制（`timeoutMs`）与可选的 `{tool_audit}` D1 审计记录。所有文件读写删操作均在服务端强制绑定当前说话人的真实平台 `actorId`（`user_id`），模型无法通过参数越权访问他人文件。

### 1.1 Artifact 文件工具集 (`artifact.*`)

| 工具名 | 超时 | 副作用 | 核心入参 Schema | 返回结果摘要 |
| --- | --- | --- | --- | --- |
| `artifact.create` | `12000ms` | `workspace_write` | `{ format: "docx"\|"pdf"\|"pptx"\|"xlsx", filename?: string, spec: object, deliver?: boolean, caption?: string }` | `{ artifactId, filename, format, version: 1, fileSize, checksum, expiresAt, validation, repaired, metrics, willDeliverToQQ }` |
| `artifact.read` | `10000ms` | `none` | `{ artifactId?: string, version?: number, attachmentIndex?: number, maxChars?: number }` | `{ source, format, textLength, truncated, text, pageCount?, sections?, tables?, slides?, sheets?, formFields? }` |
| `artifact.edit` | `12000ms` | `workspace_write` | `{ artifactId: string, edit: object, changeSummary?: string, deliver?: boolean }` | 生成不可变新版本 `v+1`（保持初始 7 天 `expiresAt` 不变），返回新版本元数据与质检评分 |
| `artifact.convert` | `15000ms` | `workspace_write` | `{ artifactId: string, targetFormat?: "pdf", targetFilename?: string, deliver?: boolean }` | `{ sourceArtifactId, artifactId, filename, format: "pdf", convertedVia, validation, metrics }` |
| `artifact.validate` | `10000ms` | `none` | `{ artifactId: string }` | `{ artifactId, valid, score, issues, stats, checkedAt }`（含 Word/PPT 转 PDF 渲染核验统计） |
| `artifact.preview` | `10000ms` | `none` | `{ artifactId: string, maxPages?: number }` | `{ artifactId, format, totalItems, renderedVia, pages: [{ pageNumber, title?, summary, widthPt?, heightPt?, hasRenderedSnapshot, previewR2Key? }] }` |
| `artifact.list` | `6000ms` | `none` | `{ format?: string, currentConversationOnly?: boolean, limit?: number }` | `{ count, artifacts: [{ artifactId, filename, format, currentVersion, fileSize, createdAt, expiresAt }] }` |
| `artifact.get` | `6000ms` | `none` | `{ artifactId?: string, jobId?: string }` | 查询文件完整元数据 + `versions` 历史链，或查询指定 `jobId` 的耗时指标与错误诊断 |
| `artifact.export` | `10000ms` | `none` | `{ artifactId: string, version?: number, caption?: string }` | 核验权限后将指定文件（可指定历史版本号）排队通过 `ArtifactDelivery` 发送到 QQ |
| `artifact.delete` | `10000ms` | `workspace_write` | `{ artifactId: string }` | 验证归属权后标记删除并物理清除全部历史版本的 R2 对象 |

### 1.2 四大格式 `artifact.create` 核心 `spec` 结构

1. **Word (`format: "docx"`)**：
   - `title` (string), `subtitle?`, `author?`, `pageSize?` (`"A4" | "Letter"`), `marginsMm?`, `lineSpacing?`, `fontEastAsia?` (默认 `"微软雅黑"`), `fontAscii?` (默认 `"Calibri"`), `includeToc?` (boolean), `headerText?`, `footerText?`, `showPageNumbers?` (boolean), `templateVariables?` (`Record<string, string>`), `blocks`: `DocxBlockSpec[]`（`heading` / `paragraph` / `bulletList` / `numberedList` / `table` / `image` / `callout` / `pageBreak`；亦兼容 `sections` 或 `markdown` 自动归一化）。
2. **PDF (`format: "pdf"`)**：
   - `title` (string), `subtitle?`, `author?`, `pageSize?` (`"A4" | "Letter" | "Slide16x9"`), `headerText?`, `footerText?`, `showPageNumbers?`, `blocks?`: `DocxBlockSpec[]`, `formFields?`: `PdfFormFieldSpec[]`。
   - `artifact.edit` 支持 `operation`: `"merge"`（传 `mergeArtifactIds: string[]`）| `"split"` | `"rotate"` | `"deletePages"` | `"insertImage"` | `"fillForm"` | `"appendBlocks"`。
3. **PPT (`format: "pptx"`)**：
   - `title` (string), `subtitle?`, `author?`, `aspectRatio?` (`"16:9" | "4:3"`), `theme?` (`"executive-navy" | "tech-slate" | "growth-emerald" | "academic-ivory" | "warm-coral"`), `masterBrandText?`, `slides`: `PptxSlideSpec[]`（支持 `cover`、`agenda`、`section`、`bullets`、`two-column`、`metrics`、`table`、`chart`、`flowchart`、`timeline`、`architecture`、`image-text`、`closing` 13 种版式及 `notes` 演讲备注）。
4. **Excel (`format: "xlsx"`)**：
   - `title?`, `author?`, `preset?` (`"financial-budget" | "financial-model" | "data-analysis" | "project-management" | "course-grades" | "operations-dashboard"`), `sheets`: `XlsxSheetSpec[]`（支持 `headers`、`rows` 含 `{ value, formula, numFmt, bold, fillHex }`、`merges`、`freezePane`、`autoFilter`、`sortBy`、`conditionalFormatting`、`dataValidations`、`charts`、`images`）。

---

### 1.3 Skills 技能工具集 (`skills.*`)

| 工具名 | 超时 | 核心入参 Schema | 功能说明 |
| --- | --- | --- | --- |
| `skills.list` | `5000ms` | `{ category?: "format"\|"domain"\|"orchestrator"\|"general" }` | 返回当前身份与人格白名单下可见的 Layer 1 技能 Metadata 清单 |
| `skills.search` | `5000ms` | `{ query: string, limit?: number }` | 按自然语言意图、场景或格式检索匹配技能 |
| `skills.get` | `6000ms` | `{ id: string, resource?: string, execute_script?: boolean, variables?: object }` | 不传 `resource` 时读取 Layer 2 `SKILL.md` 正文；传 `resource` 时按需读取 Layer 3 参考资料或在沙箱中执行声明式脚本 |
| `skills.activate` | `6000ms` | `{ ids: string[] }` | 在多步任务中途动态激活 1–5 个协同技能并返回其工作准则 |
| `skills.deactivate` | `4000ms` | `{ ids?: string[], all?: boolean }` | 取消当前任务中已激活的技能 |

---

## 2. 管理面板 HTTP API（兼容增强）

在复用原有管理页路由（`src/routes/skills-routes.ts`）的基础上无缝增强：
- `GET /api/skills`：返回全部内置 Agent Skills 与管理员自定义 D1 技能列表（含 `builtin` 标识、`category`、`formats`、`permissions` 与 `hasResources`）；
- `GET /api/skills/:id`：读取单个内置或自定义技能的完整 `SKILL.md` 原文与附属资源描述；
- `PUT /api/skills/:id` / `DELETE /api/skills/:id`：创建、覆盖或删除自定义技能（完整保留原有表单格式兼容）。

---

## 3. 独立 Artifact Worker HTTP API (`services/artifact-worker/`)

所有接口在配置了 `ARTIFACT_WORKER_API_KEY` 时均要求请求头 `Authorization: Bearer <token>`：

1. `GET /healthz`
   - 返回：`200 OK` `{ "ok": true, "service": "xiaoman-artifact-worker", "gotenbergUrl": "..." }`
2. `POST /v1/convert`（`multipart/form-data`）
   - 字段：`file`（二进制文件）、`sourceFormat`（`docx` | `pptx` | `xlsx` | `html`）、`targetFormat`（`pdf`）
   - 返回：`200 OK` `application/pdf` 二进制流
3. `POST /v1/render-preview`（`multipart/form-data`）
   - 字段：`file`（二进制文件）、`format`（`docx` | `pdf` | `pptx` | `xlsx`）、`maxPages`（默认 `5`）
   - 返回：`200 OK` `application/json` `{ "totalPages": 10, "pdfBase64": "...", "pages": [{ "pageNumber": 1, "imageBase64": "..." }] }`
