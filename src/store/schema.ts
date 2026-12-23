/**
 * D1 表结构。
 *
 * **为什么严格控制表索引与 `WITHOUT ROWID`**：
 * 按免费版 10 万行写/日算，这是全机器人所有插件共享的池子。
 * 1. **短期对话历史与 run 状态继续放 Durable Object 的 SQLite storage**，每条聊天消息零 D1 写。
 * 2. **长期记忆（Memory Engine）、MCP Gateway 配置与幂等账本、以及预留的 RAG 知识库表放 D1**：
 *    需要跨会话全局查询、跨重启永久留存，且长期记忆写入经信号门控/低频异步合并。
 * 3. 全部采用 `WITHOUT ROWID` + 显式主键，表名与索引名一律用 `{名称}` 占位，
 *    由框架展开成 `p_agent_<名称>`，确保插件隔离与卸载清理完整。
 */

export const SCHEMA_STATEMENTS = [
  // 待恢复会话的持久索引。与 KV 的最近会话展示列表无关，不受 20 个会话上限影响。
  `CREATE TABLE IF NOT EXISTS {recovery} (
     conversation TEXT PRIMARY KEY,
     token TEXT NOT NULL,
     registered_at INTEGER NOT NULL,
     due_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {recovery_due} ON {recovery}(due_at)`,

  // 数据迁移的完成状态与迁入的记录一起提交。
  `CREATE TABLE IF NOT EXISTS {migrations} (
     id TEXT PRIMARY KEY
   ) WITHOUT ROWID`,

  // 动态定时任务：模型通过 schedule.create 工具建的提醒
  `CREATE TABLE IF NOT EXISTS {schedules} (
     id TEXT PRIMARY KEY,
     conversation TEXT NOT NULL,
     scene TEXT NOT NULL,
     target_id TEXT NOT NULL,
     prompt TEXT NOT NULL,
     due_at INTEGER NOT NULL,
     repeat_seconds INTEGER,
     status TEXT NOT NULL DEFAULT 'active',
     created_by TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     last_run_at INTEGER
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {schedules_due} ON {schedules}(status, due_at)`,

  // 工具调用审计（可选，enable_audit 打开才写）
  `CREATE TABLE IF NOT EXISTS {tool_audit} (
     id TEXT PRIMARY KEY,
     conversation TEXT NOT NULL,
     run_id TEXT NOT NULL,
     tool_name TEXT NOT NULL,
     args_json TEXT NOT NULL,
     result_json TEXT,
     status TEXT NOT NULL,
     duration_ms INTEGER,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {tool_audit_time} ON {tool_audit}(created_at)`,

  // 虚拟工作区：元数据在 D1，内容小的也在 D1、大的走 R2
  `CREATE TABLE IF NOT EXISTS {vfs_entries} (
     path TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     parent TEXT NOT NULL DEFAULT '/',
     kind TEXT NOT NULL,
     size INTEGER NOT NULL DEFAULT 0,
     r2_key TEXT,
     content TEXT,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {vfs_parent} ON {vfs_entries}(parent)`,

  // 权限策略表
  `CREATE TABLE IF NOT EXISTS {policies} (
     id TEXT PRIMARY KEY,
     subject_type TEXT NOT NULL,
     subject_id TEXT NOT NULL,
     max_level INTEGER NOT NULL,
     scopes_json TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {policies_subject} ON {policies}(subject_type, subject_id)`,

  // 轻量统计，一天一行
  `CREATE TABLE IF NOT EXISTS {daily_stats} (
     day TEXT PRIMARY KEY,
     runs INTEGER NOT NULL DEFAULT 0,
     failed INTEGER NOT NULL DEFAULT 0,
     tool_calls INTEGER NOT NULL DEFAULT 0,
     input_tokens INTEGER NOT NULL DEFAULT 0,
     cached_tokens INTEGER NOT NULL DEFAULT 0,
     output_tokens INTEGER NOT NULL DEFAULT 0
   ) WITHOUT ROWID`,

  // 会话级设置（绑定人格）
  `CREATE TABLE IF NOT EXISTS {conversations} (
     conversation TEXT PRIMARY KEY,
     persona TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // 工具开关（单行 id='default'）
  `CREATE TABLE IF NOT EXISTS {tool_settings} (
     id TEXT PRIMARY KEY,
     disabled_json TEXT NOT NULL,
     config_json TEXT NOT NULL DEFAULT '{}',
     enabled_json TEXT NOT NULL DEFAULT '[]',
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // 技能表
  `CREATE TABLE IF NOT EXISTS {skills} (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     description TEXT NOT NULL,
     body TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // 小满 Skills Engine V1.0：扩展元数据与权限审计表（与 {skills} 主键对齐，保持旧表零破坏兼容）
  `CREATE TABLE IF NOT EXISTS {skill_meta} (
     id TEXT PRIMARY KEY,
     logical_path TEXT NOT NULL DEFAULT '',
     category TEXT NOT NULL DEFAULT 'general',
     scenarios_json TEXT NOT NULL DEFAULT '[]',
     triggers_json TEXT NOT NULL DEFAULT '[]',
     formats_json TEXT NOT NULL DEFAULT '[]',
     permissions_json TEXT NOT NULL DEFAULT '["read"]',
     tags_json TEXT NOT NULL DEFAULT '[]',
     source_kind TEXT NOT NULL DEFAULT 'custom',
     source_uri TEXT,
     license TEXT,
     version TEXT NOT NULL DEFAULT '1.0.0',
     author TEXT,
     enabled INTEGER NOT NULL DEFAULT 1,
     audit_status TEXT NOT NULL DEFAULT 'approved',
     audit_notes TEXT,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // 小满 Skills Engine V1.0：第三层按需加载资源表（references/ · scripts/ · assets/ · templates/）
  `CREATE TABLE IF NOT EXISTS {skill_resources} (
     skill_id TEXT NOT NULL,
     path TEXT NOT NULL,
     kind TEXT NOT NULL,
     mime_type TEXT NOT NULL DEFAULT 'text/markdown',
     content TEXT NOT NULL,
     byte_size INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (skill_id, path)
   ) WITHOUT ROWID`,

  // 其他插件注册的提示词片段
  `CREATE TABLE IF NOT EXISTS {prompt_fragments} (
     plugin TEXT NOT NULL,
     fragment TEXT NOT NULL,
     priority INTEGER NOT NULL DEFAULT 0,
     enabled INTEGER NOT NULL DEFAULT 1,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (plugin)
   ) WITHOUT ROWID`,

  // 旧版插件工具元数据表
  `CREATE TABLE IF NOT EXISTS {plugin_tools} (
     full_name TEXT PRIMARY KEY,
     owner TEXT NOT NULL,
     name TEXT NOT NULL,
     description TEXT NOT NULL,
     input_schema TEXT NOT NULL,
     level INTEGER NOT NULL DEFAULT 2,
     side_effect TEXT NOT NULL DEFAULT 'external_write',
     timeout_ms INTEGER NOT NULL DEFAULT 10000,
     enabled INTEGER NOT NULL DEFAULT 1,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // ================================================================
  // 小满 Harness V1.0：长期记忆数据库（Memory Engine）
  // ================================================================

  // 1. 可信 QQ 用户主表（openid 按机器人隔离）
  `CREATE TABLE IF NOT EXISTS {users} (
     user_id TEXT PRIMARY KEY,
     display_name TEXT NOT NULL DEFAULT '',
     last_scene TEXT NOT NULL DEFAULT 'unknown',
     first_seen_at INTEGER NOT NULL,
     last_seen_at INTEGER NOT NULL,
     interaction_count INTEGER NOT NULL DEFAULT 1,
     metadata_json TEXT NOT NULL DEFAULT '{}'
   ) WITHOUT ROWID`,

  // 2. 用户画像表（聚合摘要、特征标签、沟通偏好）
  `CREATE TABLE IF NOT EXISTS {user_profiles} (
     user_id TEXT PRIMARY KEY,
     nickname TEXT NOT NULL DEFAULT '',
     summary TEXT NOT NULL DEFAULT '',
     traits_json TEXT NOT NULL DEFAULT '[]',
     interests_json TEXT NOT NULL DEFAULT '[]',
     communication_style TEXT NOT NULL DEFAULT '',
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // 3. 长期记忆权威主表
  // memory_type: core | semantic | episodic | preference | relationship | procedural
  // scope_type:  user | group | global
  // privacy_level: private | user_scoped | group_shared | global
  // status: active | superseded | disabled | deleted
  `CREATE TABLE IF NOT EXISTS {memories} (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     memory_type TEXT NOT NULL,
     content TEXT NOT NULL,
     normalized_hash TEXT NOT NULL,
     subject_key TEXT,
     source_type TEXT NOT NULL DEFAULT 'extracted',
     origin_scene TEXT NOT NULL DEFAULT 'unknown',
     origin_target_id TEXT NOT NULL DEFAULT '',
     privacy_level TEXT NOT NULL DEFAULT 'private',
     importance REAL NOT NULL DEFAULT 0.5,
     confidence REAL NOT NULL DEFAULT 0.8,
     access_count INTEGER NOT NULL DEFAULT 0,
     last_accessed_at INTEGER,
     superseded_by TEXT,
     status TEXT NOT NULL DEFAULT 'active',
     embedding_model TEXT,
     vector_synced INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {memories_scope_idx} ON {memories}(scope_type, scope_id, status, updated_at)`,
  `CREATE INDEX IF NOT EXISTS {memories_user_idx} ON {memories}(user_id, status, updated_at)`,

  // 4. 记忆溯源表（记录该条记忆来自哪段会话与原文摘录）
  `CREATE TABLE IF NOT EXISTS {memory_sources} (
     id TEXT PRIMARY KEY,
     memory_id TEXT NOT NULL,
     conversation TEXT NOT NULL,
     scene TEXT NOT NULL,
     target_id TEXT NOT NULL,
     user_id TEXT NOT NULL,
     message_id TEXT,
     excerpt TEXT NOT NULL,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {memory_sources_mem_idx} ON {memory_sources}(memory_id)`,

  // 5. 记忆演化事件审计表（对标 Mem0 history：记录 ADD / UPDATE / SUPERSEDE / DELETE / DISABLE）
  `CREATE TABLE IF NOT EXISTS {memory_events} (
     id TEXT PRIMARY KEY,
     memory_id TEXT NOT NULL,
     event_type TEXT NOT NULL,
     actor_id TEXT NOT NULL,
     old_content TEXT,
     new_content TEXT,
     reason TEXT,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {memory_events_mem_idx} ON {memory_events}(memory_id, created_at)`,

  // 6. 人物与小满关系记忆表（如「小满 ↔ 浩然酒中仙：师兄妹 / 同门六侠」）
  `CREATE TABLE IF NOT EXISTS {relationships} (
     id TEXT PRIMARY KEY,
     source_entity TEXT NOT NULL,
     target_entity TEXT NOT NULL,
     relation_type TEXT NOT NULL,
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     privacy_level TEXT NOT NULL DEFAULT 'private',
     description TEXT NOT NULL DEFAULT '',
     affinity REAL NOT NULL DEFAULT 0.5,
     trust REAL NOT NULL DEFAULT 0.5,
     status TEXT NOT NULL DEFAULT 'active',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {relationships_scope_idx} ON {relationships}(scope_type, scope_id, status)`,

  // 7. 结构化偏好表（支撑偏好更新后精准淘汰旧记忆，如 drink -> 桂花酿 改为 龙井茶）
  `CREATE TABLE IF NOT EXISTS {memory_preferences} (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     privacy_level TEXT NOT NULL DEFAULT 'private',
     category TEXT NOT NULL DEFAULT 'general',
     pref_key TEXT NOT NULL,
     pref_value TEXT NOT NULL,
     polarity TEXT NOT NULL DEFAULT 'like',
     memory_id TEXT NOT NULL,
     confidence REAL NOT NULL DEFAULT 0.85,
     status TEXT NOT NULL DEFAULT 'active',
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {memory_prefs_user_idx} ON {memory_preferences}(user_id, pref_key, status)`,

  // 8. 记忆引擎全局策略与向量检索配置表（单行 id='default'）
  `CREATE TABLE IF NOT EXISTS {memory_settings} (
     id TEXT PRIMARY KEY,
     enabled INTEGER NOT NULL DEFAULT 1,
     auto_extract INTEGER NOT NULL DEFAULT 1,
     extract_in_group INTEGER NOT NULL DEFAULT 1,
     extract_interval_turns INTEGER NOT NULL DEFAULT 3,
     min_importance REAL NOT NULL DEFAULT 0.45,
     max_injected_memories INTEGER NOT NULL DEFAULT 8,
     token_budget INTEGER NOT NULL DEFAULT 1200,
     embedding_provider TEXT NOT NULL DEFAULT 'auto',
     embedding_model TEXT NOT NULL DEFAULT '@cf/baai/bge-m3',
     embedding_config_json TEXT NOT NULL DEFAULT '{}',
     vector_provider TEXT NOT NULL DEFAULT 'd1',
     vector_config_json TEXT NOT NULL DEFAULT '{}',
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // 9. D1 记忆向量索引表（与 {memories} 强一致同步清理）
  `CREATE TABLE IF NOT EXISTS {memory_vectors} (
     memory_id TEXT PRIMARY KEY,
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     privacy_level TEXT NOT NULL,
     dimensions INTEGER NOT NULL,
     model TEXT NOT NULL,
     vector_json TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {memory_vectors_scope_idx} ON {memory_vectors}(scope_type, scope_id)`,

  // 10. 低频异步记忆提取缓冲队列（避免每条普通群消息都调用 LLM）
  `CREATE TABLE IF NOT EXISTS {memory_queue} (
     conversation TEXT PRIMARY KEY,
     scene TEXT NOT NULL,
     target_id TEXT NOT NULL,
     turns_json TEXT NOT NULL,
     turn_count INTEGER NOT NULL DEFAULT 0,
     queued_at INTEGER NOT NULL,
     due_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {memory_queue_due_idx} ON {memory_queue}(due_at)`,

  // ================================================================
  // 小满 Harness V1.1：远程 MCP Gateway
  // ================================================================

  // 1. MCP Server 配置与鉴权表（auth_json 仅服务端保存，绝不进入模型上下文或明文回显）
  `CREATE TABLE IF NOT EXISTS {mcp_servers} (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     endpoint TEXT NOT NULL,
     transport TEXT NOT NULL DEFAULT 'streamable-http',
     auth_json TEXT NOT NULL DEFAULT '{}',
     enabled INTEGER NOT NULL DEFAULT 1,
     timeout_ms INTEGER NOT NULL DEFAULT 12000,
     max_calls_per_run INTEGER NOT NULL DEFAULT 6,
     max_result_bytes INTEGER NOT NULL DEFAULT 262144,
     tool_whitelist_json TEXT NOT NULL DEFAULT '[]',
     require_confirmation INTEGER NOT NULL DEFAULT 0,
     protocol_version TEXT,
     server_info_json TEXT,
     last_status TEXT NOT NULL DEFAULT 'untested',
     last_error TEXT,
     last_connected_at INTEGER,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // 2. 动态发现的 MCP 工具缓存与单工具权限控制表
  `CREATE TABLE IF NOT EXISTS {mcp_tools} (
     id TEXT PRIMARY KEY,
     server_id TEXT NOT NULL,
     tool_name TEXT NOT NULL,
     model_tool_name TEXT NOT NULL,
     title TEXT NOT NULL DEFAULT '',
     description TEXT NOT NULL DEFAULT '',
     input_schema_json TEXT NOT NULL DEFAULT '{"type":"object"}',
     output_schema_json TEXT,
     annotations_json TEXT NOT NULL DEFAULT '{}',
     enabled INTEGER NOT NULL DEFAULT 1,
     permission_level INTEGER NOT NULL DEFAULT 2,
     side_effect TEXT NOT NULL DEFAULT 'external_write',
     require_confirmation INTEGER NOT NULL DEFAULT 0,
     revision TEXT NOT NULL,
     discovered_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {mcp_tools_server_idx} ON {mcp_tools}(server_id, enabled)`,

  // 3. MCP 工具调用记录与错误诊断表
  `CREATE TABLE IF NOT EXISTS {mcp_call_logs} (
     id TEXT PRIMARY KEY,
     server_id TEXT NOT NULL,
     tool_name TEXT NOT NULL,
     conversation TEXT NOT NULL,
     run_id TEXT NOT NULL,
     actor_id TEXT NOT NULL,
     args_summary TEXT NOT NULL DEFAULT '{}',
     status TEXT NOT NULL,
     duration_ms INTEGER NOT NULL DEFAULT 0,
     error_message TEXT,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {mcp_call_logs_time_idx} ON {mcp_call_logs}(created_at)`,

  // 4. MCP 外部副作用工具持久化幂等与结果未知保护账本
  `CREATE TABLE IF NOT EXISTS {mcp_idempotency} (
     idempotency_key TEXT PRIMARY KEY,
     server_id TEXT NOT NULL,
     tool_name TEXT NOT NULL,
     run_id TEXT NOT NULL,
     call_id TEXT NOT NULL,
     args_hash TEXT NOT NULL,
     side_effect TEXT NOT NULL,
     status TEXT NOT NULL,
     result_json TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {mcp_idempotency_time_idx} ON {mcp_idempotency}(created_at)`,

  // ================================================================
  // 小满 Harness V1.2（接口与表结构预留）：RAG 知识库（独立于长期记忆生命周期）
  // ================================================================

  `CREATE TABLE IF NOT EXISTS {knowledge_bases} (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     owner_user_id TEXT NOT NULL,
     chunk_strategy TEXT NOT NULL DEFAULT 'recursive',
     chunk_size_tokens INTEGER NOT NULL DEFAULT 512,
     chunk_overlap_tokens INTEGER NOT NULL DEFAULT 64,
     status TEXT NOT NULL DEFAULT 'active',
     document_count INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,

  `CREATE TABLE IF NOT EXISTS {knowledge_documents} (
     id TEXT PRIMARY KEY,
     kb_id TEXT NOT NULL,
     title TEXT NOT NULL,
     filename TEXT NOT NULL,
     format TEXT NOT NULL,
     mime_type TEXT NOT NULL,
     byte_size INTEGER NOT NULL DEFAULT 0,
     sha256 TEXT NOT NULL,
     r2_key TEXT,
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     uploaded_by TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending',
     parser_version TEXT NOT NULL DEFAULT 'v1',
     chunk_count INTEGER NOT NULL DEFAULT 0,
     error_message TEXT,
     metadata_json TEXT NOT NULL DEFAULT '{}',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {knowledge_docs_kb_idx} ON {knowledge_documents}(kb_id, status)`,

  `CREATE TABLE IF NOT EXISTS {document_chunks} (
     id TEXT PRIMARY KEY,
     document_id TEXT NOT NULL,
     kb_id TEXT NOT NULL,
     chunk_index INTEGER NOT NULL,
     content TEXT NOT NULL,
     token_estimate INTEGER NOT NULL DEFAULT 0,
     heading_path_json TEXT NOT NULL DEFAULT '[]',
     page_number INTEGER,
     char_start INTEGER,
     char_end INTEGER,
     entities_json TEXT NOT NULL DEFAULT '[]',
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     embedding_model TEXT,
     vector_synced INTEGER NOT NULL DEFAULT 0,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {doc_chunks_doc_idx} ON {document_chunks}(document_id, chunk_index)`,
  `CREATE INDEX IF NOT EXISTS {doc_chunks_scope_idx} ON {document_chunks}(scope_type, scope_id)`,

  `CREATE TABLE IF NOT EXISTS {chunk_vectors} (
     chunk_id TEXT PRIMARY KEY,
     scope_type TEXT NOT NULL,
     scope_id TEXT NOT NULL,
     privacy_level TEXT NOT NULL DEFAULT 'group_shared',
     dimensions INTEGER NOT NULL,
     model TEXT NOT NULL,
     vector_json TEXT NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {chunk_vectors_scope_idx} ON {chunk_vectors}(scope_type, scope_id)`,

  // ================================================================
  // 小满 Artifact Engine V1.0：文件元数据、版本、任务与交付幂等账本
  // ================================================================

  // 1. 文件权威主表（严格绑定 user_id 隔离）
  `CREATE TABLE IF NOT EXISTS {artifacts} (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     conversation_id TEXT NOT NULL,
     filename TEXT NOT NULL,
     format TEXT NOT NULL,
     mime_type TEXT NOT NULL,
     r2_key TEXT NOT NULL,
     file_size INTEGER NOT NULL,
     checksum TEXT NOT NULL,
     current_version INTEGER NOT NULL DEFAULT 1,
     status TEXT NOT NULL DEFAULT 'ready',
     expires_at INTEGER,
     metadata_json TEXT NOT NULL DEFAULT '{}',
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifacts_user_idx} ON {artifacts}(user_id, status, updated_at)`,
  `CREATE INDEX IF NOT EXISTS {artifacts_conv_idx} ON {artifacts}(conversation_id, status, updated_at)`,

  // 2. 文件不可变版本历史表
  `CREATE TABLE IF NOT EXISTS {artifact_versions} (
     id TEXT PRIMARY KEY,
     artifact_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     r2_key TEXT NOT NULL,
     file_size INTEGER NOT NULL,
     checksum TEXT NOT NULL,
     change_summary TEXT NOT NULL DEFAULT '',
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifact_versions_art_idx} ON {artifact_versions}(artifact_id, version)`,

  // 3. 文件生成/编辑/转换/质检任务与耗时基准审计表
  `CREATE TABLE IF NOT EXISTS {artifact_jobs} (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     conversation_id TEXT NOT NULL DEFAULT '',
     artifact_id TEXT,
     operation TEXT NOT NULL,
     status TEXT NOT NULL,
     duration_ms INTEGER NOT NULL DEFAULT 0,
     metrics_json TEXT NOT NULL DEFAULT '{}',
     error_message TEXT,
     started_at INTEGER NOT NULL,
     completed_at INTEGER
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifact_jobs_user_idx} ON {artifact_jobs}(user_id, started_at)`,

  // 4. QQ 文件交付幂等防重与状态记录表
  `CREATE TABLE IF NOT EXISTS {artifact_deliveries} (
     delivery_key TEXT PRIMARY KEY,
     artifact_id TEXT NOT NULL,
     version INTEGER NOT NULL,
     user_id TEXT NOT NULL,
     target_id TEXT NOT NULL,
     scene TEXT NOT NULL,
     run_id TEXT NOT NULL,
     status TEXT NOT NULL,
     message_id TEXT,
     file_size INTEGER NOT NULL DEFAULT 0,
     duration_ms INTEGER NOT NULL DEFAULT 0,
     error_message TEXT,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifact_deliveries_time_idx} ON {artifact_deliveries}(created_at)`,

  // 6. 持久化异步文件生成队列：模型请求只入队，cron 执行生成、质检与 QQ 交付
  `CREATE TABLE IF NOT EXISTS {artifact_async_jobs} (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL,
     user_conversation TEXT NOT NULL,
     scene TEXT NOT NULL,
     target_id TEXT NOT NULL,
     run_id TEXT NOT NULL,
     format TEXT NOT NULL,
     filename TEXT,
     spec_json TEXT NOT NULL,
     caption TEXT,
     deliver INTEGER NOT NULL DEFAULT 1,
     status TEXT NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     artifact_id TEXT,
     error_message TEXT,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     next_attempt_at INTEGER NOT NULL,
     lease_until INTEGER
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS {artifact_async_jobs_due_idx} ON {artifact_async_jobs}(status, next_attempt_at, created_at)`,

  // 5. 未绑定 R2 的本地/轻量部署内联二进制暂存兜底表（绑定 R2 时优先走 R2）
  `CREATE TABLE IF NOT EXISTS {artifact_inline_blobs} (
     r2_key TEXT PRIMARY KEY,
     data_base64 TEXT NOT NULL,
     content_type TEXT NOT NULL,
     byte_size INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
] as const
