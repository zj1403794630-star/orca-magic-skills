// Response size limits for panel <-> worker payloads. Orca limits panel messages to 256 KiB;
// every response is designed to stay well below that (and tests assert < 262144 bytes).
import type { DiffResult, FileChange, FileChangeStats } from '../types'

export const PANEL_RESPONSE_LIMIT = 262_144

export const DETAIL_RESOURCE_LIMIT = 30
export const VERSIONS_PAGE_DEFAULT = 20
export const VERSIONS_PAGE_MAX = 50
export const FILES_PAGE_DEFAULT = 30
export const FILES_PAGE_MAX = 50
export const DIFF_PAGE_DEFAULT = 15
export const DIFF_PAGE_MAX = 40
export const DIFFERENCE_BYTE_BUDGET = 140_000

export const SKILL_CONTENT_PAGE_DEFAULT = 16_000
export const SKILL_CONTENT_PAGE_MAX = 32_000
export const MAX_SKILL_CONTENT_CHARS = 300_000

export const SKILL_DIFF_UNIFIED_CAP = 24_000
export const FILE_DIFF_UNIFIED_CAP = 8_000
export const MAX_INLINE_DIFF_FILE_SIZE = 64_000
export const PREVIEW_CONTENT_CAP = 12_000
export const MAX_SUMMARY_STRING = 400
export const MAX_DETAIL_LINES = 8

/** Import limits: aligned with whole-tree snapshots (scanner caps resource files at 500). */
export const IMPORT_MAX_FILES = 501
export const IMPORT_MAX_RESOURCES = 500
export const IMPORT_MAX_FILE_BYTES = 25 * 1024 * 1024
export const IMPORT_MAX_TOTAL_BYTES = 50 * 1024 * 1024
export const IMPORT_MAX_ZIP_BYTES = 100 * 1024 * 1024
export const IMPORT_MAX_ZIP_ENTRIES = 2_000
export const IMPORT_MAX_ISSUES = 20
export const IMPORT_FILES_PAGE_DEFAULT = 20
export const IMPORT_FILES_PAGE_MAX = 40

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

export function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

export function truncateString(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value
}

/** Caps a unified diff so one file cannot dominate a response payload. */
export function capDiff(diff: DiffResult, maxUnifiedChars: number): DiffResult {
  if (diff.unified.length <= maxUnifiedChars) return diff
  return {
    ...diff,
    unified: `${diff.unified.slice(0, maxUnifiedChars)}\n…（差异过长，已截断）`,
    truncated: true
  }
}

export function emptyFileStats(): FileChangeStats {
  return { added: 0, modified: 0, removed: 0 }
}

export function countFileChanges(fileChanges: FileChange[]): FileChangeStats {
  const stats = emptyFileStats()
  for (const change of fileChanges) {
    if (change.type === 'added') stats.added++
    else if (change.type === 'removed') stats.removed++
    else stats.modified++
  }
  return stats
}
