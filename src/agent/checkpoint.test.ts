import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockContext } from '@qqbot/sdk/testing'
import plugin from '../index.js'
import { defaultConfig, type AgentConfig } from '../config/index.js'
import { makeObject } from '../do/agent-test-object.js'
import { LEASE_MS } from '../do/agent-object.js'
import { createTestDb } from '../store/sqlite-test-db.js'
import { deleteSkill, upsertSkill } from '../skills/store.js'
import { executeRun } from './run.js'
import { runAgentLoop, LoopYieldError, type LoopCheckpoint, type LoopOptions } from './loop.js'
import { createToolRegistry } from '../tools/registry.js'
import type { LLMChatRequest, LLMChatResult, LLMService } from '../llm/contract.js'
import type { InboundMessage } from '../types.js'
import type { RegisteredTool } from '../tools/types.js'

const cleanup: Array<() => void> = []
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.restoreAllMocks() })
const logger = { info() {}, debug() {}, warn() {}, error() {} }
const message: InboundMessage = { conversation: 'group:g1', userId: 'u1', userName: '小明', memberRole: 'admin', scene: 'group', targetId: 'g1', text: '提醒我喝水', displayText: '提醒我喝水', attachments: [], receivedAt: 1 }
const result = (extra: Partial<LLMChatResult> = {}): LLMChatResult => ({ text: '完成', alias: 'chat', provider: 'fake', model: 'fake', latency_ms: 1, ...extra })

function llmWith(chat: LLMService['chat']): LLMService {
  return { chat, resolve: async () => ({ alias: 'chat', provider: 'fake', provider_name: 'fake', model: 'fake', capabilities: ['text', 'tools'] }) } as LLMService
}

describe('长任务分段执行', () => {
  it('预算耗尽后从工具结果接续，不重复创建提醒，累计步数和用量保持', async () => {
    const store = createTestDb(); cleanup.push(() => store.close())
    const { obj: agent, storage } = makeObject()
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const chat = vi.fn(async (_request: LLMChatRequest) => {
      // 模拟第 1 步耗时 17s：剩 7s 够跑完 schedule.create（5s + 1.5s），但不够再发起第 2 步模型调用（6s + 1.5s），应工具完成后让出。
      now += 17_000
      return chat.mock.calls.length === 1
        ? result({
          text: '',
          tool_calls: [{ id: 'create-1', name: 'schedule.create', arguments: JSON.stringify({ delay_seconds: 60, prompt: '喝水' }) }],
          thought_signatures: [{ part_index: 0, part_kind: 'function_call', signature: 'gemini-signature', tool_call_id: 'create-1', tool_name: 'schedule.create' }],
          usage: { input_tokens: 10 },
        })
        : result({ usage: { input_tokens: 20 } })
    })
    const llm = llmWith(chat)
    const config = { ...defaultConfig, enable_schedule: true, enable_vfs: false, enable_skills: true, expose_datetime: true }
    const ctx = createMockContext<AgentConfig>(plugin, { config, db: store.db, services: { llm } })
    await upsertSkill(store.db, { id: 'reminders', content: '---\ndescription: 创建提醒\n---\n按用户要求创建提醒。' })
    const input = { ...message, text: '/skill reminders 提醒我喝水' }
    const reply = vi.fn(async () => true)
    const claimed = await agent.submit(input)
    const deps = { ctx, config, logger, llm, agent, reply }
    expect(await executeRun({ ...deps, leaseId: claimed.leaseId, deadline: now + 24_000 }, claimed.runId!, input)).toMatchObject({ suspended: true, replied: false })
    expect(await agent.runStatus(claimed.runId!)).toBe('pending')
    expect((await store.db.all('SELECT id FROM {schedules}')).length).toBe(1)
    expect(reply).not.toHaveBeenCalled()
    const checkpoint = await agent.checkpoint(claimed.runId!)
    expect(checkpoint).toMatchObject({
      steps: 1, usedToolCalls: 1,
      historyInput: { text: '提醒我喝水', scene: message.scene, receivedAt: message.receivedAt },
    })
    // 恢复时技能已不存在，也必须按检查点里的首次正文写历史。
    await deleteSkill(store.db, 'reminders')
    // 重建 DO 实例、重新认领，模拟下一次 cron 的独立调用。
    const restarted = makeObject().obj
    Object.assign(restarted, { ctx: { storage } })
    const resumed = await restarted.poll()
    expect(resumed.runId).toBe(claimed.runId)
    const saveCheckpoint = vi.spyOn(restarted, 'saveCheckpoint')
    expect(await executeRun({ ...deps, agent: restarted, leaseId: resumed.leaseId, deadline: now + 55_000 }, resumed.runId!, resumed.message!)).toMatchObject({ ok: true })
    expect(chat).toHaveBeenCalledTimes(2)
    expect(chat.mock.calls[1]?.[0].messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: 'create-1' })]))
    const resumedMessages = chat.mock.calls[1]![0].messages
    expect(resumedMessages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'create-1' })
    expect(resumedMessages.find(message => message.role === 'assistant' && message.tool_calls?.length)).toMatchObject({
      tool_calls: [{ id: 'create-1', name: 'schedule.create', arguments: JSON.stringify({ delay_seconds: 60, prompt: '喝水' }) }],
      thought_signatures: [{ part_index: 0, part_kind: 'function_call', signature: 'gemini-signature', tool_call_id: 'create-1', tool_name: 'schedule.create' }],
    })
    expect((await store.db.all('SELECT id FROM {schedules}')).length).toBe(1)
    expect(saveCheckpoint.mock.calls.at(-1)?.[1].result).toMatchObject({ steps: 2, toolCalls: 1, usage: { inputTokens: 30 } })
    expect(await restarted.checkpoint(resumed.runId!)).toBeNull()
    expect(reply).toHaveBeenCalledTimes(1)
    const nextMessage = { ...message, text: '继续', receivedAt: now }
    const next = await restarted.submit(nextMessage)
    expect(await executeRun({ ...deps, agent: restarted, leaseId: next.leaseId }, next.runId!, nextMessage)).toMatchObject({ ok: true })
    const originalUser = chat.mock.calls[0]![0].messages.find(message => message.role === 'user')
    const replayedUser = chat.mock.calls[2]![0].messages.find(message => message.role === 'user')
    // 首次发送带临时 <active_skill>，回放时只保留原任务正文和原 <system_reminder>，不反复携带技能全文
    expect(String(originalUser?.content)).toContain('<active_skill>')
    expect(String(replayedUser?.content)).toContain('提醒我喝水')
    expect(String(replayedUser?.content)).not.toContain('/skill')
    expect(String(replayedUser?.content)).not.toContain('<active_skill>')
  })

  it('第 1 步快速完成（3s）后第 2 步按剩余预算收紧超时并内联跑完，不会无故挂起等 cron', async () => {
    const store = createTestDb(); cleanup.push(() => store.close())
    const { obj: agent } = makeObject()
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const timeouts: Array<number | undefined> = []
    const chat = vi.fn(async (request: LLMChatRequest) => {
      timeouts.push(request.timeout_ms)
      now += 3_000
      return chat.mock.calls.length === 1
        ? result({ text: '', tool_calls: [{ id: 't1', name: 'time.now', arguments: '{}' }] })
        : result({ text: '现在是早上' })
    })
    const llm = llmWith(chat)
    // 即使配置了最大超时 25_000 > 内联窗口 24_000，也必须按剩余时间收紧并内联跑完。
    const config = { ...defaultConfig, request_timeout_ms: 25_000, enable_vfs: false }
    const ctx = createMockContext<AgentConfig>(plugin, { config, db: store.db, services: { llm } })
    const claimed = await agent.submit(message)
    const reply = vi.fn(async () => true)
    const outcome = await executeRun(
      { ctx, config, logger, llm, agent, reply, leaseId: claimed.leaseId, deadline: now + 24_000, retryDelayMs: 0 },
      claimed.runId!,
      message,
    )
    expect(outcome).toMatchObject({ ok: true, replied: true })
    expect(chat).toHaveBeenCalledTimes(2)
    expect(timeouts[0]).toBeLessThanOrEqual(22_500)
    expect(timeouts[1]).toBeLessThanOrEqual(19_500)
    expect(reply).toHaveBeenCalledWith('现在是早上')
  })

  it('单步快速限流时在内联预算内原地重试一次，不强制让出到 cron', async () => {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let calls = 0
    const chat = vi.fn(async () => {
      calls += 1
      now += 1_000
      if (calls === 1) throw Object.assign(new Error('429'), { code: 'rate_limit' })
      return result({ text: '重试成功' })
    })
    const completed = await runAgentLoop({
      llm: llmWith(chat),
      registry: createToolRegistry([]),
      logger,
      model: 'chat',
      messages: [{ role: 'user', content: '你好' }],
      maxModelSteps: 3,
      maxToolCalls: 3,
      requestTimeoutMs: 20_000,
      deadline: now + 24_000,
      retry: { times: 1, delayMs: 0 },
      toolContext: { db: { all: async () => [] } as never, logger, conversationId: 'g', actorId: 'u', actorRole: 'admin', scene: 'group', targetId: 'g', runId: 'r', stepId: 's', timezone: 'UTC' },
    })
    expect(completed.reply).toBe('重试成功')
    expect(calls).toBe(2)
  })

  it('单步纯文本完成时只在调用前与终态各写一次检查点，且终态清空 messages 避免重复写大图', async () => {
    const checkpoints: LoopCheckpoint[] = []
    await runAgentLoop({
      llm: llmWith(async () => result({ text: '收到' })),
      registry: createToolRegistry([]),
      logger,
      model: 'chat',
      messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '你好' }],
      maxModelSteps: 3,
      maxToolCalls: 3,
      requestTimeoutMs: 20_000,
      onCheckpoint: async state => { checkpoints.push(structuredClone(state)) },
      toolContext: { db: { all: async () => [] } as never, logger, conversationId: 'g', actorId: 'u', actorRole: 'admin', scene: 'group', targetId: 'g', runId: 'r', stepId: 's', timezone: 'UTC' },
    })
    expect(checkpoints).toHaveLength(2)
    expect(checkpoints[0]!.messages).toHaveLength(2)
    expect(checkpoints[1]!.result?.reply).toBe('收到')
    expect(checkpoints[1]!.messages).toEqual([])
  })

  it('租约接管后旧执行者不能续租、保存进度或提交历史', async () => {
    const { obj: agent } = makeObject()
    let now = Date.now(); vi.spyOn(Date, 'now').mockImplementation(() => now)
    const first = await agent.submit(message)
    now += LEASE_MS + 1
    const second = await agent.poll()
    expect(second.runId).toBe(first.runId)
    expect(second.leaseId).not.toBe(first.leaseId)
    expect(await agent.renewLease(first.runId!, first.leaseId)).toBe(false)
    expect(await agent.saveCheckpoint(first.runId!, {} as LoopCheckpoint, first.leaseId)).toBe(false)
    await agent.release(first.runId!, { ok: true, leaseId: first.leaseId, history: [{ role: 'assistant', content: '迟到的回复', toolCallsJson: null, createdAt: now }] })
    expect(await agent.history(20)).toEqual([])
    expect(await agent.ownsLease(second.runId!, second.leaseId!)).toBe(true)
  })

  it('让出的任务仍可 /stop，恢复不能越过更早的任务', async () => {
    const { obj: agent } = makeObject()
    const first = await agent.submit(message)
    await agent.saveCheckpoint(first.runId!, {} as LoopCheckpoint, first.leaseId)
    await agent.submit({ ...message, text: '第二条' })
    await agent.suspend(first.runId!, first.leaseId)
    expect((await agent.poll()).runId).toBe(first.runId)
    const current = await agent.checkpoint(first.runId!)
    expect(current).toBeDefined()
    // 再让出后停止，下一次只认领第二条。
    await agent.suspend(first.runId!)
    expect(await agent.stop()).toEqual({ stopped: true })
    expect((await agent.poll()).message?.text).toBe('第二条')
  })
})

describe('中断点恢复语义', () => {
  function options(sideEffect: RegisteredTool['definition']['sideEffect']) {
    const execute = vi.fn(async () => ({ status: 'success' as const, output: 'ok' }))
    const tool: RegisteredTool = { source: { type: 'builtin', id: 'test', name: 'test' }, definition: { name: 'test', description: 'test', inputSchema: {}, permission: { level: 1, scopes: [] }, sideEffect, timeoutMs: 1_000 }, execute }
    const chat = vi.fn(async () => chat.mock.calls.length === 1
      ? result({ text: '', tool_calls: [{ id: 'one', name: 'test', arguments: '{}' }, { id: 'two', name: 'test', arguments: '{}' }] })
      : result())
    const base: LoopOptions = {
      llm: llmWith(chat), registry: createToolRegistry([tool]), logger, model: 'chat', messages: [{ role: 'user', content: '做两次' }], maxModelSteps: 3, maxToolCalls: 3, requestTimeoutMs: 20_000,
      toolContext: { db: { all: async () => [] } as never, logger, conversationId: 'g', actorId: 'u', actorRole: 'admin', scene: 'group', targetId: 'g', runId: 'r', stepId: 's', timezone: 'UTC' },
    }
    return { base, execute, chat }
  }

  it('第一个工具结果保存后中断，只执行第二个工具并保留完整调用配对', async () => {
    const { base, execute, chat } = options('workspace_write')
    let saved: LoopCheckpoint | undefined
    await expect(runAgentLoop({ ...base, onCheckpoint: async state => {
      saved = structuredClone(state)
      if (state.toolTraces.length === 1) throw new Error('模拟进程中断')
    } })).rejects.toThrow('模拟进程中断')
    await runAgentLoop({ ...base, checkpoint: saved })
    expect(execute).toHaveBeenCalledTimes(2)
    const messages = chat.mock.calls.length
    expect(messages).toBe(2)
    expect(saved?.messages.find(m => m.role === 'assistant')?.role).toBe('assistant')
  })

  it.each(['external_write', 'workspace_write', 'dangerous'] as const)('执行中的 %s 工具结果未知时不自动重试', async sideEffect => {
    const { base, execute } = options(sideEffect)
    let saved: LoopCheckpoint | undefined
    await expect(runAgentLoop({ ...base, onCheckpoint: async state => {
      saved = structuredClone(state)
      if (state.inFlight) throw new Error('模拟进程中断')
    } })).rejects.toThrow('模拟进程中断')
    await expect(runAgentLoop({ ...base, checkpoint: saved })).rejects.toThrow('结果尚未确认')
    expect(execute).not.toHaveBeenCalled()
  })

  it('只读工具可恢复重试，完成的模型结果无需再次生成', async () => {
    const { base, execute, chat } = options('none')
    let saved: LoopCheckpoint | undefined
    await expect(runAgentLoop({ ...base, onCheckpoint: async state => {
      saved = structuredClone(state)
      if (state.inFlight) throw new Error('模拟进程中断')
    } })).rejects.toThrow('模拟进程中断')
    const completed = await runAgentLoop({ ...base, checkpoint: saved, onCheckpoint: async state => { saved = structuredClone(state) } })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(await runAgentLoop({ ...base, checkpoint: saved })).toEqual(completed)
    expect(chat).toHaveBeenCalledTimes(2)
  })

  it('跨预算恢复仍只重试一次模型调用，不会每次恢复都重置重试额度', async () => {
    const { base } = options('none')
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const chat = vi.fn(async () => {
      now += 20_000
      throw Object.assign(new Error('timeout'), { code: 'timeout' })
    })
    let saved: LoopCheckpoint | undefined
    const run = () => runAgentLoop({ ...base, llm: llmWith(chat), checkpoint: saved, deadline: now + 24_000,
      retry: { times: 1, delayMs: 0 }, onCheckpoint: async state => { saved = structuredClone(state) } })
    await expect(run()).rejects.toBeInstanceOf(LoopYieldError)
    await expect(run()).rejects.toThrow('timeout')
    expect(chat).toHaveBeenCalledTimes(2)
  })

  it('第 1 步前就耗尽预算时仍保存首份检查点，避免丢失已装配上下文与挂起状态', async () => {
    const { base } = options('none')
    let saved: LoopCheckpoint | undefined
    let writes = 0
    await expect(runAgentLoop({
      ...base,
      deadline: Date.now() - 1,
      onCheckpoint: async state => {
        writes += 1
        saved = structuredClone(state)
      },
    })).rejects.toBeInstanceOf(LoopYieldError)
    expect(writes).toBe(1)
    expect(saved?.messages.length).toBeGreaterThan(0)
  })
})
