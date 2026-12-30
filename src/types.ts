// Domain types shared by the worker, the panel and the tests (plain JSON, no Orca imports).

/** Diff-side sentinel: compare against an empty skill baseline (no files, empty SKILL.md). */
export const EMPTY_DIFF_REF = 'empty-baseline'

export type SkillSource = 'global' | 'bot'

export type RootConfig = {
  botsDir: string
  globalSkillsDir: string
  /** Directory on disk holding content-addressed snapshot blobs (default ~/.orca/skill-panel/blobs). */
  blobDir?: string
}

export type MigrationStatus = {
  needsMigration: boolean
  currentGlobalDir: string
  currentStorageHasData: boolean
  legacyStorage?: { path: string; keyCount: number; spKeyCount: number }
  legacyGlobalDir?: { path: string; skillCount: number }
  scriptHint: string
}

export type AutoPolicyCapture = {
  autoSessionIdleMinutes: number
  autoWriteDebounceMinutes: number
}

export type AutoPolicySettings = {
  defaults: AutoPolicyCapture
  configured: {
    autoSessionIdleMinutes: number | null
    autoWriteDebounceMinutes: number | null
  }
  effective: AutoPolicyCapture
  envOverrides: {
    autoSessionIdle: boolean
    autoWriteDebounce: boolean
  }
  effectiveSource: {
    autoSessionIdle: 'env' | 'config' | 'default'
    autoWriteDebounce: 'env' | 'config' | 'default'
  }
}

export type BotInfo = {
  id: string
  name: string
  agent?: string
  skillsDir: string
  hasSkillsDir: boolean
}

export type FileEncoding = 'utf8' | 'base64'

/** One file of a skill snapshot. `path` is relative to the skill directory with `/` separators. */
export type TreeFile = {
  path: string
  size: number
  hash: string
  /** How the content blob is stored (utf8 text or base64 bytes). */
  encoding?: FileEncoding
}

export type BlobData = {
  encoding: FileEncoding
  data: string
}

/** A skill file other than SKILL.md (scripts, references, assets, ...). */
export type SkillResource = TreeFile

export type Provenance = {
  fromSkillId: string
  fromLabel: string
  mode: 'copy' | 'symlink'
  at: number
  sourceHash: string
}

/** Source info recorded for a skill published through the import flow. */
export type ImportRecord = {
  sourceKind: ImportSourceKind
  sourcePath: string
  name: string
  description: string
  fileCount: number
  treeHash: string
  at: number
}

export type VersionOrigin =
  | 'baseline'
  | 'edit'
  | 'external'
  | 'auto-write'
  | 'session'
  | 'rollback'
  | 'backup'
  | 'create'
  | 'import'
  | 'manual'
  | 'publish'
  | 'disable'
  | 'enable'
  | 'delete'
  | 'restore'

/** How a disabled skill is stored on disk. */
export type DisabledLocation = 'disabled-dir' | 'legacy-file'

/** A draft of SKILL.md kept in the plugin's own storage until the person publishes it. */
export type StoredDraft = {
  content: string
  note: string
  /** Hash of the active SKILL.md content this draft was based on. */
  baseHash: string
  /** Tree hash of the whole active skill directory this draft was based on. */
  baseTreeHash: string
  updatedAt: number
}

export type RiskLevel = 'error' | 'warning'

export type RiskIssue = {
  level: RiskLevel
  code: string
  message: string
}


/** One file-level change between two directory snapshots. */
export type FileChange = {
  path: string
  type: 'added' | 'removed' | 'modified'
  oldHash?: string
  newHash?: string
  oldSize?: number
  newSize?: number
  /** Unified diff for added/removed/modified UTF-8 text files under the inline size cap. */
  diff?: DiffResult
  /** The inline diff was skipped (binary, too large, or page byte budget reached). */
  diffOmitted?: boolean
  binary?: boolean
}

export type FileChangeStats = {
  added: number
  modified: number
  removed: number
}

/** Summary of the checkpoint stored while an explicit edit session is open. */
export type SessionCheckpointSummary = {
  at: number
  treeHash: string
  /** sha256 of SKILL.md in the checkpoint. */
  hash: string
  size: number
  fileCount: number
  /** Hash of the manifest blob in the blob store (file list only, no contents). */
  filesHash: string
}

/** Session state exposed in `skills.refresh` / `skills.detail` summaries. */
export type SkillSessionSummary = {
  /** True while the `.skill-edit.json` marker exists on disk: the skill is being edited. */
  active: boolean
  /** True when the plugin opened this session automatically from an observed agent write tool. */
  auto?: boolean
  /** Marker file name (always `.skill-edit.json`). */
  markerFile: string
  author?: string
  note?: string
  /** When the marker was first seen (or its mtime). */
  startedAt: number
  /** Last refresh time that observed the open session. */
  updatedAt: number
  checkpoint?: SessionCheckpointSummary
}

export type VersionSummary = {
  id: string
  at: number
  /** sha256 of the SKILL.md content in this version. */
  hash: string
  /** sha256 of the whole skill directory tree in this version. */
  treeHash: string
  size: number
  origin: VersionOrigin
  note: string
  fileCount: number
}

export type SkillSummary = {
  id: string
  name: string
  dirName: string
  description: string
  source: SkillSource
  botId?: string
  botName?: string
  dirPath: string
  filePath: string
  realDirPath: string
  isSymlink: boolean
  symlinkTarget?: string
  fileIsSymlink: boolean
  enabled: boolean
  /** Set when the skill is disabled: moved to skills-disabled, or legacy SKILL.md.disabled. */
  disabledLocation?: DisabledLocation
  hash: string
  /** sha256 of the whole skill directory tree (SKILL.md + all resource files). */
  treeHash: string
  size: number
  mtimeMs: number
  resourceCount: number
  versionCount: number
  latestVersionId?: string
  latestVersionAt?: number
  changedSinceSnapshot: boolean
  /** Newest recorded version whose whole-tree hash equals the skill directory's tree. */
  activeVersionId?: string
  /** Number of pending proposals (drafts) that target this skill. */
  pendingProposalCount: number
  /** 1-based index of the active version in chronological order, when matched. */
  activeVersionNumber?: number
  provenance?: Provenance
  importSource?: ImportRecord
  /** Present while an explicit edit session (`.skill-edit.json` marker) is open. */
  session?: SkillSessionSummary
}

export type DiffResult = {
  identical: boolean
  adds: number
  dels: number
  unified: string
  truncated: boolean
}

/** One rendered row of a unified diff (hunk header, context, added, removed, or meta note). */
export type UnifiedDiffRow = {
  kind: 'hunk' | 'context' | 'add' | 'del' | 'meta'
  marker: '+' | '-' | ' ' | ''
  oldLine: number | null
  newLine: number | null
  text: string
}

/** Slim skill detail returned by `skills.detail`; content/versions/diffs are lazy requests. */
export type SkillDetail = {
  summary: SkillSummary
  /** Convenience copy of `summary.session` while an explicit edit session is open. */
  session?: SkillSessionSummary
  /** First page of the skill's resource files (see `skills.files` for more). */
  resources: SkillResource[]
  resourceTotal: number
  hasMoreResources: boolean
  provenance?: Provenance
  /** The skill directory tree differs from the newest recorded version. */
  pendingChange: boolean
  /** Number of files changed between the current tree and the newest snapshot. */
  pendingFileCount: number
  /** Only resource files differ from the newest recorded version (SKILL.md unchanged). */
  pendingResourcesChanged: boolean
  /** Bounded SKILL.md preview shown before the full content is lazily loaded (edit/source view). */
  skillPreview?: string
  skillPreviewTruncated?: boolean
}

export type ShareMode = 'copy' | 'symlink'

export type SharingMember = {
  skillId: string
  name: string
  source: SkillSource
  botId?: string
  botName?: string
  dirPath: string
  realDirPath: string
  isSymlink: boolean
  enabled: boolean
  hash: string
  mtimeMs: number
  provenance?: Provenance
  /** Another member of the group resolving to the same real directory (symlink or duplicate path). */
  samePathAs?: string
}

export type SharingGroup = {
  name: string
  normalizedName: string
  status: 'identical' | 'drifted'
  hasGlobal: boolean
  hasSymlink: boolean
  botCount: number
  members: SharingMember[]
}

export type RelationType = 'mention' | 'shared-resource' | 'co-located' | 'shared-name'

export type MentionLine = { line: number; text: string }

export type Relation =
  | {
      a: string
      b: string
      type: 'mention'
      mentions: { from: string; to: string; token: string; lines: MentionLine[] }[]
    }
  | {
      a: string
      b: string
      type: 'shared-resource'
      matches: { hash: string; size: number; aPath: string; bPath: string }[]
    }
  | { a: string; b: string; type: 'co-located'; bots: { botId: string; botName?: string }[] }
  | {
      a: string
      b: string
      type: 'shared-name'
      name: string
      identical: boolean
      symlink: boolean
      aHash: string
      bHash: string
    }

export type TrashEntry = {
  trashId: string
  skillId: string
  name: string
  originalPath: string
  trashPath: string
  at: number
}

export type RefreshResult = {
  skills: SkillSummary[]
  bots: BotInfo[]
  proposals: ProposalListItem[]
  sharing: SharingGroup[]
  relations: Relation[]
  trash: TrashEntry[]
  warnings: string[]
  scannedAt: number
  roots: RootConfig
  baselineCreated: number
  /** Number of skills whose open edit session ended and recorded a version in this refresh. */
  sessionRecorded: number
  /** Number of skills currently being edited (marker present, session open). */
  sessionsActive: number
  /** Number of auto-opened sessions idle-closed and recorded as one session version in this refresh. */
  autoSessionRecorded: number
  /** Number of undeclared direct-write versions auto-recorded in this refresh. */
  autoRecorded: number
  /** Number of consecutive undeclared direct writes merged into an existing auto-recorded version. */
  autoMerged: number
  /** Deprecated: kept for compatibility (always 0). */
  externalRecorded: number
}

/** Paged view of the open session's checkpoint (metadata + file manifest + SKILL.md preview). */
export type CheckpointPage = {
  id: string
  checkpoint: SessionCheckpointSummary
  files: TreeFile[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
  skillPreview?: string
  skillPreviewTruncated?: boolean
}

export type DiffRequest = {
  id: string
  /** Version id, `EMPTY_DIFF_REF` for the empty baseline, or `current` for the live disk content. */
  from: string
  /** Version id, `EMPTY_DIFF_REF` for the empty baseline, or `current` for the live disk content. */
  to: string
  /** Page of file-level changes to return (default 0). */
  fileOffset?: number
  /** Maximum file changes per page (default 15, max 40). */
  fileLimit?: number
}

export type DiffResponse = {
  fromLabel: string
  toLabel: string
  fromHash: string
  toHash: string
  /** SKILL.md content diff (unified output capped; `lines` is never sent). */
  diff: DiffResult
  /** Page of file-level added/removed/modified entries. */
  fileChanges: FileChange[]
  fileStats: FileChangeStats
  fileTotal: number
  fileOffset: number
  fileLimit: number
  hasMoreFiles: boolean
}

/** Page of version metadata returned by `history.versions` (newest first). */
export type VersionPage = {
  id: string
  versions: VersionSummary[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
}

/** Page of a skill directory manifest returned by `skills.files`. */
export type ResourcePage = {
  id: string
  files: SkillResource[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
}

/** One page of a file's content returned by `skills.fileContent`. */
export type FileContentChunk = {
  id: string
  path: string
  encoding: FileEncoding
  offset: number
  limit: number
  totalLength: number
  content: string
  hasMore: boolean
}

/** Paged file-level diff of the live directory against the newest snapshot. */
export type PendingDiffPage = {
  id: string
  pendingChange: boolean
  pendingResourcesChanged: boolean
  diff: DiffResult | null
  fileChanges: FileChange[]
  fileStats: FileChangeStats
  fileTotal: number
  fileOffset: number
  fileLimit: number
  hasMoreFiles: boolean
}

/** Whole-directory snapshot of a skill at one point in time. */
export type TreeSnapshot = {
  files: TreeFile[]
  treeHash: string
  /** File contents keyed by sha256 hash. */
  contents: Record<string, BlobData>
}

export type ImportSourceKind = 'dir' | 'zip'

/** Explicit source kind, or `auto` (default) to detect by path (directory vs `.zip` file). */
export type ImportSourceKindInput = ImportSourceKind | 'auto'

/** Result of a native path picker; `path` is empty when the person cancels. */
export type PickPathResult = {
  path: string
}

export type ProposalKind =
  | 'edit'
  | 'create'
  | 'import'
  | 'share'
  | 'disable'
  | 'enable'
  | 'delete'
  | 'rollback'
  | 'restore'
  | 'session-commit'
  | 'session-abandon'
  | 'checkpoint-restore'

type ProposalBase = {
  id: string
  createdAt: number
  note: string
}

/**
 * A pending change proposal kept in plugin storage until the person publishes it. Every write
 * to a skill directory goes through one of these kinds.
 */
export type Proposal =
  | (ProposalBase & {
      kind: 'edit'
      skillId: string
      baseHash: string
      baseTreeHash: string
      content: string
    })
  | (ProposalBase & {
      kind: 'create'
      scope: SkillSource
      botId?: string
      dirName: string
      name?: string
      description?: string
      content?: string
    })
  | (ProposalBase & {
      kind: 'import'
      sourceKind: ImportSourceKind
      sourcePath: string
      scope: SkillSource
      botId?: string
      dirName: string
      name: string
      description: string
      filesHash: string
      skillHash: string
      treeHash: string
      fileCount: number
      resourceCount: number
      binaryCount: number
      totalBytes: number
      issues: RiskIssue[]
    })
  | (ProposalBase & {
      kind: 'share'
      sourceId: string
      targetBotId: string
      mode: ShareMode
    })
  | (ProposalBase & { kind: 'disable'; skillId: string })
  | (ProposalBase & { kind: 'enable'; skillId: string })
  | (ProposalBase & { kind: 'delete'; skillId: string })
  | (ProposalBase & { kind: 'rollback'; skillId: string; versionId: string })
  | (ProposalBase & { kind: 'restore'; trashId: string; skillId: string })
  | (ProposalBase & { kind: 'session-commit'; skillId: string })
  | (ProposalBase & { kind: 'session-abandon'; skillId: string })
  | (ProposalBase & {
      kind: 'checkpoint-restore'
      skillId: string
      /** Checkpoint captured when the proposal was created (immutable even if the session refreshes). */
      checkpoint: SessionCheckpointSummary
    })

export type CreateProposalInput =
  | {
      kind: 'edit'
      skillId: string
      baseHash: string
      baseTreeHash: string
      content: string
      note?: string
    }
  | {
      kind: 'create'
      scope: SkillSource
      botId?: string
      dirName: string
      name?: string
      description?: string
      content?: string
      note?: string
    }
  | {
      kind: 'import'
      sourceKind?: ImportSourceKindInput
      sourcePath: string
      scope: SkillSource
      botId?: string
      note?: string
    }
  | { kind: 'share'; sourceId: string; targetBotId: string; mode: ShareMode; note?: string }
  | { kind: 'disable'; skillId: string; note?: string }
  | { kind: 'enable'; skillId: string; note?: string }
  | { kind: 'delete'; skillId: string; note?: string }
  | { kind: 'rollback'; skillId: string; versionId: string; note?: string }
  | { kind: 'restore'; trashId: string; note?: string }
  | { kind: 'session-commit'; skillId: string; note?: string }
  | { kind: 'session-abandon'; skillId: string; note?: string }
  | { kind: 'checkpoint-restore'; skillId: string; note?: string }

export type DirectOperationKind =
  | 'edit'
  | 'create'
  | 'import'
  | 'share'
  | 'rollback'
  | 'restore'
  | 'session-commit'
  | 'session-abandon'
  | 'checkpoint-restore'

/** Input for operations that are confirmed in a modal and executed directly (no stored proposal). */
export type DirectOperationInput = Extract<CreateProposalInput, { kind: DirectOperationKind }>

export type OperationExecuteResult = {
  id: string
  kind: ProposalKind
  versionId?: string
  backupVersionId?: string
  message: string
}

export type ProposalPreviewSummary = {
  title: string
  description: string
  details: string[]
  issues: RiskIssue[]
  blocking: boolean
  stale: boolean
  staleReason?: string
  valid: boolean
  fileStats: FileChangeStats
  hasFileChanges: boolean
  hasContentPreview: boolean
}

/** Lightweight row returned in `skills.refresh`; heavy previews are loaded lazily. */
export type ProposalListItem = Proposal & { preview: ProposalPreviewSummary }

/** One file in an import source preview. */
export type ImportFileSummary = {
  path: string
  size: number
  hash: string
  encoding: FileEncoding
  binary: boolean
}

/** Result of `import.inspect`: validates and previews a local dir / zip before creating a proposal. */
export type ImportInspection = {
  sourceKind: ImportSourceKind
  sourcePath: string
  scope: SkillSource
  botId?: string
  valid: boolean
  /** Source-level rejection messages (invalid SKILL.md, traversal, limits, ...). */
  errors: string[]
  /** Target conflict (existing dir or same-named skill) — import is refused, never overwrites. */
  conflictReason?: string
  name: string
  description: string
  dirName: string
  targetPath: string
  fileCount: number
  totalBytes: number
  resourceCount: number
  binaryCount: number
  issues: RiskIssue[]
  blocking: boolean
  files: ImportFileSummary[]
  fileOffset: number
  fileLimit: number
  fileTotal: number
  hasMoreFiles: boolean
  contentPreview?: string
  contentPreviewTruncated?: boolean
}

/** Paged proposal preview returned by `proposal.preview`. */
export type ProposalPreviewPage = ProposalPreviewSummary & {
  id: string
  fileChanges: FileChange[]
  fileOffset: number
  fileLimit: number
  fileTotal: number
  hasMoreFiles: boolean
  /** SKILL.md content diff (capped), when applicable. */
  skillDiff: DiffResult | null
  contentPreview?: string
  contentPreviewTruncated?: boolean
}
