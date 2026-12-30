import type {
  BlobData,
  DiffResult,
  FileChange,
  FileChangeStats,
  TreeFile
} from '../types'
import { blobToText } from './blobCodec'
import { diffLines } from './diff'
import {
  capDiff,
  DIFFERENCE_BYTE_BUDGET,
  FILE_DIFF_UNIFIED_CAP,
  SKILL_DIFF_UNIFIED_CAP,
  jsonByteLength,
  MAX_INLINE_DIFF_FILE_SIZE
} from './limits'
import type { BlobStore } from './store'
import { compareTreePaths, diffTreeFiles } from './tree'

const SKILL_PATH = 'SKILL.md'

export type FileChangePageResult = {
  fileChanges: FileChange[]
  fileStats: FileChangeStats
  fileTotal: number
  fileOffset: number
  fileLimit: number
  hasMoreFiles: boolean
}

type ChangeMeta = {
  path: string
  type: 'added' | 'removed' | 'modified'
  oldFile?: TreeFile
  newFile?: TreeFile
}

function countMeta(metas: ChangeMeta[]): FileChangeStats {
  const stats: FileChangeStats = { added: 0, modified: 0, removed: 0 }
  for (const meta of metas) {
    if (meta.type === 'added') stats.added++
    else if (meta.type === 'removed') stats.removed++
    else stats.modified++
  }
  return stats
}

/**
 * Builds one bounded page of file-level changes between two directory manifests.
 * Inline unified diffs are computed for added/removed/modified UTF-8 text files small enough
 * to fit, and are omitted (with `diffOmitted: true`) once the page byte budget is reached.
 */
export async function buildFileChangePage(params: {
  fromFiles: TreeFile[]
  toFiles: TreeFile[]
  blobs: BlobStore
  offset: number
  limit: number
  /** Skip the inline diff of SKILL.md (callers show it separately as the top-level skillDiff). */
  omitSkillDiff?: boolean
  byteBudget?: number
}): Promise<FileChangePageResult> {
  const delta = diffTreeFiles(params.fromFiles, params.toFiles)
  const metas: ChangeMeta[] = [
    ...delta.added.map((file) => ({ path: file.path, type: 'added' as const, newFile: file })),
    ...delta.removed.map((file) => ({
      path: file.path,
      type: 'removed' as const,
      oldFile: file
    })),
    ...delta.modified.map((entry) => ({
      path: entry.path,
      type: 'modified' as const,
      oldFile: entry.oldFile,
      newFile: entry.newFile
    }))
  ]
  metas.sort((a, b) => compareTreePaths(a.path, b.path))

  const total = metas.length
  const offset = Math.min(Math.max(0, params.offset), total)
  const limit = Math.max(1, params.limit)
  const pageMetas = metas.slice(offset, offset + limit)
  const budget = params.byteBudget ?? DIFFERENCE_BYTE_BUDGET
  let used = 512
  const fileChanges: FileChange[] = []

  for (const meta of pageMetas) {
    const oldFile = meta.oldFile ?? null
    const newFile = meta.newFile ?? null
    const change: FileChange =
      meta.type === 'added'
        ? {
            path: meta.path,
            type: 'added',
            newHash: newFile!.hash,
            newSize: newFile!.size
          }
        : meta.type === 'removed'
          ? {
              path: meta.path,
              type: 'removed',
              oldHash: oldFile!.hash,
              oldSize: oldFile!.size
            }
          : {
              path: meta.path,
              type: 'modified',
              oldHash: oldFile!.hash,
              newHash: newFile!.hash,
              oldSize: oldFile!.size,
              newSize: newFile!.size
            }

    if (params.omitSkillDiff && meta.path === SKILL_PATH) {
      change.diffOmitted = true
      fileChanges.push(change)
      continue
    }
    if (oldFile?.encoding === 'base64' || newFile?.encoding === 'base64') {
      change.binary = true
      fileChanges.push(change)
      continue
    }
    if (
      (oldFile && oldFile.size > MAX_INLINE_DIFF_FILE_SIZE) ||
      (newFile && newFile.size > MAX_INLINE_DIFF_FILE_SIZE)
    ) {
      change.diffOmitted = true
      fileChanges.push(change)
      continue
    }
    if (used > budget * 0.85) {
      change.diffOmitted = true
      fileChanges.push(change)
      continue
    }
    const oldBlob: BlobData | null = oldFile ? await params.blobs.get(oldFile.hash) : null
    const newBlob: BlobData | null = newFile ? await params.blobs.get(newFile.hash) : null
    if ((oldFile && oldBlob === null) || (newFile && newBlob === null)) {
      change.binary = true
      fileChanges.push(change)
      continue
    }
    const oldText = oldBlob ? blobToText(oldBlob) : ''
    const newText = newBlob ? blobToText(newBlob) : ''
    if (
      (oldFile && oldText === null) ||
      (newFile && newText === null)
    ) {
      change.binary = true
      fileChanges.push(change)
      continue
    }
    const diff = capDiff(diffLines(oldText ?? '', newText ?? ''), FILE_DIFF_UNIFIED_CAP)
    const candidate: FileChange = { ...change, diff }
    const size = jsonByteLength(candidate)
    if (used + size > budget) {
      change.diffOmitted = true
      fileChanges.push(change)
      continue
    }
    used += size
    fileChanges.push(candidate)
  }

  return {
    fileChanges,
    fileStats: countMeta(metas),
    fileTotal: total,
    fileOffset: offset,
    fileLimit: limit,
    hasMoreFiles: offset + fileChanges.length < total
  }
}

/** Reads the logical SKILL.md text of a manifest snapshot from the blob store. */
export async function readSkillText(
  blobs: BlobStore,
  files: TreeFile[]
): Promise<{ file: TreeFile | null; text: string | null }> {
  const file = files.find((item) => item.path === SKILL_PATH) ?? null
  if (!file) return { file: null, text: null }
  const blob = await blobs.get(file.hash)
  if (!blob) return { file, text: null }
  return { file, text: blobToText(blob) }
}

/** Builds the capped SKILL.md content diff between two texts. */
export function buildSkillDiff(oldText: string, newText: string): DiffResult {
  return capDiff(diffLines(oldText, newText), SKILL_DIFF_UNIFIED_CAP)
}
