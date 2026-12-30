// Explicit edit sessions: a writer drops `.skill-edit.json` into a skill directory before editing
// and removes it when done. While the marker exists no version is appended (the whole tree is only
// kept as a checkpoint); when the marker disappears and an open session was recorded, one version
// is appended for the net change. The marker is a dot-file and never enters snapshots/tree hashes.
import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  BlobData,
  SessionCheckpointSummary,
  SkillSessionSummary,
  TreeFile,
  TreeSnapshot
} from '../types'
import { loadBlobsForFiles, storeBlobsForFiles } from './blobs'
import { SkillPanelError } from './errors'
import { isSafeRelativeSkillPath } from './pathSafety'
import type { StoreLike } from './store'
import { sha256Text } from './text'
import { computeTreeHash, normalizeTreeFiles } from './tree'

export const SESSION_MARKER_FILE = '.skill-edit.json'
const SESSION_PREFIX = 'sp.session.'
const MAX_FIELD_CHARS = 200

export type SessionMarkerRead = {
  present: boolean
  author?: string
  note?: string
  /** True when the plugin auto-opened this session from an observed agent write tool. */
  auto?: boolean
  /** Marker file mtime (0 when unknown). */
  mtimeMs: number
}

export type StoredSession = {
  open: boolean
  /** True for a plugin auto-opened session; manual bot sessions omit this flag. */
  auto?: boolean
  author?: string
  note?: string
  startedAt: number
  updatedAt: number
  checkpoint?: SessionCheckpointSummary
}

function encodeKey(id: string): string {
  return encodeURIComponent(id)
}

export function sessionStorageKey(skillId: string): string {
  return `${SESSION_PREFIX}${encodeKey(skillId)}`
}

function cleanField(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return trimmed.length > MAX_FIELD_CHARS ? trimmed.slice(0, MAX_FIELD_CHARS) : trimmed
}

/** Tolerant marker parser: empty files and broken JSON still open a session with default info. */
export function parseSessionMarkerText(text: string): {
  author?: string
  note?: string
  auto?: boolean
} {
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const record = parsed as Record<string, unknown>
    const author = cleanField(record.author)
    const note = cleanField(record.note)
    return {
      ...(author !== undefined ? { author } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(record.auto === true ? { auto: true } : {})
    }
  } catch {
    return {}
  }
}

function lstatSafe(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

export function sessionMarkerPath(dirPath: string): string {
  return path.join(dirPath, SESSION_MARKER_FILE)
}

export function readSessionMarker(dirPath: string): SessionMarkerRead {
  const markerPath = sessionMarkerPath(dirPath)
  const stat = lstatSafe(markerPath)
  if (!stat) return { present: false, mtimeMs: 0 }
  if (stat.isDirectory()) return { present: true, mtimeMs: stat.mtimeMs }
  let text = ''
  try {
    text = fs.readFileSync(markerPath, 'utf8')
  } catch {
    text = ''
  }
  const parsed = parseSessionMarkerText(text)
  return { present: true, ...parsed, mtimeMs: stat.mtimeMs }
}

export type AutoSessionMarkerOutcome = 'created' | 'touched' | 'kept-manual' | 'missing'

/** Touches an existing auto marker so its mtime reflects the latest observed write activity. */
export function touchSessionMarker(dirPath: string, at: number): void {
  const markerPath = sessionMarkerPath(dirPath)
  try {
    fs.utimesSync(markerPath, new Date(at), new Date(at))
  } catch {
    // Best effort only; if the marker vanished the next refresh treats the session as ended.
  }
}

/**
 * Creates or touches an auto-managed marker for a plugin-detected skill write.
 * An existing marker without `auto: true` is a bot-owned manual session and is left untouched.
 */
export function ensureAutoSessionMarker(
  dirPath: string,
  author: string,
  note: string,
  at: number
): AutoSessionMarkerOutcome {
  const markerPath = sessionMarkerPath(dirPath)
  const existing = lstatSafe(markerPath)
  if (existing) {
    if (existing.isDirectory()) return 'kept-manual'
    const parsed = readSessionMarker(dirPath)
    if (!parsed.present || parsed.auto !== true) return 'kept-manual'
    touchSessionMarker(dirPath, at)
    return 'touched'
  }
  try {
    if (!fs.statSync(dirPath).isDirectory()) return 'missing'
  } catch {
    return 'missing'
  }
  const payload = {
    author: cleanField(author) ?? '自动会话',
    note: cleanField(note) ?? '自动开启修改会话',
    auto: true
  }
  try {
    fs.writeFileSync(markerPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx'
    })
    return 'created'
  } catch {
    const raced = lstatSafe(markerPath)
    if (!raced || raced.isDirectory()) return raced ? 'kept-manual' : 'missing'
    const parsed = readSessionMarker(dirPath)
    if (parsed.auto === true) {
      touchSessionMarker(dirPath, at)
      return 'touched'
    }
    return 'kept-manual'
  }
}

/** Deletes the session marker (if any). Only the marker itself is removed; other dot files stay. */
export function removeSessionMarker(dirPath: string): void {
  const markerPath = sessionMarkerPath(dirPath)
  const stat = lstatSafe(markerPath)
  if (!stat) return
  try {
    if (stat.isDirectory()) fs.rmSync(markerPath, { recursive: true, force: true })
    else fs.rmSync(markerPath, { force: true })
  } catch (error) {
    throw new SkillPanelError(
      'action_failed',
      `删除会话标记 ${SESSION_MARKER_FILE} 失败：${error instanceof Error ? error.message : String(error)}`
    )
  }
}

function isSessionCheckpoint(value: unknown): value is SessionCheckpointSummary {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.at === 'number' &&
    typeof record.treeHash === 'string' &&
    typeof record.hash === 'string' &&
    typeof record.size === 'number' &&
    typeof record.fileCount === 'number' &&
    typeof record.filesHash === 'string'
  )
}

function isStoredSession(value: unknown): value is StoredSession {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record.open !== 'boolean') return false
  if (typeof record.startedAt !== 'number' || typeof record.updatedAt !== 'number') return false
  if (record.auto !== undefined && typeof record.auto !== 'boolean') return false
  if (record.checkpoint !== undefined && !isSessionCheckpoint(record.checkpoint)) return false
  return true
}

export async function loadStoredSession(store: StoreLike, skillId: string): Promise<StoredSession | null> {
  const raw = await store.get(sessionStorageKey(skillId))
  return isStoredSession(raw) ? raw : null
}

export async function saveStoredSession(
  store: StoreLike,
  skillId: string,
  session: StoredSession
): Promise<void> {
  await store.set(sessionStorageKey(skillId), session)
}

export async function clearStoredSession(store: StoreLike, skillId: string): Promise<void> {
  await store.delete(sessionStorageKey(skillId))
}

export function encodeSessionManifest(files: TreeFile[]): { manifest: string; filesHash: string } {
  const manifest = JSON.stringify(normalizeTreeFiles(files))
  return { manifest, filesHash: sha256Text(manifest) }
}

export function parseSessionManifest(raw: string): TreeFile[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new SkillPanelError('action_failed', '会话检查点清单损坏，无法解析。')
  }
  if (!Array.isArray(parsed)) {
    throw new SkillPanelError('action_failed', '会话检查点清单格式无效。')
  }
  const files: TreeFile[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) {
      throw new SkillPanelError('action_failed', '会话检查点清单条目无效。')
    }
    const record = item as Record<string, unknown>
    if (typeof record.path !== 'string' || !isSafeRelativeSkillPath(record.path)) {
      throw new SkillPanelError('action_failed', '会话检查点清单包含不安全的路径。')
    }
    if (typeof record.hash !== 'string' || typeof record.size !== 'number') {
      throw new SkillPanelError('action_failed', '会话检查点清单条目无效。')
    }
    const encoding = record.encoding === 'base64' ? 'base64' : 'utf8'
    files.push({ path: record.path, hash: record.hash, size: record.size, encoding })
  }
  return normalizeTreeFiles(files)
}

export async function storeSessionCheckpoint(
  store: StoreLike,
  files: TreeFile[],
  contents: Record<string, BlobData>,
  at: number,
  previous?: SessionCheckpointSummary
): Promise<SessionCheckpointSummary> {
  const normalized = normalizeTreeFiles(files)
  const treeHash = computeTreeHash(normalized)
  await storeBlobsForFiles(store.blobs, normalized, contents)
  const { manifest, filesHash } = encodeSessionManifest(normalized)
  if (!(await store.blobs.has(filesHash))) {
    await store.blobs.put(filesHash, { encoding: 'utf8', data: manifest })
  }
  const skillFile = normalized.find((file) => file.path === 'SKILL.md')
  return {
    at: previous && previous.treeHash === treeHash ? previous.at : at,
    treeHash,
    hash: skillFile?.hash ?? '',
    size: skillFile?.size ?? 0,
    fileCount: normalized.length,
    filesHash
  }
}

export async function loadSessionCheckpointFiles(
  store: StoreLike,
  checkpoint: SessionCheckpointSummary
): Promise<TreeFile[]> {
  const blob = await store.blobs.get(checkpoint.filesHash)
  if (!blob || blob.encoding !== 'utf8') {
    throw new SkillPanelError('not_found', '会话检查点清单已缺失，无法读取。')
  }
  return parseSessionManifest(blob.data)
}

export async function loadSessionCheckpointSnapshot(
  store: StoreLike,
  checkpoint: SessionCheckpointSummary
): Promise<TreeSnapshot> {
  const files = await loadSessionCheckpointFiles(store, checkpoint)
  const contents = await loadBlobsForFiles(store.blobs, files)
  return { files, treeHash: computeTreeHash(files), contents }
}

export function sessionDescriptor(session: Pick<StoredSession, 'author' | 'note'> | null): string {
  const parts: string[] = []
  if (session?.author) parts.push(`作者：${session.author}`)
  if (session?.note) parts.push(`说明：${session.note}`)
  return parts.length > 0 ? parts.join('；') : '未填写作者/说明'
}

/** Builds the public session summary from the live marker and the persisted open session. */
export function toSkillSessionSummary(
  marker: SessionMarkerRead,
  stored: StoredSession | null
): SkillSessionSummary | undefined {
  if (!marker.present) return undefined
  const open = stored && stored.open ? stored : null
  const startedAt =
    open !== null
      ? open.startedAt
      : marker.mtimeMs > 0
        ? Math.floor(marker.mtimeMs)
        : 0
  const updatedAt = open !== null ? open.updatedAt : startedAt
  return {
    active: true,
    markerFile: SESSION_MARKER_FILE,
    ...(marker.auto === true ? { auto: true } : {}),
    author: marker.author ?? open?.author,
    note: marker.note ?? open?.note,
    startedAt,
    updatedAt,
    ...(open?.checkpoint ? { checkpoint: open.checkpoint } : {})
  }
}