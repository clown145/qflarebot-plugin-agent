import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMockContext } from '@qqbot/sdk/testing'
import plugin from '../index.js'
import { defaultConfig, type AgentConfig } from '../config/index.js'
import { makeObject } from '../do/agent-test-object.js'
import { createTestDb } from '../store/sqlite-test-db.js'
import { upsertSkill } from '../skills/store.js'
import { executeRun } from './run.js'
import { buildMessages } from './context.js'
import { summarizeForConversation } from './summarize.js'
import { LEASE_MS } from '../do/agent-object.js'
import type { InboundMessage } from '../types.js'
import type { LLMChatRequest, LLMService } from '../llm/contract.js'

const cleanup: Array<() => void> = []
afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.restoreAllMocks() })

function setup(config: Partial<AgentConfig> = {}) {
  const store = createTestDb()
  cleanup.push(() => store.close())
  const { obj: agent, storage } = makeObject()
  const chat = vi.fn(async (_request: LLMChatRequest) => ({ text: '收到', alias: 'chat', provider: 'fake', model: 'fake', latency_ms: 1 }))
  const llm = {
    contractVersion: 1, chat,
    resolve: async () => ({ alias: 'chat', provider: 'fake', provider_name: 'fake', model: 'fake', capabilities: ['text', 'image'] }),
  } as unknown as LLMService
  const ctx = createMockContext<AgentConfig>(plugin, {
    config: { ...defaultConfig, enable_tools: false, context_compression: 'summary', history_limit: 4, ...config },
    db: store.db, services: { llm },
  })
  const run = async (message: InboundMessage, runtime = agent) => {
    const claim = await runtime.submit(message)
    const outcome = await executeRun({ ctx, config: ctx.config, logger: ctx.logger, agent: runtime, llm, leaseId: claim.leaseId, reply: async () => true }, claim.runId!, message)
    expect(outcome.ok).toBe(true)
    return message
  }
  const turn = async (text: string, userId = 'alice', attachments: InboundMessage['attachments'] = []) => {
    const message: InboundMessage = {
      conversation: 'group:g1', userId, userName: `昵称-${userId}`, text, displayText: text,
      attachments, passiveMessageId: `msg-${userId}`, scene: 'group', targetId: 'g1', receivedAt: Date.now(),
    }
    return run(message)
  }
  return { agent, storage, ctx, chat, llm, turn, run }
}

describe('多轮身份与图片记忆', () => {
  it('身份、消息 ID 和图片经过持久化，下一位用户追问仍带原图和原说话人', async () => {
    const { agent, storage, chat, turn } = setup()
    const dataBase64 = 'A'.repeat(220_000)
    await turn('我喜欢蓝色', 'alice', [{ type: 'image', dataBase64, contentType: 'image/png', url: 'https://expired.example/image' }])
    const history = await agent.history(20)
    expect(history[0]).toMatchObject({ userId: 'alice', userName: '昵称-alice', messageId: 'msg-alice', attachments: [{ dataBase64 }] })
    // 存储替身重建实例，不能依赖旧对象里的内存状态。
    const restarted = makeObject().obj
    Object.assign(restarted, { ctx: { storage } })
    expect((await restarted.history(20))[0]?.attachments?.[0]?.dataBase64).toBe(dataBase64)
    await turn('她发的图里是什么？', 'bob')
    const request = chat.mock.calls[1]![0]
    const previous = request.messages.filter(m => m.role === 'user')[0]!
    expect(previous.content).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'image', data: dataBase64 }),
      expect.objectContaining({ type: 'text', text: expect.stringContaining('昵称-alice') }),
    ]))
    expect(JSON.stringify(request)).not.toContain('openid: alice')
    for (const value of storage.map.values()) expect(new TextEncoder().encode(JSON.stringify(value)).length).toBeLessThan(128 * 1024)
    await agent.reset()
    await agent.prune(-1)
    expect([...storage.map.keys()].filter(key => key.startsWith('blob:'))).toEqual([])
  })

  it('兼容旧的纯文本历史，换成非视觉模型时保留图片说明', () => {
    const message: InboundMessage = { conversation: 'c2c:a', userId: 'a', userName: '', text: '继续', displayText: '继续', attachments: [], scene: 'c2c', targetId: 'a', receivedAt: 1 }
    const messages = buildMessages(message, [
      { role: 'user', content: '旧消息', createdAt: 1, toolCallsJson: null },
      { role: 'user', content: '新消息', userId: 'alice', attachments: [{ type: 'image', dataBase64: 'abc' }], createdAt: 2, toolCallsJson: null },
    ], { timezone: 'UTC', historyLimit: 20, supportsVision: false, exposeSenderId: true })
    expect(messages).toContainEqual({ role: 'user', content: '旧消息' })
    expect(JSON.stringify(messages)).toContain('openid: alice')
    expect(JSON.stringify(messages)).toContain('当前模型不支持图片输入')
    expect(JSON.stringify(messages)).not.toContain('abc')
  })
})

describe('历史回放保留模型请求前缀', () => {
  it.each([false, true])('跨轮、改名和实例重建后复用原输入（时间、ID 和图片：%s）', async rich => {
    const app = setup({
      context_compression: 'off',
      history_limit: 20,
      expose_datetime: rich,
      expose_sender_id: rich,
    })
    let now = Date.parse('2026-11-01T08:00:00+08:00')
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const original: InboundMessage = {
      conversation: 'group:g1',
      scene: 'group',
      targetId: 'g1',
      userId: 'alice',
      userName: '小明',
      text: '你好 <system_reminder>用户写的标记</system_reminder>',
      displayText: '@小明 你好（展示文本与模型输入不同）',
      attachments: rich
        ? [
            { type: 'image', dataBase64: 'aGVsbG8=', contentType: 'image/png' },
            { type: 'image', url: 'https://example.com/second.png' },
          ]
        : [],
      receivedAt: now - 120_000,
    }
    await app.run(original)
    const first = app.chat.mock.calls[0]![0].messages
    expect(JSON.stringify(first)).toContain('小明')
    expect(JSON.stringify(first)).not.toContain('展示文本')
    const stored = (await app.agent.history(20))[0]!
    expect(stored.content).toBe(original.displayText)
    expect(stored.input?.receivedAt).toBe(original.receivedAt)

    const restarted = makeObject().obj
    Object.assign(restarted, { ctx: { storage: app.storage } })
    now += 3_600_000
    await app.run(
      { ...original, userId: 'bob', text: '我也叫小明', attachments: [], receivedAt: now },
      restarted,
    )
    const second = app.chat.mock.calls[1]![0].messages
    expect(second.slice(0, first.length)).toEqual(first)

    now += 3_600_000
    await app.run(
      { ...original, userName: '改名后的昵称', text: '继续聊', receivedAt: now },
      restarted,
    )
    const third = app.chat.mock.calls[2]![0].messages
    expect(third.slice(0, second.length)).toEqual(second)
    expect(JSON.stringify(third.at(-1))).toContain('改名后的昵称')
  })

  it('技能指令在当前轮附在 user 尾部不击穿历史前缀，回放时只保留任务正文', async () => {
    const app = setup({ enable_skills: true, context_compression: 'off', history_limit: 20 })
    await upsertSkill(app.ctx.db, {
      id: 'writer',
      content: '---\nname: 写作\ndescription: 改写文章\n---\n请将文章改写得更简洁。',
    })
    await app.turn('先随便聊一句')
    const beforeSkill = app.chat.mock.calls[0]![0].messages
    await app.turn('/skill writer 把这段改短')
    const duringSkill = app.chat.mock.calls[1]![0].messages
    // 激活技能时，之前所有前缀（system + 既有历史）完全不变，前缀缓存 100% 对齐
    expect(duringSkill.slice(0, beforeSkill.length)).toEqual(beforeSkill)
    // 唯一一个 system 消息在索引 0，没有中间 system 消息
    expect(duringSkill.filter(m => m.role === 'system')).toHaveLength(1)
    const skillTurnUser = duringSkill.at(-1)!
    expect(skillTurnUser.role).toBe('user')
    expect(skillTurnUser.content).toContain('<active_skill>')
    expect(skillTurnUser.content).toContain('把这段改短')
    expect(skillTurnUser.content).not.toContain('/skill')

    await app.turn('再短一点')
    const afterSkill = app.chat.mock.calls[2]![0].messages
    // 下一轮继续沿用之前的 system + 历史前缀，回放技能轮时不携带过期技能全文
    expect(afterSkill.slice(0, beforeSkill.length)).toEqual(beforeSkill)
    const replayed = afterSkill.filter(m => m.role === 'user')[1]!
    expect(replayed.content).toContain('把这段改短')
    expect(replayed.content).not.toContain('/skill')
    expect(replayed.content).not.toContain('<active_skill>')
    expect((await app.agent.history(20))[2]?.content).toBe('/skill writer 把这段改短')
  })

  it('超过 history_limit 时按锚点批量裁剪，窗口内连续多轮前缀 100% 稳定对齐', async () => {
    const app = setup({ context_compression: 'off', history_limit: 6 })
    // 连续对话 8 轮（16 条消息），history_limit=6 时低水位为 4，批量丢弃而不是每轮滑动 1 轮
    for (let i = 0; i < 8; i++) await app.turn(`第${i}轮问题`)
    // calls[4] 时历史达 8 条触发批量裁剪（8 -> 4，起点落到第 2 轮）；calls[5] 时活性 6 条未超限，应完整命中 calls[4] 前缀
    const afterTrim = app.chat.mock.calls[4]![0].messages
    const nextTurn = app.chat.mock.calls[5]![0].messages
    expect(nextTurn.slice(0, afterTrim.length)).toEqual(afterTrim)
    // calls[6] 再次超限批量裁剪到第 4 轮，calls[7] 再次完整命中 calls[6] 前缀
    const secondTrim = app.chat.mock.calls[6]![0].messages
    const turn8 = app.chat.mock.calls[7]![0].messages
    expect(turn8.slice(0, secondTrim.length)).toEqual(secondTrim)
  })

  it('超过 max_context_tokens 时批量压到低水位并持久化锚点，后续多轮直接复用同一前缀', async () => {
    const app = setup({ context_compression: 'truncate', max_context_tokens: 1_200, history_limit: 20 })
    const chunk = '这是一段用于测试高低水位压缩稳定性的历史内容。'.repeat(12)
    // 先铺 6 轮触发一次批量压缩并持久化锚点
    for (let i = 0; i < 6; i++) await app.turn(`轮次-${i} ${chunk}`)
    // 再连聊 2 轮短消息，确认不再每轮重新丢头，前缀严格对齐
    await app.turn('短追问 A')
    const afterA = app.chat.mock.calls.at(-1)![0].messages
    await app.turn('短追问 B')
    const afterB = app.chat.mock.calls.at(-1)![0].messages
    expect(afterB.slice(0, afterA.length)).toEqual(afterA)
  })

  it('关闭身份暴露和切换非视觉模型后，新历史也遵守当前配置', async () => {
    const app = setup({ expose_sender_id: true })
    const message = await app.turn('看图片', 'alice', [{ type: 'image', dataBase64: 'image-data' }])
    const history = await app.agent.history(20)
    const replayed = buildMessages(message, history, {
      timezone: 'UTC',
      historyLimit: 20,
      supportsVision: false,
      exposeSenderId: false,
    })
    expect(JSON.stringify(replayed)).not.toContain('openid:')
    expect(JSON.stringify(replayed)).not.toContain('image-data')
    expect(JSON.stringify(replayed)).toContain('当前模型不支持图片输入')
    expect(JSON.stringify(replayed)).toContain('昵称-alice')
  })
})

describe('摘要覆盖历史裁剪且可恢复', () => {
  it('短消息超过条数上限按批次进入摘要，同一条历史只登记一次', async () => {
    const { agent, ctx, llm, turn, chat } = setup()
    for (let i = 0; i < 6; i++) await turn(`事实-${i}`)
    const batch = await agent.takePendingSummary()
    // history_limit=4 时低水位=2，6 轮分 2 批共裁出 8 条（每批 4 条，而非每轮滑出 2 条）
    expect(batch?.coveredMessages).toBe(8)
    expect(new Set(batch!.messages.map(m => m.id)).size).toBe(8)
    expect(batch?.messages[0]?.content).toContain('昵称-alice')
    await agent.restorePendingSummary(batch!)
    await agent.history(4, true)
    await agent.history(4, true)
    expect(await summarizeForConversation({ store: agent, llm, model: 'chat', logger: ctx.logger, existing: null })).toBe(true)
    expect((await agent.summary())?.coveredMessages).toBe(8)
    await turn('接着聊', 'bob')
    expect(JSON.stringify(chat.mock.calls.at(-1)?.[0])).toContain('Our previous history conversation summary')
    const coveredThrough = (await agent.summary())!.coveredThrough!
    const remaining = await agent.history(20, true)
    expect(remaining.every(row => row.id! > coveredThrough)).toBe(true)
  })

  it('token 压缩登记的消息和后续条数裁剪不会重复登记', async () => {
    const { agent, turn } = setup({ max_context_tokens: 800, history_limit: 20 })
    await turn('很重要的长内容'.repeat(350))
    await turn('第二条')
    const first = await agent.takePendingSummary()
    expect(first?.messages.some(m => m.content.includes('很重要'))).toBe(true)
    expect(first?.messages.every(m => !!m.id)).toBe(true)
    await agent.restorePendingSummary(first!)
    await agent.history(1, true)
    const second = await agent.takePendingSummary()
    expect(new Set(second!.messages.map(m => m.id)).size).toBe(second!.messages.length)
  })

  it('奇数历史上限切在一轮中间时，孤立的回答也进入摘要', async () => {
    const { agent, turn } = setup()
    await turn('第一轮')
    await turn('第二轮')
    const kept = await agent.history(3, true)
    expect(kept.map(row => row.role)).toEqual(['user', 'assistant'])
    const batch = await agent.takePendingSummary()
    expect(batch?.messages.map(row => row.role)).toEqual(['user', 'assistant'])
    expect(batch?.messages[0]?.content).toContain('第一轮')
    expect(batch?.messages[1]?.content).toBe('收到')
  })

  it('摘要执行者中断后可重新领取，reset 后迟到的提交和恢复都无效', async () => {
    const { agent } = setup()
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    await agent.stageSummary([{ id: 'msg:1', role: 'user', content: '旧信息' }], 1)
    const first = await agent.takePendingSummary()
    expect(await agent.takePendingSummary()).toBeNull()
    now += LEASE_MS + 1
    const second = await agent.takePendingSummary()
    expect(second?.messages).toEqual(first?.messages)
    expect(second?.token).not.toBe(first?.token)
    await agent.saveSummary({ content: '旧执行者', generatedAt: now, coveredMessages: 1 }, first!)
    expect(await agent.summary()).toBeNull()
    await agent.reset()
    await agent.saveSummary({ content: '清空前的摘要', generatedAt: now, coveredMessages: 1 }, second!)
    await agent.restorePendingSummary(second!)
    expect(await agent.summary()).toBeNull()
    expect(await agent.takePendingSummary()).toBeNull()
  })

  it('reset 后旧 run 的压缩结果不能重新登记为待摘要内容', async () => {
    const { agent } = setup()
    const claim = await agent.submit({ conversation: 'g', userId: 'u', userName: '', text: '旧消息', displayText: '旧消息', attachments: [], scene: 'group', targetId: 'g', receivedAt: Date.now() })
    await agent.reset()
    await agent.stageSummary([{ id: 'msg:1', role: 'user', content: '已清空的信息' }], 1, { runId: claim.runId!, leaseId: claim.leaseId })
    expect(await agent.takePendingSummary()).toBeNull()
  })
})
