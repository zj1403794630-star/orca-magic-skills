// The plugin's own worker. Orca starts it on the panel's first plugin.request and transpiles
// this file when it loads: no build step. It runs in a Node.js process on the Orca host with the
// user's file permissions, so it can read and write the skill directories directly. Proposal
// operations only touch the disk on publish; enable/disable and delete call fsops directly
// (delete is confirmation-gated in the panel), with the same validation, snapshot and version
// bookkeeping.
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
  deleteSkill,
  disableSkill,
  enableSkill,
  loadTrash,
  readImportRecord,
  readProvenance,
  recordSkillVersion,
  snapshotOf
} from './core/fsops'
import {
  autoSessionAuthor,
  extractWritePaths,
  resolveWatchedSkill,
  type WatchedSkillTarget
} from './core/hookWatcher'
import { inspectImportSource } from './core/importing'
import { detectLegacyMigration } from './core/migration'
import {
  annotateVersion,
  findActiveVersionId,
  loadStoredVersions,
  migrateLegacyVersionKeys,
  syncHistory,
  toPublicVersion,
  toPublicVersions,
  type StoredVersion
} from './core/history'
import {
  autoPolicySettings,
  autoSessionIdleMinutes,
  autoSessionIdleMs,
  clampInt,
  configuredAutoPolicy,
  DETAIL_RESOURCE_LIMIT,
  DETAIL_SKILL_PREVIEW_CAP,
  DIFFERENCE_BYTE_BUDGET,
  DIFF_PAGE_DEFAULT,
  DIFF_PAGE_MAX,
  FILES_PAGE_DEFAULT,
  FILES_PAGE_MAX,
  MAX_SKILL_CONTENT_CHARS,
  PREVIEW_CONTENT_CAP,
  setConfiguredAutoPolicy,
  SKILL_CONTENT_PAGE_DEFAULT,
  SKILL_CONTENT_PAGE_MAX,
  truncateString,
  validateAutoPolicyMinutes,
  VERSIONS_PAGE_DEFAULT,
  VERSIONS_PAGE_MAX
} from './core/limits'
import {
  buildProposalSummaries,
  createProposal,
  discardProposal,
  executePreparedOperation,
  getPreparedOperationPreviewPage,
  getProposalPreviewPage,
  isDirectOperationKind,
  loadProposals,
  prepareDirectOperation,
  proposalSkillCounts,
  publishProposal,
  validatePreparedOperation
} from './core/proposals'
import { deriveRelations } from './core/relations'
import {
  createScanCache,
  defaultBlobDir,
  defaultRoots,
  parseRoots,
  scanSkills,
  type ScannedSkill
} from './core/scanner'
import {
  ensureAutoSessionMarker,
  loadSessionCheckpointFiles,
  loadStoredSession,
  saveStoredSession,
  toSkillSessionSummary
} from './core/session'
import { buildSharingGroups } from './core/sharing'
import { createStoreLike } from './core/store'
import { shortHash } from './core/text'
import { diffTreeFiles } from './core/tree'
import { EMPTY_DIFF_REF } from './types'
import type {
  AutoPolicySettings,
  CheckpointPage,
  CreateProposalInput,
  DiffResult,
  FileContentChunk,
  MigrationStatus,
  PendingDiffPage,
  Proposal,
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
export const AUTO_POLICY_STORAGE_KEY = 'sp.autoPolicy'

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
  importSource?: SkillSummary['importSource'],
  storedSession?: Awaited<ReturnType<typeof loadStoredSession>>
): SkillSummary {
  const session = toSkillSessionSummary(skill.sessionMarker, storedSession ?? null)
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
    importSource,
    ...(session ? { session } : {})
  }
}

type Store = ReturnType<typeof createStoreLike>

async function buildRefresh(
  config: RootConfig,
  store: Store,
  now: number,
  scanCache?: ReturnType<typeof createScanCache>
): Promise<RefreshResult> {
  const scan = scanSkills(config, scanCache)
  let baselineCreated = 0
  let sessionRecorded = 0
  let autoSessionRecorded = 0
  let autoRecorded = 0
  let autoMerged = 0
  let sessionsActive = 0
  for (const skill of scan.skills) {
    const synced = await syncHistory(store, skill.id, {
      files: skill.files,
      treeHash: skill.treeHash,
      contents: skill.contents,
      at: now,
      marker: skill.sessionMarker,
      dirPath: skill.dirPath
    })
    if (synced.kind === 'baseline') baselineCreated++
    if (synced.kind === 'session-recorded') sessionRecorded++
    if (synced.kind === 'auto-session-recorded') autoSessionRecorded++
    if (synced.kind === 'auto-recorded') autoRecorded++
    if (synced.kind === 'auto-merged') autoMerged++
    if (synced.kind === 'session-open') sessionsActive++
    if (synced.kind === 'auto-session-recorded' || synced.kind === 'auto-session-closed') {
      skill.sessionMarker = { present: false, mtimeMs: 0 }
    }
  }

  const rawProposals = await loadProposals(store)
  const proposals = await buildProposalSummaries(config, store, rawProposals, scan)
  const pendingCounts = proposalSkillCounts(proposals)

  const skills: SkillSummary[] = []
  for (const skill of scan.skills) {
    const versions = await loadStoredVersions(store, skill.id)
    const provenance = await readProvenance(store, skill.id)
    const importSource = await readImportRecord(store, skill.id)
    const storedSession = await loadStoredSession(store, skill.id)
    skills.push(
      toSummary(
        skill,
        versions,
        provenance,
        pendingCounts.get(skill.id) ?? 0,
        importSource,
        storedSession
      )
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
    sessionRecorded,
    autoSessionRecorded,
    autoRecorded,
    autoMerged,
    sessionsActive,
    externalRecorded: 0
  }
}

async function buildDetail(
  config: RootConfig,
  store: Store,
  id: string,
  scanCache?: ReturnType<typeof createScanCache>
): Promise<SkillDetail> {
  const scan = scanSkills(config, scanCache)
  const skill = scan.skills.find((item) => item.id === id)
  if (!skill) {
    throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除，请刷新）。`)
  }
  const versions = await loadStoredVersions(store, skill.id)
  const provenance = await readProvenance(store, skill.id)
  const importSource = await readImportRecord(store, skill.id)
  const storedSession = await loadStoredSession(store, skill.id)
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
  const summary = toSummary(
    skill,
    versions,
    provenance,
    pendingProposalCount,
    importSource,
    storedSession
  )
  return {
    summary,
    ...(summary.session ? { session: summary.session } : {}),
    resources,
    resourceTotal: skill.resources.length,
    hasMoreResources: skill.resources.length > resources.length,
    provenance,
    pendingChange,
    pendingFileCount,
    pendingResourcesChanged,
    skillPreview: truncateString(skill.content, DETAIL_SKILL_PREVIEW_CAP),
    skillPreviewTruncated: skill.content.length > DETAIL_SKILL_PREVIEW_CAP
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
  if (ref === EMPTY_DIFF_REF) {
    return {
      label: '空基线（无文件）',
      hash: '',
      files: [],
      skillText: async () => ''
    }
  }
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
  let legacyVersionMigration: Promise<void> | null = null
  const scanCache = createScanCache()
  let autoPolicyLoaded = false
  let autoPolicyLoading: Promise<void> | null = null
  let idleCleanupPromise: Promise<void> | null = null
  const preparedOperations = new Map<string, { proposal: Proposal; at: number }>()
  const PREPARED_OPERATION_TTL_MS = 30 * 60_000
  const PREPARED_OPERATION_LIMIT = 24

  function prunePreparedOperations(now: number): void {
    for (const [token, entry] of preparedOperations) {
      if (now - entry.at > PREPARED_OPERATION_TTL_MS) preparedOperations.delete(token)
    }
    while (preparedOperations.size > PREPARED_OPERATION_LIMIT) {
      const oldest = preparedOperations.keys().next().value as string | undefined
      if (oldest === undefined) break
      preparedOperations.delete(oldest)
    }
  }

  async function loadAutoPolicyOnce(): Promise<void> {
    if (autoPolicyLoaded) return
    if (!autoPolicyLoading) {
      autoPolicyLoading = (async () => {
        try {
          const raw = await orca.storage.get(AUTO_POLICY_STORAGE_KEY)
          if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
            const record = raw as Record<string, unknown>
            const next: {
              autoSessionIdleMinutes?: number | null
              autoWriteDebounceMinutes?: number | null
            } = {}
            if (record.autoSessionIdleMinutes === null) {
              next.autoSessionIdleMinutes = null
            } else if (record.autoSessionIdleMinutes !== undefined) {
              const validated = validateAutoPolicyMinutes(
                record.autoSessionIdleMinutes,
                '自动会话空闲窗口'
              )
              if (validated.ok) next.autoSessionIdleMinutes = validated.value
            }
            if (record.autoWriteDebounceMinutes === null) {
              next.autoWriteDebounceMinutes = null
            } else if (record.autoWriteDebounceMinutes !== undefined) {
              const validated = validateAutoPolicyMinutes(
                record.autoWriteDebounceMinutes,
                '直写防抖窗口'
              )
              if (validated.ok) next.autoWriteDebounceMinutes = validated.value
            }
            setConfiguredAutoPolicy(next)
          }
        } catch (error) {
          orca.log(`[magic-skills] load auto policy failed: ${errorMessage(error)}`)
        } finally {
          autoPolicyLoaded = true
        }
      })()
    }
    await autoPolicyLoading
  }

  async function config(): Promise<RootConfig> {
    await loadAutoPolicyOnce()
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

  async function migrateLegacyVersionsOnce(): Promise<void> {
    if (!legacyVersionMigration) {
      legacyVersionMigration = (async () => {
        try {
          const storageKeys = await orca.storage.keys()
          await migrateLegacyVersionKeys(store, storageKeys)
        } catch {
          // Best effort only; normal reads still migrate each skill lazily.
        }
      })()
    }
    await legacyVersionMigration
  }

  function changed(reason: string): void {
    orca.panels.post('skills.changed', { reason })
  }

  const autoSessionTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function scheduleAutoSessionCheck(skillId: string, delayMs: number): void {
    const existing = autoSessionTimers.get(skillId)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      autoSessionTimers.delete(skillId)
      void runScheduledAutoSessionCheck(skillId)
    }, Math.max(1, delayMs))
    ;(timer as unknown as { unref?: () => void }).unref?.()
    autoSessionTimers.set(skillId, timer)
  }

  async function runScheduledAutoSessionCheck(skillId: string): Promise<void> {
    try {
      const cfg = await config()
      const skill = scanSkills(cfg, scanCache).skills.find((item) => item.id === skillId)
      if (!skill || !skill.sessionMarker.auto) return
      if (autoSessionIdleMs() <= 0) return
      const synced = await syncHistory(store, skillId, {
        files: skill.files,
        treeHash: skill.treeHash,
        contents: skill.contents,
        at: Date.now(),
        marker: skill.sessionMarker,
        dirPath: skill.dirPath
      })
      if (synced.kind === 'auto-session-recorded' || synced.kind === 'auto-session-closed') {
        changed('auto-session-close')
      } else if (synced.kind === 'session-open' && autoSessionIdleMs() > 0) {
        scheduleAutoSessionCheck(skillId, autoSessionIdleMs())
      }
    } catch (error) {
      orca.log(`[magic-skills] scheduled auto session check failed: ${errorMessage(error)}`)
    }
  }

  function clearAutoSessionTimers(): void {
    for (const timer of autoSessionTimers.values()) clearTimeout(timer)
    autoSessionTimers.clear()
  }

  function scheduleRemainingAutoSessionCheck(
    skill: { id: string; sessionMarker: { mtimeMs: number } },
    now: number
  ): void {
    const idleMs = autoSessionIdleMs()
    if (idleMs <= 0) return
    const last = skill.sessionMarker.mtimeMs > 0 ? Math.min(skill.sessionMarker.mtimeMs, now) : now
    scheduleAutoSessionCheck(skill.id, Math.max(1, last + idleMs - now))
  }

  /** Re-arms idle timers after a policy change; 0 disables auto-close entirely. */
  async function rescheduleAutoSessionTimers(): Promise<void> {
    clearAutoSessionTimers()
    if (autoSessionIdleMs() <= 0) return
    try {
      const cfg = await config()
      const scan = scanSkills(cfg, scanCache)
      const now = Date.now()
      for (const skill of scan.skills) {
        if (!skill.sessionMarker.present || !skill.sessionMarker.auto) continue
        scheduleRemainingAutoSessionCheck(skill, now)
      }
    } catch (error) {
      orca.log(`[magic-skills] reschedule auto session timers failed: ${errorMessage(error)}`)
    }
  }

  async function openAutoSessionForTarget(
    target: WatchedSkillTarget,
    author: string,
    sourceLabel: string,
    now: number
  ): Promise<void> {
    const idle = autoSessionIdleMinutes()
    const idleText = Number.isInteger(idle) ? String(idle) : idle.toFixed(1)
    const idleNote =
      idle > 0 ? `空闲 ${idleText} 分钟自动收尾` : '自动空闲收尾已关闭（策略 0）'
    const note = `自动开启：${sourceLabel} 写入 ${target.relativePath}（${idleNote}）`
    const outcome = ensureAutoSessionMarker(target.skillDir, author, note, now)
    if (outcome !== 'created' && outcome !== 'touched') return
    const idleMs = autoSessionIdleMs()
    if (idleMs > 0) {
      scheduleAutoSessionCheck(target.skillId, idleMs)
    } else {
      const timer = autoSessionTimers.get(target.skillId)
      if (timer !== undefined) {
        clearTimeout(timer)
        autoSessionTimers.delete(target.skillId)
      }
    }
    const existing = await loadStoredSession(store, target.skillId)
    if (!existing || !existing.open || !existing.auto) {
      await saveStoredSession(store, target.skillId, {
        open: true,
        auto: true,
        author,
        note,
        startedAt: existing && existing.open ? existing.startedAt : now,
        updatedAt: now,
        ...(existing && existing.open && existing.checkpoint
          ? { checkpoint: existing.checkpoint }
          : {})
      })
    } else {
      await saveStoredSession(store, target.skillId, { ...existing, updatedAt: now })
    }
    if (outcome === 'created') changed('auto-session-open')
  }

  async function handleAgentWriteHook(
    event: { agent: string; tool: string; input: unknown },
    phase: 'before' | 'after'
  ): Promise<void> {
    try {
      const candidatePaths = extractWritePaths(event.tool, event.input)
      if (candidatePaths.length === 0) return
      const cfg = await config()
      const targets = new Map<string, WatchedSkillTarget>()
      for (const candidate of candidatePaths) {
        const target = resolveWatchedSkill(cfg, candidate)
        if (target) targets.set(target.skillId, target)
      }
      if (targets.size === 0) return
      const now = Date.now()
      for (const target of targets.values()) {
        const author = autoSessionAuthor(target, event.agent)
        await openAutoSessionForTarget(
          target,
          author,
          `${event.agent} 调用 ${event.tool}`,
          now
        )
      }
    } catch (error) {
      orca.log(`[magic-skills] auto session hook (${phase}) failed: ${errorMessage(error)}`)
    }
  }

  async function handleEditorSaveHook(event: {
    workspaceId: string | null
    path: string
    languageId?: string
    text: string
  }): Promise<void> {
    try {
      void event.workspaceId
      void event.languageId
      void event.text
      const cfg = await config()
      const target = resolveWatchedSkill(cfg, event.path)
      if (!target) return
      await openAutoSessionForTarget(target, 'Orca 编辑器', 'Orca 编辑器保存', Date.now())
    } catch (error) {
      orca.log(`[magic-skills] editor save hook failed: ${errorMessage(error)}`)
    }
  }

  /** One-time startup sweep: closes auto sessions left idle while the worker was stopped. */
  function runStartupIdleAutoSessionSweep(): Promise<void> {
    if (idleCleanupPromise) return idleCleanupPromise
    idleCleanupPromise = (async () => {
      try {
        const cfg = await config()
        const scan = scanSkills(cfg, scanCache)
        const now = Date.now()
        let closed = 0
        for (const skill of scan.skills) {
          if (!skill.sessionMarker.present || !skill.sessionMarker.auto) continue
          const synced = await syncHistory(store, skill.id, {
            files: skill.files,
            treeHash: skill.treeHash,
            contents: skill.contents,
            at: now,
            marker: skill.sessionMarker,
            dirPath: skill.dirPath
          })
          if (synced.kind === 'auto-session-recorded' || synced.kind === 'auto-session-closed') {
            closed++
            skill.sessionMarker = { present: false, mtimeMs: 0 }
          } else if (synced.kind === 'session-open') {
            scheduleRemainingAutoSessionCheck(skill, now)
          }
        }
        if (closed > 0) changed('auto-session-sweep')
      } catch (error) {
        orca.log(`[magic-skills] startup auto session sweep failed: ${errorMessage(error)}`)
      }
    })()
    return idleCleanupPromise
  }

  orca.hooks.on('agent.tool.before', async (event) => {
    await handleAgentWriteHook(event, 'before')
  })
  orca.hooks.on('agent.tool.after', async (event) => {
    await handleAgentWriteHook(event, 'after')
  })
  orca.hooks.on('editor.save.before', async (event) => {
    await handleEditorSaveHook(event)
  })

  orca.panels.handle('skills.refresh', async () =>
    guard(async () => {
      cleanupLegacyStorageBlobs()
      await migrateLegacyVersionsOnce()
      return buildRefresh(await config(), store, Date.now(), scanCache)
    })
  )

  orca.panels.handle('skills.detail', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      return buildDetail(await config(), store, id, scanCache)
    })
  )

  orca.panels.handle('skills.files', async (input) =>
    guard(async (): Promise<ResourcePage> => {
      const id = requireString(input?.id, 'id')
      const cfg = await config()
      const skill = scanSkills(cfg, scanCache).skills.find((item) => item.id === id)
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
      const skill = scanSkills(cfg, scanCache).skills.find((item) => item.id === id)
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
      const skill = scanSkills(cfg, scanCache).skills.find((item) => item.id === id)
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

  orca.panels.handle('session.checkpoint', async (input) =>
    guard(async (): Promise<CheckpointPage> => {
      const id = requireString(input?.id, 'id')
      const cfg = await config()
      const skill = scanSkills(cfg, scanCache).skills.find((item) => item.id === id)
      if (!skill) throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除）。`)
      const stored = await loadStoredSession(store, skill.id)
      if (!stored || !stored.open || !stored.checkpoint) {
        throw new SkillPanelError('not_found', '当前没有修改会话检查点（请刷新后重试）。')
      }
      const files = await loadSessionCheckpointFiles(store, stored.checkpoint)
      const total = files.length
      const offset = clampInt(input?.fileOffset, 0, total, 0)
      const limit = clampInt(input?.fileLimit, 1, FILES_PAGE_MAX, FILES_PAGE_DEFAULT)
      const page = files.slice(offset, offset + limit)
      const blob = await store.blobs.get(stored.checkpoint.hash)
      const text = blob && blob.encoding === 'utf8' ? blob.data : ''
      return {
        id,
        checkpoint: stored.checkpoint,
        files: page,
        total,
        offset,
        limit,
        hasMore: offset + page.length < total,
        skillPreview: truncateString(text, PREVIEW_CONTENT_CAP),
        skillPreviewTruncated: text.length > PREVIEW_CONTENT_CAP
      }
    })
  )

  orca.panels.handle('skills.setEnabled', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      if (typeof input?.enabled !== 'boolean') {
        throw new SkillPanelError('invalid_params', '缺少参数 enabled。')
      }
      const now = Date.now()
      if (input.enabled) {
        const result = await enableSkill(await config(), store, id, now)
        changed('skill-enable')
        return {
          id,
          enabled: true,
          versionId: result.version.id,
          backupVersionId: result.backupVersion?.id,
          message: `已移回生效目录：${result.enabledPath}`
        }
      }
      const result = await disableSkill(await config(), store, id, now)
      changed('skill-disable')
      return {
        id,
        enabled: false,
        versionId: result.version.id,
        backupVersionId: result.backupVersion?.id,
        message: `已移入禁用目录：${result.disabledPath}`
      }
    })
  )

  orca.panels.handle('skills.delete', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const result = await deleteSkill(await config(), store, id, Date.now())
      changed('skill-delete')
      return {
        id,
        trashId: result.entry.trashId,
        versionId: result.version.id,
        backupVersionId: result.backupVersion?.id,
        message: `已移入回收站（${result.entry.trashId}），可在回收站恢复`
      }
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
      const skill = scanSkills(cfg, scanCache).skills.find((item) => item.id === id)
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
      const skill = scanSkills(cfg, scanCache).skills.find((item) => item.id === id)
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

  orca.panels.handle('operation.prepare', async (input) =>
    guard(async () => {
      await config()
      const rawKind = (input as { kind?: unknown } | undefined)?.kind
      if (!isDirectOperationKind(rawKind)) {
        throw new SkillPanelError('invalid_params', '不支持直接执行的操作类型。')
      }
      const cfg = await config()
      const now = Date.now()
      prunePreparedOperations(now)
      const proposal = await prepareDirectOperation(cfg, store, input, now)
      preparedOperations.set(proposal.id, { proposal, at: now })
      try {
        return await getPreparedOperationPreviewPage(cfg, store, proposal, 0, DIFF_PAGE_DEFAULT)
      } catch (error) {
        preparedOperations.delete(proposal.id)
        throw error
      }
    })
  )

  orca.panels.handle('operation.preview', async (input) =>
    guard(async () => {
      prunePreparedOperations(Date.now())
      const token = requireString(input?.token, 'token')
      const entry = preparedOperations.get(token)
      if (!entry) {
        throw new SkillPanelError('not_found', '操作确认已过期或已取消，请重新点击操作。')
      }
      const cfg = await config()
      return getPreparedOperationPreviewPage(cfg, store, entry.proposal, input?.fileOffset, input?.fileLimit)
    })
  )

  orca.panels.handle('operation.discard', async (input) =>
    guard(async () => {
      const token = requireString(input?.token, 'token')
      preparedOperations.delete(token)
      return { id: token }
    })
  )

  orca.panels.handle('operation.execute', async (input) =>
    guard(async () => {
      prunePreparedOperations(Date.now())
      const token = requireString(input?.token, 'token')
      const entry = preparedOperations.get(token)
      if (!entry) {
        throw new SkillPanelError('not_found', '操作确认已过期或已取消，请重新点击操作。')
      }
      preparedOperations.delete(token)
      const cfg = await config()
      const summary = await validatePreparedOperation(cfg, store, entry.proposal)
      if (summary.blocking) {
        const messages = summary.issues
          .filter((issue) => issue.level === 'error')
          .map((issue) => issue.message)
          .join('；')
        throw new SkillPanelError('invalid_params', messages || '风险检查存在阻断项，已拒绝执行。')
      }
      if (summary.stale || !summary.valid) {
        throw new SkillPanelError(
          summary.stale ? 'conflict' : 'invalid_params',
          summary.staleReason ?? '当前状态已发生变化，操作已失效，请重新操作。'
        )
      }
      const result = await executePreparedOperation(
        cfg,
        store,
        entry.proposal,
        typeof input?.note === 'string' ? input.note : undefined,
        Date.now()
      )
      changed(`operation-${entry.proposal.kind}`)
      return result
    })
  )

  orca.panels.handle('autoPolicy.get', async () =>
    guard(async (): Promise<AutoPolicySettings> => {
      await config()
      return autoPolicySettings()
    })
  )

  orca.panels.handle('autoPolicy.update', async (input) =>
    guard(async (): Promise<AutoPolicySettings> => {
      await config()
      if (typeof input !== 'object' || input === null) {
        throw new SkillPanelError('invalid_params', '缺少策略参数。')
      }
      const record = input as Record<string, unknown>
      const hasIdle = record.autoSessionIdleMinutes !== undefined
      const hasDebounce = record.autoWriteDebounceMinutes !== undefined
      if (!hasIdle && !hasDebounce) {
        throw new SkillPanelError('invalid_params', '至少要提供一个自动策略字段。')
      }
      const current = configuredAutoPolicy()
      const next: {
        autoSessionIdleMinutes: number | null
        autoWriteDebounceMinutes: number | null
      } = {
        autoSessionIdleMinutes: current.autoSessionIdleMinutes,
        autoWriteDebounceMinutes: current.autoWriteDebounceMinutes
      }
      if (hasIdle) {
        const validated = validateAutoPolicyMinutes(record.autoSessionIdleMinutes, '自动会话空闲窗口')
        if (!validated.ok) throw new SkillPanelError('invalid_params', validated.error)
        next.autoSessionIdleMinutes = validated.value
      }
      if (hasDebounce) {
        const validated = validateAutoPolicyMinutes(record.autoWriteDebounceMinutes, '直写防抖窗口')
        if (!validated.ok) throw new SkillPanelError('invalid_params', validated.error)
        next.autoWriteDebounceMinutes = validated.value
      }
      await orca.storage.set(AUTO_POLICY_STORAGE_KEY, next)
      setConfiguredAutoPolicy(next)
      await rescheduleAutoSessionTimers()
      changed('auto-policy')
      return autoPolicySettings()
    })
  )

  orca.panels.handle('migration.status', async () =>
    guard(async (): Promise<MigrationStatus> => {
      const cfg = await config()
      let keys: string[] = []
      try {
        keys = await orca.storage.keys()
      } catch {
        keys = []
      }
      return detectLegacyMigration(cfg, { currentStorageKeys: keys })
    })
  )

  void runStartupIdleAutoSessionSweep()
}
