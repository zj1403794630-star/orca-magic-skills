// Dependency-free ZIP reader for importing skills. Supports stored (0) and deflate (8) entries,
// rejects encrypted / zip64 / symlink entries, path traversal, absolute paths, unsafe names and
// oversized archives (zip-bomb guard: declared sizes, per-inflate output cap and total cap).
import { inflateRawSync } from 'node:zlib'
import { SkillPanelError } from './errors'
import {
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_FILES,
  IMPORT_MAX_TOTAL_BYTES,
  IMPORT_MAX_ZIP_ENTRIES
} from './limits'
import { isSafeRelativeSkillPath } from './pathSafety'

export type ZipEntry = {
  path: string
  data: Uint8Array
}

const EOCD_SIG = 0x06054b50
const CENTRAL_SIG = 0x02014b50
const LOCAL_SIG = 0x04034b50

function invalid(message: string): SkillPanelError {
  return new SkillPanelError('invalid_params', message)
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true)
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true)
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function findEocd(view: DataView, length: number): number {
  const min = Math.max(0, length - 22 - 65535)
  for (let i = length - 22; i >= min; i--) {
    if (readU32(view, i) !== EOCD_SIG) continue
    const commentLength = readU16(view, i + 20)
    if (i + 22 + commentLength <= length) return i
  }
  return -1
}

function normalizeEntryPath(rawName: string): string | null {
  // null means "skip this entry" (dot-prefixed or macOS metadata); throws on unsafe paths.
  const slashed = rawName.replace(/\\/g, '/')
  if (slashed.includes('\u0000')) throw invalid(`压缩包包含非法文件名：${rawName}`)
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) {
    throw invalid(`压缩包包含绝对路径条目，已拒绝：${rawName}`)
  }
  const rawParts = slashed.split('/').filter((part) => part !== '')
  for (const part of rawParts) {
    if (part === '..') throw invalid(`压缩包包含路径穿越条目（..），已拒绝：${rawName}`)
  }
  if (rawParts.length === 0) return null
  if (rawParts[0] === '__MACOSX') return null
  if (rawParts.some((part) => part === '.' || part.startsWith('.'))) return null
  const normalized = rawParts.join('/')
  if (!isSafeRelativeSkillPath(normalized)) {
    throw invalid(`压缩包包含不安全的文件路径，已拒绝：${rawName}`)
  }
  return normalized
}

/** Extracts regular file entries from an in-memory ZIP archive with strict safety limits. */
export function extractZipEntries(bytes: Uint8Array): ZipEntry[] {
  const length = bytes.length
  if (length < 22) throw invalid('ZIP 压缩包损坏或不是有效的 ZIP 文件。')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const eocd = findEocd(view, length)
  if (eocd < 0) throw invalid('ZIP 压缩包损坏或不是有效的 ZIP 文件。')

  const diskNumber = readU16(view, eocd + 4)
  const cdDisk = readU16(view, eocd + 6)
  const entriesOnDisk = readU16(view, eocd + 8)
  const totalEntries = readU16(view, eocd + 10)
  const cdSize = readU32(view, eocd + 12)
  const cdOffset = readU32(view, eocd + 16)
  if (diskNumber !== 0 || cdDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw invalid('不支持分卷 ZIP 压缩包。')
  }
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
    throw invalid('不支持 ZIP64 压缩包，请改用普通 ZIP 或本地目录导入。')
  }
  if (cdOffset + cdSize > length) {
    throw invalid('ZIP 压缩包目录区损坏。')
  }
  if (totalEntries > IMPORT_MAX_ZIP_ENTRIES) {
    throw invalid(`ZIP 压缩包条目过多（${totalEntries} 个，上限 ${IMPORT_MAX_ZIP_ENTRIES} 个），已拒绝导入。`)
  }

  const seen = new Set<string>()
  const entries: ZipEntry[] = []
  let totalBytes = 0
  let cursor = cdOffset
  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > length || readU32(view, cursor) !== CENTRAL_SIG) {
      throw invalid('ZIP 压缩包目录项损坏。')
    }
    const versionMadeBy = readU16(view, cursor + 4)
    const flags = readU16(view, cursor + 8)
    const method = readU16(view, cursor + 10)
    const expectedCrc = readU32(view, cursor + 16)
    const compressedSize = readU32(view, cursor + 20)
    const uncompressedSize = readU32(view, cursor + 24)
    const nameLength = readU16(view, cursor + 28)
    const extraLength = readU16(view, cursor + 30)
    const commentLength = readU16(view, cursor + 32)
    const externalAttrs = readU32(view, cursor + 38)
    const localOffset = readU32(view, cursor + 42)
    const next = cursor + 46 + nameLength + extraLength + commentLength
    if (next > length) throw invalid('ZIP 压缩包目录项损坏。')
    const rawName = new TextDecoder('utf-8').decode(
      bytes.subarray(cursor + 46, cursor + 46 + nameLength)
    )
    cursor = next

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw invalid('不支持 ZIP64 压缩包，请改用普通 ZIP 或本地目录导入。')
    }
    if ((flags & 0x1) !== 0) {
      throw invalid(`ZIP 压缩包包含加密条目，暂不支持：${rawName}`)
    }
    const madeByUnix = versionMadeBy >> 8 === 3
    const unixMode = (externalAttrs >>> 16) & 0xffff
    if (madeByUnix && (unixMode & 0o170000) === 0o120000) {
      throw invalid(`ZIP 压缩包包含符号链接条目，已拒绝导入：${rawName}`)
    }
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\') || (madeByUnix && (unixMode & 0o170000) === 0o040000)
    const normalized = normalizeEntryPath(rawName)
    if (isDirectory || normalized === null) continue

    const key = normalized.toLowerCase()
    if (seen.has(key)) {
      throw invalid(`ZIP 压缩包包含重复路径，已拒绝导入：${rawName}`)
    }
    seen.add(key)

    if (entries.length >= IMPORT_MAX_FILES) {
      throw invalid(`技能文件数超过上限（最多 ${IMPORT_MAX_FILES} 个文件），已拒绝导入。`)
    }
    if (uncompressedSize > IMPORT_MAX_FILE_BYTES) {
      throw invalid(`ZIP 条目过大（${rawName}，${uncompressedSize} 字节，单文件上限 ${IMPORT_MAX_FILE_BYTES} 字节）。`)
    }
    totalBytes += uncompressedSize
    if (totalBytes > IMPORT_MAX_TOTAL_BYTES) {
      throw invalid(`ZIP 解压后总大小超过上限（上限 ${IMPORT_MAX_TOTAL_BYTES} 字节），已拒绝导入。`)
    }
    if (method !== 0 && method !== 8) {
      throw invalid(`不支持的 ZIP 压缩方式（method ${method}）：${rawName}`)
    }

    if (localOffset + 30 > length || readU32(view, localOffset) !== LOCAL_SIG) {
      throw invalid(`ZIP 本地文件头损坏：${rawName}`)
    }
    const localNameLength = readU16(view, localOffset + 26)
    const localExtraLength = readU16(view, localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    if (dataStart + compressedSize > length) {
      throw invalid(`ZIP 压缩数据越界：${rawName}`)
    }
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
    let data: Uint8Array
    if (method === 0) {
      if (compressedSize !== uncompressedSize) {
        throw invalid(`ZIP 条目大小不一致：${rawName}`)
      }
      data = compressed.slice()
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, uncompressedSize) })
      } catch {
        throw invalid(`ZIP 条目解压失败或超出声明大小（疑似压缩炸弹）：${rawName}`)
      }
      if (data.length !== uncompressedSize) {
        throw invalid(`ZIP 条目解压后大小与声明不一致（疑似压缩炸弹）：${rawName}`)
      }
    }
    if (crc32(data) !== expectedCrc) {
      throw invalid(`ZIP 条目校验失败（CRC 不匹配）：${rawName}`)
    }
    entries.push({ path: normalized, data })
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return entries
}
