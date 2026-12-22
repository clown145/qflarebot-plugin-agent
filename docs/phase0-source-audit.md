# Phase 0：源码审计与架构兼容性分析报告

> 审计分支：`feat/xiaoman-harness`  
> 审计范围：`D:\QFlareBot`（宿主框架 v0.9.2）、`D:\qflarebot-plugin-agent`（小满 Agent 插件 v0.2.8，基线 49 个测试文件 / 930 项测试全绿）、`D:\qflarebot-plugin-llm`（LLM 接口插件 v0.3.2）

---

## 一、真实仓库与目录结构审计

### 1.1 宿主仓库 `D:\QFlareBot`
- `packages/sdk`：插件唯一允许打包导入的契约层（`definePlugin`、`PluginContext`、`ScopedDB`/`PluginDB`、`ScopedR2`、`ScopedKV`、`BotApi`、`Session`、`API_VERSION = 7`）。
- `packages/api`（`src/client.ts`、`src/types.ts`）：QQ 官方开放平台 OpenAPI 客户端（默认域名 `https://api.bot.qq.com`）。
- `packages/runtime`（`src/context.ts`、`src/scoped.ts`、`src/sqlScope.ts`、`src/dryRunHarness.ts`）：运行时隔离包装器（D1 表名前缀 `p_agent_`、R2 键前缀 `p/agent/`、KV 键前缀 `p:agent:`）与调试干跑拦截器。
- `packages/plugin-cli`（`src/build.ts`、`src/manifest.ts`）：插件构建与清单校验器。
- `apps/seed`（`wrangler.jsonc`、`scripts/plugin-build.mjs`、`scripts/deploy-policy.mjs`）：Cloudflare Workers 宿主入口与自部署流水线，已声明 `KV`、`DB`（D1）、`R2`、`IMAGES`、`BROWSER`、`AI`、`EMAIL` 绑定与每分钟 Cron Trigger。

### 1.2 Agent 插件仓库 `D:\qflarebot-plugin-agent`
- **Agent Runtime**：
  - `src/index.ts`：插件定义入口、10 个命令（`/ask`、`/reset`、`/stop`、`/new`、`/stats`、`/help`、`/schedule`、`/persona`、`/status`、`/skill`）、3 类聊天事件监听、每分钟 `tick` Cron 与 `makeApiReply` 回复通道。
  - `src/agent/run.ts`：`executeRun` / `runLoopOnce` / `buildRegistry` / `hasR2`，负责双段式调度（事件内联 18s 软预算 / 24s 截止 + Cron 55s 异步恢复）、出站富媒体投递游标与统计。
  - `src/agent/loop.ts`：`runAgentLoop` 核心推理-工具循环，支持 `LoopCheckpoint` 持久化、单次模型调用级重试、上下文 token 截断压缩、写副作用工具中断防重放（`inFlight` 保护）。
  - `src/agent/context.ts`：`buildMessages` 上下文装配，严格保证 `messages[0]`（唯一 `system` 消息）与历史回放跨轮逐字稳定以命中 Prompt Prefix Cache；动态块（`<system_reminder>`、`<long_term_memory>`、`<rag_context>`、`<active_skill>`）仅注入本轮 `user` 消息前缀。
  - `src/do/agent-object.ts` & `src/do/large-value.ts`：Durable Object 会话并发租约、历史存储与 16KB 自动分片读写。
- **Memory Engine（`src/memory/`）**：10 张 D1 表 + 语义/BM25/CJK 混合检索 + 作用域隐私隔离 + 4 个 `memory.*` 工具（已完成，严禁重写）。
- **MCP Gateway（`src/mcp/`）**：4 张 D1 表 + 原生 Streamable HTTP 传输 + SSRF 逐跳校验 + 幂等账本（已完成，严禁重写）。
- **ToolRegistry & Permissions（`src/tools/`、`src/permissions/`）**：`createToolRegistry`、`toToolCatalog`、Lv.0–Lv.5 角色+场景权限判定、超时 `Promise.race` 与可选 `{tool_audit}`。
- **Skills 现状（`src/skills/`、`src/routes/skills-routes.ts`、`src/page/view-skills.ts`）**：
  - 已有 `{skills}` 单表（`id, name, description, body, updated_at`）、轻量标量 frontmatter 解析、显式 `/skill <id> <任务>` 单技能激活，以及管理面板 `/api/skills` CRUD 与前端编辑器。

---

## 二、现有能力 vs 缺失能力对照与架构限制定位

### 2.1 打包器与 Cloudflare Workers 运行时硬约束
- **具体位置**：`D:\QFlareBot\packages\plugin-cli\src\build.ts:74-96` 与 `D:\QFlareBot\apps\seed\scripts\deploy-policy.mjs:208-263`。
- **限制原因**：
  1. `qqbot-plugin build` 固定以 `esbuild`（`platform: 'browser'`, `conditions: ['workerd', 'worker', 'browser']`, `external: ['cloudflare:*']`, `minify: false`）打包，并通过 `findBareImports()` 拦截**任何残留裸导入（含 `node:fs`、`node:stream`、`node:zlib`、`node:buffer`、`fs`、`path`、`canvas`）**。
  2. 当前 `dist/plugin.js` 未压缩体积已达 **711.4 KB**。若直接将 Node 重型文件库（`exceljs` ~2.8MB 且强依赖 Node `stream`/`fs`/`archiver`、`pdfjs-dist` ~2.8MB+ 强依赖 `DOMMatrix`/`canvas`、`docx` + `jszip` ~2.2MB、`pptxgenjs` ~1.2MB）硬塞入 Worker 插件包，不仅直接触发 `findBareImports` 构建报错，总体积还会突破 Cloudflare Workers 免费版 3MB 脚本上限与 10ms/128MB 资源边界；且 `pdf-lib` 默认标准字体不支持中文（WinAnsi 编码直接抛错），必须额外处理 CJK 字体或走独立渲染服务。
  3. `Gotenberg` 与 `LibreOffice` 属于容器级原生进程，绝不可能运行在 Worker isolate 内。
- **最小改造与分层部署方案**：
  - **Worker 层（`src/artifacts/`，100% WinterCG 纯净零 Node 依赖）**：基于运行时底层 C++ 原生支持的 `CompressionStream('deflate-raw' | 'deflate')` / `DecompressionStream` 构建高保真 OOXML（DOCX / PPTX / XLSX）ZIP+XML 引擎与 PDF 1.7 原生二进制引擎（支持 `STSong-Light` / `UniGB-UCS2-H` UTF-16BE 中文字体编码、跨页流式排版、合并/拆分/旋转/删页/图片嵌入/AcroForm 表单填写、Flate 内容流解压文本提取，以及 XLSX 确定性公式预求值 + `fullCalcOnLoad="1"`）。无需任何外部服务即可在 Worker 内毫秒级生成、读取、编辑、质检并修复真实可打开的四种文档。
  - **独立服务层（`services/artifact-worker/` + `Gotenberg`）**：提供独立 Docker Compose 微服务（封装 Gotenberg 8 + LibreOffice + CJK 字体 + Node `docx`/`pdf-lib`/`pdfjs-dist`/`pptxgenjs`/`exceljs`），Worker 通过 `ArtifactConverter` 与 `ArtifactPreview` HTTP 客户端按需调度 Office→PDF 精确转换、PDF 页面 PNG 视觉渲染质检及复杂公式重算。同时兼容宿主 `ctx.browser`（Cloudflare Browser Rendering）作为可选 HTML→PDF 边缘渲染通道。

### 2.2 Skills 现有实现限制与向后兼容方案
- **具体位置**：`src/skills/frontmatter.ts`、`src/skills/store.ts`、`src/skills/context.ts` 及对应单测 `src/skills/*.test.ts`。
- **限制原因**：
  1. 目前仅支持用户手工输入 `/skill <id> <任务>` 显式激活**单个**技能，Agent 无法根据自然语言需求自动选择或组合多个技能（如 `business-analyst` + `pptx`）。
  2. `frontmatter.ts` 仅解析单行标量，不支持 Agent Skills 规范中的列表/权限/适用场景/触发词与第三层资源（`references/`、`scripts/`、`assets/`）。
  3. 缺少内置文档与领域技能包（`document`、`docx`、`pdf`、`pptx`、`xlsx`、`academic-writer`、`business-analyst`、`research-assistant`）及五级权限控制（`Read` / `Execute` / `Write` / `External` / `Admin`）。
  4. **既有测试契约保护**：`src/skills/store.test.ts:57` 断言 `SKILLS_SCHEMA` 长度为 1，`store.test.ts:134-138` 断言 `listSkills(db)` 空表返回 `[]` 且键集合严格为 `['description', 'id', 'name']`。
- **最小改造方案**：
  - 完整保留 `frontmatter.ts`、`store.ts`、`context.ts` 的既有导出签名与单测语义；
  - 新增 `src/skills/types.ts`、`parser.ts`、`builtin.ts`、`registry.ts`、`loader.ts`、`selector.ts`、`permission.ts`、`tools.ts`，新增表 `{skill_meta}` 与 `{skill_resources}` 统一注册到 `src/store/schema.ts`；
  - `SkillRegistry` 融合内置技能包与 D1 `{skills}` 自定义技能（运维在现有管理面板 `/api/skills` 即可查看或覆盖内置技能，不重复建设页面）；
  - 实现三级渐进披露：**Layer 1**（每轮仅注入紧凑 Metadata 目录）、**Layer 2**（由 `SkillSelector` 自动识别最小充分技能集合或显式 `/skill` 激活，也可由模型调用 `skills.activate` 动态加载 `SKILL.md`）、**Layer 3**（仅在模型调用 `skills.get` 请求 `references/`、`scripts/`、`assets/` 时按需读取）。

### 2.3 入站用户上传文件读取链路限制
- **具体位置**：`src/index.ts:690-716`（`prepareInbound`）与 `src/agent/context.ts:481-487`（`buildUserContent`）。
- **限制原因**：
  - `prepareInbound` 仅下载 `type === 'image'` 的图片附件；对于用户上传的 `.docx` / `.pdf` / `.xlsx` / `.pptx` / `.txt` / `.md` / `.csv` 附件，`inbound.ts` 已将其提取进 `message.attachments`（含 `url`、`filename`、`contentType`、`source`），但 `context.ts:484` 写死了 `未解析文件内容`，且 `ToolExecutionContext` 未携带 `inboundAttachments`，导致模型无法安全读取用户刚上传的资料。
- **最小改造方案**：
  - 在 `ToolExecutionContext` 中透传当前消息的 `inboundAttachments`（仅含经过归一化的附件元数据）；
  - 在 `context.ts` 非图片附件注记中附带附件序号与文件名（提示模型可用 `artifact.read` 按 `attachmentIndex` 或 `artifactId` 读取解析）；
  - `artifact.read` 支持直接读取当前会话入站附件（复用 `validateFetchUrl` 逐跳 SSRF 防护、流式字节上限、MIME + 扩展名 + Magic Bytes 魔数三合一校验与 ZIP Bomb 防护），自动提取正文、章节、表格与图片摘要供后续多步骤生成使用。

### 2.4 D1 / R2 一致性与 QQ 文件交付链路审计
- **具体位置**：`D:\QFlareBot\packages\api\src\client.ts:227-262`、`src/index.ts:1129-1159`、`src/agent/run.ts:625-659`。
- **真实能力验证**：
  1. **QQ 官方接口已支持文件发送**：在 `group`（群聊）和 `c2c`（私聊）V2 场景下，`ctx.api.sendMessage` / `session.reply` 传入 `media: { type: 'file', base64, filename }` 时，框架自动先调 `POST /v2/{groups|users}/{id}/files`（`file_type: 4`, `srv_send_msg: false`, `file_data: base64`, `file_name: filename`）换取 `file_info`，再发送 `msg_type: 7` 文件消息，并自动递增被动回复 `msg_seq`。频道场景（`guild` / `guild_dm`）平台不支持 `/files` 上传。
  2. **R2 + D1 非原子性风险**：R2 与 D1 无跨服务分布式事务。
  3. **DO 检查点膨胀风险**：若工具直接把数 MB 的文件 `base64` 塞进 `ToolResult.artifacts`，`loop.ts` 每次 `persist()` 都会将大字符串切片写入 DO SQLite storage。
- **最小改造方案**：
  - **存储一致性**：`ArtifactService` 执行写操作时先在 `{artifact_jobs}` 登记 `running` 任务 → 写入 R2（键名按 `artifacts/{userId}/{artifactId}/v{version}/{safeFilename}` 严格隔离）→ `ctx.db.batch()` 原子提交 `{artifacts}` + `{artifact_versions}` + `{artifact_jobs}` 完成态；若 D1 提交失败立即 `r2.delete(r2Key)` 回滚孤儿对象，并在每分钟 Cron 中巡检清理超时失败任务与过期临时对象。
  - **零检查点膨胀的 QQ 交付（`ArtifactDelivery`）**：`OutboundMedia` 扩展轻量引用 `{ type: 'file', artifactId, version, filename, caption }`，DO 检查点仅保存几十字引用 ID；在 `run.ts` 出站投递阶段由 `ArtifactDelivery` 校验 `user_id` 权限、幂等投递账本 `{artifact_deliveries}`、文件过期状态与 QQ 大小上限（默认原始文件 ≤ 15 MB），实时从 R2 读取二进制转 Base64 调用 QQ 文件接口发送，并支持超时重试与频道场景优雅降级提示。

---

## 三、审计结论与阶段推进准入

1. 原有 `Memory Engine`、`MCP Gateway`、`Agent Loop`、`Durable Object` 调度与既有管理面板结构清晰、测试完备，**无需推倒重来**。
2. 所有扩展点（`SCHEMA_STATEMENTS`、`COLUMN_MIGRATIONS`、`buildRegistry`、`buildMessages`、`executeRun` 出站投递、`createPageRoutes`）均可通过**非破坏性增量模块**完成接入。
3. 立即按任务书进入 **Phase 1：Skills Engine V1.0** 开发与自动化测试验证。
