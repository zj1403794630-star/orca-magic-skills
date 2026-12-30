// Response size limits for panel <-> worker payloads. Orca limits panel messages to 256 KiB;
// every response is designed to stay well below that (and tests assert < 262144 bytes).
import type { AutoPolicySettings, DiffResult, FileChange, FileChangeStats } from '../types'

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
export const DETAIL_SKILL_PREVIEW_CAP = 2_000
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

/** Idle window after the last observed write before an auto-opened session is closed (default 15 min). */
export const AUTO_SESSION_IDLE_MINUTES = 15

/** Consecutive undeclared direct-write changes within this window merge into one auto-recorded version. */
export const AUTO_WRITE_DEBOUNCE_MINUTES = 5

/** Policy values are minutes: 0 disables idle closing / debounce merging; max 24h; up to 2 decimals. */
export const AUTO_POLICY_MAX_MINUTES = 1440

let configuredIdleMinutes: number | null = null
let configuredDebounceMinutes: number | null = null

export type AutoPolicyValidation =
  | { ok: true; value: number }
  | { ok: false; error: string }

export function validateAutoPolicyMinutes(raw: unknown, label: string): AutoPolicyValidation {
  let value: number
  if (typeof raw === 'number') value = raw
  else if (typeof raw === 'string' && raw.trim() !== '') value = Number(raw)
  else return { ok: false, error: `${label}必须是数字（0 表示关闭该自动行为）。` }
  if (!Number.isFinite(value)) {
    return { ok: false, error: `${label}必须是有效数字（0 表示关闭该自动行为）。` }
  }
  if (value < 0 || value > AUTO_POLICY_MAX_MINUTES) {
    return {
      ok: false,
      error: `${label}需在 0–${AUTO_POLICY_MAX_MINUTES} 分钟之间（0 表示关闭该自动行为）。`
    }
  }
  if (Math.abs(value * 100 - Math.round(value * 100)) > 1e-9) {
    return { ok: false, error: `${label}最多保留 2 位小数（例如 0.5 表示 30 秒）。` }
  }
  return { ok: true, value }
}

export function setConfiguredAutoPolicy(policy: {
  autoSessionIdleMinutes?: number | null
  autoWriteDebounceMinutes?: number | null
}): void {
  if (policy.autoSessionIdleMinutes !== undefined) {
    const idle = validateAutoPolicyMinutes(policy.autoSessionIdleMinutes, '自动会话空闲窗口')
    configuredIdleMinutes = idle.ok ? idle.value : null
  }
  if (policy.autoWriteDebounceMinutes !== undefined) {
    const debounce = validateAutoPolicyMinutes(policy.autoWriteDebounceMinutes, '直写防抖窗口')
    configuredDebounceMinutes = debounce.ok ? debounce.value : null
  }
}

export function configuredAutoPolicy(): {
  autoSessionIdleMinutes: number | null
  autoWriteDebounceMinutes: number | null
} {
  return {
    autoSessionIdleMinutes: configuredIdleMinutes,
    autoWriteDebounceMinutes: configuredDebounceMinutes
  }
}

function envPositiveNumber(name: string): number | null {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return null
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function envIdleMinutes(): number | null {
  const env = envPositiveNumber('SKILL_PANEL_AUTO_SESSION_IDLE_MINUTES')
  if (env !== null) return env
  const ms = envPositiveNumber('SKILL_PANEL_AUTO_SESSION_IDLE_MS')
  if (ms !== null) return ms / 60_000
  return null
}

function envDebounceMinutes(): number | null {
  const env = envPositiveNumber('SKILL_PANEL_AUTO_WRITE_DEBOUNCE_MINUTES')
  if (env !== null) return env
  const ms = envPositiveNumber('SKILL_PANEL_AUTO_WRITE_DEBOUNCE_MS')
  if (ms !== null) return ms / 60_000
  return null
}

/** Env override > configured policy > built-in default. 0 means disabled. */
export function autoSessionIdleMinutes(): number {
  const env = envIdleMinutes()
  if (env !== null) return env
  if (configuredIdleMinutes !== null) return configuredIdleMinutes
  return AUTO_SESSION_IDLE_MINUTES
}

export function autoSessionIdleMs(): number {
  const ms = envPositiveNumber('SKILL_PANEL_AUTO_SESSION_IDLE_MS')
  if (ms !== null) return ms
  const minutes = autoSessionIdleMinutes()
  return minutes * 60_000
}

/** Env override > configured policy > built-in default. 0 disables auto-write merging. */
export function autoWriteDebounceMinutes(): number {
  const env = envDebounceMinutes()
  if (env !== null) return env
  if (configuredDebounceMinutes !== null) return configuredDebounceMinutes
  return AUTO_WRITE_DEBOUNCE_MINUTES
}

export function autoWriteDebounceMs(): number {
  const ms = envPositiveNumber('SKILL_PANEL_AUTO_WRITE_DEBOUNCE_MS')
  if (ms !== null) return ms
  const minutes = autoWriteDebounceMinutes()
  return minutes * 60_000
}

export function autoPolicySettings(): AutoPolicySettings {
  const envIdle = envIdleMinutes() !== null
  const envDebounce = envDebounceMinutes() !== null
  const configured = configuredAutoPolicy()
  return {
    defaults: {
      autoSessionIdleMinutes: AUTO_SESSION_IDLE_MINUTES,
      autoWriteDebounceMinutes: AUTO_WRITE_DEBOUNCE_MINUTES
    },
    configured,
    effective: {
      autoSessionIdleMinutes: autoSessionIdleMinutes(),
      autoWriteDebounceMinutes: autoWriteDebounceMinutes()
    },
    envOverrides: {
      autoSessionIdle: envIdle,
      autoWriteDebounce: envDebounce
    },
    effectiveSource: {
      autoSessionIdle: envIdle
        ? 'env'
        : configured.autoSessionIdleMinutes !== null
          ? 'config'
          : 'default',
      autoWriteDebounce: envDebounce
        ? 'env'
        : configured.autoWriteDebounceMinutes !== null
          ? 'config'
          : 'default'
    }
  }
}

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
