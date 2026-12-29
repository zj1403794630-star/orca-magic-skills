// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Refresh/detail answers carry only lightweight summaries; contents, file lists, versions,
// diffs and proposal previews are fetched lazily in bounded pages.
import type {
  CreateProposalInput,
  DiffRequest,
  DiffResponse,
  FileContentChunk,
  ImportInspection,
  ImportSourceKindInput,
  PendingDiffPage,
  PickPathResult,
  ProposalKind,
  ProposalPreviewPage,
  RefreshResult,
  ResourcePage,
  SkillDetail,
  SkillSource,
  VersionPage,
  VersionSummary
} from './types'

export {}

declare module 'orca' {
  interface PluginRequests {
    /** Scans every skill root, snapshots baselines / external changes and returns slim summaries. */
    'skills.refresh': { output: RefreshResult }
    /** Slim skill detail (summary, first resource page, pending flags); no file contents. */
    'skills.detail': { input: { id: string }; output: SkillDetail }
    /** One page of a skill's resource file manifest. */
    'skills.files': {
      input: { id: string; offset?: number; limit?: number }
      output: ResourcePage
    }
    /** One page of a file's content (SKILL.md or a resource; text or base64 chunk for binary). */
    'skills.fileContent': {
      input: { id: string; path: string; offset?: number; limit?: number }
      output: FileContentChunk
    }
    /** One page of the live directory vs. newest snapshot diff (file changes + SKILL.md diff). */
    'skills.pendingDiff': {
      input: { id: string; fileOffset?: number; fileLimit?: number }
      output: PendingDiffPage
    }
    /** Validates a local skill dir / zip and returns a bounded import preview (nothing is stored). */
    'import.inspect': {
      input: {
        sourceKind?: ImportSourceKindInput
        sourcePath: string
        scope: SkillSource
        botId?: string
        fileOffset?: number
        fileLimit?: number
      }
      output: ImportInspection
    }
    /** Opens the OS folder picker on the host (Windows native dialog); `path` is '' on cancel. */
    'import.pickFolder': {
      input: { title?: string; defaultPath?: string }
      output: PickPathResult
    }
    /** Opens the OS file picker for a `.zip` archive; `path` is '' on cancel. */
    'import.pickZip': {
      input: { title?: string; defaultPath?: string }
      output: PickPathResult
    }
    /** Stores a pending proposal in plugin storage (nothing on disk changes until published). */
    'proposal.create': { input: CreateProposalInput; output: { id: string } }
    /** One bounded page of a proposal's full preview (file-level diffs + SKILL.md diff). */
    'proposal.preview': {
      input: { id: string; fileOffset?: number; fileLimit?: number }
      output: ProposalPreviewPage
    }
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
    /** One page of file-level + SKILL.md diff between two versions (or current). */
    'history.diff': { input: DiffRequest; output: DiffResponse }
    /** One page of version metadata (newest first). */
    'history.versions': {
      input: { id: string; offset?: number; limit?: number }
      output: VersionPage
    }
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
