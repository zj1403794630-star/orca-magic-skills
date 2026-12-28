// File-backed content-addressed blob store for whole-directory snapshots. Orca's plugin storage
// rejects values over 256 KiB (and caps total size), so snapshot contents live on disk in the
// plugin's own data directory (default ~/.orca/skill-panel/blobs/<sha256>.json).
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { BlobData } from '../types'
import { SkillPanelError } from './errors'
import type { BlobStore } from './store'

const HASH_PATTERN = /^[a-f0-9]{64}$/

export function isBlobData(value: unknown): value is BlobData {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    (record.encoding === 'utf8' || record.encoding === 'base64') && typeof record.data === 'string'
  )
}

function assertHash(hash: string): void {
  if (!HASH_PATTERN.test(hash)) {
    throw new SkillPanelError('invalid_params', '无效的快照内容哈希。')
  }
}

export function blobFilePath(directory: string, hash: string): string {
  assertHash(hash)
  return path.join(directory, `${hash}.json`)
}

export function fileBlobStore(getDirectory: () => string): BlobStore {
  return {
    async get(hash: string): Promise<BlobData | null> {
      assertHash(hash)
      let raw: string
      try {
        raw = fs.readFileSync(blobFilePath(getDirectory(), hash), 'utf8')
      } catch {
        return null
      }
      try {
        const parsed: unknown = JSON.parse(raw)
        return isBlobData(parsed) ? parsed : null
      } catch {
        return null
      }
    },
    async has(hash: string): Promise<boolean> {
      assertHash(hash)
      try {
        return fs.existsSync(blobFilePath(getDirectory(), hash))
      } catch {
        return false
      }
    },
    async put(hash: string, blob: BlobData): Promise<void> {
      const dir = getDirectory()
      const target = blobFilePath(dir, hash)
      const temp = path.join(
        dir,
        `.tmp-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
      )
      try {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(temp, JSON.stringify({ encoding: blob.encoding, data: blob.data }), 'utf8')
        fs.renameSync(temp, target)
      } catch (error) {
        try {
          fs.rmSync(temp, { force: true })
        } catch {
          // Ignore cleanup failure.
        }
        throw new SkillPanelError(
          'action_failed',
          `写入快照内容失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
  }
}

export type MemoryBlobStore = BlobStore & {
  remove(hash: string): void
  size(): number
  clear(): void
}

export function memoryBlobStore(): MemoryBlobStore {
  const values = new Map<string, string>()
  return {
    async get(hash: string): Promise<BlobData | null> {
      const raw = values.get(hash)
      if (raw === undefined) return null
      const parsed: unknown = JSON.parse(raw)
      return isBlobData(parsed) ? parsed : null
    },
    async put(hash: string, blob: BlobData): Promise<void> {
      assertHash(hash)
      values.set(hash, JSON.stringify({ encoding: blob.encoding, data: blob.data }))
    },
    async has(hash: string): Promise<boolean> {
      return values.has(hash)
    },
    remove(hash: string): void {
      values.delete(hash)
    },
    size(): number {
      return values.size
    },
    clear(): void {
      values.clear()
    }
  }
}
