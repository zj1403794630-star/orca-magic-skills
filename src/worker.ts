// The plugin's own worker. Orca starts it on the panel's first plugin.request and transpiles
// this file when it loads: no build step. It runs in a Node.js process on the Orca host with the
// user's file permissions, so it can read and write the skill directories directly; every write
// to a skill directory happens only when the person publishes a pending proposal.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { createStoreLike } from './core/store'
import { errorMessage, SkillPanelError } from './core/errors'
import { loadTrash, readProvenance, recordSkillVersion, snapshotOf } from './core/fsops'
import {
  annotateVersion,
  findActiveVersionId,
  loadStoredVersions,
  loadVersionSnapshot,
  syncHistory,
  toPublicVersion,
  toPublicVersions,
  type StoredVersion
} from './core/history'
import {
  buildProposalSummaries,
  createProposal,
  discardProposal,
  loadProposals,
  proposalSkillCounts,
  publishProposal
} from './core/proposals'
import { deriveRelations } from './core/relations'
import { defaultRoots, parseRoots, scanSkills, type ScannedSkill } from './core/scanner'
import { buildSharingGroups } from './core/sharing'
import { shortHash } from './core/text'
import { buildTreeDiff } from './core/treeDiff'
import type {
  CreateProposalInput,
  Provenance,
  RefreshResult,
  RootConfig,
  SkillDetail,
  SkillSummary,
  TreeSnapshot
} from './types'

/** Storage key a check scenario or test can seed to point the worker at fixture directories. */
export const ROOTS_STORAGE_KEY = 'sp.config'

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

function proposalTargetId(proposal: { kind: string; skillId?: string; sourceId?: string }): string | null {
  if (proposal.kind === 'share') return proposal.sourceId ?? null
  return proposal.skillId ?? null
}

function toSummary(
  skill: ScannedSkill,
  versions: StoredVersion[],
  provenance: Provenance | undefined,
  pendingProposalCount: number
): SkillSummary {
  const latest = versions[versions.length - 1]
  const activeVersionId = findActiveVersionId(versions, skill.treeHash)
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
    pendingProposalCount,
    provenance
  }
}

async function buildRefresh(
  config: RootConfig,
  store: ReturnType<typeof createStoreLike>,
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
    skills.push(toSummary(skill, versions, provenance, pendingCounts.get(skill.id) ?? 0))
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

async function buildDetail(
  config: RootConfig,
  store: ReturnType<typeof createStoreLike>,
  id: string
): Promise<SkillDetail> {
  const scan = scanSkills(config)
  const skill = scan.skills.find((item) => item.id === id)
  if (!skill) {
    throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除，请刷新）。`)
  }
  const versions = await loadStoredVersions(store, skill.id)
  const provenance = await readProvenance(store, skill.id)
  const rawProposals = await loadProposals(store)
  const pendingProposalCount = rawProposals.filter(
    (proposal) => proposalTargetId(proposal) === skill.id
  ).length
  const latest = versions[versions.length - 1]
  const pendingChange = Boolean(latest && latest.treeHash !== skill.treeHash)
  let pendingDiff = null
  let pendingFileChanges: SkillDetail['pendingFileChanges'] = []
  if (pendingChange && latest) {
    const { snapshot } = await loadVersionSnapshot(store, skill.id, latest.id)
    const treeDiff = buildTreeDiff(snapshot, snapshotOf(skill))
    pendingFileChanges = treeDiff.fileChanges
    pendingDiff = treeDiff.skillDiff.identical ? null : treeDiff.skillDiff
  }
  const pendingResourcesChanged = Boolean(latest && latest.hash === skill.hash && pendingChange)
  return {
    summary: toSummary(skill, versions, provenance, pendingProposalCount),
    content: skill.content,
    resources: skill.resources,
    versions: toPublicVersions(versions),
    provenance,
    pendingChange,
    pendingDiff,
    pendingFileChanges,
    pendingResourcesChanged
  }
}

function versionLabel(versions: StoredVersion[], index: number): string {
  return `v${index + 1}`
}

type DiffSide = { label: string; hash: string; snapshot: TreeSnapshot }

async function resolveDiffSide(
  store: ReturnType<typeof createStoreLike>,
  skill: ScannedSkill,
  versions: StoredVersion[],
  ref: string
): Promise<DiffSide> {
  if (ref === 'current') {
    return { label: '当前磁盘内容', hash: skill.hash, snapshot: snapshotOf(skill) }
  }
  const index = versions.findIndex((version) => version.id === ref)
  if (index === -1) throw new SkillPanelError('not_found', `找不到版本：${ref}`)
  const version = versions[index]
  const { snapshot } = await loadVersionSnapshot(store, skill.id, version.id)
  return {
    label: `${versionLabel(versions, index)}（${shortHash(version.hash, 8)}）`,
    hash: version.hash,
    snapshot
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  const store = createStoreLike(orca.storage)
  let cachedConfig: RootConfig | null = null

  async function config(): Promise<RootConfig> {
    if (cachedConfig) return cachedConfig
    const stored = await orca.storage.get(ROOTS_STORAGE_KEY)
    cachedConfig = parseRoots(stored) ?? defaultRoots()
    return cachedConfig
  }

  function changed(reason: string): void {
    orca.panels.post('skills.changed', { reason })
  }

  orca.panels.handle('skills.refresh', async () =>
    guard(async () => buildRefresh(await config(), store, Date.now()))
  )

  orca.panels.handle('skills.detail', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      return buildDetail(await config(), store, id)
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
      const scan = scanSkills(cfg)
      const skill = scan.skills.find((item) => item.id === id)
      if (!skill) throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除）。`)
      const versions = await loadStoredVersions(store, skill.id)
      const fromSide = await resolveDiffSide(store, skill, versions, from)
      const toSide = await resolveDiffSide(store, skill, versions, to)
      const treeDiff = buildTreeDiff(fromSide.snapshot, toSide.snapshot)
      return {
        fromLabel: fromSide.label,
        toLabel: toSide.label,
        fromHash: fromSide.hash,
        toHash: toSide.hash,
        diff: treeDiff.skillDiff,
        fileChanges: treeDiff.fileChanges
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
