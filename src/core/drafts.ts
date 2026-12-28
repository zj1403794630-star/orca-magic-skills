// Draft records live in the plugin's own storage, isolated from the active skill directory
// until published. A draft is based on the whole active directory tree; only SKILL.md is edited.
import type { DraftInfo, FileChange, StoredDraft } from '../types'
import { diffLines } from './diff'
import { analyzeSkillContent } from './risk'
import type { StoreLike } from './store'
import { byteLength, sha256Text } from './text'

export const DRAFT_STORAGE_PREFIX = 'sp.draft.'

export function draftStorageKey(skillId: string): string {
  return `${DRAFT_STORAGE_PREFIX}${encodeURIComponent(skillId)}`
}

function isStoredDraft(value: unknown): value is StoredDraft {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  return (
    typeof record.content === 'string' &&
    typeof record.note === 'string' &&
    typeof record.baseHash === 'string' &&
    typeof record.updatedAt === 'number'
  )
}

export async function loadDraft(store: StoreLike, skillId: string): Promise<StoredDraft | null> {
  const raw = await store.get(draftStorageKey(skillId))
  if (!isStoredDraft(raw)) return null
  return {
    content: raw.content,
    note: raw.note,
    baseHash: raw.baseHash,
    baseTreeHash: typeof raw.baseTreeHash === 'string' ? raw.baseTreeHash : '',
    updatedAt: raw.updatedAt
  }
}

export async function saveDraftRecord(
  store: StoreLike,
  skillId: string,
  draft: StoredDraft
): Promise<void> {
  await store.set(draftStorageKey(skillId), {
    content: draft.content,
    note: draft.note,
    baseHash: draft.baseHash,
    baseTreeHash: draft.baseTreeHash,
    updatedAt: draft.updatedAt
  })
}

export async function clearDraft(store: StoreLike, skillId: string): Promise<void> {
  await store.delete(draftStorageKey(skillId))
}

export function buildDraftInfo(
  draft: StoredDraft,
  active: { content: string; hash: string; treeHash: string },
  dirName: string
): DraftInfo {
  const hash = sha256Text(draft.content)
  const issues = analyzeSkillContent(draft.content, { dirName })
  const diff = diffLines(active.content, draft.content)
  const fileChanges: FileChange[] =
    hash === active.hash
      ? []
      : [
          {
            path: 'SKILL.md',
            type: 'modified',
            oldHash: active.hash,
            newHash: hash,
            oldSize: byteLength(active.content),
            newSize: byteLength(draft.content),
            diff
          }
        ]
  return {
    content: draft.content,
    note: draft.note,
    baseHash: draft.baseHash,
    baseTreeHash: draft.baseTreeHash,
    updatedAt: draft.updatedAt,
    hash,
    issues,
    diff,
    fileChanges,
    baseMatchesActive: draft.baseTreeHash === active.treeHash
  }
}
