# 小满 Harness V1.0 架构与部署说明（长期记忆 · MCP Gateway · RAG 预留）

本文档汇总小满 Harness V1.0（开发分支 `feat/xiaoman-harness`）的源码兼容性审计、高星开源仓库架构借鉴、长期记忆引擎（Memory Engine）、远程 MCP 网关（MCP Gateway）、RAG V1.2 接口与数据模型预留、分层上下文工程、管理面板及部署验收指南。

---

## 一、QFlareBot 运行时源码审计与兼容性结论

在不修改 `D:\QFlareBot` 核心仓库的前提下，对 `@qqbot/sdk`、`packages/plugin-cli`、`packages/runtime`、`qflarebot-plugin-llm` 与 `qflarebot-plugin-agent` 的真实契约审计结论如下：

1. **打包与运行时边界（零 Node.js 依赖硬约束）**
   - `qqbot-plugin build` 使用 `esbuild`（`platform: 'browser'`，`conditions: ['workerd', 'worker', 'browser']`，仅放行 `cloudflare:*`）。若打包产物残留任何裸包或 `node:*` 导入，构建直接失败。
   - 因此，不能将 `@modelcontextprotocol/sdk` 或 `mem0ai` 的 Node 传输层整包塞入插件，必须基于纯 WinterCG / Web 标准 API（`fetch`、`ReadableStream`、`TextDecoder`、`AbortController`、`crypto.subtle`）实现兼容 Cloudflare Workers 的原生引擎。
2. **存储与 AI 绑定契约（`PluginContext`）**
   - `ctx.db`：Cloudflare D1 作用域数据库（所有表与索引强制通过 `{表名}` 展开为 `p_agent_<表名>`；禁止 `PRAGMA` / `ATTACH` / `DETACH`；`exec` 禁止跨行引号字面量）。
   - `ctx.durable`：Durable Objects（`Agent` DO 继续承载短期会话历史、并发锁租约、待确认危险操作与检查点恢复）。
   - `ctx.ai?: Ai`：原生暴露 Cloudflare Workers AI 绑定（未在 `wrangler.jsonc` 配置 `ai` 时为 `undefined`）；而 `qflarebot-plugin-llm` 的 `LLMService`（`contractVersion: 1`）当前仅暴露 `chat/stream/image/stt/tts/ping`，不提供 `embed()`。
   - `ctx.vectorize`：**不存在于 `PluginContext`**。因此绝不能假设 `ctx.vectorize` 存在，必须通过可插拔 `VectorStore` 抽象（默认 `D1VectorStore`，可选远程 `VectorizeHttpStore` / `PgVectorHttpStore`）实现。
   - `ctx.r2`：未绑定时为调用即抛的代理桩，通过 `hasR2(ctx)` 探测后复用，同时为 V1.2 RAG 知识库原始文档存储预留 `r2Key`。
3. **前缀缓存不变量（Prompt Prefix Cache）**
   - `messages[0]`（唯一的 `role: 'system'` 消息）及已落盘历史回放必须跨轮逐字稳定。
   - 动态检索出的 `<long_term_memory>` 与未来 `<rag_context>` 均只附在**本轮 `user` 消息**头部（与 `<system_reminder>`、`<active_skill>` 同级），且不写入 DO `HistoryRow.input`，保证 100% 命中前缀缓存。

---

## 二、核心开源项目源码研究与借鉴清单

| 优先级 | 仓库 | 许可证 | 核心源码模块研究与本阶段落地借鉴 |
| --- | --- | --- | --- |
| **P0** | [mem0ai/mem0](https://github.com/mem0ai/mem0) | Apache-2.0 | 借鉴两阶段提取 + 合并状态机（`ADD / UPDATE / DELETE / NOOP`）、归一化内容 SHA-256 指纹去重，以及偏好更新时将旧记忆标记 `superseded` 并同步从向量索引清除的机制（`MemoryExtractor` + `MemoryConsolidator`）。 |
| **P0** | [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) | MIT | 严格遵循 Streamable HTTP 传输规范（`client/streamableHttp.ts`）：单 Endpoint `POST/DELETE`、`Accept: application/json, text/event-stream`、`initialize` 版本协商（`2025-06-18` / `2025-03-26` / `2024-11-05`）、`notifications/initialized`、`Mcp-Session-Id` 会话保持与 `404` 过期重握手、SSE 流式帧解析与 `tools/list` 游标分页（`MCPConnection`）。 |
| **P0** | [cloudflare/agents](https://github.com/cloudflare/agents) | MIT | 借鉴 Workers 无状态 Isolate 下的 MCP 连接生命周期管理：配置与已发现工具 Schema 持久化于 D1，运行时按需握手并在 `finally` 释放会话，避免跨请求挂死连接（`MCPClientManager`）。 |
| **P0** | [openclaw/openclaw](https://github.com/openclaw/openclaw) | MIT | 借鉴个人智能体的语义向量 + BM25 词法混合检索（Reciprocal Rank Fusion 融合 + 时间衰减排序），以及面向中文专名优化的 CJK 二元分词器（`src/shared/retrieval.ts` + `MemoryRetriever`）。 |
| **P1** | [letta-ai/letta](https://github.com/letta-ai/letta) | Apache-2.0 | 借鉴分层记忆体系（Core / Semantic / Episodic / Preference / Relationship / Procedural）与 Agent 自管理记忆工具集（`memory.remember` / `memory.search` / `memory.update` / `memory.forget`），身份强制绑定平台 `actorId` 防越权。 |
| **P1** | [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers) | MIT | 对齐官方参考 MCP Server 的 `ToolAnnotations`（`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`）与多媒体 `content` 返回块解包规范（`MCPPolicy` + `MCPExecutor`）。 |
| **P1** | [langchain-ai/deepagents](https://github.com/langchain-ai/deepagents) | MIT | 借鉴 Harness 上下文预算控制、工具大输出裁剪以及不可信数据块边界封装（`<long_term_memory>` 标签中和与防指令逃逸）。 |
| **P1** | [pgvector/pgvector](https://github.com/pgvector/pgvector) | PostgreSQL | 预留并实现基于 PostgREST / Supabase RPC 的 `PgVectorHttpStore`（余弦距离 `<=>` 与作用域元数据过滤），与 `D1VectorStore`、`VectorizeHttpStore` 共享同一 `VectorStore` 契约。 |
| **RAG 预留** | `infiniflow/ragflow` (Apache-2.0) · `HKUDS/LightRAG` (MIT) · `run-llama/llama_index` (MIT) · `microsoft/graphrag` (MIT) | Apache-2.0 / MIT | 在 V1.0 提前建立 `KnowledgeBase`、`KnowledgeDocument`、`DocumentChunk`、`ChunkCitation`、`RetrievalProvider` 接口与 4 张 D1 知识库表，确保长期记忆与 RAG 知识库生命周期、权限独立但共享底层混合检索底座。 |

---

## 三、架构与模块拓扑

### 1. Memory Engine（`src/memory/`）
- `store.ts`（`MemoryStore`）：D1 权威存储，封装 10 张长期记忆表 CRUD，并在 `updateMemory` / `supersedeMemory` / `deleteMemory` 时**同步强一致清理向量索引**。
- `policy.ts`（`MemoryPolicy`）：严格执行作用域隔离：
  - 私聊（`c2c` / `guild_dm`）写入的个人记忆标记为 `privacy_level = 'private'`，**仅在该用户本人私聊中可见，绝不泄露到任何群聊或其他 QQ 用户**；
  - 群聊个人记忆（`user_scoped`）仅对该用户本人在同群或本人私聊可见；
  - 群共享记忆（`group_shared`）仅在对应 `group:<id>` 内可见；
  - 全局核心记忆（`global`）仅管理员可写、全局只读。
- `extractor.ts`（`MemoryExtractor`）：双轨提取——用户显式指令（「小满，记住…」「我现在不喜欢…改喜欢…」）走确定性零延迟规则立即落库；普通有价值长对话进入 `{memory_queue}` 由每分钟 `cron` 低频合并调用 LLM 提取，避免群消息刷爆模型与 D1 额度。
- `consolidator.ts`（`MemoryConsolidator`）：精确哈希幂等去重 + 同主题偏好（`subject_key` / `pref_key`）自动替换（`SUPERSEDE`）+ 冲突合并。
- `retriever.ts` & `ranker.ts`（`MemoryRetriever` + `MemoryRanker`）：授权作用域预过滤 → Embedding 向量检索 + BM25/CJK N-gram 词法检索 → RRF 混合融合 → 相关性 × 重要度 × 置信度 × 指数时间衰减重排。
- `context-builder.ts`（`MemoryContextBuilder`）：按 `tokenBudget` 组装 `<long_term_memory>` 数据块，全角化中和内部任何伪造系统标签。
- `tools.ts`：向模型暴露 `memory.remember`、`memory.search`、`memory.update`、`memory.forget`。

### 2. MCP Gateway（`src/mcp/`）
- `config-store.ts`（`MCPConfigStore`）：管理 `{mcp_servers}`、`{mcp_tools}`、`{mcp_call_logs}`、`{mcp_idempotency}`。鉴权密钥支持 `writeOnly` 更新保留，所有对外查询经 `toPublicServer()` 剥离明文密钥（仅返回 `hasSecret: boolean`）。
- `connection.ts`（`MCPConnection`）：原生 Streamable HTTP 客户端，支持 JSON 与 `text/event-stream` SSE 双响应模式、`Mcp-Session-Id` 状态保持、逐跳重定向 SSRF 复验（`redirect: 'manual'`）及跨域重定向自动剥离 `Authorization` 头。
- `client-manager.ts` & `registry.ts`（`MCPClientManager` + `MCPRegistry`）：连接池、协议握手测试（`testAndSyncServer`）、工具分页拉取与白名单过滤。
- `tool-adapter.ts`（`MCPToolAdapter`）：将远程 MCP 工具映射为 `mcp.<server>.<tool>` 标准 `RegisteredTool`（含 `binding.revision` 校验），无缝接入 `buildRegistry`、`core.tools` 同级权限体系与人格工具白名单。
- `executor.ts` & `policy.ts`（`MCPExecutor` + `MCPPolicy`）：
  - 单轮单服务调用次数上限（`maxCallsPerRun`）、响应字节上限（`maxResultBytes`）与超时隔离；
  - 恶意工具描述提示词注入清洗；
  - 带外部写副作用工具默认要求用户确认（`needs_confirmation`），并通过 `{mcp_idempotency}` 持久化执行账本：**一旦网络超时导致远端结果未知（`status = 'unknown'`），标记 `retryable: false` 并严禁自动重试**。

### 3. D1 数据库迁移清单（`src/store/schema.ts`）
所有表均采用 `CREATE TABLE IF NOT EXISTS {表名} (...) WITHOUT ROWID`，在 `onInstall` 与 `onBoot` 自动幂等执行：
- **长期记忆（10 张）**：`{users}`、`{user_profiles}`、`{memories}`、`{memory_sources}`、`{memory_events}`、`{relationships}`、`{memory_preferences}`、`{memory_settings}`、`{memory_vectors}`、`{memory_queue}`。
- **MCP 网关（4 张）**：`{mcp_servers}`、`{mcp_tools}`、`{mcp_call_logs}`、`{mcp_idempotency}`。
- **V1.2 RAG 预留（4 张）**：`{knowledge_bases}`、`{knowledge_documents}`、`{document_chunks}`、`{chunk_vectors}`。

---

## 四、构建、本地验证与部署步骤

> 所有开发均在独立分支 `feat/xiaoman-harness` 完成，未触碰任何线上数据库或生产部署。

### 1. 构建与测试（`D:\qflarebot-plugin-agent`）
```powershell
Set-Location D:\qflarebot-plugin-agent
npm run typecheck
npm run typecheck:integration
npm run build
npm run sync
npm test
```
> 注意：每次调整 `configSchema`、`defaultConfig`、命令或路由后，必须执行 `npm run build` 与 `npm run sync` 更新根目录 `manifest.json`（`src/manifest.test.ts` 会严格校验两者一致性）。

### 2. 本地联调与上线配置建议
1. **长期记忆开箱即用**：默认启用 `enable_memory: true`，默认使用 `D1VectorStore`；若宿主 `wrangler.jsonc` 配置了 Workers AI 绑定（`"ai": { "binding": "AI" }`），`EmbeddingProvider`（`auto` 模式）会自动调用 `@cf/baai/bge-m3` 生成稠密语义向量；未绑定 Workers AI 时可随时在管理面板「Agent → 长期记忆 → 记忆提取策略」配置兼容 OpenAI `/v1/embeddings` 的接口，或直接使用内置 BM25 + CJK 混合检索。
2. **接入远程 MCP 服务（如 GitHub MCP）**：
   - 打开 QFlareBot 管理面板 → **Agent** → **MCP 服务** 标签页；
   - 点击 **新增 MCP 服务**，填入名称（如 `GitHub`）、Streamable HTTP Endpoint 与 Bearer Token；
   - 点击 **测试连接** 完成 `initialize` 握手并自动同步工具列表；
   - 在下方 **可用工具** 列表中可按需启停单个工具、调整权限等级（Lv.0–Lv.5）及「需确认 / 免确认」策略。
