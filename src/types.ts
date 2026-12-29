// Domain types shared by the worker, the panel and the tests (plain JSON, no Orca imports).

export type SkillSource = 'global' | 'bot'

export type RootConfig = {
  botsDir: string
  globalSkillsDir: string
  /** Directory on disk holding content-addressed snapshot blobs (default ~/.orca/skill-panel/blobs). */
  blobDir?: string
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
  /** Unified diff for modified UTF-8 text files under the inline size cap. */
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
}

export type DiffResult = {
  identical: boolean
  adds: number
  dels: number
  unified: string
  truncated: boolean
}

/** Slim skill detail returned by `skills.detail`; content/versions/diffs are lazy requests. */
export type SkillDetail = {
  summary: SkillSummary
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
  externalRecorded: number
}

export type DiffRequest = {
  id: string
  /** Version id, or `current` for the live disk content. */
  from: string
  /** Version id, or `current` for the live disk content. */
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
