import type { BlobData, TreeFile } from '../types'
import { SkillPanelError } from './errors'
import type { BlobStore } from './store'

export async function storeBlobsForFiles(
  blobs: BlobStore,
  files: TreeFile[],
  contents: Record<string, BlobData>
): Promise<void> {
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file.hash)) continue
    seen.add(file.hash)
    if (await blobs.has(file.hash)) continue
    const blob = contents[file.hash]
    if (!blob) {
      throw new SkillPanelError('action_failed', `缺少文件内容，无法保存快照：${file.path}`)
    }
    await blobs.put(file.hash, blob)
  }
}

export async function loadBlobsForFiles(
  blobs: BlobStore,
  files: TreeFile[]
): Promise<Record<string, BlobData>> {
  const contents: Record<string, BlobData> = {}
  const seen = new Set<string>()
  for (const file of files) {
    if (seen.has(file.hash)) continue
    seen.add(file.hash)
    const blob = await blobs.get(file.hash)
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
