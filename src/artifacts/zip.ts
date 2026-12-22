/**
 * Xiaoman Artifact Engine V1.0 — WinterCG 原生 ZIP / Deflate 归档与防 ZIP Bomb 解包引擎
 *
 * 技术特点：
 * - 零 Node.js 依赖、零第三方重型包：直接复用 V8/workerd C++ 原生实现的
 *   `CompressionStream('deflate-raw' | 'deflate')` 与 `DecompressionStream('deflate-raw' | 'deflate')`；
 * - 内置流式 **ZIP Bomb 防护**：在流式解压过程中实时统计条目数、单文件解压体积、总解压体积与膨胀倍率，
 *   一旦越界立即中止流并抛出安全异常，绝不先把炸弹完整读入 Worker 128 MB 内存；
 * - 内置 **Zip Slip 路径穿越拦截**：严禁归档内出现 `..`、绝对路径或空字节条目。
 */
import { concatBytes, utf8Decode, utf8Encode } from './binary.js'

/** ZIP 解压安全配额 */
export interface ZipUnpackLimits {
  /** 最大文件条目数（默认 512） */
  maxEntries?: number
  /** 单个条目最大解压字节数（默认 20 MB） */
  maxEntryBytes?: number
  /** 整个压缩包最大累计解压字节数（默认 40 MB） */
  maxTotalBytes?: number
  /** 最大允许压缩膨胀比（默认 100 倍；小文件 <64KB 豁免比例误杀） */
  maxExpansionRatio?: number
}

const DEFAULT_ZIP_LIMITS: Required<ZipUnpackLimits> = {
  maxEntries: 512,
  maxEntryBytes: 20 * 1024 * 1024,
  maxTotalBytes: 40 * 1024 * 1024,
  maxExpansionRatio: 100,
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.byteLength; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/** C++ 原生 `deflate-raw`（ZIP 用）或 `deflate`（PDF FlateDecode 用）压缩 */
export async function deflateBytes(
  data: Uint8Array,
  format: 'deflate-raw' | 'deflate' = 'deflate-raw',
): Promise<Uint8Array> {
  if (data.byteLength === 0) return new Uint8Array(0)
  const cs = new CompressionStream(format)
  const writer = cs.writable.getWriter()
  const payload =
    data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data
      : data.slice()
  await writer.write(payload as unknown as BufferSource)
  await writer.close()
  return new Uint8Array(await new Response(cs.readable).arrayBuffer())
}

/** 带实时字节上限熔断的流式解压（防御 ZIP Bomb / Flate Bomb） */
export async function inflateBytesBounded(
  compressed: Uint8Array,
  maxOutputBytes: number,
  format: 'deflate-raw' | 'deflate' = 'deflate-raw',
): Promise<Uint8Array> {
  if (compressed.byteLength === 0) return new Uint8Array(0)
  const ds = new DecompressionStream(format)
  const writer = ds.writable.getWriter()
  const payload =
    compressed.byteOffset === 0 && compressed.byteLength === compressed.buffer.byteLength
      ? compressed
      : compressed.slice()

  // 异步喂入压缩数据并捕获流中断错误
  const writePromise = writer
    .write(payload as unknown as BufferSource)
    .then(() => writer.close())
    .catch(() => undefined)

  const reader = ds.readable.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxOutputBytes) {
        await reader.cancel('zip_bomb_limit_exceeded').catch(() => undefined)
        throw new Error(`解压体积超过安全上限（>${maxOutputBytes} 字节），疑似 ZIP Bomb，已中止解包`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
    await writePromise
  }

  return concatBytes(chunks)
}

function assertSafeZipEntryPath(entryPath: string): string {
  const normalized = entryPath.replace(/\\/g, '/')
  if (
    !normalized ||
    normalized.includes('\0') ||
    normalized.startsWith('/') ||
    /^[A-Za-z]:/.test(normalized)
  ) {
    throw new Error(`ZIP 包含非法绝对路径条目：${JSON.stringify(entryPath)}`)
  }
  const parts = normalized.split('/')
  if (parts.some((p) => p === '..')) {
    throw new Error(`ZIP 包含路径穿越条目（Zip Slip）：${JSON.stringify(entryPath)}`)
  }
  return parts.filter(Boolean).join('/')
}

export interface ZipInputEntry {
  path: string
  data: Uint8Array | string
  /** 图片等已压缩媒体可设 `store: true` 免二次压缩省 CPU */
  store?: boolean
}

/**
 * 将一组内存文件打包为标准 PKZIP (OOXML 100% 兼容：UTF-8 标志位 `0x0800`、精确本地头 + 中央目录 + EOCD)。
 */
export async function createZipArchive(entries: readonly ZipInputEntry[]): Promise<Uint8Array> {
  const localChunks: Uint8Array[] = []
  const centralChunks: Uint8Array[] = []
  let localOffset = 0
  let entryCount = 0

  // 固定 DOS 时间戳（2026-01-01 08:00:00），保证同内容的校验稳定性且兼容所有 Office 版本
  const dosTime = (8 << 11) | (0 << 5) | 0
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1

  for (const item of entries) {
    const safePath = assertSafeZipEntryPath(item.path)
    const nameBytes = utf8Encode(safePath)
    const rawBytes = typeof item.data === 'string' ? utf8Encode(item.data) : item.data
    const checksum = crc32(rawBytes)

    const shouldStore = item.store === true || rawBytes.byteLength < 64
    const deflated = shouldStore ? rawBytes : await deflateBytes(rawBytes, 'deflate-raw')
    const useDeflate = !shouldStore && deflated.byteLength < rawBytes.byteLength
    const bodyBytes = useDeflate ? deflated : rawBytes
    const method = useDeflate ? 8 : 0

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.byteLength)
    const lv = new DataView(localHeader.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true) // version needed: 2.0
    lv.setUint16(6, 0x0800, true) // UTF-8 filename flag
    lv.setUint16(8, method, true)
    lv.setUint16(10, dosTime, true)
    lv.setUint16(12, dosDate, true)
    lv.setUint32(14, checksum, true)
    lv.setUint32(18, bodyBytes.byteLength, true)
    lv.setUint32(22, rawBytes.byteLength, true)
    lv.setUint16(26, nameBytes.byteLength, true)
    lv.setUint16(28, 0, true)
    localHeader.set(nameBytes, 30)

    localChunks.push(localHeader, bodyBytes)

    // Central Directory Header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.byteLength)
    const cv = new DataView(centralHeader.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true) // version made by
    cv.setUint16(6, 20, true) // version needed
    cv.setUint16(8, 0x0800, true) // UTF-8 flag
    cv.setUint16(10, method, true)
    cv.setUint16(12, dosTime, true)
    cv.setUint16(14, dosDate, true)
    cv.setUint32(16, checksum, true)
    cv.setUint32(20, bodyBytes.byteLength, true)
    cv.setUint32(24, rawBytes.byteLength, true)
    cv.setUint16(28, nameBytes.byteLength, true)
    cv.setUint16(30, 0, true) // extra len
    cv.setUint16(32, 0, true) // comment len
    cv.setUint16(34, 0, true) // disk number
    cv.setUint16(36, 0, true) // internal attrs
    cv.setUint32(38, 0, true) // external attrs
    cv.setUint32(42, localOffset, true)
    centralHeader.set(nameBytes, 46)

    centralChunks.push(centralHeader)
    localOffset += localHeader.byteLength + bodyBytes.byteLength
    entryCount += 1
  }

  let centralSize = 0
  for (const c of centralChunks) centralSize += c.byteLength

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(4, 0, true)
  ev.setUint16(6, 0, true)
  ev.setUint16(8, entryCount, true)
  ev.setUint16(10, entryCount, true)
  ev.setUint32(12, centralSize, true)
  ev.setUint32(16, localOffset, true)
  ev.setUint16(20, 0, true)

  return concatBytes([...localChunks, ...centralChunks, eocd])
}

/**
 * 从中央目录安全解析并解包 ZIP 文件（防 ZIP Bomb、防 Zip Slip、校验 CRC32 完整性）。
 */
export async function readZipArchive(
  zipBytes: Uint8Array,
  limits: ZipUnpackLimits = {},
): Promise<Map<string, Uint8Array>> {
  const cfg = { ...DEFAULT_ZIP_LIMITS, ...limits }
  if (zipBytes.byteLength < 22) {
    throw new Error('ZIP 文件损坏：长度不足最小 EOCD 结构（<22 字节）')
  }
  if (zipBytes[0] !== 0x50 || zipBytes[1] !== 0x4b) {
    throw new Error('ZIP 文件损坏：缺少 PK 文件头签名')
  }

  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength)

  // 从尾部向前查找 EOCD 签名 0x06054b50（允许最多 64KB 尾部注释）
  const minSearchOffset = Math.max(0, zipBytes.byteLength - 22 - 0xffff)
  let eocdOffset = -1
  for (let pos = zipBytes.byteLength - 22; pos >= minSearchOffset; pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error('ZIP 文件损坏：未找到中央目录结束记录（EOCD）')
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true)
  const centralSize = view.getUint32(eocdOffset + 12, true)
  const centralOffset = view.getUint32(eocdOffset + 16, true)

  if (totalEntries > cfg.maxEntries) {
    throw new Error(`ZIP 条目数（${totalEntries}）超过安全上限（${cfg.maxEntries}），已拒绝解包`)
  }
  if (centralOffset + centralSize > zipBytes.byteLength) {
    throw new Error('ZIP 文件损坏：中央目录偏移越界')
  }

  const out = new Map<string, Uint8Array>()
  let cursor = centralOffset
  const centralEnd = centralOffset + centralSize
  let totalUncompressed = 0

  for (let idx = 0; idx < totalEntries && cursor < centralEnd; idx++) {
    if (cursor + 46 > zipBytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('ZIP 文件损坏：中央目录条目头签名非法')
    }

    const method = view.getUint16(cursor + 10, true)
    const expectedCrc = view.getUint32(cursor + 16, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)

    if (cursor + 46 + nameLen > zipBytes.byteLength) {
      throw new Error('ZIP 文件损坏：中央目录文件名越界')
    }
    const rawName = utf8Decode(zipBytes.subarray(cursor + 46, cursor + 46 + nameLen))
    cursor += 46 + nameLen + extraLen + commentLen

    // 跳过纯目录项
    if (rawName.endsWith('/')) continue

    const safePath = assertSafeZipEntryPath(rawName)

    if (uncompressedSize > cfg.maxEntryBytes) {
      throw new Error(
        `ZIP 条目 "${safePath}" 声明大小（${uncompressedSize} 字节）超过单文件上限（${cfg.maxEntryBytes} 字节）`,
      )
    }
    if (totalUncompressed + uncompressedSize > cfg.maxTotalBytes) {
      throw new Error(
        `ZIP 累计解压大小超过总安全上限（${cfg.maxTotalBytes} 字节），疑似 ZIP Bomb`,
      )
    }
    if (
      uncompressedSize > 64 * 1024 &&
      compressedSize > 0 &&
      uncompressedSize / compressedSize > cfg.maxExpansionRatio
    ) {
      throw new Error(
        `ZIP 条目 "${safePath}" 压缩膨胀比（${Math.round(uncompressedSize / compressedSize)}x）超过安全阈值（${cfg.maxExpansionRatio}x），疑似 ZIP Bomb`,
      )
    }

    // 定位本地文件头
    if (
      localHeaderOffset + 30 > zipBytes.byteLength ||
      view.getUint32(localHeaderOffset, true) !== 0x04034b50
    ) {
      throw new Error(`ZIP 条目 "${safePath}" 本地文件头签名损坏`)
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true)
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const dataEnd = dataStart + compressedSize
    if (dataEnd > zipBytes.byteLength) {
      throw new Error(`ZIP 条目 "${safePath}" 数据区越界截断`)
    }

    const compressedSlice = zipBytes.subarray(dataStart, dataEnd)
    let entryBytes: Uint8Array
    if (method === 0) {
      entryBytes = compressedSlice.slice()
    } else if (method === 8) {
      const remainingBudget = Math.min(cfg.maxEntryBytes, cfg.maxTotalBytes - totalUncompressed)
      entryBytes = await inflateBytesBounded(compressedSlice, remainingBudget, 'deflate-raw')
    } else {
      throw new Error(`ZIP 条目 "${safePath}" 使用了不支持的压缩算法（method=${method}）`)
    }

    totalUncompressed += entryBytes.byteLength
    if (totalUncompressed > cfg.maxTotalBytes) {
      throw new Error(`ZIP 实际累计解压体积超过上限（${cfg.maxTotalBytes} 字节）`)
    }
    if (
      entryBytes.byteLength > 64 * 1024 &&
      compressedSize > 0 &&
      entryBytes.byteLength / compressedSize > cfg.maxExpansionRatio
    ) {
      throw new Error(`ZIP 条目 "${safePath}" 实际解压膨胀比异常，疑似伪造头部的 ZIP Bomb`)
    }

    const actualCrc = crc32(entryBytes)
    if (expectedCrc !== 0 && actualCrc !== expectedCrc) {
      throw new Error(`ZIP 条目 "${safePath}" CRC32 校验失败（文件已损坏）`)
    }

    out.set(safePath, entryBytes)
  }

  return out
}
