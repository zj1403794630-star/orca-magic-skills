// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
import type {
  CreateProposalInput,
  DiffRequest,
  DiffResponse,
  ProposalKind,
  RefreshResult,
  SkillDetail,
  VersionSummary
} from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Scans every skill root, snapshots baselines / external changes and returns the whole view. */
    'skills.refresh': { output: RefreshResult }
    /** Reads one skill fresh from disk (content, resources, versions, pending diff). */
    'skills.detail': { input: { id: string }; output: SkillDetail }
    /** Stores a pending proposal in plugin storage (nothing on disk changes until published). */
    'proposal.create': { input: CreateProposalInput; output: { id: string } }
    /** Discards a pending proposal without touching the active directory. */
    'proposal.discard': { input: { id: string }; output: { id: string } }
    /** Publishes a pending proposal: re-validates, snapshots, writes and records a version. */
    'proposal.publish': {
      input: { id: string; note?: string }
      output: {
        id: string
        kind: ProposalKind
        versionId?: string
        backupVersionId?: string
        message: string
      }
    }
    'history.diff': { input: DiffRequest; output: DiffResponse }
    'history.annotate': {
      input: { id: string; versionId: string; note: string }
      output: { version: VersionSummary }
    }
    'history.recordCurrent': { input: { id: string; note: string }; output: { version: VersionSummary } }
  }

  interface PluginPanelEvents {
    /** Posted after every write so other open panels refresh. */
    'skills.changed': { reason: string }
  }
}
