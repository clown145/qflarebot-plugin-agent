/**
 * 渲染：长期记忆管理面板（记忆统计、向量索引状态、多维查询搜索、增删改、用户画像、提取策略）
 *
 * **这是浏览器要执行的纯 JS**，放在 TS 模板字符串里导出。
 * 不要在这里写 TypeScript 类型注解 —— 构建时不会剥离，浏览器拿到会语法错误。
 */
export const VIEW_MEMORY = `
/* ---------------------------------------------------------------- 渲染：长期记忆 */

const MEMORY_TYPE_LABEL = {
  core: '核心身份',
  semantic: '语义事实',
  episodic: '共同经历',
  preference: '个人偏好',
  relationship: '人物关系',
  procedural: '操作经验',
}

const MEMORY_SCOPE_LABEL = {
  user: '个人',
  group: '群共享',
  global: '全局',
}

const MEMORY_STATUS_LABEL = {
  active: '活跃',
  disabled: '已停用',
  superseded: '已替换',
  deleted: '已删除',
}

let memoryBusy = false

function renderMemory(keepPolicyInputs = false) {
  const mem = state.memory ?? {}
  const stats = mem.stats ?? {
    totalActive: 0,
    totalDisabled: 0,
    totalSuperseded: 0,
    userCount: 0,
    profileCount: 0,
    queuedConversations: 0,
  }
  const vec = mem.vectorIndex ?? {}
  const items = mem.items ?? []
  const profiles = mem.profiles ?? []

  // 1. 顶部指标卡
  const grid = $('memStatGrid')
  grid.innerHTML = ''
  const metrics = [
    ['活跃记忆', String(stats.totalActive ?? 0), '停用 ' + (stats.totalDisabled ?? 0) + ' · 旧版替换 ' + (stats.totalSuperseded ?? 0)],
    ['用户与画像', String(stats.userCount ?? 0) + ' / ' + String(stats.profileCount ?? 0), '已互动用户 / 已生成画像'],
    ['向量索引条目', String(vec.vectorStore?.indexedCount ?? 0), (vec.vectorStore?.provider ?? 'd1') + (vec.vectorStore?.available === false ? '（未就绪）' : '（就绪）')],
    ['待提取会话队列', String(stats.queuedConversations ?? 0), '由后台每分钟低频合并提取'],
  ]
  for (const [labelText, numText, subText] of metrics) {
    const card = document.createElement('div')
    card.className = 'stat-tile'
    const labelEl = document.createElement('div')
    labelEl.className = 'stat-label'
    labelEl.textContent = labelText
    const valEl = document.createElement('div')
    valEl.className = 'stat-value'
    valEl.textContent = numText
    const subEl = document.createElement('div')
    subEl.className = 'stat-sub'
    subEl.textContent = subText
    card.appendChild(labelEl)
    card.appendChild(valEl)
    card.appendChild(subEl)
    grid.appendChild(card)
  }

  // 向量索引与 Embedding 状态说明
  const emb = vec.embedding ?? { available: false, provider: 'none', model: 'none' }
  const vs = vec.vectorStore ?? { available: true, provider: 'd1', indexedCount: 0 }
  const vecBox = $('memVectorStatus')
  vecBox.innerHTML = ''
  const embBadge = document.createElement('span')
  embBadge.className = 'badge ' + (emb.available ? 'badge--success' : 'badge--warning')
  embBadge.textContent = emb.available
    ? 'Embedding: ' + emb.provider + ' (' + emb.model + ')'
    : 'Embedding 未启用（当前使用 BM25 + CJK N-gram 混合检索）'
  vecBox.appendChild(embBadge)

  const vsBadge = document.createElement('span')
  vsBadge.className = 'badge ' + (vs.available !== false ? 'badge--success' : 'badge--danger')
  vsBadge.textContent =
    'VectorStore: ' + vs.provider + ' · 已索引 ' + (vs.indexedCount ?? 0) + ' 条' + (vs.detail ? ' · ' + vs.detail : '')
  vecBox.appendChild(vsBadge)
  $('memReindexBtn').disabled = memoryBusy || !emb.available

  // 2. 记忆列表
  $('memCount').textContent = items.length ? '（当前展示 ' + items.length + ' 条）' : ''
  const listBox = $('memoryList')
  listBox.innerHTML = ''
  if (!items.length) {
    listBox.innerHTML =
      '<div class="empty">' +
        '<p class="empty-title">暂无匹配的长期记忆</p>' +
        '<p class="empty-desc">在 QQ 对话中说「小满，记住我最喜欢桂花酿」，或点击右上角「新增记忆」手动录入。</p>' +
      '</div>'
  } else {
    for (const item of items) {
      const off = item.status !== 'active'
      const row = document.createElement('div')
      row.className = 'item' + (off ? ' is-off' : '')

      const main = document.createElement('div')
      main.className = 'item-main'

      const contentEl = document.createElement('div')
      contentEl.className = 'item-title'
      contentEl.textContent = item.content
      main.appendChild(contentEl)

      const metaEl = document.createElement('div')
      metaEl.className = 'item-meta'
      metaEl.textContent =
        'ID: ' + item.id.slice(0, 8) +
        ' · 用户: ' + (item.userId || '-') +
        ' · 作用域: ' + (item.scopeId || item.scopeType) +
        ' · 更新于 ' + (item.updatedAtLocal || '')
      main.appendChild(metaEl)

      const tags = document.createElement('div')
      tags.className = 'item-tags'

      const typeBadge = document.createElement('span')
      typeBadge.className = 'badge badge--accent'
      typeBadge.textContent = MEMORY_TYPE_LABEL[item.memoryType] ?? item.memoryType
      tags.appendChild(typeBadge)

      const scopeBadge = document.createElement('span')
      scopeBadge.className = 'badge'
      scopeBadge.textContent = MEMORY_SCOPE_LABEL[item.scopeType] ?? item.scopeType
      tags.appendChild(scopeBadge)

      const statusBadge = document.createElement('span')
      statusBadge.className =
        'badge ' +
        (item.status === 'active'
          ? 'badge--success'
          : item.status === 'superseded'
            ? 'badge--warning'
            : '')
      statusBadge.textContent = MEMORY_STATUS_LABEL[item.status] ?? item.status
      tags.appendChild(statusBadge)

      const impBadge = document.createElement('span')
      impBadge.className = 'badge'
      impBadge.textContent = '重要度 ' + Math.round((item.importance ?? 0.5) * 100) + '%'
      tags.appendChild(impBadge)

      if (item.embeddingModel) {
        const vecTag = document.createElement('span')
        vecTag.className = 'badge badge--success'
        vecTag.textContent = '已向量化'
        tags.appendChild(vecTag)
      }

      main.appendChild(tags)
      row.appendChild(main)

      const actions = document.createElement('div')
      actions.className = 'card-actions'

      const editBtn = document.createElement('button')
      editBtn.className = 'qb-btn'
      editBtn.type = 'button'
      editBtn.textContent = '编辑'
      editBtn.addEventListener('click', () => void openMemoryEditor(item))
      actions.appendChild(editBtn)

      if (item.status === 'active' || item.status === 'disabled') {
        const toggleBtn = document.createElement('button')
        toggleBtn.className = 'qb-btn'
        toggleBtn.type = 'button'
        toggleBtn.textContent = item.status === 'active' ? '停用' : '启用'
        toggleBtn.addEventListener('click', () =>
          void toggleMemoryStatus(item.id, item.status === 'active' ? 'disabled' : 'active'),
        )
        actions.appendChild(toggleBtn)
      }

      const delBtn = document.createElement('button')
      delBtn.className = 'qb-btn'
      delBtn.type = 'button'
      delBtn.textContent = '删除'
      delBtn.addEventListener('click', async () => {
        const ok = await confirmAction({
          title: '删除长期记忆',
          text: '确定删除这条记忆并从向量索引彻底移除？内容：「' + item.content.slice(0, 60) + '」',
          confirmText: '删除',
          danger: true,
        })
        if (!ok) return
        try {
          await request('/api/memories/' + encodeURIComponent(item.id), { method: 'DELETE' })
          notify('记忆及向量索引已删除', 'success')
          await refreshMemories()
        } catch (e) {
          notify('删除失败：' + e.message, 'error')
        }
      })
      actions.appendChild(delBtn)

      row.appendChild(actions)
      listBox.appendChild(row)
    }
  }

  // 3. 用户画像表
  $('profileCount').textContent = profiles.length ? '（' + profiles.length + '）' : ''
  renderTable(
    $('profileRows'),
    profiles,
    [
      {
        key: 'userId',
        render: (row) => (row.nickname ? row.nickname + ' (' + row.userId + ')' : row.userId),
      },
      { key: 'roleTitle', render: (row) => row.roleTitle || '成员' },
      {
        key: 'summary',
        render: (row) => {
          const parts = []
          if (row.summary) parts.push(row.summary)
          if (Array.isArray(row.interests) && row.interests.length) {
            parts.push('喜好：' + row.interests.join('、'))
          }
          return parts.join(' | ') || '—'
        },
      },
      { key: 'updatedAtLocal' },
    ],
    '还没有生成用户画像。积累私聊对话后会在此展示用户特征摘要',
  )

  // 4. 记忆提取策略与向量配置表单
  if (!keepPolicyInputs && mem.settings) {
    const s = mem.settings
    setSwitch($('memPolicyEnabled'), s.enabled !== false)
    setSwitch($('memPolicyAutoExtract'), s.autoExtract !== false)
    setSwitch($('memPolicyExtractGroup'), Boolean(s.extractInGroup))
    $('memPolicyInterval').value = s.extractIntervalTurns ?? 4
    $('memPolicyMaxInject').value = s.maxInjectedMemories ?? 8
    $('memPolicyTokenBudget').value = s.tokenBudget ?? 900
    $('memEmbedProvider').value = s.embeddingProvider ?? 'auto'
    $('memEmbedModel').value = s.embeddingModel ?? '@cf/baai/bge-m3'
    $('memEmbedBaseUrl').value = s.embeddingConfig?.baseUrl ?? ''
    $('memEmbedApiKey').value = ''
    $('memEmbedApiKey').placeholder = s.embeddingConfig?.hasApiKey
      ? '已设置（留空不修改）'
      : 'sk-...（仅 openai_http 模式需要）'
    $('memVectorProvider').value = s.vectorProvider ?? 'd1'
    $('memVectorRestUrl').value =
      s.vectorProvider === 'vectorize-http'
        ? [s.vectorConfig?.accountId, s.vectorConfig?.indexName].filter(Boolean).join('/')
        : (s.vectorConfig?.restUrl ?? '')
    $('memVectorApiKey').value = ''
    $('memVectorApiKey').placeholder =
      s.vectorConfig?.hasApiToken || s.vectorConfig?.hasApiKey
        ? '已设置（留空不修改）'
        : 'Vectorize API Token 或 Supabase Service Key（d1 模式免填）'
  }

  notifyResize()
}

async function refreshMemories() {
  const params = new URLSearchParams()
  const search = ($('memFilterSearch').value ?? '').trim()
  const userId = ($('memFilterUser').value ?? '').trim()
  const scopeType = ($('memFilterScopeType').value ?? '').trim()
  const scopeId = ($('memFilterScopeId').value ?? '').trim()
  const memoryType = ($('memFilterType').value ?? '').trim()
  const status = ($('memFilterStatus').value ?? '').trim()
  if (search) params.set('search', search)
  if (userId) params.set('userId', userId)
  if (scopeType) params.set('scopeType', scopeType)
  if (scopeId) params.set('scopeId', scopeId)
  if (memoryType) params.set('memoryType', memoryType)
  if (status) params.set('status', status)

  const qs = params.toString()
  try {
    const data = await get('/api/memories' + (qs ? '?' + qs : ''))
    state.memory = data
    renderMemory(true)
  } catch (e) {
    notify('查询长期记忆失败：' + e.message, 'error')
  }
}

async function toggleMemoryStatus(id, status) {
  try {
    await postJson('/api/memories/' + encodeURIComponent(id) + '/status', { status })
    notify(status === 'active' ? '记忆已启用' : '记忆已停用并移出检索索引', 'success')
    await refreshMemories()
  } catch (e) {
    notify('状态切换失败：' + e.message, 'error')
  }
}

async function reindexMemoryVectors() {
  if (memoryBusy) return
  memoryBusy = true
  $('memReindexBtn').disabled = true
  $('memReindexBtn').textContent = '索引重建中…'
  try {
    const res = await postJson('/api/memories/reindex', {})
    notify('向量索引补建完成：处理 ' + (res.processed ?? 0) + ' 条，成功 ' + (res.synced ?? 0) + ' 条', 'success')
    await refreshMemories()
  } catch (e) {
    notify('重建向量索引失败：' + e.message, 'error')
  } finally {
    memoryBusy = false
    $('memReindexBtn').textContent = '重建向量索引'
    renderMemory(true)
  }
}

async function saveMemoryPolicySettings() {
  const vectorProvider = $('memVectorProvider').value
  const rawVectorTarget = ($('memVectorRestUrl').value ?? '').trim()
  const vectorConfig = {}
  if (vectorProvider === 'vectorize-http' && rawVectorTarget.includes('/')) {
    const parts = rawVectorTarget.split('/')
    vectorConfig.accountId = (parts[0] ?? '').trim()
    vectorConfig.indexName = parts.slice(1).join('/').trim()
  } else if (vectorProvider === 'pgvector-http' && rawVectorTarget) {
    vectorConfig.restUrl = rawVectorTarget
  }
  const vecKey = ($('memVectorApiKey').value ?? '').trim()
  if (vecKey) {
    if (vectorProvider === 'vectorize-http') vectorConfig.apiToken = vecKey
    else vectorConfig.apiKey = vecKey
  }

  const embKey = ($('memEmbedApiKey').value ?? '').trim()
  const embeddingConfig = {
    baseUrl: ($('memEmbedBaseUrl').value ?? '').trim(),
    ...(embKey ? { apiKey: embKey } : {}),
  }

  $('saveMemorySettingsBtn').disabled = true
  try {
    const res = await postJson('/api/memories/settings', {
      enabled: switchOn($('memPolicyEnabled')),
      autoExtract: switchOn($('memPolicyAutoExtract')),
      extractInGroup: switchOn($('memPolicyExtractGroup')),
      extractIntervalTurns: Number($('memPolicyInterval').value) || 4,
      maxInjectedMemories: Number($('memPolicyMaxInject').value) || 8,
      tokenBudget: Number($('memPolicyTokenBudget').value) || 900,
      embeddingProvider: $('memEmbedProvider').value,
      embeddingModel: ($('memEmbedModel').value ?? '').trim() || '@cf/baai/bge-m3',
      embeddingConfig,
      vectorProvider,
      vectorConfig,
    })
    state.memory = res
    renderMemory(false)
    notify('长期记忆策略已保存', 'success')
  } catch (e) {
    notify('保存记忆策略失败：' + e.message, 'error')
  } finally {
    $('saveMemorySettingsBtn').disabled = false
  }
}

async function openMemoryEditor(existing) {
  const isEdit = Boolean(existing?.id)
  const titleText = isEdit ? '编辑长期记忆' : '新增长期记忆'

  const mask = document.createElement('div')
  mask.className = 'modal-mask'

  const modal = document.createElement('div')
  modal.className = 'modal'
  modal.style.width = 'min(100%, 34rem)'
  modal.setAttribute('role', 'dialog')
  modal.setAttribute('aria-modal', 'true')
  modal.setAttribute('aria-label', titleText)

  const h3 = document.createElement('h3')
  h3.textContent = titleText
  modal.appendChild(h3)

  const p = document.createElement('p')
  p.textContent = isEdit
    ? '修改后将自动重新计算内容指纹并同步更新向量索引。'
    : '手动录入的记忆会立即进入权威存储与检索索引。'
  modal.appendChild(p)

  // 记忆类型
  const typeWrap = document.createElement('div')
  typeWrap.className = 'field'
  typeWrap.style.marginBottom = 'var(--qb-space-3)'
  const typeLabel = document.createElement('label')
  typeLabel.textContent = '记忆类别'
  const typeSelect = document.createElement('select')
  typeSelect.className = 'qb-input'
  for (const [val, label] of Object.entries(MEMORY_TYPE_LABEL)) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = label + ' (' + val + ')'
    if ((existing?.memoryType ?? 'semantic') === val) opt.selected = true
    typeSelect.appendChild(opt)
  }
  typeWrap.appendChild(typeLabel)
  typeWrap.appendChild(typeSelect)
  modal.appendChild(typeWrap)

  let scopeSelect = null
  let scopeIdInput = null
  let userIdInput = null

  if (!isEdit) {
    const scopeWrap = document.createElement('div')
    scopeWrap.className = 'field'
    scopeWrap.style.marginBottom = 'var(--qb-space-3)'
    const scopeLabel = document.createElement('label')
    scopeLabel.textContent = '隐私作用域'
    scopeSelect = document.createElement('select')
    scopeSelect.className = 'qb-input'
    for (const [val, label] of [
      ['global', '机器人全局记忆（所有会话可见，如门派背景/身份设定）'],
      ['user', '个人私密记忆（仅该用户在私聊可见，绝不泄露到群聊）'],
      ['group', '群聊共享记忆（仅指定群组内可见）'],
    ]) {
      const opt = document.createElement('option')
      opt.value = val
      opt.textContent = label
      scopeSelect.appendChild(opt)
    }
    scopeWrap.appendChild(scopeLabel)
    scopeWrap.appendChild(scopeSelect)
    modal.appendChild(scopeWrap)

    const targetWrap = document.createElement('div')
    targetWrap.className = 'field'
    targetWrap.style.marginBottom = 'var(--qb-space-3)'
    const targetLabel = document.createElement('label')
    targetLabel.textContent = '关联用户 OpenID 或作用域 ID（global 模式可留空）'
    userIdInput = document.createElement('input')
    userIdInput.className = 'qb-input mono-input'
    userIdInput.placeholder = '用户 openid（user 模式）或留空'
    scopeIdInput = document.createElement('input')
    scopeIdInput.className = 'qb-input mono-input'
    scopeIdInput.style.marginTop = 'var(--qb-space-2)'
    scopeIdInput.placeholder = '可选：精确作用域如 user:u1 / user:u1@group:g1 / group:g1'
    targetWrap.appendChild(targetLabel)
    targetWrap.appendChild(userIdInput)
    targetWrap.appendChild(scopeIdInput)
    modal.appendChild(targetWrap)
  }

  const contentWrap = document.createElement('div')
  contentWrap.className = 'field'
  contentWrap.style.marginBottom = 'var(--qb-space-3)'
  const contentLabel = document.createElement('label')
  contentLabel.textContent = '记忆内容（清晰完整的事实陈述）'
  const contentInput = document.createElement('textarea')
  contentInput.className = 'qb-textarea'
  contentInput.value = existing?.content ?? ''
  contentInput.placeholder = '例如：浩然酒中仙最喜欢喝桂花酿'
  contentWrap.appendChild(contentLabel)
  contentWrap.appendChild(contentInput)
  modal.appendChild(contentWrap)

  const errEl = document.createElement('p')
  errEl.className = 'field-error'
  errEl.setAttribute('role', 'alert')
  modal.appendChild(errEl)

  const actions = document.createElement('div')
  actions.className = 'modal-actions'
  const cancelBtn = document.createElement('button')
  cancelBtn.className = 'qb-btn'
  cancelBtn.type = 'button'
  cancelBtn.textContent = '取消'
  const saveBtn = document.createElement('button')
  saveBtn.className = 'qb-btn qb-btn--primary'
  saveBtn.type = 'button'
  saveBtn.textContent = '保存'
  actions.appendChild(cancelBtn)
  actions.appendChild(saveBtn)
  modal.appendChild(actions)
  mask.appendChild(modal)
  document.body.appendChild(mask)

  const releaseFocus = trapFocus(mask)
  const initialContent = contentInput.value
  let saving = false
  const releaseDraft = trackDialogDraft(mask, () => saving || contentInput.value !== initialContent)

  const close = () => {
    if (saving) return
    document.removeEventListener('keydown', onKey)
    releaseFocus()
    releaseDraft()
    mask.remove()
    notifyResize()
  }
  const onKey = (e) => {
    if (e.key === 'Escape' && modalStack.at(-1) === mask) {
      e.preventDefault()
      e.stopImmediatePropagation()
      close()
    }
  }
  document.addEventListener('keydown', onKey)
  cancelBtn.addEventListener('click', close)
  mask.addEventListener('click', (e) => { if (e.target === mask) close() })

  saveBtn.addEventListener('click', async () => {
    if (saving) return
    const text = contentInput.value.trim()
    if (!text) {
      errEl.textContent = '请填写记忆内容'
      contentInput.focus()
      return
    }
    saving = true
    saveBtn.disabled = true
    cancelBtn.disabled = true
    try {
      const payload = {
        ...(isEdit ? { id: existing.id } : {}),
        content: text,
        memoryType: typeSelect.value,
        ...(!isEdit && scopeSelect ? { scopeType: scopeSelect.value } : {}),
        ...(!isEdit && userIdInput?.value.trim() ? { userId: userIdInput.value.trim() } : {}),
        ...(!isEdit && scopeIdInput?.value.trim() ? { scopeId: scopeIdInput.value.trim() } : {}),
      }
      await postJson('/api/memories', payload)
      saving = false
      close()
      notify(isEdit ? '记忆已更新' : '记忆已新增', 'success')
      await refreshMemories()
    } catch (e) {
      errEl.textContent = '保存失败：' + e.message
    } finally {
      saving = false
      saveBtn.disabled = false
      cancelBtn.disabled = false
    }
  })

  contentInput.focus()
  notifyResize()
}
`
