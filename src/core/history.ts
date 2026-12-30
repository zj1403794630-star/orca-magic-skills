// Version snapshots cover the whole skill directory tree. File contents live in the
// content-addressed blob store (blobs.ts); version records keep the tree manifest.
import type {
  BlobData,
  StoredDraft,
  TreeFile,
  TreeSnapshot,
  VersionOrigin,
  VersionSummary
} from '../types'
import { loadBlobsForFiles, storeBlobsForFiles } from './blobs'
import { SkillPanelError } from './errors'
import { analyzeSkillContent, blockingIssues } from './risk'
import {
  clearStoredSession,
  loadStoredSession,
  removeSessionMarker,
  saveStoredSession,
  sessionDescriptor,
  storeSessionCheckpoint,
  touchSessionMarker,
  type SessionMarkerRead,
  type StoredSession
} from './session'
import { autoSessionIdleMs, autoSessionIdleMinutes, autoWriteDebounceMs } from './limits'
import type { StoreLike } from './store'
import { byteLength, sha256Text, shortHash } from './text'
import { computeTreeHash, normalizeTreeFiles, summarizeTreeDelta } from './tree'

export type { StoreLike } from './store'

export type StoredVersion = VersionSummary & { files: TreeFile[] }

const VERSIONS_PREFIX = 'sp.versions.'
const VERSION_INDEX_PREFIX = 'sp.versionIndex.'
const VERSION_ENTRY_PREFIX = 'sp.version.'

function encodeKey(id: string): string {
  return encodeURIComponent(id)
}

/** Legacy aggregate key (array of version objects); read for migration, then removed. */
export function versionsStorageKey(skillId: string): string {
  return `${VERSIONS_PREFIX}${encodeKey(skillId)}`
}

/** Small index of version ids (oldest to newest). */
export function versionIndexStorageKey(skillId: string): string {
  return `${VERSION_INDEX_PREFIX}${encodeKey(skillId)}`
}

/** One version snapshot per key, so large manifests never share a 256 KiB storage value. */
export function versionStorageKey(skillId: string, versionId: string): string {
  return `${VERSION_ENTRY_PREFIX}${encodeKey(skillId)}.${encodeKey(versionId)}`
}

function isStoredVersion(value: unknown): value is StoredVersion {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    typeof record.at === 'number' &&
    typeof record.hash === 'string' &&
    typeof record.origin === 'string' &&
    typeof record.note === 'string'
  )
}

function normalizeStoredVersion(version: StoredVersion): StoredVersion {
  const files = normalizeTreeFiles(Array.isArray(version.files) ? version.files : [])
  const skillFile = files.find((file) => file.path === 'SKILL.md')
  return {
    ...version,
    hash: skillFile?.hash ?? version.hash,
    size: skillFile?.size ?? (typeof version.size === 'number' ? version.size : 0),
    treeHash: files.length > 0 ? computeTreeHash(files) : (version.treeHash ?? ''),
    fileCount: files.length,
    files
  }
}

function parseVersionIndex(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  if (!value.every((item) => typeof item === 'string' && item !== '')) return null
  return value as string[]
}

async function writeVersionEntries(
  store: StoreLike,
  skillId: string,
  versions: StoredVersion[]
): Promise<void> {
  for (const version of versions) {
    await store.set(versionStorageKey(skillId, version.id), version)
  }
  await store.set(versionIndexStorageKey(skillId), versions.map((version) => version.id))
}

/**
 * Reads versions from the split index + per-version keys. Legacy aggregate values
 * (`sp.versions.<skillId>` array of objects) are migrated in place on first read; the legacy key is
 * removed only after all per-version entries and the index were written.
 */
export async function loadStoredVersions(store: StoreLike, skillId: string): Promise<StoredVersion[]> {
  const indexRaw = await store.get(versionIndexStorageKey(skillId))
  if (indexRaw !== null && indexRaw !== undefined) {
    const ids = parseVersionIndex(indexRaw)
    if (ids === null) {
      throw new SkillPanelError('action_failed', `版本索引损坏，无法读取：${skillId}`)
    }
    const versions: StoredVersion[] = []
    for (const versionId of ids) {
      const raw = await store.get(versionStorageKey(skillId, versionId))
      if (!isStoredVersion(raw)) {
        throw new SkillPanelError(
          'action_failed',
          `版本快照缺失或损坏：${skillId} / ${versionId}`
        )
      }
      versions.push(normalizeStoredVersion(raw))
    }
    return versions
  }

  const legacyRaw = await store.get(versionsStorageKey(skillId))
  if (!Array.isArray(legacyRaw)) return []
  const legacyVersions = legacyRaw.filter(isStoredVersion).map(normalizeStoredVersion)
  await writeVersionEntries(store, skillId, legacyVersions)
  // Keep going if deleting the old key fails; the new index is authoritative from now on.
  await store.delete(versionsStorageKey(skillId)).catch(() => undefined)
  return legacyVersions
}

/**
 * Startup sweep for legacy aggregate keys that no scan will load (e.g. skills in trash).
 * Migrates each legacy key into per-version entries + index, or removes a stale legacy key when
 * an index already exists.
 */
export async function migrateLegacyVersionKeys(
  store: StoreLike,
  storageKeys: readonly string[]
): Promise<void> {
  for (const key of storageKeys) {
    if (!key.startsWith(VERSIONS_PREFIX)) continue
    let skillId: string
    try {
      skillId = decodeURIComponent(key.slice(VERSIONS_PREFIX.length))
    } catch {
      continue
    }
    if (skillId === '') continue
    const indexRaw = await store.get(versionIndexStorageKey(skillId))
    if (indexRaw !== null && indexRaw !== undefined) {
      await store.delete(key).catch(() => undefined)
      continue
    }
    try {
      await loadStoredVersions(store, skillId)
    } catch {
      // Corrupt legacy value: leave it in place rather than deleting data silently.
    }
  }
}

export function toPublicVersion(version: StoredVersion): VersionSummary {
  return {
    id: version.id,
    at: version.at,
    hash: version.hash,
    treeHash: version.treeHash,
    size: version.size,
    origin: version.origin,
    note: version.note,
    fileCount: version.files.length
  }
}

export function toPublicVersions(versions: StoredVersion[]): VersionSummary[] {
  return versions.map(toPublicVersion)
}

/** Loads a version's file manifest and all of its file contents (from the blob store). */
export async function loadVersionSnapshot(
  store: StoreLike,
  skillId: string,
  versionId: string
): Promise<{ version: StoredVersion; snapshot: TreeSnapshot }> {
  const versions = await loadStoredVersions(store, skillId)
  const version = versions.find((item) => item.id === versionId)
  if (!version) throw new SkillPanelError('not_found', `找不到版本 ${versionId}`)
  const contents = await loadBlobsForFiles(store.blobs, version.files)
  return {
    version,
    snapshot: { files: version.files, treeHash: version.treeHash, contents }
  }
}

/** Newest recorded version whose whole-tree hash equals the active directory's tree. */
export function findActiveVersionId(
  versions: { id: string; treeHash: string }[],
  activeTreeHash: string
): string | null {
  for (let i = versions.length - 1; i >= 0; i--) {
    if (versions[i].treeHash === activeTreeHash) return versions[i].id
  }
  return null
}

function makeVersionId(existing: Set<string>, hash: string, at: number): string {
  const base = `v${Math.max(0, Math.floor(at)).toString(36)}-${hash.slice(0, 6)}`
  let id = base
  let suffix = 1
  while (existing.has(id)) {
    suffix++
    id = `${base}-${suffix}`
  }
  return id
}

export type AppendVersionInput = {
  files: TreeFile[]
  contents: Record<string, BlobData>
  origin: VersionOrigin
  note: string
  at: number
  existing?: StoredVersion[]
}

/** Stores missing file blobs and appends a whole-directory version snapshot. */
export async function appendVersion(
  store: StoreLike,
  skillId: string,
  input: AppendVersionInput
): Promise<StoredVersion> {
  const versions = input.existing ?? (await loadStoredVersions(store, skillId))
  const files = normalizeTreeFiles(input.files)
  const skillFile = files.find((file) => file.path === 'SKILL.md')
  if (!skillFile) {
    throw new SkillPanelError('invalid_params', '版本快照缺少 SKILL.md，无法记录版本。')
  }
  const ids = new Set(versions.map((version) => version.id))
  const id = makeVersionId(ids, skillFile.hash, input.at)
  const version: StoredVersion = {
    id,
    at: input.at,
    hash: skillFile.hash,
    treeHash: computeTreeHash(files),
    size: skillFile.size,
    origin: input.origin,
    note: input.note,
    fileCount: files.length,
    files
  }
  await storeBlobsForFiles(store.blobs, files, input.contents)
  const entryKey = versionStorageKey(skillId, id)
  try {
    await store.set(entryKey, version)
    await store.set(
      versionIndexStorageKey(skillId),
      [...versions.map((item) => item.id), id]
    )
  } catch (error) {
    // Never leave an unreferenced version object behind when updating the index fails.
    await store.delete(entryKey).catch(() => undefined)
    throw error
  }
  return version
}

export async function annotateVersion(
  store: StoreLike,
  skillId: string,
  versionId: string,
  note: string
): Promise<StoredVersion> {
  const versions = await loadStoredVersions(store, skillId)
  const index = versions.findIndex((version) => version.id === versionId)
  if (index === -1) throw new SkillPanelError('not_found', `找不到版本 ${versionId}`)
  const updated: StoredVersion = { ...versions[index], note: note.trim() }
  await store.set(versionStorageKey(skillId, updated.id), updated)
  return updated
}

export type SyncHistoryInput = {
  files: TreeFile[]
  treeHash?: string
  contents: Record<string, BlobData>
  at: number
  /** Explicit edit session marker read from the skill directory. */
  marker?: SessionMarkerRead
  /** Skill directory; needed to remove an idle-expired auto marker during refresh. */
  dirPath?: string
}

export type SyncHistoryResult = {
  kind:
    | 'baseline'
    | 'session-open'
    | 'session-recorded'
    | 'auto-session-recorded'
    | 'auto-session-closed'
    | 'auto-recorded'
    | 'auto-merged'
    | 'unchanged'
  version?: StoredVersion
  versions: StoredVersion[]
  session?: StoredSession
}

function idleMinutesLabel(): string {
  const minutes = autoSessionIdleMinutes()
  return Number.isInteger(minutes) ? String(minutes) : minutes.toFixed(1)
}

/**
 * Called on every refresh. Explicit sessions (.skill-edit.json present) only store a checkpoint
 * and never append versions; when a recorded session's marker disappears, one version is appended
 * for the net change (if any). Auto-opened sessions (marker has `auto: true`) close themselves
 * after the idle window, recording one session version with an explicit auto-close note.
 * Undeclared direct disk writes are auto-recorded as `auto-write` versions, merging consecutive
 * changes within the debounce window. The first-ever scan without a marker creates a baseline.
 */
export async function syncHistory(
  store: StoreLike,
  skillId: string,
  input: SyncHistoryInput
): Promise<SyncHistoryResult> {
  const files = normalizeTreeFiles(input.files)
  const treeHash = input.treeHash ?? computeTreeHash(files)
  const versions = await loadStoredVersions(store, skillId)
  const last = versions[versions.length - 1]
  const marker = input.marker ?? { present: false, mtimeMs: 0 }
  const storedSession = await loadStoredSession(store, skillId)
  const skillFile = files.find((file) => file.path === 'SKILL.md')

  if (marker.present) {
    const isAuto = marker.auto === true
    const previousCheckpoint =
      storedSession && storedSession.open ? storedSession.checkpoint : undefined
    const changedSinceCheckpoint = Boolean(
      previousCheckpoint && previousCheckpoint.treeHash !== treeHash
    )
    let lastActivityAt =
      marker.mtimeMs > 0 ? Math.min(Math.floor(marker.mtimeMs), input.at) : input.at
    if (isAuto && changedSinceCheckpoint) {
      // Writes that bypassed the hooks (bash/external tools) still count as activity.
      lastActivityAt = Math.max(lastActivityAt, input.at)
      if (input.dirPath) touchSessionMarker(input.dirPath, input.at)
    }

    const idleMs = autoSessionIdleMs()
    if (isAuto && input.dirPath && idleMs > 0 && input.at - lastActivityAt >= idleMs) {
      const descriptor = sessionDescriptor({
        author: marker.author ?? storedSession?.author,
        note: marker.note ?? storedSession?.note
      })
      const idle = idleMinutesLabel()
      let version: StoredVersion | undefined
      if (!last) {
        version = await appendVersion(store, skillId, {
          files,
          contents: input.contents ?? {},
          origin: 'session',
          note: `自动会话收尾（空闲 ${idle} 分钟，${descriptor}）：首次记录整目录快照；${summarizeTreeDelta([], files)}`,
          at: input.at,
          existing: versions
        })
      } else if (last.treeHash !== treeHash) {
        const lastSkill = last.files.find((file) => file.path === 'SKILL.md')
        const contentChanged = Boolean(lastSkill && skillFile && lastSkill.hash !== skillFile.hash)
        version = await appendVersion(store, skillId, {
          files,
          contents: input.contents ?? {},
          origin: 'session',
          note: `自动会话收尾（空闲 ${idle} 分钟，${descriptor}）：${
            contentChanged ? '检测到修改（SKILL.md 有变化）' : 'SKILL.md 未变'
          }；${summarizeTreeDelta(last.files, files)}`,
          at: input.at,
          existing: versions
        })
      }
      removeSessionMarker(input.dirPath)
      await clearStoredSession(store, skillId)
      if (version) {
        return { kind: 'auto-session-recorded', version, versions: [...versions, version] }
      }
      return { kind: 'auto-session-closed', versions }
    }

    const startedAt =
      storedSession && storedSession.open && storedSession.startedAt > 0
        ? storedSession.startedAt
        : marker.mtimeMs > 0
          ? Math.min(Math.floor(marker.mtimeMs), input.at)
          : input.at
    const checkpoint = await storeSessionCheckpoint(
      store,
      files,
      input.contents,
      input.at,
      storedSession && storedSession.open ? storedSession.checkpoint : undefined
    )
    const session: StoredSession = {
      open: true,
      ...(isAuto ? { auto: true } : {}),
      ...(marker.author ?? storedSession?.author
        ? { author: marker.author ?? storedSession?.author }
        : {}),
      ...(marker.note ?? storedSession?.note ? { note: marker.note ?? storedSession?.note } : {}),
      startedAt,
      updatedAt: input.at,
      checkpoint
    }
    await saveStoredSession(store, skillId, session)
    return { kind: 'session-open', versions, session }
  }

  if (storedSession && storedSession.open) {
    const descriptor = sessionDescriptor(storedSession)
    const closePrefix = storedSession.auto
      ? '自动会话结束（标记已删除）'
      : '会话结束'
    let version: StoredVersion | undefined
    if (!last) {
      version = await appendVersion(store, skillId, {
        files,
        contents: input.contents,
        origin: 'session',
        note: `${closePrefix}：首次记录整目录快照（${descriptor}）；${summarizeTreeDelta([], files)}`,
        at: input.at,
        existing: versions
      })
    } else if (last.treeHash !== treeHash) {
      const lastSkill = last.files.find((file) => file.path === 'SKILL.md')
      const contentChanged = Boolean(lastSkill && skillFile && lastSkill.hash !== skillFile.hash)
      const note = `${
        contentChanged
          ? `${closePrefix}：检测到外部修改`
          : `${closePrefix}：SKILL.md 未变`
      }（${descriptor}）；${summarizeTreeDelta(last.files, files)}`
      version = await appendVersion(store, skillId, {
        files,
        contents: input.contents,
        origin: 'session',
        note,
        at: input.at,
        existing: versions
      })
    }
    await clearStoredSession(store, skillId)
    if (version) return { kind: 'session-recorded', version, versions: [...versions, version] }
    return { kind: 'unchanged', versions }
  }

  if (!last) {
    const version = await appendVersion(store, skillId, {
      files,
      contents: input.contents,
      origin: 'baseline',
      note: '首次扫描：基线快照',
      at: input.at,
      existing: versions
    })
    return { kind: 'baseline', version, versions: [...versions, version] }
  }
  if (last.treeHash === treeHash) return { kind: 'unchanged', versions }

  // Undeclared direct writes (bash/external programs/unhooked tools): auto-record clearly, and
  // merge consecutive changes into the newest auto-write version within the debounce window.
  const delta = summarizeTreeDelta(last.files, files)
  const autoNote = `直写自动记录：检测到未声明直写（无 .skill-edit.json，可能来自 bash/外部程序）；${delta}`
  const debounceMs = autoWriteDebounceMs()
  if (
    debounceMs > 0 &&
    last.origin === 'auto-write' &&
    input.at >= last.at &&
    input.at - last.at <= debounceMs
  ) {
    await storeBlobsForFiles(store.blobs, files, input.contents)
    const updated: StoredVersion = {
      ...last,
      at: input.at,
      hash: skillFile?.hash ?? last.hash,
      size: skillFile?.size ?? last.size,
      treeHash,
      fileCount: files.length,
      files,
      note: `${autoNote}（已自动合并连续改动）`
    }
    const nextVersions = [...versions.slice(0, -1), updated]
    await store.set(versionStorageKey(skillId, updated.id), updated)
    return { kind: 'auto-merged', version: updated, versions: nextVersions }
  }
  const version = await appendVersion(store, skillId, {
    files,
    contents: input.contents,
    origin: 'auto-write',
    note: autoNote,
    at: input.at,
    existing: versions
  })
  return { kind: 'auto-recorded', version, versions: [...versions, version] }
}

export type CommitPublishInput = {
  store: StoreLike
  skillId: string
  dirName: string
  /** The draft about to become the active SKILL.md. */
  draft: StoredDraft
  /** Live active directory tree right now (the tree publishing will replace). */
  current: TreeSnapshot
  note: string
  at: number
  applyTree: (target: TreeSnapshot, current: TreeSnapshot) => void | Promise<void>
}

export type CommitPublishResult = {
  version: StoredVersion
  backupVersion?: StoredVersion
  versions: StoredVersion[]
  target: TreeSnapshot
}

/**
 * Publishes a draft: validates risk checks and that the whole active directory still equals the
 * draft's base tree, snapshots the current active version if not recorded yet, applies the new
 * directory tree (SKILL.md replaced, resources kept), and records the publish as a version.
 */
export async function commitPublish(input: CommitPublishInput): Promise<CommitPublishResult> {
  const errors = blockingIssues(analyzeSkillContent(input.draft.content, { dirName: input.dirName }))
  if (errors.length > 0) {
    throw new SkillPanelError(
      'invalid_params',
      `草稿未通过风险检查：${errors.map((issue) => issue.message).join('；')}`
    )
  }
  const currentFiles = normalizeTreeFiles(input.current.files)
  const currentTreeHash = computeTreeHash(currentFiles)
  if (input.draft.baseTreeHash !== currentTreeHash) {
    throw new SkillPanelError(
      'conflict',
      '生效目录在草稿保存后已发生变化（SKILL.md 或资源文件被修改），已拒绝发布；请刷新后重新保存草稿或丢弃草稿。'
    )
  }
  const currentSkill = currentFiles.find((file) => file.path === 'SKILL.md')
  const newHash = sha256Text(input.draft.content)
  if (currentSkill && newHash === currentSkill.hash) {
    throw new SkillPanelError('invalid_params', '草稿内容与当前生效内容相同，无需发布。')
  }

  const newSkillFile: TreeFile = {
    path: 'SKILL.md',
    hash: newHash,
    size: byteLength(input.draft.content),
    encoding: 'utf8'
  }
  const newFiles = normalizeTreeFiles([
    ...currentFiles.filter((file) => file.path !== 'SKILL.md'),
    newSkillFile
  ])
  const newTreeHash = computeTreeHash(newFiles)
  if (newTreeHash === currentTreeHash) {
    throw new SkillPanelError('invalid_params', '草稿内容与当前生效内容相同，无需发布。')
  }
  const target: TreeSnapshot = {
    files: newFiles,
    treeHash: newTreeHash,
    contents: {
      ...input.current.contents,
      [newHash]: { encoding: 'utf8', data: input.draft.content }
    }
  }
  const currentSnapshot: TreeSnapshot = {
    files: currentFiles,
    treeHash: currentTreeHash,
    contents: input.current.contents
  }

  let versions = await loadStoredVersions(input.store, input.skillId)
  let backupVersion: StoredVersion | undefined
  const last = versions[versions.length - 1]
  if (!last || last.treeHash !== currentTreeHash) {
    backupVersion = await appendVersion(input.store, input.skillId, {
      files: currentFiles,
      contents: input.current.contents,
      origin: last ? 'backup' : 'baseline',
      note: '发布前自动快照当前生效版本',
      at: input.at,
      existing: versions
    })
    versions = [...versions, backupVersion]
  }
  await input.applyTree(target, currentSnapshot)
  const version = await appendVersion(input.store, input.skillId, {
    files: newFiles,
    contents: target.contents,
    origin: 'publish',
    note: input.note.trim() || input.draft.note.trim() || '发布草稿',
    at: input.at,
    existing: versions
  })
  return { version, backupVersion, versions: [...versions, version], target }
}

export type CommitRollbackInput = {
  store: StoreLike
  skillId: string
  versionId: string
  /** Live active directory tree right now. */
  current: TreeSnapshot
  note: string
  at: number
  applyTree: (target: TreeSnapshot, current: TreeSnapshot) => void | Promise<void>
}

export type CommitRollbackResult = {
  version: StoredVersion
  backupVersion?: StoredVersion
  target: StoredVersion
  targetLabel: string
  versions: StoredVersion[]
  snapshot: TreeSnapshot
}

/**
 * Restores the whole skill directory to a recorded version's snapshot (files added, modified
 * and removed), auto-preserving the current directory first when it is not recorded yet.
 */
export async function commitRollback(input: CommitRollbackInput): Promise<CommitRollbackResult> {
  const versions = await loadStoredVersions(input.store, input.skillId)
  if (versions.length === 0) {
    throw new SkillPanelError('not_found', '该技能还没有任何版本快照，无法回退。')
  }
  const targetIndex = versions.findIndex((version) => version.id === input.versionId)
  if (targetIndex === -1) throw new SkillPanelError('not_found', `找不到版本 ${input.versionId}`)
  const target = versions[targetIndex]
  const targetContents = await loadBlobsForFiles(input.store.blobs, target.files)
  const targetSnapshot: TreeSnapshot = {
    files: target.files,
    treeHash: target.treeHash,
    contents: targetContents
  }

  const currentFiles = normalizeTreeFiles(input.current.files)
  const currentTreeHash = computeTreeHash(currentFiles)
  if (currentTreeHash === target.treeHash) {
    throw new SkillPanelError('invalid_params', '当前技能目录内容与该版本一致，无需回退。')
  }
  const currentSnapshot: TreeSnapshot = {
    files: currentFiles,
    treeHash: currentTreeHash,
    contents: input.current.contents
  }

  let working = [...versions]
  let backupVersion: StoredVersion | undefined
  const last = working[working.length - 1]
  if (!last || last.treeHash !== currentTreeHash) {
    backupVersion = await appendVersion(input.store, input.skillId, {
      files: currentFiles,
      contents: input.current.contents,
      origin: 'backup',
      note: '回退前自动保留当前版本',
      at: input.at,
      existing: working
    })
    working.push(backupVersion)
  }

  await input.applyTree(targetSnapshot, currentSnapshot)
  const targetLabel = `v${targetIndex + 1}`
  const version = await appendVersion(input.store, input.skillId, {
    files: target.files,
    contents: targetContents,
    origin: 'rollback',
    note: input.note.trim() || `回退到 ${targetLabel}（${shortHash(target.hash, 6)}）`,
    at: input.at,
    existing: working
  })
  working.push(version)
  return {
    version,
    backupVersion,
    target,
    targetLabel,
    versions: working,
    snapshot: targetSnapshot
  }
}

export type RecordCurrentInput = {
  store: StoreLike
  skillId: string
  snapshot: TreeSnapshot
  note: string
  at: number
}

/** Records the current directory tree as a new version when it differs from the newest snapshot. */
export async function recordCurrentVersion(input: RecordCurrentInput): Promise<StoredVersion> {
  const files = normalizeTreeFiles(input.snapshot.files)
  const treeHash = computeTreeHash(files)
  const versions = await loadStoredVersions(input.store, input.skillId)
  const last = versions[versions.length - 1]
  if (last && last.treeHash === treeHash) {
    throw new SkillPanelError('invalid_params', '当前目录内容与最新版本一致，无需记录。')
  }
  return appendVersion(input.store, input.skillId, {
    files,
    contents: input.snapshot.contents,
    origin: last ? 'manual' : 'baseline',
    note: input.note.trim() || (last ? '记录当前目录内容' : '首次扫描：基线快照'),
    at: input.at,
    existing: versions
  })
}
