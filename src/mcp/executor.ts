/**
 * MCPExecutor：执行远程 MCP 工具调用，集中实施调用次数限额、入参 Schema 校验、超时控制、
 * 结果体积截断、持久化幂等账本（防恢复重入重复副作用）、未知结果阻断重试与脱敏调用日志。
 */
import type { OutboundMedia, ToolExecutionContext, ToolResult } from '../tools/types.js'
import type { MCPClientManager } from './client-manager.js'
import { sha256Hex } from './config-store.js'
import { MCPTransportError } from './connection.js'
import { defaultMCPPolicy, type MCPPolicy } from './policy.js'
import type { MCPCallToolResult, MCPDiscoveredToolRecord, MCPServerRecord } from './types.js'

export function stableSerialize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(',')}]`
  const rec = value as Record<string, unknown>
  const keys = Object.keys(rec).sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableSerialize(rec[k])}`).join(',')}}`
}

/** 轻量级运行时 JSON Schema 参数校验（不引重型第三方 ajv，100% 兼容 Workers） */
export function validateToolArguments(
  schema: Record<string, unknown>,
  input: unknown,
): string | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return '工具参数必须是 JSON 对象'
  }
  const obj = input as Record<string, unknown>
  const required = Array.isArray(schema['required'])
    ? schema['required'].filter((k): k is string => typeof k === 'string')
    : []
  for (const reqKey of required) {
    if (!(reqKey in obj) || obj[reqKey] === undefined) {
      return `缺少必填参数：${reqKey}`
    }
  }

  const properties =
    schema['properties'] && typeof schema['properties'] === 'object' && !Array.isArray(schema['properties'])
      ? (schema['properties'] as Record<string, Record<string, unknown>>)
      : null

  if (schema['additionalProperties'] === false && properties) {
    for (const key of Object.keys(obj)) {
      if (!(key in properties)) return `不允许传入未声明的参数：${key}`
    }
  }

  if (properties) {
    for (const [key, propSchema] of Object.entries(properties)) {
      const val = obj[key]
      if (val === undefined || val === null || !propSchema) continue
      const expectedType = propSchema['type']
      if (typeof expectedType === 'string') {
        if (expectedType === 'string' && typeof val !== 'string') return `参数 ${key} 必须是字符串`
        if (expectedType === 'number' && (typeof val !== 'number' || !Number.isFinite(val)))
          return `参数 ${key} 必须是数字`
        if (expectedType === 'integer' && (typeof val !== 'number' || !Number.isInteger(val)))
          return `参数 ${key} 必须是整数`
        if (expectedType === 'boolean' && typeof val !== 'boolean') return `参数 ${key} 必须是布尔值`
        if (expectedType === 'array' && !Array.isArray(val)) return `参数 ${key} 必须是数组`
        if (expectedType === 'object' && (typeof val !== 'object' || Array.isArray(val)))
          return `参数 ${key} 必须是对象`
      }
      if (Array.isArray(propSchema['enum']) && !propSchema['enum'].includes(val)) {
        return `参数 ${key} 不在允许的枚举值内`
      }
    }
  }

  return null
}

export class MCPExecutor {
  /** 单次 run 内各 MCP Server 已调用的次数统计 */
  private readonly runCallCounts = new Map<string, number>()
  private readonly policy: MCPPolicy

  constructor(
    private readonly manager: MCPClientManager,
    policy: MCPPolicy = defaultMCPPolicy,
  ) {
    this.policy = policy
  }

  async execute(
    serverSnapshot: MCPServerRecord,
    toolSnapshot: MCPDiscoveredToolRecord,
    context: ToolExecutionContext,
  ): Promise<ToolResult> {
    const startedAt = Date.now()
    const secrets = this.policy.extractSecrets(serverSnapshot.auth)
    const argsSummary = this.policy.redactText(stableSerialize(context.input ?? {}), secrets, 400)

    const logAndReturn = async (result: ToolResult, errorMessage?: string): Promise<ToolResult> => {
      await this.manager.store
        .recordCallLog({
          serverId: serverSnapshot.id,
          toolName: toolSnapshot.toolName,
          conversation: context.conversationId,
          runId: context.runId,
          actorId: context.actorId,
          argsSummary,
          status: result.status,
          durationMs: Date.now() - startedAt,
          ...(errorMessage ? { errorMessage: this.policy.redactText(errorMessage, secrets, 400) } : {}),
        })
        .catch(() => undefined)
      return result
    }

    // 1. 实时复核服务与工具开关（防止运行中途管理员紧急禁用了该服务或该工具）
    const [liveServer, liveTools] = await Promise.all([
      this.manager.store.getServer(serverSnapshot.id),
      this.manager.store.listTools(serverSnapshot.id),
    ])
    const liveTool = liveTools.find((t) => t.id === toolSnapshot.id)
    if (!liveServer || !liveTool || !this.policy.isToolAllowedByServer(liveServer, liveTool)) {
      return logAndReturn(
        {
          status: 'permission_denied',
          error: {
            code: 'mcp_tool_disabled',
            message: `MCP 工具 ${toolSnapshot.modelToolName} 已被管理员停用`,
            retryable: false,
          },
        },
        'tool_disabled',
      )
    }

    // 1b. 纵深防御：复核最新确认策略（即使不经 ToolRegistry 直接调 execute 或运行中途开启了确认开关也生效）
    const confirmed =
      context.allowDangerous === true ||
      (context.allowedDangerousTools?.includes(liveTool.modelToolName) ?? false)
    if (liveTool.requireConfirmation && !confirmed) {
      return logAndReturn(
        {
          status: 'needs_confirmation',
          error: {
            code: 'confirmation_required',
            message: `外部 MCP 工具 ${liveTool.modelToolName} 会产生外部副作用，需要用户确认后才能执行`,
            retryable: false,
          },
        },
        'needs_confirmation',
      )
    }

    // 2. 入参 JSON Schema 强校验
    const validationErr = validateToolArguments(liveTool.inputSchema, context.input ?? {})
    if (validationErr) {
      return logAndReturn(
        {
          status: 'failed',
          error: { code: 'invalid_input', message: validationErr, retryable: false },
        },
        validationErr,
      )
    }
    const args = (context.input ?? {}) as Record<string, unknown>

    // 3. 单次 run 调用次数上限保护（防失控循环打爆外部 API）
    const countKey = `${context.runId}:${liveServer.id}`
    const used = this.runCallCounts.get(countKey) ?? 0
    if (used >= liveServer.maxCallsPerRun) {
      const msg = `MCP 服务「${liveServer.name}」单轮最多允许调用 ${liveServer.maxCallsPerRun} 次`
      return logAndReturn(
        {
          status: 'failed',
          error: { code: 'mcp_call_limit_exceeded', message: msg, retryable: false },
        },
        msg,
      )
    }

    // 4. 持久化幂等账本与结果未知保护（跨 Worker 重启 / 检查点接续安全）
    const callLocator = `${context.runId}:${context.stepId}:${context.toolCallId}:${liveServer.id}:${liveTool.toolName}`
    const idempotencyKey = (await sha256Hex(callLocator)).slice(0, 40)
    const argsHash = (await sha256Hex(stableSerialize(args))).slice(0, 32)
    const isIdempotentHint = liveTool.annotations.idempotentHint === true
    const hasExternalSideEffect = liveTool.sideEffect !== 'none'

    const prior = await this.manager.store.getIdempotency(idempotencyKey)
    if (prior) {
      if (prior.argsHash !== argsHash) {
        return logAndReturn(
          {
            status: 'failed',
            error: {
              code: 'idempotency_conflict',
              message: '同一逻辑调用的入参哈希不一致，拒绝重复执行',
              retryable: false,
            },
          },
          'idempotency_conflict',
        )
      }
      if (prior.status === 'completed' && prior.resultJson) {
        try {
          return JSON.parse(prior.resultJson) as ToolResult
        } catch {
          // 缓存损坏时若非只读亦拒绝盲目重放
        }
      }
      if ((prior.status === 'in_flight' || prior.status === 'unknown') && hasExternalSideEffect && !isIdempotentHint) {
        return logAndReturn(
          {
            status: 'unknown',
            error: {
              code: 'outcome_unknown',
              message: `外部 MCP 工具 ${liveTool.modelToolName} 上次调用在完成前中断，结果未知；为防止重复副作用，已停止自动重试`,
              retryable: false,
            },
          },
          'outcome_unknown_on_resume',
        )
      }
    }

    // 发送前持久化 in_flight 意图
    if (hasExternalSideEffect) {
      await this.manager.store.saveIdempotency({
        idempotencyKey,
        serverId: liveServer.id,
        toolName: liveTool.toolName,
        runId: context.runId,
        callId: context.toolCallId,
        argsHash,
        sideEffect: liveTool.sideEffect,
        status: 'in_flight',
      })
    }

    // 计算单次调用预算窗口
    let effectiveTimeout = liveServer.timeoutMs
    if (context.deadline !== undefined) {
      const remaining = context.deadline - Date.now() - 500
      if (remaining <= 0) {
        return logAndReturn(
          {
            status: 'timeout',
            error: { code: 'deadline_exceeded', message: '执行时间预算不足', retryable: !hasExternalSideEffect },
          },
          'deadline_exceeded',
        )
      }
      effectiveTimeout = Math.min(effectiveTimeout, remaining)
    }

    this.runCallCounts.set(countKey, used + 1)

    // 5. 发起真实 Streamable HTTP `tools/call`
    try {
      const conn = await this.manager.getConnection(liveServer.id)
      const wireResult = await conn.callTool(liveTool.toolName, args, {
        ...(context.signal ? { signal: context.signal } : {}),
        timeoutMs: effectiveTimeout,
        allowSessionReconnect: !hasExternalSideEffect || isIdempotentHint,
      })

      const formatted = formatMcpCallResult(wireResult, liveServer, secrets, this.policy)

      if (hasExternalSideEffect) {
        await this.manager.store.saveIdempotency({
          idempotencyKey,
          serverId: liveServer.id,
          toolName: liveTool.toolName,
          runId: context.runId,
          callId: context.toolCallId,
          argsHash,
          sideEffect: liveTool.sideEffect,
          status: formatted.status === 'success' ? 'completed' : 'failed',
          resultJson: JSON.stringify(formatted),
        })
      }

      return logAndReturn(
        formatted,
        formatted.status === 'success' ? undefined : formatted.error?.message,
      )
    } catch (error) {
      const isTransport = error instanceof MCPTransportError
      const dispatched = isTransport ? error.dispatched : true
      const rawMsg = error instanceof Error ? error.message : String(error)
      const safeMsg = this.policy.redactText(rawMsg, secrets, 400)

      // 关键防线：若请求已实际跨网发出，且工具带外部副作用且未声明幂等，结果视为 unknown，禁止自动重试！
      if (dispatched && hasExternalSideEffect && !isIdempotentHint) {
        await this.manager.store
          .saveIdempotency({
            idempotencyKey,
            serverId: liveServer.id,
            toolName: liveTool.toolName,
            runId: context.runId,
            callId: context.toolCallId,
            argsHash,
            sideEffect: liveTool.sideEffect,
            status: 'unknown',
          })
          .catch(() => undefined)

        return logAndReturn(
          {
            status: 'unknown',
            error: {
              code: 'outcome_unknown',
              message: `MCP 工具 ${liveTool.modelToolName} 请求已发出但未收到确认（${safeMsg}），操作结果未知，请先核实结果，不要盲目重试`,
              retryable: false,
            },
          },
          safeMsg,
        )
      }

      const status =
        isTransport && error.code === 'timeout'
          ? 'timeout'
          : isTransport && error.code === 'cancelled'
            ? 'cancelled'
            : 'failed'

      return logAndReturn(
        {
          status,
          error: {
            code: isTransport ? error.code : 'mcp_call_failed',
            message: safeMsg,
            retryable: status === 'timeout' && !hasExternalSideEffect,
          },
        },
        safeMsg,
      )
    }
  }
}

function formatMcpCallResult(
  wire: MCPCallToolResult,
  server: MCPServerRecord,
  secrets: readonly string[],
  policy: MCPPolicy,
): ToolResult {
  const textParts: string[] = []
  const artifacts: OutboundMedia[] = []

  for (const block of wire.content ?? []) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
    } else if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      /^[A-Za-z0-9+/=\r\n]+$/.test(block.data) &&
      artifacts.length < 4
    ) {
      artifacts.push({
        type: 'image',
        base64: block.data.replace(/[\r\n]/g, ''),
      })
    } else if (block.type === 'resource' && block.resource) {
      if (typeof block.resource.text === 'string') {
        textParts.push(`[Resource ${block.resource.uri}]\n${block.resource.text}`)
      } else if (block.resource.uri) {
        textParts.push(`[Resource ${block.resource.uri}]`)
      }
    } else if (block.type === 'resource_link' && block.uri) {
      textParts.push(`[Link ${block.name ?? block.uri}]: ${block.uri}`)
    }
  }

  if (wire.structuredContent && Object.keys(wire.structuredContent).length > 0 && textParts.length === 0) {
    textParts.push(JSON.stringify(wire.structuredContent))
  }

  let combined = textParts.join('\n\n').trim()
  for (const s of secrets) {
    if (s && s.length >= 4) combined = combined.split(s).join('[REDACTED]')
  }

  // 结果字符上限裁剪（双层防护：HTTP 层已有 maxResultBytes，这里再控进模型的文本长度）
  const maxChars = Math.min(32_000, Math.max(2_000, Math.floor(server.maxResultBytes / 2)))
  if (combined.length > maxChars) {
    combined = `${combined.slice(0, maxChars)}\n…（MCP 工具返回内容较长，已截断至 ${maxChars} 字符）`
  }

  // 清除伪系统提示词包裹标签，明确标记为不可信外部工具数据
  combined = combined.replace(
    /<(\/?)\s*(system_reminder|active_skill|long_term_memory|rag_context)\s*>/gi,
    (_m, slash: string, tag: string) => (slash ? `＜/${tag}＞` : `＜${tag}＞`),
  )

  if (wire.isError === true) {
    return {
      status: 'failed',
      error: {
        code: 'mcp_tool_reported_error',
        message: policy.redactText(combined || 'MCP 工具返回 isError=true', secrets, 500),
        retryable: false,
      },
    }
  }

  return {
    status: 'success',
    output: combined || (wire.structuredContent ?? 'ok'),
    ...(artifacts.length > 0 ? { artifacts } : {}),
  }
}
