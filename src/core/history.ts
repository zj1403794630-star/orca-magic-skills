import type { SkillResource, StoredDraft, VersionOrigin, VersionSummary } from '../types'
import { SkillPanelError } from './errors'
import { analyzeSkillContent, blockingIssues } from './risk'
import { byteLength, sha256Text, shortHash } from './text'

/** The slice of `orca.storage` (or an in-memory double) the history keeps its snapshots in. */
export type StoreLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

export type StoredVersion = VersionSummary & { resources: SkillResource[] }

const VERSIONS_PREFIX = 'sp.versions.'
const CONTENT_PREFIX = 'sp.content.'

function encodeKey(id: string): string {
  return encodeURIComponent(id)
}

export function versionsStorageKey(skillId: string): string {
  return `${VERSIONS_PREFIX}${encodeKey(skillId)}`
}

export function contentStorageKey(skillId: string, versionId: string): string {
  return `${CONTENT_PREFIX}${encodeKey(skillId)}.${encodeKey(versionId)}`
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

export async function loadStoredVersions(store: StoreLike, skillId: string): Promise<StoredVersion[]> {
  const raw = await store.get(versionsStorageKey(skillId))
  if (!Array.isArray(raw)) return []
  return raw.filter(isStoredVersion).map((version) => ({
    ...version,
    size: typeof version.size === 'number' ? version.size : 0,
    fileCount: typeof version.fileCount === 'number' ? version.fileCount : 0,
    resources: Array.isArray(version.resources) ? version.resources : []
  }))
}

export function toPublicVersion(version: StoredVersion): VersionSummary {
  return {
    id: version.id,
    at: version.at,
    hash: version.hash,
    size: version.size,
    origin: version.origin,
    note: version.note,
    fileCount: version.fileCount
  }
}

export function toPublicVersions(versions: StoredVersion[]): VersionSummary[] {
  return versions.map(toPublicVersion)
}

export async function getVersionContent(
  store: StoreLike,
  skillId: string,
  versionId: string
): Promise<string | null> {
  const raw = await store.get(contentStorageKey(skillId, versionId))
  return typeof raw === 'string' ? raw : null
}

export function resourcesEqual(a: SkillResource[], b: SkillResource[]): boolean {
  if (a.length !== b.length) return false
  const sortedA = [...a].sort((x, y) => x.path.localeCompare(y.path))
  const sortedB = [...b].sort((x, y) => x.path.localeCompare(y.path))
  for (let i = 0; i < sortedA.length; i++) {
    const x = sortedA[i]
    const y = sortedB[i]
    if (x.path !== y.path || x.hash !== y.hash || x.size !== y.size) return false
  }
  return true
}

export function summarizeResourceDelta(
  before: SkillResource[],
  after: SkillResource[]
): string {
  const beforeMap = new Map(before.map((r) => [r.path, r.hash]))
  const afterMap = new Map(after.map((r) => [r.path, r.hash]))
  let added = 0
  let removed = 0
  let changed = 0
  for (const [p, h] of afterMap) {
    if (!beforeMap.has(p)) added++
    else if (beforeMap.get(p) !== h) changed++
  }
  for (const p of beforeMap.keys()) if (!afterMap.has(p)) removed++
  if (added === 0 && removed === 0 && changed === 0) return '资源文件无变化'
  return `资源文件变化：新增 ${added}、修改 ${changed}、删除 ${removed}`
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
  content: string
  hash?: string
  resources: SkillResource[]
  origin: VersionOrigin
  note: string
  at: number
  existing?: StoredVersion[]
}

export async function appendVersion(
  store: StoreLike,
  skillId: string,
  input: AppendVersionInput
): Promise<StoredVersion> {
  const versions = input.existing ?? (await loadStoredVersions(store, skillId))
  const ids = new Set(versions.map((v) => v.id))
  const hash = input.hash ?? sha256Text(input.content)
  const id = makeVersionId(ids, hash, input.at)
  const version: StoredVersion = {
    id,
    at: input.at,
    hash,
    size: byteLength(input.content),
    origin: input.origin,
    note: input.note,
    fileCount: input.resources.length,
    resources: input.resources
  }
  await store.set(contentStorageKey(skillId, id), input.content)
  await store.set(versionsStorageKey(skillId), [...versions, version])
  return version
}

export type SyncHistoryInput = {
  content: string
  hash: string
  resources: SkillResource[]
  at: number
}

export type SyncHistoryResult = {
  kind: 'baseline' | 'external' | 'unchanged'
  version?: StoredVersion
  versions: StoredVersion[]
}

/** Called on every refresh: creates the first baseline, or records an outside change as a version. */
export async function syncHistory(
  store: StoreLike,
  skillId: string,
  input: SyncHistoryInput
): Promise<SyncHistoryResult> {
  const versions = await loadStoredVersions(store, skillId)
  const last = versions[versions.length - 1]
  if (!last) {
    const version = await appendVersion(store, skillId, {
      content: input.content,
      hash: input.hash,
      resources: input.resources,
      origin: 'baseline',
      note: '首次扫描：基线快照',
      at: input.at,
      existing: versions
    })
    return { kind: 'baseline', version, versions: [...versions, version] }
  }
  const contentChanged = last.hash !== input.hash
  const resourcesChanged = !resourcesEqual(last.resources, input.resources)
  if (!contentChanged && !resourcesChanged) return { kind: 'unchanged', versions }

  const parts = [contentChanged ? '检测到外部修改' : 'SKILL.md 未变']
  if (resourcesChanged) parts.push(summarizeResourceDelta(last.resources, input.resources))
  const version = await appendVersion(store, skillId, {
    content: input.content,
    hash: input.hash,
    resources: input.resources,
    origin: 'external',
    note: parts.join('；'),
    at: input.at,
    existing: versions
  })
  return { kind: 'external', version, versions: [...versions, version] }
}

export async function annotateVersion(
  store: StoreLike,
  skillId: string,
  versionId: string,
  note: string
): Promise<StoredVersion> {
  const versions = await loadStoredVersions(store, skillId)
  const index = versions.findIndex((v) => v.id === versionId)
  if (index === -1) throw new SkillPanelError('not_found', `找不到版本 ${versionId}`)
  const updated: StoredVersion = { ...versions[index], note: note.trim() }
  versions[index] = updated
  await store.set(versionsStorageKey(skillId), versions)
  return updated
}

/** Newest recorded version whose SKILL.md hash equals the active directory's content. */
export function findActiveVersionId(
  versions: { id: string; hash: string }[],
  activeHash: string
): string | null {
  for (let i = versions.length - 1; i >= 0; i--) {
    if (versions[i].hash === activeHash) return versions[i].id
  }
  return null
}

export type CommitPublishInput = {
  store: StoreLike
  skillId: string
  dirName: string
  /** The draft about to become the active SKILL.md. */
  draft: StoredDraft
  /** Live active file content right now (the file publishing will replace). */
  currentDiskContent: string
  currentDiskResources: SkillResource[]
  note: string
  at: number
  write: (content: string) => void | Promise<void>
}

export type CommitPublishResult = {
  version: StoredVersion
  backupVersion?: StoredVersion
  versions: StoredVersion[]
}

/**
 * Publishes a draft into the active directory: validates risk checks and that the active file
 * is still the draft's base, snapshots the current active version if it is not recorded yet,
 * writes the draft content and records the publish as a version.
 */
export async function commitPublish(input: CommitPublishInput): Promise<CommitPublishResult> {
  const errors = blockingIssues(analyzeSkillContent(input.draft.content, { dirName: input.dirName }))
  if (errors.length > 0) {
    throw new SkillPanelError(
      'invalid_params',
      `草稿未通过风险检查：${errors.map((issue) => issue.message).join('；')}`
    )
  }
  const currentHash = sha256Text(input.currentDiskContent)
  if (input.draft.baseHash !== currentHash) {
    throw new SkillPanelError(
      'conflict',
      '生效目录中的 SKILL.md 在草稿保存后已被修改，已拒绝发布；请刷新后基于最新内容重新保存草稿或丢弃草稿。'
    )
  }
  const newHash = sha256Text(input.draft.content)
  if (newHash === currentHash) {
    throw new SkillPanelError('invalid_params', '草稿内容与当前生效内容相同，无需发布。')
  }

  let versions = await loadStoredVersions(input.store, input.skillId)
  let backupVersion: StoredVersion | undefined
  const last = versions[versions.length - 1]
  if (!last || last.hash !== currentHash) {
    backupVersion = await appendVersion(input.store, input.skillId, {
      content: input.currentDiskContent,
      hash: currentHash,
      resources: input.currentDiskResources,
      origin: last ? 'backup' : 'baseline',
      note: '发布前自动快照当前生效版本',
      at: input.at,
      existing: versions
    })
    versions = [...versions, backupVersion]
  }
  await input.write(input.draft.content)
  const version = await appendVersion(input.store, input.skillId, {
    content: input.draft.content,
    hash: newHash,
    resources: input.currentDiskResources,
    origin: 'publish',
    note: input.note.trim() || input.draft.note.trim() || '发布草稿',
    at: input.at,
    existing: versions
  })
  return { version, backupVersion, versions: [...versions, version] }
}

export type CommitRollbackInput = {
  store: StoreLike
  skillId: string
  versionId: string
  currentDiskContent: string
  currentDiskResources: SkillResource[]
  note: string
  at: number
  write: (content: string) => void | Promise<void>
}

export type CommitRollbackResult = {
  version: StoredVersion
  backupVersion?: StoredVersion
  target: StoredVersion
  targetLabel: string
  versions: StoredVersion[]
}

export async function commitRollback(input: CommitRollbackInput): Promise<CommitRollbackResult> {
  const versions = await loadStoredVersions(input.store, input.skillId)
  if (versions.length === 0) {
    throw new SkillPanelError('not_found', '该技能还没有任何版本快照，无法回退。')
  }
  const targetIndex = versions.findIndex((v) => v.id === input.versionId)
  if (targetIndex === -1) throw new SkillPanelError('not_found', `找不到版本 ${input.versionId}`)
  const target = versions[targetIndex]
  const targetContent = await getVersionContent(input.store, input.skillId, target.id)
  if (targetContent === null) {
    throw new SkillPanelError('not_found', `版本 ${target.id} 的内容快照已丢失，无法回退。`)
  }
  const currentHash = sha256Text(input.currentDiskContent)
  if (currentHash === target.hash) {
    throw new SkillPanelError('invalid_params', '当前磁盘内容与该版本一致，无需回退。')
  }

  let working = [...versions]
  let backupVersion: StoredVersion | undefined
  const last = working[working.length - 1]
  if (!last || last.hash !== currentHash) {
    backupVersion = await appendVersion(input.store, input.skillId, {
      content: input.currentDiskContent,
      hash: currentHash,
      resources: input.currentDiskResources,
      origin: 'backup',
      note: '回退前自动保留当前版本',
      at: input.at,
      existing: working
    })
    working.push(backupVersion)
  }

  await input.write(targetContent)
  const targetLabel = `v${targetIndex + 1}`
  const version = await appendVersion(input.store, input.skillId, {
    content: targetContent,
    hash: target.hash,
    resources: target.resources,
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
    versions: working
  }
}

export type RecordCurrentInput = {
  store: StoreLike
  skillId: string
  content: string
  resources: SkillResource[]
  note: string
  at: number
}

/** Records the current disk content as a new version when it differs from the newest snapshot. */
export async function recordCurrentVersion(input: RecordCurrentInput): Promise<StoredVersion> {
  const versions = await loadStoredVersions(input.store, input.skillId)
  const hash = sha256Text(input.content)
  const last = versions[versions.length - 1]
  if (last && last.hash === hash && resourcesEqual(last.resources, input.resources)) {
    throw new SkillPanelError('invalid_params', '当前内容与最新版本一致，无需记录。')
  }
  return appendVersion(input.store, input.skillId, {
    content: input.content,
    hash,
    resources: input.resources,
    origin: last ? 'manual' : 'baseline',
    note: input.note.trim() || (last ? '记录当前磁盘内容' : '首次扫描：基线快照'),
    at: input.at,
    existing: versions
  })
}
