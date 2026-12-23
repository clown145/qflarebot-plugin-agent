# 小满 Artifact Engine V1.0 + Skills Engine V1.0 部署运维文档

## 1. 部署拓扑概览

系统采用「**Cloudflare 边缘无状态核心 + 独立容器化重型渲染服务**」分离部署架构：

1. **主运行时（Cloudflare Workers + D1 + R2 + Durable Objects）**：
   - 承载 QFlareBot 宿主、`qflarebot-plugin-agent`（Agent Runtime、Skills Engine V1.0、Artifact Engine V1.0 四大纯 WinterCG Provider、质检调度与 QQ 文件交付）。
2. **独立转换与视觉渲染服务（`services/artifact-worker/`，可选高保真增强）**：
   - 独立部署在 Docker / 云主机 / Cloud Run / Fly.io / Railway 上；
   - 内含 **Gotenberg 8 + LibreOffice + 开源中文字体（Noto Sans CJK / 文泉驿微米黑）+ Poppler `pdftoppm`**，负责高保真 Office → PDF 转换与 PDF 页面 PNG 渲染截图；
   - 若未部署独立服务，Worker 自动使用内置结构化中文 PDF 渲染通道完成转换与校验，绝不阻塞基础交付能力。

---

## 2. Cloudflare 资源配置（Workers / D1 / R2）

### 2.1 绑定要求
在 QFlareBot 宿主 Worker 的 `wrangler.jsonc` 中确保已绑定：
- **D1 数据库（`DB`）**：存储会话状态、长期记忆、Skills 扩展元数据及 `{artifacts}`、`{artifact_versions}`、`{artifact_jobs}`、`{artifact_deliveries}`；
- **R2 存储桶（`R2`，强烈推荐生产环境绑定）**：存储生成的 DOCX / PDF / PPTX / XLSX 二进制文件、预览 PNG 与 24 小时临时对象。
  > **安全要求**：R2 存储桶必须保持**完全私有（Private Bucket）**，严禁绑定公开访问自定义域名或开启 `r2.dev` 公共访问！所有文件仅由 `ArtifactDelivery` 在校验 `user_id` 后通过 QQ 官方富媒体上传通道点对点投递。
- **Cron Triggers**：保持每分钟 `* * * * *` 定时触发，以驱动滞留任务检查点接续及每 10 分钟一次的 **7 天正式文件过期清理 / 24 小时临时文件清理**。

### 2.2 构建与发布插件
在 `qflarebot-plugin-agent` 仓库根目录执行：

```bash
# 1. 构建并同步 manifest.json（校验零 Node 原生依赖残留）
npm run sync

# 2. 执行全量类型检查与自动化测试
npm run typecheck
npm test

# 3. 通过 qqbot-plugin CLI 推送或打包安装到 QFlareBot
npx qqbot-plugin build
```

数据库表会在插件 `onInstall` 与每次冷启动 `onBoot` 时自动幂等创建（`SCHEMA_STATEMENTS` + `applyArtifactMigrations`），无需手工执行 SQL 脚本。如需回滚新增的 Artifact 数据表，可调用 `src/artifacts/migrations.ts` 中的 `rollbackArtifactMigrations(db)`。

---

## 3. 独立 Artifact Worker + Gotenberg 部署（Docker Compose）

重型 LibreOffice 与 Chromium 严禁塞入 Cloudflare Worker，统一通过 `services/artifact-worker/` 独立容器编排部署：

### 3.1 启动服务

```bash
cd services/artifact-worker

# 设置高强度 Bearer 鉴权密钥（Worker 调用时通过 Authorization 头携带）
export ARTIFACT_WORKER_API_KEY="replace-with-strong-random-token"

# 一键启动 Gotenberg 8 与 Xiaoman Artifact Worker
docker compose up -d --build

# 健康检查
curl -fsS http://127.0.0.1:8789/healthz
```

### 3.2 服务特性与环境变量
| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `8789` | Artifact Worker HTTP 监听端口 |
| `GOTENBERG_URL` | `http://gotenberg:3000` | 内网关联的 Gotenberg 8 容器地址 |
| `ARTIFACT_WORKER_API_KEY` | 空（生产必填） | Bearer Token 鉴权密钥，防止公网未授权调用 |
| `MAX_UPLOAD_BYTES` | `20971520` (20 MB) | 单次转换/渲染最大上传字节数 |
| `TEMP_DIR` | `/tmp/xiaoman-artifact-worker` | 容器内临时渲染目录（每次请求结束后即时删除，且后台定时清理超过 **24 小时** 的残留临时文件） |

### 3.3 在 QFlareBot 管理后台接入独立转换服务
1. 打开 QFlareBot 管理面板 → **Agent 插件 → 工具（Tools）** 标签页；
2. 找到 **`artifact.convert`（文档格式转换）** → 点击 **配置**；
3. 填写：
   - **Artifact Worker 服务地址**：`https://artifact-worker.your-domain.com`（须为公网 HTTPS 域名，Worker 内置 SSRF 防护默认拒绝内网 IP）；
   - **Gotenberg 服务地址**（可选备用）：`https://gotenberg.your-domain.com`；
   - **转换服务 API Key**：与容器 `ARTIFACT_WORKER_API_KEY` 一致的密钥；
4. 在 **Agent 插件 → 对话行为 / 设置** 中确认：
   - `启用工具调用 (enable_tools)`：**开启**
   - `启用专业文件生成与交付 (enable_artifacts)`：**开启**（默认已开启）
   - `启用技能 (enable_skills)`：**开启**（开启后每轮向模型展示第一层专业技能目录，并支持 `/skill` 指令）。

---

## 4. 真实 QQ 对话验收清单

完成部署后，在已授权的 QQ 群（@机器人）或私聊中发送以下指令完成线上真机验收：

1. **单句自动选技能生成 Word**：「小满，帮我生成一份 2000 字的课程报告。」→ 验证群内/私聊直接收到 `.docx` 文件卡片且排版正常；
2. **上下文转换 PDF**：「将刚才的 Word 转成 PDF。」→ 验证收到 `.pdf` 文件且中文字体无乱码；
3. **10 页路演 PPT**：「帮我做一份 10 页的 AI 创业路演 PPT。」→ 验证收到 10 页 `.pptx` 且无文字溢出或重叠；
4. **多 Sheet 公式图表 Excel**：「帮我制作一份月度经营数据分析表。」→ 验证收到 `.xlsx` 且桌面 Excel 打开公式与图表正常；
5. **上传资料四格式全套交付**：在 QQ 发送一份业务资料文件并引用/附言「小满，请根据我上传的资料，帮我制作一份专业的商业分析报告，分别生成 Word、PDF、PPT 和 Excel 四种文件。」→ 验证小满先读取资料，随后连续将 `.docx`、`.pdf`、`.pptx`、`.xlsx` 四份正式文件发回 QQ 会话。
