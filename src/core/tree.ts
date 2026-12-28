import type { TreeFile } from '../types'
import { sha256Text } from './text'

export function compareTreePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function normalizeTreeFiles(files: TreeFile[]): TreeFile[] {
  return files
    .map((file) => ({
      path: file.path,
      hash: file.hash,
      size: file.size,
      encoding: file.encoding ?? 'utf8'
    }))
    .sort((a, b) => compareTreePaths(a.path, b.path))
}

/** Deterministic hash over every file's path, content hash, size and encoding. */
export function computeTreeHash(files: TreeFile[]): string {
  const normalized = normalizeTreeFiles(files)
  return sha256Text(
    normalized
      .map((file) => `${file.path}\u0000${file.hash}\u0000${file.size}\u0000${file.encoding}`)
      .join('\n')
  )
}

export function findTreeFile(files: TreeFile[], path: string): TreeFile | undefined {
  return files.find((file) => file.path === path)
}

export type TreeFileDelta = {
  added: TreeFile[]
  removed: TreeFile[]
  modified: { path: string; oldFile: TreeFile; newFile: TreeFile }[]
}

export function diffTreeFiles(oldFiles: TreeFile[], newFiles: TreeFile[]): TreeFileDelta {
  const oldMap = new Map(oldFiles.map((file) => [file.path, file]))
  const newMap = new Map(newFiles.map((file) => [file.path, file]))
  const added: TreeFile[] = []
  const removed: TreeFile[] = []
  const modified: { path: string; oldFile: TreeFile; newFile: TreeFile }[] = []

  for (const [path, newFile] of newMap) {
    const oldFile = oldMap.get(path)
    if (!oldFile) {
      added.push(newFile)
      continue
    }
    if (oldFile.hash !== newFile.hash) modified.push({ path, oldFile, newFile })
  }
  for (const [path, oldFile] of oldMap) {
    if (!newMap.has(path)) removed.push(oldFile)
  }
  added.sort((a, b) => compareTreePaths(a.path, b.path))
  removed.sort((a, b) => compareTreePaths(a.path, b.path))
  modified.sort((a, b) => compareTreePaths(a.path, b.path))
  return { added, removed, modified }
}

export function summarizeTreeDelta(oldFiles: TreeFile[], newFiles: TreeFile[]): string {
  const delta = diffTreeFiles(oldFiles, newFiles)
  if (delta.added.length === 0 && delta.removed.length === 0 && delta.modified.length === 0) {
    return '文件无变化'
  }
  return `文件变化：新增 ${delta.added.length}、修改 ${delta.modified.length}、删除 ${delta.removed.length}`
}
