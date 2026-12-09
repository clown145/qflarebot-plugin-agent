import { afterEach, describe, expect, it, vi } from 'vitest'
import { hydrateImageAttachments } from './media.js'
import type { MessageAttachment } from '../types.js'

describe('hydrateImageAttachments', () => {
  it('没有图片时原样返回，不发起请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const result = await hydrateImageAttachments([
        { type: 'file', url: 'https://example.com/a.pdf' },
      ])
      expect(fetchMock).not.toHaveBeenCalled()
      expect(result.attachments).toHaveLength(1)
      expect(result.notes).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('下载图片并转成 base64', async () => {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } })),
    )
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://example.com/a.png' },
      ])
      expect(result.attachments[0]?.dataBase64).toBeTruthy()
      expect(result.attachments[0]?.contentType).toBe('image/png')
      expect(result.notes).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('已经带 base64 的图片不重复下载', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', dataBase64: 'abc', url: 'https://example.com/a.png' },
      ])
      expect(fetchMock).not.toHaveBeenCalled()
      expect(result.attachments[0]?.dataBase64).toBe('abc')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('下载失败时记 note 但不抛异常（不让整条消息丢失）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 403 })))
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://example.com/expired.png' },
      ])
      expect(result.attachments).toHaveLength(0)
      expect(result.notes[0]).toContain('403')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('网络异常时记 note 但不抛', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('连接超时')
      }),
    )
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://example.com/a.png' },
      ])
      expect(result.notes[0]).toContain('连接超时')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('超过大小上限的图片跳过识图下载，仅保留 URL 元数据（visionSkipped）并说明', async () => {
    const big = new Uint8Array(2_000_000)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(big, { status: 200 })))
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://example.com/huge.png' },
      ])
      // 保留 URL-only 元数据供改图等工具使用，不携带 base64
      expect(result.attachments).toEqual([
        { type: 'image', url: 'https://example.com/huge.png', visionSkipped: true },
      ])
      expect(result.notes[0]).toContain('太大')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('超过张数上限时只下载前 4 张，其余合法公网图片保留 URL-only（visionSkipped）', async () => {
    const fetchMock = vi.fn(
      async () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/png' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const attachments: MessageAttachment[] = Array.from({ length: 10 }, (_, i) => ({
        type: 'image' as const,
        url: `https://example.com/${i}.png`,
      }))
      const result = await hydrateImageAttachments(attachments)
      expect(fetchMock).toHaveBeenCalledTimes(4)
      expect(result.attachments.filter((a) => a.dataBase64)).toHaveLength(4)
      expect(result.attachments.filter((a) => a.visionSkipped)).toHaveLength(6)
      expect(result.attachments.filter((a) => a.visionSkipped).every((a) => !a.dataBase64 && Boolean(a.url))).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('没有 url 也没有 base64 的图片记 note', async () => {
    const result = await hydrateImageAttachments([{ type: 'image' }])
    expect(result.notes[0]).toContain('没有可用的地址')
  })

  it('非图片附件与图片一起返回时顺序不乱', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([1]), { status: 200, headers: { 'content-type': 'image/png' } })),
    )
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://example.com/a.png' },
        { type: 'file', url: 'https://example.com/a.pdf' },
      ])
      expect(result.attachments.map((a) => a.type).sort()).toEqual(['file', 'image'])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('图片体积的两道闸', () => {
  /** 造一个指定字节数的响应 */
  const responseOf = (bytes: number) =>
    new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-type': 'image/jpeg' } })

  it('单张超过 800 KB：跳过识图编码仅留 URL 元数据，不占总量', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseOf(900_000)))
    try {
      const result = await hydrateImageAttachments([{ type: 'image', url: 'https://x/a.jpg' }])
      expect(result.attachments).toEqual([
        { type: 'image', url: 'https://x/a.jpg', contentType: 'image/jpeg', visionSkipped: true },
      ])
      expect(result.notes.join()).toContain('太大')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('单张都合格但总量超限：后面的不编码进 base64，仅保留 URL 元数据', async () => {
    // 4 张各 600 KB：单张都 < 800 KB，但合计 2.4 MB > 1.5 MB 总量上限
    vi.stubGlobal('fetch', vi.fn(async () => responseOf(600_000)))
    try {
      const result = await hydrateImageAttachments(
        [1, 2, 3, 4].map((i) => ({ type: 'image' as const, url: `https://x/${i}.jpg` })),
      )
      // 1.5MB / 600KB = 2 张放得下，第三张开始超（不带 base64，标记 visionSkipped）
      expect(result.attachments.filter((a) => a.dataBase64)).toHaveLength(2)
      expect(result.attachments.filter((a) => a.visionSkipped && !a.dataBase64)).toHaveLength(2)
      expect(result.notes.join()).toContain('总大小超过上限')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('总量恰好在上限内时全部收下', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseOf(500_000)))
    try {
      const result = await hydrateImageAttachments(
        [1, 2, 3].map((i) => ({ type: 'image' as const, url: `https://x/${i}.jpg` })),
      )
      // 3 × 500 KB = 1.5 MB，正好等于上限（用 <= 判定所以都收）
      expect(result.attachments).toHaveLength(3)
      expect(result.notes).toEqual([])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('已有 base64 的图片也计入总量，不能靠重入绕过限制', async () => {
    // 一张已有的图（base64 长度折算后约 600 KB）+ 两张新图各 600 KB
    const existing = 'A'.repeat(Math.ceil((600_000 * 4) / 3))
    vi.stubGlobal('fetch', vi.fn(async () => responseOf(600_000)))
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://x/old.jpg', dataBase64: existing },
        { type: 'image', url: 'https://x/new1.jpg' },
        { type: 'image', url: 'https://x/new2.jpg' },
      ])
      // 已有 600KB + 一张新的 600KB = 1.2MB，第二张新的会超（仅留 URL-only）
      expect(result.attachments.filter((a) => a.dataBase64)).toHaveLength(2)
      expect(result.attachments[2]).toEqual({
        type: 'image',
        url: 'https://x/new2.jpg',
        contentType: 'image/jpeg',
        visionSkipped: true,
      })
      expect(result.notes.join()).toContain('总大小超过上限')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('超限的图不影响同一条消息里的其他附件与正文', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => responseOf(900_000)))
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://x/big.jpg' },
        { type: 'file', url: 'https://x/a.pdf', filename: 'a.pdf' },
      ])
      expect(result.attachments).toEqual([
        { type: 'image', url: 'https://x/big.jpg', contentType: 'image/jpeg', visionSkipped: true },
        { type: 'file', url: 'https://x/a.pdf', filename: 'a.pdf' },
      ])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('超限大图后紧跟小图时：大图保留 visionSkipped 且不挤占小图的总量预算', async () => {
    let call = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        call += 1
        return call === 1 ? responseOf(1_500_000) : responseOf(500_000)
      }),
    )
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://x/phone-big.jpg' },
        { type: 'image', url: 'https://x/small.jpg' },
      ])
      expect(result.attachments[0]).toEqual({
        type: 'image',
        url: 'https://x/phone-big.jpg',
        contentType: 'image/jpeg',
        visionSkipped: true,
      })
      expect(result.attachments[1]?.dataBase64).toBeTruthy()
      expect(result.attachments[1]?.visionSkipped).toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('下载阶段就执行图片大小限制', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('声明的长度超限时取消响应体，不读取文件，仅保留 URL 元数据', async () => {
    const pull = vi.fn()
    const cancel = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
      headers: { 'content-length': '900000' },
    })))
    const result = await hydrateImageAttachments([{ type: 'image', url: 'https://example.com/big.png' }])
    expect(pull).not.toHaveBeenCalled()
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(result.attachments).toEqual([
      { type: 'image', url: 'https://example.com/big.png', visionSkipped: true },
    ])
    expect(result.notes.join()).toContain('太大')
  })

  it('没有长度头或长度头不可信时，读到上限就取消后续流，仅保留 URL 元数据', async () => {
    const cancel = vi.fn()
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array(400_000))
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({ pull, cancel }, { highWaterMark: 0 }), {
      headers: { 'content-length': '1' },
    })))
    const result = await hydrateImageAttachments([{ type: 'image', url: 'https://example.com/big.png' }])
    expect(pull).toHaveBeenCalledTimes(3)
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(result.attachments).toEqual([
      { type: 'image', url: 'https://example.com/big.png', visionSkipped: true },
    ])
    expect(result.notes.join()).toContain('太大')
  })

  it('超限响应为非图片 MIME（text/html）时直接丢弃，不保留 URL 元数据', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(900_000), {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
    })))
    const result = await hydrateImageAttachments([{ type: 'image', url: 'https://example.com/fake.png' }])
    expect(result.attachments).toEqual([])
    expect(result.notes.join()).toContain('太大')
  })

  it('超过张数上限时，溢出项中的内网 SSRF 地址和非图片 MIME 仍直接丢弃', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })))
    const result = await hydrateImageAttachments([
      { type: 'image', url: 'https://example.com/1.png' },
      { type: 'image', url: 'https://example.com/2.png' },
      { type: 'image', url: 'https://example.com/3.png' },
      { type: 'image', url: 'https://example.com/4.png' },
      { type: 'image', url: 'http://127.0.0.1:8080/internal.png' },
      { type: 'image', url: 'https://example.com/page.html', contentType: 'text/html' },
      { type: 'image', url: 'https://example.com/5.png', contentType: 'image/png' },
    ])
    expect(result.attachments.filter((a) => a.dataBase64)).toHaveLength(4)
    expect(result.attachments.filter((a) => a.visionSkipped)).toEqual([
      { type: 'image', url: 'https://example.com/5.png', contentType: 'image/png', visionSkipped: true },
    ])
  })

  it('已标记 visionSkipped 的图片重入时不重复下载，且剔除任何残留 base64', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const result = await hydrateImageAttachments([
      { type: 'image', url: 'https://example.com/big.jpg', dataBase64: 'SHOULD_STRIP', visionSkipped: true },
    ])
    expect(fetchMock).not.toHaveBeenCalled()
    expect(result.attachments).toEqual([
      { type: 'image', url: 'https://example.com/big.jpg', visionSkipped: true },
    ])
  })

  it('泛用二进制 MIME 不盖掉下载响应中的真实图片 MIME', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([1]), {
      headers: { 'content-type': 'image/png' },
    })))
    const result = await hydrateImageAttachments([
      { type: 'image', url: 'https://example.com/a.png', contentType: 'application/octet-stream', source: 'quote' },
    ])
    expect(result.attachments[0]).toMatchObject({ contentType: 'image/png', source: 'quote' })
  })
})

/**
 * 回归：图片下载完全不校验 URL、不逐跳、无超时。
 *
 * 旧实现是 `fetch(url, { redirect: 'follow' })`。图片 URL 来自消息（可被伪造），
 * 于是：①内网地址直接抓；②公网地址 302 到 127.0.0.1 / 云元数据也能抓；
 * ③一张挂住不返回的图会一直吃这次事件的 30 秒预算。
 */
describe('图片下载的 SSRF 防护与逐跳校验', () => {
  it('图片地址是内网时直接拒绝，不发起请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'http://127.0.0.1:8080/secret.png' },
      ])
      expect(fetchMock).not.toHaveBeenCalled()
      expect(result.attachments).toHaveLength(0)
      expect(result.notes[0]).toContain('图片地址被拒绝')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('图片地址是云元数据时拒绝', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'http://169.254.169.254/latest/meta-data/' },
      ])
      expect(fetchMock).not.toHaveBeenCalled()
      expect(result.notes[0]).toContain('被拒绝')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('重定向到内网时拒绝（不能只校验初始地址）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 302, headers: { location: 'http://127.0.0.1/secret' } })),
    )
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://example.com/a.png' },
      ])
      expect(result.attachments).toHaveLength(0)
      expect(result.notes[0]).toContain('被拒绝')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('用 manual 模式逐跳跟随：公网重定向照常拿到图片', async () => {
    const calls: Array<{ url: string; redirect?: string; signal?: AbortSignal }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { redirect?: string; signal?: AbortSignal }) => {
        calls.push({ url: String(url), redirect: init?.redirect, signal: init?.signal })
        if (calls.length === 1) {
          return new Response('', { status: 301, headers: { location: 'https://cdn.example.com/b.png' } })
        }
        return new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        })
      }),
    )
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://example.com/a.png' },
      ])
      expect(result.attachments).toHaveLength(1)
      expect(result.attachments[0]?.contentType).toBe('image/png')
      expect(calls).toHaveLength(2)
      // 每一跳都是 manual，插件自己解析 Location 并校验
      expect(calls.every((c) => c.redirect === 'manual')).toBe(true)
      expect(calls[1]?.url).toBe('https://cdn.example.com/b.png')
      expect(calls[0]?.signal).toBeInstanceOf(AbortSignal)
      expect(calls[1]?.signal).toBe(calls[0]?.signal)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('重定向超过 3 跳时放弃', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 302, headers: { location: 'https://example.com/next' } })),
    )
    try {
      const result = await hydrateImageAttachments([
        { type: 'image', url: 'https://example.com/a.png' },
      ])
      expect(result.attachments).toHaveLength(0)
      expect(result.notes[0]).toContain('重定向超过')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('带 abort signal 与超时（不能用无超时的裸 fetch）', async () => {
    let seenSignal: unknown
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init?: { signal?: unknown }) => {
        seenSignal = init?.signal
        return new Response(new Uint8Array([1]), { status: 200 })
      }),
    )
    try {
      await hydrateImageAttachments([{ type: 'image', url: 'https://example.com/a.png' }])
      expect(seenSignal).toBeInstanceOf(AbortSignal)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
