// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type {
  DiffRequest,
  DiffResponse,
  RefreshResult,
  ShareMode,
  SkillDetail,
  SkillSource,
  VersionSummary
} from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Scans every skill root, snapshots baselines / external changes and returns the whole view. */
    'skills.refresh': { output: RefreshResult }
    /** Reads one skill fresh from disk (content, resources, versions, pending diff). */
    'skills.detail': { input: { id: string }; output: SkillDetail }
    'skills.create': {
      input: {
        scope: SkillSource
        botId?: string
        dirName: string
        name?: string
        description?: string
        content?: string
        note?: string
      }
      output: { id: string }
    }
    /** Stores an edit as a draft in plugin storage only (the active directory is untouched). */
    'skills.saveDraft': {
      input: { id: string; baseHash: string; baseTreeHash: string; content: string; note: string }
      output: { id: string; draftHash: string; updatedAt: number }
    }
    /** Publishes the stored draft into the active directory (snapshots the current version first). */
    'skills.publishDraft': {
      input: { id: string; note: string }
      output: { id: string; versionId: string; backupVersionId?: string }
    }
    /** Discards the stored draft without touching the active directory. */
    'skills.discardDraft': { input: { id: string }; output: { id: string } }
    'skills.setEnabled': {
      input: { id: string; enabled: boolean }
      output: { id: string; enabled: boolean }
    }
    'skills.delete': { input: { id: string }; output: { trashId: string } }
    'history.diff': { input: DiffRequest; output: DiffResponse }
    'history.annotate': {
      input: { id: string; versionId: string; note: string }
      output: { version: VersionSummary }
    }
    'history.rollback': {
      input: { id: string; versionId: string; note: string }
      output: { id: string; versionId: string; backupVersionId?: string }
    }
    'history.recordCurrent': { input: { id: string; note: string }; output: { version: VersionSummary } }
    'trash.restore': { input: { trashId: string }; output: { skillId: string } }
    'sharing.share': {
      input: { sourceId: string; targetBotId: string; mode: ShareMode }
      output: { targetSkillId: string; targetPath: string }
    }
  }

  interface PluginPanelEvents {
    /** Posted after every write so other open panels refresh. */
    'skills.changed': { reason: string }
  }
}
