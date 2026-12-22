# 小满 Skills Engine V1.0 — Skill 编写与安全规范

## 1. 规范定位：Skills 不等于 Tools

在小满架构中，**Skill（专业技能）** 与 **Tool（执行工具）** 职责严格分离：
- **Skill** 定义「专业领域认知框架、章节组织逻辑、视觉排版准则与核查清单」（例如 `business-analyst` 规定商业分析必须包含核心假设、单元经济模型与风险敏感性矩阵；`pptx` 规定每页不超过 5 条要点、标题直给核心结论）；
- **Tool**（如 `artifact.create`、`artifact.convert`）负责将规划好的结构化规格编译成经过质检的真实二进制文档。

---

## 2. 目录结构与 Agent Skills 开放规范兼容

兼容 [Agent Skills 开放规范](https://github.com/agentskills/agentskills)，逻辑目录树如下：

```text
skills/
├── document/
│   ├── SKILL.md
│   ├── docx/
│   │   ├── SKILL.md
│   │   ├── references/
│   │   ├── scripts/
│   │   └── assets/
│   ├── pdf/
│   │   ├── SKILL.md
│   │   └── references/
│   ├── pptx/
│   │   ├── SKILL.md
│   │   └── references/
│   └── xlsx/
│       ├── SKILL.md
│       └── references/
├── academic-writer/
│   └── SKILL.md
├── business-analyst/
│   └── SKILL.md
└── research-assistant/
    └── SKILL.md
```

存储映射：
- 内置技能静态编译于 `src/skills/builtin.ts`（零冷启动 D1 查询开销）；
- 管理员通过现有管理后台「技能」页新增或覆盖的自定义技能持久化在 D1 `{skills}` + `{skill_meta}` + `{skill_resources}` 表中，不重复建设第二套管理后台。

---

## 3. `SKILL.md` YAML Frontmatter 字段规范

```markdown
---
name: 商业分析师
description: 采用金字塔原理、MECE 拆解与财务指标体系撰写商业计划书、路演大纲与经营分析报告。
category: domain
scenarios:
  - 制作商业计划书与融资路演 PPT
  - 月度/季度经营数据分析与财务预算建模
triggers:
  - 商业计划
  - 商业分析
  - 路演
  - 经营数据
formats:
  - docx
  - pptx
  - xlsx
permissions:
  - read
  - write
license: MIT
version: 1.0.0
author: xiaoman-team
---

# 商业分析执行准则

1. **结论先行（金字塔原理）**：每一章节标题或每一页 PPT 标题必须直接给出量化判断，而非模糊名词。
2. **数据闭环**：引用用户上传资料中的数据时，先通过 `artifact.read` 提取原文表格，核对口径一致后再写入目标文件。
```

字段说明：
- `name`（必填）：技能显示名称（≤ 64 字符）；
- `description`（必填）：一句话职责说明（Layer 1 目录仅展示前 120 字符）；
- `category`：`format`（文档格式规范）| `domain`（专业领域方法论）| `orchestrator`（总控）| `general`（通用）；
- `scenarios` / `triggers` / `formats`：供 `SkillSelector` 进行毫秒级自动组合匹配；
- `permissions`：声明该技能所需的最小权限集合。

---

## 4. 三级渐进式披露（Progressive Disclosure）

严禁在每次对话中将全部 `SKILL.md`、参考资料与脚本一次性塞入上下文：

1. **第一层（Layer 1 — Metadata）**：
   - 仅包含 `id`、`name`、`description`、`scenarios`、`permissions`；
   - 仅在 `enable_skills` 开启时合并入 `system` 消息静态前缀（最多 40 条），跨轮完全稳定，零前缀缓存击穿。
2. **第二层（Layer 2 — `SKILL.md` 正文）**：
   - 当 `SkillSelector` 根据用户自然语言自动命中最小充分技能集合（例如「帮我做一份 10 页 AI 创业路演 PPT」→ 自动组合 `business-analyst + pptx`），或模型主动调用 `skills.activate` 时才加载；
   - 仅附在当轮 `user` 消息的 `<active_skill>…</active_skill>` 块中，历史回放自动剥离。
3. **第三层（Layer 3 — `Resources`）**：
   - 位于 `references/`、`scripts/`、`assets/`、`templates/` 下的深度规范或模板；
   - 仅在模型确有需要、显式调用 `skills.get({ id, resource: "references/..." })` 时才单篇读取。

---

## 5. 五级权限体系与外部技能包安全审查

### 5.1 权限等级定义
| 权限 | 允许行为 | 默认授予范围 |
| --- | --- | --- |
| `read` | 读取技能 `SKILL.md` 与 `references/`、`assets/`、`templates/` | 普通会话成员（受人格 `allowedSkills` 白名单约束） |
| `execute` | 在零特权沙箱内渲染 `scripts/*.json` 声明式模板脚本 | 普通会话成员 |
| `write` | 指导 Agent 调用受用户隔离保护的 `artifact.*` 生成文件 | 普通会话成员（文件严格绑定本人 `user_id`） |
| `external` | 指导调用已获管理员授权的外部检索/转换能力 | 群管理员 / 单聊授权会话 |
| `admin` | 安装、覆盖、停用或删除全局 Skill 包 | 仅限 Bot 管理员 / 管理后台 |

### 5.2 外部 Skill 导入安全红线 (`auditSkillPackage`)
外部导入的技能包必须通过四道自动安检方可入库：
1. **来源校验**：`sourceUri` 必须为公网 `https://` 地址，内网 / 回环 / 云元数据地址一律按 SSRF 拦截；
2. **许可证白名单**：外部技能必须声明开源兼容许可证（`MIT`、`Apache-2.0`、`BSD-2-Clause`、`BSD-3-Clause`、`ISC`、`CC-BY-4.0`、`CC0-1.0`、`Unlicense`）；
3. **提示注入防护**：正文严禁包含伪造的 `</active_skill>`、`</system_reminder>` 等越权闭合标签；
4. **零任意代码/Shell 执行**：严禁在 `scripts/` 中夹带 `.sh` / `.bat` / `.ps1` / `.exe`、`child_process`、`process.env`、`Deno.env`、`eval()`、`new Function()`。仅允许无副作用的声明式 JSON 模板脚本在 `runSandboxedSkillScript` 中运行，完全隔离环境变量、密钥与其他用户文件。
