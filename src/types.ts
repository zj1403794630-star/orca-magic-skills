// Domain types shared by the worker, the panel and the tests (plain JSON, no Orca imports).

export type SkillSource = 'global' | 'bot'

export type RootConfig = {
  botsDir: string
  globalSkillsDir: string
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
  binary?: boolean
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
  provenance?: Provenance
}

export type DiffLine = {
  type: 'same' | 'add' | 'del'
  text: string
  oldLine: number | null
  newLine: number | null
}

export type DiffResult = {
  identical: boolean
  adds: number
  dels: number
  unified: string
  truncated: boolean
  lines: DiffLine[]
}

export type SkillDetail = {
  summary: SkillSummary
  content: string
  resources: SkillResource[]
  versions: VersionSummary[]
  provenance?: Provenance
  /** Disk content differs from the newest recorded version. */
  pendingChange: boolean
  /** SKILL.md content diff against the newest snapshot, when SKILL.md changed. */
  pendingDiff: DiffResult | null
  /** File-level changes between the active directory tree and the newest snapshot. */
  pendingFileChanges: FileChange[]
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
  proposals: ProposalSummary[]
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
}

export type DiffResponse = {
  fromLabel: string
  toLabel: string
  fromHash: string
  toHash: string
  /** SKILL.md content diff. */
  diff: DiffResult
  /** File-level added/removed/modified entries across the whole skill directory. */
  fileChanges: FileChange[]
}

/** Whole-directory snapshot of a skill at one point in time. */
export type TreeSnapshot = {
  files: TreeFile[]
  treeHash: string
  /** File contents keyed by sha256 hash. */
  contents: Record<string, BlobData>
}

export type ProposalKind =
  | 'edit'
  | 'create'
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
  | { kind: 'share'; sourceId: string; targetBotId: string; mode: ShareMode; note?: string }
  | { kind: 'disable'; skillId: string; note?: string }
  | { kind: 'enable'; skillId: string; note?: string }
  | { kind: 'delete'; skillId: string; note?: string }
  | { kind: 'rollback'; skillId: string; versionId: string; note?: string }
  | { kind: 'restore'; trashId: string; note?: string }

export type ProposalPreview = {
  title: string
  description: string
  details: string[]
  issues: RiskIssue[]
  /** Error-level issues block publishing this proposal. */
  blocking: boolean
  fileChanges: FileChange[]
  /** SKILL.md content diff when meaningful. */
  diff: DiffResult | null
  /** Generated or source SKILL.md text shown for create/share proposals. */
  contentPreview?: string
  stale: boolean
  staleReason?: string
  valid: boolean
}

export type ProposalSummary = Proposal & { preview: ProposalPreview }
