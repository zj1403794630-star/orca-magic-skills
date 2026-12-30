#!/usr/bin/env node
// Idempotent legacy migration for Magic Skills:
//  - backs up old/new storage.json before modifying anything
//  - copies only `sp.*` keys, validating each copied key after writing (never overwrites conflicts)
//  - safely copies old global skills (~/.qoder-cn/skills -> ~/.orca/skills) without overwriting
//  - validates `global/<dir>` version indexes/version hashes against the copied SKILL.md
// Usage: node scripts/migrate-legacy.mjs [--dry-run] [--force] [--old-storage path]
//          [--new-storage path] [--old-global dir] [--new-global dir] [--backup-dir dir]
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

function usage() {
  return `Usage: node scripts/migrate-legacy.mjs [options]

Options:
  --dry-run            Preview planned changes; never writes or backs up anything
  --force              Overwrite conflicting sp.* storage keys and existing global skill dirs
  --old-storage <file> Legacy plugin storage.json (default: %APPDATA%/orca/plugins-data/local.skill-panel/storage.json)
  --new-storage <file> New plugin storage.json (default: %APPDATA%/orca/plugins-data/local.magic-skills/storage.json)
  --old-global <dir>   Legacy global skills dir (default: ~/.qoder-cn/skills)
  --new-global <dir>   New global skills dir (default: ~/.orca/skills)
  --backup-dir <dir>   Backup directory (default: %APPDATA%/orca/plugin-data-backups or ~/.orca/plugin-data-backups)
  -h, --help           Show this help
`
}

function parseArgs(argv) {
  const options = { dryRun: false, force: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') options.dryRun = true
    else if (arg === '--force') options.force = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (
      arg === '--old-storage' ||
      arg === '--new-storage' ||
      arg === '--old-global' ||
      arg === '--new-global' ||
      arg === '--backup-dir'
    ) {
      const value = argv[i + 1]
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a path`)
      i++
      if (arg === '--old-storage') options.oldStorage = value
      else if (arg === '--new-storage') options.newStorage = value
      else if (arg === '--old-global') options.oldGlobal = value
      else if (arg === '--new-global') options.newGlobal = value
      else if (arg === '--backup-dir') options.backupDir = value
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

function resolveDefaults(options) {
  const home = os.homedir()
  const appData = process.env.APPDATA && process.env.APPDATA.trim() !== ''
    ? process.env.APPDATA
    : null
  const pluginsData = appData
    ? path.join(appData, 'orca', 'plugins-data')
    : path.join(home, '.config', 'orca', 'plugins-data')
  const backupRoot = options.backupDir
    ? path.resolve(options.backupDir)
    : appData
      ? path.join(appData, 'orca', 'plugin-data-backups')
      : path.join(home, '.orca', 'plugin-data-backups')
  return {
    oldStorage: options.oldStorage
      ? path.resolve(options.oldStorage)
      : path.join(pluginsData, 'local.skill-panel', 'storage.json'),
    newStorage: options.newStorage
      ? path.resolve(options.newStorage)
      : path.join(pluginsData, 'local.magic-skills', 'storage.json'),
    oldGlobal: options.oldGlobal
      ? path.resolve(options.oldGlobal)
      : path.join(home, '.qoder-cn', 'skills'),
    newGlobal: options.newGlobal
      ? path.resolve(options.newGlobal)
      : path.join(home, '.orca', 'skills'),
    backupDir: backupRoot,
    force: options.force === true,
    dryRun: options.dryRun === true
  }
}

function readStorage(filePath, label) {
  if (!fs.existsSync(filePath)) return null
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new Error(`${label} is not valid JSON (${filePath}): ${error instanceof Error ? error.message : String(error)}`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object: ${filePath}`)
  }
  return parsed
}

function parseVersionIndex(storage, skillId) {
  const encoded = encodeURIComponent(skillId)
  const indexKey = `sp.versionIndex.${encoded}`
  const legacyKey = `sp.versions.${encoded}`
  const index = storage ? storage[indexKey] : undefined
  if (Array.isArray(index)) {
    const ids = index.filter((item) => typeof item === 'string')
    return {
      format: 'split',
      ids,
      versionKeyFor: (id) => `sp.version.${encoded}.${id}`,
      versionEntries: ids.map((id) => storage[`sp.version.${encoded}.${id}`])
    }
  }
  const legacy = storage ? storage[legacyKey] : undefined
  if (Array.isArray(legacy)) {
    const ids = legacy.map((item) => (item && typeof item === 'object' ? item.id : undefined)).filter((id) => typeof id === 'string')
    return {
      format: 'legacy',
      ids,
      versionEntries: legacy
    }
  }
  return { format: 'none', ids: [], versionEntries: [] }
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(fs.readFileSync(filePath))
  return hash.digest('hex')
}

function listSkillDirs(rootDir) {
  if (!fs.existsSync(rootDir)) return []
  const entries = fs.readdirSync(rootDir, { withFileTypes: true })
  const names = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const abs = path.join(rootDir, entry.name)
    let stat
    try {
      stat = fs.lstatSync(abs)
    } catch {
      continue
    }
    if (!stat.isDirectory()) continue
    if (
      !fs.existsSync(path.join(abs, 'SKILL.md')) &&
      !fs.existsSync(path.join(abs, 'SKILL.md.disabled'))
    ) {
      continue
    }
    names.push(entry.name)
  }
  return names.sort((a, b) => a.localeCompare(b))
}

function safeCopyTree(sourceDir, targetDir, report) {
  fs.mkdirSync(targetDir, { recursive: true })
  const entries = fs.readdirSync(sourceDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.')) {
      report.skippedDotEntries.push(path.join(sourceDir, entry.name))
      continue
    }
    const source = path.join(sourceDir, entry.name)
    const target = path.join(targetDir, entry.name)
    const stat = fs.lstatSync(source)
    if (stat.isSymbolicLink()) {
      report.skippedSymlinks.push(source)
      continue
    }
    if (stat.isDirectory()) {
      safeCopyTree(source, target, report)
    } else if (stat.isFile()) {
      fs.copyFileSync(source, target)
      report.copiedFiles++
    }
  }
}

function makeBackupPath(backupDir, prefix, stamp) {
  fs.mkdirSync(backupDir, { recursive: true })
  let candidate = path.join(backupDir, `${prefix}-${stamp}.json`)
  let suffix = 1
  while (fs.existsSync(candidate)) {
    candidate = path.join(backupDir, `${prefix}-${stamp}-${suffix}.json`)
    suffix++
  }
  return candidate
}

function writeStorageAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(temp, filePath)
}

function run(options) {
  const cfg = resolveDefaults(options)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const report = {
    dryRun: cfg.dryRun,
    force: cfg.force,
    paths: {
      oldStorage: cfg.oldStorage,
      newStorage: cfg.newStorage,
      oldGlobal: cfg.oldGlobal,
      newGlobal: cfg.newGlobal,
      backupDir: cfg.backupDir
    },
    storage: {
      oldExists: false,
      newExists: false,
      oldKeyCount: 0,
      oldSpKeyCount: 0,
      copiedKeys: [],
      alreadyEqualKeys: [],
      skippedConflictKeys: [],
      overwrittenKeys: [],
      backupFiles: []
    },
    globalSkills: {
      oldExists: false,
      discovered: [],
      copied: [],
      skippedExisting: [],
      overwritten: [],
      copiedFiles: 0,
      skippedDotEntries: [],
      skippedSymlinks: []
    },
    validation: [],
    warnings: []
  }

  const oldStorage = readStorage(cfg.oldStorage, 'Legacy storage')
  const newStorage = readStorage(cfg.newStorage, 'New storage')
  report.storage.oldExists = oldStorage !== null
  report.storage.newExists = newStorage !== null
  const oldKeys = oldStorage ? Object.keys(oldStorage) : []
  const oldSpKeys = oldKeys.filter((key) => key.startsWith('sp.'))
  report.storage.oldKeyCount = oldKeys.length
  report.storage.oldSpKeyCount = oldSpKeys.length

  const merged = { ...(newStorage ?? {}) }
  for (const key of oldSpKeys) {
    const oldValue = oldStorage[key]
    if (!Object.prototype.hasOwnProperty.call(merged, key)) {
      merged[key] = oldValue
      report.storage.copiedKeys.push(key)
    } else if (isDeepStrictEqual(merged[key], oldValue)) {
      report.storage.alreadyEqualKeys.push(key)
    } else if (cfg.force) {
      merged[key] = oldValue
      report.storage.overwrittenKeys.push(key)
    } else {
      report.storage.skippedConflictKeys.push(key)
    }
  }
  for (const key of oldStorage ? Object.keys(oldStorage) : []) {
    if (!key.startsWith('sp.') && newStorage && !(key in newStorage)) {
      // Non-sp keys belong to other plugin concerns; report but don't copy.
      if (!report.warnings.includes(`未复制非 sp.* 键：${key}`)) {
        report.warnings.push(`未复制非 sp.* 键：${key}`)
      }
    }
  }

  report.globalSkills.oldExists = fs.existsSync(cfg.oldGlobal)
  const oldSkillNames = listSkillDirs(cfg.oldGlobal)
  const newSkillNames = listSkillDirs(cfg.newGlobal)
  report.globalSkills.discovered = oldSkillNames
  const skillValidationCache = new Map()
  for (const name of oldSkillNames) {
    const source = path.join(cfg.oldGlobal, name)
    const target = path.join(cfg.newGlobal, name)
    const exists = fs.existsSync(target)
    if (exists && !cfg.force) {
      report.globalSkills.skippedExisting.push(name)
      continue
    }
    if (cfg.dryRun) {
      if (exists) report.globalSkills.overwritten.push(name)
      else report.globalSkills.copied.push(name)
      continue
    }
    if (exists) {
      fs.rmSync(target, { recursive: true, force: true })
      report.globalSkills.overwritten.push(name)
    } else {
      report.globalSkills.copied.push(name)
    }
    const copyReport = { copiedFiles: 0, skippedDotEntries: [], skippedSymlinks: [] }
    safeCopyTree(source, target, copyReport)
    report.globalSkills.copiedFiles += copyReport.copiedFiles
    report.globalSkills.skippedDotEntries.push(...copyReport.skippedDotEntries)
    report.globalSkills.skippedSymlinks.push(...copyReport.skippedSymlinks)
  }
  for (const name of newSkillNames) {
    if (!skillValidationCache.has(name)) skillValidationCache.set(name, true)
  }

  // Validate global/<dir> version indexes and latest SKILL.md hash for copied/existing skills.
  const validationNames = Array.from(new Set([...oldSkillNames, ...newSkillNames])).sort((a, b) =>
    a.localeCompare(b)
  )
  for (const name of validationNames) {
    const skillId = `global/${name}`
    const targetSkillDir = path.join(cfg.newGlobal, name)
    const sourceSkillDir = path.join(cfg.oldGlobal, name)
    const skillMdPath = fs.existsSync(path.join(targetSkillDir, 'SKILL.md'))
      ? path.join(targetSkillDir, 'SKILL.md')
      : cfg.dryRun
        ? path.join(sourceSkillDir, 'SKILL.md')
        : path.join(targetSkillDir, 'SKILL.md')
    const parsedIndex = parseVersionIndex(merged, skillId)
    const currentHash = fs.existsSync(skillMdPath) ? sha256File(skillMdPath) : null
    const missingVersionIds = []
    for (let i = 0; i < parsedIndex.ids.length; i++) {
      const entry = parsedIndex.versionEntries[i]
      if (!entry || typeof entry !== 'object') missingVersionIds.push(parsedIndex.ids[i])
    }
    const lastEntry = parsedIndex.versionEntries.length > 0
      ? parsedIndex.versionEntries[parsedIndex.versionEntries.length - 1]
      : null
    const latestHash = lastEntry && typeof lastEntry.hash === 'string' ? lastEntry.hash : null
    const latestTreeHash = lastEntry && typeof lastEntry.treeHash === 'string' ? lastEntry.treeHash : null
    const latestHashMatches = currentHash !== null && latestHash !== null ? currentHash === latestHash : null
    const item = {
      skillId,
      versionFormat: parsedIndex.format,
      versionCount: parsedIndex.ids.length,
      missingVersionIds,
      currentHash,
      latestHash,
      latestTreeHash,
      latestHashMatches
    }
    report.validation.push(item)
    if (missingVersionIds.length > 0) {
      report.warnings.push(`${skillId} 版本索引引用了缺失的版本条目：${missingVersionIds.join(', ')}`)
    }
    if (latestHashMatches === false) {
      report.warnings.push(
        `${skillId} 最新版本 SKILL.md 哈希与磁盘不一致（磁盘 ${currentHash?.slice(0, 12)}，版本 ${latestHash?.slice(0, 12)}）；可能是未记录改动或迁移前状态不同。`
      )
    }
  }

  const plannedStorageChanges =
    report.storage.copiedKeys.length + report.storage.overwrittenKeys.length
  const plannedSkillChanges = report.globalSkills.copied.length + report.globalSkills.overwritten.length
  if (cfg.dryRun) {
    report.backups = []
    return report
  }

  // Only back up when there is something to change; idempotent second runs are no-ops.
  if (plannedStorageChanges > 0 || plannedSkillChanges > 0) {
    if (oldStorage !== null) {
      const backup = makeBackupPath(cfg.backupDir, 'legacy-storage', stamp)
      fs.copyFileSync(cfg.oldStorage, backup)
      report.storage.backupFiles.push(backup)
    }
    if (newStorage !== null) {
      const backup = makeBackupPath(cfg.backupDir, 'new-storage-before-migration', stamp)
      fs.copyFileSync(cfg.newStorage, backup)
      report.storage.backupFiles.push(backup)
    }
  }
  if (plannedStorageChanges > 0) {
    writeStorageAtomic(cfg.newStorage, merged)
    // Key-level verification after writing.
    const written = readStorage(cfg.newStorage, 'New storage after write') ?? {}
    for (const key of [...report.storage.copiedKeys, ...report.storage.overwrittenKeys]) {
      if (!isDeepStrictEqual(written[key], oldStorage[key])) {
        throw new Error(`Storage verification failed for key ${key}`)
      }
    }
  }
  report.backups = report.storage.backupFiles
  return report
}

try {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(usage())
    process.exit(0)
  }
  const report = run(options)
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
} catch (error) {
  process.stderr.write(`migration failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
}