# 小满 Artifact Engine V1.0 + Skills Engine V1.0 测试与性能基准报告

## 1. 测试执行总览

所有测试在真实 Node 22 SQLite（复刻 Cloudflare D1 作用域与事务约束）、真实 `Agent` Durable Object 状态机、真实 WinterCG 二进制流（`CompressionStream` / `DecompressionStream` / `crypto.subtle`）以及真实 `@qqbot/api` `QQBotClient` V2 协议栈上自动执行通过，**零跳过、零伪造通过结果**。

| 测试分层 | 测试文件数 | 用例总数 | 通过数 | 失败率 | 覆盖范围 |
| --- | --- | --- | --- | --- | --- |
| 全量单元测试（含原有回归基线） | `53` | `956` | `956` | `0.00%` | Skills Engine、Artifact Core、四大 Provider、Validator、Delivery、Agent Loop、Memory、MCP、管理后台 UI、Manifest 与文档一致性 |
| 新增专项核心单测 | `4` | `26` | `26` | `0.00%` | `skills-engine.test.ts` (10)、`artifact-core.test.ts` (7)、`providers.test.ts` (6)、`validator-delivery-tools.test.ts` (3 大综合套件) |
| Phase 6 全链路 QQ 协议验收测试 | `1` | `3`（覆盖 6 大验收场景） | `3` | `0.00%` | `tests/integration/xiaoman-artifact-acceptance.test.ts`（覆盖测试一至测试六及终极四格式演示） |
| TypeScript 编译与构建校验 | `3` | 全工程 | 100% 通过 | `0.00%` | `npm run typecheck`、`npm run typecheck:integration`、`qqbot-plugin build`（单文件 `dist/plugin.js` `1220.9 KB`，零 Node 原生裸包残留） |

---

## 2. 核心模块单元测试覆盖矩阵（对应任务书 9.1）

| 被测模块 | 测试文件 | 关键验证断言 | 结果 |
| --- | --- | --- | --- |
| `SkillParser` / `SkillRegistry` / `SkillLoader` | `src/skills/skills-engine.test.ts` | YAML Frontmatter 解析、路径穿越拦截、三级渐进式披露（Layer 1 绝不读正文，Layer 3 仅按需读单文件）、外部技能包 SSRF/许可证/危险脚本审查拦截 | ✅ 通过 |
| `SkillSelector` / `SkillPermission` | `src/skills/skills-engine.test.ts` | 最小充分技能自动选择（闲聊返回 `[]`，课程报告选 `academic-writer + docx`，路演选 `business-analyst + pptx`，转换选 `docx + pdf`）、人格白名单与五级权限越权拦截 | ✅ 通过 |
| `ArtifactRegistry` / `ArtifactStorage` / `ArtifactMetadataStore` / `ArtifactService` | `src/artifacts/artifact-core.test.ts` | SHA-256 完整性核验、D1 提交失败时自动回滚删除 R2 孤儿文件、跨用户 `user_id` 越权访问/删除拦截、可回滚数据库迁移、**正式文件自创建时间起 7 天过期清理**、**临时与转换中间文件 24 小时清理** | ✅ 通过 |
| `DocxProvider` / `PdfProvider` / `XlsxProvider` / `PptxProvider` | `src/artifacts/providers/providers.test.ts` | 四大格式创建、重读、增量编辑、中文字体兼容、ZIP Bomb 与 OOXML XXE/宏安全拦截、PPT 越界/重叠检测修复、Excel 公式预求值与图表生成、PDF 合并/拆分/旋转/删页/填表 | ✅ 通过 |
| `ArtifactValidator` / `ArtifactDelivery` / `artifact.*` Tools | `src/artifacts/validator-delivery-tools.test.ts` | DOCX/PPTX 转 PDF 渲染级联质检、远程 PNG 渲染截图损坏检测、受控自动修复次数硬上限、QQ 15MB 限制、幂等防重复发送、瞬时超时自动重试、DO 检查点零 Base64 膨胀 | ✅ 通过 |

---

## 3. 六大集成验收场景实测结果（对应任务书 9.2 & 第十二节）

所有场景均通过 `tests/integration/xiaoman-artifact-acceptance.test.ts` 走真实 `GROUP_AT_MESSAGE_CREATE` → `dispatch()` → `Agent` DO → `QQBotClient` `POST /v2/groups/{id}/files` (`file_type: 4`) + `POST /v2/groups/{id}/messages` (`msg_type: 7`) 完整协议链路，并从 QQ HTTP 上传流解码 `file_data` 二进制重新打开核验：

1. **测试一（Word 2000 字课程报告）**：
   - 输入：「小满，帮我生成一份 2000 字的课程报告。」
   - 结果：自动激活 `academic-writer + docx`；生成 `多模态深度学习导论课程报告.docx`（`7,952 B`）；重读验证正文字符数 ≥ 2,000 字、包含多级标题、自动目录、页眉页脚、页码与实验对比表格，质检评分 `100`。
2. **测试二（将刚才的 Word 转成 PDF）**：
   - 输入：「将刚才的 Word 转成 PDF。」
   - 结果：根据会话最近格式自动激活 `docx + pdf` 并关联上一轮 `artifactId`；生成并交付 `多模态深度学习导论课程报告.pdf`（`10,181 B`）；多页排版与中文字体提取完整无乱码。
3. **测试三（10 页 AI 创业路演 PPT）**：
   - 输入：「帮我做一份 10 页的 AI 创业路演 PPT。」
   - 结果：自动激活 `business-analyst + pptx`；生成并交付 `星澜智能Agent企业级路演.pptx`（`28,659 B`）；重读验证精确 `10` 页幻灯片（覆盖封面、目录、双栏痛点对比、KPI 指标卡、系统架构图、业务流程图、柱状增长图表、竞争矩阵表、里程碑时间轴、融资结语及演讲备注），AABB 边界与重叠检查 `0` 错误。
4. **测试四（月度经营数据分析 Excel）**：
   - 输入：「帮我制作一份月度经营数据分析表。」
   - 结果：自动激活 `business-analyst + xlsx`；生成并交付 `2026年度月度经营数据分析表.xlsx`（`7,700 B`）；含「月度经营总览」「渠道贡献明细」双工作表、`10+` 条公式（`SUM(B2:B5) = 1553` 预求值精确匹配且标记 `fullCalcOnLoad="1"`）、千分位/百分比格式、条件格式、下拉数据验证、冻结首行与原生柱状图。
5. **测试五（上传商业资料多 Skill 协作生成 PPT + PDF）**：
   - 输入：附带 `q3-business-raw.docx` 发送「根据我上传的商业资料制作 PPT 和 PDF。」
   - 结果：自动激活 `business-analyst + pptx + pdf`；先调用 `artifact.read(attachmentIndex=1)` 提取出上传文档中的 `1,860 万元` 营收与三大分部表格数据，再生成 PPTX 并转换为 PDF，两份文件全部通过质检并按序交付至 QQ。
6. **测试六（终极真实演示：上传资料一键生成并交付 Word / PDF / PPT / Excel 四种文件 + 网关故障恢复）**：
   - 输入：附带资料发送「小满，请根据我上传的资料，帮我制作一份专业的商业分析报告，分别生成 Word、PDF、PPT 和 Excel 四种文件。」（同时注入一次 QQ `/files` 接口 `502` 瞬时网关错误）
   - 结果：自动激活 `business-analyst + docx + pdf + pptx + xlsx`；自动重试恢复 `502` 上传抖动，按被动回复 `msg_seq = 2, 3, 4, 5, 6` 依次向 QQ 完整投递 `.docx`、`.pptx`、`.xlsx`、`.pdf` 四份文件及总结说明，零丢包、零重复发送，D1 元数据均严格绑定 `expires_at = created_at + 7 天`。

---

## 4. 真实性能基准数据（对应任务书 9.3）

> 以下为本地 Node 22 + SQLite D1 + 二进制 R2 + WinterCG `CompressionStream` 环境下的实测端到端耗时（不含上游公网 LLM 推理网络延迟；生产环境总耗时 = 下表文档引擎耗时 + 模型 Token 生成耗时 + 公网 QQ 上传 RTT）：

| 基准场景 | 产出文件与体积 | 引擎生成+渲染质检耗时 | 全链路总耗时（含调度/存储/QQ协议编码投递） | 失败率 |
| --- | --- | --- | --- | --- |
| 测试一：2000 字学术课程报告 DOCX | `多模态深度学习导论课程报告.docx` (`7,952 B`) | `96 ms` | `199 ms` | `0%` |
| 测试二：课程报告 DOCX → PDF 转换 | `多模态深度学习导论课程报告.pdf` (`10,181 B`) | `18 ms`（结构化通道） | `36 ms` | `0%` |
| 测试三：10 页全版式 AI 创业路演 PPTX | `星澜智能Agent企业级路演.pptx` (`28,659 B`) | `136 ms`（含 10 页转 PDF 渲染核验） | `156 ms` | `0%` |
| 测试四：双 Sheet 带公式与图表经营分析 XLSX | `2026年度月度经营数据分析表.xlsx` (`7,700 B`) | `22 ms` | `52 ms` | `0%` |
| 测试五：读取上传 DOCX + 生成 PPTX + 转 PDF 双交付 | `.pptx` (`11,166 B`) + `.pdf` (`4,764 B`) | `69 ms` | `98 ms` | `0%` |
| 测试六：读取上传资料 + 四大格式全套生成 + 502 故障重试交付 | `.docx` (`6,288 B`) + `.pptx` (`9,464 B`) + `.xlsx` (`5,961 B`) + `.pdf` (`3,836 B`) | `118 ms`（四文件合计） | `378 ms`（含 1 次 502 退避重试） | `0%`（瞬时故障自动恢复） |

### 长任务状态查询与超时恢复能力
- `artifact.*` 单工具超时设定为 `10s–15s`，使常规单文件与四文件套系任务均可在 QFlareBot 24 秒内联事件预算内**当场秒级交付**；
- 当遇到超大文档或远程 Gotenberg 高负载导致剩余内联预算不足时，`runAgentLoop` 自动将消息上下文、已完成工具轨迹及待交付文件引用（`artifactId` + `artifactVersion`）持久化至 Durable Object 检查点并让出执行权，由下一轮 `cron.tick`（55 秒预算）无缝接续且通过 `{artifact_deliveries}` 幂等键确保已发送文件绝不重复发送；
- 用户或模型可随时调用 `artifact.get({ jobId })` 查询任意生成/转换任务的状态、耗时明细与错误诊断。
