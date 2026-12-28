// No build step: Orca strips the types and compiles the JSX when the panel loads.
// All data comes from src/worker.ts through `plugin.request`; every mutation goes through a
// two-step confirmation (src/panel.tsx is read-only until the person confirms).
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Input,
  KeyValue,
  List,
  ListItem,
  Markdown,
  plugin,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Spinner,
  Stack,
  Tabs,
  Tab,
  Text,
  Textarea,
  Tree,
  update,
  type IconName,
  type OrcaNode,
  type PanelContext,
  type Tone,
  type TreeItem
} from 'orca'
import { relationSourceNotes } from './core/relationNotes'
import { analyzeSkillContent } from './core/risk'
import type {
  DiffResponse,
  DiffResult,
  DraftInfo,
  FileChange,
  Provenance,
  RefreshResult,
  Relation,
  RelationType,
  RiskIssue,
  ShareMode,
  SharingGroup,
  SkillDetail,
  SkillSource,
  SkillSummary,
  TrashEntry,
  VersionOrigin,
  VersionSummary
} from './types'

// ---------------------------------------------------------------------------
// Panel state (atoms; keyed ones survive hot reloads)
// ---------------------------------------------------------------------------

const tabAtom = atom('sp.tab', 'skills')
const stateAtom = atom<RefreshResult | null>(null)
const initialLoadingAtom = atom(true)
const refreshingAtom = atom(false)
const busyAtom = atom<string | null>(null)
const errorAtom = atom<string | null>(null)
const noticeAtom = atom<string | null>(null)
const confirmAtom = atom<ConfirmAction | null>(null)

const selectedSkillIdAtom = atom<string | null>(null)
const detailAtom = atom<SkillDetail | null>(null)
const detailLoadingAtom = atom(false)
const skillFilterAtom = atom('sp.skillFilter', 'all')
const skillSearchAtom = atom('sp.skillSearch', '')
const contentModeAtom = atom('sp.contentMode', 'rendered')
const editDraftAtom = atom<EditDraft | null>(null)
const createOpenAtom = atom('sp.createOpen', false)
function emptyCreateForm(): CreateForm {
  return { scope: 'global', botId: '', dirName: '', name: '', description: '', content: '' }
}

const createFormAtom = atom<CreateForm>('sp.createForm', emptyCreateForm())

const historySkillIdAtom = atom<string | null>(null)
const historyDetailAtom = atom<SkillDetail | null>(null)
const historyLoadingAtom = atom(false)
const historyDiffBaseAtom = atom('')
const historyDiffTargetAtom = atom('')
const historyDiffAtom = atom<{ skillId: string; response: DiffResponse } | null>(null)
const historyNoteVersionAtom = atom<string | null>(null)
const historyNoteDraftAtom = atom('')
const pendingNoteAtom = atom('')

const shareSourceAtom = atom('')
const shareTargetAtom = atom('')
const shareModeAtom = atom<ShareMode>('sp.shareMode', 'symlink')

const graphNodeAtom = atom<string | null>(null)
const graphPairAtom = atom<{ a: string; b: string } | null>(null)
const graphFilterAtom = atom('sp.graphFilter', 'all')
const graphExpandedAtom = atom<{ root: string; keys: string[] }>('sp.graphExpanded', {
  root: '',
  keys: []
})

type EditDraft = { skillId: string; baseHash: string; baseTreeHash: string; content: string; note: string }

type CreateForm = {
  scope: SkillSource
  botId: string
  dirName: string
  name: string
  description: string
  content: string
}

type ConfirmAction =
  | {
      kind: 'saveDraft'
      skillId: string
      baseHash: string
      baseTreeHash: string
      content: string
      note: string
      label: string
    }
  | {
      kind: 'publish'
      skillId: string
      skillName: string
      note: string
      issues: RiskIssue[]
      diff: DiffResult | null
      label: string
    }
  | { kind: 'discardDraft'; skillId: string; skillName: string; label: string }
  | { kind: 'toggle'; skillId: string; enabled: boolean; label: string }
  | { kind: 'delete'; skillId: string; label: string }
  | {
      kind: 'rollback'
      skillId: string
      versionId: string
      versionLabel: string
      note: string
      label: string
    }
  | { kind: 'record'; skillId: string; note: string; label: string }
  | { kind: 'annotate'; skillId: string; versionId: string; note: string; label: string }
  | {
      kind: 'create'
      label: string
      input: {
        scope: SkillSource
        botId?: string
        dirName: string
        name?: string
        description?: string
        content?: string
      }
    }
  | {
      kind: 'share'
      sourceId: string
      targetBotId: string
      mode: ShareMode
      label: string
    }
  | { kind: 'restore'; trashId: string; label: string }

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

const RELATION_TYPE_ORDER: RelationType[] = [
  'mention',
  'shared-resource',
  'co-located',
  'shared-name'
]

const RELATION_META: Record<
  RelationType,
  { label: string; tone: Tone; symbol: string; icon: IconName }
> = {
  mention: { label: '提及/引用', tone: 'accent', symbol: '提', icon: 'file-text' },
  'shared-resource': { label: '共享资源', tone: 'success', symbol: '资', icon: 'file' },
  'co-located': { label: '同 bot 共现', tone: 'neutral', symbol: '共', icon: 'bot' },
  'shared-name': { label: '同名共享', tone: 'warning', symbol: '名', icon: 'link' }
}

const ORIGIN_LABELS: Record<VersionOrigin, string> = {
  baseline: '基线快照',
  edit: '编辑保存',
  external: '外部修改',
  rollback: '回退',
  backup: '自动保留',
  create: '新建',
  import: '共享导入',
  manual: '手动记录',
  publish: '发布生效'
}

function originTone(origin: VersionOrigin): Tone {
  if (origin === 'rollback') return 'warning'
  if (origin === 'external') return 'warning'
  if (origin === 'edit' || origin === 'create' || origin === 'publish') return 'accent'
  if (origin === 'import') return 'success'
  return 'neutral'
}

function sourceLabel(skill: {
  source: SkillSource
  botName?: string
  botId?: string
}): string {
  if (skill.source === 'global') return '全局'
  return `bot：${skill.botName ?? skill.botId ?? ''}`
}

function nodeShortName(skill: { name: string; source: SkillSource; botName?: string; botId?: string }): string {
  if (skill.source === 'global') return skill.name
  return `${skill.name}@${skill.botName ?? skill.botId ?? 'bot'}`
}

function truncate(text: string, max = 60): string {
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

function formatTime(at: number): string {
  try {
    return new Date(at).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(at)
  }
}

function describeError(error: unknown): string {
  if (error && typeof error === 'object') {
    const record = error as { message?: unknown; code?: unknown }
    const message = typeof record.message === 'string' ? record.message : String(error)
    if (typeof record.code === 'string' && record.code !== 'action_failed') {
      return `${message}（${record.code}）`
    }
    return message
  }
  return String(error)
}

function namesOf(state: RefreshResult): (id: string) => string {
  const map = new Map(state.skills.map((skill) => [skill.id, skill.name]))
  return (id: string) => map.get(id) ?? id
}

function localPairKey(x: string, y: string): string {
  return x <= y ? `${x}\u0000${y}` : `${y}\u0000${x}`
}

function relationTone(type: RelationType): Tone {
  return RELATION_META[type].tone
}

// ---------------------------------------------------------------------------
// Worker calls
// ---------------------------------------------------------------------------

async function refreshAll(options?: { silent?: boolean }): Promise<RefreshResult | null> {
  if (!options?.silent) set(refreshingAtom, true)
  const previous = read(stateAtom)
  try {
    const result = await plugin.request('skills.refresh')
    set(stateAtom, result)
    set(errorAtom, null)
    set(initialLoadingAtom, false)

    const selected = read(selectedSkillIdAtom)
    if (selected) {
      if (result.skills.some((skill) => skill.id === selected)) void loadDetail(selected, true)
      else {
        set(selectedSkillIdAtom, null)
        set(detailAtom, null)
        set(editDraftAtom, null)
      }
    } else if (previous === null && result.skills.length > 0) {
      const first = result.skills[0]
      set(selectedSkillIdAtom, first.id)
      void loadDetail(first.id)
    }

    const historyId = read(historySkillIdAtom)
    if (historyId && !result.skills.some((skill) => skill.id === historyId)) {
      set(historySkillIdAtom, null)
      set(historyDetailAtom, null)
      set(historyDiffAtom, null)
    }
    const shareSrc = read(shareSourceAtom)
    if (shareSrc && !result.skills.some((skill) => skill.id === shareSrc)) {
      set(shareSourceAtom, '')
    }
    const graphId = read(graphNodeAtom)
    if (graphId && !result.skills.some((skill) => skill.id === graphId)) {
      set(graphNodeAtom, null)
      set(graphPairAtom, null)
    }

    if (result.baselineCreated > 0) {
      set(noticeAtom, `已为 ${result.baselineCreated} 个技能建立基线快照（首次扫描自动创建）。`)
    } else if (result.externalRecorded > 0) {
      set(noticeAtom, `检测到 ${result.externalRecorded} 个技能有外部改动，已自动记录为新版本。`)
    }
    return result
  } catch (error) {
    set(errorAtom, `刷新失败：${describeError(error)}`)
    set(initialLoadingAtom, false)
    return null
  } finally {
    set(refreshingAtom, false)
  }
}

async function loadDetail(id: string, silent = false): Promise<void> {
  if (!silent) set(detailLoadingAtom, true)
  try {
    const detail = await plugin.request('skills.detail', { id })
    if (read(selectedSkillIdAtom) === id) set(detailAtom, detail)
  } catch (error) {
    set(errorAtom, `读取技能详情失败：${describeError(error)}`)
  } finally {
    set(detailLoadingAtom, false)
  }
}

async function loadHistoryDetail(id: string, resetSelection: boolean): Promise<void> {
  set(historyLoadingAtom, true)
  try {
    const detail = await plugin.request('skills.detail', { id })
    if (read(historySkillIdAtom) !== id) return
    set(historyDetailAtom, detail)
    if (resetSelection) {
      const versions = detail.versions
      if (versions.length >= 2) {
        set(historyDiffBaseAtom, versions[versions.length - 2].id)
        set(historyDiffTargetAtom, versions[versions.length - 1].id)
      } else if (versions.length === 1) {
        set(historyDiffBaseAtom, versions[0].id)
        set(historyDiffTargetAtom, 'current')
      } else {
        set(historyDiffBaseAtom, '')
        set(historyDiffTargetAtom, '')
      }
      set(historyDiffAtom, null)
      set(historyNoteVersionAtom, null)
      set(pendingNoteAtom, '')
    }
  } catch (error) {
    set(errorAtom, `读取版本历史失败：${describeError(error)}`)
  } finally {
    set(historyLoadingAtom, false)
  }
}

async function runWrite(
  label: string,
  action: () => Promise<string | null | undefined>
): Promise<void> {
  set(busyAtom, label)
  set(errorAtom, null)
  try {
    const message = await action()
    if (message) set(noticeAtom, message)
    await refreshAll({ silent: true })
    const selected = read(selectedSkillIdAtom)
    if (selected) await loadDetail(selected, true)
    const historyId = read(historySkillIdAtom)
    if (historyId) await loadHistoryDetail(historyId, false)
  } catch (error) {
    set(errorAtom, `${label}失败：${describeError(error)}`)
  } finally {
    set(busyAtom, null)
    set(confirmAtom, null)
  }
}

function selectSkill(id: string): void {
  set(selectedSkillIdAtom, id)
  set(editDraftAtom, null)
  set(detailAtom, null)
  set(noticeAtom, null)
  set(confirmAtom, null)
  void loadDetail(id)
}

function startEdit(skill: SkillSummary): void {
  const detail = read(detailAtom)
  const current = detail && detail.summary.id === skill.id ? detail : null
  set(editDraftAtom, {
    skillId: skill.id,
    baseHash: current?.summary.hash ?? skill.hash,
    baseTreeHash: current?.summary.treeHash ?? skill.treeHash,
    content: current?.draft?.content ?? current?.content ?? '',
    note: current?.draft?.note ?? ''
  })
  set(confirmAtom, null)
}

function requestPublishDraft(skill: SkillSummary, detail: SkillDetail): void {
  const draft = detail.draft
  if (!draft) {
    set(errorAtom, '当前没有待发布的草稿。')
    return
  }
  const errors = draft.issues.filter((issue) => issue.level === 'error')
  if (errors.length > 0) {
    set(errorAtom, `草稿未通过风险检查，不能发布：${errors.map((issue) => issue.message).join('；')}`)
    return
  }
  if (!draft.baseMatchesActive) {
    set(errorAtom, '生效目录内容在草稿保存后已变化，草稿基准已过期；请先继续编辑并保存草稿（以当前生效内容为基准），或丢弃草稿。')
    return
  }
  set(errorAtom, null)
  set(confirmAtom, {
    kind: 'publish',
    skillId: skill.id,
    skillName: skill.name,
    note: draft.note,
    issues: draft.issues,
    diff: draft.diff,
    label: `发布「${skill.name}」的草稿到生效目录`
  })
}

function requestDiscardDraft(skill: SkillSummary): void {
  set(confirmAtom, {
    kind: 'discardDraft',
    skillId: skill.id,
    skillName: skill.name,
    label: `丢弃「${skill.name}」的草稿`
  })
}

function requestToggle(skill: SkillSummary): void {
  set(confirmAtom, {
    kind: 'toggle',
    skillId: skill.id,
    enabled: !skill.enabled,
    label: skill.enabled ? `停用「${skill.name}」` : `启用「${skill.name}」`
  })
}

function requestDelete(skill: SkillSummary): void {
  set(confirmAtom, { kind: 'delete', skillId: skill.id, label: `删除「${skill.name}」` })
}

function prepareShare(skillId: string): void {
  set(shareSourceAtom, skillId)
  set(confirmAtom, null)
  set(tabAtom, 'sharing')
}

function openHistory(skillId: string): void {
  set(confirmAtom, null)
  set(tabAtom, 'history')
  set(historySkillIdAtom, skillId)
  void loadHistoryDetail(skillId, true)
}

function selectGraphNode(id: string): void {
  set(graphNodeAtom, id)
  set(graphPairAtom, null)
}

async function runDiff(skillId: string): Promise<void> {
  const from = read(historyDiffBaseAtom)
  const to = read(historyDiffTargetAtom)
  if (!from || !to) {
    set(errorAtom, '请选择基准版本与对比版本。')
    return
  }
  set(busyAtom, '计算版本差异')
  set(errorAtom, null)
  try {
    const response = await plugin.request('history.diff', { id: skillId, from, to })
    set(historyDiffAtom, { skillId, response })
  } catch (error) {
    set(errorAtom, `对比失败：${describeError(error)}`)
  } finally {
    set(busyAtom, null)
  }
}

async function runPendingCheck(skillId: string): Promise<void> {
  await loadHistoryDetail(skillId, false)
  const detail = read(historyDetailAtom)
  if (!detail) return
  if (detail.pendingChange) {
    set(
      noticeAtom,
      detail.pendingFileChanges.length > 0
        ? `检测到未记录的文件变化（${detail.pendingFileChanges.length} 个文件），请查看下方差异。`
        : '检测到未记录的修改，请查看下方差异。'
    )
  } else if (detail.pendingResourcesChanged) set(noticeAtom, '仅资源文件与最新快照不一致。')
  else set(noticeAtom, '磁盘当前内容与最新快照一致。')
}

// ---------------------------------------------------------------------------
// Confirmation text and execution
// ---------------------------------------------------------------------------

function describeConfirm(action: ConfirmAction): string {
  const state = read(stateAtom)
  const skillName = (id: string) => state?.skills.find((skill) => skill.id === id)?.name ?? id
  switch (action.kind) {
    case 'saveDraft':
      return `将把编辑内容保存为「${skillName(action.skillId)}」的草稿：只写入插件存储，不修改生效目录，运行中的旧会话与新会话都不会读到它。之后还需要「发布草稿」才会写入生效目录（仅对新会话生效）。草稿以当前整棵技能目录为基准（目录树哈希 ${action.baseTreeHash.slice(0, 8)}）；变更说明：${action.note.trim() || '（无）'}。保存前会再次校验生效目录（SKILL.md 与资源文件）是否被外部修改。`
    case 'publish':
      return `将把草稿发布到「${action.skillName}」的生效目录（写入 SKILL.md，整目录快照包含 SKILL.md 与全部资源文件）。发布前会自动快照当前生效版本（若尚未快照），发布本身记录为新版本。发布只对新会话生效：运行中的旧会话不受影响，之后新启动的会话才会加载新版本；请确认下方风险检查与差异预览。`
    case 'discardDraft':
      return `将丢弃「${action.skillName}」已保存的草稿（只删除插件存储里的草稿，不影响生效目录与版本历史）。`
    case 'toggle':
      return action.enabled
        ? `将把「${skillName(action.skillId)}」的 SKILL.md.disabled 改回 SKILL.md，重新启用该技能（仅对新会话生效，运行中的旧会话不受影响）。`
        : `将把「${skillName(action.skillId)}」的 SKILL.md 重命名为 SKILL.md.disabled 以停用（可随时启用恢复，内容不会丢失；仅对新会话生效，运行中的旧会话不受影响）。`
    case 'delete':
      return `将把「${skillName(action.skillId)}」的整个目录移动到所在技能根目录的 .trash 回收站（不会硬删除），并自动保留当前版本快照。之后可在回收站中恢复；删除只对新会话生效。`
    case 'rollback':
      return `将把「${skillName(action.skillId)}」的整个技能目录回退到 ${action.versionLabel} 快照（SKILL.md 与全部资源文件：该版本中修改/新增的文件恢复，该版本不存在的文件会被删除）。回退前会自动快照当前目录（若尚未记录），回退本身也会记录为新版本。回退会立即写入生效目录，仅对新会话生效（运行中的旧会话不受影响）；已有草稿会保留但其基准可能变为过期。`
    case 'record':
      return `将把「${skillName(action.skillId)}」当前磁盘上的 SKILL.md 记录为新版本${action.note.trim() ? `，说明：${action.note.trim()}` : ''}（只更新版本快照，不修改生效目录）。`
    case 'annotate': {
      const detail = read(historyDetailAtom)
      const index = detail?.versions.findIndex((version) => version.id === action.versionId) ?? -1
      const label = index >= 0 ? `v${index + 1}` : action.versionId
      return `将把 ${label} 的变更说明更新为：${action.note.trim() || '（空）'}。`
    }
    case 'create': {
      const where =
        action.input.scope === 'global'
          ? '全局技能目录'
          : `bot「${state?.bots.find((bot) => bot.id === action.input.botId)?.name ?? action.input.botId ?? ''}」的 skills 目录`
      return `将在${where}创建目录「${action.input.dirName}」并写入初始 SKILL.md，同时记录初始版本快照（新建即生效，仅对新会话生效；运行中的旧会话不受影响）。目标已存在时会拒绝创建。`
    }
    case 'share': {
      const target = state?.bots.find((bot) => bot.id === action.targetBotId)
      const modeLabel = action.mode === 'symlink' ? '软链接' : '复制并记录来源'
      return `将把「${skillName(action.sourceId)}」以${modeLabel}方式共享到 bot「${target?.name ?? action.targetBotId}」的 skills 目录（${action.mode === 'symlink' ? '创建目录链接，内容始终与源一致' : '复制文件并记录来源'}）。共享写入目标 bot 的生效目录，仅对之后新开的会话生效；运行中的旧会话不受影响。目标已存在同名技能时会拒绝，不会覆盖。`
    }
    case 'restore':
      return `将把回收站中的「${action.label}」移回原位置。若原位置已被占用会拒绝恢复；恢复只对新会话生效。`
  }
}

function confirmTone(action: ConfirmAction): Tone {
  if (action.kind === 'delete') return 'danger'
  if (action.kind === 'rollback' || action.kind === 'toggle') return 'warning'
  return 'accent'
}

async function executeConfirm(): Promise<void> {
  const action = read(confirmAtom)
  if (!action) return
  if (action.kind === 'saveDraft') {
    await runWrite('保存草稿', async () => {
      await plugin.request('skills.saveDraft', {
        id: action.skillId,
        baseHash: action.baseHash,
        baseTreeHash: action.baseTreeHash,
        content: action.content,
        note: action.note
      })
      set(editDraftAtom, null)
      return '草稿已保存（仅插件存储，未发布，不影响生效目录）。请在草稿卡片中检查风险与差异后再发布。'
    })
  } else if (action.kind === 'publish') {
    await runWrite('发布草稿', async () => {
      const result = await plugin.request('skills.publishDraft', {
        id: action.skillId,
        note: action.note
      })
      set(editDraftAtom, null)
      set(historyDiffAtom, null)
      return result.backupVersionId
        ? `已发布到生效目录并记录为新版本（${result.versionId}）；发布前已自动快照当前生效版本（${result.backupVersionId}）。发布只对新会话生效，运行中的旧会话不受影响。`
        : `已发布到生效目录并记录为新版本（${result.versionId}）；当前生效版本此前已快照。发布只对新会话生效，运行中的旧会话不受影响。`
    })
  } else if (action.kind === 'discardDraft') {
    await runWrite('丢弃草稿', async () => {
      await plugin.request('skills.discardDraft', { id: action.skillId })
      set(editDraftAtom, null)
      return `已丢弃「${action.skillName}」的草稿，生效目录未变化。`
    })
  } else if (action.kind === 'toggle') {
    await runWrite(action.enabled ? '启用技能' : '停用技能', async () => {
      await plugin.request('skills.setEnabled', { id: action.skillId, enabled: action.enabled })
      return action.enabled ? '技能已启用（SKILL.md 已恢复）。' : '技能已停用（SKILL.md 已重命名为 SKILL.md.disabled，可随时启用）。'
    })
  } else if (action.kind === 'delete') {
    await runWrite('移入回收站', async () => {
      const result = await plugin.request('skills.delete', { id: action.skillId })
      if (read(selectedSkillIdAtom) === action.skillId) {
        set(selectedSkillIdAtom, null)
        set(detailAtom, null)
        set(editDraftAtom, null)
      }
      return `已移入回收站（${result.trashId}），可在「回收站」中恢复。`
    })
  } else if (action.kind === 'rollback') {
    await runWrite('回退版本', async () => {
      const result = await plugin.request('history.rollback', {
        id: action.skillId,
        versionId: action.versionId,
        note: action.note
      })
      set(historyDiffAtom, null)
      return result.backupVersionId
        ? `已回退到 ${action.versionLabel}；回退前已自动保留当前版本（${result.backupVersionId}），回退记录为新版本（${result.versionId}）。回退只对新会话生效，运行中的旧会话不受影响。`
        : `已回退到 ${action.versionLabel}，并记录为新版本（${result.versionId}）。回退只对新会话生效，运行中的旧会话不受影响。`
    })
  } else if (action.kind === 'record') {
    await runWrite('记录当前内容', async () => {
      const result = await plugin.request('history.recordCurrent', {
        id: action.skillId,
        note: action.note
      })
      set(pendingNoteAtom, '')
      return `已将当前磁盘内容记录为新版本（${result.version.id}，${versionOriginText(result.version.origin)}）。`
    })
  } else if (action.kind === 'annotate') {
    await runWrite('更新变更说明', async () => {
      await plugin.request('history.annotate', {
        id: action.skillId,
        versionId: action.versionId,
        note: action.note
      })
      set(historyNoteVersionAtom, null)
      return '变更说明已更新。'
    })
  } else if (action.kind === 'create') {
    await runWrite('新建技能', async () => {
      const result = await plugin.request('skills.create', {
        scope: action.input.scope,
        botId: action.input.botId,
        dirName: action.input.dirName,
        name: action.input.name,
        description: action.input.description,
        content: action.input.content,
        note: '新建技能'
      })
      set(createOpenAtom, false)
      set(createFormAtom, emptyCreateForm())
      set(selectedSkillIdAtom, result.id)
      set(detailAtom, null)
      await loadDetail(result.id, true)
      return `已创建技能「${result.id}」并记录初始版本。`
    })
  } else if (action.kind === 'share') {
    await runWrite('共享技能', async () => {
      const result = await plugin.request('sharing.share', {
        sourceId: action.sourceId,
        targetBotId: action.targetBotId,
        mode: action.mode
      })
      return `已共享为 ${result.targetSkillId}（${action.mode === 'symlink' ? '软链接' : '复制'}），目标路径：${result.targetPath}。`
    })
  } else if (action.kind === 'restore') {
    await runWrite('从回收站恢复', async () => {
      const result = await plugin.request('trash.restore', { trashId: action.trashId })
      return `已恢复到原位置：${result.skillId}。`
    })
  }
}

function versionOriginText(origin: VersionOrigin): string {
  return ORIGIN_LABELS[origin] ?? origin
}

// ---------------------------------------------------------------------------
// Root panel
// ---------------------------------------------------------------------------

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('skills.changed', () => {
      void refreshAll({ silent: true })
    })
  )
  void refreshAll()
}

export default function Panel() {
  const state = read(stateAtom)
  const loading = read(initialLoadingAtom)
  const refreshing = read(refreshingAtom)
  const busy = read(busyAtom)
  const error = read(errorAtom)
  const notice = read(noticeAtom)
  const tab = read(tabAtom)
  const confirm = read(confirmAtom)

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>技能面板</Heading>
        <Row gap="xs" align="center">
          {state ? <Badge tone="neutral">{state.skills.length} 个技能</Badge> : null}
          <IconButton
            icon="refresh"
            label="刷新扫描"
            tooltip="重新扫描技能目录并检测外部改动"
            variant="ghost"
            size="sm"
            disabled={busy !== null || refreshing}
            onPress={() => void refreshAll()}
          />
        </Row>
      </Row>

      {state ? (
        <Text muted size="xs">
          扫描目录：全局 {state.roots.globalSkillsDir} · Bot {state.roots.botsDir}
          {' · '}上次扫描 {formatTime(state.scannedAt)}
        </Text>
      ) : null}

      {loading ? (
        <Row gap="xs" align="center">
          <Spinner label="正在扫描技能" />
          <Text muted size="sm">正在扫描技能目录并建立基线快照…</Text>
        </Row>
      ) : null}

      {busy !== null ? (
        <Row gap="xs" align="center">
          <Spinner label="处理中" />
          <Text muted size="sm">正在执行：{busy}</Text>
        </Row>
      ) : null}

      {error ? (
        <Callout tone="danger" title="操作未完成" icon="error">
          <Text size="sm">{error}</Text>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone="success" title="提示" icon="check">
          <Text size="sm">{notice}</Text>
        </Callout>
      ) : null}

      {confirm ? renderConfirm(confirm) : null}

      {state ? (
        <Tabs label="功能导航" value={tab} onChange={(value) => set(tabAtom, value)}>
          <Tab value="skills" label="技能" icon="puzzle">
            {tab === 'skills' ? renderSkillsTab(state) : null}
          </Tab>
          <Tab value="history" label="版本与变更" icon="layers">
            {tab === 'history' ? renderHistoryTab(state) : null}
          </Tab>
          <Tab value="sharing" label="共享" icon="link">
            {tab === 'sharing' ? renderSharingTab(state) : null}
          </Tab>
          <Tab value="graph" label="关系图" icon="branch">
            {tab === 'graph' ? renderGraphTab(state) : null}
          </Tab>
        </Tabs>
      ) : null}

      {!state && !loading && !error ? (
        <EmptyState
          title="暂无技能数据"
          description="点击右上角的刷新按钮重新扫描技能目录。"
          icon="search"
        />
      ) : null}
    </Stack>
  )
}

function renderConfirm(action: ConfirmAction): OrcaNode {
  const busy = read(busyAtom)
  const blocked = action.kind === 'publish' && action.issues.some((issue) => issue.level === 'error')
  const diff = action.kind === 'publish' ? action.diff : null
  const diffAdds = diff ? diff.adds : 0
  const diffDels = diff ? diff.dels : 0
  return (
    <Card title="确认操作" description={action.label}>
      <Stack gap="sm">
        <Text size="sm">{describeConfirm(action)}</Text>
        {action.kind === 'publish' ? (
          <Stack gap="xs">
            <Text weight="semibold" size="sm">
              发布前风险检查
            </Text>
            {action.issues.length === 0 ? (
              <Text size="xs" tone="success">
                风险检查通过：frontmatter、非空内容、破坏性命令检查均未发现问题。
              </Text>
            ) : (
              action.issues.map((issue, index) => (
                <Callout
                  key={`publish-risk-${index}`}
                  tone={issue.level === 'error' ? 'danger' : 'warning'}
                  icon={issue.level === 'error' ? 'error' : 'warning'}
                  title={issue.level === 'error' ? '阻止发布' : '提示'}
                >
                  <Text size="xs">{issue.message}</Text>
                </Callout>
              ))
            )}
            {action.note.trim() !== '' ? (
              <Text size="xs">变更说明：{action.note}</Text>
            ) : null}
            {diff ? (
              diff.identical ? (
                <Text size="xs" muted>
                  草稿与当前生效内容一致，无需发布。
                </Text>
              ) : (
                <Stack gap="xs">
                  <Row gap="xs" wrap align="center">
                    <Text size="xs" muted>
                      生效内容 → 草稿差异：
                    </Text>
                    <Badge tone="success">+{diffAdds}</Badge>
                    <Badge tone="danger">-{diffDels}</Badge>
                  </Row>
                  <CodeView
                    code={diff.unified}
                    label="发布前差异预览（unified diff）"
                    wrap
                    maxHeight="md"
                  />
                </Stack>
              )
            ) : null}
            <Callout tone="accent" icon="info">
              <Text size="xs">
                发布只对新会话生效：运行中的旧会话不受影响，之后新启动的会话才会重新扫描并加载新版本。
              </Text>
            </Callout>
          </Stack>
        ) : null}
        {blocked ? (
          <Callout tone="danger" icon="error">
            <Text size="xs">风险检查存在阻断项，当前不能确认发布；请返回编辑草稿修复后再试。</Text>
          </Callout>
        ) : null}
        <Text muted size="xs">
          这是二次确认：只有点击「确认执行」后才会写入磁盘或修改插件记录；默认为只读展示。对生效目录的写入（发布 / 回退 / 启停 / 新建 / 共享等）只对之后新开的会话生效，运行中的旧会话不受影响。
        </Text>
        <Row gap="xs" wrap>
          <Button
            tone={confirmTone(action)}
            icon="check"
            disabled={busy !== null || blocked}
            onPress={() => void executeConfirm()}
          >
            确认执行
          </Button>
          <Button
            variant="ghost"
            disabled={busy !== null}
            onPress={() => set(confirmAtom, null)}
          >
            取消
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// 技能 tab
// ---------------------------------------------------------------------------

function renderSkillsTab(state: RefreshResult): OrcaNode {
  const selectedId = read(selectedSkillIdAtom)
  const detail = read(detailAtom)
  const filter = read(skillFilterAtom)
  const query = read(skillSearchAtom).trim().toLowerCase()
  const createOpen = read(createOpenAtom)

  const options = [
    { value: 'all', label: '全部来源' },
    { value: 'global', label: '全局技能' },
    ...state.bots.map((bot) => ({ value: `bot:${bot.id}`, label: `Bot：${bot.name}（${bot.id}）` }))
  ]

  const filtered = state.skills.filter((skill) => {
    if (filter === 'global' && skill.source !== 'global') return false
    if (filter.startsWith('bot:') && skill.botId !== filter.slice(4)) return false
    if (query !== '') {
      const haystack = `${skill.name} ${skill.dirName} ${skill.description} ${skill.botName ?? ''} ${skill.botId ?? ''}`.toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })

  return (
    <Stack gap="md">
      <Row gap="xs" align="end" wrap>
        <Input
          label="搜索技能"
          labelHidden
          placeholder="按名称、描述或 bot 搜索"
          type="search"
          value={read(skillSearchAtom)}
          onChange={(value) => set(skillSearchAtom, value)}
        />
        <Select
          label="来源筛选"
          labelHidden
          value={filter}
          options={options}
          onChange={(value) => set(skillFilterAtom, value)}
        />
      </Row>

      <Row justify="between" align="center" gap="xs" wrap>
        <Text muted size="xs">
          显示 {filtered.length} / {state.skills.length} 个技能
          {state.warnings.length > 0 ? ` · ${state.warnings.length} 条扫描提示` : ''}
        </Text>
        <Button
          size="sm"
          variant="outline"
          icon={createOpen ? 'collapse' : 'add'}
          onPress={() => {
            set(createOpenAtom, !createOpen)
            set(confirmAtom, null)
          }}
        >
          {createOpen ? '收起新建' : '新建技能'}
        </Button>
      </Row>

      {state.warnings.length > 0 ? (
        <Collapsible
          title={`扫描提示（${state.warnings.length}）`}
          description="以下目录或软链接被跳过，未纳入技能列表"
        >
          <Stack gap="xs">
            {state.warnings.map((warning, index) => (
              <Text key={`warn-${index}`} size="xs" muted>
                {warning}
              </Text>
            ))}
          </Stack>
        </Collapsible>
      ) : null}

      {createOpen ? renderCreateForm(state) : null}

      {filtered.length === 0 ? (
        <EmptyState
          title="没有匹配的技能"
          description={
            state.skills.length === 0
              ? '在全局技能目录或 bot 的 skills 目录创建技能后，点击刷新扫描。'
              : '调整搜索关键词或来源筛选试试。'
          }
          icon="search"
        />
      ) : (
        <List label="技能列表">
          {filtered.map((skill) => (
            <ListItem
              key={`skill-${skill.id}`}
              icon={skill.source === 'global' ? 'globe' : 'bot'}
              title={`${skill.name}${skill.enabled ? '' : '（已禁用）'}`}
              description={skillListDescription(skill)}
              current={selectedId === skill.id}
              onPress={() => selectSkill(skill.id)}
            />
          ))}
        </List>
      )}

      {selectedId ? (
        renderSkillDetail(state, detail)
      ) : (
        <Callout tone="neutral" icon="info" title="查看技能">
          <Text size="sm">
            点击上方技能可查看 SKILL.md 内容、资源文件与元信息。编辑、启用/停用、删除等写操作都需要二次确认。
          </Text>
        </Callout>
      )}

      {renderTrash(state)}
    </Stack>
  )
}

function skillListDescription(skill: SkillSummary): string {
  const parts = [sourceLabel(skill)]
  const description = truncate(skill.description, 70)
  parts.push(description !== '' ? description : '（无描述）')
  parts.push(`${skill.versionCount} 个版本`)
  if (skill.isSymlink) parts.push('软链接')
  if (skill.fileIsSymlink) parts.push('SKILL.md 软链接')
  if (skill.provenance) parts.push(skill.provenance.mode === 'symlink' ? '软链接共享' : '复制共享')
  if (skill.hasDraft) parts.push('有草稿待发布')
  if (skill.changedSinceSnapshot) parts.push('有未快照改动')
  return parts.join(' · ')
}

function renderCreateForm(state: RefreshResult): OrcaNode {
  const form = read(createFormAtom)
  const scopeValue = form.scope === 'global' ? 'global' : `bot:${form.botId}`
  const scopeOptions = [
    { value: 'global', label: '全局技能（~/.qoder-cn/skills）' },
    ...state.bots.map((bot) => ({ value: `bot:${bot.id}`, label: `Bot：${bot.name}（${bot.id}）` }))
  ]
  return (
    <Card
      title="新建技能"
      description="在选定位置创建目录与 SKILL.md；新建即写入生效目录并记录初始版本（仅对新会话生效，运行中的旧会话不受影响）。"
    >
      <Stack gap="sm">
        <Select
          label="创建位置"
          value={scopeValue}
          options={scopeOptions}
          onChange={(value) =>
            update(createFormAtom, (current) =>
              value === 'global'
                ? { ...current, scope: 'global' as const }
                : { ...current, scope: 'bot' as const, botId: value.slice(4) }
            )
          }
        />
        <Input
          label="目录名"
          placeholder="例如 my-skill（字母、数字、点、下划线、连字符）"
          value={form.dirName}
          onChange={(value) => update(createFormAtom, (current) => ({ ...current, dirName: value }))}
        />
        <Input
          label="技能名称"
          placeholder="默认与目录名相同"
          value={form.name}
          onChange={(value) => update(createFormAtom, (current) => ({ ...current, name: value }))}
        />
        <Input
          label="描述"
          placeholder="一句话说明技能用途"
          value={form.description}
          onChange={(value) =>
            update(createFormAtom, (current) => ({ ...current, description: value }))
          }
        />
        <Textarea
          label="初始内容（可选）"
          rows={5}
          placeholder="留空则自动生成带 frontmatter 的模板"
          value={form.content}
          onChange={(value) => update(createFormAtom, (current) => ({ ...current, content: value }))}
        />
        <Row gap="xs" wrap>
          <Button
            size="sm"
            variant="outline"
            icon="add"
            onPress={() => {
              const current = read(createFormAtom)
              if (current.dirName.trim() === '') {
                set(errorAtom, '请填写技能目录名。')
                return
              }
              if (current.scope === 'bot' && current.botId === '') {
                set(errorAtom, '请选择要创建技能的 bot。')
                return
              }
              set(errorAtom, null)
              set(confirmAtom, {
                kind: 'create',
                label: `新建技能「${current.name.trim() || current.dirName.trim()}」`,
                input: {
                  scope: current.scope,
                  botId: current.scope === 'bot' ? current.botId : undefined,
                  dirName: current.dirName.trim(),
                  name: current.name.trim() || undefined,
                  description: current.description.trim() || undefined,
                  content: current.content.trim() !== '' ? current.content : undefined
                }
              })
            }}
          >
            准备创建
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set(createOpenAtom, false)}>
            取消
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function renderSkillDetail(state: RefreshResult, detail: SkillDetail | null): OrcaNode {
  const selectedId = read(selectedSkillIdAtom)
  const loading = read(detailLoadingAtom)
  const draft = read(editDraftAtom)
  const contentMode = read(contentModeAtom)
  const skill = state.skills.find((item) => item.id === selectedId)
  if (!skill) return null
  const editing = Boolean(draft && draft.skillId === skill.id)
  const joinedDetail = detail && detail.summary.id === skill.id ? detail : null
  const versions = joinedDetail?.versions ?? []
  const activeIndex = versions.findIndex((version) => version.id === skill.activeVersionId)
  const activeLabel = activeIndex >= 0 ? `v${activeIndex + 1}` : '未记录'
  const draftInfo = joinedDetail?.draft ?? null

  return (
    <Card title={`技能详情：${skill.name}`} description={skill.description || '（无描述）'}>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          <Badge tone={skill.source === 'global' ? 'accent' : 'neutral'}>{sourceLabel(skill)}</Badge>
          <Badge tone={skill.enabled ? 'success' : 'warning'}>
            {skill.enabled ? '已启用' : '已禁用'}
          </Badge>
          {skill.isSymlink ? <Badge tone="accent">软链接</Badge> : null}
          {skill.fileIsSymlink ? <Badge tone="accent">SKILL.md 为软链接</Badge> : null}
          <Badge tone="neutral">{skill.versionCount} 个版本</Badge>
          {draftInfo ? <Badge tone="warning">有草稿待生效</Badge> : null}
          {skill.provenance ? (
            <Badge tone="neutral">
              {skill.provenance.mode === 'symlink' ? '软链接共享' : '复制共享'}
            </Badge>
          ) : null}
        </Row>

        <Box border radius="sm" padding="sm" background="muted">
          <Stack gap="xs">
            <Row gap="xs" wrap align="center">
              <Badge tone="success">当前生效版本：{activeLabel}</Badge>
              <Text size="xs" muted>
                生效文件 {skill.enabled ? 'SKILL.md' : 'SKILL.md.disabled'} · SKILL.md 哈希{' '}
                {skill.hash.slice(0, 10)} · 目录树哈希 {skill.treeHash.slice(0, 10)}
              </Text>
            </Row>
            <Row gap="xs" wrap align="center">
              <Badge
                tone={
                  draftInfo
                    ? draftInfo.baseMatchesActive
                      ? 'warning'
                      : 'danger'
                    : 'neutral'
                }
              >
                {draftInfo
                  ? draftInfo.baseMatchesActive
                    ? '草稿：待生效'
                    : '草稿：基准已过期'
                  : '草稿：无'}
              </Badge>
              {draftInfo ? (
                <Text size="xs" muted>
                  更新于 {formatTime(draftInfo.updatedAt)} · 哈希 {draftInfo.hash.slice(0, 10)}
                </Text>
              ) : null}
            </Row>
            <Text size="xs" muted>
              编辑只写入草稿（插件存储），不会改动生效目录；发布草稿后才写入生效目录，且只对新会话生效——运行中的旧会话不受影响。
            </Text>
          </Stack>
        </Box>

        {loading ? (
          <Row gap="xs" align="center">
            <Spinner label="读取技能详情" />
            <Text muted size="xs">正在读取技能详情…</Text>
          </Row>
        ) : null}

        <KeyValue
          items={[
            { label: '技能标识', value: skill.id, code: true },
            { label: '目录', value: skill.dirPath, code: true },
            ...(skill.realDirPath !== skill.dirPath
              ? [{ label: '实际路径', value: skill.realDirPath, code: true }]
              : []),
            ...(skill.symlinkTarget
              ? [{ label: '软链接目标', value: skill.symlinkTarget, code: true }]
              : []),
            { label: '生效内容哈希', value: skill.hash.slice(0, 16), code: true },
            { label: 'SKILL.md 大小', value: `${skill.size} 字节` },
            { label: '资源文件', value: `${skill.resourceCount} 个` },
            ...(skill.provenance
              ? [
                  {
                    label: '来源记录',
                    value: `${skill.provenance.fromLabel} · ${
                      skill.provenance.mode === 'symlink' ? '软链接' : '复制'
                    } · ${formatTime(skill.provenance.at)}`
                  }
                ]
              : [])
          ]}
        />

        <Row gap="xs" align="center" wrap>
          <Text muted size="xs">
            生效文件最后修改：
          </Text>
          {skill.mtimeMs > 0 ? (
            <RelativeTime at={skill.mtimeMs} format="long" muted />
          ) : (
            <Text muted size="xs">
              未知
            </Text>
          )}
        </Row>

        <Row gap="xs" wrap>
          <Button
            size="sm"
            icon="edit"
            variant={editing ? 'solid' : 'outline'}
            onPress={() => startEdit(skill)}
          >
            {editing ? '编辑中' : draftInfo ? '继续编辑草稿' : '编辑草稿'}
          </Button>
          <Button
            size="sm"
            icon={skill.enabled ? 'pause' : 'play'}
            variant="outline"
            tone={skill.enabled ? 'warning' : 'success'}
            onPress={() => requestToggle(skill)}
          >
            {skill.enabled ? '停用' : '启用'}
          </Button>
          <Button size="sm" icon="link" variant="outline" onPress={() => prepareShare(skill.id)}>
            共享给其他 bot
          </Button>
          <Button
            size="sm"
            icon="delete"
            variant="outline"
            tone="danger"
            onPress={() => requestDelete(skill)}
          >
            删除
          </Button>
          <Button size="sm" icon="layers" variant="ghost" onPress={() => openHistory(skill.id)}>
            版本历史
          </Button>
        </Row>

        {editing && draft ? (
          renderEditor(skill, joinedDetail, draft)
        ) : (
          <Stack gap="sm">
            {joinedDetail && joinedDetail.draft
              ? renderDraftCard(skill, joinedDetail, joinedDetail.draft)
              : null}
            {renderSkillContent(skill, joinedDetail, contentMode)}
          </Stack>
        )}
      </Stack>
    </Card>
  )
}

function renderEditor(skill: SkillSummary, detail: SkillDetail | null, draft: EditDraft): OrcaNode {
  const issues = analyzeSkillContent(draft.content, { dirName: skill.dirName })
  const errors = issues.filter((issue) => issue.level === 'error')
  const warnings = issues.filter((issue) => issue.level === 'warning')
  const stale = detail !== null && detail.summary.treeHash !== draft.baseTreeHash
  return (
    <Stack gap="sm">
      <Textarea
        label="SKILL.md 内容（草稿编辑）"
        rows={16}
        value={draft.content}
        onChange={(value) =>
          update(editDraftAtom, (current) =>
            current ? { ...current, content: value } : current
          )
        }
      />
      <Input
        label="变更说明"
        placeholder="这次改了什么？随草稿保存，发布时写入版本时间线"
        value={draft.note}
        onChange={(value) =>
          update(editDraftAtom, (current) => (current ? { ...current, note: value } : current))
        }
      />
      <Box border radius="sm" padding="sm">
        <Stack gap="xs">
          <Text weight="semibold" size="xs">
            风险检查（实时）
          </Text>
          {errors.length === 0 && warnings.length === 0 ? (
            <Text size="xs" tone="success">
              风险检查通过：frontmatter、非空内容、破坏性命令检查均未发现问题。
            </Text>
          ) : null}
          {errors.map((issue, index) => (
            <Callout
              key={`edit-risk-error-${index}`}
              tone="danger"
              icon="error"
              title="阻止保存/发布"
            >
              <Text size="xs">{issue.message}</Text>
            </Callout>
          ))}
          {warnings.map((issue, index) => (
            <Callout
              key={`edit-risk-warning-${index}`}
              tone="warning"
              icon="warning"
              title="提示"
            >
              <Text size="xs">{issue.message}</Text>
            </Callout>
          ))}
          {stale ? (
            <Callout tone="warning" icon="warning" title="草稿基准已过期">
              <Text size="xs">
                生效目录在编辑期间已变化（SKILL.md 或资源文件被外部修改）；保存草稿会以当前整棵目录为基准并更新草稿。
              </Text>
            </Callout>
          ) : null}
        </Stack>
      </Box>
      <Row gap="xs" wrap>
        <Button
          size="sm"
          icon="check"
          tone="accent"
          onPress={() => {
            const current = read(editDraftAtom)
            if (!current) return
            if (current.content.trim() === '') {
              set(errorAtom, 'SKILL.md 内容不能为空。')
              return
            }
            const liveIssues = analyzeSkillContent(current.content, { dirName: skill.dirName })
            const liveErrors = liveIssues.filter((issue) => issue.level === 'error')
            if (liveErrors.length > 0) {
              set(errorAtom, `草稿未通过风险检查：${liveErrors.map((issue) => issue.message).join('；')}`)
              return
            }
            const currentDetail = read(detailAtom)
            const baseContent = currentDetail?.content ?? ''
            if (current.content === baseContent) {
              set(errorAtom, '内容与当前生效内容相同，无需保存草稿。')
              return
            }
            set(errorAtom, null)
            set(confirmAtom, {
              kind: 'saveDraft',
              skillId: skill.id,
              baseHash: current.baseHash,
              baseTreeHash: current.baseTreeHash,
              content: current.content,
              note: current.note,
              label: `保存「${skill.name}」的草稿`
            })
          }}
        >
          保存草稿
        </Button>
        <Button size="sm" variant="ghost" onPress={() => set(editDraftAtom, null)}>
          取消编辑
        </Button>
      </Row>
      <Text muted size="xs">
        保存草稿不会改动生效目录，也不会影响运行中或新开的会话；需要点击草稿卡片上的「发布草稿」并在确认框检查差异与风险后，才会写入生效目录。
      </Text>
    </Stack>
  )
}

function renderDraftCard(skill: SkillSummary, detail: SkillDetail, draft: DraftInfo): OrcaNode {
  const errors = draft.issues.filter((issue) => issue.level === 'error')
  const warnings = draft.issues.filter((issue) => issue.level === 'warning')
  const canPublish = errors.length === 0 && draft.baseMatchesActive
  return (
    <Box border="warning" radius="sm" padding="sm">
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" wrap align="center">
            <Text weight="semibold" size="sm">
              未发布草稿（待生效）
            </Text>
            {errors.length === 0 ? (
              <Badge tone="success">风险检查通过</Badge>
            ) : (
              <Badge tone="danger">{errors.length} 项阻断</Badge>
            )}
            {warnings.length > 0 ? <Badge tone="warning">{warnings.length} 项提示</Badge> : null}
            {draft.baseMatchesActive ? (
              <Badge tone="warning">待发布</Badge>
            ) : (
              <Badge tone="danger">基准已过期</Badge>
            )}
          </Row>
          <RelativeTime at={draft.updatedAt} format="long" muted />
        </Row>
        <Text size="xs" muted>
          草稿仅保存在插件存储中（更新于 {formatTime(draft.updatedAt)}，哈希{' '}
          {draft.hash.slice(0, 10)}）；生效目录未改动。
        </Text>
        {draft.note.trim() !== '' ? (
          <Text size="sm">变更说明：{draft.note}</Text>
        ) : (
          <Text size="xs" muted>
            （草稿未填写变更说明）
          </Text>
        )}
        {!draft.baseMatchesActive ? (
          <Callout tone="danger" icon="error" title="生效目录内容已变化，草稿基准过期">
            <Text size="xs">
              生效目录在草稿保存后被修改（SKILL.md 或资源文件发生了变化），当前不能发布（避免覆盖新内容）。请「继续编辑草稿」并重新保存（会以最新整棵目录为基准），或丢弃草稿。
            </Text>
          </Callout>
        ) : null}
        {errors.map((issue, index) => (
          <Callout key={`draft-risk-error-${index}`} tone="danger" icon="error" title="阻止发布">
            <Text size="xs">{issue.message}</Text>
          </Callout>
        ))}
        {warnings.map((issue, index) => (
          <Callout key={`draft-risk-warning-${index}`} tone="warning" icon="warning" title="提示">
            <Text size="xs">{issue.message}</Text>
          </Callout>
        ))}
        <Stack gap="xs">
          <Row gap="xs" wrap align="center">
            <Text weight="semibold" size="xs">
              草稿与当前生效内容差异
            </Text>
            {draft.fileChanges.length === 0 ? (
              <Badge tone="success">内容一致</Badge>
            ) : (
              <>
                <Badge tone="warning">{draft.fileChanges.length} 个文件变化</Badge>
                {!draft.diff.identical ? (
                  <>
                    <Badge tone="success">+{draft.diff.adds}</Badge>
                    <Badge tone="danger">-{draft.diff.dels}</Badge>
                  </>
                ) : null}
              </>
            )}
          </Row>
          {draft.fileChanges.length === 0 ? (
            <Text size="xs" muted>
              草稿内容与生效内容相同，无需发布。
            </Text>
          ) : (
            renderFileChangesList(draft.fileChanges)
          )}
        </Stack>
        <Row gap="xs" wrap align="center">
          <Button
            size="sm"
            icon="upload"
            tone="accent"
            variant="outline"
            disabled={!canPublish}
            onPress={() => requestPublishDraft(skill, detail)}
          >
            发布草稿
          </Button>
          <Button size="sm" icon="edit" variant="outline" onPress={() => startEdit(skill)}>
            继续编辑草稿
          </Button>
          <Button
            size="sm"
            icon="delete"
            variant="outline"
            tone="danger"
            onPress={() => requestDiscardDraft(skill)}
          >
            丢弃草稿
          </Button>
        </Row>
        {!canPublish ? (
          <Text size="xs" tone="danger">
            {errors.length > 0
              ? '存在阻断风险项，修复后才能发布。'
              : '草稿基准已过期，请继续编辑并重新保存草稿后再发布。'}
          </Text>
        ) : null}
        <Text size="xs" muted>
          发布草稿需要再次确认（展示风险检查与差异预览）；发布前会自动快照当前生效版本，发布只对新会话生效，运行中的旧会话不受影响。
        </Text>
      </Stack>
    </Box>
  )
}

function renderSkillContent(
  skill: SkillSummary,
  detail: SkillDetail | null,
  contentMode: string
): OrcaNode {
  if (!detail || detail.summary.id !== skill.id) {
    return (
      <Text muted size="xs">
        正在加载 SKILL.md 内容…
      </Text>
    )
  }
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Text weight="semibold" size="sm">
          当前生效的 SKILL.md 内容（新会话读取）
        </Text>
        <Row gap="xs">
          <Button
            size="xs"
            variant={contentMode === 'rendered' ? 'solid' : 'ghost'}
            onPress={() => set(contentModeAtom, 'rendered')}
          >
            渲染
          </Button>
          <Button
            size="xs"
            variant={contentMode === 'source' ? 'solid' : 'ghost'}
            onPress={() => set(contentModeAtom, 'source')}
          >
            源码
          </Button>
        </Row>
      </Row>

      {!skill.enabled ? (
        <Callout tone="warning" icon="warning">
          <Text size="xs">
            该技能已停用（文件名为 SKILL.md.disabled），启用后会恢复为 SKILL.md。
          </Text>
        </Callout>
      ) : null}

      {contentMode === 'rendered' ? (
        <Markdown content={detail.content} />
      ) : (
        <CodeView
          code={detail.content}
          language="markdown"
          label="SKILL.md（当前生效）"
          lineNumbers
          wrap
          maxHeight="md"
        />
      )}

      {detail.pendingChange || detail.pendingResourcesChanged ? (
        <Callout tone="warning" icon="warning" title="生效目录与最新版本快照不一致">
          <Stack gap="xs">
            <Text size="xs">
              {detail.pendingDiff
                ? '生效目录的 SKILL.md 与最新快照不同（可能是外部改动）。可到「版本与变更」查看逐文件差异并记录为新版本。'
                : 'SKILL.md 未变，但资源文件与最新快照不同（可能是外部改动）。可到「版本与变更」查看并记录为新版本。'}
            </Text>
            {detail.pendingFileChanges.length > 0
              ? renderFileChangesList(detail.pendingFileChanges)
              : null}
          </Stack>
        </Callout>
      ) : null}

      {detail.resources.length > 0 ? (
        <Collapsible
          title={`资源文件（${detail.resources.length}）`}
          description="技能目录内的脚本、参考资料等（不含 SKILL.md）"
        >
          <Stack gap="xs">
            {detail.resources.map((resource) => (
              <Text key={`res-${resource.path}`} size="xs" muted>
                {resource.path} · {resource.size} 字节 · {resource.hash.slice(0, 10)}
              </Text>
            ))}
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}

function renderTrash(state: RefreshResult): OrcaNode {
  if (state.trash.length === 0) return null
  return (
    <Collapsible
      title={`回收站（${state.trash.length}）`}
      description="删除的技能已移入各技能根目录下的 .trash，可恢复到原位置"
    >
      <Stack gap="sm">
        {state.trash.map((entry: TrashEntry) => (
          <Box key={`trash-${entry.trashId}`} border radius="sm" padding="sm">
            <Stack gap="xs">
              <Row justify="between" align="center" gap="xs" wrap>
                <Text weight="semibold" size="sm">
                  {entry.name}
                </Text>
                <RelativeTime at={entry.at} format="short" muted />
              </Row>
              <Text size="xs" muted>
                原路径：{entry.originalPath}
              </Text>
              <Row>
                <Button
                  size="xs"
                  icon="refresh"
                  variant="outline"
                  onPress={() =>
                    set(confirmAtom, {
                      kind: 'restore',
                      trashId: entry.trashId,
                      label: entry.name
                    })
                  }
                >
                  恢复
                </Button>
              </Row>
            </Stack>
          </Box>
        ))}
      </Stack>
    </Collapsible>
  )
}

// ---------------------------------------------------------------------------
// 版本与变更 tab
// ---------------------------------------------------------------------------

function renderHistoryTab(state: RefreshResult): OrcaNode {
  const historyId = read(historySkillIdAtom)
  const detail = read(historyDetailAtom)
  const loading = read(historyLoadingAtom)
  const options = state.skills.map((skill) => ({
    value: skill.id,
    label: `${skill.name}（${sourceLabel(skill)}）`
  }))

  return (
    <Stack gap="md">
      <Select
        label="选择技能"
        placeholder="选择要查看版本历史的技能"
        value={historyId ?? ''}
        options={options}
        onChange={(value) => {
          set(historySkillIdAtom, value)
          if (value === '') {
            set(historyDetailAtom, null)
            set(historyDiffAtom, null)
            return
          }
          void loadHistoryDetail(value, true)
        }}
      />

      {!historyId ? (
        <EmptyState
          title="选择技能查看版本历史"
          description="每个技能在首次扫描时建立基线快照；之后发布的草稿、回退与外部改动都会记录为版本，可查看差异、写变更说明并一键回退。编辑草稿不会产生版本，只有发布（或回退/外部改动）才会写入生效目录并形成新版本。"
          icon="layers"
        />
      ) : null}

      {loading ? (
        <Row gap="xs" align="center">
          <Spinner label="读取版本历史" />
          <Text muted size="xs">
            正在读取版本历史…
          </Text>
        </Row>
      ) : null}

      {historyId && detail && detail.summary.id === historyId
        ? renderHistoryDetail(state, detail)
        : null}
    </Stack>
  )
}

function renderHistoryDetail(state: RefreshResult, detail: SkillDetail): OrcaNode {
  const historyId = detail.summary.id
  const versions = detail.versions
  const latest = versions[versions.length - 1]
  const latestLabel = `v${versions.length}`
  const activeVersionId = detail.summary.activeVersionId ?? null
  const activeIndex = versions.findIndex((version) => version.id === activeVersionId)
  const activeLabel = activeIndex >= 0 ? `v${activeIndex + 1}` : '未记录'
  const draftInfo = detail.draft
  const diffState = read(historyDiffAtom)
  const baseId = read(historyDiffBaseAtom)
  const targetId = read(historyDiffTargetAtom)
  const noteVersionId = read(historyNoteVersionAtom)
  const noteDraft = read(historyNoteDraftAtom)

  const versionOptions: { value: string; label: string }[] = versions.map((version, index) => ({
    value: version.id,
    label: `v${index + 1} · ${versionOriginText(version.origin)}${
      version.note ? ` · ${truncate(version.note, 18)}` : ''
    }`
  }))
  versionOptions.push({ value: 'current', label: '当前磁盘内容' })

  const pending = detail.pendingDiff

  return (
    <Stack gap="md">
      <Row gap="xs" wrap align="center">
        <Badge tone="accent">{detail.summary.name}</Badge>
        <Badge tone="neutral">{sourceLabel(detail.summary)}</Badge>
        <Badge tone="neutral">{versions.length} 个版本</Badge>
        <Badge tone="success">当前生效版本：{activeLabel}</Badge>
        {draftInfo ? <Badge tone="warning">草稿待生效</Badge> : null}
        {latest ? <Badge tone="neutral">最新哈希 {latest.hash.slice(0, 10)}</Badge> : null}
        {detail.summary.enabled ? (
          <Badge tone="success">已启用</Badge>
        ) : (
          <Badge tone="warning">已禁用</Badge>
        )}
      </Row>

      {draftInfo ? (
        <Callout tone="accent" icon="info" title="该技能有未发布草稿（待生效）">
          <Stack gap="xs">
            <Text size="xs">
              {`草稿更新于 ${formatTime(draftInfo.updatedAt)}${
                draftInfo.note.trim() ? `，说明：${draftInfo.note}` : ''
              }。草稿尚未写入生效目录，不影响运行中的旧会话与新开会话；发布草稿后只对新会话生效。${
                activeVersionId
                  ? ''
                  : ' 注意：当前生效文件内容尚未对应任何已记录版本，可先用下方「记录为新版本」建立快照。'
              }`}
            </Text>
            <Row gap="xs" wrap>
              <Button
                size="xs"
                icon="upload"
                variant="outline"
                onPress={() => {
                  set(selectedSkillIdAtom, historyId)
                  set(editDraftAtom, null)
                  set(tabAtom, 'skills')
                  void loadDetail(historyId)
                }}
              >
                前往技能页处理草稿
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      <Box border radius="sm" padding="sm">
        <Stack gap="xs">
          <Text weight="semibold" size="sm">
            与最新快照检测
          </Text>
          <Text muted size="xs">
            对比磁盘当前技能目录（SKILL.md 与全部资源文件）与最新版本快照（{latestLabel}，SKILL.md 哈希 {latest?.hash.slice(0, 10) ?? '-'}，目录树哈希 {latest?.treeHash.slice(0, 10) ?? '-'}）；外部目录改动也会在此显示文件级差异，并可记录为新版本。
          </Text>
          <Row gap="xs" wrap>
            <Button
              size="xs"
              icon="search"
              variant="outline"
              onPress={() => void runPendingCheck(historyId)}
            >
              重新检测与最新快照的差异
            </Button>
          </Row>
          {detail.pendingChange || detail.pendingResourcesChanged ? (
            <Callout tone="warning" icon="warning" title="检测到未记录的修改">
              <Stack gap="xs">
                <Text size="xs">
                  {detail.pendingDiff
                    ? `磁盘当前 SKILL.md 内容与最新快照不同${pending ? `（+${pending.adds} / -${pending.dels} 行）` : ''}，共 ${detail.pendingFileChanges.length} 个文件有差异。`
                    : `SKILL.md 未变，但资源文件与最新快照不同（${detail.pendingFileChanges.length} 个文件变化）。`}
                </Text>
                {detail.pendingFileChanges.length > 0
                  ? renderFileChangesList(detail.pendingFileChanges)
                  : null}
                {pending && !pending.identical ? (
                  <Collapsible title="SKILL.md 行级差异" defaultOpen>
                    <CodeView
                      code={pending.unified}
                      label="当前磁盘内容 vs 最新快照（unified diff）"
                      wrap
                      maxHeight="md"
                    />
                  </Collapsible>
                ) : null}
                <Input
                  label="记录说明（可选）"
                  placeholder="例如：记录外部 agent 的修改"
                  value={read(pendingNoteAtom)}
                  onChange={(value) => set(pendingNoteAtom, value)}
                />
                <Row gap="xs" wrap>
                  <Button
                    size="xs"
                    icon="check"
                    tone="accent"
                    onPress={() =>
                      set(confirmAtom, {
                        kind: 'record',
                        skillId: historyId,
                        note: read(pendingNoteAtom),
                        label: `记录「${detail.summary.name}」当前内容为新版本`
                      })
                    }
                  >
                    记录为新版本
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ) : (
            <Text size="xs" tone="success">
              磁盘当前内容与最新快照一致。
            </Text>
          )}
        </Stack>
      </Box>

      <Box border radius="sm" padding="sm">
        <Stack gap="sm">
          <Text weight="semibold" size="sm">
            版本对比
          </Text>
          <Select
            label="基准版本（旧）"
            value={baseId}
            options={versionOptions}
            onChange={(value) => set(historyDiffBaseAtom, value)}
          />
          <Select
            label="对比版本（新）"
            value={targetId}
            options={versionOptions}
            onChange={(value) => set(historyDiffTargetAtom, value)}
          />
          <Row gap="xs" wrap>
            <Button
              size="xs"
              icon="branch"
              variant="outline"
              disabled={baseId === '' || targetId === ''}
              onPress={() => void runDiff(historyId)}
            >
              显示差异
            </Button>
            <Text muted size="xs">
              可选任一历史版本或当前磁盘内容。
            </Text>
          </Row>
          {diffState && diffState.skillId === historyId ? (
            renderDiffResult(diffState.response)
          ) : (
            <Text muted size="xs">
              选择两个版本后点击「显示差异」查看逐行差异。
            </Text>
          )}
        </Stack>
      </Box>

      <Stack gap="xs">
        <Text weight="semibold" size="sm">
          版本时间线（最新在前，共 {versions.length} 个）
        </Text>
        {[...versions].reverse().map((version, reversedIndex) => {
          const index = versions.length - 1 - reversedIndex
          const label = `v${index + 1}`
          const isLatest = index === versions.length - 1
          const editingNote = noteVersionId === version.id
          return (
            <Box key={`ver-${version.id}`} border radius="sm" padding="sm">
              <Stack gap="xs">
                <Row justify="between" align="center" gap="xs" wrap>
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={isLatest ? 'accent' : 'neutral'}>{label}</Badge>
                    <Badge tone={originTone(version.origin)}>
                      {versionOriginText(version.origin)}
                    </Badge>
                    {isLatest ? <Badge tone="success">最新</Badge> : null}
                    {version.id === activeVersionId ? (
                      <Badge tone="success">当前生效</Badge>
                    ) : null}
                    <RelativeTime at={version.at} format="long" muted />
                  </Row>
                  <Text size="xs" muted>
                    {version.hash.slice(0, 10)} · {version.fileCount} 个资源
                  </Text>
                </Row>
                <Text size="sm" weight="medium">
                  {version.note || '（无变更说明）'}
                </Text>
                <Text size="xs" muted>
                  记录时间：{formatTime(version.at)} · SKILL.md {version.size} 字节
                </Text>

                {editingNote ? (
                  <Stack gap="xs">
                    <Input
                      label="变更说明"
                      placeholder="为这个版本写说明"
                      value={noteDraft}
                      onChange={(value) => set(historyNoteDraftAtom, value)}
                    />
                    <Row gap="xs" wrap>
                      <Button
                        size="xs"
                        tone="accent"
                        icon="check"
                        onPress={() =>
                          set(confirmAtom, {
                            kind: 'annotate',
                            skillId: historyId,
                            versionId: version.id,
                            note: read(historyNoteDraftAtom),
                            label: `更新 ${label} 的变更说明`
                          })
                        }
                      >
                        保存说明
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onPress={() => set(historyNoteVersionAtom, null)}
                      >
                        取消
                      </Button>
                    </Row>
                  </Stack>
                ) : (
                  <Row gap="xs" wrap>
                    <Button
                      size="xs"
                      icon="edit"
                      variant="outline"
                      onPress={() => {
                        set(historyNoteVersionAtom, version.id)
                        set(historyNoteDraftAtom, version.note)
                      }}
                    >
                      写变更说明
                    </Button>
                    <Button
                      size="xs"
                      icon="refresh"
                      variant="outline"
                      tone="warning"
                      disabled={isLatest && !detail.pendingChange}
                      onPress={() =>
                        set(confirmAtom, {
                          kind: 'rollback',
                          skillId: historyId,
                          versionId: version.id,
                          versionLabel: label,
                          note: '',
                          label: `回退「${detail.summary.name}」到 ${label}`
                        })
                      }
                    >
                      回退到此版本
                    </Button>
                  </Row>
                )}
              </Stack>
            </Box>
          )
        })}
      </Stack>
    </Stack>
  )
}

function fileChangeStats(fileChanges: FileChange[]): {
  added: number
  modified: number
  removed: number
  adds: number
  dels: number
} {
  let added = 0
  let modified = 0
  let removed = 0
  let adds = 0
  let dels = 0
  for (const change of fileChanges) {
    if (change.type === 'added') added++
    else if (change.type === 'removed') removed++
    else modified++
    if (change.diff) {
      adds += change.diff.adds
      dels += change.diff.dels
    }
  }
  return { added, modified, removed, adds, dels }
}

function renderFileChangesList(fileChanges: FileChange[]): OrcaNode {
  if (fileChanges.length === 0) {
    return (
      <Text size="xs" muted>
        无文件变化
      </Text>
    )
  }
  return (
    <Stack gap="xs">
      {fileChanges.map((change) => {
        const badge =
          change.type === 'added'
            ? { label: '新增', tone: 'success' as Tone }
            : change.type === 'removed'
              ? { label: '删除', tone: 'danger' as Tone }
              : { label: '修改', tone: 'warning' as Tone }
        const sizeText =
          change.type === 'added'
            ? `${change.newSize ?? 0} 字节`
            : change.type === 'removed'
              ? `原 ${change.oldSize ?? 0} 字节`
              : `${change.oldSize ?? 0} → ${change.newSize ?? 0} 字节`
        return (
          <Box
            key={`fc-${change.type}-${change.path}`}
            background="muted"
            radius="sm"
            padding="xs"
          >
            <Stack gap="xs">
              <Row gap="xs" wrap align="center">
                <Badge tone={badge.tone}>{badge.label}</Badge>
                <Text size="xs" weight="medium">
                  {change.path}
                </Text>
                <Text size="xs" muted>
                  {sizeText}
                </Text>
                {change.type === 'modified' && change.binary ? (
                  <Badge tone="neutral">二进制</Badge>
                ) : null}
                {change.diff && !change.diff.identical ? (
                  <>
                    <Badge tone="success">+{change.diff.adds}</Badge>
                    <Badge tone="danger">-{change.diff.dels}</Badge>
                  </>
                ) : null}
              </Row>
              {change.type === 'modified' && change.binary ? (
                <Text size="xs" muted>
                  二进制文件内容已变化（哈希 {change.oldHash?.slice(0, 8)} →{' '}
                  {change.newHash?.slice(0, 8)}），不显示行级 diff。
                </Text>
              ) : null}
              {change.diff && !change.diff.identical ? (
                <Collapsible
                  title={`${change.path} 行级差异`}
                  description={`+${change.diff.adds} 行 / -${change.diff.dels} 行`}
                  defaultOpen={change.path === 'SKILL.md'}
                >
                  <CodeView
                    code={change.diff.unified}
                    label={`${change.path}（unified diff）`}
                    wrap
                    maxHeight="md"
                  />
                </Collapsible>
              ) : null}
            </Stack>
          </Box>
        )
      })}
    </Stack>
  )
}

function renderDiffResult(response: DiffResponse): OrcaNode {
  const fileChanges = response.fileChanges ?? []
  const stats = fileChangeStats(fileChanges)
  const overallIdentical = fileChanges.length === 0 && response.diff.identical
  return (
    <Stack gap="xs">
      <Row gap="xs" wrap align="center">
        <Text size="xs" muted>
          {response.fromLabel} → {response.toLabel}
        </Text>
        {overallIdentical ? (
          <Badge tone="success">目录内容一致</Badge>
        ) : (
          <>
            {stats.added > 0 ? <Badge tone="success">新增文件 {stats.added}</Badge> : null}
            {stats.modified > 0 ? <Badge tone="warning">修改文件 {stats.modified}</Badge> : null}
            {stats.removed > 0 ? <Badge tone="danger">删除文件 {stats.removed}</Badge> : null}
            {stats.adds > 0 ? <Badge tone="success">+{stats.adds}</Badge> : null}
            {stats.dels > 0 ? <Badge tone="danger">-{stats.dels}</Badge> : null}
          </>
        )}
      </Row>
      {overallIdentical ? (
        <Text muted size="xs">
          两个对象的技能目录内容完全相同（SKILL.md 与全部资源文件）。
        </Text>
      ) : fileChanges.length > 0 ? (
        renderFileChangesList(fileChanges)
      ) : (
        <CodeView
          code={response.diff.unified}
          label="SKILL.md 差异（unified diff）"
          wrap
          maxHeight="md"
        />
      )}
      {response.diff.truncated ? (
        <Text tone="warning" size="xs">
          差异过长，仅展示前 4000 行。
        </Text>
      ) : null}
    </Stack>
  )
}

// ---------------------------------------------------------------------------
// 共享 tab
// ---------------------------------------------------------------------------

function renderSharingTab(state: RefreshResult): OrcaNode {
  const sourceId = read(shareSourceAtom)
  const targetBotId = read(shareTargetAtom)
  const mode = read(shareModeAtom)
  const skillOptions = state.skills.map((skill) => ({
    value: skill.id,
    label: `${skill.name}（${sourceLabel(skill)}）`
  }))
  const botOptions = state.bots.map((bot) => ({ value: bot.id, label: `${bot.name}（${bot.id}）` }))
  const source = state.skills.find((skill) => skill.id === sourceId)
  const targetBot = state.bots.find((bot) => bot.id === targetBotId)

  return (
    <Stack gap="md">
      <Callout tone="accent" icon="info" title="共享判定规则">
        <Text size="xs">
          同名技能（frontmatter name 或目录名相同）出现在不同 bot 或全局目录时列为一组。「内容一致」表示各组 SKILL.md 哈希相同，否则为「内容漂移」。软链接会标注指向；指向同一真实目录的成员会标明同路径。全局技能可被复制或软链接给任意 bot。
        </Text>
      </Callout>

      {state.sharing.length === 0 ? (
        <EmptyState
          title="未发现跨 bot 的同名共享技能"
          description="可以在下方把某个技能以软链接或复制方式共享给其他 bot；共享后这里会显示一致 / 漂移关系。"
          icon="link"
        />
      ) : (
        <Stack gap="sm">
          <Text weight="semibold" size="sm">
            共享与重复分组（{state.sharing.length}）
          </Text>
          {state.sharing.map((group) => renderSharingGroup(group, state))}
        </Stack>
      )}

      <Card
        title="共享技能给其他 bot"
        description="源技能会被复制或软链接到目标 bot 的 skills 目录；目标已存在同名技能时会拒绝，不会覆盖。"
      >
        <Stack gap="sm">
          <Select
            label="源技能"
            placeholder="选择要共享的技能"
            value={sourceId}
            options={skillOptions}
            onChange={(value) => set(shareSourceAtom, value)}
          />
          <Select
            label="目标 bot"
            placeholder="选择接收技能的 bot"
            value={targetBotId}
            options={botOptions}
            onChange={(value) => set(shareTargetAtom, value)}
          />
          <RadioGroup
            label="共享方式"
            value={mode}
            options={[
              {
                value: 'symlink',
                label: '软链接（同一目录，内容始终一致）',
                description:
                  '在目标 bot 的 skills 目录创建指向源技能真实目录的链接；Windows 使用目录联接（junction），不需要管理员权限。'
              },
              {
                value: 'copy',
                label: '复制并记录来源（独立副本）',
                description:
                  '复制技能目录文件到目标 bot，并在插件中记录来源、时间与来源哈希；之后副本被修改会在共享分组中显示为「内容漂移」。'
              }
            ]}
            onChange={(value) => set(shareModeAtom, value === 'copy' ? 'copy' : 'symlink')}
          />
          <Row gap="xs" wrap align="center">
            <Button
              size="sm"
              icon="link"
              variant="outline"
              disabled={!source || !targetBot}
              onPress={() => {
                const currentSourceId = read(shareSourceAtom)
                const currentTargetId = read(shareTargetAtom)
                const currentMode = read(shareModeAtom)
                const pickedSource = state.skills.find((skill) => skill.id === currentSourceId)
                const pickedBot = state.bots.find((bot) => bot.id === currentTargetId)
                if (!pickedSource || !pickedBot) {
                  set(errorAtom, '请选择源技能和目标 bot。')
                  return
                }
                set(errorAtom, null)
                set(confirmAtom, {
                  kind: 'share',
                  sourceId: pickedSource.id,
                  targetBotId: pickedBot.id,
                  mode: currentMode,
                  label: `将「${pickedSource.name}」（${sourceLabel(pickedSource)}）${
                    currentMode === 'symlink' ? '软链接' : '复制'
                  }到 bot「${pickedBot.name}」`
                })
              }}
            >
              准备共享
            </Button>
            <Text muted size="xs">
              共享操作会先弹出二次确认再执行，并记录来源。
            </Text>
          </Row>
        </Stack>
      </Card>
    </Stack>
  )
}

function renderSharingGroup(group: SharingGroup, state: RefreshResult): OrcaNode {
  const nameOf = namesOf(state)
  return (
    <Box key={`share-${group.normalizedName}`} border radius="sm" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs" wrap>
          <Text weight="semibold" size="sm">
            {group.name}（{group.members.length} 处安装）
          </Text>
          <Row gap="xs" wrap>
            <Badge tone={group.status === 'identical' ? 'success' : 'warning'}>
              {group.status === 'identical' ? '内容一致' : '内容漂移'}
            </Badge>
            {group.hasGlobal ? <Badge tone="accent">含全局</Badge> : null}
            {group.hasSymlink ? <Badge tone="accent">含软链接</Badge> : null}
            <Badge tone="neutral">{group.botCount} 个 bot</Badge>
          </Row>
        </Row>
        {group.members.map((member) => (
          <Box key={`member-${member.skillId}`} background="muted" radius="sm" padding="xs">
            <Stack gap="none">
              <Row gap="xs" wrap align="center">
                <Badge tone={member.source === 'global' ? 'accent' : 'neutral'}>
                  {member.source === 'global' ? '全局' : `bot：${member.botName ?? member.botId ?? ''}`}
                </Badge>
                <Text size="xs" weight="medium">
                  {member.name}
                </Text>
                {member.isSymlink ? <Badge tone="accent">软链接</Badge> : null}
                {member.samePathAs ? (
                  <Badge tone="accent">与 {nameOf(member.samePathAs)} 同路径</Badge>
                ) : null}
                {!member.enabled ? <Badge tone="warning">已禁用</Badge> : null}
                <Text size="xs" muted>
                  {member.hash.slice(0, 10)}
                </Text>
              </Row>
              <Text size="xs" muted>
                {member.dirPath}
              </Text>
              {member.provenance ? (
                <Text size="xs" muted>
                  来源：{member.provenance.fromLabel}（
                  {member.provenance.mode === 'symlink' ? '软链接' : '复制'}于{' '}
                  {formatTime(member.provenance.at)}）
                </Text>
              ) : null}
            </Stack>
          </Box>
        ))}
      </Stack>
    </Box>
  )
}

// ---------------------------------------------------------------------------
// 关系图 tab
// ---------------------------------------------------------------------------

function renderGraphTab(state: RefreshResult): OrcaNode {
  const filterValue = read(graphFilterAtom)
  const filter: RelationType | 'all' =
    filterValue === 'mention' ||
    filterValue === 'shared-resource' ||
    filterValue === 'co-located' ||
    filterValue === 'shared-name'
      ? filterValue
      : 'all'
  const relations = filter === 'all' ? state.relations : state.relations.filter((r) => r.type === filter)
  const nameOf = namesOf(state)

  const connectedIds = new Set<string>()
  for (const relation of state.relations) {
    connectedIds.add(relation.a)
    connectedIds.add(relation.b)
  }
  const matrixNodes = state.skills.filter((skill) => connectedIds.has(skill.id))
  const chosenId = read(graphNodeAtom)
  const selectedId =
    chosenId && state.skills.some((skill) => skill.id === chosenId)
      ? chosenId
      : matrixNodes[0]?.id ?? state.skills[0]?.id ?? null
  const selectedSkill = selectedId
    ? state.skills.find((skill) => skill.id === selectedId) ?? null
    : null
  const selectedRelationList = selectedId
    ? relations.filter((relation) => relation.a === selectedId || relation.b === selectedId)
    : []
  const pairChoice = read(graphPairAtom)

  const pairIndex = new Map<string, Relation[]>()
  for (const relation of relations) {
    const key = localPairKey(relation.a, relation.b)
    const list = pairIndex.get(key) ?? []
    list.push(relation)
    pairIndex.set(key, list)
  }

  const nodeOptions = state.skills.map((skill) => {
    const degree = new Set<string>()
    for (const relation of relations) {
      if (relation.a === skill.id) degree.add(relation.b)
      else if (relation.b === skill.id) degree.add(relation.a)
    }
    return {
      value: skill.id,
      label: `${nodeShortName(skill)} · ${degree.size} 条关系`
    }
  })

  const typeOptions = [
    { value: 'all', label: '全部关系类型' },
    ...RELATION_TYPE_ORDER.map((type) => ({ value: type, label: RELATION_META[type].label }))
  ]

  const rootKey = selectedId ? `root:${selectedId}` : ''
  const groupItems: TreeItem[] = []
  if (selectedId) {
    for (const type of RELATION_TYPE_ORDER) {
      const matches = relations.filter(
        (relation) => relation.type === type && (relation.a === selectedId || relation.b === selectedId)
      )
      if (matches.length === 0) continue
      groupItems.push({
        key: `g:${type}`,
        label: `${RELATION_META[type].label}（${matches.length}）`,
        icon: RELATION_META[type].icon,
        children: matches.map((relation) => {
          const otherId = relation.a === selectedId ? relation.b : relation.a
          const other = state.skills.find((skill) => skill.id === otherId)
          return {
            key: `n:${type}:${otherId}`,
            label: other ? `${other.name}（${sourceLabel(other)}）` : otherId,
            description: truncate(relationSourceNotes(relation, nameOf)[0] ?? '', 90),
            icon: (other?.source === 'global' ? 'globe' : 'bot') as IconName
          }
        })
      })
    }
  }
  const treeItems: TreeItem[] = selectedId
    ? [
        {
          key: rootKey,
          label: `${nodeShortName(selectedSkill ?? { name: nameOf(selectedId), source: 'global' })}（当前节点）`,
          description: `${selectedSkill ? sourceLabel(selectedSkill) : ''} · ${selectedRelationList.length} 条关系 · 点击分支中的节点可切换并高亮其邻居`,
          icon: 'star' as IconName,
          children: groupItems
        }
      ]
    : []
  const expandedState = read(graphExpandedAtom)
  const defaultExpanded = [rootKey, ...groupItems.map((item) => item.key)].filter((key) => key !== '')
  const expandedKeys = expandedState.root === rootKey ? expandedState.keys : defaultExpanded

  return (
    <Stack gap="md">
      <Callout tone="accent" icon="info" title="关系来源说明">
        <Text size="xs">
          关系由四类规则推导：① 提及/引用：SKILL.md 中出现其他技能的名称（整词匹配）；② 共享资源：两个技能含有内容相同的脚本或资源文件；③ 同 bot 共现：同一个 bot 的私有技能目录下共同安装；④ 同名共享：同名技能跨 bot 或全局安装（一致 / 漂移 / 软链接）。点击节点可查看详情并高亮邻居。
        </Text>
      </Callout>

      <Row gap="xs" wrap>
        {RELATION_TYPE_ORDER.map((type) => (
          <Badge key={`legend-${type}`} tone={relationTone(type)}>
            {RELATION_META[type].symbol}={RELATION_META[type].label}（
            {state.relations.filter((relation) => relation.type === type).length}）
          </Badge>
        ))}
      </Row>

      <Row gap="xs" align="end" wrap>
        <Select
          label="关系类型筛选"
          labelHidden
          value={filter}
          options={typeOptions}
          onChange={(value) => set(graphFilterAtom, value)}
        />
        <Select
          label="当前节点"
          labelHidden
          value={selectedId ?? ''}
          options={nodeOptions}
          onChange={(value) => selectGraphNode(value)}
        />
      </Row>

      <Text muted size="xs">
        共 {state.skills.length} 个技能节点、{state.relations.length} 条关系；当前筛选下显示{' '}
        {relations.length} 条。
      </Text>

      <Box border radius="sm" padding="sm">
        <Stack gap="xs">
          <Text weight="semibold" size="sm">
            关系图（以所选节点为中心）
          </Text>
          <Text muted size="xs">
            根节点是当前技能；分支按边的关系类型分组，叶子是邻居节点。点击叶子节点可切换中心并高亮它的邻居；点击 ▶/▼ 展开或收起分组。
          </Text>
          {treeItems.length === 0 ? (
            <Text muted size="xs">
              暂无技能节点。
            </Text>
          ) : (
            <Tree
              label="技能关系图"
              items={treeItems}
              selected={rootKey}
              expanded={expandedKeys}
              onSelect={(item) => {
                const key = item.key
                if (key.startsWith('n:')) {
                  const rest = key.slice(2)
                  const splitAt = rest.indexOf(':')
                  if (splitAt >= 0) selectGraphNode(rest.slice(splitAt + 1))
                }
              }}
              onAction={(item) => {
                const key = item.key
                if (key.startsWith('n:')) {
                  const rest = key.slice(2)
                  const splitAt = rest.indexOf(':')
                  if (splitAt >= 0) selectGraphNode(rest.slice(splitAt + 1))
                }
              }}
              onToggle={(item) =>
                set(graphExpandedAtom, {
                  root: rootKey,
                  keys: item.expanded
                    ? [...new Set([...expandedKeys, item.key])]
                    : expandedKeys.filter((key) => key !== item.key)
                })
              }
            />
          )}
        </Stack>
      </Box>

      {matrixNodes.length > 0 ? (
        <Box border radius="sm" padding="sm">
          <Stack gap="xs">
            <Text weight="semibold" size="sm">
              关系邻接图（行 / 列 = 技能节点，格子 = 边的关系类型）
            </Text>
            <Text muted size="xs">
              点击行标题或列号选择节点并高亮其邻居；点击有关系的格子查看该对节点的来源说明。符号：提=提及/引用，资=共享资源，共=同
              bot 共现，名=同名共享。列号对应：{matrixNodes.map((skill, index) => `#${index + 1} ${skill.name}`).join('；')}。
            </Text>
            <Box direction="column" gap="none" scroll="x">
              <Box direction="row" gap="none" align="center">
                <Box width={150} paddingX="xs">
                  <Text size="xs" muted weight="semibold">
                    节点（{matrixNodes.length}）
                  </Text>
                </Box>
                {matrixNodes.map((col, colIndex) => (
                  <Box
                    key={`col-${col.id}`}
                    width={30}
                    align="center"
                    background={col.id === selectedId ? 'accent' : 'none'}
                    radius="sm"
                  >
                    <Button
                      size="xs"
                      variant="ghost"
                      tone={col.id === selectedId ? 'accent' : 'neutral'}
                      onPress={() => selectGraphNode(col.id)}
                    >
                      {`#${colIndex + 1}`}
                    </Button>
                  </Box>
                ))}
              </Box>
              {matrixNodes.map((row) => (
                <Box key={`row-${row.id}`} direction="row" gap="none" align="center">
                  <Box
                    width={150}
                    paddingX="xs"
                    background={row.id === selectedId ? 'muted' : 'none'}
                    radius="sm"
                  >
                    <Button
                      size="xs"
                      variant="ghost"
                      tone={row.id === selectedId ? 'accent' : 'neutral'}
                      onPress={() => selectGraphNode(row.id)}
                    >
                      {truncate(nodeShortName(row), 18)}
                    </Button>
                  </Box>
                  {matrixNodes.map((col) => {
                    if (row.id === col.id) {
                      return (
                        <Box key={`cell-${row.id}-${col.id}`} width={30} align="center">
                          <Text size="xs" muted>
                            ·
                          </Text>
                        </Box>
                      )
                    }
                    const cellRelations = pairIndex.get(localPairKey(row.id, col.id)) ?? []
                    const symbols = cellRelations.map((relation) => RELATION_META[relation.type].symbol).join('')
                    if (symbols === '') {
                      return (
                        <Box key={`cell-${row.id}-${col.id}`} width={30} align="center">
                          <Text size="xs" muted>
                            ·
                          </Text>
                        </Box>
                      )
                    }
                    const isPair =
                      pairChoice !== null &&
                      ((pairChoice.a === row.id && pairChoice.b === col.id) ||
                        (pairChoice.a === col.id && pairChoice.b === row.id))
                    const rowOrColSelected = row.id === selectedId || col.id === selectedId
                    return (
                      <Box
                        key={`cell-${row.id}-${col.id}`}
                        width={30}
                        align="center"
                        background={isPair ? 'accent' : rowOrColSelected ? 'muted' : 'none'}
                        radius="sm"
                      >
                        <Button
                          size="xs"
                          variant="ghost"
                          tone={relationTone(cellRelations[0].type)}
                          onPress={() => {
                            set(graphNodeAtom, row.id)
                            set(graphPairAtom, { a: row.id, b: col.id })
                          }}
                        >
                          {symbols}
                        </Button>
                      </Box>
                    )
                  })}
                </Box>
              ))}
            </Box>

            {pairChoice ? (
              <Box background="muted" radius="sm" padding="sm">
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs" wrap>
                    <Text weight="semibold" size="xs">
                      选中关系：{nameOf(pairChoice.a)} ↔ {nameOf(pairChoice.b)}
                    </Text>
                    <Button size="xs" variant="ghost" onPress={() => set(graphPairAtom, null)}>
                      清除选中
                    </Button>
                  </Row>
                  {(() => {
                    const pairRelations =
                      pairIndex.get(localPairKey(pairChoice.a, pairChoice.b)) ?? []
                    if (pairRelations.length === 0) {
                      return (
                        <Text muted size="xs">
                          该对节点在当前筛选下没有关系。
                        </Text>
                      )
                    }
                    return pairRelations.map((relation, index) => (
                      <Stack key={`pair-rel-${index}`} gap="none">
                        <Row gap="xs" wrap align="center">
                          <Badge tone={relationTone(relation.type)}>
                            {RELATION_META[relation.type].label}
                          </Badge>
                        </Row>
                        {relationSourceNotes(relation, nameOf).map((note, noteIndex) => (
                          <Text key={`pair-note-${index}-${noteIndex}`} size="xs" muted>
                            · {note}
                          </Text>
                        ))}
                      </Stack>
                    ))
                  })()}
                </Stack>
              </Box>
            ) : null}
          </Stack>
        </Box>
      ) : (
        <EmptyState
          title="未发现技能之间的关系"
          description="当不同技能互相提及、共享脚本资源、安装在同一个 bot 或同名共享时，这里会出现关系图。"
          icon="branch"
        />
      )}

      {selectedSkill ? (
        <Box border radius="sm" padding="sm">
          <Stack gap="xs">
            <Row justify="between" align="center" wrap gap="xs">
              <Text weight="semibold" size="sm">
                节点详情：{selectedSkill.name}
              </Text>
              <Button
                size="xs"
                icon="puzzle"
                variant="ghost"
                onPress={() => {
                  selectSkill(selectedSkill.id)
                  set(tabAtom, 'skills')
                }}
              >
                在技能列表中查看
              </Button>
            </Row>
            <Row gap="xs" wrap>
              <Badge tone={selectedSkill.source === 'global' ? 'accent' : 'neutral'}>
                {sourceLabel(selectedSkill)}
              </Badge>
              <Badge tone="neutral">{selectedRelationList.length} 条关系</Badge>
              {selectedSkill.isSymlink ? <Badge tone="accent">软链接</Badge> : null}
              {!selectedSkill.enabled ? <Badge tone="warning">已禁用</Badge> : null}
              {selectedSkill.provenance ? (
                <Badge tone="neutral">
                  {selectedSkill.provenance.mode === 'symlink' ? '软链接共享' : '复制共享'}
                </Badge>
              ) : null}
            </Row>
            <Text size="xs">{selectedSkill.description || '（无描述）'}</Text>
            <Text size="xs" muted>
              目录：{selectedSkill.dirPath}
            </Text>
            <Text size="xs" muted>
              哈希：{selectedSkill.hash.slice(0, 16)} · {selectedSkill.versionCount} 个版本 · 资源{' '}
              {selectedSkill.resourceCount} 个
            </Text>
          </Stack>
        </Box>
      ) : null}

      {selectedId ? (
        <Box border radius="sm" padding="sm">
          <Stack gap="xs">
            <Text weight="semibold" size="sm">
              与「{nameOf(selectedId)}」相关的边（{selectedRelationList.length}）
            </Text>
            {selectedRelationList.length === 0 ? (
              <Text muted size="xs">
                该节点在当前筛选下没有关联关系。
              </Text>
            ) : (
              selectedRelationList.map((relation, index) => (
                <Box key={`edge-${selectedId}-${index}`} background="muted" radius="sm" padding="xs">
                  <Stack gap="none">
                    <Row gap="xs" wrap align="center">
                      <Badge tone={relationTone(relation.type)}>
                        {RELATION_META[relation.type].label}
                      </Badge>
                      <Text size="xs" weight="medium">
                        {nameOf(relation.a)} ↔ {nameOf(relation.b)}
                      </Text>
                    </Row>
                    {relationSourceNotes(relation, nameOf).map((note, noteIndex) => (
                      <Text key={`edge-note-${selectedId}-${index}-${noteIndex}`} size="xs" muted>
                        · {note}
                      </Text>
                    ))}
                  </Stack>
                </Box>
              ))
            )}
          </Stack>
        </Box>
      ) : null}
    </Stack>
  )
}
