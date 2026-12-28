// Content-addressed blob store in the plugin's own storage. Unchanged files are stored once and
// shared by every version snapshot, so whole-directory snapshots stay small.
import type { BlobData, TreeFile } from '../types'
import { SkillPanelError } from './errors'
import type { StoreLike } from './store'

export const BLOB_STORAGE_PREFIX = 'sp.blob.'

export function blobStorageKey(hash: string): string {
  return `${BLOB_STORAGE_PREFIX}${hash}`
}

function isBlobData(value: unknown): value is BlobData {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    (record.encoding === 'utf8' || record.encoding === 'base64') && typeof record.data === 'string'
  )
}

export async function loadBlob(store: StoreLike, hash: string): Promise<BlobData | null> {
  const raw = await store.get(blobStorageKey(hash))
  return isBlobData(raw) ? raw : null
}

export async function storeBlob(store: StoreLike, hash: string, blob: BlobData): Promise<void> {
  if (await loadBlob(store, hash)) return
  await store.set(blobStorageKey(hash), { encoding: blob.encoding, data: blob.data })
}

export async function storeBlobsForFiles(
  store: StoreLike,
  files: TreeFile[],
  contents: Record<string, BlobData>
): Promise<void> {
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file.hash)) continue
    seen.add(file.hash)
    const blob = contents[file.hash]
    if (!blob) {
      throw new SkillPanelError('action_failed', `缺少文件内容，无法保存快照：${file.path}`)
    }
    await storeBlob(store, file.hash, blob)
  }
}

export async function loadBlobsForFiles(
  store: StoreLike,
  files: TreeFile[]
): Promise<Record<string, BlobData>> {
  const contents: Record<string, BlobData> = {}
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file.hash)) continue
    seen.add(file.hash)
    const blob = await loadBlob(store, file.hash)
    if (!blob) {
      throw new SkillPanelError(
        'not_found',
        `版本快照缺少文件内容（${file.path}，sha256 ${file.hash.slice(0, 8)}），无法还原该版本。`
      )
    }
    contents[file.hash] = blob
  }
  return contents
}
