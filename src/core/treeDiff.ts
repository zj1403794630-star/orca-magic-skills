import type { BlobData, DiffResult, FileChange, TreeFile, TreeSnapshot } from '../types'
import { blobToText } from './blobCodec'
import { diffLines } from './diff'
import { compareTreePaths, diffTreeFiles } from './tree'

/** Text files larger than this are reported as modified without an inline line diff. */
export const MAX_INLINE_TEXT_DIFF = 200_000

export type TreeDiffResult = {
  fileChanges: FileChange[]
  /** SKILL.md content diff (identical when only resource files changed). */
  skillDiff: DiffResult
}

function textAt(snapshot: TreeSnapshot, path: string): string | null {
  const file = snapshot.files.find((item) => item.path === path)
  if (!file) return null
  const blob = snapshot.contents[file.hash]
  if (!blob) return null
  return blobToText(blob)
}

/** File-level added/removed/modified entries plus inline unified diffs for modified text files. */
export function buildTreeDiff(from: TreeSnapshot, to: TreeSnapshot): TreeDiffResult {
  const delta = diffTreeFiles(from.files, to.files)
  const fileChanges: FileChange[] = []

  for (const file of delta.added) {
    fileChanges.push({
      path: file.path,
      type: 'added',
      newHash: file.hash,
      newSize: file.size
    })
  }
  for (const file of delta.removed) {
    fileChanges.push({
      path: file.path,
      type: 'removed',
      oldHash: file.hash,
      oldSize: file.size
    })
  }
  for (const entry of delta.modified) {
    const change: FileChange = {
      path: entry.path,
      type: 'modified',
      oldHash: entry.oldFile.hash,
      newHash: entry.newFile.hash,
      oldSize: entry.oldFile.size,
      newSize: entry.newFile.size
    }
    const oldBlob: BlobData | undefined = from.contents[entry.oldFile.hash]
    const newBlob: BlobData | undefined = to.contents[entry.newFile.hash]
    const oldText = oldBlob ? blobToText(oldBlob) : null
    const newText = newBlob ? blobToText(newBlob) : null
    if (oldText !== null && newText !== null) {
      if (
        entry.oldFile.size <= MAX_INLINE_TEXT_DIFF &&
        entry.newFile.size <= MAX_INLINE_TEXT_DIFF
      ) {
        change.diff = diffLines(oldText, newText)
      }
    } else {
      change.binary = true
    }
    fileChanges.push(change)
  }
  fileChanges.sort((a, b) => compareTreePaths(a.path, b.path))

  const skillDiff = diffLines(textAt(from, 'SKILL.md') ?? '', textAt(to, 'SKILL.md') ?? '')
  return { fileChanges, skillDiff }
}

export function fileChangeTotals(fileChanges: FileChange[]): {
  added: number
  removed: number
  modified: number
  adds: number
  dels: number
} {
  let added = 0
  let removed = 0
  let modified = 0
  let adds = 0
  let dels = 0
  for (const change of fileChanges) {
    if (change.type === 'added') added++
    else if (change.type === 'removed') removed++
    else modified++
    if (change.diff) {
      adds += change.diff.adds
      dels += change.diff.dels
    }
  }
  return { added, removed, modified, adds, dels }
}
