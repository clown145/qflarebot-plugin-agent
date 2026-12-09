/**
 * 附件处理：把 QQ 的图片 URL 取回来转成 base64，供视觉模型使用。
 *
 * ## 为什么要下载
 *
 * plugin-llm 的图片内容片段支持两种来源：`url` 和 `data`（base64）。
 * QQ 的图片 URL 带签名且**有效期很短**（几分钟到几小时），而 agent loop 可能
 * 在 cron 段才跑到（最坏 5 分钟后）。直接把 URL 交给上游，等模型真要读时可能已经 403。
 *
 * 所以视觉模型的入站消息尽早取图，转成 base64 存进消息里，减少排队期间链接过期的风险。
 *
 * ## 体积限制从哪来
 *
 * **不是** plugin-llm 的 `body_max_bytes`（256 KB）——那个只管它自己的管理页 API
 * （`PUT /api/config` 之类），`llm.chat()` 是进程内直调、不经那条路，请求方向
 * 没有任何体积校验。真实约束在别处：
 *
 * - **Worker 内存**：一次事件里整个请求体、base64 编码的中间串、克隆出来的
 *   消息副本都要同时存在。免费版 Worker 的内存上限只有 128 MB，而且这是
 *   全机器人所有插件共享的。
 * - **CPU**：base64 编码是纯 CPU 活，而免费版一次事件只有 10 ms CPU。
 *   大图会直接把这一轮算超时。
 * - **上游**：多数 provider 对单张图片有自己的上限（常见 5–20 MB），但那是
 *   上游的规矩，不该由我们替它赌。
 *
 * 所以这里用**两道闸**：单张上限挡掉个别大图，总量上限挡掉「4 张中等图叠起来
 * 依然过大」这种组合。超限的图停止读取并跳过、只留一句说明，整条对话不受影响。
 */
import type { MessageAttachment } from '../types.js'
import { validateFetchUrl } from '../tools/http/url-safety.js'

/**
 * 单张图片上限（原始字节，未编码）。
 *
 * base64 会把体积撑大约 4/3，所以 800 KB 的原图编码后约 1.07 MB。
 * 这个数字是权衡：手机直出的照片常在 2–4 MB，基本都会被挡在这里——
 * 但那种尺寸塞进 Worker 内存和 10 ms CPU 预算里本来就不现实。
 */
const MAX_IMAGE_BYTES = 800_000

/**
 * 一次请求里所有图片的**总量**上限（原始字节）。
 *
 * 光有单张上限不够：4 张各 700 KB 的图全是合法单张，加起来编码后接近 3.7 MB。
 * 总量取 1.5 MB（编码后约 2 MB），在 Worker 内存里留足余量。
 */
const MAX_TOTAL_IMAGE_BYTES = 1_500_000

/** 一次最多取几张图。群里有人连发十几张时不能全下 */
const MAX_IMAGES = 4

/**
 * 单张图片的下载超时。
 *
 * 以前完全没设超时：一张挂住的图会一直占着这次事件的预算（整条事件链只有 30 秒），
 * 用户什么都收不到。5 秒对 CDN 够用，超了就记一句 note 当作「没读到」。
 */
const IMAGE_TIMEOUT_MS = 5_000

export interface DownloadResult {
  attachments: MessageAttachment[]
  /** 下载失败或被跳过的图片说明，会写进正文让模型知道 */
  notes: string[]
}

/** 一次最多跟几跳重定向。与 http.request / web.fetch_page 一致 */
const MAX_REDIRECTS = 3

/**
 * 下载单张图片。**每一跳都过 SSRF 校验**——只校验初始 URL 的话，
 * 攻击者可以让 QQ 的图片地址 302 到 127.0.0.1 / 云元数据地址。
 *
 * 以前这里是 `fetch(url, { redirect: 'follow' })`：不校验、不逐跳、无超时。
 * 三条都是真问题：图片 URL 来自消息（可被伪造），follow 让中间跳数不可见，
 * 没有超时则一张挂住的图能拖死整次事件预算。
 */
async function downloadImage(url: string): Promise<{
  bytes: ArrayBuffer
  contentType: string | null
}> {
  let current = url
  // 所有重定向共用一次下载预算，不能每跳重新获得 5 秒。
  const signal = AbortSignal.timeout(IMAGE_TIMEOUT_MS)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const invalid = validateFetchUrl(current)
    if (invalid) throw new Error(`图片地址被拒绝：${invalid}`)

    const response = await fetch(current, {
      redirect: 'manual',
      signal,
    })

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (!location) throw new Error(`图片地址返回 ${response.status} 但没有 Location`)
      current = new URL(location, current).toString()
      continue
    }

    if (!response.ok) {
      await response.body?.cancel()
      // 保留原来的文案（调用方拼进 notes 给模型看），只是前面多了逐跳校验
      throw new HttpStatusError(response.status)
    }

    const contentType = response.headers.get('content-type')
    return {
      bytes: await readImageBytes(response, contentType),
      contentType,
    }
  }

  throw new Error(`图片地址重定向超过 ${MAX_REDIRECTS} 次`)
}

/** 边读边限量，超限立即取消；不能下载完整大文件后才检查大小。 */
async function readImageBytes(response: Response, contentType: string | null): Promise<ArrayBuffer> {
  const declared = Number(response.headers.get('content-length'))
  if (declared > MAX_IMAGE_BYTES) {
    await response.body?.cancel()
    throw new ImageTooLargeError(declared, contentType)
  }
  if (!response.body) return new ArrayBuffer(0)
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_IMAGE_BYTES) {
        await reader.cancel()
        throw new ImageTooLargeError(size, contentType)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes.buffer
}

class ImageTooLargeError extends Error {
  constructor(
    readonly bytes: number,
    readonly contentType: string | null = null,
  ) {
    super('图片太大')
    this.name = 'ImageTooLargeError'
  }
}

/** 明确声明为非图片类型（如 text/html、application/json）时绝不保留 URL 供后续工具使用 */
function isNonImageContentType(raw: string | null | undefined): boolean {
  const normalized = raw?.split(';')[0]?.trim().toLowerCase()
  if (!normalized) return false
  if (normalized.startsWith('image/')) return false
  if (normalized === 'application/octet-stream') return false
  return true
}

function canRetainUrlOnly(
  image: MessageAttachment,
  responseContentType?: string | null,
): boolean {
  const url = image.url?.trim()
  if (!url || validateFetchUrl(url)) return false
  if (isNonImageContentType(image.contentType)) return false
  if (isNonImageContentType(responseContentType)) return false
  return true
}

function toVisionSkipped(
  image: MessageAttachment,
  responseContentType?: string | null,
): MessageAttachment {
  const { dataBase64: _dropped, ...rest } = image
  const detected = responseContentType?.split(';')[0]?.trim().toLowerCase()
  return {
    ...rest,
    ...(detected?.startsWith('image/') && !rest.contentType?.startsWith('image/')
      ? { contentType: detected }
      : {}),
    visionSkipped: true,
  }
}

/** 只用来区分「HTTP 状态码不对」与其它错误，文案在 catch 里统一拼 */
class HttpStatusError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
    this.name = 'HttpStatusError'
  }
}

/**
 * 把图片附件下载成 base64。
 *
 * 失败不抛异常——附件下载不了不该让整条消息丢失。失败信息会作为 notes 返回，
 * 由调用方拼进正文，模型能据此告诉用户"图片没读到"。
 */
export async function hydrateImageAttachments(
  attachments: MessageAttachment[],
): Promise<DownloadResult> {
  const allImages = attachments.filter((a) => a.type === 'image')
  const images = allImages.slice(0, MAX_IMAGES)
  const overflowImages = allImages.slice(MAX_IMAGES)
  const rest = attachments.filter((a) => a.type !== 'image')

  const notes: string[] = []
  if (overflowImages.length > 0) {
    notes.push(`图片超过 ${MAX_IMAGES} 张，其余没有读取`)
  }
  const hydrated: MessageAttachment[] = []
  /** 已收下图片的原始字节总和（base64 前的口径） */
  let totalBytes = 0

  for (const image of images) {
    if (image.visionSkipped) {
      if (canRetainUrlOnly(image)) hydrated.push(toVisionSkipped(image))
      continue
    }

    // 已经有 base64 的（重入路径）：按编码后的长度折回原始字节，同样要计入总量。
    // 不折回来就会漏算——一张已有的 700 KB 图 + 三张新图还是可能超限。
    if (image.dataBase64) {
      const rawEstimate = Math.ceil((image.dataBase64.length * 3) / 4)
      if (rawEstimate > MAX_IMAGE_BYTES) {
        notes.push(`有一张图片太大（${Math.round(rawEstimate / 1024)} KB），没有读取`)
        if (canRetainUrlOnly(image)) hydrated.push(toVisionSkipped(image))
        continue
      }
      if (totalBytes + rawEstimate > MAX_TOTAL_IMAGE_BYTES) {
        notes.push('图片总大小超过上限，最后几张没有读取')
        if (canRetainUrlOnly(image)) hydrated.push(toVisionSkipped(image))
        continue
      }
      totalBytes += rawEstimate
      hydrated.push(image)
      continue
    }

    if (!image.url) {
      notes.push('有一张图片没有可用的地址，没能读取')
      continue
    }

    try {
      const response = await downloadImage(image.url)

      const buffer = response.bytes
      // 单张合格但累计超限：说明「几张中等图叠起来」已经逼近内存与 CPU 预算
      if (totalBytes + buffer.byteLength > MAX_TOTAL_IMAGE_BYTES) {
        notes.push('图片总大小超过上限，最后几张没有读取')
        if (canRetainUrlOnly(image, response.contentType)) {
          hydrated.push(toVisionSkipped(image, response.contentType))
        }
        continue
      }
      totalBytes += buffer.byteLength

      hydrated.push({
        ...image,
        dataBase64: arrayBufferToBase64(buffer),
        contentType: image.contentType?.startsWith('image/')
          ? image.contentType
          : response.contentType?.startsWith('image/') ? response.contentType : 'image/jpeg',
      })
    } catch (error) {
      if (error instanceof ImageTooLargeError) {
        notes.push(`有一张图片太大（${Math.round(error.bytes / 1024)} KB），没有读取`)
        if (canRetainUrlOnly(image, error.contentType)) {
          hydrated.push(toVisionSkipped(image, error.contentType))
        }
        continue
      }
      if (error instanceof HttpStatusError) {
        notes.push(`有一张图片下载失败（HTTP ${error.status}）`)
        continue
      }
      notes.push(`有一张图片下载出错：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  for (const image of overflowImages) {
    if (canRetainUrlOnly(image)) {
      hydrated.push(toVisionSkipped(image))
    }
  }

  return { attachments: [...hydrated, ...rest], notes }
}

/** base64 编码。分块避免大数组展开成函数参数时爆栈 */
function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const CHUNK = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}
