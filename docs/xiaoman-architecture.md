# 小满（Xiaoman）Artifact Engine V1.0 + Skills Engine V1.0 系统架构文档

## 1. 架构设计目标与核心原则

小满（Xiaoman）定位为运行在 QQ 生态与 Cloudflare Serverless 架构之上的**个人专业交付型 AI Agent**，使机器人从「纯文本对话回答」演进为「理解任务 → 自动调用专业技能 → 读取与生成多格式办公文档 → 渲染级质检修复 → 通过 QQ 交付正式成果」的完整闭环系统。

核心架构遵循五大工程红线：

1. **深度复用现有 Agent Runtime**：不另起炉灶重写 Agent Loop、Memory Engine、MCP Gateway 或 Durable Object 会话状态机，所有能力以标准 `RegisteredTool` 与 `ContextOptions` 接入现有 `src/agent/run.ts` 与 `src/agent/loop.ts`。
2. **Skills 与 Tools 严格解耦**：
   - **Skills Engine**（如 `academic-writer`、`business-analyst`、`pptx`）负责**方法论与版式规范**（如何组织商业报告、如何遵循金字塔原理、如何控制幻灯片信息密度）；
   - **Artifact Tools**（`artifact.create`、`artifact.convert` 等）与四大 **Provider** 负责**确定性文件工程执行**。
3. **重型渲染与 Worker 隔离**：Cloudflare Workers（V8 Isolate，`128 MB` 内存上限、零原生二进制支持）专注运行 Agent 编排、纯 WinterCG 标准文档构建/解析与任务状态管理；Gotenberg 8、LibreOffice 与 `pdftoppm` 作为独立容器服务部署于 `services/artifact-worker/`，通过受鉴权的 HTTP 接口通信。
4. **真实渲染级质量检查与受控修复**：建立独立 `ArtifactValidator`，不仅校验 ZIP/OOXML/PDF 二进制与语法结构，还对 Word 与 PPT 执行转 PDF 渲染级联校验（及可选 PNG 页面截图校验），并通过带硬上限的 `Validate → Repair → Validate` 闭环消除越界、溢出与重叠，绝不伪造通过结果。
5. **私有隔离与确定性生命周期**：
   - 所有文件操作强制绑定平台真实 `user_id`，绝不暴露公开 R2 URL；
   - **所有正式交付文件（DOCX / PDF / PPTX / XLSX）自文件创建时间（`created_at`）起统一保留 7 天**，到期自动进入过期清理流程（编辑生成新版本不重置初始 7 天保留期）；
   - **临时文件（`temp/`）及转换中间文件（`intermediate/`）统一保留 24 小时**。

---

## 2. 总体分层架构

```mermaid
flowchart TD
  QQUser["QQ 用户（群聊 @ / 私聊 / 上传资料）"] --> Runtime["QFlareBot 宿主与事件分发"]
  Runtime --> AgentRun["现有 Agent Runtime (src/agent/run.ts & loop.ts)"]

  subgraph SkillsLayer["Skills Engine V1.0 (src/skills/)"]
    SkillSelector["SkillSelector（最小充分多技能自动选择）"]
    SkillLoader["SkillLoader（三级渐进式披露 Metadata → SKILL.md → Resources）"]
    SkillRegistry["SkillRegistry（8 项内置技能 + D1 自定义技能 + 安全审查沙箱）"]
  end

  subgraph ArtifactLayer["Artifact Engine V1.0 (src/artifacts/)"]
    ArtTools["ToolRegistry: 10 项 artifact.* + 5 项 skills.*"]
    ArtService["ArtifactService（统一编排 / 版本控制 / 失败补偿回滚）"]
    Providers["四大 Provider: Docx / Pdf / Pptx / Xlsx"]
    Validator["ArtifactValidator（结构校验 + 转 PDF 渲染级联核验 + 受控自动修复）"]
    Converter["ArtifactConverter & ArtifactPreview"]
    Delivery["ArtifactDelivery（15MB 限制 / 幂等账本 / 超时重试 / Base64 直传）"]
  end

  subgraph StorageAndExternal["Cloudflare 存储与独立重型微服务"]
    D1["Cloudflare D1（元数据 / 版本链 / 任务指标 / 交付幂等账本）"]
    R2["Cloudflare R2（私有文件二进制 / 预览快照 / 24h 临时缓冲）"]
    ExtWorker["独立 Artifact Worker (Gotenberg 8 + LibreOffice + pdftoppm)"]
  end

  AgentRun --> SkillSelector
  SkillSelector --> SkillLoader --> SkillRegistry
  AgentRun --> ArtTools --> ArtService
  ArtService --> Providers
  ArtService --> Validator
  Validator --> Converter
  Converter --> ExtWorker
  ArtService --> D1
  ArtService --> R2
  AgentRun --> Delivery --> QQUser
```

---

## 3. 核心模块职责与源码目录映射

| 模块路径 | 核心类 / 函数 | 职责边界 |
| --- | --- | --- |
| `src/skills/types.ts` | `SkillDiscoveryMetadata`, `SkillDocument`, `SkillPermission` | 定义三级渐进披露结构与五级权限模型（`read` / `execute` / `write` / `external` / `admin`） |
| `src/skills/parser.ts` | `parseAgentSkillMarkdown`, `normalizeSkillResourcePath` | 兼容 Agent Skills 开放规范（YAML Frontmatter + Markdown + 资源路径防穿越清洗） |
| `src/skills/permission.ts` | `authorizeSkillPermission`, `auditSkillPackage`, `runSandboxedSkillScript` | 最小权限校验、外部技能包来源/许可证/高危 API 安全审查与声明式零特权脚本沙箱 |
| `src/skills/builtin.ts` | `BUILTIN_SKILL_PACKAGES` | 内置 `document`、`docx`、`pdf`、`pptx`、`xlsx`、`academic-writer`、`business-analyst`、`research-assistant` 八大技能与第三层参考规范 |
| `src/skills/registry.ts` | `SkillRegistry` | 融合内置技能与 D1 `{skills}` / `{skill_meta}` / `{skill_resources}`，零重复建设兼容现有管理页 |
| `src/skills/loader.ts` | `SkillLoader` | 严格实施 Layer 1（Metadata）、Layer 2（SKILL.md）、Layer 3（Resources）按需加载 |
| `src/skills/selector.ts` | `SkillSelector` | 毫秒级零额外 LLM 调用的多技能协同选择器，识别格式意图、转换上下文与领域框架 |
| `src/artifacts/types.ts` | `ArtifactProvider`, `ArtifactRecord`, 四大格式 `Spec` | 全模块零 `any` 强类型接口定义 |
| `src/artifacts/zip.ts` | `createZipArchive`, `readZipArchive` | 基于 Web 标准 `CompressionStream` / `DecompressionStream` 的流式 PKZIP 引擎（内置 ZIP Bomb 与 Zip Slip 防御） |
| `src/artifacts/providers/*` | `DocxProvider`, `PdfProvider`, `PptxProvider`, `XlsxProvider` | 四大办公文档格式的创建、读取、增量编辑、质检、确定性修复与结构化预览 |
| `src/artifacts/validator.ts` | `ArtifactValidator` | 独立质量检查器：二进制信封核验 + Provider 深度检查 + 转 PDF 渲染级联校验 + 受控自动修复循环 |
| `src/artifacts/service.ts` | `ArtifactService` | 统一调度生命周期、版本链（`v1 → v2 …`）、R2/D1 跨服务失败补偿删除与 7 天/24 小时过期回收 |
| `src/artifacts/delivery.ts` | `ArtifactDelivery` | 对接 QFlareBot QQ 官方 V2 文件上传（`file_type: 4` + `msg_type: 7`），处理大小限制、幂等防重与瞬时重试 |
| `services/artifact-worker/` | `server.mjs`, `Dockerfile`, `docker-compose.yml` | 独立部署的 Gotenberg + LibreOffice + 中文字体 + `pdftoppm` 转换与页面 PNG 渲染微服务 |

---

## 4. 端到端多步工作流与检查点轻量化设计

1. **前缀缓存友好（Prompt Cache Stability）**：
   - Layer 1 技能目录（仅在 `enable_skills` 开启时）与静态工具规范合并进唯一的开头 `system` 消息，跨轮逐字稳定，100% 命中大模型前缀缓存；
   - 本轮动态激活的 Layer 2 `SKILL.md` 正文仅作为 `<active_skill>…</active_skill>` 注入当轮 `user` 消息（且用户输入的伪造 `<active_skill>` 标签会被全角化中和），历史回放时不重复携带。
2. **DO 检查点零大文件膨胀**：
   - `artifact.create` / `edit` / `convert` / `export` 将文件二进制直接写入私有 R2（或轻量模式 D1 分块表），仅在 `ToolResult.artifacts` 中返回轻量级引用 `{ type: 'file', artifactId, artifactVersion, filename }`；
   - Durable Object 的 `LoopCheckpoint` 全程不保存数十 KB 至数 MB 的文件 Base64，仅在 `executeRun` 阶段 `4a` 交付瞬间由 `ArtifactDelivery` 按用户权限读取字节并编码上传至 QQ 网关。
3. **跨服务一致性补偿与定时回收**：
   - 创建或编辑时遵循「先写 R2 → 再用 `db.batch()` 原子提交 D1 `{artifacts}` + `{artifact_versions}` + `{artifact_jobs}`；若 D1 提交抛错，立即在 `catch` 中补偿物理删除刚写入的 R2 Key」，彻底杜绝孤儿对象；
   - 插件每分钟 `cron.tick`（按 10 分钟节流）自动调用 `ArtifactService.pruneLifecycle()`，回收满 7 天的正式交付文件及满 24 小时的临时与转换中间文件。
