/**
 * 渲染：MCP 服务管理面板（远程 Streamable HTTP 服务配置、鉴权、连接测试、工具发现与权限控制、调用日志）
 *
 * **这是浏览器要执行的纯 JS**，放在 TS 模板字符串里导出。
 * 不要在这里写 TypeScript 类型注解 —— 构建时不会剥离，浏览器拿到会语法错误。
 */
export const VIEW_MCP = `
/* ---------------------------------------------------------------- 渲染：MCP 服务 */

const MCP_PERMISSION_LABELS = {
  0: 'Lv.0 禁用',
  1: 'Lv.1 公开只读',
  2: 'Lv.2 普通成员',
  3: 'Lv.3 受信操作',
  4: 'Lv.4 群管理员',
  5: 'Lv.5 需确认高危',
}

const MCP_SIDE_EFFECT_LABELS = {
  none: '无副作用（只读）',
  workspace_write: '工作区写入',
  external_write: '外部写入（需幂等保护）',
  dangerous: '危险操作',
}

let mcpBusy = false

function renderMcp() {
  const mcp = state.mcp ?? {}
  const servers = mcp.servers ?? []
  const tools = mcp.tools ?? []
  const logs = mcp.logs ?? []

  // 1. 服务列表
  $('mcpServerCount').textContent = servers.length ? '（' + servers.length + '）' : ''
  const serverBox = $('mcpServerList')
  serverBox.innerHTML = ''

  // 更新工具筛选下拉中的服务列表
  const filterSelect = $('mcpToolServerFilter')
  const prevFilter = filterSelect.value
  filterSelect.innerHTML = ''
  const allOpt = document.createElement('option')
  allOpt.value = ''
  allOpt.textContent = '全部 MCP 服务'
  filterSelect.appendChild(allOpt)
  for (const srv of servers) {
    const opt = document.createElement('option')
    opt.value = srv.id
    opt.textContent = srv.name + ' (' + srv.id + ')'
    if (srv.id === prevFilter) opt.selected = true
    filterSelect.appendChild(opt)
  }

  if (!servers.length) {
    serverBox.innerHTML =
      '<div class="empty">' +
        '<p class="empty-title">还没有配置远程 MCP 服务</p>' +
        '<p class="empty-desc">点击右上角「新增 MCP 服务」接入符合 Streamable HTTP 协议的外部工具服务（如 GitHub MCP）。</p>' +
      '</div>'
  } else {
    for (const srv of servers) {
      const row = document.createElement('div')
      row.className = 'item' + (!srv.enabled ? ' is-off' : '')

      const main = document.createElement('div')
      main.className = 'item-main'

      const title = document.createElement('div')
      title.className = 'item-title'
      title.textContent = srv.name + ' (' + srv.id + ')'
      main.appendChild(title)

      const endpointEl = document.createElement('div')
      endpointEl.className = 'item-meta'
      endpointEl.textContent = srv.endpoint
      main.appendChild(endpointEl)

      if (srv.lastError) {
        const errMeta = document.createElement('div')
        errMeta.className = 'field-error'
        errMeta.style.fontSize = 'var(--qb-text-xs)'
        errMeta.textContent = '最近错误：' + srv.lastError
        main.appendChild(errMeta)
      }

      const tags = document.createElement('div')
      tags.className = 'item-tags'

      const statusBadge = document.createElement('span')
      statusBadge.className =
        'badge ' +
        (srv.lastStatus === 'healthy'
          ? 'badge--success'
          : srv.lastStatus === 'failed'
            ? 'badge--danger'
            : 'badge--warning')
      statusBadge.textContent =
        srv.lastStatus === 'healthy'
          ? '已握手' + (srv.protocolVersion ? ' · ' + srv.protocolVersion : '')
          : srv.lastStatus === 'failed'
            ? '连接异常'
            : '未测试'
      tags.appendChild(statusBadge)

      const authBadge = document.createElement('span')
      authBadge.className = 'badge'
      authBadge.textContent =
        srv.auth?.type === 'none'
          ? '无鉴权'
          : '鉴权: ' + srv.auth?.type + (srv.auth?.hasSecret ? '（密钥已保存）' : '（未填密钥）')
      tags.appendChild(authBadge)

      const countForServer = tools.filter((t) => t.serverId === srv.id).length
      const toolCountBadge = document.createElement('span')
      toolCountBadge.className = 'badge'
      toolCountBadge.textContent = '已发现工具 ' + countForServer + ' 个'
      tags.appendChild(toolCountBadge)

      const limitBadge = document.createElement('span')
      limitBadge.className = 'badge'
      limitBadge.textContent = '超时 ' + srv.timeoutMs + 'ms · 单轮上限 ' + srv.maxCallsPerRun + ' 次'
      tags.appendChild(limitBadge)

      main.appendChild(tags)
      row.appendChild(main)

      const actions = document.createElement('div')
      actions.className = 'card-actions'

      const testBtn = document.createElement('button')
      testBtn.className = 'qb-btn'
      testBtn.type = 'button'
      testBtn.disabled = mcpBusy
      testBtn.textContent = '测试连接'
      testBtn.addEventListener('click', () => void testMcpServer(srv.id, testBtn))
      actions.appendChild(testBtn)

      const editBtn = document.createElement('button')
      editBtn.className = 'qb-btn'
      editBtn.type = 'button'
      editBtn.textContent = '编辑'
      editBtn.addEventListener('click', () => void openMcpServerModal(srv))
      actions.appendChild(editBtn)

      const delBtn = document.createElement('button')
      delBtn.className = 'qb-btn'
      delBtn.type = 'button'
      delBtn.textContent = '删除'
      delBtn.addEventListener('click', async () => {
        const ok = await confirmAction({
          title: '删除 MCP 服务',
          text: '确定删除「' + srv.name + '」及其已发现的全部工具缓存？',
          confirmText: '删除',
          danger: true,
        })
        if (!ok) return
        try {
          await request('/api/mcp/servers/' + encodeURIComponent(srv.id), { method: 'DELETE' })
          notify('MCP 服务已删除', 'success')
          await refreshMcp()
          await load()
        } catch (e) {
          notify('删除失败：' + e.message, 'error')
        }
      })
      actions.appendChild(delBtn)

      const sw = document.createElement('button')
      sw.className = 'switch'
      sw.type = 'button'
      sw.setAttribute('role', 'switch')
      sw.setAttribute('aria-label', '启用 MCP 服务 ' + srv.name)
      setSwitch(sw, srv.enabled)
      sw.innerHTML = '<span class="switch-track"><span class="switch-knob"></span></span>'
      sw.addEventListener('click', async () => {
        const next = !switchOn(sw)
        setSwitch(sw, next)
        try {
          await postJson('/api/mcp/servers/' + encodeURIComponent(srv.id) + '/toggle', { enabled: next })
          notify(next ? '已启用 ' + srv.name : '已停用 ' + srv.name, 'success')
          await refreshMcp()
          await load()
        } catch (e) {
          setSwitch(sw, !next)
          notify('切换失败：' + e.message, 'error')
        }
      })
      actions.appendChild(sw)

      row.appendChild(actions)
      serverBox.appendChild(row)
    }
  }

  // 2. 已发现的 MCP 工具与单独权限控制
  const selectedServer = filterSelect.value
  const keyword = ($('mcpToolSearch').value ?? '').trim().toLowerCase()
  const filteredTools = tools.filter((t) => {
    if (selectedServer && t.serverId !== selectedServer) return false
    if (!keyword) return true
    return (
      t.modelToolName.toLowerCase().includes(keyword) ||
      t.toolName.toLowerCase().includes(keyword) ||
      (t.description ?? '').toLowerCase().includes(keyword)
    )
  })

  $('mcpToolCount').textContent = tools.length
    ? '（' + tools.filter((t) => t.enabled).length + '/' + tools.length + ' 已启用）'
    : ''

  const toolBox = $('mcpToolList')
  toolBox.innerHTML = ''
  if (!tools.length) {
    toolBox.innerHTML =
      '<div class="empty">' +
        '<p class="empty-title">暂无已发现的 MCP 工具</p>' +
        '<p class="empty-desc">添加 MCP 服务后点击「测试连接」，将自动完成 initialize 握手与 tools/list 工具发现。</p>' +
      '</div>'
  } else if (!filteredTools.length) {
    toolBox.innerHTML =
      '<div class="empty">' +
        '<p class="empty-title">没有匹配的 MCP 工具</p>' +
        '<p class="empty-desc">尝试切换服务筛选或清空关键词。</p>' +
      '</div>'
  } else {
    for (const tool of filteredTools) {
      const row = document.createElement('div')
      row.className = 'item' + (!tool.enabled ? ' is-off' : '')

      const main = document.createElement('div')
      main.className = 'item-main'

      const nameEl = document.createElement('div')
      nameEl.className = 'item-name'
      nameEl.textContent = tool.modelToolName
      main.appendChild(nameEl)

      if (tool.description) {
        const descEl = document.createElement('div')
        descEl.className = 'item-meta'
        descEl.textContent = tool.description
        main.appendChild(descEl)
      }

      const tags = document.createElement('div')
      tags.className = 'item-tags'

      const srvTag = document.createElement('span')
      srvTag.className = 'badge'
      srvTag.textContent = '服务: ' + tool.serverId + ' · 原名: ' + tool.toolName
      tags.appendChild(srvTag)

      if (tool.annotations?.readOnlyHint) {
        const roBadge = document.createElement('span')
        roBadge.className = 'badge badge--success'
        roBadge.textContent = '只读'
        tags.appendChild(roBadge)
      }
      if (tool.annotations?.destructiveHint) {
        const destBadge = document.createElement('span')
        destBadge.className = 'badge badge--danger'
        destBadge.textContent = '破坏性操作'
        tags.appendChild(destBadge)
      }
      if (tool.requireConfirmation) {
        const confirmBadge = document.createElement('span')
        confirmBadge.className = 'badge badge--warning'
        confirmBadge.textContent = '执行前需确认'
        tags.appendChild(confirmBadge)
      }

      main.appendChild(tags)
      row.appendChild(main)

      // 单独工具权限控制区：权限级别、副作用、确认开关、启用开关
      const controls = document.createElement('div')
      controls.className = 'card-actions'

      const levelSelect = document.createElement('select')
      levelSelect.className = 'qb-input'
      levelSelect.style.width = 'auto'
      levelSelect.setAttribute('aria-label', tool.modelToolName + ' 权限等级')
      for (const [lvl, label] of Object.entries(MCP_PERMISSION_LABELS)) {
        const opt = document.createElement('option')
        opt.value = lvl
        opt.textContent = label
        if (Number(lvl) === Number(tool.permissionLevel)) opt.selected = true
        levelSelect.appendChild(opt)
      }
      levelSelect.addEventListener('change', () =>
        void updateMcpToolSetting(tool.id, { permissionLevel: Number(levelSelect.value) }),
      )
      controls.appendChild(levelSelect)

      const effectSelect = document.createElement('select')
      effectSelect.className = 'qb-input'
      effectSelect.style.width = 'auto'
      effectSelect.setAttribute('aria-label', tool.modelToolName + ' 副作用级别')
      for (const [eff, label] of Object.entries(MCP_SIDE_EFFECT_LABELS)) {
        const opt = document.createElement('option')
        opt.value = eff
        opt.textContent = label
        if (eff === tool.sideEffect) opt.selected = true
        effectSelect.appendChild(opt)
      }
      effectSelect.addEventListener('change', () =>
        void updateMcpToolSetting(tool.id, { sideEffect: effectSelect.value }),
      )
      controls.appendChild(effectSelect)

      const confirmBtn = document.createElement('button')
      confirmBtn.className = 'qb-btn'
      confirmBtn.type = 'button'
      confirmBtn.textContent = tool.requireConfirmation ? '需确认' : '免确认'
      confirmBtn.addEventListener('click', () =>
        void updateMcpToolSetting(tool.id, { requireConfirmation: !tool.requireConfirmation }),
      )
      controls.appendChild(confirmBtn)

      const sw = document.createElement('button')
      sw.className = 'switch'
      sw.type = 'button'
      sw.setAttribute('role', 'switch')
      sw.setAttribute('aria-label', '启用 MCP 工具 ' + tool.modelToolName)
      setSwitch(sw, tool.enabled)
      sw.innerHTML = '<span class="switch-track"><span class="switch-knob"></span></span>'
      sw.addEventListener('click', () => {
        const next = !switchOn(sw)
        setSwitch(sw, next)
        void updateMcpToolSetting(tool.id, { enabled: next })
      })
      controls.appendChild(sw)

      row.appendChild(controls)
      toolBox.appendChild(row)
    }
  }

  // 3. 调用记录与错误详情
  renderTable(
    $('mcpLogRows'),
    logs,
    [
      { key: 'createdAtLocal' },
      {
        key: 'toolName',
        render: (row) => row.serverId + ' / ' + row.toolName,
      },
      {
        key: 'status',
        render: (row) => {
          const badge = document.createElement('span')
          badge.className =
            'badge ' +
            (row.status === 'success' || row.status === 'cached_idempotent'
              ? 'badge--success'
              : row.status === 'needs_confirmation'
                ? 'badge--warning'
                : 'badge--danger')
          badge.textContent = row.status
          return badge
        },
      },
      { key: 'durationMs', num: true, render: (row) => (row.durationMs ?? 0) + ' ms' },
      {
        key: 'detail',
        render: (row) => row.errorMessage || row.argsSummary || '—',
      },
    ],
    '还没有 MCP 工具调用记录',
  )

  notifyResize()
}

async function refreshMcp() {
  try {
    const data = await get('/api/mcp')
    state.mcp = data
    renderMcp()
  } catch (e) {
    notify('加载 MCP 服务状态失败：' + e.message, 'error')
  }
}

async function testMcpServer(serverId, btn) {
  if (mcpBusy) return
  mcpBusy = true
  if (btn) {
    btn.disabled = true
    btn.textContent = '握手中…'
  }
  try {
    const res = await postJson('/api/mcp/servers/' + encodeURIComponent(serverId) + '/test', {})
    if (res.ok) {
      notify(
        '握手成功（' + res.latencyMs + 'ms，协议 ' + (res.protocolVersion || 'MCP') + '），发现 ' + (res.toolCount ?? 0) + ' 个工具',
        'success',
      )
    } else {
      notify('连接失败：' + (res.error || '未知错误'), 'error')
    }
    await refreshMcp()
    await load()
  } catch (e) {
    notify('测试请求失败：' + e.message, 'error')
  } finally {
    mcpBusy = false
    if (btn) {
      btn.disabled = false
      btn.textContent = '测试连接'
    }
  }
}

async function updateMcpToolSetting(toolId, patch) {
  try {
    await postJson('/api/mcp/tools/' + encodeURIComponent(toolId), patch)
    notify('工具权限已更新', 'success')
    await refreshMcp()
    await load()
  } catch (e) {
    notify('更新工具权限失败：' + e.message, 'error')
    renderMcp()
  }
}

async function openMcpServerModal(existing) {
  const isEdit = Boolean(existing?.id)
  const titleText = isEdit ? '编辑 MCP 服务 · ' + existing.name : '新增 MCP 服务'

  const mask = document.createElement('div')
  mask.className = 'modal-mask'

  const modal = document.createElement('div')
  modal.className = 'modal'
  modal.style.width = 'min(100%, 36rem)'
  modal.setAttribute('role', 'dialog')
  modal.setAttribute('aria-modal', 'true')
  modal.setAttribute('aria-label', titleText)

  const h3 = document.createElement('h3')
  h3.textContent = titleText
  modal.appendChild(h3)

  const p = document.createElement('p')
  p.textContent = '支持 MCP Streamable HTTP 传输协议。鉴权凭证仅保存在服务端数据库，不会进入模型上下文或明文回显。'
  modal.appendChild(p)

  const mkField = (labelText, inputEl) => {
    const wrap = document.createElement('div')
    wrap.className = 'field'
    wrap.style.marginBottom = 'var(--qb-space-3)'
    const lbl = document.createElement('label')
    inputEl.id = 'mcp-field-' + (++fieldSeed)
    lbl.htmlFor = inputEl.id
    lbl.textContent = labelText
    wrap.appendChild(lbl)
    wrap.appendChild(inputEl)
    modal.appendChild(wrap)
    return wrap
  }

  const idInput = document.createElement('input')
  idInput.className = 'qb-input mono-input'
  idInput.value = existing?.id ?? ''
  idInput.placeholder = '例如 github（留空自动按名称生成）'
  if (isEdit) idInput.readOnly = true
  mkField('服务标识 ID（字母数字与短横线）', idInput)

  const nameInput = document.createElement('input')
  nameInput.className = 'qb-input'
  nameInput.value = existing?.name ?? ''
  nameInput.placeholder = '例如 GitHub MCP'
  mkField('服务名称（必填）', nameInput)

  const endpointInput = document.createElement('input')
  endpointInput.className = 'qb-input mono-input'
  endpointInput.value = existing?.endpoint ?? ''
  endpointInput.placeholder = 'https://api.githubcopilot.com/mcp/'
  mkField('Streamable HTTP Endpoint（必填，禁止内网地址）', endpointInput)

  const authTypeSelect = document.createElement('select')
  authTypeSelect.className = 'qb-input'
  for (const [val, label] of [
    ['none', '无鉴权 (none)'],
    ['bearer', 'Bearer Token (Authorization: Bearer ...)'],
    ['header', '自定义请求头 (如 X-API-Key)'],
    ['basic', 'HTTP Basic Auth'],
  ]) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = label
    if ((existing?.auth?.type ?? 'none') === val) opt.selected = true
    authTypeSelect.appendChild(opt)
  }
  mkField('鉴权方式', authTypeSelect)

  const authHeaderInput = document.createElement('input')
  authHeaderInput.className = 'qb-input mono-input'
  authHeaderInput.value = existing?.auth?.headerName ?? existing?.auth?.username ?? ''
  authHeaderInput.placeholder = 'Header 名称（如 X-API-Key）或 Basic 用户名'
  const authHeaderWrap = mkField('Header 名称 / Basic 用户名', authHeaderInput)

  const authSecretInput = document.createElement('input')
  authSecretInput.className = 'qb-input mono-input'
  authSecretInput.type = 'password'
  authSecretInput.placeholder = existing?.auth?.hasSecret
    ? '密钥已保存（留空则保留原密钥）'
    : '填写 Bearer Token / Header 值 / Basic 密码'
  const authSecretWrap = mkField('鉴权密钥 / Token', authSecretInput)

  const syncAuthFields = () => {
    const t = authTypeSelect.value
    authHeaderWrap.hidden = !(t === 'header' || t === 'basic')
    authSecretWrap.hidden = t === 'none'
  }
  authTypeSelect.addEventListener('change', syncAuthFields)
  syncAuthFields()

  const timeoutInput = document.createElement('input')
  timeoutInput.className = 'qb-input'
  timeoutInput.type = 'number'
  timeoutInput.min = '1000'
  timeoutInput.max = '25000'
  timeoutInput.value = String(existing?.timeoutMs ?? 12000)
  mkField('单次请求超时（毫秒，1000–25000）', timeoutInput)

  const maxCallsInput = document.createElement('input')
  maxCallsInput.className = 'qb-input'
  maxCallsInput.type = 'number'
  maxCallsInput.min = '1'
  maxCallsInput.max = '30'
  maxCallsInput.value = String(existing?.maxCallsPerRun ?? 6)
  mkField('单轮对话最多调用次数（1–30）', maxCallsInput)

  const whitelistInput = document.createElement('input')
  whitelistInput.className = 'qb-input mono-input'
  whitelistInput.value = (existing?.toolWhitelist ?? []).join(', ')
  whitelistInput.placeholder = '留空允许全部已启用工具；填写逗号分隔的远端工具名作为白名单'
  mkField('工具白名单（可选，逗号分隔）', whitelistInput)

  const confirmSelect = document.createElement('select')
  confirmSelect.className = 'qb-input'
  for (const [val, label] of [
    ['true', '开启：写操作/非只读工具执行前需用户确认（推荐）'],
    ['false', '关闭：允许授权角色直接调用写操作工具'],
  ]) {
    const opt = document.createElement('option')
    opt.value = val
    opt.textContent = label
    if (String(existing?.requireConfirmation ?? true) === val) opt.selected = true
    confirmSelect.appendChild(opt)
  }
  mkField('外部副作用确认保护', confirmSelect)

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
  let saving = false
  const baseline = JSON.stringify([nameInput.value, endpointInput.value, authTypeSelect.value])
  const releaseDraft = trackDialogDraft(
    mask,
    () =>
      saving ||
      Boolean(authSecretInput.value) ||
      baseline !== JSON.stringify([nameInput.value, endpointInput.value, authTypeSelect.value]),
  )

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
    const name = nameInput.value.trim()
    const endpoint = endpointInput.value.trim()
    if (!name || !endpoint) {
      errEl.textContent = '服务名称和 Endpoint 均为必填'
      ;(name ? endpointInput : nameInput).focus()
      return
    }
    const authType = authTypeSelect.value
    const auth = { type: authType }
    const secretVal = authSecretInput.value.trim()
    const headerOrUser = authHeaderInput.value.trim()
    if (authType === 'bearer') {
      if (secretVal) auth.token = secretVal
    } else if (authType === 'header') {
      if (headerOrUser) auth.headerName = headerOrUser
      if (secretVal) auth.headerValue = secretVal
    } else if (authType === 'basic') {
      if (headerOrUser) auth.username = headerOrUser
      if (secretVal) auth.password = secretVal
    }

    const toolWhitelist = whitelistInput.value
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean)

    saving = true
    saveBtn.disabled = true
    cancelBtn.disabled = true
    try {
      await postJson('/api/mcp/servers', {
        ...(idInput.value.trim() ? { id: idInput.value.trim() } : {}),
        name,
        endpoint,
        auth,
        timeoutMs: Number(timeoutInput.value) || 12000,
        maxCallsPerRun: Number(maxCallsInput.value) || 6,
        toolWhitelist,
        requireConfirmation: confirmSelect.value === 'true',
      })
      saving = false
      close()
      notify(isEdit ? 'MCP 服务已更新' : 'MCP 服务已添加，可点击「测试连接」发现工具', 'success')
      await refreshMcp()
      await load()
    } catch (e) {
      errEl.textContent = '保存失败：' + e.message
    } finally {
      saving = false
      saveBtn.disabled = false
      cancelBtn.disabled = false
    }
  })

  ;(isEdit ? endpointInput : nameInput).focus()
  notifyResize()
}
`
