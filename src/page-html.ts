/**
 * 管理页的 HTML 结构。
 *
 * 页内标签 + 五个面板（模型与人格 / 对话行为 / 工具 / 技能 / 运行数据）。
 * 一屏只做一件事，不用在一长条卡片里翻找。
 *
 * 结构上的约定（`page.test.ts` 守这些）：
 * - 标签与面板的 `data-tab` / `data-panel` 一一对应
 * - 每块内容在语义正确的面板里（「限额」属于对话行为，不是技能）
 * - 用 `<body class="qb-page">` 拿宿主的底色与字体基线
 */
export const PAGE_HTML_BODY = `
<div class="wrap">
  <header class="page-head">
    <h1 class="page-title">Agent</h1>
    <p class="page-sub">开关和选项自动保存；提示词与人格编辑后点击保存。</p>
    <div class="save-status-row"><span id="saveStatus" role="status" aria-live="polite">加载中…</span><button class="qb-btn" id="retrySave" type="button" hidden>重试</button></div>
  </header>

  <!-- 页内标签：记在 # 里，刷新和分享停在同一处 -->
  <div class="segmented" id="segmented" role="tablist" aria-label="分区">
    <span class="seg-thumb" id="segThumb" hidden></span>
    <button class="seg-btn" role="tab" id="tab-model" aria-controls="panel-model" tabindex="0" data-tab="model" type="button" aria-selected="true">模型与人格</button>
    <button class="seg-btn" role="tab" id="tab-behavior" aria-controls="panel-behavior" tabindex="-1" data-tab="behavior" type="button" aria-selected="false">对话行为</button>
    <button class="seg-btn" role="tab" id="tab-tools" aria-controls="panel-tools" tabindex="-1" data-tab="tools" type="button" aria-selected="false">工具</button>
    <button class="seg-btn" role="tab" id="tab-delivery" aria-controls="panel-delivery" tabindex="-1" data-tab="delivery" type="button" aria-selected="false">文件引擎</button>
    <button class="seg-btn" role="tab" id="tab-skills" aria-controls="panel-skills" tabindex="-1" data-tab="skills" type="button" aria-selected="false">技能</button>
    <button class="seg-btn" role="tab" id="tab-memory" aria-controls="panel-memory" tabindex="-1" data-tab="memory" type="button" aria-selected="false">长期记忆</button>
    <button class="seg-btn" role="tab" id="tab-mcp" aria-controls="panel-mcp" tabindex="-1" data-tab="mcp" type="button" aria-selected="false">MCP 服务</button>
    <button class="seg-btn" role="tab" id="tab-data" aria-controls="panel-data" tabindex="-1" data-tab="data" type="button" aria-selected="false">运行数据</button>
  </div>

  <!-- ==================== 模型与人格 ==================== -->
  <section class="panel is-active" data-panel="model" role="tabpanel" id="panel-model" aria-labelledby="tab-model">
    <div class="stack">
      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">模型</h2>
            <p class="card-desc">来自「LLM 接口」插件。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn" id="testBtn" type="button">测试连通性</button>
            <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="pingResult"></span>
          </div>
        </div>
        <div class="rows">
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">当前模型</p>
              <p class="setting-hint" id="modelHint">加载中…</p>
            </div>
            <div class="setting-control">
              <select class="qb-input" id="modelSelect" style="min-width: 12rem"></select>
            </div>
          </div>
        </div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">人格 <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="personaCount"></span></h2>
            <p class="card-desc">每个会话绑一套；不配则用系统提示词。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn qb-btn--primary" id="addPersona" type="button">新增人格</button>
            <button class="qb-btn" id="savePersonaList" type="button">保存</button>
          </div>
        </div>
        <div class="rows">
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">默认人格</p>
              <p class="setting-hint">会话没有专门绑定时用这套。</p>
            </div>
            <div class="setting-control">
              <select class="qb-input" id="defaultPersona" style="min-width: 10rem"></select>
            </div>
          </div>
        </div>
        <p class="qb-muted" id="personaState" role="status"></p><div id="personaList"></div>
      </section>
    </div>
  </section>

  <!-- ==================== 对话行为 ==================== -->
  <section class="panel" data-panel="behavior" role="tabpanel" id="panel-behavior" aria-labelledby="tab-behavior">
    <div class="stack">
      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">系统提示词</h2>
            <p class="card-desc">人格提示词会追加在它后面，不覆盖。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn qb-btn--primary" id="savePrompt" type="button">保存</button>
            <button class="qb-btn" id="resetPrompt" type="button">恢复配置值</button>
          </div>
        </div>
        <textarea class="qb-textarea" id="promptBox" aria-label="系统提示词" aria-describedby="promptState" placeholder="留空则用内置默认人格…"></textarea>
        <p class="qb-muted" style="font-size: var(--qb-text-xs); margin: var(--qb-space-2) 0 0" id="promptState"></p>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">群聊唤醒</h2>
            <p class="card-desc">群里只有 @ 它或以唤醒前缀开头才会回应。</p>
          </div>
        </div>
        <div class="rows">
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">唤醒前缀</p>
              <p class="setting-hint">非 @ 时以此开头的消息也会触发，前缀会被剥掉。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input mono-input" id="wakePrefix" style="width: 8rem" placeholder="/" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">单聊需要前缀才触发</p>
              <p class="setting-hint">关掉时私聊任何消息都会触发。</p>
            </div>
            <div class="setting-control">
              <button class="switch" id="friendPrefix" role="switch" aria-checked="false" aria-label="单聊需要前缀才触发" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">指令前缀</p>
              <p class="setting-hint">
                由宿主面板统一管理（命令命中后不会再进模型），这里不需要配。
              </p>
            </div>
            <div class="setting-control">
              <span class="badge">跟随面板</span>
            </div>
          </div>
        </div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">能力开关</h2>
            <p class="card-desc">额度全机器人共享，默认值偏保守。</p>
          </div>
        </div>
        <div class="rows">
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">工具调用</p>
              <p class="setting-hint">总开关。关掉就是纯聊天。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="enable_tools" role="switch" aria-checked="false" aria-label="工具调用" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">虚拟工作区</p>
              <p class="setting-hint">模型可读写工作区文件。未绑 R2 时走 D1 轻量模式（≤8KB 文本），绑了 R2 支持大文件。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="enable_vfs" role="switch" aria-checked="false" aria-label="虚拟工作区" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">动态定时任务</p>
              <p class="setting-hint">模型可以自己建提醒。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="enable_schedule" role="switch" aria-checked="false" aria-label="动态定时任务" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">技能</p>
              <p class="setting-hint">每轮注入技能目录，<code>/skill &lt;id&gt; &lt;任务&gt;</code> 激活后载入正文。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="enable_skills" role="switch" aria-checked="false" aria-label="技能" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">长期记忆</p>
              <p class="setting-hint">跨会话记住用户的偏好、经历、事实与人物关系，严格隔离私聊与群聊作用域。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="enable_memory" role="switch" aria-checked="false" aria-label="长期记忆" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">MCP 服务网关</p>
              <p class="setting-hint">连接管理员授权的远程 Streamable HTTP MCP 服务，自动发现并调用外部工具。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="enable_mcp" role="switch" aria-checked="false" aria-label="MCP 服务网关" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">记录工具调用</p>
              <p class="setting-hint">写进 D1，方便排障。会消耗写入额度。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="enable_audit" role="switch" aria-checked="false" aria-label="记录工具调用" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">单聊显示「正在输入」</p>
              <p class="setting-hint">仅单聊有效。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="show_typing" role="switch" aria-checked="false" aria-label="单聊显示正在输入" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">回复时 @ 说话人</p>
              <p class="setting-hint">
                「仅群聊」在群和频道里 @ 说话人，单聊不 @。多人同时提问时能一眼看出在回谁。
              </p>
            </div>
            <div class="setting-control">
              <select class="qb-input" id="replyMention" style="min-width: 8rem">
                <option value="off">关</option>
                <option value="group">仅群聊</option>
                <option value="always">总是</option>
              </select>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">群聊按成员隔离会话</p>
              <p class="setting-hint">
                打开后每个群成员拥有独立历史，互相看不到对方聊的内容；适合客服、多租户。
                关闭时整个群共享一段历史（默认）。
                <strong>切换后已有记忆查不到，等于所有人重新开始。</strong>
              </p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="isolate_sessions" role="switch" aria-checked="false" aria-label="群聊按成员隔离会话" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">让模型知道说话人 ID</p>
              <p class="setting-hint">
                提示词里带上说话人的 openid。开了模型才能区分群里不同的人；关掉时只给昵称。
                注意这不是 QQ 号——官方接口只给 openid，且按机器人隔离。
              </p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="expose_sender_id" role="switch" aria-checked="false" aria-label="让模型知道说话人 ID" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">让模型知道当前时间</p>
              <p class="setting-hint">模型没有时钟。关掉后它只能凭记忆猜日期。时间放在本轮消息里，不影响缓存。</p>
            </div>
            <div class="setting-control">
              <button class="switch" data-flag="expose_datetime" role="switch" aria-checked="false" aria-label="让模型知道当前时间" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">限额</h2>
            <p class="card-desc">改动即时保存。</p>
          </div>
        </div>
        <div class="rows">
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">单次最多模型步数</p>
              <p class="setting-hint">一步 = 一次模型调用。建议 8–12。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="maxSteps" min="1" max="30" style="width: 6rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">单次最多工具调用</p>
              <p class="setting-hint">失控的循环会烧光时长与 token。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="maxToolCalls" min="1" max="50" style="width: 6rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">历史条数</p>
              <p class="setting-hint">每次带多少条历史给模型。条数越多越贵。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="historyLimit" min="0" max="100" style="width: 6rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">模型调用超时</p>
              <p class="setting-hint">毫秒。默认 20000，接近事件预算 18 秒时容易走兜底。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="timeoutMs" min="1000" max="25000" step="1000" style="width: 7rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">时区</p>
              <p class="setting-hint">用于 time 工具和提示词里的当前时间。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input mono-input" id="timezone" style="width: 10rem" placeholder="Asia/Shanghai" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">上下文压缩</p>
              <p class="setting-hint">按「轮」丢弃最旧内容，工具调用与结果永远成对。</p>
            </div>
            <div class="setting-control">
              <select class="qb-input" id="contextCompression" style="width: 9rem">
                <option value="truncate">丢整轮（推荐）</option>
                <option value="off">不压缩</option>
                <option value="summary">摘要（多一次模型调用）</option>
              </select>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">压缩触发阈值</p>
              <p class="setting-hint">估算 token 超过它就开始压缩。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="maxContextTokens" min="1000" max="200000" step="1000" style="width: 7rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">每会话每分钟上限</p>
              <p class="setting-hint">防刷屏。0 = 不限。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="rateLimit" min="0" max="100" style="width: 6rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">内容安全关键词</p>
              <p class="setting-hint">入站与出站都查。留空 = 关闭。</p>
            </div>
            <div class="setting-control" style="flex-direction: column; align-items: stretch; min-width: 16rem">
              <div class="list-input" id="filterKeywords"></div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </section>

  <!-- ==================== 工具 ==================== -->
  <section class="panel" data-panel="tools" role="tabpanel" id="panel-tools" aria-labelledby="tab-tools">
    <section class="qb-card" style="padding: var(--qb-space-4)">
      <div class="card-head">
        <div>
          <h2 class="card-title">工具 <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="toolCount"></span></h2>
          <p class="card-desc">关掉的工具不会注册，模型看不到。</p>
        </div>
        <div class="card-actions">
          <button class="qb-btn" id="toolEnableAll" type="button">全部启用</button>
          <button class="qb-btn" id="toolDisableAll" type="button">全部关闭</button>
        </div>
      </div>
      <div class="field" style="margin-bottom: var(--qb-space-3)">
        <input class="qb-input" id="toolSearch" placeholder="按名字或描述过滤…" style="max-width: 20rem" />
      </div>
      <div id="toolList"></div>
    </section>
  </section>

  <!-- ==================== 文件引擎 ==================== -->
  <section class="panel" data-panel="delivery" role="tabpanel" id="panel-delivery" aria-labelledby="tab-delivery">
    <div class="stack">
      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">Xiaoman 文件引擎</h2>
            <p class="card-desc">统一管理 Word、PDF、PowerPoint、Excel 的生成与 QQ 交付配置。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn qb-btn--primary" id="deliveryConfigBtn" type="button">配置交付服务</button>
          </div>
        </div>
        <div class="stat-grid" id="deliverySummary"></div>
        <div id="deliveryConfigState" class="item-tags"></div>
        <p class="qb-muted">API Key 以密码形式保存，服务端不会向页面回传明文。连接状态将在配置后通过真实请求验证。</p>
      </section>
      <section class="qb-card" style="padding: var(--qb-space-4)">
        <h3 class="card-title">交付配置</h3>
        <p class="card-desc">配置项由 Artifact Engine 的 artifact.export 工具声明；保存后复用现有工具配置存储。</p>
        <div id="deliveryToolConfig"></div>
      </section>
    </div>
  </section>

  <!-- ==================== 技能 ==================== -->
  <section class="panel" data-panel="skills" role="tabpanel" id="panel-skills" aria-labelledby="tab-skills">
    <section class="qb-card" style="padding: var(--qb-space-4)">
      <div class="card-head">
        <div>
          <h2 class="card-title">技能 <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="skillCount"></span></h2>
          <p class="card-desc">每轮只注入目录，激活后才载入正文。</p>
        </div>
        <div class="card-actions">
          <button class="qb-btn qb-btn--primary" id="addSkill" type="button">新增技能</button>
        </div>
      </div>
      <div class="field" style="margin-bottom: var(--qb-space-3)">
        <input class="qb-input" id="skillSearch" placeholder="按 id 或描述过滤…" style="max-width: 20rem" />
      </div>
      <div id="skillList"></div>
    </section>
  </section>

  <!-- ==================== 长期记忆 ==================== -->
  <section class="panel" data-panel="memory" role="tabpanel" id="panel-memory" aria-labelledby="tab-memory">
    <div class="stack">
      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">记忆概览</h2>
            <p class="card-desc">D1 权威存储与可插拔向量索引状态。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn" id="memReindexBtn" type="button">重建向量索引</button>
            <button class="qb-btn" id="memRefreshBtn" type="button">刷新</button>
          </div>
        </div>
        <div class="stat-grid" id="memStatGrid"></div>
        <div class="item-tags" id="memVectorStatus"></div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">长期记忆 <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="memCount"></span></h2>
            <p class="card-desc">按用户、群组作用域或类别检索、编辑与删除记忆。删除会同步清理向量索引。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn qb-btn--primary" id="addMemoryBtn" type="button">新增记忆</button>
          </div>
        </div>
        <div class="filter-bar">
          <input class="qb-input" id="memFilterSearch" placeholder="搜索记忆文本…" aria-label="搜索记忆文本" />
          <input class="qb-input mono-input" id="memFilterUser" placeholder="按用户 OpenID 过滤…" aria-label="按用户过滤" />
          <select class="qb-input" id="memFilterScopeType" aria-label="按作用域类型过滤">
            <option value="">全部作用域</option>
            <option value="user">个人 (user)</option>
            <option value="group">群共享 (group)</option>
            <option value="global">全局 (global)</option>
          </select>
          <input class="qb-input mono-input" id="memFilterScopeId" placeholder="群组/作用域 ID (如 group:g1)" aria-label="按作用域 ID 过滤" />
          <select class="qb-input" id="memFilterType" aria-label="按记忆类别过滤">
            <option value="">全部类别</option>
            <option value="preference">个人偏好</option>
            <option value="semantic">语义事实</option>
            <option value="episodic">共同经历</option>
            <option value="relationship">人物关系</option>
            <option value="procedural">操作经验</option>
            <option value="core">核心身份</option>
          </select>
          <select class="qb-input" id="memFilterStatus" aria-label="按记忆状态过滤">
            <option value="active">仅活跃</option>
            <option value="disabled">已停用</option>
            <option value="superseded">已被新偏好替换</option>
            <option value="all">全部状态</option>
          </select>
          <button class="qb-btn" id="memQueryBtn" type="button">查询</button>
        </div>
        <div id="memoryList"></div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">用户画像 <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="profileCount"></span></h2>
            <p class="card-desc">从私聊互动中提炼的人物称呼、摘要与兴趣标签。</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>用户</th><th>关系角色</th><th>画像摘要与喜好</th><th>更新时间</th></tr></thead>
            <tbody id="profileRows"></tbody>
          </table>
        </div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">记忆提取策略</h2>
            <p class="card-desc">采用显式即时提取 + 后台低频合并队列，避免普通群聊消息频繁调用模型。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn qb-btn--primary" id="saveMemorySettingsBtn" type="button">保存策略</button>
          </div>
        </div>
        <div class="rows">
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">启用记忆引擎存储与召回</p>
              <p class="setting-hint">关闭后暂停一切记忆注入与后台提取。</p>
            </div>
            <div class="setting-control">
              <button class="switch" id="memPolicyEnabled" role="switch" aria-checked="true" aria-label="启用记忆引擎存储与召回" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">对话后台自动提取</p>
              <p class="setting-hint">开启后将有长期价值的对话放入队列低频提取；关闭后仅响应「记住…」与模型工具写入。</p>
            </div>
            <div class="setting-control">
              <button class="switch" id="memPolicyAutoExtract" role="switch" aria-checked="true" aria-label="对话后台自动提取" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">群聊自动提取</p>
              <p class="setting-hint">默认关以节省群聊配额（群内显式说「小满，记住…」仍会即时响应）。</p>
            </div>
            <div class="setting-control">
              <button class="switch" id="memPolicyExtractGroup" role="switch" aria-checked="false" aria-label="群聊自动提取" type="button">
                <span class="switch-track"><span class="switch-knob"></span></span>
              </button>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">异步提取批处理轮数</p>
              <p class="setting-hint">累积多少轮有价值的对话后合并调用一次提取模型（1–20）。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="memPolicyInterval" min="1" max="20" style="width: 6rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">每轮最大注入记忆条数</p>
              <p class="setting-hint">按相关性、重要度与时间衰减重排后最多带入几条（1–20）。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="memPolicyMaxInject" min="1" max="20" style="width: 6rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">长期记忆 Token 预算</p>
              <p class="setting-hint">严格限制注入本轮上下文的长期记忆体积（200–4000）。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input" type="number" id="memPolicyTokenBudget" min="200" max="4000" step="100" style="width: 7rem" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">Embedding 提供方</p>
              <p class="setting-hint"><code>auto</code> 优先使用 Workers AI 绑定，未绑定时自动降级为 BM25 + CJK 检索。</p>
            </div>
            <div class="setting-control">
              <select class="qb-input" id="memEmbedProvider" style="min-width: 11rem">
                <option value="auto">自动探测 (Workers AI 优先)</option>
                <option value="workers-ai">Cloudflare Workers AI</option>
                <option value="openai-http">OpenAI 兼容 HTTP 接口</option>
                <option value="none">关闭向量 (仅关键词混合检索)</option>
              </select>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">Embedding 模型名</p>
              <p class="setting-hint">默认 <code>@cf/baai/bge-m3</code> 或 <code>text-embedding-3-small</code>。</p>
            </div>
            <div class="setting-control">
              <input class="qb-input mono-input" id="memEmbedModel" style="width: 14rem" placeholder="@cf/baai/bge-m3" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">远程 Embedding 接口与密钥</p>
              <p class="setting-hint">仅 <code>openai_http</code> 模式使用。密钥只写不回显。</p>
            </div>
            <div class="setting-control" style="flex-wrap: wrap">
              <input class="qb-input mono-input" id="memEmbedBaseUrl" style="width: 13rem" placeholder="https://api.openai.com/v1" />
              <input class="qb-input mono-input" type="password" id="memEmbedApiKey" style="width: 13rem" placeholder="API Key" />
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">Vector Store 后端</p>
              <p class="setting-hint">默认 <code>d1</code> 零外部依赖开箱即用；也可切换远程 Vectorize 或 Supabase pgvector。</p>
            </div>
            <div class="setting-control">
              <select class="qb-input" id="memVectorProvider" style="min-width: 11rem">
                <option value="d1">内置 Cloudflare D1 向量表</option>
                <option value="vectorize-http">Cloudflare Vectorize (REST)</option>
                <option value="pgvector-http">Supabase / PostgreSQL pgvector</option>
              </select>
            </div>
          </div>
          <div class="setting-row">
            <div class="setting-text">
              <p class="setting-label">远程向量库地址与凭证</p>
              <p class="setting-hint">Vectorize 填 <code>accountId/indexName</code>；pgvector 填 REST URL。密钥只写不回显。</p>
            </div>
            <div class="setting-control" style="flex-wrap: wrap">
              <input class="qb-input mono-input" id="memVectorRestUrl" style="width: 13rem" placeholder="d1 模式免填" />
              <input class="qb-input mono-input" type="password" id="memVectorApiKey" style="width: 13rem" placeholder="Token / Key" />
            </div>
          </div>
        </div>
      </section>
    </div>
  </section>

  <!-- ==================== MCP 服务 ==================== -->
  <section class="panel" data-panel="mcp" role="tabpanel" id="panel-mcp" aria-labelledby="tab-mcp">
    <div class="stack">
      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">MCP 服务 <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="mcpServerCount"></span></h2>
            <p class="card-desc">管理远程 Streamable HTTP MCP Server：配置鉴权、启停开关并执行真实协议握手与工具发现。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn" id="refreshMcpBtn" type="button">刷新</button>
            <button class="qb-btn qb-btn--primary" id="addMcpServerBtn" type="button">新增 MCP 服务</button>
          </div>
        </div>
        <div id="mcpServerList"></div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">可用工具 <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="mcpToolCount"></span></h2>
            <p class="card-desc">已发现的 MCP 工具自动转换为 Function Calling 格式接入统一工具中心，可按工具单独控制权限与确认策略。</p>
          </div>
        </div>
        <div class="filter-bar">
          <select class="qb-input" id="mcpToolServerFilter" aria-label="按 MCP 服务过滤工具">
            <option value="">全部 MCP 服务</option>
          </select>
          <input class="qb-input" id="mcpToolSearch" placeholder="按工具名或描述过滤…" aria-label="搜索 MCP 工具" />
        </div>
        <div id="mcpToolList"></div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">调用记录</h2>
            <p class="card-desc">最近 40 条远程 MCP 工具调用状态、耗时与故障隔离详情。</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>时间</th><th>服务 / 工具</th><th>状态</th><th class="num">耗时</th><th>结果摘要 / 错误信息</th></tr></thead>
            <tbody id="mcpLogRows"></tbody>
          </table>
        </div>
      </section>
    </div>
  </section>

  <!-- ==================== 运行数据 ==================== -->
  <section class="panel" data-panel="data" role="tabpanel" id="panel-data" aria-labelledby="tab-data">
    <div class="stack">
      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">会话</h2>
            <p class="card-desc">绑过人格的会话列在这里，可以直接改。</p>
          </div>
        </div>
        <div class="field" style="margin-bottom: var(--qb-space-3)">
          <input class="qb-input" id="convSearch" placeholder="按会话 id 过滤…" style="max-width: 20rem" />
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>会话</th><th>人格</th><th>更新时间</th><th></th></tr></thead>
            <tbody id="convRows"></tbody>
          </table>
        </div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">定时任务 <span class="qb-muted" style="font-size: var(--qb-text-xs)" id="scheduleCount"></span></h2>
            <p class="card-desc">模型按你的要求建的提醒。</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>触发时间</th><th>会话</th><th>内容</th><th>重复</th></tr></thead>
            <tbody id="scheduleRows"></tbody>
          </table>
        </div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">工具调用</h2>
            <p class="card-desc" id="auditHint">需要打开「记录工具调用」才会收集。</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>时间</th><th>工具</th><th>状态</th><th class="num">耗时</th></tr></thead>
            <tbody id="auditRows"></tbody>
          </table>
        </div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">最近 14 天</h2>
            <p class="card-desc">一天一行，写入量不随消息数增长。</p>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>日期</th><th class="num">对话</th><th class="num">失败</th><th class="num">工具调用</th><th class="num">输入 / 缓存</th></tr></thead>
            <tbody id="stats"></tbody>
          </table>
        </div>
      </section>

      <section class="qb-card" style="padding: var(--qb-space-4)">
        <div class="card-head">
          <div>
            <h2 class="card-title">覆盖状态</h2>
            <p class="card-desc">本页改过的项存在插件自己的存储里，覆盖面板配置。</p>
          </div>
          <div class="card-actions">
            <button class="qb-btn" id="resetAll" type="button">全部恢复成配置值</button>
          </div>
        </div>
        <p class="qb-muted" style="font-size: var(--qb-text-xs); margin: 0" id="overrideState"></p>
      </section>
    </div>
  </section>
</div>
`
