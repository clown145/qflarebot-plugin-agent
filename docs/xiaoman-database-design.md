# 小满 Artifact Engine V1.0 + Skills Engine V1.0 数据库与存储设计文档

## 1. 存储总体架构

系统采用 **Cloudflare D1（关系型元数据与状态账本）+ Cloudflare R2（私有对象二进制存储）** 双层架构，并提供无 R2 环境下的 D1 内联分块降级表（`≤ 2 MB` 轻量模式），保证开发联调与生产环境行为一致。

> [!IMPORTANT]
> **生命周期与保留期硬性规范**：
> 1. **正式交付文件**（DOCX / PDF / PPTX / XLSX）：统一保留 **7 天**（`FORMAL_ARTIFACT_RETENTION_MS = 604,800,000 ms`），**严格自文件初始创建时间（`created_at`）起计算**。后续通过 `artifact.edit` 生成 `v2`、`v3` 新版本时，`expires_at` 保持初始 `created_at + 7 天` 不变，满 7 天后自动标记 `expired` 并物理清理全部历史版本与预览图。
> 2. **临时文件（`temp/`）及转换中间文件（`intermediate/`）**：统一保留 **24 小时**（`TEMP_ARTIFACT_RETENTION_MS = 86,400,000 ms`），超期自动物理删除。

---

## 2. Cloudflare R2 对象键空间设计

所有 R2 Key 均经过 `sanitizeStorageSegment` 与 `sanitizeArtifactFilename` 严格清洗（禁止 `/`、`\`、`..`、控制字符与 Windows 保留名），且**绝不配置公开桶域名**：

| 用途 | R2 Key 命名规范 | 保留期 |
| --- | --- | --- |
| 正式文件及历史版本 | `artifacts/{userId}/{artifactId}/v{version}/{filename}` | 自 `created_at` 起 **7 天** |
| 页面渲染预览 PNG | `previews/{userId}/{artifactId}/v{version}/page-{n}.png` | 随所属正式文件 **7 天** |
| 运行期临时缓冲文件 | `temp/{runId_or_scope}/{timestamp}-{uuid}-{filename}` | **24 小时**（投递完成后亦会即时尽力清理） |
| 格式转换中间文件 | `intermediate/{jobId}/{timestamp}-{uuid}-{filename}` | **24 小时** |

---

## 3. Cloudflare D1 表结构设计

所有表名使用 QFlareBot 框架 `{table_name}` 作用域占位符（运行时自动展开为 `p_agent_<table_name>`），**零修改原有业务表字段**。

### 3.1 `{artifacts}` — 正式文件主表

| 字段名 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | `TEXT` | `PRIMARY KEY` | 文件唯一标识（如 `art_<uuid>`） |
| `user_id` | `TEXT` | `NOT NULL` | 归属用户的平台 OpenID（所有读写删强制校验） |
| `conversation_id` | `TEXT` | `NOT NULL` | 创建该文件的会话标识（如 `group:xxx`、`c2c:xxx`） |
| `filename` | `TEXT` | `NOT NULL` | 安全清洗后的文件名（如 `商业计划书.docx`） |
| `format` | `TEXT` | `NOT NULL` | `docx` / `pdf` / `pptx` / `xlsx` |
| `mime_type` | `TEXT` | `NOT NULL` | 标准 OOXML 或 PDF MIME 类型 |
| `r2_key` | `TEXT` | `NOT NULL` | 当前最新版本对应的 R2 对象键 |
| `file_size` | `INTEGER` | `NOT NULL` | 当前最新版本字节大小 |
| `checksum` | `TEXT` | `NOT NULL` | 当前最新版本 SHA-256 十六进制校验和 |
| `current_version` | `INTEGER` | `NOT NULL DEFAULT 1` | 当前最新版本号（从 `1` 递增） |
| `status` | `TEXT` | `NOT NULL DEFAULT 'ready'` | `pending` / `ready` / `failed` / `deleted` / `expired` |
| `expires_at` | `INTEGER` | `NULL` | 过期毫秒时间戳（固定等于 `created_at + 7 * 86400 * 1000`） |
| `metadata_json` | `TEXT` | `NOT NULL DEFAULT '{}'` | 页数/幻灯片数/工作表数/质检得分等扩展 JSON |
| `created_at` | `INTEGER` | `NOT NULL` | 初始创建毫秒时间戳 |
| `updated_at` | `INTEGER` | `NOT NULL` | 最近编辑或状态变更毫秒时间戳 |

索引：
- `idx_artifacts_user_updated (user_id, status, updated_at DESC)`
- `idx_artifacts_conv_updated (conversation_id, user_id, updated_at DESC)`
- `idx_artifacts_expires (status, expires_at)`

### 3.2 `{artifact_versions}` — 文件不可变版本历史表

| 字段名 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | `TEXT` | `PRIMARY KEY` | 版本记录 ID（`ver_<uuid>`） |
| `artifact_id` | `TEXT` | `NOT NULL` | 关联 `{artifacts}.id` |
| `version` | `INTEGER` | `NOT NULL` | 版本序号（`1, 2, 3...`） |
| `r2_key` | `TEXT` | `NOT NULL` | 该版本独立的 R2 对象键 |
| `file_size` | `INTEGER` | `NOT NULL` | 该版本字节数 |
| `checksum` | `TEXT` | `NOT NULL` | 该版本 SHA-256 校验和 |
| `change_summary` | `TEXT` | `NOT NULL DEFAULT ''` | 版本变更说明 |
| `created_at` | `INTEGER` | `NOT NULL` | 版本创建时间 |

唯一索引：`idx_artifact_versions_unique (artifact_id, version)`。

### 3.3 `{artifact_jobs}` — 任务生命周期与性能基准审计表

| 字段名 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `id` | `TEXT` | `PRIMARY KEY` | 任务 ID（`job_<uuid>`） |
| `user_id` | `TEXT` | `NOT NULL` | 发起用户 OpenID |
| `conversation_id` | `TEXT` | `NOT NULL` | 会话 ID |
| `artifact_id` | `TEXT` | `NULL` | 关联文件 ID |
| `operation` | `TEXT` | `NOT NULL` | `create` / `read` / `edit` / `convert` / `validate` / `preview` / `delete` |
| `status` | `TEXT` | `NOT NULL` | `running` / `succeeded` / `failed` |
| `duration_ms` | `INTEGER` | `NOT NULL DEFAULT 0` | 总耗时（毫秒） |
| `metrics_json` | `TEXT` | `NOT NULL DEFAULT '{}'` | 分阶段耗时 JSON（`generateMs`, `validateMs`, `repairMs`, `convertMs`, `storageMs`, `totalMs`, `fileSize`） |
| `error_message` | `TEXT` | `NULL` | 失败原因摘要（截断至 1000 字符） |
| `started_at` | `INTEGER` | `NOT NULL` | 任务开始时间 |
| `completed_at` | `INTEGER` | `NULL` | 任务结束时间 |

### 3.4 `{artifact_deliveries}` — QQ 交付幂等防重账本表

| 字段名 | 类型 | 约束 | 说明 |
| --- | --- | --- | --- |
| `delivery_key` | `TEXT` | `PRIMARY KEY` | 幂等键 `${runId}:${artifactId}:v${version}:${scene}:${targetId}` |
| `artifact_id` | `TEXT` | `NOT NULL` | 文件 ID |
| `version` | `INTEGER` | `NOT NULL` | 交付的版本号 |
| `user_id` | `TEXT` | `NOT NULL` | 接收用户 ID |
| `target_id` | `TEXT` | `NOT NULL` | QQ 群 OpenID 或用户 OpenID |
| `scene` | `TEXT` | `NOT NULL` | `group` / `c2c` 等 |
| `run_id` | `TEXT` | `NOT NULL` | Agent Run ID |
| `status` | `TEXT` | `NOT NULL` | `delivered` / `failed` / `skipped_duplicate` |
| `message_id` | `TEXT` | `NULL` | 平台消息凭据（若有） |
| `file_size` | `INTEGER` | `NOT NULL` | 交付字节数 |
| `duration_ms` | `INTEGER` | `NOT NULL` | 上传及发送耗时 |
| `error_message` | `TEXT` | `NULL` | 失败诊断信息 |
| `created_at` | `INTEGER` | `NOT NULL` | 记录时间戳 |

### 3.5 `{artifact_inline_blobs}` — 无 R2 轻量模式降级存储表

- `r2_key TEXT PRIMARY KEY`、`data_base64 TEXT NOT NULL`、`content_type TEXT NOT NULL`、`byte_size INTEGER NOT NULL`、`checksum TEXT NOT NULL`、`created_at INTEGER NOT NULL`（`WITHOUT ROWID`）。

### 3.6 Skills Engine V1.0 扩展表（100% 兼容原 `{skills}` 表）

- 原有 `{skills}` 表保持字段一字不改，管理页既有 CRUD 零破坏；
- 新增 `{skill_meta}`（存储 `category`、`scenarios_json`、`triggers_json`、`formats_json`、`permissions_json`、`source_kind`、`license`、`audit_status`、`enabled`）；
- 新增 `{skill_resources}`（联合主键 `(skill_id, path) WITHOUT ROWID`，存储第三层 `references/`、`scripts/`、`assets/`、`templates/` 按需读取资源）。

---

## 4. R2 与 D1 跨服务一致性与可回滚迁移

1. **跨服务非原子写入补偿协议**：
   - Cloudflare R2 与 D1 不具备跨系统分布式事务。`ArtifactService.create / edit / convert` 统一先上传二进制至新版本的不可变 `r2Key`，随后通过 `db.batch([...])` 在单个 D1 本地事务内同时写入 `{artifacts}`、`{artifact_versions}` 与 `{artifact_jobs}`；
   - 一旦 `db.batch()` 抛出异常，`catch` 块立即调用 `storage.deleteBinary(r2Key)` 物理回滚已上传的 R2 对象，并将 `{artifact_jobs}` 标记为 `failed`。
2. **可回滚数据库迁移（`src/artifacts/migrations.ts`）**：
   - 正向迁移：`applyArtifactMigrations(db)` 幂等创建全部表与索引；
   - 逆向回滚：`rollbackArtifactMigrations(db, { includeSkillExtensionTables })` 按外键依赖逆序安全卸载新增索引与表，绝不触碰原有核心表。
