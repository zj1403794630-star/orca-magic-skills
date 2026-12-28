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

export type SkillResource = {
  /** Path relative to the skill directory, with `/` separators. */
  path: string
  size: number
  hash: string
}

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
  updatedAt: number
  hash: string
  issues: RiskIssue[]
  /** Active disk content -> draft content. */
  diff: DiffResult
  /** The active SKILL.md still equals the draft's base (publishing will not overwrite a newer file). */
  baseMatchesActive: boolean
}

export type VersionSummary = {
  id: string
  at: number
  hash: string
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
  size: number
  mtimeMs: number
  resourceCount: number
  versionCount: number
  latestVersionId?: string
  latestVersionAt?: number
  changedSinceSnapshot: boolean
  /** Newest recorded version whose SKILL.md hash equals the active directory's content. */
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
  pendingDiff: DiffResult | null
  /** Resource manifest differs from the newest recorded version, when content matches. */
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
  diff: DiffResult
}
