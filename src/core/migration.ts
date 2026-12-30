// First-run detection of data created by the old plugin key / old global skills directory.
// The actual file-copy migration lives in scripts/migrate-legacy.mjs and is idempotent.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { MigrationStatus, RootConfig } from '../types'
import { defaultRoots } from './scanner'

export const LEGACY_PLUGIN_KEY = 'local.skill-panel'
export const NEW_PLUGIN_KEY = 'local.magic-skills'
export const LEGACY_GLOBAL_SKILLS_DIR_NAME = '.qoder-cn'
export const MIGRATION_SCRIPT_HINT =
  '在插件源码目录运行（可加 --dry-run 先预览）：node scripts/migrate-legacy.mjs'

function appDataRoots(): string[] {
  const roots: string[] = []
  const appData = process.env.APPDATA
  if (appData && appData.trim() !== '') roots.push(appData)
  const home = os.homedir()
  roots.push(path.join(home, 'AppData', 'Roaming'))
  roots.push(path.join(home, 'Library', 'Application Support'))
  roots.push(path.join(home, '.config'))
  return roots
}

export function legacyStoragePathCandidates(env: Record<string, string | undefined> = process.env): string[] {
  const explicit = env.SKILL_PANEL_LEGACY_STORAGE
  const out: string[] = []
  if (explicit && explicit.trim() !== '') out.push(path.resolve(explicit))
  for (const root of appDataRoots()) {
    out.push(path.join(root, 'orca', 'plugins-data', LEGACY_PLUGIN_KEY, 'storage.json'))
  }
  return out
}

export function defaultLegacyGlobalSkillsDir(
  env: Record<string, string | undefined> = process.env
): string {
  const explicit = env.SKILL_PANEL_LEGACY_GLOBAL_SKILLS_DIR
  if (explicit && explicit.trim() !== '') return path.resolve(explicit)
  return path.join(os.homedir(), LEGACY_GLOBAL_SKILLS_DIR_NAME, 'skills')
}

function countSkillDirectories(dirPath: string): number {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return 0
  }
  let count = 0
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const dir = path.join(dirPath, entry.name)
    if (fs.existsSync(path.join(dir, 'SKILL.md')) || fs.existsSync(path.join(dir, 'SKILL.md.disabled'))) {
      count++
    }
  }
  return count
}

function readLegacyStorageInfo(filePath: string): { path: string; keyCount: number; spKeyCount: number } | null {
  if (!fs.existsSync(filePath)) return null
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const keys = Object.keys(parsed as Record<string, unknown>)
    return {
      path: filePath,
      keyCount: keys.length,
      spKeyCount: keys.filter((key) => key.startsWith('sp.')).length
    }
  } catch {
    return null
  }
}

function samePath(a: string, b: string): boolean {
  const left = path.resolve(a)
  const right = path.resolve(b)
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right
}

export function detectLegacyMigration(
  config: RootConfig,
  options?: {
    force?: boolean
    currentStorageKeys?: string[]
    legacyStoragePath?: string
    legacyGlobalDir?: string
  }
): MigrationStatus {
  const defaults = defaultRoots()
  const currentGlobalDir = config.globalSkillsDir
  const currentStorageKeys = options?.currentStorageKeys ?? []
  const hasCurrentData = currentStorageKeys.some(
    (key) =>
      key.startsWith('sp.version') ||
      key === 'sp.versions' ||
      key.startsWith('sp.versions.') ||
      key === 'sp.trash' ||
      key.startsWith('sp.proposal') ||
      key.startsWith('sp.provenance') ||
      key.startsWith('sp.import')
  )
  const base: MigrationStatus = {
    needsMigration: false,
    currentGlobalDir,
    currentStorageHasData: hasCurrentData,
    scriptHint: MIGRATION_SCRIPT_HINT
  }
  const force = options?.force === true || process.env.SKILL_PANEL_LEGACY_DETECT === '1'
  if (!force && !samePath(currentGlobalDir, defaults.globalSkillsDir)) {
    return base
  }

  const storageCandidates = options?.legacyStoragePath
    ? [options.legacyStoragePath]
    : legacyStoragePathCandidates()
  let legacyStorage: MigrationStatus['legacyStorage']
  if (!hasCurrentData) {
    for (const candidate of storageCandidates) {
      const info = readLegacyStorageInfo(candidate)
      if (info && info.spKeyCount > 0) {
        legacyStorage = info
        break
      }
    }
  }

  const legacyGlobalPath = options?.legacyGlobalDir ?? defaultLegacyGlobalSkillsDir()
  const currentGlobalSkillCount = countSkillDirectories(currentGlobalDir)
  const legacyGlobalSkillCount = countSkillDirectories(legacyGlobalPath)
  const legacyGlobalDir =
    legacyGlobalSkillCount > 0 && currentGlobalSkillCount === 0
      ? { path: legacyGlobalPath, skillCount: legacyGlobalSkillCount }
      : undefined

  const needsMigration = Boolean(legacyStorage || legacyGlobalDir)
  return {
    ...base,
    needsMigration,
    ...(legacyStorage ? { legacyStorage } : {}),
    ...(legacyGlobalDir ? { legacyGlobalDir } : {})
  }
}