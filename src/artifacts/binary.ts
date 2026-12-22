/**
 * Xiaoman Artifact Engine V1.0 — Web 标准二进制、哈希、XML 清洗与图像宽高解析工具
 *
 * 100% 基于 WinterCG / Web 标准 API（`crypto.subtle`、`TextEncoder`、`btoa`/`atob`），零 Node 依赖。
 */

const XML_UNSAFE_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g

/**
 * 严格转义 XML 1.0 文本内容，并剥离会导致 Word / PowerPoint / Excel 报「文件已损坏」的控制字符。
 */
export function escapeXml(value: string): string {
  const cleaned = value.replace(XML_UNSAFE_CONTROL_CHARS, '')
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** 反转义常见 XML 实体（用于读取 OOXML `<w:t>` / `<a:t>` / `<t>` 文本） */
export function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : ''
    })
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&')
}

export function utf8Encode(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

export function utf8Decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes)
}

/** 计算二进制内容的 SHA-256 十六进制校验和 */
export async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const buffer = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : bytes.slice().buffer
  const digest = await crypto.subtle.digest('SHA-256', buffer)
  const arr = new Uint8Array(digest)
  let hex = ''
  for (const b of arr) {
    hex += b.toString(16).padStart(2, '0')
  }
  return hex
}

/** 分块安全地将 `Uint8Array` 转为 Base64 字符串（避免大文件参数展开爆栈） */
export function uint8ToBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000
  const parts: string[] = []
  for (let i = 0; i < bytes.byteLength; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK)
    parts.push(String.fromCharCode(...slice))
  }
  return btoa(parts.join(''))
}

/** 将 Base64（自动剥离可选 `data:...;base64,` 头）解码为 `Uint8Array` */
export function base64ToUint8(base64Input: string): Uint8Array {
  const commaIdx = base64Input.indexOf(',')
  const clean = (
    base64Input.startsWith('data:') && commaIdx !== -1
      ? base64Input.slice(commaIdx + 1)
      : base64Input
  ).replace(/\s+/g, '')
  const binary = atob(clean)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

/** 拼接多个 `Uint8Array` */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0
  for (const c of chunks) total += c.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

/**
 * 直接从 PNG / JPEG 文件头解析真实像素宽高与格式，无需依赖 Canvas，
 * 用于 DOCX / PPTX / PDF / XLSX 插图时精确维持原始宽高比，彻底消除图片拉伸失真。
 */
export function parseImageHeader(bytes: Uint8Array): {
  format: 'png' | 'jpeg'
  mimeType: 'image/png' | 'image/jpeg'
  widthPx: number
  heightPx: number
} | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A + length(4) + "IHDR"(4) + width(4 BE) + height(4 BE)
  if (
    bytes.byteLength >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const widthPx = view.getUint32(16, false)
    const heightPx = view.getUint32(20, false)
    if (widthPx > 0 && heightPx > 0) {
      return { format: 'png', mimeType: 'image/png', widthPx, heightPx }
    }
  }

  // JPEG: FF D8 ... 扫描 SOF0/SOF1/SOF2 (FF C0 / C1 / C2)
  if (bytes.byteLength >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    while (offset + 8 < bytes.byteLength) {
      if (bytes[offset] !== 0xff) {
        offset += 1
        continue
      }
      const marker = bytes[offset + 1]!
      if (marker === 0xff) {
        offset += 1
        continue
      }
      if (marker === 0xd8 || marker === 0xd9) {
        offset += 2
        continue
      }
      if (offset + 4 > bytes.byteLength) break
      const segLen = view.getUint16(offset + 2, false)
      if (segLen < 2) break
      if (
        (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) &&
        offset + 9 <= bytes.byteLength
      ) {
        const heightPx = view.getUint16(offset + 5, false)
        const widthPx = view.getUint16(offset + 7, false)
        if (widthPx > 0 && heightPx > 0) {
          return { format: 'jpeg', mimeType: 'image/jpeg', widthPx, heightPx }
        }
      }
      offset += 2 + segLen
    }
  }

  return null
}

/**
 * 按目标框计算保持原始宽高比的 `contain` 尺寸（杜绝图片比例失真）。
 */
export function fitAspectRatio(
  srcWidth: number,
  srcHeight: number,
  maxWidth: number,
  maxHeight: number,
): { width: number; height: number } {
  if (srcWidth <= 0 || srcHeight <= 0) {
    return { width: maxWidth, height: maxHeight }
  }
  const scale = Math.min(maxWidth / srcWidth, maxHeight / srcHeight)
  return {
    width: Math.round(srcWidth * scale * 100) / 100,
    height: Math.round(srcHeight * scale * 100) / 100,
  }
}
