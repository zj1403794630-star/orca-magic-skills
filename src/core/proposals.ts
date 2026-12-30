// Unified pending-change proposals. Proposal-backed writes (edit, create, import, share,
// rollback, restore; legacy disable/enable/delete kept for existing stored proposals) are first
// stored as a proposal with a preview (file-level diff, risk check, validity) and only touch
// the active directory when published. The panel now toggles enable/disable and deletes
// directly through fsops, so new proposals of those kinds are no longer created by the UI.
import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  CreateProposalInput,
  DiffResult,
  DirectOperationInput,
  DirectOperationKind,
  Proposal,
  ProposalKind,
  ProposalListItem,
  ProposalPreviewPage,
  ProposalPreviewSummary,
  OperationExecuteResult,
  RiskIssue,
  RootConfig,
  TreeFile
} from '../types'
import { loadBlobsForFiles, storeBlobsForFiles } from './blobs'
import { errorMessage, SkillPanelError } from './errors'
import {
  encodeImportManifest,
  findImportTargetConflict,
  loadImportSource,
  parseImportManifest,
  resolveImportTarget
} from './importing'
import {
  buildFileChangePage,
  buildSkillDiff,
  readSkillText,
  type FileChangePageResult
} from './diffPage'
import {
  abandonSkillSession,
  commitSkillSession,
  createSkillWithVersion,
  deleteSkill,
  disableSkill,
  enableSkill,
  loadTrash,
  publishEditForSkill,
  publishImportSkill,
  resolveSkill,
  restoreSessionCheckpoint,
  restoreTrash,
  rollbackSkill,
  shareSkill,
  validateDirName
} from './fsops'
import { loadStoredVersions } from './history'
import {
  clampInt,
  DIFF_PAGE_DEFAULT,
  DIFF_PAGE_MAX,
  MAX_DETAIL_LINES,
  MAX_SUMMARY_STRING,
  PREVIEW_CONTENT_CAP,
  truncateString
} from './limits'
import { analyzeSkillContent, blockingIssues } from './risk'
import {
  disabledRootFor,
  listBots,
  scanSkills,
  type ScanResult,
  type ScannedSkill
} from './scanner'
import {
  loadSessionCheckpointSnapshot,
  loadStoredSession,
  sessionDescriptor
} from './session'
import { normalizeSkillName } from './sharing'
import type { StoreLike } from './store'
import { byteLength, normalizeNewlines, serializeSkillFile, sha256Text } from './text'
import { diffTreeFiles } from './tree'

export const PROPOSALS_STORAGE_KEY = 'sp.proposals'

const PROPOSAL_KINDS: ProposalKind[] = [
  'edit',
  'create',
  'import',
  'share',
  'disable',
  'enable',
  'delete',
  'rollback',
  'restore',
  'session-commit',
  'session-abandon',
  'checkpoint-restore'
]

function isProposal(value: unknown): value is Proposal {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Record<string, unknown>
  if (typeof record.id !== 'string' || typeof record.createdAt !== 'number') return false
  if (typeof record.note !== 'string') return false
  return PROPOSAL_KINDS.includes(record.kind as ProposalKind)
}

export async function loadProposals(store: StoreLike): Promise<Proposal[]> {
  const raw = await store.get(PROPOSALS_STORAGE_KEY)
  if (!Array.isArray(raw)) return []
  return raw.filter(isProposal)
}

async function saveProposals(store: StoreLike, proposals: Proposal[]): Promise<void> {
  await store.set(PROPOSALS_STORAGE_KEY, proposals)
}

function lstatSafe(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

function makeProposalId(now: number, existing: Set<string>, prefix = 'p'): string {
  const base = `${prefix}-${Math.max(0, Math.floor(now)).toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  let id = base
  let suffix = 1
  while (existing.has(id)) {
    suffix++
    id = `${base}-${suffix}`
  }
  return id
}

function botRootFor(config: RootConfig, scope: 'global' | 'bot', botId?: string): string {
  if (scope === 'global') return config.globalSkillsDir
  if (!botId) throw new SkillPanelError('invalid_params', '请选择要创建技能的 bot。')
  const bot = listBots(config).find((item) => item.id === botId)
  if (!bot) throw new SkillPanelError('not_found', `找不到 bot：${botId}`)
  return bot.skillsDir
}

function createContentFor(proposal: {
  dirName: string
  name?: string
  description?: string
  content?: string
}): string {
  if (typeof proposal.content === 'string' && proposal.content.trim() !== '') {
    return normalizeNewlines(proposal.content)
  }
  return serializeSkillFile({
    name: (proposal.name ?? '').trim() || proposal.dirName,
    description: (proposal.description ?? '').trim()
  })
}

function findSkill(scan: ScanResult, id: string): ScannedSkill | undefined {
  return scan.skills.find((skill) => skill.id === id)
}

function proposalDedupeKey(proposal: Proposal): string {
  switch (proposal.kind) {
    case 'edit':
      return `edit:${proposal.skillId}`
    case 'create':
      return `create:${proposal.scope}:${proposal.botId ?? ''}:${proposal.dirName}`
    case 'import':
      return `import:${proposal.scope}:${proposal.botId ?? ''}:${proposal.dirName}`
    case 'share':
      return `share:${proposal.sourceId}:${proposal.targetBotId}:${proposal.mode}`
    case 'disable':
    case 'enable':
    case 'delete':
      return `${proposal.kind}:${proposal.skillId}`
    case 'rollback':
      return `rollback:${proposal.skillId}:${proposal.versionId}`
    case 'restore':
      return `restore:${proposal.trashId}`
    case 'session-commit':
    case 'session-abandon':
      return `${proposal.kind}:${proposal.skillId}`
    case 'checkpoint-restore':
      return `checkpoint-restore:${proposal.skillId}:${proposal.checkpoint.filesHash}`
  }
}

async function buildProposalDraft(
  config: RootConfig,
  store: StoreLike,
  input: CreateProposalInput,
  now: number,
  id: string,
  lenient: boolean
): Promise<Proposal> {
  const note = (input.note ?? '').trim()
  let proposal: Proposal

  if (input.kind === 'edit') {
    const skill = resolveSkill(config, input.skillId)
    const content = normalizeNewlines(input.content)
    if (!lenient) {
      if (input.baseTreeHash !== skill.treeHash || input.baseHash !== skill.hash) {
        throw new SkillPanelError(
          'conflict',
          '生效目录在查看后已被外部修改（SKILL.md 或资源文件），请刷新并重新打开编辑后再生成草稿。'
        )
      }
      if (content.trim() === '') {
        throw new SkillPanelError('invalid_params', 'SKILL.md 内容不能为空。')
      }
      const errors = blockingIssues(analyzeSkillContent(content, { dirName: skill.dirName }))
      if (errors.length > 0) {
        throw new SkillPanelError(
          'invalid_params',
          `内容未通过风险检查：${errors.map((issue) => issue.message).join('；')}`
        )
      }
      if (sha256Text(content) === skill.hash) {
        throw new SkillPanelError('invalid_params', '草稿内容与当前生效内容相同，无需保存。')
      }
    }
    proposal = {
      id,
      createdAt: now,
      note,
      kind: 'edit',
      skillId: skill.id,
      baseHash: input.baseHash,
      baseTreeHash: input.baseTreeHash,
      content
    }
  } else if (input.kind === 'create') {
    const dirName = validateDirName(input.dirName)
    if (!lenient) {
      const root = botRootFor(config, input.scope, input.botId)
      const targetPath = path.join(root, dirName)
      if (lstatSafe(targetPath)) {
        throw new SkillPanelError('conflict', `目标位置已存在同名目录：${targetPath}`)
      }
    }
    proposal = {
      id,
      createdAt: now,
      note,
      kind: 'create',
      scope: input.scope,
      botId: input.scope === 'bot' ? input.botId : undefined,
      dirName,
      name: (input.name ?? '').trim() || undefined,
      description: (input.description ?? '').trim() || undefined,
      content:
        typeof input.content === 'string' && input.content.trim() !== ''
          ? normalizeNewlines(input.content)
          : undefined
    }
  } else if (input.kind === 'import') {
    const source = loadImportSource(input.sourceKind, input.sourcePath)
    let resolvedBotId = input.scope === 'bot' ? input.botId : undefined
    if (!lenient) {
      const target = resolveImportTarget(config, input.scope, input.botId)
      const scan = scanSkills(config)
      const conflict = findImportTargetConflict(scan, target, source.dirName, source.name)
      if (conflict) throw new SkillPanelError('conflict', conflict)
      resolvedBotId = input.scope === 'bot' ? target.botId : undefined
    }
    await storeBlobsForFiles(store.blobs, source.files, source.contents)
    const { manifest, filesHash } = encodeImportManifest(source.files)
    await store.blobs.put(filesHash, { encoding: 'utf8', data: manifest })
    const skillFile = source.files.find((file) => file.path === 'SKILL.md')
    proposal = {
      id,
      createdAt: now,
      note,
      kind: 'import',
      sourceKind: source.sourceKind,
      sourcePath: source.sourcePath,
      scope: input.scope,
      botId: input.scope === 'bot' ? resolvedBotId : undefined,
      dirName: source.dirName,
      name: source.name,
      description: source.description,
      filesHash,
      skillHash: skillFile ? skillFile.hash : '',
      treeHash: source.treeHash,
      fileCount: source.fileCount,
      resourceCount: source.resourceCount,
      binaryCount: source.binaryCount,
      totalBytes: source.totalBytes,
      issues: source.issues
    }
  } else if (input.kind === 'share') {
    if (input.mode !== 'copy' && input.mode !== 'symlink') {
      throw new SkillPanelError('invalid_params', '共享方式只能是「复制」或「软链接」。')
    }
    if (!lenient) {
      const source = resolveSkill(config, input.sourceId)
      const targetBot = listBots(config).find((bot) => bot.id === input.targetBotId)
      if (!targetBot) throw new SkillPanelError('not_found', `找不到目标 bot：${input.targetBotId}`)
      if (source.source === 'bot' && source.botId === targetBot.id) {
        throw new SkillPanelError('invalid_params', '不能把技能共享给同一个 bot。')
      }
    }
    proposal = {
      id,
      createdAt: now,
      note,
      kind: 'share',
      sourceId: input.sourceId,
      targetBotId: input.targetBotId,
      mode: input.mode
    }
  } else if (input.kind === 'disable') {
    const skill = resolveSkill(config, input.skillId)
    if (!skill.enabled) throw new SkillPanelError('invalid_params', '该技能已经处于停用状态。')
    proposal = { id, createdAt: now, note, kind: 'disable', skillId: skill.id }
  } else if (input.kind === 'enable') {
    const skill = resolveSkill(config, input.skillId)
    if (skill.enabled) throw new SkillPanelError('invalid_params', '该技能已经处于启用状态。')
    proposal = { id, createdAt: now, note, kind: 'enable', skillId: skill.id }
  } else if (input.kind === 'delete') {
    const skill = resolveSkill(config, input.skillId)
    proposal = { id, createdAt: now, note, kind: 'delete', skillId: skill.id }
  } else if (input.kind === 'rollback') {
    if (!lenient) {
      const skill = resolveSkill(config, input.skillId)
      const versions = await loadStoredVersions(store, skill.id)
      if (!versions.some((version) => version.id === input.versionId)) {
        throw new SkillPanelError('not_found', `找不到版本 ${input.versionId}`)
      }
    }
    proposal = {
      id,
      createdAt: now,
      note,
      kind: 'rollback',
      skillId: input.skillId,
      versionId: input.versionId
    }
  } else if (input.kind === 'restore') {
    const trash = await loadTrash(store)
    const entry = trash.find((item) => item.trashId === input.trashId)
    if (!entry && !lenient) throw new SkillPanelError('not_found', '回收站中找不到该记录。')
    proposal = {
      id,
      createdAt: now,
      note,
      kind: 'restore',
      trashId: input.trashId,
      skillId: entry?.skillId ?? ''
    }
  } else if (input.kind === 'session-commit' || input.kind === 'session-abandon') {
    if (!lenient) {
      const skill = resolveSkill(config, input.skillId)
      const stored = await loadStoredSession(store, skill.id)
      if (!skill.sessionMarker.present && !(stored && stored.open)) {
        throw new SkillPanelError(
          'invalid_params',
          '当前没有进行中的修改会话（技能目录内已没有 .skill-edit.json 标记）。'
        )
      }
    }
    proposal = { id, createdAt: now, note, kind: input.kind, skillId: input.skillId }
  } else if (input.kind === 'checkpoint-restore') {
    const stored = await loadStoredSession(store, input.skillId)
    if (!lenient) {
      const skill = resolveSkill(config, input.skillId)
      if (!skill.sessionMarker.present && !(stored && stored.open)) {
        throw new SkillPanelError(
          'invalid_params',
          '当前没有进行中的修改会话（技能目录内已没有 .skill-edit.json 标记）。'
        )
      }
    }
    if (!stored || !stored.open || !stored.checkpoint) {
      throw new SkillPanelError('not_found', '没有可恢复的会话检查点，请刷新后重试。')
    }
    proposal = {
      id,
      createdAt: now,
      note,
      kind: 'checkpoint-restore',
      skillId: input.skillId,
      checkpoint: stored.checkpoint
    }
  } else {
    throw new SkillPanelError('invalid_params', '不支持的提案类型。')
  }

  return proposal
}

/** Creates a pending proposal (stored only in plugin storage; nothing on disk changes yet). */
export async function createProposal(
  config: RootConfig,
  store: StoreLike,
  input: CreateProposalInput,
  now: number
): Promise<Proposal> {
  const list = await loadProposals(store)
  const id = makeProposalId(now, new Set(list.map((item) => item.id)))
  const proposal = await buildProposalDraft(config, store, input, now, id, false)
  const key = proposalDedupeKey(proposal)
  const existingIndex = list.findIndex((item) => proposalDedupeKey(item) === key)
  if (existingIndex >= 0) {
    const existing = list[existingIndex]
    // Edit / create / import proposals replace the previous pending one; other kinds reuse it.
    if (proposal.kind === 'edit' || proposal.kind === 'create' || proposal.kind === 'import') {
      const updated: Proposal = { ...proposal, id: existing.id, createdAt: now }
      const next = [...list]
      next[existingIndex] = updated
      await saveProposals(store, next)
      return updated
    }
    return existing
  }
  await saveProposals(store, [...list, proposal])
  return proposal
}

const DIRECT_OPERATION_KINDS: ReadonlySet<DirectOperationKind> = new Set([
  'edit',
  'create',
  'import',
  'share',
  'rollback',
  'restore',
  'session-commit',
  'session-abandon',
  'checkpoint-restore'
])

export function isDirectOperationKind(value: unknown): value is DirectOperationKind {
  return typeof value === 'string' && DIRECT_OPERATION_KINDS.has(value as DirectOperationKind)
}

/**
 * Builds an in-memory operation draft for confirmation-modal direct execution. Unlike
 * createProposal it does not persist anything in sp.proposals and keeps stale/risk details in
 * the preview so the confirmation modal can show blockers + a disabled confirm button.
 */
export async function prepareDirectOperation(
  config: RootConfig,
  store: StoreLike,
  input: DirectOperationInput,
  now: number
): Promise<Proposal> {
  const id = makeProposalId(now, new Set(), 'op')
  return buildProposalDraft(config, store, input, now, id, true)
}

export async function discardProposal(store: StoreLike, id: string): Promise<void> {
  const list = await loadProposals(store)
  if (!list.some((item) => item.id === id)) {
    throw new SkillPanelError('not_found', '找不到待发布提案（可能已发布或丢弃，请刷新）。')
  }
  await saveProposals(
    store,
    list.filter((item) => item.id !== id)
  )
}

// ---------------------------------------------------------------------------
// Previews (cheap summary for refresh; full previews are paged on demand)
// ---------------------------------------------------------------------------

type PreviewContext = {
  summary: ProposalPreviewSummary
  contentPreview?: string
  contentPreviewTruncated?: boolean
  filePage?: (offset: number, limit: number) => Promise<FileChangePageResult>
  skillDiff?: () => Promise<DiffResult | null>
}

function emptyPage(offset: number, limit: number): FileChangePageResult {
  return {
    fileChanges: [],
    fileStats: { added: 0, modified: 0, removed: 0 },
    fileTotal: 0,
    fileOffset: offset,
    fileLimit: limit,
    hasMoreFiles: false
  }
}

function summarize(summary: ProposalPreviewSummary): ProposalPreviewSummary {
  return {
    ...summary,
    title: truncateString(summary.title, 200),
    description: truncateString(summary.description, MAX_SUMMARY_STRING),
    details: summary.details
      .slice(0, MAX_DETAIL_LINES)
      .map((line) => truncateString(line, MAX_SUMMARY_STRING)),
    staleReason: summary.staleReason
      ? truncateString(summary.staleReason, MAX_SUMMARY_STRING)
      : undefined
  }
}

function emptyContext(title: string, description: string, staleReason: string): PreviewContext {
  return {
    summary: summarize({
      title,
      description,
      details: [],
      issues: [],
      blocking: false,
      stale: true,
      staleReason,
      valid: false,
      fileStats: { added: 0, modified: 0, removed: 0 },
      hasFileChanges: false,
      hasContentPreview: false
    })
  }
}

function singleSkillAddedPage(
  file: { hash: string; size: number },
  offset: number,
  limit: number
): FileChangePageResult {
  if (offset > 0) {
    return {
      fileChanges: [],
      fileStats: { added: 1, modified: 0, removed: 0 },
      fileTotal: 1,
      fileOffset: 1,
      fileLimit: limit,
      hasMoreFiles: false
    }
  }
  return {
    fileChanges: [{ path: 'SKILL.md', type: 'added', newHash: file.hash, newSize: file.size }],
    fileStats: { added: 1, modified: 0, removed: 0 },
    fileTotal: 1,
    fileOffset: 0,
    fileLimit: limit,
    hasMoreFiles: false
  }
}

async function loadImportProposalFiles(
  store: StoreLike,
  proposal: Extract<Proposal, { kind: 'import' }>
): Promise<TreeFile[]> {
  const blob = await store.blobs.get(proposal.filesHash)
  if (!blob || blob.encoding !== 'utf8') {
    throw new SkillPanelError(
      'not_found',
      '导入提案的源文件快照清单已缺失，请取消后刷新并重新导入。'
    )
  }
  return parseImportManifest(blob.data)
}

async function buildPreviewContext(
  config: RootConfig,
  store: StoreLike,
  scan: ScanResult,
  proposal: Proposal
): Promise<PreviewContext> {
  if (proposal.kind === 'edit') {
    const skill = findSkill(scan, proposal.skillId)
    if (!skill) {
      return emptyContext(
        `编辑技能草稿（${proposal.skillId}）`,
        '目标技能当前不存在。',
        '找不到目标技能（可能已被删除或移动），请取消后刷新并重新操作。'
      )
    }
    const content = normalizeNewlines(proposal.content)
    const issues = analyzeSkillContent(content, { dirName: skill.dirName })
    const blocking = blockingIssues(issues).length > 0
    const hash = sha256Text(content)
    const baseOk = proposal.baseTreeHash === skill.treeHash && proposal.baseHash === skill.hash
    const same = hash === skill.hash
    const stale = !baseOk || same
    const staleReason = !baseOk
      ? '生效目录在打开编辑后已变化（SKILL.md 或资源文件被修改），请取消后刷新再编辑。'
      : same
        ? '内容与当前生效内容相同，无需执行。'
        : undefined
    return {
      summary: summarize({
        title: `编辑技能：${skill.name}（SKILL.md）`,
        description:
          '修改 SKILL.md；确认后自动快照当前整目录并写入生效目录，仅对新会话生效，运行中的旧会话不受影响。',
        details: [`目标文件：${skill.filePath}`, `基准目录树：${proposal.baseTreeHash.slice(0, 10)}`],
        issues,
        blocking,
        stale,
        staleReason,
        valid: !stale && !blocking,
        fileStats: same ? { added: 0, modified: 0, removed: 0 } : { added: 0, modified: 1, removed: 0 },
        hasFileChanges: !same,
        hasContentPreview: false
      }),
      filePage: async (offset, limit) => {
        if (same || offset > 0) {
          return {
            fileChanges: [],
            fileStats: { added: 0, modified: same ? 0 : 1, removed: 0 },
            fileTotal: same ? 0 : 1,
            fileOffset: same ? 0 : 1,
            fileLimit: limit,
            hasMoreFiles: false
          }
        }
        return {
          fileChanges: [
            {
              path: 'SKILL.md',
              type: 'modified',
              oldHash: skill.hash,
              newHash: hash,
              oldSize: skill.size,
              newSize: byteLength(content),
              diffOmitted: true
            }
          ],
          fileStats: { added: 0, modified: 1, removed: 0 },
          fileTotal: 1,
          fileOffset: 0,
          fileLimit: limit,
          hasMoreFiles: false
        }
      },
      skillDiff: async () => (same ? null : buildSkillDiff(skill.content, content))
    }
  }

  if (proposal.kind === 'create') {
    const content = createContentFor(proposal)
    const issues = analyzeSkillContent(content, { dirName: proposal.dirName })
    const blocking = blockingIssues(issues).length > 0
    const hash = sha256Text(content)
    let root: string | null = null
    let staleReason: string | undefined
    if (proposal.scope === 'global') root = config.globalSkillsDir
    else {
      const bot = scan.bots.find((item) => item.id === proposal.botId)
      if (bot) root = bot.skillsDir
      else staleReason = `找不到目标 bot：${proposal.botId ?? ''}`
    }
    const targetPath = root ? path.join(root, proposal.dirName) : ''
    if (!staleReason && targetPath && lstatSafe(targetPath)) {
      staleReason = `目标位置已存在同名目录：${targetPath}`
    }
    const botName = scan.bots.find((item) => item.id === proposal.botId)?.name ?? proposal.botId ?? ''
    const where = proposal.scope === 'global' ? '全局技能目录' : `bot「${botName}」`
    const truncated = content.length > PREVIEW_CONTENT_CAP
    const size = byteLength(content)
    return {
      summary: summarize({
        title: `新建技能：${proposal.name?.trim() || proposal.dirName}（${where}）`,
        description: '创建新的技能目录与 SKILL.md 并记录初始版本；新建即生效，仅对新会话生效。',
        details: [`目标目录：${targetPath || '（无效）'}`, `SKILL.md：${size} 字节`],
        issues,
        blocking,
        stale: Boolean(staleReason),
        staleReason,
        valid: !staleReason && !blocking,
        fileStats: { added: 1, modified: 0, removed: 0 },
        hasFileChanges: true,
        hasContentPreview: true
      }),
      contentPreview: truncateString(content, PREVIEW_CONTENT_CAP),
      contentPreviewTruncated: truncated,
      filePage: async (offset, limit) => singleSkillAddedPage({ hash, size }, offset, limit),
      skillDiff: async () => null
    }
  }

  if (proposal.kind === 'import') {
    const sourceLabel = proposal.sourceKind === 'zip' ? 'ZIP 压缩包' : '本地目录'
    const botName = scan.bots.find((bot) => bot.id === proposal.botId)?.name ?? proposal.botId ?? ''
    const where = proposal.scope === 'global' ? '全局技能目录' : `bot「${botName}」`
    const title = `导入技能：${proposal.name}（${where}）`
    let targetPath = ''
    let staleReason: string | undefined
    try {
      const target = resolveImportTarget(config, proposal.scope, proposal.botId)
      targetPath = path.join(target.root, proposal.dirName)
      const conflict = findImportTargetConflict(scan, target, proposal.dirName, proposal.name)
      if (conflict) staleReason = conflict
    } catch (error) {
      staleReason = errorMessage(error)
    }
    let files: TreeFile[] | null = null
    try {
      files = await loadImportProposalFiles(store, proposal)
    } catch (error) {
      staleReason = staleReason ?? errorMessage(error)
    }
    const skillBlob = proposal.skillHash ? await store.blobs.get(proposal.skillHash) : null
    const skillText = skillBlob && skillBlob.encoding === 'utf8' ? skillBlob.data : null
    if (!staleReason && skillText === null) {
      staleReason = '导入快照缺少 SKILL.md 内容，请取消后刷新并重新导入。'
    }
    const issues = Array.isArray(proposal.issues) ? proposal.issues : []
    const blocking = blockingIssues(issues).length > 0
    const truncated = Boolean(skillText && skillText.length > PREVIEW_CONTENT_CAP)
    const manifestFiles = files
    return {
      summary: summarize({
        title,
        description: `从${sourceLabel}导入整个技能目录（含脚本、参考与二进制资源）；提案生成时已快照来源内容，发布后记录 import 版本，仅对新会话生效。`,
        details: [
          `来源（${sourceLabel}）：${proposal.sourcePath}`,
          `目标目录：${targetPath || '（无效）'}`,
          `文件：${proposal.fileCount} 个（${proposal.totalBytes} 字节；资源 ${proposal.resourceCount} 个，二进制 ${proposal.binaryCount} 个）`,
          `技能：${proposal.name} — ${proposal.description || '（无描述）'}`
        ],
        issues,
        blocking,
        stale: Boolean(staleReason),
        staleReason,
        valid: !staleReason && !blocking,
        fileStats: { added: proposal.fileCount, modified: 0, removed: 0 },
        hasFileChanges: proposal.fileCount > 0,
        hasContentPreview: skillText !== null
      }),
      ...(skillText !== null
        ? {
            contentPreview: truncateString(skillText, PREVIEW_CONTENT_CAP),
            contentPreviewTruncated: truncated
          }
        : {}),
      filePage: async (offset, limit) =>
        manifestFiles
          ? buildFileChangePage({
              fromFiles: [],
              toFiles: manifestFiles,
              blobs: store.blobs,
              offset,
              limit,
              omitSkillDiff: true
            })
          : emptyPage(offset, limit),
      skillDiff: async () => null
    }
  }

  if (proposal.kind === 'share') {
    const source = findSkill(scan, proposal.sourceId)
    const targetBot = scan.bots.find((bot) => bot.id === proposal.targetBotId)
    const modeLabel = proposal.mode === 'symlink' ? '软链接' : '复制'
    const title = `共享技能：${source?.name ?? proposal.sourceId} → bot「${targetBot?.name ?? proposal.targetBotId}」（${modeLabel}）`
    if (!source) {
      return emptyContext(title, '共享技能。', `找不到源技能 ${proposal.sourceId}，请取消后刷新并重新操作。`)
    }
    if (!targetBot) {
      return emptyContext(title, '共享技能。', `找不到目标 bot ${proposal.targetBotId}，请取消后刷新并重新操作。`)
    }
    const sameBot = source.source === 'bot' && source.botId === targetBot.id
    const dest = path.join(targetBot.skillsDir, source.dirName)
    const destExists = Boolean(lstatSafe(dest))
    const sameName = scan.skills.find(
      (candidate) =>
        candidate.source === 'bot' &&
        candidate.botId === targetBot.id &&
        normalizeSkillName(candidate.name) === normalizeSkillName(source.name)
    )
    const issues = analyzeSkillContent(source.content, { dirName: source.dirName })
    const blocking = blockingIssues(issues).length > 0
    const staleReason = sameBot
      ? '不能把技能共享给同一个 bot。'
      : destExists
        ? `目标 bot 已存在目录 skills/${source.dirName}`
        : sameName
          ? `目标 bot 已存在同名技能「${source.name}」（目录 ${sameName.dirName}）`
          : undefined
    const copying = proposal.mode === 'copy'
    const details = copying
      ? [`复制 ${source.files.length} 个文件到：${dest}`, `来源：${source.dirPath}`]
      : [`创建目录软链接：${dest} → ${source.realDirPath}`, '内容始终与源目录一致']
    const truncated = source.content.length > PREVIEW_CONTENT_CAP
    return {
      summary: summarize({
        title,
        description: '共享会写入目标 bot 的生效目录（仅对新会话生效），并记录来源与导入版本。',
        details,
        issues,
        blocking,
        stale: Boolean(staleReason),
        staleReason,
        valid: !staleReason && !blocking,
        fileStats: copying
          ? { added: source.files.length, modified: 0, removed: 0 }
          : { added: 0, modified: 0, removed: 0 },
        hasFileChanges: copying && source.files.length > 0,
        hasContentPreview: true
      }),
      contentPreview: truncateString(source.content, PREVIEW_CONTENT_CAP),
      contentPreviewTruncated: truncated,
      filePage: async (offset, limit) =>
        copying
          ? buildFileChangePage({
              fromFiles: [],
              toFiles: source.files,
              blobs: store.blobs,
              offset,
              limit,
              omitSkillDiff: true
            })
          : emptyPage(offset, limit),
      skillDiff: async () => null
    }
  }

  if (proposal.kind === 'disable') {
    const skill = findSkill(scan, proposal.skillId)
    if (!skill) {
      return emptyContext(
        `停用技能（${proposal.skillId}）`,
        '把技能目录移动到独立禁用目录 skills-disabled。',
        '找不到目标技能（可能已被删除或移动），请取消后刷新并重新操作。'
      )
    }
    const title = `停用技能：${skill.name}（移动到禁用目录）`
    if (!skill.enabled) {
      return emptyContext(title, '把技能目录移动到独立禁用目录。', '技能已经处于停用状态，无需再次停用。')
    }
    const activeRoot =
      skill.source === 'global'
        ? config.globalSkillsDir
        : (scan.bots.find((bot) => bot.id === skill.botId)?.skillsDir ?? '')
    const disabledRoot = disabledRootFor(activeRoot)
    const dest = path.join(disabledRoot, skill.dirName)
    const conflict = Boolean(lstatSafe(dest))
    const issues = analyzeSkillContent(skill.content, { dirName: skill.dirName })
    return {
      summary: summarize({
        title,
        description:
          '把整个技能目录移动到独立的禁用目录（不被扫描加载）；发布前自动快照当前整目录，仅对新会话生效。',
        details: [
          `原目录：${skill.dirPath}`,
          `禁用目录：${dest}`,
          '移动后扫描器不再把该技能视为生效技能，可在「已停用技能」区域查看并一键移回启用。'
        ],
        issues,
        blocking: false,
        stale: conflict,
        staleReason: conflict ? `禁用目录中已存在同名目录：${dest}` : undefined,
        valid: !conflict,
        fileStats: { added: 0, modified: 0, removed: 0 },
        hasFileChanges: false,
        hasContentPreview: false
      })
    }
  }

  if (proposal.kind === 'enable') {
    const skill = findSkill(scan, proposal.skillId)
    if (!skill) {
      return emptyContext(
        `启用技能（${proposal.skillId}）`,
        '把技能从禁用目录移回生效目录。',
        '找不到目标技能（可能已被删除或移动），请取消后刷新并重新操作。'
      )
    }
    const title = `启用技能：${skill.name}（移回生效目录）`
    if (skill.enabled) {
      return emptyContext(title, '把技能从禁用目录移回生效目录。', '技能已经处于启用状态，无需再次启用。')
    }
    const issues = analyzeSkillContent(skill.content, { dirName: skill.dirName })
    if (skill.disabledLocation === 'legacy-file') {
      const dest = path.join(skill.dirPath, 'SKILL.md')
      const conflict = Boolean(lstatSafe(dest))
      return {
        summary: summarize({
          title: `启用技能：${skill.name}（兼容旧停用文件）`,
          description: '把旧机制的 SKILL.md.disabled 重命名回 SKILL.md（仅对新会话生效）。',
          details: [`恢复文件：${dest}`, `来源：${skill.filePath}`],
          issues,
          blocking: false,
          stale: conflict,
          staleReason: conflict ? '目录内同时存在 SKILL.md 与 SKILL.md.disabled，无法启用。' : undefined,
          valid: !conflict,
          fileStats: { added: 0, modified: 0, removed: 0 },
          hasFileChanges: false,
          hasContentPreview: false
        })
      }
    }
    const activeRoot =
      skill.source === 'global'
        ? config.globalSkillsDir
        : (scan.bots.find((bot) => bot.id === skill.botId)?.skillsDir ?? '')
    const dest = path.join(activeRoot, skill.dirName)
    const conflict = Boolean(lstatSafe(dest))
    return {
      summary: summarize({
        title,
        description: '把整个技能目录从禁用目录移回生效目录并记录启用版本（仅对新会话生效）。',
        details: [`来源：${skill.dirPath}`, `生效目录：${dest}`],
        issues,
        blocking: false,
        stale: conflict,
        staleReason: conflict ? `生效目录中已存在同名技能目录：${dest}` : undefined,
        valid: !conflict,
        fileStats: { added: 0, modified: 0, removed: 0 },
        hasFileChanges: false,
        hasContentPreview: false
      })
    }
  }

  if (proposal.kind === 'delete') {
    const skill = findSkill(scan, proposal.skillId)
    if (!skill) {
      return emptyContext(
        `删除技能（${proposal.skillId}）`,
        '把技能目录移入回收站。',
        '找不到目标技能（可能已被删除或移动），请取消后刷新并重新操作。'
      )
    }
    const root = path.dirname(skill.dirPath)
    const issues = analyzeSkillContent(skill.content, { dirName: skill.dirName })
    return {
      summary: summarize({
        title: `删除技能：${skill.name}（移入回收站）`,
        description:
          '不硬删除：把整个技能目录移动到回收站（.trash）并保留版本历史，可在回收站恢复；仅对新会话生效。',
        details: [
          `待删除目录：${skill.dirPath}`,
          `回收站目录：${path.join(root, '.trash')}`,
          '发布前自动快照当前整目录并记录删除版本。'
        ],
        issues,
        blocking: false,
        stale: false,
        valid: true,
        fileStats: { added: 0, modified: 0, removed: 0 },
        hasFileChanges: false,
        hasContentPreview: false
      })
    }
  }

  if (proposal.kind === 'rollback') {
    const skill = findSkill(scan, proposal.skillId)
    if (!skill) {
      return emptyContext(
        `回退技能（${proposal.skillId}）`,
        '整目录还原到指定版本。',
        '找不到目标技能（可能已被删除或移动），请取消后刷新并重新操作。'
      )
    }
    const versions = await loadStoredVersions(store, skill.id)
    const index = versions.findIndex((version) => version.id === proposal.versionId)
    if (index === -1) {
      return emptyContext(
        `回退技能：${skill.name}`,
        '整目录还原到指定版本。',
        '找不到目标版本（历史可能已变化），请取消后刷新并重新操作。'
      )
    }
    await storeBlobsForFiles(store.blobs, skill.files, skill.contents)
    const version = versions[index]
    const targetText = (await readSkillText(store.blobs, version.files)).text ?? ''
    const issues = analyzeSkillContent(targetText, { dirName: skill.dirName })
    const delta = diffTreeFiles(skill.files, version.files)
    const same = skill.treeHash === version.treeHash
    return {
      summary: summarize({
        title: `回退技能：${skill.name} → v${index + 1}（整目录还原）`,
        description:
          '回退会先自动快照当前整棵目录，再把 SKILL.md 与全部资源文件还原到该版本（修改/新增恢复、多余文件删除）；仅对新会话生效。',
        details: [
          `目标版本：v${index + 1}${version.note ? ` · ${version.note}` : ''}`,
          `目标目录树：${version.treeHash.slice(0, 10)}（${version.files.length} 个文件）`
        ],
        issues,
        blocking: false,
        stale: same,
        staleReason: same ? '当前目录内容与该版本一致，无需回退。' : undefined,
        valid: !same,
        fileStats: {
          added: delta.added.length,
          modified: delta.modified.length,
          removed: delta.removed.length
        },
        hasFileChanges: delta.added.length + delta.modified.length + delta.removed.length > 0,
        hasContentPreview: false
      }),
      filePage: (offset, limit) =>
        buildFileChangePage({
          fromFiles: skill.files,
          toFiles: version.files,
          blobs: store.blobs,
          offset,
          limit,
          omitSkillDiff: true
        }),
      skillDiff: async () => (same ? null : buildSkillDiff(skill.content, targetText))
    }
  }

  if (proposal.kind === 'session-commit') {
    const skill = findSkill(scan, proposal.skillId)
    const title = `完成修改会话：${skill?.name ?? proposal.skillId}（删除标记并记录 1 个版本）`
    if (!skill) {
      return emptyContext(
        title,
        '结束显式修改会话并记录版本。',
        '找不到目标技能（可能已被删除或移动），请取消后刷新并重新操作。'
      )
    }
    const stored = await loadStoredSession(store, skill.id)
    if (!skill.sessionMarker.present && !(stored && stored.open)) {
      return emptyContext(
        title,
        '结束显式修改会话并记录版本。',
        '当前没有进行中的修改会话（标记文件已不存在），请取消后刷新并重新操作。'
      )
    }
    const descriptor = sessionDescriptor({
      author: skill.sessionMarker.author ?? stored?.author,
      note: skill.sessionMarker.note ?? stored?.note
    })
    const versions = await loadStoredVersions(store, skill.id)
    const last = versions[versions.length - 1]
    await storeBlobsForFiles(store.blobs, skill.files, skill.contents)
    if (!last) {
      return {
        summary: summarize({
          title,
          description:
            '删除 .skill-edit.json 标记，并把当前整棵目录记为第一条版本（会话提交）；进行中的检查点会被清理。',
          details: [
            `会话：${descriptor}`,
            `当前目录树：${skill.treeHash.slice(0, 10)}（${skill.files.length} 个文件）`,
            '该技能此前没有任何版本：结束后直接记录为第一条版本。'
          ],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: { added: skill.files.length, modified: 0, removed: 0 },
          hasFileChanges: true,
          hasContentPreview: false
        }),
        filePage: (offset, limit) =>
          buildFileChangePage({
            fromFiles: [],
            toFiles: skill.files,
            blobs: store.blobs,
            offset,
            limit,
            omitSkillDiff: true
          }),
        skillDiff: async () => buildSkillDiff('', skill.content)
      }
    }
    if (last.treeHash === skill.treeHash) {
      return {
        summary: summarize({
          title,
          description: '内容与最新版本一致：发布后只删除标记并结束会话，不记录新版本。',
          details: [
            `会话：${descriptor}`,
            `最新版本：v${versions.length}（${last.treeHash.slice(0, 10)}）`
          ],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: { added: 0, modified: 0, removed: 0 },
          hasFileChanges: false,
          hasContentPreview: false
        })
      }
    }
    const delta = diffTreeFiles(last.files, skill.files)
    const lastText = (await readSkillText(store.blobs, last.files)).text ?? ''
    return {
      summary: summarize({
        title,
        description:
          '删除 .skill-edit.json 标记，仅把最终净差异记录为 1 个版本（origin=session），并清理检查点与会话状态。',
        details: [
          `会话：${descriptor}`,
          `最新版本：v${versions.length}（${last.treeHash.slice(0, 10)}）`,
          `净差异：${delta.added.length + delta.modified.length + delta.removed.length} 个文件`
        ],
        issues: [],
        blocking: false,
        stale: false,
        valid: true,
        fileStats: {
          added: delta.added.length,
          modified: delta.modified.length,
          removed: delta.removed.length
        },
        hasFileChanges: delta.added.length + delta.modified.length + delta.removed.length > 0,
        hasContentPreview: false
      }),
      filePage: (offset, limit) =>
        buildFileChangePage({
          fromFiles: last.files,
          toFiles: skill.files,
          blobs: store.blobs,
          offset,
          limit,
          omitSkillDiff: true
        }),
      skillDiff: async () => buildSkillDiff(lastText, skill.content)
    }
  }

  if (proposal.kind === 'session-abandon') {
    const skill = findSkill(scan, proposal.skillId)
    const title = `放弃修改会话：${skill?.name ?? proposal.skillId}（删除标记并还原）`
    if (!skill) {
      return emptyContext(
        title,
        '放弃显式修改会话。',
        '找不到目标技能（可能已被删除或移动），请取消后刷新并重新操作。'
      )
    }
    const stored = await loadStoredSession(store, skill.id)
    if (!skill.sessionMarker.present && !(stored && stored.open)) {
      return emptyContext(
        title,
        '放弃显式修改会话。',
        '当前没有进行中的修改会话（标记文件已不存在），请取消后刷新并重新操作。'
      )
    }
    const descriptor = sessionDescriptor({
      author: skill.sessionMarker.author ?? stored?.author,
      note: skill.sessionMarker.note ?? stored?.note
    })
    const versions = await loadStoredVersions(store, skill.id)
    const last = versions[versions.length - 1]
    if (!last) {
      return {
        summary: summarize({
          title,
          description:
            '删除 .skill-edit.json 标记并结束会话。该技能没有任何历史版本：保守处理，不删除、不还原、不记录任何文件。',
          details: [
            `会话：${descriptor}`,
            '无历史版本：当前磁盘内容保留为未记录改动；如需留存可到「版本与变更」手动记录为新版本。'
          ],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: { added: 0, modified: 0, removed: 0 },
          hasFileChanges: false,
          hasContentPreview: false
        })
      }
    }
    const same = last.treeHash === skill.treeHash
    if (same) {
      return {
        summary: summarize({
          title,
          description: `删除 .skill-edit.json 标记并结束会话；当前目录已与最新版本 v${versions.length} 一致，无需还原，不记录版本。`,
          details: [`会话：${descriptor}`, `最新版本：v${versions.length}（${last.treeHash.slice(0, 10)}）`],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: { added: 0, modified: 0, removed: 0 },
          hasFileChanges: false,
          hasContentPreview: false
        })
      }
    }
    await storeBlobsForFiles(store.blobs, skill.files, skill.contents)
    const delta = diffTreeFiles(skill.files, last.files)
    const lastText = (await readSkillText(store.blobs, last.files)).text ?? ''
    return {
      summary: summarize({
        title,
        description: `删除 .skill-edit.json 标记，并把整个技能目录还原到最新版本 v${versions.length}（放弃会话期间的修改，不新增版本）。`,
        details: [
          `会话：${descriptor}`,
          `恢复到最新版本：v${versions.length}（${last.treeHash.slice(0, 10)}，${last.files.length} 个文件）`
        ],
        issues: [],
        blocking: false,
        stale: false,
        valid: true,
        fileStats: {
          added: delta.added.length,
          modified: delta.modified.length,
          removed: delta.removed.length
        },
        hasFileChanges: delta.added.length + delta.modified.length + delta.removed.length > 0,
        hasContentPreview: false
      }),
      filePage: (offset, limit) =>
        buildFileChangePage({
          fromFiles: skill.files,
          toFiles: last.files,
          blobs: store.blobs,
          offset,
          limit,
          omitSkillDiff: true
        }),
      skillDiff: async () => buildSkillDiff(skill.content, lastText)
    }
  }

  if (proposal.kind === 'checkpoint-restore') {
    const skill = findSkill(scan, proposal.skillId)
    const title = `恢复检查点：${skill?.name ?? proposal.skillId}（会话进行中）`
    if (!skill) {
      return emptyContext(
        title,
        '把技能目录恢复到当前修改会话的检查点。',
        '找不到目标技能（可能已被删除或移动），请取消后刷新并重新操作。'
      )
    }
    const stored = await loadStoredSession(store, skill.id)
    if (!skill.sessionMarker.present || !stored || !stored.open) {
      return emptyContext(
        title,
        '把技能目录恢复到当前修改会话的检查点。',
        '当前没有进行中的修改会话（标记已消失），请取消后刷新并重新操作。'
      )
    }
    const checkpoint = proposal.checkpoint
    let snapshotFiles: TreeFile[] = []
    let checkpointText = ''
    try {
      const snapshot = await loadSessionCheckpointSnapshot(store, checkpoint)
      snapshotFiles = snapshot.files
      const skillBlob = snapshot.contents[checkpoint.hash]
      if (skillBlob && skillBlob.encoding === 'utf8') checkpointText = skillBlob.data
      else checkpointText = (await readSkillText(store.blobs, snapshot.files)).text ?? ''
    } catch (error) {
      return emptyContext(title, '把技能目录恢复到当前修改会话的检查点。', errorMessage(error))
    }
    const same = skill.treeHash === checkpoint.treeHash
    await storeBlobsForFiles(store.blobs, skill.files, skill.contents)
    const delta = diffTreeFiles(skill.files, snapshotFiles)
    return {
      summary: summarize({
        title,
        description:
          '把整个技能目录恢复到进行中会话的检查点内容（不记录版本、不删除 .skill-edit.json 标记，会话继续进行）。',
        details: [
          `检查点：${new Date(checkpoint.at).toISOString()} · ${checkpoint.fileCount} 个文件 · 目录树 ${checkpoint.treeHash.slice(0, 10)}`,
          `当前目录树：${skill.treeHash.slice(0, 10)}`
        ],
        issues: [],
        blocking: false,
        stale: same,
        staleReason: same ? '当前技能目录内容已与检查点一致，无需恢复。' : undefined,
        valid: !same,
        fileStats: {
          added: delta.added.length,
          modified: delta.modified.length,
          removed: delta.removed.length
        },
        hasFileChanges: delta.added.length + delta.modified.length + delta.removed.length > 0,
        hasContentPreview: false
      }),
      filePage: (offset, limit) =>
        buildFileChangePage({
          fromFiles: skill.files,
          toFiles: snapshotFiles,
          blobs: store.blobs,
          offset,
          limit,
          omitSkillDiff: true
        }),
      skillDiff: async () => (same ? null : buildSkillDiff(skill.content, checkpointText))
    }
  }

  // restore
  const trash = await loadTrash(store)
  const entry = trash.find((item) => item.trashId === proposal.trashId)
  if (!entry) {
    return emptyContext(
      '恢复技能（从回收站）',
      '把回收站中的技能移回原位置。',
      '回收站记录已不存在（可能已恢复或丢弃），请取消后刷新并重新操作。'
    )
  }
  const backupExists = Boolean(lstatSafe(entry.trashPath))
  const occupied = Boolean(lstatSafe(entry.originalPath))
  let issues: RiskIssue[] = []
  try {
    const activeFile = path.join(entry.trashPath, 'SKILL.md')
    const disabledFile = path.join(entry.trashPath, 'SKILL.md.disabled')
    const source = lstatSafe(activeFile) ? activeFile : lstatSafe(disabledFile) ? disabledFile : null
    if (source) {
      issues = analyzeSkillContent(fs.readFileSync(source, 'utf8'), {
        dirName: path.basename(entry.originalPath)
      })
    }
  } catch {
    issues = []
  }
  const staleReason = !backupExists
    ? '回收站中的备份目录已不存在。'
    : occupied
      ? `原位置已被占用：${entry.originalPath}`
      : undefined
  return {
    summary: summarize({
      title: `恢复技能：${entry.name}（从回收站）`,
      description: '把回收站中的整个技能目录移回原位置并记录恢复版本；仅对新会话生效。',
      details: [`备份目录：${entry.trashPath}`, `恢复到：${entry.originalPath}`],
      issues,
      blocking: false,
      stale: Boolean(staleReason),
      staleReason,
      valid: !staleReason,
      fileStats: { added: 0, modified: 0, removed: 0 },
      hasFileChanges: false,
      hasContentPreview: false
    })
  }
}

export async function buildProposalSummaries(
  config: RootConfig,
  store: StoreLike,
  proposals?: Proposal[],
  preScan?: ScanResult
): Promise<ProposalListItem[]> {
  const list = proposals ?? (await loadProposals(store))
  const scan = preScan ?? scanSkills(config)
  const out: ProposalListItem[] = []
  for (const proposal of list) {
    const context = await buildPreviewContext(config, store, scan, proposal)
    out.push({ ...proposal, preview: context.summary })
  }
  out.sort((a, b) => b.createdAt - a.createdAt)
  return out
}

async function buildProposalPreviewPageFromProposal(
  config: RootConfig,
  store: StoreLike,
  proposal: Proposal,
  fileOffset?: number,
  fileLimit?: number
): Promise<ProposalPreviewPage> {
  const scan = scanSkills(config)
  const context = await buildPreviewContext(config, store, scan, proposal)
  const limit = clampInt(fileLimit, 1, DIFF_PAGE_MAX, DIFF_PAGE_DEFAULT)
  const offset = clampInt(fileOffset, 0, Number.MAX_SAFE_INTEGER, 0)
  const page = context.filePage ? await context.filePage(offset, limit) : emptyPage(offset, limit)
  const skillDiff = context.skillDiff ? await context.skillDiff() : null
  return {
    id: proposal.id,
    ...context.summary,
    fileChanges: page.fileChanges,
    fileOffset: page.fileOffset,
    fileLimit: page.fileLimit,
    fileTotal: page.fileTotal,
    hasMoreFiles: page.hasMoreFiles,
    skillDiff,
    ...(context.contentPreview !== undefined
      ? {
          contentPreview: context.contentPreview,
          contentPreviewTruncated: Boolean(context.contentPreviewTruncated)
        }
      : {})
  }
}

/** Builds one bounded page of a proposal's full preview (file changes page + SKILL.md diff). */
export async function getProposalPreviewPage(
  config: RootConfig,
  store: StoreLike,
  id: string,
  fileOffset?: number,
  fileLimit?: number
): Promise<ProposalPreviewPage> {
  const list = await loadProposals(store)
  const proposal = list.find((item) => item.id === id)
  if (!proposal) {
    throw new SkillPanelError('not_found', '找不到待发布提案（可能已发布或丢弃，请刷新）。')
  }
  return buildProposalPreviewPageFromProposal(config, store, proposal, fileOffset, fileLimit)
}

/** Preview page for an in-memory prepared direct operation (no proposal storage involved). */
export async function getPreparedOperationPreviewPage(
  config: RootConfig,
  store: StoreLike,
  proposal: Proposal,
  fileOffset?: number,
  fileLimit?: number
): Promise<ProposalPreviewPage> {
  return buildProposalPreviewPageFromProposal(config, store, proposal, fileOffset, fileLimit)
}

/** Re-validates an in-memory direct operation against the live directory right before execution. */
export async function validatePreparedOperation(
  config: RootConfig,
  store: StoreLike,
  proposal: Proposal
): Promise<ProposalPreviewSummary> {
  const scan = scanSkills(config)
  const context = await buildPreviewContext(config, store, scan, proposal)
  return context.summary
}

export function proposalSkillCounts(proposals: ProposalListItem[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const proposal of proposals) {
    let skillId: string | null = null
    if (proposal.kind === 'share') skillId = proposal.sourceId
    else if (proposal.kind !== 'create' && proposal.kind !== 'import') skillId = proposal.skillId
    if (!skillId) continue
    counts.set(skillId, (counts.get(skillId) ?? 0) + 1)
  }
  return counts
}

// ---------------------------------------------------------------------------
// Publish
// ---------------------------------------------------------------------------

export type PublishProposalResult = {
  proposal: Proposal
  versionId?: string
  backupVersionId?: string
  message: string
}

/**
 * Runs the shared execution branch for an operation draft: fsops primitives validate and apply
 * the change while recording versions and rolling back where supported. Used by both legacy
 * proposal publishing and direct confirm-modal execution.
 */
export async function executePreparedOperation(
  config: RootConfig,
  store: StoreLike,
  proposal: Proposal,
  noteInput: string | undefined,
  now: number
): Promise<OperationExecuteResult> {
  const note = ((noteInput && noteInput.trim() !== '' ? noteInput : proposal.note) ?? '').trim()
  let versionId: string | undefined
  let backupVersionId: string | undefined
  let message = ''

  if (proposal.kind === 'edit') {
    const result = await publishEditForSkill(
      config,
      store,
      {
        skillId: proposal.skillId,
        baseHash: proposal.baseHash,
        baseTreeHash: proposal.baseTreeHash,
        content: proposal.content,
        note
      },
      now
    )
    versionId = result.version.id
    backupVersionId = result.backupVersion?.id
    message = `编辑草稿已发布到生效目录`
  } else if (proposal.kind === 'create') {
    const content = createContentFor(proposal)
    const errors = blockingIssues(analyzeSkillContent(content, { dirName: proposal.dirName }))
    if (errors.length > 0) {
      throw new SkillPanelError(
        'invalid_params',
        `新建内容未通过风险检查：${errors.map((issue) => issue.message).join('；')}`
      )
    }
    const result = await createSkillWithVersion(
      config,
      store,
      {
        scope: proposal.scope,
        botId: proposal.botId,
        dirName: proposal.dirName,
        name: proposal.name,
        description: proposal.description,
        content: proposal.content,
        note
      },
      now
    )
    versionId = result.version.id
    message = `已新建技能 ${result.skillId}`
  } else if (proposal.kind === 'import') {
    const files = await loadImportProposalFiles(store, proposal)
    const contents = await loadBlobsForFiles(store.blobs, files)
    const result = await publishImportSkill(
      config,
      store,
      {
        scope: proposal.scope,
        botId: proposal.botId,
        dirName: proposal.dirName,
        name: proposal.name,
        description: proposal.description,
        files,
        contents,
        sourceKind: proposal.sourceKind,
        sourcePath: proposal.sourcePath,
        note
      },
      now
    )
    versionId = result.version.id
    message = `已导入技能 ${result.skillId}（${result.fileCount} 个文件）`
  } else if (proposal.kind === 'share') {
    const source = resolveSkill(config, proposal.sourceId)
    const errors = blockingIssues(analyzeSkillContent(source.content, { dirName: source.dirName }))
    if (errors.length > 0) {
      throw new SkillPanelError(
        'invalid_params',
        `源技能未通过风险检查：${errors.map((issue) => issue.message).join('；')}`
      )
    }
    const result = await shareSkill(
      config,
      store,
      {
        sourceId: proposal.sourceId,
        targetBotId: proposal.targetBotId,
        mode: proposal.mode,
        note
      },
      now
    )
    versionId = result.version.id
    message = `已共享为 ${result.targetSkillId}（${proposal.mode === 'symlink' ? '软链接' : '复制'}）`
  } else if (proposal.kind === 'disable') {
    const result = await disableSkill(config, store, proposal.skillId, now, note)
    versionId = result.version.id
    backupVersionId = result.backupVersion?.id
    message = `已停用并移入禁用目录：${result.disabledPath}`
  } else if (proposal.kind === 'enable') {
    const result = await enableSkill(config, store, proposal.skillId, now, note)
    versionId = result.version.id
    backupVersionId = result.backupVersion?.id
    message = `已启用：${result.enabledPath}`
  } else if (proposal.kind === 'delete') {
    const result = await deleteSkill(config, store, proposal.skillId, now, note)
    versionId = result.version.id
    backupVersionId = result.backupVersion?.id
    message = `已移入回收站（${result.entry.trashId}），可在回收站恢复`
  } else if (proposal.kind === 'rollback') {
    const result = await rollbackSkill(
      config,
      store,
      { id: proposal.skillId, versionId: proposal.versionId, note },
      now
    )
    versionId = result.version.id
    backupVersionId = result.backupVersion?.id
    message = `已回退到 ${result.targetLabel}（整目录还原）`
  } else if (proposal.kind === 'restore') {
    const result = await restoreTrash(config, store, proposal.trashId, now, note)
    versionId = result.version?.id
    message = `已恢复技能 ${result.skillId}`
  } else if (proposal.kind === 'session-commit') {
    const result = await commitSkillSession(config, store, proposal.skillId, note, now)
    versionId = result.version?.id
    message = result.message
  } else if (proposal.kind === 'session-abandon') {
    const result = await abandonSkillSession(config, store, proposal.skillId, now)
    message = result.message
  } else if (proposal.kind === 'checkpoint-restore') {
    const result = await restoreSessionCheckpoint(
      config,
      store,
      proposal.skillId,
      proposal.checkpoint,
      now
    )
    message = result.message
  }

  return {
    id: proposal.id,
    kind: proposal.kind,
    versionId,
    backupVersionId,
    message
  }
}

/**
 * Executes a legacy stored proposal: re-validates preconditions on the live directory, snapshots
 * the current tree when needed, performs the change and records a version; only then removes it.
 */
export async function publishProposal(
  config: RootConfig,
  store: StoreLike,
  input: { id: string; note?: string },
  now: number
): Promise<PublishProposalResult> {
  const list = await loadProposals(store)
  const proposal = list.find((item) => item.id === input.id)
  if (!proposal) {
    throw new SkillPanelError('not_found', '找不到待发布提案（可能已发布或丢弃，请刷新）。')
  }
  const result = await executePreparedOperation(config, store, proposal, input.note, now)
  await saveProposals(
    store,
    list.filter((item) => item.id !== proposal.id)
  )
  return { proposal, ...result }
}
