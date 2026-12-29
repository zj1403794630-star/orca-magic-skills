// The plugin's own worker. Orca starts it on the panel's first plugin.request and transpiles
// this file when it loads: no build step. It runs in a Node.js process on the Orca host with the
// user's file permissions, so it can read and write the skill directories directly; every write
// to a skill directory happens only when the person publishes a pending proposal.
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { storeBlobsForFiles } from './core/blobs'
import { fileBlobStore } from './core/blobStore'
import {
  buildFileChangePage,
  buildSkillDiff,
  readSkillText,
  type FileChangePageResult
} from './core/diffPage'
import { errorMessage, SkillPanelError } from './core/errors'
import { pickPathDialog, type FileDialogDeps } from './core/fileDialog'
import {
  loadTrash,
  readImportRecord,
  readProvenance,
  recordSkillVersion,
  snapshotOf
} from './core/fsops'
import { inspectImportSource } from './core/importing'
import {
  annotateVersion,
  findActiveVersionId,
  loadStoredVersions,
  syncHistory,
  toPublicVersion,
  toPublicVersions,
  type StoredVersion
} from './core/history'
import {
  clampInt,
  DETAIL_RESOURCE_LIMIT,
  DIFFERENCE_BYTE_BUDGET,
  DIFF_PAGE_DEFAULT,
  DIFF_PAGE_MAX,
  FILES_PAGE_DEFAULT,
  FILES_PAGE_MAX,
  MAX_SKILL_CONTENT_CHARS,
  SKILL_CONTENT_PAGE_DEFAULT,
  SKILL_CONTENT_PAGE_MAX,
  VERSIONS_PAGE_DEFAULT,
  VERSIONS_PAGE_MAX
} from './core/limits'
import {
  buildProposalSummaries,
  createProposal,
  discardProposal,
  getProposalPreviewPage,
  loadProposals,
  proposalSkillCounts,
  publishProposal
} from './core/proposals'
import { deriveRelations } from './core/relations'
import {
  defaultBlobDir,
  defaultRoots,
  parseRoots,
  scanSkills,
  type ScannedSkill
} from './core/scanner'
import { buildSharingGroups } from './core/sharing'
import { createStoreLike } from './core/store'
import { shortHash } from './core/text'
import { diffTreeFiles } from './core/tree'
import type {
  CreateProposalInput,
  DiffResult,
  FileContentChunk,
  PendingDiffPage,
  Provenance,
  RefreshResult,
  ResourcePage,
  RootConfig,
  SkillDetail,
  SkillSummary,
  TreeFile,
  VersionPage
} from './types'

/** Storage key a check scenario or test can seed to point the worker at fixture directories. */
export const ROOTS_STORAGE_KEY = 'sp.config'

/** Test-only seam: lets tests mock the PowerShell spawn used by the native path pickers. */
let fileDialogDeps: FileDialogDeps = {}

export function setFileDialogDepsForTests(deps: FileDialogDeps | null): void {
  fileDialogDeps = deps ?? {}
}

function pickDialogInput(input: unknown): { title?: string; defaultPath?: string } {
  if (typeof input !== 'object' || input === null) return {}
  const record = input as Record<string, unknown>
  return {
    ...(typeof record.title === 'string' ? { title: record.title } : {}),
    ...(typeof record.defaultPath === 'string' ? { defaultPath: record.defaultPath } : {})
  }
}

/** Drops `undefined` fields so answers are plain JSON in every runtime (mock host validates it). */
function toPlainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

async function guard<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return toPlainJson(await fn())
  } catch (error) {
    if (error instanceof SkillPanelError) throw error
    throw new SkillPanelError('action_failed', errorMessage(error))
  }
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') {
    throw new SkillPanelError('invalid_params', `缺少参数 ${field}。`)
  }
  return value
}

function emptyFileStats(): FileChangePageResult['fileStats'] {
  return { added: 0, modified: 0, removed: 0 }
}

function proposalTargetId(proposal: { kind: string; skillId?: string; sourceId?: string }): string | null {
  if (proposal.kind === 'share') return proposal.sourceId ?? null
  return proposal.skillId ?? null
}

function toSummary(
  skill: ScannedSkill,
  versions: StoredVersion[],
  provenance: Provenance | undefined,
  pendingProposalCount: number,
  importSource?: SkillSummary['importSource']
): SkillSummary {
  const latest = versions[versions.length - 1]
  const activeVersionId = findActiveVersionId(versions, skill.treeHash)
  const activeIndex = activeVersionId
    ? versions.findIndex((version) => version.id === activeVersionId)
    : -1
  return {
    id: skill.id,
    name: skill.name,
    dirName: skill.dirName,
    description: skill.description,
    source: skill.source,
    botId: skill.botId,
    botName: skill.botName,
    dirPath: skill.dirPath,
    filePath: skill.filePath,
    realDirPath: skill.realDirPath,
    isSymlink: skill.isSymlink,
    symlinkTarget: skill.symlinkTarget,
    fileIsSymlink: skill.fileIsSymlink,
    enabled: skill.enabled,
    disabledLocation: skill.disabledLocation,
    hash: skill.hash,
    treeHash: skill.treeHash,
    size: skill.size,
    mtimeMs: skill.mtimeMs,
    resourceCount: skill.resources.length,
    versionCount: versions.length,
    latestVersionId: latest?.id,
    latestVersionAt: latest?.at,
    changedSinceSnapshot: latest ? latest.treeHash !== skill.treeHash : true,
    activeVersionId: activeVersionId ?? undefined,
    activeVersionNumber: activeIndex >= 0 ? activeIndex + 1 : undefined,
    pendingProposalCount,
    provenance,
    importSource
  }
}

type Store = ReturnType<typeof createStoreLike>

async function buildRefresh(
  config: RootConfig,
  store: Store,
  now: number
): Promise<RefreshResult> {
  const scan = scanSkills(config)
  let baselineCreated = 0
  let externalRecorded = 0
  for (const skill of scan.skills) {
    const synced = await syncHistory(store, skill.id, {
      files: skill.files,
      treeHash: skill.treeHash,
      contents: skill.contents,
      at: now
    })
    if (synced.kind === 'baseline') baselineCreated++
    if (synced.kind === 'external') externalRecorded++
  }

  const rawProposals = await loadProposals(store)
  const proposals = await buildProposalSummaries(config, store, rawProposals, scan)
  const pendingCounts = proposalSkillCounts(proposals)

  const skills: SkillSummary[] = []
  for (const skill of scan.skills) {
    const versions = await loadStoredVersions(store, skill.id)
    const provenance = await readProvenance(store, skill.id)
    const importSource = await readImportRecord(store, skill.id)
    skills.push(
      toSummary(skill, versions, provenance, pendingCounts.get(skill.id) ?? 0, importSource)
    )
  }

  return {
    skills,
    bots: scan.bots,
    proposals,
    sharing: buildSharingGroups(skills),
    relations: deriveRelations(scan.skills),
    trash: await loadTrash(store),
    warnings: scan.warnings,
    scannedAt: now,
    roots: config,
    baselineCreated,
    externalRecorded
  }
}

async function buildDetail(config: RootConfig, store: Store, id: string): Promise<SkillDetail> {
  const scan = scanSkills(config)
  const skill = scan.skills.find((item) => item.id === id)
  if (!skill) {
    throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除，请刷新）。`)
  }
  const versions = await loadStoredVersions(store, skill.id)
  const provenance = await readProvenance(store, skill.id)
  const importSource = await readImportRecord(store, skill.id)
  const rawProposals = await loadProposals(store)
  const pendingProposalCount = rawProposals.filter(
    (proposal) => proposalTargetId(proposal) === skill.id
  ).length
  const latest = versions[versions.length - 1]
  const pendingChange = Boolean(latest && latest.treeHash !== skill.treeHash)
  let pendingFileCount = 0
  if (pendingChange && latest) {
    const delta = diffTreeFiles(latest.files, skill.files)
    pendingFileCount = delta.added.length + delta.modified.length + delta.removed.length
  }
  const pendingResourcesChanged = Boolean(latest && latest.hash === skill.hash && pendingChange)
  const resources = skill.resources.slice(0, DETAIL_RESOURCE_LIMIT)
  return {
    summary: toSummary(skill, versions, provenance, pendingProposalCount, importSource),
    resources,
    resourceTotal: skill.resources.length,
    hasMoreResources: skill.resources.length > resources.length,
    provenance,
    pendingChange,
    pendingFileCount,
    pendingResourcesChanged
  }
}

function versionLabel(versions: StoredVersion[], index: number): string {
  return `v${index + 1}`
}

type DiffSide = {
  label: string
  hash: string
  files: TreeFile[]
  skillText: () => Promise<string>
}

async function resolveDiffSide(
  config: RootConfig,
  store: Store,
  skill: ScannedSkill,
  versions: StoredVersion[],
  ref: string
): Promise<DiffSide> {
  void config
  if (ref === 'current') {
    return {
      label: '当前磁盘内容',
      hash: skill.hash,
      files: skill.files,
      skillText: async () => skill.content
    }
  }
  const index = versions.findIndex((version) => version.id === ref)
  if (index === -1) throw new SkillPanelError('not_found', `找不到版本：${ref}`)
  const version = versions[index]
  return {
    label: `${versionLabel(versions, index)}（${shortHash(version.hash, 8)}）`,
    hash: version.hash,
    files: version.files,
    skillText: async () => (await readSkillText(store.blobs, version.files)).text ?? ''
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  let blobDir: string | null = null
  const blobs = fileBlobStore(() => blobDir ?? defaultBlobDir())
  const store = createStoreLike(orca.storage, blobs)
  let cachedConfig: RootConfig | null = null
  let legacyCleanup: Promise<void> | null = null

  async function config(): Promise<RootConfig> {
    if (cachedConfig) return cachedConfig
    const stored = await orca.storage.get(ROOTS_STORAGE_KEY)
    const parsed = parseRoots(stored)
    cachedConfig = parsed ?? defaultRoots()
    blobDir = cachedConfig.blobDir ?? defaultBlobDir()
    return cachedConfig
  }

  /** Older versions kept blobs in orca.storage (`sp.blob.*`, 256 KiB per-value limit); clean them up. */
  function cleanupLegacyStorageBlobs(): void {
    if (legacyCleanup) return
    legacyCleanup = (async () => {
      try {
        const storageKeys = await orca.storage.keys()
        for (const key of storageKeys) {
          if (key.startsWith('sp.blob.')) {
            await orca.storage.delete(key).catch(() => undefined)
          }
        }
      } catch {
        // Best effort only; stale keys do not affect the new blob store.
      }
    })()
  }

  function changed(reason: string): void {
    orca.panels.post('skills.changed', { reason })
  }

  orca.panels.handle('skills.refresh', async () =>
    guard(async () => {
      cleanupLegacyStorageBlobs()
      return buildRefresh(await config(), store, Date.now())
    })
  )

  orca.panels.handle('skills.detail', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      return buildDetail(await config(), store, id)
    })
  )

  orca.panels.handle('skills.files', async (input) =>
    guard(async (): Promise<ResourcePage> => {
      const id = requireString(input?.id, 'id')
      const cfg = await config()
      const skill = scanSkills(cfg).skills.find((item) => item.id === id)
      if (!skill) throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除）。`)
      const total = skill.resources.length
      const offset = clampInt(input?.offset, 0, total, 0)
      const limit = clampInt(input?.limit, 1, FILES_PAGE_MAX, FILES_PAGE_DEFAULT)
      const files = skill.resources.slice(offset, offset + limit)
      return {
        id,
        files,
        total,
        offset,
        limit,
        hasMore: offset + files.length < total
      }
    })
  )

  orca.panels.handle('skills.fileContent', async (input) =>
    guard(async (): Promise<FileContentChunk> => {
      const id = requireString(input?.id, 'id')
      const filePath = requireString(input?.path, 'path')
      const cfg = await config()
      const skill = scanSkills(cfg).skills.find((item) => item.id === id)
      if (!skill) throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除）。`)
      const file = skill.files.find((item) => item.path === filePath)
      if (!file) {
        throw new SkillPanelError('not_found', `技能目录中找不到文件：${filePath}`)
      }
      let encoding: 'utf8' | 'base64'
      let text: string
      if (filePath === 'SKILL.md') {
        encoding = 'utf8'
        text = skill.content
      } else {
        const blob = await store.blobs.get(file.hash)
        if (!blob) {
          throw new SkillPanelError(
            'not_found',
            `缺少文件内容快照（${filePath}，sha256 ${file.hash.slice(0, 8)}）。`
          )
        }
        encoding = blob.encoding
        text = blob.data
      }
      const totalLength = text.length
      const offset = clampInt(input?.offset, 0, Math.min(totalLength, MAX_SKILL_CONTENT_CHARS), 0)
      const limit = clampInt(
        input?.limit,
        1,
        SKILL_CONTENT_PAGE_MAX,
        SKILL_CONTENT_PAGE_DEFAULT
      )
      const end = Math.min(totalLength, offset + limit, MAX_SKILL_CONTENT_CHARS)
      const content = text.slice(offset, end)
      return {
        id,
        path: filePath,
        encoding,
        offset,
        limit,
        totalLength,
        content,
        hasMore: end < totalLength
      }
    })
  )

  orca.panels.handle('skills.pendingDiff', async (input) =>
    guard(async (): Promise<PendingDiffPage> => {
      const id = requireString(input?.id, 'id')
      const cfg = await config()
      const skill = scanSkills(cfg).skills.find((item) => item.id === id)
      if (!skill) throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除）。`)
      const versions = await loadStoredVersions(store, skill.id)
      const latest = versions[versions.length - 1]
      const limit = clampInt(input?.fileLimit, 1, DIFF_PAGE_MAX, DIFF_PAGE_DEFAULT)
      const offset = clampInt(input?.fileOffset, 0, Number.MAX_SAFE_INTEGER, 0)
      if (!latest) {
        return {
          id,
          pendingChange: true,
          pendingResourcesChanged: false,
          diff: null,
          fileChanges: [],
          fileStats: emptyFileStats(),
          fileTotal: 0,
          fileOffset: 0,
          fileLimit: limit,
          hasMoreFiles: false
        }
      }
      const pendingChange = latest.treeHash !== skill.treeHash
      const pendingResourcesChanged = Boolean(latest.hash === skill.hash && pendingChange)
      if (!pendingChange) {
        return {
          id,
          pendingChange: false,
          pendingResourcesChanged: false,
          diff: null,
          fileChanges: [],
          fileStats: emptyFileStats(),
          fileTotal: 0,
          fileOffset: 0,
          fileLimit: limit,
          hasMoreFiles: false
        }
      }
      await storeBlobsForFiles(store.blobs, skill.files, skill.contents)
      const page = await buildFileChangePage({
        fromFiles: latest.files,
        toFiles: skill.files,
        blobs: store.blobs,
        offset,
        limit,
        omitSkillDiff: true,
        byteBudget: DIFFERENCE_BYTE_BUDGET
      })
      const oldText = (await readSkillText(store.blobs, latest.files)).text ?? ''
      const skillDiff = buildSkillDiff(oldText, skill.content)
      return {
        id,
        pendingChange: true,
        pendingResourcesChanged,
        diff: skillDiff.identical ? null : skillDiff,
        fileChanges: page.fileChanges,
        fileStats: page.fileStats,
        fileTotal: page.fileTotal,
        fileOffset: page.fileOffset,
        fileLimit: page.fileLimit,
        hasMoreFiles: page.hasMoreFiles
      }
    })
  )

  orca.panels.handle('import.inspect', async (input) =>
    guard(async () => inspectImportSource(await config(), input ?? {}))
  )

  orca.panels.handle('import.pickFolder', async (input) =>
    guard(async () => {
      const options = pickDialogInput(input)
      return pickPathDialog(
        { kind: 'folder', title: options.title ?? '选择技能文件夹', defaultPath: options.defaultPath },
        fileDialogDeps
      )
    })
  )

  orca.panels.handle('import.pickZip', async (input) =>
    guard(async () => {
      const options = pickDialogInput(input)
      return pickPathDialog(
        { kind: 'zip', title: options.title ?? '选择 ZIP 压缩包', defaultPath: options.defaultPath },
        fileDialogDeps
      )
    })
  )

  orca.panels.handle('proposal.create', async (input) =>
    guard(async () => {
      if (typeof input !== 'object' || input === null) {
        throw new SkillPanelError('invalid_params', '缺少提案参数。')
      }
      const proposal = await createProposal(
        await config(),
        store,
        input as CreateProposalInput,
        Date.now()
      )
      changed('proposal-create')
      return { id: proposal.id }
    })
  )

  orca.panels.handle('proposal.preview', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      return getProposalPreviewPage(await config(), store, id, input?.fileOffset, input?.fileLimit)
    })
  )

  orca.panels.handle('proposal.discard', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      await discardProposal(store, id)
      changed('proposal-discard')
      return { id }
    })
  )

  orca.panels.handle('proposal.publish', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const note = typeof input?.note === 'string' ? input.note : undefined
      const result = await publishProposal(await config(), store, { id, note }, Date.now())
      changed('proposal-publish')
      return {
        id: result.proposal.id,
        kind: result.proposal.kind,
        versionId: result.versionId,
        backupVersionId: result.backupVersionId,
        message: result.message
      }
    })
  )

  orca.panels.handle('history.diff', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const from = requireString(input?.from, 'from')
      const to = requireString(input?.to, 'to')
      const cfg = await config()
      const skill = scanSkills(cfg).skills.find((item) => item.id === id)
      if (!skill) throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除）。`)
      const versions = await loadStoredVersions(store, skill.id)
      const limit = clampInt(input?.fileLimit, 1, DIFF_PAGE_MAX, DIFF_PAGE_DEFAULT)
      const offset = clampInt(input?.fileOffset, 0, Number.MAX_SAFE_INTEGER, 0)
      await storeBlobsForFiles(store.blobs, skill.files, skill.contents)
      const fromSide = await resolveDiffSide(cfg, store, skill, versions, from)
      const toSide = await resolveDiffSide(cfg, store, skill, versions, to)
      const page = await buildFileChangePage({
        fromFiles: fromSide.files,
        toFiles: toSide.files,
        blobs: store.blobs,
        offset,
        limit,
        omitSkillDiff: true,
        byteBudget: DIFFERENCE_BYTE_BUDGET
      })
      const skillDiff: DiffResult = buildSkillDiff(
        await fromSide.skillText(),
        await toSide.skillText()
      )
      return {
        fromLabel: fromSide.label,
        toLabel: toSide.label,
        fromHash: fromSide.hash,
        toHash: toSide.hash,
        diff: skillDiff,
        fileChanges: page.fileChanges,
        fileStats: page.fileStats,
        fileTotal: page.fileTotal,
        fileOffset: page.fileOffset,
        fileLimit: page.fileLimit,
        hasMoreFiles: page.hasMoreFiles
      }
    })
  )

  orca.panels.handle('history.versions', async (input) =>
    guard(async (): Promise<VersionPage> => {
      const id = requireString(input?.id, 'id')
      const cfg = await config()
      const skill = scanSkills(cfg).skills.find((item) => item.id === id)
      if (!skill) throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除）。`)
      const versions = await loadStoredVersions(store, skill.id)
      const total = versions.length
      const offset = clampInt(input?.offset, 0, total, 0)
      const limit = clampInt(input?.limit, 1, VERSIONS_PAGE_MAX, VERSIONS_PAGE_DEFAULT)
      const page: ReturnType<typeof toPublicVersions> = []
      for (let i = offset; i < Math.min(offset + limit, total); i++) {
        page.push(toPublicVersion(versions[total - 1 - i]))
      }
      return {
        id,
        versions: page,
        total,
        offset,
        limit,
        hasMore: offset + page.length < total
      }
    })
  )

  orca.panels.handle('history.annotate', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const versionId = requireString(input?.versionId, 'versionId')
      if (typeof input?.note !== 'string') throw new SkillPanelError('invalid_params', '缺少参数 note。')
      const updated = await annotateVersion(store, id, versionId, input.note)
      changed('annotate')
      return { version: toPublicVersion(updated) }
    })
  )

  orca.panels.handle('history.recordCurrent', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const note = typeof input?.note === 'string' ? input.note : ''
      const cfg = await config()
      const version = await recordSkillVersion(cfg, store, id, note, Date.now())
      changed('record')
      return { version: toPublicVersion(version) }
    })
  )
}
