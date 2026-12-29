import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  BlobData,
  ImportRecord,
  ImportSourceKind,
  Provenance,
  RootConfig,
  ShareMode,
  StoredDraft,
  TreeFile,
  TreeSnapshot,
  TrashEntry
} from '../types'
import { blobToBytes, blobToText } from './blobCodec'
import { SkillPanelError } from './errors'
import {
  analyzeImportFiles,
  findImportTargetConflict,
  resolveImportTarget
} from './importing'
import {
  appendVersion,
  commitPublish,
  commitRollback,
  loadStoredVersions,
  recordCurrentVersion,
  type CommitPublishResult,
  type CommitRollbackResult,
  type StoredVersion,
  type StoreLike
} from './history'
import { isSafeRelativeSkillPath, validateDirName } from './pathSafety'
import { analyzeSkillContent, blockingIssues } from './risk'
import {
  DISABLED_SKILL_FILE,
  SKILL_FILE,
  disabledRootFor,
  listBots,
  makeSkillId,
  parseSkillId,
  samePath,
  scanSkills,
  type ScannedSkill
} from './scanner'
import { normalizeSkillName } from './sharing'
import { byteLength, normalizeNewlines, serializeSkillFile, sha256Text } from './text'
import { diffTreeFiles } from './tree'

export const TRASH_STORAGE_KEY = 'sp.trash'
export const PROVENANCE_PREFIX = 'sp.provenance.'
export const IMPORT_RECORD_PREFIX = 'sp.import.'

export { validateDirName } from './pathSafety'

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isInside(root: string, target: string): boolean {
  const normalizedRoot = normalizeForCompare(root)
  const normalizedTarget = normalizeForCompare(target)
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(prefix)
}

function assertInside(root: string, target: string, label: string): void {
  if (!isInside(root, target)) {
    throw new SkillPanelError('invalid_params', `${label} 不在允许的技能目录内，已拒绝。`)
  }
}

function lstatSafe(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

/** Active + disabled roots and bot folders that skill file operations may touch. */
export function allowedSkillRoots(config: RootConfig): string[] {
  const roots = [config.globalSkillsDir, disabledRootFor(config.globalSkillsDir), config.botsDir]
  return roots
}

function assertInsideSkillRoots(config: RootConfig, target: string, label: string): void {
  if (!allowedSkillRoots(config).some((root) => isInside(root, target))) {
    throw new SkillPanelError('invalid_params', `${label} 不在允许的技能目录内，已拒绝。`)
  }
}

export function activeRootForSkill(config: RootConfig, skill: ScannedSkill): string {
  if (skill.source === 'global') return config.globalSkillsDir
  const bot = listBots(config).find((item) => item.id === skill.botId)
  if (!bot) throw new SkillPanelError('not_found', `找不到 bot ${skill.botId ?? ''}`)
  return bot.skillsDir
}

/** Physical file name holding the logical SKILL.md (legacy disabled skills use SKILL.md.disabled). */
export function logicalSkillFileName(skill: { disabledLocation?: string }): string {
  return skill.disabledLocation === 'legacy-file' ? DISABLED_SKILL_FILE : SKILL_FILE
}

function provenanceKey(skillId: string): string {
  return `${PROVENANCE_PREFIX}${encodeURIComponent(skillId)}`
}

function isProvenance(value: unknown): value is Provenance {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.fromSkillId === 'string' &&
    typeof record.fromLabel === 'string' &&
    (record.mode === 'copy' || record.mode === 'symlink') &&
    typeof record.at === 'number' &&
    typeof record.sourceHash === 'string'
  )
}

export async function readProvenance(store: StoreLike, skillId: string): Promise<Provenance | undefined> {
  const raw = await store.get(provenanceKey(skillId))
  return isProvenance(raw) ? raw : undefined
}

function importRecordKey(skillId: string): string {
  return `${IMPORT_RECORD_PREFIX}${encodeURIComponent(skillId)}`
}

function isImportRecord(value: unknown): value is ImportRecord {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    (record.sourceKind === 'dir' || record.sourceKind === 'zip') &&
    typeof record.sourcePath === 'string' &&
    typeof record.name === 'string' &&
    typeof record.description === 'string' &&
    typeof record.fileCount === 'number' &&
    typeof record.treeHash === 'string' &&
    typeof record.at === 'number'
  )
}

export async function readImportRecord(
  store: StoreLike,
  skillId: string
): Promise<ImportRecord | undefined> {
  const raw = await store.get(importRecordKey(skillId))
  return isImportRecord(raw) ? raw : undefined
}

export async function loadTrash(store: StoreLike): Promise<TrashEntry[]> {
  const raw = await store.get(TRASH_STORAGE_KEY)
  if (!Array.isArray(raw)) return []
  const entries: TrashEntry[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const record = item as Record<string, unknown>
    if (
      typeof record.trashId === 'string' &&
      typeof record.skillId === 'string' &&
      typeof record.name === 'string' &&
      typeof record.originalPath === 'string' &&
      typeof record.trashPath === 'string' &&
      typeof record.at === 'number'
    ) {
      entries.push({
        trashId: record.trashId,
        skillId: record.skillId,
        name: record.name,
        originalPath: record.originalPath,
        trashPath: record.trashPath,
        at: record.at
      })
    }
  }
  return entries.sort((a, b) => b.at - a.at)
}

export function resolveSkill(config: RootConfig, skillId: string): ScannedSkill {
  const parsed = parseSkillId(skillId)
  if (!parsed) throw new SkillPanelError('invalid_params', `无效的技能标识：${skillId}`)
  const scan = scanSkills(config)
  const skill = scan.skills.find((item) => item.id === skillId)
  if (!skill) throw new SkillPanelError('not_found', `找不到技能 ${skillId}（可能已被移动或删除，请刷新）。`)
  return skill
}

/** The live on-disk snapshot of a scanned skill (manifest + all file contents). */
export function snapshotOf(skill: ScannedSkill): TreeSnapshot {
  return { files: skill.files, treeHash: skill.treeHash, contents: skill.contents }
}

function writeFileAtomic(filePath: string, data: string | Uint8Array): void {
  const dir = path.dirname(filePath)
  const temp = path.join(
    dir,
    `.skillpanel-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.tmp`
  )
  try {
    if (typeof data === 'string') fs.writeFileSync(temp, data, 'utf8')
    else fs.writeFileSync(temp, data)
    fs.renameSync(temp, filePath)
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true })
    } catch {
      // Ignore cleanup failure; the original error is what matters.
    }
    throw error
  }
}

function writeSkillFile(filePath: string, fileIsSymlink: boolean, content: string): void {
  if (fileIsSymlink) {
    fs.writeFileSync(filePath, content, 'utf8')
    return
  }
  writeFileAtomic(filePath, content)
}

function ensureDirectoryInside(base: string, dir: string): void {
  assertInside(base, dir, '目标目录')
  if (normalizeForCompare(base) === normalizeForCompare(dir)) return
  const rel = path.relative(base, dir)
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return
  let current = base
  for (const part of rel.split(path.sep)) {
    if (part === '' || part === '.') continue
    current = path.join(current, part)
    const stat = lstatSafe(current)
    if (!stat) {
      fs.mkdirSync(current)
      continue
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      fs.rmSync(current, { recursive: true, force: true })
      fs.mkdirSync(current)
    }
  }
}

function pruneEmptyDirs(root: string): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const abs = path.join(root, entry.name)
    const stat = lstatSafe(abs)
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue
    pruneEmptyDirs(abs)
    let children: string[]
    try {
      children = fs.readdirSync(abs)
    } catch {
      continue
    }
    if (children.length === 0) {
      try {
        fs.rmdirSync(abs)
      } catch {
        // Not empty any more or already gone.
      }
    }
  }
}

/**
 * Makes the skill directory match `target` (computed from `current`): removes files missing
 * from the target, writes added and modified files from the snapshot blobs (preserving
 * binary content), keeps the enabled/disabled file name, and prunes emptied directories.
 * Dot files and dot directories are never touched.
 */
export function applyTreeToDisk(skill: ScannedSkill, target: TreeSnapshot, current: TreeSnapshot): void {
  const root = skill.dirPath
  const activeFileName = logicalSkillFileName(skill)
  const physicalPath = (logicalPath: string): string => {
    if (logicalPath === SKILL_FILE) return path.join(root, activeFileName)
    const dest = path.join(root, ...logicalPath.split('/'))
    assertInside(root, dest, '目标文件')
    return dest
  }

  const delta = diffTreeFiles(current.files, target.files)

  for (const removed of delta.removed) {
    if (removed.path === SKILL_FILE) continue
    const dest = physicalPath(removed.path)
    const stat = lstatSafe(dest)
    if (!stat) continue
    if (stat.isDirectory()) fs.rmSync(dest, { recursive: true, force: true })
    else fs.rmSync(dest, { force: true })
  }

  const toWrite = [
    ...delta.added.map((file) => file),
    ...delta.modified.map((entry) => entry.newFile)
  ]
  for (const file of toWrite) {
    const blob: BlobData | undefined = target.contents[file.hash]
    if (!blob) {
      throw new SkillPanelError('not_found', `缺少快照文件内容，无法写入：${file.path}`)
    }
    if (file.path === SKILL_FILE) {
      const text = blobToText(blob)
      if (text === null) {
        throw new SkillPanelError('invalid_params', 'SKILL.md 快照内容不是文本，无法写入。')
      }
      writeSkillFile(skill.filePath, skill.fileIsSymlink, text)
      continue
    }
    const dest = physicalPath(file.path)
    ensureDirectoryInside(root, path.dirname(dest))
    const existing = lstatSafe(dest)
    if (existing && existing.isDirectory()) fs.rmSync(dest, { recursive: true, force: true })
    const data = blob.encoding === 'utf8' ? blob.data : blobToBytes(blob)
    writeFileAtomic(dest, data)
  }

  pruneEmptyDirs(root)
}

/**
 * Pre-publish snapshot: records the current directory tree as a backup version when it is not
 * already the newest recorded version.
 */
export async function ensureCurrentSnapshot(
  store: StoreLike,
  skill: ScannedSkill,
  now: number
): Promise<{ versions: StoredVersion[]; backupVersion?: StoredVersion }> {
  const versions = await loadStoredVersions(store, skill.id)
  const last = versions[versions.length - 1]
  if (!last || last.treeHash !== skill.treeHash) {
    const backup = await appendVersion(store, skill.id, {
      files: skill.files,
      contents: skill.contents,
      origin: last ? 'backup' : 'baseline',
      note: '发布前自动快照当前生效版本',
      at: now,
      existing: versions
    })
    return { versions: [...versions, backup], backupVersion: backup }
  }
  return { versions }
}

function skillSourceLabel(skill: { source: 'global' | 'bot'; botName?: string; botId?: string }): string {
  if (skill.source === 'global') return '全局'
  return `bot：${skill.botName ?? skill.botId ?? ''}`
}

export type CreateSkillInput = {
  scope: 'global' | 'bot'
  botId?: string
  dirName: string
  name?: string
  description?: string
  content?: string
  note?: string
}

export function createSkill(
  config: RootConfig,
  input: CreateSkillInput,
  now: number
): { skillId: string; dirPath: string; filePath: string; content: string } {
  void now
  const dirName = validateDirName(input.dirName)
  let root: string
  if (input.scope === 'global') {
    root = config.globalSkillsDir
  } else {
    if (!input.botId) throw new SkillPanelError('invalid_params', '请选择要创建技能的 bot。')
    const bot = listBots(config).find((item) => item.id === input.botId)
    if (!bot) throw new SkillPanelError('not_found', `找不到 bot：${input.botId}`)
    root = bot.skillsDir
  }
  assertInside(root, path.join(root, dirName), '新技能目录')
  const dirPath = path.join(root, dirName)
  if (lstatSafe(dirPath)) {
    throw new SkillPanelError('conflict', `目标位置已存在同名目录：${dirPath}`)
  }
  const name = (input.name ?? '').trim() || dirName
  const description = (input.description ?? '').trim()
  const content =
    typeof input.content === 'string' && input.content.trim() !== ''
      ? normalizeNewlines(input.content)
      : serializeSkillFile({ name, description })
  try {
    fs.mkdirSync(root, { recursive: true })
    fs.mkdirSync(dirPath)
    fs.writeFileSync(path.join(dirPath, SKILL_FILE), content, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true })
    } catch {
      // Ignore cleanup failure.
    }
    if (error instanceof SkillPanelError) throw error
    throw new SkillPanelError(
      'action_failed',
      `创建技能目录失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
  return {
    skillId: makeSkillId(input.scope, input.botId, dirName),
    dirPath,
    filePath: path.join(dirPath, SKILL_FILE),
    content
  }
}

export async function createSkillWithVersion(
  config: RootConfig,
  store: StoreLike,
  input: CreateSkillInput,
  now: number
): Promise<{ skillId: string; version: StoredVersion }> {
  const created = createSkill(config, input, now)
  const hash = sha256Text(created.content)
  const version = await appendVersion(store, created.skillId, {
    files: [
      { path: 'SKILL.md', hash, size: byteLength(created.content), encoding: 'utf8' }
    ],
    contents: { [hash]: { encoding: 'utf8', data: created.content } },
    origin: 'create',
    note: (input.note ?? '').trim() || '新建技能',
    at: now
  })
  return { skillId: created.skillId, version }
}

export type PublishEditInput = {
  skillId: string
  baseHash: string
  baseTreeHash: string
  content: string
  note: string
}

/**
 * Publishes an edit proposal into the active skill directory (whole-tree snapshot): validates
 * the directory still equals the proposal's base tree, snapshots the current tree if not
 * recorded, writes the new SKILL.md while keeping resource files, and records a version.
 */
export async function publishEditForSkill(
  config: RootConfig,
  store: StoreLike,
  input: PublishEditInput,
  now: number
): Promise<CommitPublishResult & { filePath: string }> {
  const skill = resolveSkill(config, input.skillId)
  assertInsideSkillRoots(config, skill.dirPath, '技能目录')
  const current = snapshotOf(skill)
  const draft: StoredDraft = {
    content: normalizeNewlines(input.content),
    note: input.note,
    baseHash: input.baseHash,
    baseTreeHash: input.baseTreeHash,
    updatedAt: now
  }
  const result = await commitPublish({
    store,
    skillId: skill.id,
    dirName: skill.dirName,
    draft,
    current,
    note: input.note,
    at: now,
    applyTree: (target, currentSnapshot) => applyTreeToDisk(skill, target, currentSnapshot)
  })
  return { ...result, filePath: skill.filePath }
}

export type DisableSkillResult = {
  skillId: string
  disabledPath: string
  version: StoredVersion
  backupVersion?: StoredVersion
}

/** Moves the whole skill directory into the sibling `<skillsRoot>-disabled` directory. */
export async function disableSkill(
  config: RootConfig,
  store: StoreLike,
  skillId: string,
  now: number,
  note = ''
): Promise<DisableSkillResult> {
  const skill = resolveSkill(config, skillId)
  if (!skill.enabled) {
    throw new SkillPanelError('invalid_params', '该技能已经处于停用状态。')
  }
  assertInsideSkillRoots(config, skill.dirPath, '技能目录')
  const activeRoot = activeRootForSkill(config, skill)
  const disabledRoot = disabledRootFor(activeRoot)
  const dest = path.join(disabledRoot, skill.dirName)
  assertInside(disabledRoot, dest, '禁用目录')
  if (lstatSafe(dest)) {
    throw new SkillPanelError('conflict', `禁用目录中已存在同名目录：${dest}`)
  }
  const snap = await ensureCurrentSnapshot(store, skill, now)
  try {
    fs.mkdirSync(disabledRoot, { recursive: true })
    fs.renameSync(skill.dirPath, dest)
  } catch (error) {
    throw new SkillPanelError(
      'action_failed',
      `移入禁用目录失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
  try {
    const version = await appendVersion(store, skill.id, {
      files: skill.files,
      contents: skill.contents,
      origin: 'disable',
      note: note.trim() || '停用：移动到禁用目录',
      at: now,
      existing: snap.versions
    })
    return { skillId: skill.id, disabledPath: dest, version, backupVersion: snap.backupVersion }
  } catch (error) {
    try {
      fs.renameSync(dest, skill.dirPath)
    } catch {
      // Best-effort rollback of the move.
    }
    throw error
  }
}

export type EnableSkillResult = {
  skillId: string
  enabledPath: string
  version: StoredVersion
  backupVersion?: StoredVersion
}

/** Moves a disabled skill back into the active skills directory (or restores a legacy file). */
export async function enableSkill(
  config: RootConfig,
  store: StoreLike,
  skillId: string,
  now: number,
  note = ''
): Promise<EnableSkillResult> {
  const skill = resolveSkill(config, skillId)
  if (skill.enabled) {
    throw new SkillPanelError('invalid_params', '该技能已经处于启用状态。')
  }
  assertInsideSkillRoots(config, skill.dirPath, '技能目录')
  const activeRoot = activeRootForSkill(config, skill)
  const snap = await ensureCurrentSnapshot(store, skill, now)

  if (skill.disabledLocation === 'legacy-file') {
    const sourcePath = path.join(skill.dirPath, DISABLED_SKILL_FILE)
    const destPath = path.join(skill.dirPath, SKILL_FILE)
    assertInside(skill.dirPath, destPath, '技能文件')
    if (!lstatSafe(sourcePath)) {
      throw new SkillPanelError('not_found', '找不到 SKILL.md.disabled，无法启用该技能。')
    }
    if (lstatSafe(destPath)) {
      throw new SkillPanelError('conflict', '目录内同时存在 SKILL.md 与 SKILL.md.disabled，无法启用。')
    }
    fs.renameSync(sourcePath, destPath)
    const version = await appendVersion(store, skill.id, {
      files: skill.files,
      contents: skill.contents,
      origin: 'enable',
      note: note.trim() || '启用：恢复 SKILL.md',
      at: now,
      existing: snap.versions
    })
    return { skillId: skill.id, enabledPath: skill.dirPath, version, backupVersion: snap.backupVersion }
  }

  const dest = path.join(activeRoot, skill.dirName)
  assertInside(activeRoot, dest, '生效目录')
  if (lstatSafe(dest)) {
    throw new SkillPanelError('conflict', `生效目录中已存在同名技能目录：${dest}`)
  }
  try {
    fs.mkdirSync(activeRoot, { recursive: true })
    fs.renameSync(skill.dirPath, dest)
  } catch (error) {
    throw new SkillPanelError(
      'action_failed',
      `移回生效目录失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
  try {
    const version = await appendVersion(store, skill.id, {
      files: skill.files,
      contents: skill.contents,
      origin: 'enable',
      note: note.trim() || '启用：移回生效目录',
      at: now,
      existing: snap.versions
    })
    return { skillId: skill.id, enabledPath: dest, version, backupVersion: snap.backupVersion }
  } catch (error) {
    try {
      fs.renameSync(dest, skill.dirPath)
    } catch {
      // Best-effort rollback of the move.
    }
    throw error
  }
}

export type DeleteSkillResult = {
  entry: TrashEntry
  version: StoredVersion
  backupVersion?: StoredVersion
}

export async function deleteSkill(
  config: RootConfig,
  store: StoreLike,
  skillId: string,
  now: number,
  note = ''
): Promise<DeleteSkillResult> {
  const skill = resolveSkill(config, skillId)
  assertInsideSkillRoots(config, skill.dirPath, '技能目录')
  const root = path.dirname(skill.dirPath)
  assertInsideSkillRoots(config, root, '回收站根目录')

  const snap = await ensureCurrentSnapshot(store, skill, now)

  const trashDir = path.join(root, '.trash')
  fs.mkdirSync(trashDir, { recursive: true })
  let trashId = `${Math.max(0, Math.floor(now)).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  let trashPath = path.join(trashDir, `${skill.dirName}-${trashId}`)
  while (lstatSafe(trashPath)) {
    trashId = `${Math.max(0, Math.floor(now)).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    trashPath = path.join(trashDir, `${skill.dirName}-${trashId}`)
  }
  assertInside(trashDir, trashPath, '回收站路径')
  try {
    fs.renameSync(skill.dirPath, trashPath)
  } catch (error) {
    throw new SkillPanelError(
      'action_failed',
      `移入回收站失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
  const entry: TrashEntry = {
    trashId,
    skillId: skill.id,
    name: skill.name,
    originalPath: skill.dirPath,
    trashPath,
    at: now
  }
  const trash = await loadTrash(store)
  await store.set(TRASH_STORAGE_KEY, [entry, ...trash])
  const version = await appendVersion(store, skill.id, {
    files: skill.files,
    contents: skill.contents,
    origin: 'delete',
    note: note.trim() || '删除并移入回收站',
    at: now,
    existing: snap.versions
  })
  return { entry, version, backupVersion: snap.backupVersion }
}

export type RestoreTrashResult = {
  skillId: string
  restoredPath: string
  version: StoredVersion | null
}

export async function restoreTrash(
  config: RootConfig,
  store: StoreLike,
  trashId: string,
  now: number,
  note = ''
): Promise<RestoreTrashResult> {
  const trash = await loadTrash(store)
  const entry = trash.find((item) => item.trashId === trashId)
  if (!entry) throw new SkillPanelError('not_found', '回收站中找不到该记录。')
  assertInsideSkillRoots(config, entry.originalPath, '回收站记录的原路径')
  assertInsideSkillRoots(config, entry.trashPath, '回收站备份路径')
  if (!lstatSafe(entry.trashPath)) {
    throw new SkillPanelError('not_found', '回收站中的备份目录已不存在。')
  }
  if (lstatSafe(entry.originalPath)) {
    throw new SkillPanelError('conflict', `原位置已被占用，无法恢复：${entry.originalPath}`)
  }
  try {
    fs.mkdirSync(path.dirname(entry.originalPath), { recursive: true })
    fs.renameSync(entry.trashPath, entry.originalPath)
  } catch (error) {
    throw new SkillPanelError(
      'action_failed',
      `恢复失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
  await store.set(
    TRASH_STORAGE_KEY,
    trash.filter((item) => item.trashId !== trashId)
  )
  const scan = scanSkills(config)
  const restored = scan.skills.find(
    (item) => samePath(item.dirPath, entry.originalPath) || item.id === entry.skillId
  )
  let version: StoredVersion | null = null
  if (restored) {
    version = await appendVersion(store, restored.id, {
      files: restored.files,
      contents: restored.contents,
      origin: 'restore',
      note: note.trim() || '从回收站恢复',
      at: now
    })
  }
  return { skillId: entry.skillId, restoredPath: entry.originalPath, version }
}

export type ShareSkillInput = {
  sourceId: string
  targetBotId: string
  mode: ShareMode
  note?: string
}

export async function shareSkill(
  config: RootConfig,
  store: StoreLike,
  input: ShareSkillInput,
  now: number
): Promise<{ targetSkillId: string; targetPath: string; provenance: Provenance; version: StoredVersion }> {
  if (input.mode !== 'copy' && input.mode !== 'symlink') {
    throw new SkillPanelError('invalid_params', '共享方式只能是「复制」或「软链接」。')
  }
  const source = resolveSkill(config, input.sourceId)
  const targetBot = listBots(config).find((bot) => bot.id === input.targetBotId)
  if (!targetBot) throw new SkillPanelError('not_found', `找不到目标 bot：${input.targetBotId}`)
  if (source.source === 'bot' && source.botId === targetBot.id) {
    throw new SkillPanelError('invalid_params', '不能把技能共享给同一个 bot。')
  }

  const targetSkillsDir = targetBot.skillsDir
  assertInside(config.botsDir, targetSkillsDir, '目标 bot 的 skills 目录')
  const dest = path.join(targetSkillsDir, source.dirName)
  assertInside(targetSkillsDir, dest, '共享目标目录')
  if (lstatSafe(dest)) {
    throw new SkillPanelError('conflict', `目标 bot 已存在目录 skills/${source.dirName}，已拒绝覆盖。`)
  }
  const scan = scanSkills(config)
  const sameNameConflict = scan.skills.find(
    (candidate) =>
      candidate.source === 'bot' &&
      candidate.botId === targetBot.id &&
      normalizeSkillName(candidate.name) === normalizeSkillName(source.name)
  )
  if (sameNameConflict) {
    throw new SkillPanelError(
      'conflict',
      `目标 bot 已存在同名技能「${source.name}」（目录 ${sameNameConflict.dirName}），已拒绝覆盖。`
    )
  }

  try {
    fs.mkdirSync(targetSkillsDir, { recursive: true })
    if (input.mode === 'symlink') {
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      fs.symlinkSync(source.realDirPath, dest, linkType)
    } else {
      fs.cpSync(source.realDirPath, dest, {
        recursive: true,
        dereference: true,
        filter: (from) => {
          const base = path.basename(from)
          return !base.startsWith('.') && base !== DISABLED_SKILL_FILE
        }
      })
      const copiedSkillFile = path.join(dest, SKILL_FILE)
      if (!lstatSafe(copiedSkillFile)) {
        fs.writeFileSync(copiedSkillFile, source.content, { encoding: 'utf8', flag: 'wx' })
      }
    }
  } catch (error) {
    try {
      fs.rmSync(dest, { recursive: true, force: true })
    } catch {
      // Ignore cleanup failure.
    }
    throw new SkillPanelError(
      'action_failed',
      `共享技能失败：${error instanceof Error ? error.message : String(error)}`
    )
  }

  const targetSkillId = makeSkillId('bot', targetBot.id, source.dirName)
  const provenance: Provenance = {
    fromSkillId: source.id,
    fromLabel: `${source.name}（${skillSourceLabel(source)}）`,
    mode: input.mode,
    at: now,
    sourceHash: source.hash
  }
  await store.set(provenanceKey(targetSkillId), provenance)
  const modeLabel = input.mode === 'symlink' ? '软链接' : '复制'
  const version = await appendVersion(store, targetSkillId, {
    files: source.files,
    contents: source.contents,
    origin: 'import',
    note: (input.note ?? '').trim() || `从 ${source.name}（${skillSourceLabel(source)}）${modeLabel}而来`,
    at: now
  })
  return { targetSkillId, targetPath: dest, provenance, version }
}

export type PublishImportInput = {
  scope: 'global' | 'bot'
  botId?: string
  dirName: string
  name: string
  description: string
  files: TreeFile[]
  contents: Record<string, BlobData>
  sourceKind: ImportSourceKind
  sourcePath: string
  note: string
}

/**
 * Publishes an import proposal: re-validates the target (never overwrites an existing dir or
 * same-named skill), writes the snapshot files (resources and binaries included) into the
 * target skills directory and records the whole-tree snapshot as an `import` version.
 */
export async function publishImportSkill(
  config: RootConfig,
  store: StoreLike,
  input: PublishImportInput,
  now: number
): Promise<{ skillId: string; targetPath: string; version: StoredVersion; fileCount: number }> {
  const dirName = validateDirName(input.dirName)
  const target = resolveImportTarget(config, input.scope, input.botId)
  const root = target.root
  const dest = path.join(root, dirName)
  assertInside(root, dest, '导入目标目录')
  if (lstatSafe(dest)) {
    throw new SkillPanelError(
      'conflict',
      `目标位置已存在同名目录：${dest}，已拒绝导入（不会覆盖）。`
    )
  }
  const scan = scanSkills(config)
  const conflict = findImportTargetConflict(scan, target, dirName, input.name)
  if (conflict) throw new SkillPanelError('conflict', conflict)
  const analyzed = analyzeImportFiles(input.files, input.contents, dirName)
  if (analyzed.blocking) {
    const messages = analyzed.issues
      .filter((issue) => issue.level === 'error')
      .map((issue) => issue.message)
      .join('；')
    throw new SkillPanelError('invalid_params', `导入内容未通过风险检查：${messages}`)
  }

  try {
    fs.mkdirSync(root, { recursive: true })
    fs.mkdirSync(dest)
  } catch (error) {
    throw new SkillPanelError(
      'action_failed',
      `创建导入目标目录失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
  try {
    for (const file of input.files) {
      if (!isSafeRelativeSkillPath(file.path)) {
        throw new SkillPanelError('invalid_params', `导入文件路径不安全，已拒绝：${file.path}`)
      }
      const blob = input.contents[file.hash]
      if (!blob) {
        throw new SkillPanelError('not_found', `缺少导入快照文件内容：${file.path}`)
      }
      const fileDest = path.join(dest, ...file.path.split('/'))
      assertInside(dest, fileDest, '导入目标文件')
      ensureDirectoryInside(dest, path.dirname(fileDest))
      const existing = lstatSafe(fileDest)
      if (existing && existing.isDirectory()) fs.rmSync(fileDest, { recursive: true, force: true })
      const data = blob.encoding === 'utf8' ? blob.data : blobToBytes(blob)
      writeFileAtomic(fileDest, data)
    }
  } catch (error) {
    try {
      fs.rmSync(dest, { recursive: true, force: true })
    } catch {
      // Ignore cleanup failure; the original error is what matters.
    }
    if (error instanceof SkillPanelError) throw error
    throw new SkillPanelError(
      'action_failed',
      `写入导入文件失败：${error instanceof Error ? error.message : String(error)}`
    )
  }

  const skillId = makeSkillId(input.scope, target.botId, dirName)
  const sourceLabel = input.sourceKind === 'zip' ? 'ZIP 压缩包' : '本地目录'
  const version = await appendVersion(store, skillId, {
    files: input.files,
    contents: input.contents,
    origin: 'import',
    note: (input.note ?? '').trim() || `从${sourceLabel}导入：${input.sourcePath}`,
    at: now
  })
  await store.set(importRecordKey(skillId), {
    sourceKind: input.sourceKind,
    sourcePath: input.sourcePath,
    name: input.name,
    description: input.description,
    fileCount: input.files.length,
    treeHash: version.treeHash,
    at: now
  })
  return { skillId, targetPath: dest, version, fileCount: input.files.length }
}

export type RollbackInput = {
  id: string
  versionId: string
  note: string
}

/**
 * Restores the whole skill directory to a recorded version snapshot: files added, modified and
 * removed are all applied; the current directory is snapshotted first when not recorded yet.
 */
export async function rollbackSkill(
  config: RootConfig,
  store: StoreLike,
  input: RollbackInput,
  now: number
): Promise<CommitRollbackResult & { filePath: string }> {
  const skill = resolveSkill(config, input.id)
  assertInsideSkillRoots(config, skill.dirPath, '技能目录')
  const current = snapshotOf(skill)
  const result = await commitRollback({
    store,
    skillId: skill.id,
    versionId: input.versionId,
    current,
    note: input.note ?? '',
    at: now,
    applyTree: (target, currentSnapshot) => applyTreeToDisk(skill, target, currentSnapshot)
  })
  return { ...result, filePath: skill.filePath }
}

export async function recordSkillVersion(
  config: RootConfig,
  store: StoreLike,
  skillId: string,
  note: string,
  now: number
): Promise<StoredVersion> {
  const skill = resolveSkill(config, skillId)
  return recordCurrentVersion({
    store,
    skillId: skill.id,
    snapshot: snapshotOf(skill),
    note,
    at: now
  })
}
