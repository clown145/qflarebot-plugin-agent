/**
 * `http.request` 工具。
 *
 * 核心逻辑照搬 serverless-agent 的 `src/tools/http/client.ts`（276 行，零存储耦合），
 * 但裁掉了 cookie jar（要加密存 D1，吃额度且极少用到）。
 *
 * 保留的关键部分是 **SSRF 防护**：`validateFetchUrl` 会拒绝回环、内网、
 * 链路本地地址，并且**每一跳重定向都重新校验**——只校验初始 URL 的话，
 * 攻击者可以用一个公网地址 302 到 127.0.0.1 绕过。
 */
import type { RegisteredTool, ToolResult } from './types.js'
import { validateFetchUrl } from './http/url-safety.js'

const MAX_BODY_BYTES = 1024 * 1024
/** 回给模型的字符上限（不是字节）。与 web.fetch_page 保持一致 */
const MAX_BODY_CHARS = 20_000
/** binary 模式回给模型的原始字节上限（15 KB → 20,000 base64 字符），避免 1MB 二进制撑爆上下文 */
const MAX_BINARY_BYTES = 15_000
const MAX_REDIRECTS = 3
/** 略短于 definition.timeoutMs（15s），让底层 fetch 在超时或 /stop 时主动断开连接 */
const FETCH_TIMEOUT_MS = 14_000

interface HttpRequestInput {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: string
  /** 为 true 时把响应体按 base64 返回（二进制用） */
  binary?: boolean
}

export function createHttpTool(): RegisteredTool {
  return {
    definition: {
      name: 'http.request',
      title: 'HTTP 请求',
      description:
        '发起一个 HTTP 请求并返回状态码与响应体。只能访问公网地址，内网与回环地址会被拒绝。' +
        '响应体上限 1MB，超出部分会被截断。',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '完整 URL，必须是 http 或 https' },
          method: {
            type: 'string',
            enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'],
            description: '默认 GET',
          },
          headers: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: '请求头',
          },
          body: { type: 'string', description: '请求体（字符串）' },
          binary: {
            type: 'boolean',
            description: '为 true 时响应体按 base64 返回，用于图片等二进制内容',
          },
        },
        required: ['url'],
      },
      // level 3 + http:request scope：普通群成员（level 2）用不了，
      // 群主与管理员（level 4）能用。这是原文 default-policy 的设计
      permission: { level: 3, scopes: ['http:request'] },
      sideEffect: 'external_write',
      timeoutMs: 15_000,
      annotations: { openWorldHint: true },
    },
    source: { type: 'builtin', id: 'http', name: 'HTTP' },

    execute: async (context) => {
      const parsed = context.input as Partial<HttpRequestInput> | undefined
      if (!parsed?.url || typeof parsed.url !== 'string') {
        return fail('bad_request', '缺少 url')
      }

      let current = parsed.url
      const method = (parsed.method ?? 'GET').toUpperCase()

      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const invalid = validateFetchUrl(current)
        if (invalid) return fail('blocked_url', invalid)

        let response: Response
        try {
          response = await fetch(current, {
            method,
            headers: parsed.headers,
            ...(parsed.body && method !== 'GET' && method !== 'HEAD' ? { body: parsed.body } : {}),
            redirect: 'manual',
            signal: fetchSignal(context.signal, FETCH_TIMEOUT_MS),
          })
        } catch (error) {
          if (context.signal?.aborted) {
            return {
              status: 'cancelled',
              error: { code: 'cancelled', message: '请求已取消', retryable: false },
            }
          }
          const timedOut = error instanceof Error && error.name === 'TimeoutError'
          return fail(
            timedOut ? 'timeout' : 'network',
            error instanceof Error ? error.message : String(error),
          )
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location')
          // Workers 下未消费/未取消的响应体会占住并发子请求连接
          await response.body?.cancel().catch(() => {})
          if (!location) return fail('bad_response', '重定向没有 Location 头')
          try {
            current = new URL(location, current).toString()
          } catch {
            return fail('bad_response', '重定向 Location 地址无效')
          }
          continue
        }

        const { bytes, truncated } = await readCapped(
          response,
          parsed.binary ? MAX_BINARY_BYTES : MAX_BODY_BYTES,
        )
        // 结果要回到模型上下文里，文本模式按 20k 字符截断；binary 模式同样限 15KB 原始字节
        // （编码后 20k base64 字符），防止 1MB 二进制塞进模型上下文白烧几十万 token。
        //
        // **binary 模式必须直接用原始字节做 base64**：先 `TextDecoder().decode()`
        // 再 encode 回来是有损的——非 UTF-8 字节会被替换成 U+FFFD（EF BF BD），
        // PNG/JPEG/ZIP 的头几个字节直接损坏，而调用方看不出任何异常。
        // 这也是为什么 readCapped 返回的是 Uint8Array 而不是 string。
        const text = parsed.binary ? '' : decodeCapped(bytes)
        const capped = text.slice(0, MAX_BODY_CHARS)
        return {
          status: 'success',
          output: {
            status: response.status,
            url: current,
            contentType: response.headers.get('content-type') ?? '',
            truncated: truncated || capped.length < text.length,
            ...(parsed.binary ? { bodyBase64: bytesToBase64(bytes) } : { body: capped }),
          },
        }
      }

      return fail('too_many_redirects', `重定向超过 ${MAX_REDIRECTS} 次`)
    },
  }
}

/**
 * 读响应体并截断。按字节数算，不是按字符——中文一个字三字节。
 *
 * **返回原始字节而不是字符串**：binary 模式要拿它直接做 base64，
 * 中间过一次 `TextDecoder` 会破坏非 UTF-8 字节（见调用处注释）。
 */
async function readCapped(
  response: Response,
  maxBytes = MAX_BODY_BYTES,
): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = response.body?.getReader()
  if (!reader) return { bytes: new Uint8Array(0), truncated: false }

  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      chunks.push(value.slice(0, Math.max(0, value.byteLength - (total - maxBytes))))
      truncated = true
      await reader.cancel()
      break
    }
    chunks.push(value)
  }

  const merged = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0))
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }

  return { bytes: merged, truncated }
}

/** 只有文本模式才解码。用非 fatal 解码器：上游编码标错时退化成替换字符，而不是抛错 */
function decodeCapped(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

/** 对原始字节做 base64。分块避免大数组展开成函数参数时爆栈（与 media.ts 同一写法） */
function bytesToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

function fetchSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : signal
}

function fail(code: string, message: string): ToolResult {
  return {
    status: 'failed',
    error: { code, message, retryable: code === 'network' || code === 'timeout' },
  }
}
