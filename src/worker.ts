// The plugin's own worker. Orca starts it on the panel's first plugin.request and transpiles
// this file when it loads: no build step. It runs in a Node.js process on the Orca host with the
// user's file permissions, so it can read and write the skill directories directly; every write
// handler below is only reached after the panel's explicit confirmation step.
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import './protocol'
import { buildDraftInfo, loadDraft } from './core/drafts'
import { errorMessage, SkillPanelError } from './core/errors'
import {
  createSkill,
  deleteSkill,
  discardDraftForSkill,
  loadTrash,
  publishDraftForSkill,
  readProvenance,
  recordSkillVersion,
  restoreTrash,
  rollbackSkill,
  saveDraftForSkill,
  shareSkill,
  snapshotOf,
  toggleSkill
} from './core/fsops'
import {
  annotateVersion,
  appendVersion,
  findActiveVersionId,
  loadStoredVersions,
  loadVersionSnapshot,
  syncHistory,
  toPublicVersion,
  toPublicVersions,
  type StoredVersion,
  type StoreLike
} from './core/history'
import { deriveRelations } from './core/relations'
import { defaultRoots, parseRoots, scanSkills, type ScannedSkill } from './core/scanner'
import { buildSharingGroups } from './core/sharing'
import { byteLength, sha256Text, shortHash } from './core/text'
import { buildTreeDiff } from './core/treeDiff'
import type {
  Provenance,
  RefreshResult,
  RootConfig,
  SkillDetail,
  SkillSummary,
  StoredDraft,
  TreeSnapshot
} from './types'

/** Storage key a check scenario or test can seed to point the worker at fixture directories. */
export const ROOTS_STORAGE_KEY = 'sp.config'

function storeOf(orca: OrcaWorkerApi): StoreLike {
  return {
    get: (key) => orca.storage.get(key),
    set: (key, value) => orca.storage.set(key, value as JsonValue),
    delete: (key) => orca.storage.delete(key)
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

function toSummary(
  skill: ScannedSkill,
  versions: StoredVersion[],
  provenance: Provenance | undefined,
  draft: StoredDraft | null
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
    hasDraft: draft !== null,
    draftUpdatedAt: draft?.updatedAt,
    provenance
  }
}

async function buildRefresh(
  config: RootConfig,
  store: StoreLike,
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

  const skills: SkillSummary[] = []
  for (const skill of scan.skills) {
    const versions = await loadStoredVersions(store, skill.id)
    const provenance = await readProvenance(store, skill.id)
    const draft = await loadDraft(store, skill.id)
    skills.push(toSummary(skill, versions, provenance, draft))
  }

  return {
    skills,
    bots: scan.bots,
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
  store: StoreLike,
  id: string
): Promise<SkillDetail> {
  const scan = scanSkills(config)
  const skill = scan.skills.find((item) => item.id === id)
  if (!skill) {
    throw new SkillPanelError('not_found', `找不到技能 ${id}（可能已被移动或删除，请刷新）。`)
  }
  const versions = await loadStoredVersions(store, skill.id)
  const provenance = await readProvenance(store, skill.id)
  const storedDraft = await loadDraft(store, skill.id)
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
    summary: toSummary(skill, versions, provenance, storedDraft),
    content: skill.content,
    resources: skill.resources,
    versions: toPublicVersions(versions),
    draft: storedDraft
      ? buildDraftInfo(
          storedDraft,
          { content: skill.content, hash: skill.hash, treeHash: skill.treeHash },
          skill.dirName
        )
      : null,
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
  store: StoreLike,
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
  const store = storeOf(orca)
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

  orca.panels.handle('skills.create', async (input) =>
    guard(async () => {
      const dirName = requireString(input?.dirName, 'dirName')
      const scope = input?.scope === 'bot' ? 'bot' : input?.scope === 'global' ? 'global' : null
      if (!scope) throw new SkillPanelError('invalid_params', '请选择技能范围（全局或某个 bot）。')
      const cfg = await config()
      const now = Date.now()
      const created = createSkill(
        cfg,
        {
          scope,
          botId: input.botId,
          dirName,
          name: input.name,
          description: input.description,
          content: input.content,
          note: input.note
        },
        now
      )
      const createdHash = sha256Text(created.content)
      await appendVersion(store, created.skillId, {
        files: [
          {
            path: 'SKILL.md',
            hash: createdHash,
            size: byteLength(created.content),
            encoding: 'utf8'
          }
        ],
        contents: { [createdHash]: { encoding: 'utf8', data: created.content } },
        origin: 'create',
        note: (input.note ?? '').trim() || '新建技能',
        at: now
      })
      changed('create')
      return { id: created.skillId }
    })
  )

  orca.panels.handle('skills.saveDraft', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const baseHash = requireString(input?.baseHash, 'baseHash')
      const baseTreeHash = requireString(input?.baseTreeHash, 'baseTreeHash')
      const content = requireString(input?.content, 'content')
      const note = typeof input?.note === 'string' ? input.note : ''
      const cfg = await config()
      const draft = await saveDraftForSkill(
        cfg,
        store,
        { id, baseHash, baseTreeHash, content, note },
        Date.now()
      )
      changed('draft-save')
      return {
        id,
        draftHash: sha256Text(draft.content),
        updatedAt: draft.updatedAt
      }
    })
  )

  orca.panels.handle('skills.publishDraft', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const note = typeof input?.note === 'string' ? input.note : ''
      const cfg = await config()
      const result = await publishDraftForSkill(cfg, store, { id, note }, Date.now())
      changed('publish')
      return {
        id,
        versionId: result.version.id,
        backupVersionId: result.backupVersion?.id
      }
    })
  )

  orca.panels.handle('skills.discardDraft', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      await discardDraftForSkill(store, id)
      changed('draft-discard')
      return { id }
    })
  )

  orca.panels.handle('skills.setEnabled', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      if (typeof input?.enabled !== 'boolean') {
        throw new SkillPanelError('invalid_params', '缺少参数 enabled。')
      }
      const result = toggleSkill(await config(), id, input.enabled)
      changed('toggle')
      return { id, enabled: result.enabled }
    })
  )

  orca.panels.handle('skills.delete', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const cfg = await config()
      const entry = await deleteSkill(cfg, store, id, Date.now())
      changed('delete')
      return { trashId: entry.trashId }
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

  orca.panels.handle('history.rollback', async (input) =>
    guard(async () => {
      const id = requireString(input?.id, 'id')
      const versionId = requireString(input?.versionId, 'versionId')
      const note = typeof input?.note === 'string' ? input.note : ''
      const cfg = await config()
      const result = await rollbackSkill(cfg, store, { id, versionId, note }, Date.now())
      changed('rollback')
      return {
        id,
        versionId: result.version.id,
        backupVersionId: result.backupVersion?.id
      }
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

  orca.panels.handle('trash.restore', async (input) =>
    guard(async () => {
      const trashId = requireString(input?.trashId, 'trashId')
      const result = await restoreTrash(await config(), store, trashId)
      changed('restore')
      return { skillId: result.skillId }
    })
  )

  orca.panels.handle('sharing.share', async (input) =>
    guard(async () => {
      const sourceId = requireString(input?.sourceId, 'sourceId')
      const targetBotId = requireString(input?.targetBotId, 'targetBotId')
      const mode = input?.mode === 'copy' ? 'copy' : input?.mode === 'symlink' ? 'symlink' : null
      if (!mode) throw new SkillPanelError('invalid_params', '共享方式只能是「复制」或「软链接」。')
      const cfg = await config()
      const result = await shareSkill(cfg, store, { sourceId, targetBotId, mode }, Date.now())
      changed('share')
      return { targetSkillId: result.targetSkillId, targetPath: result.targetPath }
    })
  )
}
