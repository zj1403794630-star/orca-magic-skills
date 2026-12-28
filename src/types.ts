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

export type DraftInfo = {
  content: string
  note: string
  baseHash: string
  baseTreeHash: string
  updatedAt: number
  hash: string
  issues: RiskIssue[]
  /** Active SKILL.md content -> draft content. */
  diff: DiffResult
  /** File-level changes the draft would publish (SKILL.md is the only file a draft can edit). */
  fileChanges: FileChange[]
  /** The whole active skill directory still equals the draft's base tree (nothing changed outside the draft). */
  baseMatchesActive: boolean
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
  hash: string
  /** sha256 of the whole active skill directory tree (SKILL.md + all resource files). */
  treeHash: string
  size: number
  mtimeMs: number
  resourceCount: number
  versionCount: number
  latestVersionId?: string
  latestVersionAt?: number
  changedSinceSnapshot: boolean
  /** Newest recorded version whose whole-tree hash equals the active directory's tree. */
  activeVersionId?: string
  /** A draft exists in plugin storage and awaits publishing to the active directory. */
  hasDraft: boolean
  draftUpdatedAt?: number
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
  /** Unpublished draft stored in plugin storage (never applied to the active directory yet). */
  draft: DraftInfo | null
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
