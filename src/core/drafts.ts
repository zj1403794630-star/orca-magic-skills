// Draft records live in the plugin's own storage, isolated from the active skill directory
// until published. This module only moves JSON; content checks live in risk.ts.
import type { DraftInfo, StoredDraft } from '../types'
import { diffLines } from './diff'
import { analyzeSkillContent } from './risk'
import type { StoreLike } from './history'
import { sha256Text } from './text'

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
    updatedAt: draft.updatedAt
  })
}

export async function clearDraft(store: StoreLike, skillId: string): Promise<void> {
  await store.delete(draftStorageKey(skillId))
}

export function buildDraftInfo(
  draft: StoredDraft,
  activeContent: string,
  activeHash: string,
  dirName: string
): DraftInfo {
  const hash = sha256Text(draft.content)
  return {
    content: draft.content,
    note: draft.note,
    baseHash: draft.baseHash,
    updatedAt: draft.updatedAt,
    hash,
    issues: analyzeSkillContent(draft.content, { dirName }),
    diff: diffLines(activeContent, draft.content),
    baseMatchesActive: draft.baseHash === activeHash
  }
}
