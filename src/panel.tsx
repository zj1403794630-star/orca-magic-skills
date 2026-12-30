// No build step: Orca strips the types and compiles the JSX when the panel loads.
// All data comes from src/worker.ts through `plugin.request`. Edits, creates, imports,
// shares, rollbacks and restores become pending proposals first; enable/disable and delete
// call direct worker operations (delete asks for confirmation) because their fsops
// primitives already validate, snapshot and record a version on their own.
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
import { parseUnifiedDiff, preserveDiffIndentation } from './core/diffView'
import {
  autoSessionIdleMinutes,
  autoWriteDebounceMinutes,
  validateAutoPolicyMinutes
} from './core/limits'
import { relationSourceNotes } from './core/relationNotes'
import { analyzeSkillContent } from './core/risk'
import type {
  AutoPolicySettings,
  CheckpointPage,
  DiffResponse,
  DiffResult,
  DirectOperationInput,
  DirectOperationKind,
  FileChange,
  PendingDiffPage,
  ProposalKind,
  ProposalListItem,
  ProposalPreviewPage,
  ProposalPreviewSummary,
  ImportInspection,
  MigrationStatus,
  RefreshResult,
  Relation,
  RelationType,
  RiskIssue,
  ShareMode,
  SharingGroup,
  SkillDetail,
  SkillResource,
  SkillSource,
  SkillSummary,
  TrashEntry,
  VersionOrigin,
  VersionSummary
} from './types'
import { EMPTY_DIFF_REF } from './types'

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
type ActionErrorKind = 'record' | 'delete' | 'setEnabled' | 'publish' | 'discard' | 'annotate' | 'proposal' | 'operation' | 'other'
type ActionErrorContext = {
  kind: ActionErrorKind
  skillId?: string
  proposalId?: string
  versionId?: string
}
type ActionErrorState = ActionErrorContext & {
  label: string
  message: string
}
/** Structured last-action error (independent of localized message prefixes). */
const lastActionErrorAtom = atom<ActionErrorState | null>(null)
const autoPolicyAtom = atom<AutoPolicySettings | null>(null)
const autoPolicyDraftAtom = atom<{ idle: string; debounce: string } | null>(null)
const autoPolicyErrorAtom = atom<string | null>(null)
const autoPolicySavingAtom = atom(false)
const migrationStatusAtom = atom<MigrationStatus | null>(null)
const historyDirtyAtom = atom(false)
const skillsExpandedAtom = atom(false)
const confirmAtom = atom<ConfirmAction | null>(null)
const publishNoteAtom = atom('')
/** Set after a failed refresh; pauses automatic (event-driven) refreshes until a manual retry succeeds. */
const refreshPausedAtom = atom(false)
const skillContentAtom = atom<{ skillId: string; content: string; truncated: boolean } | null>(null)
const skillContentLoadingAtom = atom(false)
const skillResourcesAtom = atom<{
  skillId: string
  files: SkillResource[]
  total: number
  hasMore: boolean
} | null>(null)
const pendingDiffPageAtom = atom<PendingDiffPage | null>(null)
const checkpointPageAtom = atom<{ skillId: string; page: CheckpointPage } | null>(null)
const checkpointLoadingAtom = atom<string | null>(null)
const historyVersionsAtom = atom<{
  skillId: string
  versions: VersionSummary[]
  total: number
  hasMore: boolean
  loadingMore: boolean
} | null>(null)
const historyDiffPageAtom = atom<{
  skillId: string
  response: DiffResponse
  loadingMore: boolean
  baseRef: string
  targetRef: string
} | null>(null)
const historyDiffLoadingAtom = atom<{
  skillId: string
  baseRef: string
  targetRef: string
  append: boolean
} | null>(null)
type CachedHistoryDiff = {
  baseRef: string
  targetRef: string
  response: DiffResponse
}
/** Loaded version-pair diffs (including appended pages), newest entries kept up to the limit. */
const historyDiffCacheAtom = atom<Record<string, CachedHistoryDiff>>({})
const HISTORY_DIFF_CACHE_LIMIT = 24
const proposalPreviewsAtom = atom<Record<string, ProposalPreviewPage>>('sp.proposalPreviews', {})
const proposalPreviewOpenAtom = atom<Record<string, boolean>>('sp.proposalPreviewOpen', {})
const proposalPreviewLoadingAtom = atom<string | null>(null)
/** Where a preview id's paged preview comes from: legacy proposal.preview or direct operation.preview. */
const previewKindAtom = atom<Record<string, 'proposal' | 'operation'>>({})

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
const importOpenAtom = atom('sp.importOpen', false)
function emptyImportForm(scope: SkillSource = 'global', botId = ''): ImportForm {
  return { scope, botId, sourcePath: '' }
}
const importFormAtom = atom<ImportForm>('sp.importForm', emptyImportForm())
const importInspectAtom = atom<{ key: string; inspection: ImportInspection } | null>(null)
const importInspectingAtom = atom(false)
const importPickingAtom = atom(false)
const importErrorAtom = atom<string | null>(null)
/** Monotonic token so stale preview responses never overwrite a newer selection. */
let importInspectSeq = 0

const historySkillIdAtom = atom<string | null>(null)
const historyDetailAtom = atom<SkillDetail | null>(null)
const historyLoadingAtom = atom(false)
const historyDiffBaseAtom = atom('')
const historyDiffTargetAtom = atom('')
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

type EditDraft = {
  skillId: string
  baseHash: string
  baseTreeHash: string
  content: string
  note: string
}

type CreateForm = {
  scope: SkillSource
  botId: string
  dirName: string
  name: string
  description: string
  content: string
}

type ImportForm = {
  scope: SkillSource
  botId: string
  sourcePath: string
}

type ConfirmAction =
  | { kind: 'publishProposal'; proposalId: string; label: string }
  | { kind: 'discardProposal'; proposalId: string; label: string }
  | { kind: 'annotate'; skillId: string; versionId: string; note: string; label: string }
  | { kind: 'record'; skillId: string; note: string; label: string }
  | { kind: 'deleteSkill'; skillId: string; label: string }
  | {
      kind: 'directOperation'
      token: string
      operationKind: DirectOperationKind
      label: string
      skillId?: string
      versionId?: string
      trashId?: string
    }

const DIRECT_OPERATION_LABELS: Record<DirectOperationKind, string> = {
  edit: '保存编辑修改',
  create: '新建技能',
  import: '导入技能',
  share: '共享技能',
  rollback: '回退到历史版本',
  restore: '从回收站恢复',
  'session-commit': '完成修改会话并记录版本',
  'session-abandon': '放弃修改会话',
  'checkpoint-restore': '恢复会话检查点'
}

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

const KIND_META: Record<ProposalKind, { label: string; tone: Tone; icon: IconName }> = {
  edit: { label: '编辑草稿', tone: 'accent', icon: 'edit' },
  create: { label: '新建技能', tone: 'success', icon: 'add' },
  import: { label: '导入技能', tone: 'accent', icon: 'download' },
  share: { label: '共享技能', tone: 'accent', icon: 'link' },
  disable: { label: '停用', tone: 'warning', icon: 'pause' },
  enable: { label: '启用', tone: 'success', icon: 'play' },
  delete: { label: '删除', tone: 'danger', icon: 'delete' },
  rollback: { label: '回退', tone: 'warning', icon: 'refresh' },
  restore: { label: '恢复', tone: 'accent', icon: 'upload' },
  'session-commit': { label: '完成修改会话', tone: 'success', icon: 'check' },
  'session-abandon': { label: '放弃修改会话', tone: 'danger', icon: 'close' },
  'checkpoint-restore': { label: '恢复检查点', tone: 'warning', icon: 'refresh' }
}

const ORIGIN_LABELS: Record<VersionOrigin, string> = {
  baseline: '基线快照',
  edit: '编辑保存',
  external: '外部修改（旧）',
  'auto-write': '直写自动记录',
  session: '会话提交',
  rollback: '回退',
  backup: '自动保留',
  create: '新建',
  import: '导入',
  manual: '手动记录',
  publish: '发布生效',
  disable: '停用',
  enable: '启用',
  delete: '删除',
  restore: '恢复'
}

function originTone(origin: VersionOrigin): Tone {
  if (
    origin === 'rollback' ||
    origin === 'external' ||
    origin === 'auto-write' ||
    origin === 'disable'
  ) {
    return 'warning'
  }
  if (origin === 'session') return 'success'
  if (origin === 'delete') return 'danger'
  if (
    origin === 'edit' ||
    origin === 'create' ||
    origin === 'publish' ||
    origin === 'enable' ||
    origin === 'restore'
  ) {
    return 'accent'
  }
  if (origin === 'import') return 'success'
  return 'neutral'
}

function sourceLabel(skill: { source: SkillSource; botName?: string; botId?: string }): string {
  if (skill.source === 'global') return '全局'
  return `bot：${skill.botName ?? skill.botId ?? ''}`
}

function nodeShortName(skill: {
  name: string
  source: SkillSource
  botName?: string
  botId?: string
}): string {
  if (skill.source === 'global') return skill.name
  return `${skill.name}@${skill.botName ?? skill.botId ?? 'bot'}`
}

function truncate(text: string, max = 60): string {
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

function formatDateTime(at: number, includeSeconds = false): string {
  if (!Number.isFinite(at) || at <= 0) return '时间未知'
  const date = new Date(at)
  const pad = (value: number) => String(value).padStart(2, '0')
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`
  return includeSeconds ? `${base}:${pad(date.getSeconds())}` : base
}

function formatTime(at: number): string {
  return formatDateTime(at, true)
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

function proposalTargetId(proposal: ProposalListItem): string | null {
  if (proposal.kind === 'share') return proposal.sourceId
  if (proposal.kind === 'create' || proposal.kind === 'import') return null
  return proposal.skillId
}

function disabledLocationLabel(location?: string): string {
  if (location === 'legacy-file') return '旧停用文件'
  if (location === 'disabled-dir') return '禁用目录'
  return '未知位置'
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

function fileChangeBadge(change: FileChange): { label: string; tone: Tone } {
  if (change.type === 'added') return { label: '新增', tone: 'success' }
  if (change.type === 'removed') return { label: '删除', tone: 'danger' }
  return { label: '修改', tone: 'warning' }
}

function fileChangeSizeText(change: FileChange): string {
  if (change.type === 'added') return `${change.newSize ?? 0} 字节`
  if (change.type === 'removed') return `原 ${change.oldSize ?? 0} 字节`
  return `${change.oldSize ?? 0} → ${change.newSize ?? 0} 字节`
}

function renderDiffCardHeader(options: {
  label: string
  tone: Tone
  path: string
  metaText?: string
  adds?: number
  dels?: number
  binary?: boolean
}): OrcaNode {
  return (
    <Box background="muted" radius="sm" paddingX="xs" paddingY="xs">
      <Row gap="xs" wrap align="center">
        <Badge tone={options.tone}>{options.label}</Badge>
        <Text size="xs" weight="medium">
          {options.path}
        </Text>
        {options.metaText ? (
          <Text size="xs" muted>
            {options.metaText}
          </Text>
        ) : null}
        {options.binary ? <Badge tone="neutral">二进制</Badge> : null}
        {options.adds !== undefined && options.adds > 0 ? (
          <Badge tone="success">+{options.adds}</Badge>
        ) : null}
        {options.dels !== undefined && options.dels > 0 ? (
          <Badge tone="danger">-{options.dels}</Badge>
        ) : null}
      </Row>
    </Box>
  )
}

function renderUnifiedDiffRows(diff: DiffResult): OrcaNode {
  const rows = parseUnifiedDiff(diff.unified)
  if (rows.length === 0) {
    return (
      <Box padding="xs">
        <Text size="xs" muted>
          规范化后文本内容一致，无行级差异。
        </Text>
      </Box>
    )
  }
  const digitsOf = (line: number | null): number => (line === null ? 0 : String(line).length)
  const maxLineDigits = rows.reduce(
    (max, row) => Math.max(max, digitsOf(row.oldLine), digitsOf(row.newLine)),
    2
  )
  // Fixed columns for the whole file diff: both line-number gutters get the same width big
  // enough for the widest line number on this page, the +/- marker column is independent, and
  // the content column is the only flexible/wrapping column.
  const gutterWidth = Math.max(40, maxLineDigits * 8 + 16)
  const markerWidth = 22
  return (
    <Box direction="column" gap="none">
      {rows.map((row, index) => {
        const rowKey = `diff-${row.kind}-${index}`
        if (row.kind === 'hunk') {
          return (
            <Box
              key={rowKey}
              direction="row"
              gap="none"
              align="center"
              background="muted"
              border
              radius="sm"
              paddingY="xs"
            >
              <Box
                width={gutterWidth}
                minWidth={gutterWidth}
                maxWidth={gutterWidth}
                shrink={false}
                paddingX="xs"
                align="end"
              >
                <Text size="xs" muted>
                  {' '}
                </Text>
              </Box>
              <Box
                width={gutterWidth}
                minWidth={gutterWidth}
                maxWidth={gutterWidth}
                shrink={false}
                paddingX="xs"
                align="end"
              >
                <Text size="xs" muted>
                  {' '}
                </Text>
              </Box>
              <Box
                width={markerWidth}
                minWidth={markerWidth}
                maxWidth={markerWidth}
                shrink={false}
                align="center"
              >
                <Text size="xs" muted>
                  {' '}
                </Text>
              </Box>
              <Box grow shrink minWidth={0} paddingX="sm" paddingY="xs">
                <Text size="xs" weight="semibold" muted>
                  {row.text}
                </Text>
              </Box>
            </Box>
          )
        }
        if (row.kind === 'meta') {
          return (
            <Box
              key={rowKey}
              direction="row"
              gap="none"
              align="center"
              background="muted"
              paddingY="xs"
            >
              <Box
                width={gutterWidth}
                minWidth={gutterWidth}
                maxWidth={gutterWidth}
                shrink={false}
                paddingX="xs"
                align="end"
              >
                <Text size="xs" muted>
                  {' '}
                </Text>
              </Box>
              <Box
                width={gutterWidth}
                minWidth={gutterWidth}
                maxWidth={gutterWidth}
                shrink={false}
                paddingX="xs"
                align="end"
              >
                <Text size="xs" muted>
                  {' '}
                </Text>
              </Box>
              <Box
                width={markerWidth}
                minWidth={markerWidth}
                maxWidth={markerWidth}
                shrink={false}
                align="center"
              >
                <Text size="xs" muted>
                  {' '}
                </Text>
              </Box>
              <Box grow shrink minWidth={0} paddingX="sm" paddingY="xs">
                <Text size="xs" tone="warning">
                  {row.text}
                </Text>
              </Box>
            </Box>
          )
        }
        const isAdd = row.kind === 'add'
        const isDel = row.kind === 'del'
        const background: 'success' | 'danger' | 'none' = isAdd
          ? 'success'
          : isDel
            ? 'danger'
            : 'none'
        const lineTone: Tone | undefined = isAdd ? 'success' : isDel ? 'danger' : undefined
        const content = preserveDiffIndentation(row.text)
        return (
          <Box
            key={rowKey}
            direction="row"
            gap="none"
            align="start"
            background={background}
          >
            <Box
              width={gutterWidth}
              minWidth={gutterWidth}
              maxWidth={gutterWidth}
              shrink={false}
              paddingX="xs"
              align="end"
            >
              <Text size="xs" muted={!isDel} tone={isDel ? 'danger' : undefined}>
                {row.oldLine === null ? ' ' : String(row.oldLine)}
              </Text>
            </Box>
            <Box
              width={gutterWidth}
              minWidth={gutterWidth}
              maxWidth={gutterWidth}
              shrink={false}
              paddingX="xs"
              align="end"
            >
              <Text size="xs" muted={!isAdd} tone={isAdd ? 'success' : undefined}>
                {row.newLine === null ? ' ' : String(row.newLine)}
              </Text>
            </Box>
            <Box
              width={markerWidth}
              minWidth={markerWidth}
              maxWidth={markerWidth}
              shrink={false}
              align="center"
            >
              <Text size="xs" tone={lineTone} muted={!lineTone} weight="semibold">
                {row.marker === '' || row.marker === ' ' ? ' ' : row.marker}
              </Text>
            </Box>
            <Box grow shrink minWidth={0} paddingX="sm">
              <Text size="xs" tone={lineTone}>
                {content === '' ? ' ' : content}
              </Text>
            </Box>
          </Box>
        )
      })}
    </Box>
  )
}

function renderSkillDiffCard(
  diff: DiffResult,
  options?: { label?: string; tone?: Tone; metaText?: string }
): OrcaNode {
  return (
    <Box border radius="sm" background="card">
      <Stack gap="none">
        {renderDiffCardHeader({
          label: options?.label ?? '修改',
          tone: options?.tone ?? 'warning',
          path: 'SKILL.md',
          metaText: options?.metaText,
          adds: diff.adds,
          dels: diff.dels
        })}
        {renderUnifiedDiffRows(diff)}
        {diff.truncated ? (
          <Box paddingX="xs" paddingY="xs">
            <Text size="xs" tone="warning">
              差异过长，仅展示前一部分。
            </Text>
          </Box>
        ) : null}
      </Stack>
    </Box>
  )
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
        const badge = fileChangeBadge(change)
        const sizeText = fileChangeSizeText(change)
        const diff = change.diff
        const hasLineDiff = Boolean(diff && !diff.identical)
        const binaryText =
          change.type === 'added'
            ? `新增二进制文件（哈希 ${change.newHash?.slice(0, 8) ?? '未知'}），不显示行级 diff。`
            : change.type === 'removed'
              ? `删除二进制文件（原哈希 ${change.oldHash?.slice(0, 8) ?? '未知'}），不显示行级 diff。`
              : `二进制文件内容已变化（哈希 ${change.oldHash?.slice(0, 8)} → ${
                  change.newHash?.slice(0, 8)
                }），不显示行级 diff。`
        const omittedText =
          change.path === 'SKILL.md'
            ? 'SKILL.md 行级差异见上方「SKILL.md 行级差异」；若上方未显示表示内容无行级差异。'
            : change.type === 'added'
              ? '新增文件行级差异已省略（文件过大或超出响应大小预算）。'
              : change.type === 'removed'
                ? '删除文件行级差异已省略（文件过大或超出响应大小预算）。'
                : '行级差异已省略（文件过大或超出响应大小预算）。'
        return (
          <Box
            key={`fc-${change.type}-${change.path}`}
            border
            radius="sm"
            background="card"
          >
            <Stack gap="none">
              {renderDiffCardHeader({
                label: badge.label,
                tone: badge.tone,
                path: change.path,
                metaText: sizeText,
                adds: diff && !diff.identical ? diff.adds : undefined,
                dels: diff && !diff.identical ? diff.dels : undefined,
                binary: change.binary === true
              })}
              {change.binary ? (
                <Box padding="xs">
                  <Text size="xs" muted>
                    {binaryText}
                  </Text>
                </Box>
              ) : null}
              {!change.binary && change.diffOmitted ? (
                <Box padding="xs">
                  <Text size="xs" muted>
                    {omittedText}
                  </Text>
                </Box>
              ) : null}
              {!change.binary && !change.diffOmitted && hasLineDiff && diff ? (
                <>
                  {renderUnifiedDiffRows(diff)}
                  {diff.truncated ? (
                    <Box paddingX="xs" paddingY="xs">
                      <Text size="xs" tone="warning">
                        差异过长，仅展示前一部分。
                      </Text>
                    </Box>
                  ) : null}
                </>
              ) : null}
              {!change.binary && !change.diffOmitted && diff && diff.identical ? (
                <Box padding="xs">
                  <Text size="xs" muted>
                    规范化后文本内容一致，无行级差异。
                  </Text>
                </Box>
              ) : null}
              {!change.binary && !change.diffOmitted && !diff ? (
                <Box padding="xs">
                  <Text size="xs" muted>
                    仅显示文件级变更（未内联行级差异）。
                  </Text>
                </Box>
              ) : null}
            </Stack>
          </Box>
        )
      })}
    </Stack>
  )
}

// ---------------------------------------------------------------------------
// Worker calls
// ---------------------------------------------------------------------------

let refreshInFlight: Promise<RefreshResult | null> | null = null

async function refreshAll(options?: {
  silent?: boolean
  manual?: boolean
}): Promise<RefreshResult | null> {
  const paused = read(refreshPausedAtom)
  // After a failure, automatic (event-driven) refreshes stay off until a manual retry succeeds.
  if (paused && !options?.manual) return read(stateAtom)
  if (refreshInFlight) return options?.silent ? read(stateAtom) : refreshInFlight
  const run = doRefreshAll(options).finally(() => {
    refreshInFlight = null
  })
  refreshInFlight = run
  return run
}

async function doRefreshAll(options?: {
  silent?: boolean
  manual?: boolean
}): Promise<RefreshResult | null> {
  if (!options?.silent) set(refreshingAtom, true)
  const previous = read(stateAtom)
  try {
    const result = await plugin.request('skills.refresh')
    set(refreshPausedAtom, false)
    set(stateAtom, result)
    set(errorAtom, null)
    set(initialLoadingAtom, false)

    const filter = read(skillFilterAtom)
    const search = read(skillSearchAtom)
    const selected = read(selectedSkillIdAtom)
    if (selected) {
      if (skillVisibleInState(result, selected, filter, search)) void loadDetail(selected, true)
      else clearSkillSelection()
    } else if (previous === null && result.skills.length > 0) {
      const visibleSkills = result.skills.filter((skill) => skillMatchesFilters(skill, filter, search))
      const first = visibleSkills.find((skill) => skill.enabled) ?? visibleSkills[0]
      if (first) {
        set(selectedSkillIdAtom, first.id)
        void loadDetail(first.id)
      }
    }

    const historyId = read(historySkillIdAtom)
    if (historyId && !result.skills.some((skill) => skill.id === historyId)) {
      set(historySkillIdAtom, null)
      set(historyDetailAtom, null)
      set(historyVersionsAtom, null)
      set(historyDiffPageAtom, null)
      set(historyDiffLoadingAtom, null)
      set(pendingDiffPageAtom, null)
      set(historyDirtyAtom, false)
    } else if (historyId) {
      if (read(tabAtom) === 'history') {
        // Keep the visible history tab in sync with event/manual refreshes.
        await loadHistoryDetail(historyId, false)
        const refreshedDetail = read(historyDetailAtom)
        const pendingConfirm = read(confirmAtom)
        if (
          pendingConfirm &&
          pendingConfirm.kind === 'record' &&
          pendingConfirm.skillId === historyId &&
          refreshedDetail &&
          (refreshedDetail.summary.session?.active ||
            (!refreshedDetail.pendingChange && !refreshedDetail.pendingResourcesChanged))
        ) {
          set(confirmAtom, null)
        }
      } else {
        // Don't fetch history versions/diffs while the history tab is closed; load on entry.
        set(historyDirtyAtom, true)
      }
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

    const notices: string[] = []
    if (result.baselineCreated > 0) {
      notices.push(`已为 ${result.baselineCreated} 个技能建立整目录基线快照（首次扫描自动创建）。`)
    }
    if (result.sessionRecorded > 0) {
      notices.push(
        `检测到 ${result.sessionRecorded} 个技能结束修改会话（已删除 .skill-edit.json），每个技能已记录 1 个净差异版本。`
      )
    }
    if (result.autoSessionRecorded > 0) {
      notices.push(
        `检测到 ${result.autoSessionRecorded} 个自动修改会话空闲超时，已自动删除标记并收尾记录 1 个净差异版本。`
      )
    }
    if (result.autoRecorded > 0) {
      notices.push(
        `检测到 ${result.autoRecorded} 个技能存在未声明直写，已自动补记「直写自动记录」版本（连续改动会在 ${effectiveAutoWriteDebounceMinutes()} 分钟内合并）。`
      )
    }
    if (result.autoMerged > 0) {
      notices.push(
        `有 ${result.autoMerged} 个技能的连续未声明直写已自动合并到最近的「直写自动记录」版本（防抖窗口 ${effectiveAutoWriteDebounceMinutes()} 分钟）。`
      )
    }
    if (result.sessionsActive > 0) {
      notices.push(
        `有 ${result.sessionsActive} 个技能正在修改中（未完成）：未写入版本，仅保存检查点；自动会话空闲 ${effectiveAutoSessionIdleMinutes()} 分钟后或删除 .skill-edit.json 后刷新会自动记录 1 个净差异版本。`
      )
    }
    if (notices.length > 0 && (!options?.silent || !read(noticeAtom))) {
      set(noticeAtom, notices.join(' '))
    }
    return result
  } catch (error) {
    set(refreshPausedAtom, true)
    set(errorAtom, `刷新失败：${describeError(error)}。已停止自动重试，请检查后点击「重试」。`)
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
    if (read(selectedSkillIdAtom) === id) {
      set(detailAtom, detail)
      set(skillResourcesAtom, {
        skillId: id,
        files: detail.resources,
        total: detail.resourceTotal,
        hasMore: detail.hasMoreResources
      })
      // Full SKILL.md content is loaded lazily: detail carries a bounded preview; editing or
      // clicking "load full content"/source view requests the full text.
    }
  } catch (error) {
    set(errorAtom, `读取技能详情失败：${describeError(error)}`)
  } finally {
    set(detailLoadingAtom, false)
  }
}

async function loadCheckpoint(id: string, offset = 0): Promise<void> {
  set(checkpointLoadingAtom, id)
  set(errorAtom, null)
  try {
    const page = await plugin.request('session.checkpoint', {
      id,
      fileOffset: offset,
      fileLimit: 30
    })
    const previous = read(checkpointPageAtom)
    if (previous && previous.skillId === id && offset > 0) {
      set(checkpointPageAtom, {
        skillId: id,
        page: {
          ...page,
          files: [...previous.page.files, ...page.files],
          offset: previous.page.offset
        }
      })
    } else {
      set(checkpointPageAtom, { skillId: id, page })
    }
  } catch (error) {
    set(errorAtom, `读取检查点失败：${describeError(error)}`)
  } finally {
    set(checkpointLoadingAtom, null)
  }
}

async function loadSkillContent(id: string): Promise<void> {
  const existing = read(skillContentAtom)
  if (existing && existing.skillId === id) return
  set(skillContentLoadingAtom, true)
  try {
    let offset = 0
    let content = ''
    let truncated = false
    for (;;) {
      const chunk = await plugin.request('skills.fileContent', {
        id,
        path: 'SKILL.md',
        offset,
        limit: 32_000
      })
      content += chunk.content
      if (!chunk.hasMore) break
      if (content.length >= 300_000 || chunk.content.length === 0) {
        truncated = true
        break
      }
      offset += chunk.content.length
    }
    if (read(selectedSkillIdAtom) === id) {
      set(skillContentAtom, { skillId: id, content, truncated })
    }
  } catch (error) {
    set(errorAtom, `读取 SKILL.md 内容失败：${describeError(error)}`)
  } finally {
    set(skillContentLoadingAtom, false)
  }
}

async function loadMoreResources(skillId: string): Promise<void> {
  const current = read(skillResourcesAtom)
  if (!current || current.skillId !== skillId || !current.hasMore) return
  try {
    const page = await plugin.request('skills.files', {
      id: skillId,
      offset: current.files.length,
      limit: 50
    })
    const latest = read(skillResourcesAtom)
    if (latest && latest.skillId === skillId) {
      set(skillResourcesAtom, {
        skillId,
        files: [...latest.files, ...page.files],
        total: page.total,
        hasMore: page.hasMore
      })
    }
  } catch (error) {
    set(errorAtom, `加载资源文件失败：${describeError(error)}`)
  }
}

type HistoryDiffPair = {
  base: string
  target: string
  baseLabel: string
  targetLabel: string
  baseAt?: number
  targetAt?: number
}

function historyAdjacentPair(
  versions: VersionSummary[],
  versionTotal: number,
  targetId: string
): HistoryDiffPair | null {
  const index = versions.findIndex((version) => version.id === targetId)
  if (index === -1) return null
  const targetLabel = `v${versionTotal - index}`
  if (index + 1 < versions.length) {
    return {
      base: versions[index + 1].id,
      target: targetId,
      baseLabel: `v${versionTotal - index - 1}`,
      targetLabel,
      baseAt: versions[index + 1].at,
      targetAt: versions[index].at
    }
  }
  if (versions.length === versionTotal) {
    return {
      base: EMPTY_DIFF_REF,
      target: targetId,
      baseLabel: '空基线',
      targetLabel,
      targetAt: versions[index].at
    }
  }
  return null
}

function defaultHistoryAdjacentPair(
  versions: VersionSummary[],
  versionTotal: number
): HistoryDiffPair | null {
  if (versions.length === 0) return null
  return historyAdjacentPair(versions, versionTotal, versions[0].id)
}

function historyDiffPairLabel(pair: HistoryDiffPair): string {
  return `${pair.baseLabel} → ${pair.targetLabel}`
}

function historyVersionTimeLabel(label: string, at?: number): string {
  return at !== undefined ? `${label}（${formatDateTime(at)}）` : label
}

function historyDiffPairDateTimeLabel(pair: HistoryDiffPair): string {
  return `${historyVersionTimeLabel(pair.baseLabel, pair.baseAt)} → ${historyVersionTimeLabel(
    pair.targetLabel,
    pair.targetAt
  )}`
}

function historyPairForRefs(
  versions: VersionSummary[],
  versionTotal: number,
  baseRef: string,
  targetRef: string
): HistoryDiffPair | null {
  const targetIndex = versions.findIndex((version) => version.id === targetRef)
  if (targetIndex === -1) return null
  const targetLabel = `v${versionTotal - targetIndex}`
  const targetAt = versions[targetIndex].at
  if (baseRef === EMPTY_DIFF_REF) {
    return { base: baseRef, target: targetRef, baseLabel: '空基线', targetLabel, targetAt }
  }
  const baseIndex = versions.findIndex((version) => version.id === baseRef)
  if (baseIndex === -1) return null
  return {
    base: baseRef,
    target: targetRef,
    baseLabel: `v${versionTotal - baseIndex}`,
    targetLabel,
    baseAt: versions[baseIndex].at,
    targetAt
  }
}

function historyDiffCacheKey(skillId: string, baseRef: string, targetRef: string): string {
  return `${skillId}|${baseRef}|${targetRef}`
}

function readCachedHistoryDiff(
  skillId: string,
  baseRef: string,
  targetRef: string
): CachedHistoryDiff | null {
  return read(historyDiffCacheAtom)[historyDiffCacheKey(skillId, baseRef, targetRef)] ?? null
}

function cacheHistoryDiff(
  skillId: string,
  baseRef: string,
  targetRef: string,
  response: DiffResponse
): void {
  const key = historyDiffCacheKey(skillId, baseRef, targetRef)
  const current = read(historyDiffCacheAtom)
  const next: Record<string, CachedHistoryDiff> = { ...current, [key]: { baseRef, targetRef, response } }
  const keys = Object.keys(next)
  while (keys.length > HISTORY_DIFF_CACHE_LIMIT) {
    const oldest = keys.shift()
    if (oldest !== undefined) delete next[oldest]
  }
  set(historyDiffCacheAtom, next)
}

async function loadHistoryDetail(id: string, resetSelection: boolean): Promise<void> {
  set(historyLoadingAtom, true)
  try {
    const previousPage = read(historyVersionsAtom)
    const previousLatestId =
      previousPage && previousPage.skillId === id ? previousPage.versions[0]?.id : undefined
    const detail = await plugin.request('skills.detail', { id })
    if (read(historySkillIdAtom) !== id) return
    set(historyDetailAtom, detail)

    const versionsPage = await plugin.request('history.versions', { id, offset: 0, limit: 20 })
    if (read(historySkillIdAtom) !== id) return
    set(historyVersionsAtom, {
      skillId: id,
      versions: versionsPage.versions,
      total: versionsPage.total,
      hasMore: versionsPage.hasMore,
      loadingMore: false
    })
    set(historyDirtyAtom, false)

    const latestChanged =
      previousLatestId !== undefined && previousLatestId !== versionsPage.versions[0]?.id
    const shouldResetSelection = resetSelection || latestChanged
    let autoDiff: HistoryDiffPair | null = null
    if (shouldResetSelection) {
      autoDiff = defaultHistoryAdjacentPair(versionsPage.versions, versionsPage.total)
      set(historyDiffBaseAtom, autoDiff?.base ?? '')
      set(historyDiffTargetAtom, autoDiff?.target ?? '')
      if (resetSelection) {
        set(historyDiffPageAtom, null)
        set(historyDiffLoadingAtom, null)
      }
      set(historyNoteVersionAtom, null)
      set(pendingNoteAtom, '')
    }

    if (detail.pendingChange && !detail.summary.session?.active) {
      await loadPendingDiff(id)
    } else {
      set(pendingDiffPageAtom, null)
    }
    if (autoDiff) await runDiff(id, false, autoDiff)
  } catch (error) {
    set(errorAtom, `读取版本历史失败：${describeError(error)}`)
  } finally {
    set(historyLoadingAtom, false)
  }
}

async function loadMoreVersions(skillId: string): Promise<void> {
  const current = read(historyVersionsAtom)
  if (!current || current.skillId !== skillId || !current.hasMore || current.loadingMore) return
  set(historyVersionsAtom, { ...current, loadingMore: true })
  try {
    const page = await plugin.request('history.versions', {
      id: skillId,
      offset: current.versions.length,
      limit: 20
    })
    const latest = read(historyVersionsAtom)
    if (latest && latest.skillId === skillId) {
      set(historyVersionsAtom, {
        skillId,
        versions: [...latest.versions, ...page.versions],
        total: page.total,
        hasMore: page.hasMore,
        loadingMore: false
      })
    }
  } catch (error) {
    const latest = read(historyVersionsAtom)
    if (latest && latest.skillId === skillId) {
      set(historyVersionsAtom, { ...latest, loadingMore: false })
    }
    set(errorAtom, `加载更多版本失败：${describeError(error)}`)
  }
}

async function loadPendingDiff(skillId: string): Promise<void> {
  try {
    const page = await plugin.request('skills.pendingDiff', {
      id: skillId,
      fileOffset: 0,
      fileLimit: 15
    })
    if (read(historySkillIdAtom) === skillId) set(pendingDiffPageAtom, page)
  } catch (error) {
    set(errorAtom, `检测差异失败：${describeError(error)}`)
  }
}

async function loadMorePendingDiff(skillId: string): Promise<void> {
  const current = read(pendingDiffPageAtom)
  if (!current || current.id !== skillId || !current.hasMoreFiles) return
  try {
    const next = await plugin.request('skills.pendingDiff', {
      id: skillId,
      fileOffset: current.fileOffset + current.fileChanges.length,
      fileLimit: current.fileLimit
    })
    const latest = read(pendingDiffPageAtom)
    if (latest && latest.id === skillId) {
      set(pendingDiffPageAtom, {
        ...next,
        fileChanges: [...latest.fileChanges, ...next.fileChanges],
        fileOffset: latest.fileOffset
      })
    }
  } catch (error) {
    set(errorAtom, `加载更多差异失败：${describeError(error)}`)
  }
}

async function loadPreviewPage(
  id: string,
  offset: number,
  kindOverride?: 'proposal' | 'operation'
): Promise<boolean> {
  const kind = kindOverride ?? read(previewKindAtom)[id] ?? 'proposal'
  set(proposalPreviewLoadingAtom, id)
  set(errorAtom, null)
  try {
    const page =
      kind === 'operation'
        ? await plugin.request('operation.preview', {
            token: id,
            fileOffset: offset,
            fileLimit: 15
          })
        : await plugin.request('proposal.preview', {
            id,
            fileOffset: offset,
            fileLimit: 15
          })
    update(previewKindAtom, (previous) => ({ ...previous, [id]: kind }))
    update(proposalPreviewsAtom, (previous) => {
      const current = previous[id]
      if (current && offset > 0) {
        return {
          ...previous,
          [id]: {
            ...page,
            fileChanges: [...current.fileChanges, ...page.fileChanges],
            fileOffset: current.fileOffset
          }
        }
      }
      return { ...previous, [id]: page }
    })
    update(proposalPreviewOpenAtom, (previous) => ({ ...previous, [id]: true }))
    return true
  } catch (error) {
    set(
      errorAtom,
      `${kind === 'operation' ? '加载操作预览' : '加载提案预览'}失败：${describeError(error)}`
    )
    return false
  } finally {
    set(proposalPreviewLoadingAtom, null)
  }
}

async function loadProposalPreview(id: string, offset: number): Promise<boolean> {
  return loadPreviewPage(id, offset, 'proposal')
}

async function loadOperationPreview(id: string, offset: number): Promise<boolean> {
  return loadPreviewPage(id, offset, 'operation')
}

function isActionLocked(): boolean {
  return read(busyAtom) !== null || read(refreshingAtom)
}

async function runRequest(
  label: string,
  action: () => Promise<string | null | undefined>,
  context?: ActionErrorContext
): Promise<boolean> {
  if (isActionLocked()) {
    set(noticeAtom, '已有操作正在进行中，请等待完成后再试。')
    return false
  }
  set(busyAtom, label)
  set(errorAtom, null)
  set(lastActionErrorAtom, null)
  try {
    const message = await action()
    if (message) set(noticeAtom, message)
    await refreshAll({ silent: true, manual: true })
    const selected = read(selectedSkillIdAtom)
    if (selected) await loadDetail(selected, true)
    return true
  } catch (error) {
    const message = `${label}失败：${describeError(error)}`
    set(errorAtom, message)
    set(lastActionErrorAtom, {
      ...(context ?? {}),
      kind: context?.kind ?? 'other',
      label,
      message
    })
    return false
  } finally {
    set(busyAtom, null)
    set(confirmAtom, null)
  }
}

function directOperationSkillId(input: DirectOperationInput): string | undefined {
  if ('skillId' in input) return input.skillId
  if ('sourceId' in input) return input.sourceId
  return undefined
}

function discardPreparedOperation(token: string): void {
  void plugin.request('operation.discard', { token }).catch(() => undefined)
}

function clearConfirm(): void {
  const action = read(confirmAtom)
  if (action?.kind === 'directOperation') discardPreparedOperation(action.token)
  set(confirmAtom, null)
}

async function prepareDirectOperationAction(
  input: DirectOperationInput,
  options?: { label?: string; skillId?: string }
): Promise<boolean> {
  if (isActionLocked()) {
    set(noticeAtom, '已有操作正在进行中，请等待完成后再试。')
    return false
  }
  const label = options?.label ?? DIRECT_OPERATION_LABELS[input.kind]
  const skillId = options?.skillId ?? directOperationSkillId(input)
  set(busyAtom, `准备「${label}」确认`)
  set(errorAtom, null)
  set(lastActionErrorAtom, null)
  try {
    const page = await plugin.request('operation.prepare', input)
    update(previewKindAtom, (previous) => ({ ...previous, [page.id]: 'operation' as const }))
    update(proposalPreviewsAtom, (previous) => ({ ...previous, [page.id]: page }))
    set(publishNoteAtom, typeof input.note === 'string' ? input.note : '')
    set(confirmAtom, {
      kind: 'directOperation',
      token: page.id,
      operationKind: input.kind,
      label: page.title,
      ...(skillId !== undefined ? { skillId } : {}),
      ...('versionId' in input && typeof input.versionId === 'string'
        ? { versionId: input.versionId }
        : {}),
      ...('trashId' in input && typeof input.trashId === 'string' ? { trashId: input.trashId } : {})
    })
    return true
  } catch (error) {
    const message = `${label}预览失败：${describeError(error)}`
    set(errorAtom, message)
    set(lastActionErrorAtom, {
      kind: 'operation',
      label,
      message,
      ...(skillId !== undefined ? { skillId } : {})
    })
    return false
  } finally {
    set(busyAtom, null)
  }
}

async function setSkillEnabled(skill: SkillSummary, enabled: boolean): Promise<void> {
  await runRequest(
    enabled ? '启用技能' : '停用技能',
    async () => {
      const result = await plugin.request('skills.setEnabled', { id: skill.id, enabled })
      const version = result.versionId ? `（版本 ${result.versionId}）` : ''
      const backup = result.backupVersionId
        ? `；操作前已自动快照当前版本（${result.backupVersionId}）`
        : ''
      return `已${enabled ? '启用' : '停用'}技能「${skill.name}」：${result.message}${version}${backup}。仅对新会话生效，运行中的旧会话不受影响。`
    },
    { kind: 'setEnabled', skillId: skill.id }
  )
}

function requestDeleteSkill(skill: SkillSummary): void {
  set(confirmAtom, {
    kind: 'deleteSkill',
    skillId: skill.id,
    label: `删除技能「${skill.name}」（移入回收站）`
  })
}

function importFormKey(form: ImportForm): string {
  return `${form.scope}|${form.botId}|${form.sourcePath.trim()}`
}

function defaultImportTarget(state: RefreshResult): { scope: SkillSource; botId: string } {
  const filter = read(skillFilterAtom)
  if (filter.startsWith('bot:')) {
    const botId = filter.slice(4)
    if (state.bots.some((bot) => bot.id === botId)) return { scope: 'bot', botId }
  } else if (filter === 'global') {
    return { scope: 'global', botId: '' }
  }
  if (state.bots.length > 0) return { scope: 'bot', botId: state.bots[0].id }
  return { scope: 'global', botId: '' }
}

function closeImportForm(): void {
  importInspectSeq++
  set(importOpenAtom, false)
  set(importInspectAtom, null)
  set(importErrorAtom, null)
}

function clearImportSelection(): void {
  importInspectSeq++
  set(importInspectAtom, null)
  set(importErrorAtom, null)
  update(importFormAtom, (previous) => ({ ...previous, sourcePath: '' }))
}

function changeImportTarget(value: string): void {
  const previous = read(importFormAtom)
  const next: ImportForm =
    value === 'global'
      ? { ...previous, scope: 'global', botId: '' }
      : { ...previous, scope: 'bot', botId: value.slice(4) }
  importInspectSeq++
  set(importErrorAtom, null)
  set(importInspectAtom, null)
  set(importFormAtom, next)
  if (next.sourcePath.trim() !== '') void inspectImportPreview(false, next)
}

function changeImportPath(value: string): void {
  importInspectSeq++
  set(importErrorAtom, null)
  set(importInspectAtom, null)
  update(importFormAtom, (previous) => ({ ...previous, sourcePath: value }))
}

async function inspectImportPreview(append = false, formOverride?: ImportForm): Promise<void> {
  const form = formOverride ?? read(importFormAtom)
  if (form.sourcePath.trim() === '') {
    set(importErrorAtom, '请先选择技能文件夹或填写本地技能目录 / .zip 路径。')
    return
  }
  if (form.scope === 'bot' && form.botId === '') {
    set(importErrorAtom, '请选择要导入到的目标 bot（或选择全局）。')
    return
  }
  const key = importFormKey(form)
  const token = ++importInspectSeq
  const current = read(importInspectAtom)
  const canAppend = append && current !== null && current.key === key && current.inspection.valid
  set(importInspectingAtom, true)
  set(importErrorAtom, null)
  try {
    const result = await plugin.request('import.inspect', {
      sourcePath: form.sourcePath.trim(),
      scope: form.scope,
      ...(form.scope === 'bot' ? { botId: form.botId } : {}),
      fileOffset: canAppend ? current.inspection.files.length : 0,
      fileLimit: 20
    })
    if (token !== importInspectSeq) return
    if (canAppend && current) {
      set(importInspectAtom, {
        key,
        inspection: {
          ...result,
          files: [...current.inspection.files, ...result.files],
          fileOffset: current.inspection.fileOffset
        }
      })
    } else {
      set(importInspectAtom, { key, inspection: result })
    }
  } catch (error) {
    set(importErrorAtom, `预览导入来源失败：${describeError(error)}`)
  } finally {
    set(importInspectingAtom, false)
  }
}

async function pickImportPath(kind: 'folder' | 'zip'): Promise<void> {
  if (read(importPickingAtom)) return
  importInspectSeq++
  set(importErrorAtom, null)
  set(importPickingAtom, true)
  try {
    const result =
      kind === 'folder'
        ? await plugin.request(
            'import.pickFolder',
            { title: '选择要导入的技能文件夹' },
            { timeoutMs: 120_000 }
          )
        : await plugin.request(
            'import.pickZip',
            { title: '选择要导入的 ZIP 压缩包' },
            { timeoutMs: 120_000 }
          )
    const picked = result.path.trim()
    if (picked === '') return
    const nextForm: ImportForm = { ...read(importFormAtom), sourcePath: picked }
    set(importFormAtom, nextForm)
    set(importInspectAtom, null)
    await inspectImportPreview(false, nextForm)
  } catch (error) {
    const label = kind === 'folder' ? '文件夹选择框' : 'ZIP 文件选择框'
    set(
      importErrorAtom,
      `打开系统${label}失败：${describeError(error)}。可展开下方「手动输入 / 粘贴路径（备用）」直接填写本地路径。`
    )
  } finally {
    set(importPickingAtom, false)
  }
}

async function submitImportProposal(): Promise<void> {
  const form = read(importFormAtom)
  if (form.sourcePath.trim() === '') {
    set(importErrorAtom, '请先选择技能文件夹或填写本地技能目录 / .zip 路径。')
    return
  }
  if (form.scope === 'bot' && form.botId === '') {
    set(importErrorAtom, '请选择要导入到的目标 bot（或选择全局）。')
    return
  }
  const current = read(importInspectAtom)
  const inspection = current && current.key === importFormKey(form) ? current.inspection : null
  if (!inspection) {
    set(importErrorAtom, '请等待预览完成，或点击「重新预览」检查技能内容、风险与目标冲突。')
    return
  }
  if (!inspection.valid) {
    set(
      importErrorAtom,
      inspection.errors[0] ??
        inspection.conflictReason ??
        (inspection.blocking ? '来源未通过风险检查，不能导入。' : '来源当前不可导入。')
    )
    return
  }
  set(importErrorAtom, null)
  await prepareDirectOperationAction(
    {
      kind: 'import',
      sourcePath: form.sourcePath.trim(),
      scope: form.scope,
      ...(form.scope === 'bot' ? { botId: form.botId } : {})
    },
    { label: '导入技能' }
  )
}

function skillMatchesFilters(skill: SkillSummary, filter: string, search: string): boolean {
  if (filter === 'global' && skill.source !== 'global') return false
  if (filter.startsWith('bot:') && skill.botId !== filter.slice(4)) return false
  const query = search.trim().toLowerCase()
  if (query !== '') {
    const haystack = `${skill.name} ${skill.dirName} ${skill.description} ${skill.botName ?? ''} ${skill.botId ?? ''}`.toLowerCase()
    if (!haystack.includes(query)) return false
  }
  return true
}

function skillVisibleInState(
  state: RefreshResult | null,
  id: string,
  filter: string,
  search: string
): boolean {
  const skill = state?.skills.find((item) => item.id === id)
  return Boolean(skill && skillMatchesFilters(skill, filter, search))
}

function clearSkillSelection(): void {
  set(selectedSkillIdAtom, null)
  set(detailAtom, null)
  set(detailLoadingAtom, false)
  set(editDraftAtom, null)
  set(skillContentAtom, null)
  set(skillResourcesAtom, null)
  set(pendingDiffPageAtom, null)
  set(checkpointPageAtom, null)
}

function reconcileSkillSelection(
  state: RefreshResult | null = read(stateAtom),
  filter: string = read(skillFilterAtom),
  search: string = read(skillSearchAtom)
): void {
  const selected = read(selectedSkillIdAtom)
  if (!selected) return
  if (!skillVisibleInState(state, selected, filter, search)) clearSkillSelection()
}

function selectSkill(id: string): void {
  set(selectedSkillIdAtom, id)
  set(editDraftAtom, null)
  set(detailAtom, null)
  set(skillContentAtom, null)
  set(skillResourcesAtom, null)
  set(pendingDiffPageAtom, null)
  set(checkpointPageAtom, null)
  set(noticeAtom, null)
  set(confirmAtom, null)
  void loadDetail(id)
}

async function startEdit(skill: SkillSummary): Promise<void> {
  let loaded = read(skillContentAtom)
  if (!loaded || loaded.skillId !== skill.id) {
    await loadSkillContent(skill.id)
    loaded = read(skillContentAtom)
  }
  if (!loaded || loaded.skillId !== skill.id) {
    set(errorAtom, '读取 SKILL.md 内容失败，无法进入编辑。')
    return
  }
  if (loaded.truncated) {
    set(errorAtom, 'SKILL.md 内容过大（已超过 300000 字符上限并被截断），暂不支持在面板内编辑。')
    return
  }
  const detail = read(detailAtom)
  set(editDraftAtom, {
    skillId: skill.id,
    baseHash: detail?.summary.hash ?? skill.hash,
    baseTreeHash: detail?.summary.treeHash ?? skill.treeHash,
    content: loaded.content,
    note: ''
  })
  clearConfirm()
}

async function submitEditProposal(): Promise<void> {
  const current = read(editDraftAtom)
  if (!current) return
  const state = read(stateAtom)
  const skill = state?.skills.find((item) => item.id === current.skillId)
  if (!skill) {
    set(errorAtom, '目标技能已不存在。')
    return
  }
  // Preview/risk/stale checks are shown in the confirmation modal; confirm is disabled when
  // blocking or stale, and the worker re-validates before writing anything.
  await prepareDirectOperationAction(
    {
      kind: 'edit',
      skillId: skill.id,
      baseHash: current.baseHash,
      baseTreeHash: current.baseTreeHash,
      content: current.content,
      note: current.note
    },
    { label: '保存编辑修改' }
  )
}

async function requestPublishProposal(summary: ProposalListItem): Promise<void> {
  if (!summary.preview.valid || summary.preview.blocking) {
    set(
      errorAtom,
      summary.preview.staleReason ??
        (summary.preview.blocking
          ? '风险检查存在阻断项，不能发布；请丢弃该提案并修正后重新生成。'
          : '该提案当前不可发布。')
    )
    return
  }
  set(errorAtom, null)
  if (!read(proposalPreviewsAtom)[summary.id]) {
    const loaded = await loadProposalPreview(summary.id, 0)
    if (!loaded) return
  }
  set(publishNoteAtom, summary.note)
  set(confirmAtom, {
    kind: 'publishProposal',
    proposalId: summary.id,
    label: `发布提案：${summary.preview.title}`
  })
}

function requestDiscardProposal(summary: ProposalListItem): void {
  set(confirmAtom, {
    kind: 'discardProposal',
    proposalId: summary.id,
    label: `丢弃提案「${summary.preview.title}」`
  })
}

function prepareShare(skillId: string): void {
  set(shareSourceAtom, skillId)
  set(confirmAtom, null)
  set(tabAtom, 'sharing')
}

let historyDiffSeq = 0

function openHistory(skillId: string): void {
  set(confirmAtom, null)
  set(tabAtom, 'history')
  set(historySkillIdAtom, skillId)
  set(historyVersionsAtom, null)
  set(historyDiffPageAtom, null)
  set(historyDiffLoadingAtom, null)
  set(pendingDiffPageAtom, null)
  set(historyDirtyAtom, false)
  void loadHistoryDetail(skillId, true)
}

function selectGraphNode(id: string): void {
  set(graphNodeAtom, id)
  set(graphPairAtom, null)
}

async function runDiff(
  skillId: string,
  append = false,
  refs?: { base: string; target: string }
): Promise<void> {
  const from = refs?.base ?? read(historyDiffBaseAtom)
  const to = refs?.target ?? read(historyDiffTargetAtom)
  if (!from || !to) {
    set(errorAtom, '请选择相邻版本后再查看差异。')
    return
  }
  const existing = read(historyDiffPageAtom)
  const canAppend = append && existing && existing.skillId === skillId
  const baseRef = canAppend ? existing.baseRef : from
  const targetRef = canAppend ? existing.targetRef : to
  const offset = canAppend ? existing.response.fileChanges.length : 0

  if (!canAppend) {
    const cached = readCachedHistoryDiff(skillId, baseRef, targetRef)
    if (cached) {
      // Cancel any stale in-flight response and swap instantly to the cached full page set.
      historyDiffSeq++
      set(historyDiffLoadingAtom, null)
      set(errorAtom, null)
      set(historyDiffPageAtom, {
        skillId,
        response: cached.response,
        loadingMore: false,
        baseRef: cached.baseRef,
        targetRef: cached.targetRef
      })
      return
    }
  }

  const seq = ++historyDiffSeq
  set(historyDiffLoadingAtom, { skillId, baseRef, targetRef, append: canAppend })
  set(errorAtom, null)
  if (canAppend) set(historyDiffPageAtom, { ...existing, loadingMore: true })
  try {
    const response = await plugin.request('history.diff', {
      id: skillId,
      from: baseRef,
      to: targetRef,
      fileOffset: offset,
      fileLimit: 15
    })
    if (seq !== historyDiffSeq) return
    if (canAppend) {
      const merged: DiffResponse = {
        ...response,
        fileChanges: [...existing.response.fileChanges, ...response.fileChanges],
        fileOffset: existing.response.fileOffset
      }
      cacheHistoryDiff(skillId, baseRef, targetRef, merged)
      set(historyDiffPageAtom, {
        skillId,
        loadingMore: false,
        baseRef,
        targetRef,
        response: merged
      })
    } else {
      cacheHistoryDiff(skillId, baseRef, targetRef, response)
      set(historyDiffPageAtom, {
        skillId,
        response,
        loadingMore: false,
        baseRef,
        targetRef
      })
    }
  } catch (error) {
    if (seq !== historyDiffSeq) return
    if (canAppend) {
      const latest = read(historyDiffPageAtom)
      if (latest && latest.skillId === skillId) {
        set(historyDiffPageAtom, { ...latest, loadingMore: false })
      }
    }
    set(errorAtom, `对比失败：${describeError(error)}`)
  } finally {
    if (seq === historyDiffSeq) set(historyDiffLoadingAtom, null)
  }
}

async function compareHistoryPair(skillId: string, pair: HistoryDiffPair): Promise<void> {
  set(historyDiffBaseAtom, pair.base)
  set(historyDiffTargetAtom, pair.target)
  await runDiff(skillId, false, pair)
}

async function runPendingCheck(skillId: string): Promise<void> {
  await loadHistoryDetail(skillId, false)
  const detail = read(historyDetailAtom)
  if (!detail) return
  if (detail.pendingChange) {
    set(
      noticeAtom,
      `检测到未记录的文件变化（${detail.pendingFileCount} 个文件），请查看下方差异。`
    )
  } else if (detail.pendingResourcesChanged) set(noticeAtom, '仅资源文件与最新快照不一致。')
  else set(noticeAtom, '磁盘当前内容与最新快照一致。')
}

function formatPolicyMinutes(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(2)))
}

function effectiveAutoSessionIdleMinutes(): number {
  return read(autoPolicyAtom)?.effective.autoSessionIdleMinutes ?? autoSessionIdleMinutes()
}

function effectiveAutoWriteDebounceMinutes(): number {
  return read(autoPolicyAtom)?.effective.autoWriteDebounceMinutes ?? autoWriteDebounceMinutes()
}

function syncAutoPolicyDraft(settings: AutoPolicySettings): void {
  set(autoPolicyDraftAtom, {
    idle: formatPolicyMinutes(
      settings.configured.autoSessionIdleMinutes ?? settings.effective.autoSessionIdleMinutes
    ),
    debounce: formatPolicyMinutes(
      settings.configured.autoWriteDebounceMinutes ?? settings.effective.autoWriteDebounceMinutes
    )
  })
}

async function loadAutoPolicy(): Promise<void> {
  try {
    const settings = await plugin.request('autoPolicy.get')
    set(autoPolicyAtom, settings)
    syncAutoPolicyDraft(settings)
    set(autoPolicyErrorAtom, null)
  } catch (error) {
    set(autoPolicyErrorAtom, `读取自动策略失败：${describeError(error)}`)
  }
}

async function loadMigrationStatus(): Promise<void> {
  try {
    const status = await plugin.request('migration.status')
    set(migrationStatusAtom, status)
  } catch {
    set(migrationStatusAtom, null)
  }
}

async function saveAutoPolicy(): Promise<void> {
  if (read(autoPolicySavingAtom) || isActionLocked()) return
  const draft = read(autoPolicyDraftAtom)
  if (!draft) return
  const idle = validateAutoPolicyMinutes(draft.idle, '自动会话空闲窗口')
  if (!idle.ok) {
    set(autoPolicyErrorAtom, idle.error)
    return
  }
  const debounce = validateAutoPolicyMinutes(draft.debounce, '直写防抖窗口')
  if (!debounce.ok) {
    set(autoPolicyErrorAtom, debounce.error)
    return
  }
  const existing = read(autoPolicyAtom)
  const payload: { autoSessionIdleMinutes?: number; autoWriteDebounceMinutes?: number } = {}
  if (existing?.envOverrides.autoSessionIdle !== true) {
    payload.autoSessionIdleMinutes = idle.value
  }
  if (existing?.envOverrides.autoWriteDebounce !== true) {
    payload.autoWriteDebounceMinutes = debounce.value
  }
  if (payload.autoSessionIdleMinutes === undefined && payload.autoWriteDebounceMinutes === undefined) {
    set(autoPolicyErrorAtom, '当前生效值均由环境变量覆盖；请修改环境变量后再调整。')
    return
  }
  set(autoPolicySavingAtom, true)
  set(autoPolicyErrorAtom, null)
  try {
    const settings = await plugin.request('autoPolicy.update', payload)
    set(autoPolicyAtom, settings)
    syncAutoPolicyDraft(settings)
    const envNote =
      settings.envOverrides.autoSessionIdle || settings.envOverrides.autoWriteDebounce
        ? '（注意：部分值仍被环境变量覆盖，实际生效以环境变量为准）'
        : ''
    set(
      noticeAtom,
      `自动策略已保存并立即生效：自动会话空闲 ${formatPolicyMinutes(
        settings.effective.autoSessionIdleMinutes
      )} 分钟（0=关闭），直写防抖 ${formatPolicyMinutes(
        settings.effective.autoWriteDebounceMinutes
      )} 分钟（0=关闭合并）${envNote}。`
    )
  } catch (error) {
    set(autoPolicyErrorAtom, `保存自动策略失败：${describeError(error)}`)
  } finally {
    set(autoPolicySavingAtom, false)
  }
}

// ---------------------------------------------------------------------------
// Confirmation text and execution
// ---------------------------------------------------------------------------

function describeConfirm(action: ConfirmAction): string {
  const state = read(stateAtom)
  const skillName = (id: string) => state?.skills.find((skill) => skill.id === id)?.name ?? id
  switch (action.kind) {
    case 'publishProposal': {
      const summary = state?.proposals.find((proposal) => proposal.id === action.proposalId)
      if (!summary) return '该待发布提案已不存在（可能已在其他面板发布或丢弃）。'
      return `将发布待发布提案「${summary.preview.title}」：确认后才会执行对应操作并写入生效目录（需要时先自动快照当前整目录），随后记录版本并移除提案。发布只对新会话生效：运行中的旧会话不受影响，之后新启动的会话才会加载新结果；请确认下方风险检查与差异预览。`
    }
    case 'discardProposal': {
      const summary = state?.proposals.find((proposal) => proposal.id === action.proposalId)
      return `将丢弃待发布提案${summary ? `「${summary.preview.title}」` : ''}：只会删除插件存储里的提案记录，不会改动生效目录、技能文件或版本历史。`
    }
    case 'annotate': {
      const versionsPage = read(historyVersionsAtom)
      const versions = versionsPage?.versions ?? []
      const index = versions.findIndex((version) => version.id === action.versionId)
      const label =
        index >= 0 && versionsPage ? `v${versionsPage.total - index}` : action.versionId
      return `将把 ${label} 的变更说明更新为：${action.note.trim() || '（空）'}。`
    }
    case 'record':
      return `将把「${skillName(action.skillId)}」当前目录树（SKILL.md 与全部资源文件）记录为新版本${action.note.trim() ? `，说明：${action.note.trim()}` : ''}（只更新版本快照，不修改生效目录）。`
    case 'deleteSkill': {
      const skill = state?.skills.find((item) => item.id === action.skillId)
      return `将删除技能「${skillName(action.skillId)}」并将其整个技能目录（${skill?.dirPath ?? '技能目录'}）移入回收站（.trash）；不会硬删除文件，版本历史保留，可在回收站恢复。删除会立即写入磁盘并生效，仅对新会话生效，运行中的旧会话不受影响。`
    }
    case 'directOperation':
      return `将直接执行「${action.label}」：确认后会立即写入技能目录/插件记录并记录版本（需要时先自动快照当前整目录）；取消不会产生任何改动。仅对新会话生效，运行中的旧会话不受影响。请确认下方操作摘要、风险检查与文件级差异。`
  }
}

function confirmTone(action: ConfirmAction): Tone {
  if (action.kind === 'discardProposal' || action.kind === 'deleteSkill') return 'danger'
  return 'accent'
}

async function executeConfirm(): Promise<void> {
  const action = read(confirmAtom)
  if (!action) return
  if (action.kind === 'publishProposal') {
    const note = read(publishNoteAtom)
    await runRequest(
      '发布提案',
      async () => {
        const result = await plugin.request('proposal.publish', { id: action.proposalId, note })
      set(editDraftAtom, null)
      set(historyDiffPageAtom, null)
      const backup = result.backupVersionId
        ? `；发布前已自动快照当前版本（${result.backupVersionId}）`
        : ''
      const version = result.versionId ? `（版本 ${result.versionId}）` : ''
        return `已发布提案：${result.message}${version}${backup}。发布只对新会话生效，运行中的旧会话不受影响。`
      },
      { kind: 'publish', proposalId: action.proposalId }
    )
  } else if (action.kind === 'discardProposal') {
    await runRequest(
      '丢弃提案',
      async () => {
        await plugin.request('proposal.discard', { id: action.proposalId })
        return '已丢弃待发布提案；生效目录与版本历史未发生改变。'
      },
      { kind: 'discard', proposalId: action.proposalId }
    )
  } else if (action.kind === 'record') {
    await runRequest(
      '记录当前内容',
      async () => {
        const result = await plugin.request('history.recordCurrent', {
          id: action.skillId,
          note: action.note
        })
        set(pendingNoteAtom, '')
        return `已将当前目录树记录为新版本（${result.version.id}，${versionOriginText(result.version.origin)}）。`
      },
      { kind: 'record', skillId: action.skillId }
    )
  } else if (action.kind === 'annotate') {
    await runRequest(
      '更新变更说明',
      async () => {
        await plugin.request('history.annotate', {
          id: action.skillId,
          versionId: action.versionId,
          note: action.note
        })
        set(historyNoteVersionAtom, null)
        return '变更说明已更新。'
      },
      { kind: 'annotate', skillId: action.skillId, versionId: action.versionId }
    )
  } else if (action.kind === 'deleteSkill') {
    await runRequest(
      '删除技能',
      async () => {
        const name =
          read(stateAtom)?.skills.find((skill) => skill.id === action.skillId)?.name ??
          action.skillId
        const result = await plugin.request('skills.delete', { id: action.skillId })
        if (read(selectedSkillIdAtom) === action.skillId) clearSkillSelection()
        set(editDraftAtom, null)
        const version = result.versionId ? `（版本 ${result.versionId}）` : ''
        const backup = result.backupVersionId
          ? `；删除前已自动快照当前版本（${result.backupVersionId}）`
          : ''
        return `已删除技能「${name}」：${result.message}${version}${backup}。删除立即生效，仅对新会话生效；可在回收站恢复。`
      },
      { kind: 'delete', skillId: action.skillId }
    )
  } else if (action.kind === 'directOperation') {
    const label = DIRECT_OPERATION_LABELS[action.operationKind] ?? '执行操作'
    const ok = await runRequest(
      label,
      async () => {
        const result = await plugin.request('operation.execute', {
          token: action.token,
          note: read(publishNoteAtom)
        })
        const version = result.versionId ? `（版本 ${result.versionId}）` : ''
        const backup = result.backupVersionId
          ? `；操作前已自动快照当前版本（${result.backupVersionId}）`
          : ''
        return `已完成「${action.label}」：${result.message}${version}${backup}。仅对新会话生效，运行中的旧会话不受影响。`
      },
      { kind: 'operation', ...(action.skillId !== undefined ? { skillId: action.skillId } : {}) }
    )
    if (ok) {
      if (action.operationKind === 'edit') {
        set(editDraftAtom, null)
      } else if (action.operationKind === 'create') {
        set(createOpenAtom, false)
        set(createFormAtom, emptyCreateForm())
      } else if (action.operationKind === 'import') {
        importInspectSeq++
        set(importOpenAtom, false)
        set(importFormAtom, emptyImportForm())
        set(importInspectAtom, null)
        set(importErrorAtom, null)
      }
    }
  }
}

function versionOriginText(origin: VersionOrigin): string {
  return ORIGIN_LABELS[origin] ?? origin
}

// ---------------------------------------------------------------------------
// Root panel
// ---------------------------------------------------------------------------

function selectTab(value: string): void {
  set(tabAtom, value)
  set(confirmAtom, null)
  if (value === 'history') {
    const historyId = read(historySkillIdAtom)
    if (historyId && read(historyDirtyAtom) && !read(historyLoadingAtom)) {
      void loadHistoryDetail(historyId, false)
    }
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('skills.changed', () => {
      void refreshAll({ silent: true })
    })
  )
  void refreshAll()
  void loadAutoPolicy()
  void loadMigrationStatus()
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
  const pendingCount = state?.proposals.length ?? 0

  return (
    <Box direction="column" gap="sm" height="100%" minHeight={0}>
      {busy !== null ? (
        <Row gap="xs" align="center">
          <Spinner label="处理中" />
          <Text muted size="sm">正在执行：{busy}</Text>
        </Row>
      ) : null}

      {error ? (
        <Callout tone="danger" title="操作未完成" icon="error">
          <Stack gap="xs">
            <Text size="sm">{error}</Text>
            <Row gap="xs" wrap align="center">
              <Button
                size="xs"
                icon="refresh"
                variant="outline"
                tone="accent"
                disabled={busy !== null || refreshing}
                onPress={() => void refreshAll({ manual: true })}
              >
                重试
              </Button>
              <Text muted size="xs">
                失败后已停止自动刷新，避免触发请求限流；请检查错误后手动重试。
              </Text>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {notice ? (
        <Callout tone="success" title="提示" icon="check">
          <Text size="sm">{notice}</Text>
        </Callout>
      ) : null}

      {confirm ? (
        <Box
          direction="column"
          gap="sm"
          grow
          minHeight={0}
          align="center"
          justify="center"
          padding="md"
          background="muted"
          radius="md"
        >
          <Box
            direction="column"
            width="100%"
            maxWidth={620}
            maxHeight="100%"
            minHeight={0}
            scroll="y"
          >
            {renderConfirm(confirm)}
          </Box>
        </Box>
      ) : (
        <Box direction="column" gap="md" grow scroll="y" minHeight={0}>
          <Row justify="between" align="center">
            <Heading level={2}>魔法技能</Heading>
            <Row gap="xs" align="center">
              {state ? <Badge tone="neutral">{state.skills.length} 个技能</Badge> : null}
              {pendingCount > 0 ? <Badge tone="warning">{pendingCount} 个待发布</Badge> : null}
              <IconButton
                icon="refresh"
                label="刷新扫描"
                tooltip="重新扫描技能目录并检测修改会话与外部改动"
                variant="ghost"
                size="sm"
                disabled={busy !== null || refreshing}
                onPress={() => void refreshAll({ manual: true })}
              />
            </Row>
          </Row>

          {state ? (
            <Text muted size="xs">
              扫描目录：全局 {state.roots.globalSkillsDir}（禁用：{state.roots.globalSkillsDir}-disabled）·
              Bot {state.roots.botsDir} · 上次扫描 {formatTime(state.scannedAt)}
            </Text>
          ) : null}

          {loading ? (
            <Row gap="xs" align="center">
              <Spinner label="正在扫描技能" />
              <Text muted size="sm">正在扫描技能目录并建立整目录基线快照…</Text>
            </Row>
          ) : null}

          {state ? (
            <Tabs
              label="功能导航"
              value={tab}
              onChange={(value) => selectTab(value)}
            >
              <Tab value="skills" label="技能" icon="puzzle">
                {tab === 'skills' ? renderSkillsTab(state) : null}
              </Tab>
              <Tab
                value="proposals"
                label={pendingCount > 0 ? `待发布 (${pendingCount})` : '待发布'}
                icon="upload"
              >
                {tab === 'proposals' ? renderProposalsTab(state) : null}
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
        </Box>
      )}
    </Box>
  )
}

function renderConfirm(action: ConfirmAction): OrcaNode {
  const busy = read(busyAtom)
  const state = read(stateAtom)
  const proposal =
    action.kind === 'publishProposal' || action.kind === 'discardProposal'
      ? state?.proposals.find((item) => item.id === action.proposalId) ?? null
      : null
  const previewPage = proposal ? read(proposalPreviewsAtom)[proposal.id] ?? null : null
  const directPage =
    action.kind === 'directOperation' ? read(proposalPreviewsAtom)[action.token] ?? null : null
  const publishBlocked =
    action.kind === 'publishProposal' &&
    (proposal === null || !proposal.preview.valid || proposal.preview.blocking)
  const directBlocked =
    action.kind === 'directOperation' &&
    (directPage === null || !directPage.valid || directPage.blocking)
  const blocked = publishBlocked || directBlocked
  return (
    <Card
      title={action.kind === 'deleteSkill' ? '确认删除技能' : '确认操作'}
      description={action.label}
    >
      <Stack gap="sm">
        <Text size="sm">{describeConfirm(action)}</Text>

        {action.kind === 'publishProposal' && proposal ? (
          <Stack gap="sm">
            {renderProposalPreviewBody(proposal.preview)}
            {previewPage ? (
              renderProposalPreviewPage(previewPage, false)
            ) : (
              <Text muted size="xs">
                正在加载文件级预览…
              </Text>
            )}
            <Input
              label="发布说明（可选，写入新版本时间线）"
              placeholder="例如：补充发布说明"
              value={read(publishNoteAtom)}
              onChange={(value) => set(publishNoteAtom, value)}
            />
            <Callout tone="accent" icon="info">
              <Text size="xs">
                发布只对新会话生效：运行中的旧会话不受影响，之后新启动的会话才会重新扫描并加载新结果。
              </Text>
            </Callout>
          </Stack>
        ) : null}

        {action.kind === 'directOperation' ? (
          <Stack gap="sm">
            {directPage ? (
              <>
                {renderProposalPreviewBody(directPage, {
                  staleTitle: '操作当前不可执行',
                  blockedTitle: '阻止执行',
                  blockedRiskTitle: '风险提示（阻止执行）'
                })}
                {renderProposalPreviewPage(directPage, true)}
                <Input
                  label="操作说明（可选，写入版本说明）"
                  placeholder="例如：补充本次修改说明"
                  value={read(publishNoteAtom)}
                  onChange={(value) => set(publishNoteAtom, value)}
                />
              </>
            ) : (
              <Callout tone="warning" icon="warning">
                <Text size="xs">
                  操作预览已失效（可能已取消或过期）；请取消后重新点击操作。
                </Text>
              </Callout>
            )}
            <Callout tone="accent" icon="info">
              <Text size="xs">
                确认后立即执行并写入磁盘/记录版本（需要时先自动快照当前整目录）；取消不会产生任何改动。仅对新会话生效，运行中的旧会话不受影响。
              </Text>
            </Callout>
          </Stack>
        ) : null}

        {action.kind === 'publishProposal' && !proposal ? (
          <Callout tone="warning" icon="warning">
            <Text size="xs">提案已不存在（可能已在其他面板发布或丢弃），请取消后刷新。</Text>
          </Callout>
        ) : null}

        {blocked && (proposal || directPage) ? (
          <Callout tone="danger" icon="error" title="当前不可执行">
            <Text size="xs">
              {action.kind === 'directOperation' && directPage
                ? directPage.staleReason ??
                  (directPage.blocking
                    ? '风险检查存在阻断项，当前不能确认执行；请取消并修正后重新操作。'
                    : '当前操作不可执行。')
                : proposal?.preview.staleReason ??
                  '风险检查存在阻断项或提案已失效，当前不能确认发布；请丢弃后修正重新生成。'}
            </Text>
          </Callout>
        ) : null}

        <Text muted size="xs">
          {action.kind === 'deleteSkill'
            ? '这是二次确认：只有点击「确认删除」后才会把技能整个目录移入回收站并记录版本；默认只读展示，取消不会产生任何改动。删除只对新会话生效，运行中的旧会话不受影响。'
            : action.kind === 'directOperation'
              ? '这是二次确认：只有点击「确认执行」后才会写入磁盘/记录版本；默认只读展示，取消不会产生任何改动。'
              : '这是二次确认：只有点击「确认执行」后才会写入磁盘或修改版本记录；默认只读展示。对生效目录/技能目录的写入只对之后新开的会话生效，运行中的旧会话不受影响。'}
        </Text>
        <Row gap="xs" wrap>
          <Button
            tone={confirmTone(action)}
            icon="check"
            disabled={isActionLocked() || blocked}
            onPress={() => void executeConfirm()}
          >
            {action.kind === 'deleteSkill' ? '确认删除' : '确认执行'}
          </Button>
          <Button
            variant="ghost"
            disabled={busy !== null}
            onPress={() => clearConfirm()}
          >
            取消
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

// ---------------------------------------------------------------------------
// Proposals (pending changes) preview and cards
// ---------------------------------------------------------------------------

function renderIssueList(
  preview: ProposalPreviewSummary,
  options?: { blockedTitle?: string; blockedRiskTitle?: string }
): OrcaNode {
  if (preview.issues.length === 0) {
    return (
      <Text size="xs" tone="success">
        风险检查通过（frontmatter、非空内容、破坏性命令检查未发现问题）。
      </Text>
    )
  }
  return (
    <Stack gap="xs">
      {preview.issues.map((issue: RiskIssue, index: number) => {
        const blocks = preview.blocking && issue.level === 'error'
        return (
          <Callout
            key={`issue-${index}`}
            tone={blocks ? 'danger' : 'warning'}
            icon={blocks ? 'error' : 'warning'}
            title={
              blocks
                ? (options?.blockedTitle ?? '阻止发布')
                : issue.level === 'error'
                  ? (options?.blockedRiskTitle ?? '风险提示（不阻止发布）')
                  : '提示'
            }
          >
            <Text size="xs">{issue.message}</Text>
          </Callout>
        )
      })}
    </Stack>
  )
}

function renderProposalPreviewBody(
  preview: ProposalPreviewSummary,
  options?: { staleTitle?: string; blockedTitle?: string; blockedRiskTitle?: string }
): OrcaNode {
  return (
    <Stack gap="xs">
      <Text size="xs">{preview.description}</Text>
      {preview.details.map((line, index) => (
        <Text key={`detail-${index}`} size="xs" muted>
          · {line}
        </Text>
      ))}
      {preview.stale && preview.staleReason ? (
        <Callout tone="danger" icon="error" title={options?.staleTitle ?? '提案当前不可发布'}>
          <Text size="xs">{preview.staleReason}</Text>
        </Callout>
      ) : null}
      <Stack gap="xs">
        <Text weight="semibold" size="xs">
          风险检查
        </Text>
        {renderIssueList(preview, options)}
      </Stack>
      {preview.hasFileChanges ? (
        <Row gap="xs" wrap align="center">
          <Text size="xs" muted>
            文件变更：
          </Text>
          {preview.fileStats.added > 0 ? (
            <Badge tone="success">新增 {preview.fileStats.added}</Badge>
          ) : null}
          {preview.fileStats.modified > 0 ? (
            <Badge tone="warning">修改 {preview.fileStats.modified}</Badge>
          ) : null}
          {preview.fileStats.removed > 0 ? (
            <Badge tone="danger">删除 {preview.fileStats.removed}</Badge>
          ) : null}
        </Row>
      ) : null}
    </Stack>
  )
}

function renderProposalPreviewPage(page: ProposalPreviewPage, allowLoadMore: boolean): OrcaNode {
  const loading = read(proposalPreviewLoadingAtom) === page.id
  return (
    <Stack gap="xs">
      {page.skillDiff && !page.skillDiff.identical ? (
        renderSkillDiffCard(page.skillDiff, { label: '修改', tone: 'warning' })
      ) : null}
      {page.fileTotal > 0 ? (
        <Stack gap="xs">
          <Text weight="semibold" size="xs">
            文件级差异预览（已加载 {page.fileChanges.length} / {page.fileTotal} 个文件）
          </Text>
          {page.fileChanges.length > 0 ? renderFileChangesList(page.fileChanges) : null}
          {allowLoadMore && page.hasMoreFiles ? (
            <Row gap="xs" wrap align="center">
              <Button
                size="xs"
                icon="download"
                variant="outline"
                disabled={loading}
                onPress={() => void loadPreviewPage(page.id, page.fileChanges.length)}
              >
                {loading ? '加载中…' : '加载更多文件'}
              </Button>
            </Row>
          ) : null}
          {!allowLoadMore && page.hasMoreFiles ? (
            <Text muted size="xs">
              还有 {page.fileTotal - page.fileChanges.length} 个文件未显示，可在「待发布」页加载更多。
            </Text>
          ) : null}
        </Stack>
      ) : null}
      {page.contentPreview !== undefined ? (
        <Stack gap="xs">
          <Text weight="semibold" size="xs">
            SKILL.md 内容预览{page.contentPreviewTruncated ? '（已截断）' : ''}
          </Text>
          <CodeView code={page.contentPreview} label="SKILL.md" wrap maxHeight="md" />
        </Stack>
      ) : null}
    </Stack>
  )
}

function renderProposalCard(summary: ProposalListItem): OrcaNode {
  const meta = KIND_META[summary.kind]
  const preview = summary.preview
  const canPublish = preview.valid && !preview.blocking
  const page = read(proposalPreviewsAtom)[summary.id] ?? null
  const open = read(proposalPreviewOpenAtom)[summary.id] === true
  const loadingPreview = read(proposalPreviewLoadingAtom) === summary.id
  const locked = isActionLocked()
  return (
    <Box key={`proposal-${summary.id}`} border radius="sm" padding="sm">
      <Stack gap="xs">
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" wrap align="center">
            <Badge tone={meta.tone}>{meta.label}</Badge>
            <Text weight="semibold" size="sm">
              {preview.title}
            </Text>
            {canPublish ? (
              <Badge tone="success">可发布</Badge>
            ) : (
              <Badge tone="danger">当前不可发布</Badge>
            )}
          </Row>
          <RelativeTime at={summary.createdAt} format="long" muted />
        </Row>
        {renderProposalPreviewBody(summary.preview)}
        {summary.note.trim() !== '' ? <Text size="xs">变更说明：{summary.note}</Text> : null}
        {open && page ? renderProposalPreviewPage(page, true) : null}
        <Row gap="xs" wrap align="center">
          <Button
            size="sm"
            icon="upload"
            tone="accent"
            variant="outline"
            disabled={!canPublish || loadingPreview || locked}
            onPress={() => void requestPublishProposal(summary)}
          >
            发布提案
          </Button>
          <Button
            size="sm"
            icon="delete"
            variant="outline"
            tone="danger"
            disabled={locked}
            onPress={() => requestDiscardProposal(summary)}
          >
            丢弃提案
          </Button>
          <Button
            size="xs"
            icon="branch"
            variant="ghost"
            disabled={loadingPreview}
            onPress={() => {
              if (page) {
                update(proposalPreviewOpenAtom, (previous) => ({
                  ...previous,
                  [summary.id]: !open
                }))
              } else {
                void loadProposalPreview(summary.id, 0)
              }
            }}
          >
            {loadingPreview
              ? '加载预览中…'
              : page
                ? open
                  ? '收起文件级预览'
                  : '展开文件级预览'
                : '加载文件级预览'}
          </Button>
          {!canPublish ? (
            <Text size="xs" tone="danger">
              {preview.staleReason ??
                (preview.blocking ? '存在阻断风险项，修复后才能发布。' : '当前不可发布')}
            </Text>
          ) : null}
        </Row>
        <Text muted size="xs">
          发布前会自动快照当前版本；发布只对新会话生效，运行中的旧会话不受影响。
        </Text>
      </Stack>
    </Box>
  )
}

function renderProposalsTab(state: RefreshResult): OrcaNode {
  return (
    <Stack gap="md">
      <Callout tone="accent" icon="info" title="待发布提案（仅历史遗留）">
        <Text size="xs">
          编辑保存、新建、导入、共享、回退、恢复、修改会话等新操作已改为「确认弹窗后直接执行」，不再生成待发布提案。此页签只保留展示和处理旧版本遗留的待发布提案：可在此检查预览、风险与文件级差异后「发布提案」或「丢弃提案」，已有数据不会丢失。停用/启用与删除仍为技能页直接操作。
        </Text>
      </Callout>
      {state.proposals.length === 0 ? (
        <EmptyState
          title="没有遗留待发布提案"
          description="当前没有旧版本遗留的待发布提案。新操作点击后会先弹出确认窗口，确认即直接执行，无需再到此页发布。"
          icon="upload"
        />
      ) : (
        state.proposals.map((proposal) => renderProposalCard(proposal))
      )}
    </Stack>
  )
}function policySourceLabel(source: 'env' | 'config' | 'default'): string {
  if (source === 'env') return '环境变量覆盖'
  if (source === 'config') return '面板配置'
  return '默认值'
}

function renderMigrationHint(): OrcaNode {
  const status = read(migrationStatusAtom)
  if (!status?.needsMigration) return null
  return (
    <Callout tone="warning" icon="info" title="检测到旧版插件数据或旧全局技能目录">
      <Stack gap="xs">
        {status.legacyStorage ? (
          <Text size="xs">
            {`旧插件 storage：${status.legacyStorage.path}（${status.legacyStorage.spKeyCount} 个 sp.* 键，可迁移历史/回收站/提案等）`}
          </Text>
        ) : null}
        {status.legacyGlobalDir ? (
          <Text size="xs">
            {`旧全局技能目录：${status.legacyGlobalDir.path}（${status.legacyGlobalDir.skillCount} 个技能；当前全局目录 ${status.currentGlobalDir} 为空）`}
          </Text>
        ) : null}
        <Text size="xs" muted>
          不会静默显示空列表。请运行可重复/幂等迁移脚本（先加 --dry-run 预览；会自动备份旧 storage、按键校验复制 sp.*、安全复制旧全局技能目录并校验 global/&lt;目录名&gt; 版本哈希）：
        </Text>
        <Box background="muted" radius="sm" padding="xs">
          <Text size="xs" weight="medium">
            {status.scriptHint}
          </Text>
        </Box>
        <Text size="xs" muted>
          迁移后点击右上角刷新扫描；旧 storage 与旧全局目录保留不删除。
        </Text>
      </Stack>
    </Callout>
  )
}

function renderAutoPolicySettings(): OrcaNode {
  const settings = read(autoPolicyAtom)
  const draft = read(autoPolicyDraftAtom)
  const error = read(autoPolicyErrorAtom)
  const saving = read(autoPolicySavingAtom)
  const locked = isActionLocked()
  const effective = settings?.effective ?? {
    autoSessionIdleMinutes: effectiveAutoSessionIdleMinutes(),
    autoWriteDebounceMinutes: effectiveAutoWriteDebounceMinutes()
  }
  const idleEnv = settings?.envOverrides.autoSessionIdle === true
  const debounceEnv = settings?.envOverrides.autoWriteDebounce === true
  return (
    <Collapsible
      title="自动策略设置"
      description={`当前生效：自动会话空闲收尾 ${formatPolicyMinutes(
        effective.autoSessionIdleMinutes
      )} 分钟（0=关闭） · 直写防抖合并 ${formatPolicyMinutes(
        effective.autoWriteDebounceMinutes
      )} 分钟（0=关闭合并）`}
    >
      <Stack gap="sm">
        <Text muted size="xs">
          自动会话空闲窗口：写工具或编辑器保存触发自动会话后，最后写入后空闲多久自动收尾并记录 1
          个净差异版本；0 表示关闭自动空闲收尾（仍需手动完成会话或删除 .skill-edit.json）。
          直写防抖窗口：未声明直写自动记录的连续改动在该窗口内合并为同一版本；0
          表示关闭合并（每次直写新建版本）。支持最多 2 位小数（0.5=30 秒）。环境变量优先于此处保存值。
        </Text>
        {settings ? (
          <Text size="xs" muted>
            {`来源：空闲 ${policySourceLabel(settings.effectiveSource.autoSessionIdle)} · 防抖 ${policySourceLabel(
              settings.effectiveSource.autoWriteDebounce
            )}；已保存配置：空闲 ${
              settings.configured.autoSessionIdleMinutes === null
                ? '默认'
                : formatPolicyMinutes(settings.configured.autoSessionIdleMinutes)
            } 分钟 · 防抖 ${
              settings.configured.autoWriteDebounceMinutes === null
                ? '默认'
                : formatPolicyMinutes(settings.configured.autoWriteDebounceMinutes)
            } 分钟。`}
          </Text>
        ) : null}
        {idleEnv || debounceEnv ? (
          <Callout tone="warning" icon="warning" title="环境变量覆盖生效值">
            <Text size="xs">
              {`检测到环境变量覆盖${idleEnv ? '自动会话空闲窗口' : ''}${
                idleEnv && debounceEnv ? '与' : ''
              }${debounceEnv ? '直写防抖窗口' : ''}（SKILL_PANEL_AUTO_*）；对应输入已禁用，实际生效仍以环境变量为准。`}
            </Text>
          </Callout>
        ) : null}
        {draft ? (
          <Stack gap="xs">
            <Input
              label="自动会话空闲窗口（分钟，0=关闭自动收尾）"
              value={draft.idle}
              disabled={saving || idleEnv}
              onChange={(value) =>
                update(autoPolicyDraftAtom, (current) =>
                  current ? { ...current, idle: value } : current
                )
              }
            />
            <Input
              label="直写防抖窗口（分钟，0=关闭连续合并）"
              value={draft.debounce}
              disabled={saving || debounceEnv}
              onChange={(value) =>
                update(autoPolicyDraftAtom, (current) =>
                  current ? { ...current, debounce: value } : current
                )
              }
            />
            <Row gap="xs" wrap align="center">
              <Button
                size="xs"
                tone="accent"
                icon="check"
                disabled={saving || locked || (idleEnv && debounceEnv)}
                onPress={() => void saveAutoPolicy()}
              >
                {saving ? '保存中…' : '保存并立即生效'}
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={saving || !settings}
                onPress={() => {
                  if (settings) syncAutoPolicyDraft(settings)
                  set(autoPolicyErrorAtom, null)
                }}
              >
                恢复当前配置
              </Button>
            </Row>
          </Stack>
        ) : !error ? (
          <Row gap="xs" align="center">
            <Spinner label="读取自动策略" />
            <Text muted size="xs">
              正在读取自动策略…
            </Text>
          </Row>
        ) : null}
        {error ? (
          <Callout tone="danger" icon="error" title="自动策略提示">
            <Text size="xs">{error}</Text>
          </Callout>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

// ---------------------------------------------------------------------------
// 技能 tab
// ---------------------------------------------------------------------------

/** Bounded scroll panes keep the skill list visible next to a long detail panel. */
const SKILLS_PANE_MAX_HEIGHT = 480

function renderSkillsTab(state: RefreshResult): OrcaNode {
  const selectedId = read(selectedSkillIdAtom)
  const detail = read(detailAtom)
  const filter = read(skillFilterAtom)
  const search = read(skillSearchAtom)
  const createOpen = read(createOpenAtom)
  const importOpen = read(importOpenAtom)
  const expanded = read(skillsExpandedAtom)

  const options = [
    { value: 'all', label: '全部来源' },
    { value: 'global', label: '全局技能' },
    ...state.bots.map((bot) => ({ value: `bot:${bot.id}`, label: `Bot：${bot.name}（${bot.id}）` }))
  ]

  const activeSkills = state.skills.filter((skill) => skill.enabled)
  const disabledSkills = state.skills.filter((skill) => !skill.enabled)
  const filteredActive = activeSkills.filter((skill) => skillMatchesFilters(skill, filter, search))
  const filteredDisabled = disabledSkills.filter((skill) => skillMatchesFilters(skill, filter, search))
  const visibleSelectedId =
    selectedId &&
    (filteredActive.some((skill) => skill.id === selectedId) ||
      filteredDisabled.some((skill) => skill.id === selectedId))
      ? selectedId
      : null
  const detailContent = visibleSelectedId ? (
    renderSkillDetail(state, detail, visibleSelectedId)
  ) : (
    <Callout tone="neutral" icon="info" title="查看技能">
      <Text size="sm">
        从技能列表选择技能查看详情，包括整目录版本状态、遗留待发布提案与 SKILL.md
        内容；可随时点击「关闭详情」清空右侧面板。编辑、新建、导入、共享、回退、恢复、会话操作均先弹出确认窗口，确认后直接执行；停用/启用与删除为直接操作（删除需二次确认，目录移入回收站）。
      </Text>
    </Callout>
  )

  return (
    <Stack gap="md">
      <Row gap="xs" align="end" wrap>
        <Input
          label="搜索技能"
          labelHidden
          placeholder="按名称、描述或 bot 搜索"
          type="search"
          value={search}
          onChange={(value) => {
            set(skillSearchAtom, value)
            reconcileSkillSelection(state, read(skillFilterAtom), value)
          }}
        />
        <Select
          label="来源筛选"
          labelHidden
          value={filter}
          options={options}
          onChange={(value) => {
            set(skillFilterAtom, value)
            reconcileSkillSelection(state, value, read(skillSearchAtom))
          }}
        />
      </Row>

      <Row justify="between" align="center" gap="xs" wrap>
        <Text muted size="xs">
          启用中 {filteredActive.length} / {activeSkills.length} · 已停用 {disabledSkills.length} · 共{' '}
          {state.skills.length} 个技能
          {state.warnings.length > 0 ? ` · ${state.warnings.length} 条扫描提示` : ''}
        </Text>
        <Row gap="xs" wrap align="center">
          <Button
            size="sm"
            variant="outline"
            icon={importOpen ? 'collapse' : 'download'}
            onPress={() => {
              const nextOpen = !importOpen
              set(importOpenAtom, nextOpen)
              set(confirmAtom, null)
              importInspectSeq++
              if (nextOpen) {
                const target = defaultImportTarget(state)
                set(importFormAtom, emptyImportForm(target.scope, target.botId))
                set(importInspectAtom, null)
                set(importInspectingAtom, false)
                set(importPickingAtom, false)
                set(importErrorAtom, null)
              } else {
                set(importInspectAtom, null)
                set(importErrorAtom, null)
              }
            }}
          >
            {importOpen ? '收起导入' : '导入技能'}
          </Button>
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

      {renderMigrationHint()}
      {renderAutoPolicySettings()}
      {createOpen ? renderCreateForm(state) : null}
      {importOpen ? renderImportForm(state) : null}

      <Row justify="between" align="center" gap="xs" wrap>
        <Text muted size="xs">
          {expanded
            ? '详情展开模式：列表已收起，详情占满宽度并随页面滚动（减少矮窗口双重滚动）。'
            : `并排模式：列表与详情各自限高 ${SKILLS_PANE_MAX_HEIGHT}px；窗口较矮可展开详情，让外层页面单层滚动。`}
        </Text>
        <Button
          size="xs"
          variant="outline"
          icon={expanded ? 'collapse' : 'expand'}
          disabled={!visibleSelectedId}
          onPress={() => set(skillsExpandedAtom, !expanded)}
        >
          {expanded ? '恢复并排布局' : '展开详情（隐藏列表）'}
        </Button>
      </Row>

      <Box direction="row" gap="md" wrap align="start">
        {!expanded ? (
          <Box
            direction="column"
            gap="sm"
            width="34%"
            minWidth={200}
            maxWidth={280}
            grow
            maxHeight={SKILLS_PANE_MAX_HEIGHT}
            scroll="y"
          >
            {filteredActive.length === 0 ? (
              <EmptyState
                title="没有匹配的启用技能"
                description={
                  state.skills.length === 0
                    ? '在全局技能目录或 bot 的 skills 目录创建技能后，点击刷新扫描。'
                    : '调整搜索关键词或来源筛选试试；已停用的技能显示在「已停用技能」区域。'
                }
                icon="search"
              />
            ) : (
              <List label="技能列表">
                {filteredActive.map((skill) => (
                  <ListItem
                    key={`skill-${skill.id}`}
                    icon={skill.source === 'global' ? 'globe' : 'bot'}
                    title={skill.name}
                    description={skillListDescription(skill)}
                    current={selectedId === skill.id}
                    onPress={() => selectSkill(skill.id)}
                  />
                ))}
              </List>
            )}

            {renderDisabledSection(state, filteredDisabled, disabledSkills.length)}
          </Box>
        ) : null}

        {expanded ? (
          <Box direction="column" gap="sm" width="100%" grow minWidth={280}>
            {detailContent}
          </Box>
        ) : (
          <Box
            direction="column"
            gap="sm"
            width="50%"
            grow
            minWidth={280}
            maxHeight={SKILLS_PANE_MAX_HEIGHT}
            scroll="y"
          >
            {detailContent}
          </Box>
        )}
      </Box>

      {renderTrash(state)}
    </Stack>
  )
}

function skillListDescription(skill: SkillSummary): string {
  const parts = [sourceLabel(skill)]
  const description = truncate(skill.description, 70)
  parts.push(description !== '' ? description : '（无描述）')
  parts.push(`${skill.versionCount} 个版本 · ${skill.resourceCount} 个资源`)
  if (skill.isSymlink) parts.push('软链接')
  if (skill.fileIsSymlink) parts.push('SKILL.md 软链接')
  if (skill.provenance) parts.push(skill.provenance.mode === 'symlink' ? '软链接共享' : '复制共享')
  if (skill.importSource) {
    parts.push(skill.importSource.sourceKind === 'zip' ? '从 ZIP 压缩包导入' : '从本地目录导入')
  }
  if (skill.pendingProposalCount > 0) parts.push(`${skill.pendingProposalCount} 个遗留提案`)
  if (skill.session?.active) {
    const label = skill.session.auto ? '自动修改中（空闲自动收尾）' : '修改中（未完成）'
    parts.push(skill.session.note ? `${label}：${truncate(skill.session.note, 24)}` : label)
  } else if (skill.changedSinceSnapshot) {
    parts.push('有未快照改动')
  }
  return parts.join(' · ')
}

function disabledSkillDescription(skill: SkillSummary): string {
  const parts: string[] = []
  const description = truncate(skill.description, 70)
  parts.push(description !== '' ? description : '（无描述）')
  parts.push(`${skill.versionCount} 个版本 · ${skill.resourceCount} 个资源`)
  if (skill.isSymlink) parts.push('软链接')
  if (skill.fileIsSymlink) parts.push('SKILL.md 软链接')
  if (skill.provenance) {
    parts.push(skill.provenance.mode === 'symlink' ? '软链接共享' : '复制共享')
  }
  if (skill.importSource) {
    parts.push(skill.importSource.sourceKind === 'zip' ? '从 ZIP 压缩包导入' : '从本地目录导入')
  }
  if (skill.pendingProposalCount > 0) parts.push(`${skill.pendingProposalCount} 个遗留提案`)
  if (skill.session?.active) {
    const label = skill.session.auto ? '自动修改中（空闲自动收尾）' : '修改中（未完成）'
    parts.push(skill.session.note ? `${label}：${truncate(skill.session.note, 24)}` : label)
  } else if (skill.changedSinceSnapshot) {
    parts.push('有未快照改动')
  }
  return parts.join(' · ')
}

function renderDisabledSection(
  state: RefreshResult,
  filteredDisabled: SkillSummary[],
  totalDisabled: number
): OrcaNode {
  const selectedId = read(selectedSkillIdAtom)
  return (
    <Card
      title={`已停用技能（${totalDisabled}）`}
      description="停用的技能位于独立的 skills-disabled 目录（不被扫描加载）；旧机制的 SKILL.md.disabled 也会在这里显示。点击条目可在右侧/下方详情面板查看完整信息（含删除入口，二次确认后移入对应根目录 .trash）；也可直接启用（立即移回生效目录）。"
    >
      <Stack gap="xs">
        {totalDisabled === 0 ? (
          <Text muted size="xs">
            当前没有已停用的技能。停用操作会直接把整个技能目录移动到禁用目录。
          </Text>
        ) : null}
        {totalDisabled > 0 && filteredDisabled.length === 0 ? (
          <Text muted size="xs">
            没有匹配当前搜索/筛选条件的已停用技能。
          </Text>
        ) : null}
        {filteredDisabled.map((skill) => (
          <Box
            key={`disabled-${skill.id}`}
            background={selectedId === skill.id ? 'accent' : 'muted'}
            border={selectedId === skill.id}
            radius="sm"
            padding="xs"
          >
            <Stack gap="xs">
              <List label={`已停用技能：${skill.name}`}>
                <ListItem
                  icon={skill.source === 'global' ? 'globe' : 'bot'}
                  title={skill.name}
                  description={disabledSkillDescription(skill)}
                  current={selectedId === skill.id}
                  onPress={() => selectSkill(skill.id)}
                />
              </List>
              <Row justify="between" align="center" gap="xs" wrap>
                <Row gap="xs" wrap align="center">
                  <Badge tone="warning">已停用</Badge>
                  <Badge tone="neutral">{sourceLabel(skill)}</Badge>
                  <Badge tone="neutral">{disabledLocationLabel(skill.disabledLocation)}</Badge>
                  {skill.pendingProposalCount > 0 ? (
                    <Badge tone="accent">{skill.pendingProposalCount} 个遗留提案</Badge>
                  ) : null}
                </Row>
                <RelativeTime at={skill.mtimeMs} format="short" muted />
              </Row>
              <Text size="xs" muted>
                位置：{skill.dirPath}
              </Text>
              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  variant="outline"
                  icon="search"
                  onPress={() => selectSkill(skill.id)}
                >
                  查看
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  tone="success"
                  icon="play"
                  disabled={isActionLocked()}
                  onPress={() => void setSkillEnabled(skill, true)}
                >
                  启用（直接生效）
                </Button>
              </Row>
            </Stack>
          </Box>
        ))}
        {state.proposals.filter((proposal) => proposal.kind === 'enable').length > 0 ? (
          <Text size="xs" muted>
            已有历史遗留的启用提案；请到「待发布」检查预览后发布。
          </Text>
        ) : null}
      </Stack>
    </Card>
  )
}

function renderCreateForm(state: RefreshResult): OrcaNode {
  const form = read(createFormAtom)
  const scopeValue = form.scope === 'global' ? 'global' : `bot:${form.botId}`
  const scopeOptions = [
    { value: 'global', label: '全局技能（~/.orca/skills）' },
    ...state.bots.map((bot) => ({ value: `bot:${bot.id}`, label: `Bot：${bot.name}（${bot.id}）` }))
  ]
  return (
    <Card
      title="新建技能"
      description="点击后弹出确认窗口（含内容预览、目标冲突与风险检查）；确认后直接创建目录与 SKILL.md 并记录初始版本，取消不做任何改动；仅对新会话生效。"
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
            disabled={isActionLocked()}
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
              const name = current.name.trim()
              const description = current.description.trim()
              const content = current.content.trim() !== '' ? current.content : undefined
              const input: DirectOperationInput = {
                kind: 'create',
                scope: current.scope,
                dirName: current.dirName.trim(),
                ...(current.scope === 'bot' ? { botId: current.botId } : {}),
                ...(name !== '' ? { name } : {}),
                ...(description !== '' ? { description } : {}),
                ...(content !== undefined ? { content } : {})
              }
              void prepareDirectOperationAction(input, { label: '新建技能' })
            }}
          >
            新建技能（确认后执行）
          </Button>
          <Button size="sm" variant="ghost" onPress={() => set(createOpenAtom, false)}>
            取消
          </Button>
        </Row>
      </Stack>
    </Card>
  )
}

function renderImportForm(state: RefreshResult): OrcaNode {
  const form = read(importFormAtom)
  const inspecting = read(importInspectingAtom)
  const picking = read(importPickingAtom)
  const locked = isActionLocked()
  const importError = read(importErrorAtom)
  const current = read(importInspectAtom)
  const inspection = current && current.key === importFormKey(form) ? current.inspection : null
  const scopeValue = form.scope === 'global' ? 'global' : `bot:${form.botId}`
  const scopeOptions = [
    { value: 'global', label: '全局（~/.orca/skills）' },
    ...state.bots.map((bot) => ({ value: `bot:${bot.id}`, label: `Bot：${bot.name}（${bot.id}）` }))
  ]
  const hasPath = form.sourcePath.trim() !== ''
  const pickDisabled = picking || inspecting || locked
  return (
    <Card
      title="导入技能"
      description="选择目标 bot，打开文件夹（或选择 zip 文件）即可自动校验并预览；点击导入后弹出确认窗口（含文件级预览与风险检查），确认即直接写入目标目录并记录版本，取消不做任何改动；仅对新会话生效，目标已存在同名技能会拒绝且绝不覆盖。"
    >
      <Stack gap="sm">
        <Text muted size="xs">
          步骤：① 选择目标 bot → ② 打开文件夹（或选择 zip）→ ③ 检查预览 → ④ 导入（确认后直接执行）。
        </Text>
        <Select
          label="选择目标 bot"
          value={scopeValue}
          options={scopeOptions}
          disabled={picking}
          onChange={changeImportTarget}
        />
        <Row gap="xs" wrap align="center">
          <Button
            size="sm"
            variant="outline"
            tone="accent"
            icon="folder"
            disabled={pickDisabled}
            onPress={() => void pickImportPath('folder')}
          >
            {picking ? '等待选择…' : '打开文件夹…'}
          </Button>
          <Button
            size="sm"
            variant="outline"
            icon="package"
            disabled={pickDisabled}
            onPress={() => void pickImportPath('zip')}
          >
            选择 zip 文件…
          </Button>
          {hasPath ? (
            <Button
              size="xs"
              variant="ghost"
              icon="close"
              disabled={picking}
              onPress={clearImportSelection}
            >
              清除路径
            </Button>
          ) : null}
        </Row>
        {picking ? (
          <Row gap="xs" align="center">
            <Spinner label="等待系统选择框" />
            <Text size="xs" muted>
              请在系统弹出的选择框中选择；取消不会产生任何改动。
            </Text>
          </Row>
        ) : null}
        {hasPath ? (
          <Box border radius="sm" padding="sm" background="muted">
            <Stack gap="xs">
              <Text size="xs">
                已选来源：{form.sourcePath}
              </Text>
              <Text size="xs" muted>
                来源类型自动识别：{form.sourcePath.toLowerCase().endsWith('.zip') ? 'ZIP 压缩包' : '本地技能目录'}
                （以 worker 实际校验结果为准）
              </Text>
            </Stack>
          </Box>
        ) : !picking ? (
          <Text size="xs" muted>
            点击「打开文件夹…」选择技能目录（目录根下含 SKILL.md），或点击「选择 zip 文件…」选择压缩包。
          </Text>
        ) : null}
        {inspection ? (
          renderImportInspection(inspection, inspecting)
        ) : hasPath && inspecting ? (
          <Row gap="xs" align="center">
            <Spinner label="正在检查导入来源" />
            <Text size="xs" muted>
              正在校验来源、风险与目标冲突…
            </Text>
          </Row>
        ) : hasPath ? (
          <Row gap="xs" wrap align="center">
            <Button
              size="sm"
              variant="outline"
              icon="search"
              disabled={picking || locked}
              onPress={() => void inspectImportPreview(false)}
            >
              重新预览
            </Button>
            <Text size="xs" muted>
              选择路径后会自动预览；如未出现预览，可点击「重新预览」检查。
            </Text>
          </Row>
        ) : null}
        {importError ? (
          <Callout tone="danger" icon="error" title="导入未完成">
            <Text size="xs">{importError}</Text>
          </Callout>
        ) : null}
        {inspection ? (
          <Row gap="xs" wrap align="center">
            <Button
              size="sm"
              variant="solid"
              tone="accent"
              icon="download"
              disabled={inspecting || picking || locked || !inspection.valid}
              onPress={() => void submitImportProposal()}
            >
              导入技能（确认后执行）
            </Button>
            <Button
              size="sm"
              variant="outline"
              icon="search"
              disabled={inspecting || picking || locked}
              onPress={() => void inspectImportPreview(false)}
            >
              {inspecting ? '检查中…' : '重新检查'}
            </Button>
            <Button size="sm" variant="ghost" onPress={closeImportForm}>
              取消
            </Button>
            {!inspection.valid ? (
              <Text size="xs" tone="danger">
                请先解决来源校验、风险或目标冲突问题后再导入。
              </Text>
            ) : null}
          </Row>
        ) : null}
        <Collapsible
          title="手动输入 / 粘贴路径（备用）"
          description="系统选择框不可用时，可手动填写本地技能目录或 .zip 文件路径"
        >
          <Stack gap="xs">
            <Input
              label="本地技能目录或 .zip 路径"
              placeholder="例如 C:/Users/me/my-skill 或 C:/Users/me/my-skill.zip"
              value={form.sourcePath}
              disabled={picking}
              onChange={changeImportPath}
              onSubmit={() => void inspectImportPreview(false)}
            />
            <Row gap="xs" wrap align="center">
              <Button
                size="sm"
                variant="outline"
                icon="search"
                disabled={inspecting || picking || locked}
                onPress={() => void inspectImportPreview(false)}
              >
                {inspecting ? '检查中…' : '预览路径'}
              </Button>
              <Text size="xs" muted>
                .zip 路径会自动按 ZIP 压缩包处理，其余按本地技能目录处理。
              </Text>
            </Row>
          </Stack>
        </Collapsible>
      </Stack>
    </Card>
  )
}

function renderImportInspection(inspection: ImportInspection, inspecting: boolean): OrcaNode {
  if (inspection.errors.length > 0) {
    return (
      <Stack gap="xs">
        {inspection.errors.map((message, index) => (
          <Callout key={`import-error-${index}`} tone="danger" icon="error" title="来源校验未通过">
            <Text size="xs">{message}</Text>
          </Callout>
        ))}
      </Stack>
    )
  }
  return (
    <Box border radius="sm" padding="sm" background="muted">
      <Stack gap="xs">
        <Row gap="xs" wrap align="center">
          <Badge tone={inspection.valid ? 'success' : 'danger'}>
            {inspection.valid ? '校验通过' : '不可导入'}
          </Badge>
          <Text size="sm" weight="semibold">
            {inspection.name}
          </Text>
          <Badge tone="neutral">{inspection.sourceKind === 'zip' ? 'ZIP 压缩包' : '本地目录'}</Badge>
        </Row>
        <Text size="xs" muted>
          {inspection.description || '（无描述）'}
        </Text>
        <Text size="xs">{`目标路径：${inspection.targetPath}（目录名：${inspection.dirName}）`}</Text>
        <Text size="xs" muted>
          {`${inspection.fileCount} 个文件 · ${inspection.totalBytes} 字节 · 资源 ${inspection.resourceCount} 个 · 二进制 ${inspection.binaryCount} 个`}
        </Text>
        {inspection.conflictReason ? (
          <Callout tone="danger" icon="error" title="目标冲突（已拒绝，不会覆盖）">
            <Text size="xs">{inspection.conflictReason}</Text>
          </Callout>
        ) : null}
        <Stack gap="xs">
          <Text weight="semibold" size="xs">
            风险检查
          </Text>
          {inspection.issues.length === 0 ? (
            <Text size="xs" tone="success">
              风险检查通过（frontmatter、非空内容、破坏性命令检查未发现问题）。
            </Text>
          ) : (
            inspection.issues.map((issue, index) => {
              const blocks = inspection.blocking && issue.level === 'error'
              return (
                <Callout
                  key={`import-issue-${index}`}
                  tone={blocks ? 'danger' : 'warning'}
                  icon={blocks ? 'error' : 'warning'}
                  title={blocks ? '阻止导入' : issue.level === 'error' ? '风险提示' : '提示'}
                >
                  <Text size="xs">{issue.message}</Text>
                </Callout>
              )
            })
          )}
        </Stack>
        {inspection.contentPreview !== undefined ? (
          <Collapsible
            title={`SKILL.md 内容预览${inspection.contentPreviewTruncated ? '（已截断）' : ''}`}
          >
            <CodeView code={inspection.contentPreview} label="SKILL.md" wrap maxHeight="md" />
          </Collapsible>
        ) : null}
        <Stack gap="xs">
          <Text weight="semibold" size="xs">
            {`文件清单（已显示 ${inspection.files.length} / ${inspection.fileTotal} 个）`}
          </Text>
          {inspection.files.map((file) => (
            <Row key={`import-file-${file.path}`} gap="xs" wrap align="center">
              <Text size="xs">{file.path}</Text>
              <Text size="xs" muted>
                {file.size} 字节
              </Text>
              {file.binary ? <Badge tone="neutral">二进制</Badge> : null}
            </Row>
          ))}
          {inspection.hasMoreFiles ? (
            <Row gap="xs" wrap align="center">
              <Button
                size="xs"
                icon="download"
                variant="outline"
                disabled={inspecting}
                onPress={() => void inspectImportPreview(true)}
              >
                {inspecting ? '加载中…' : '加载更多文件'}
              </Button>
              <Text muted size="xs">
                {`还有 ${inspection.fileTotal - inspection.files.length} 个文件未显示。`}
              </Text>
            </Row>
          ) : null}
        </Stack>
      </Stack>
    </Box>
  )
}

function renderSkillDetail(
  state: RefreshResult,
  detail: SkillDetail | null,
  selectedId: string
): OrcaNode {
  const loading = read(detailLoadingAtom)
  const draft = read(editDraftAtom)
  const contentMode = read(contentModeAtom)
  const contentState = read(skillContentAtom)
  const contentLoading = read(skillContentLoadingAtom)
  const resourcesState = read(skillResourcesAtom)
  const checkpointState = read(checkpointPageAtom)
  const checkpointPage =
    checkpointState && checkpointState.skillId === selectedId ? checkpointState.page : null
  const checkpointLoading = read(checkpointLoadingAtom) === selectedId
  const skill = state.skills.find((item) => item.id === selectedId)
  if (!skill) return null
  const session = skill.session && skill.session.active ? skill.session : null
  const editing = Boolean(draft && draft.skillId === skill.id)
  const joinedDetail = detail && detail.summary.id === skill.id ? detail : null
  const activeLabel = skill.activeVersionNumber ? `v${skill.activeVersionNumber}` : '未记录'
  const relatedProposals = state.proposals.filter(
    (proposal) => proposalTargetId(proposal) === skill.id
  )
  const locked = isActionLocked()

  return (
    <Card title={`技能详情：${skill.name}`} description={skill.description || '（无描述）'}>
      <Stack gap="sm">
        <Row justify="between" align="center" gap="xs" wrap>
          <Row gap="xs" wrap>
            <Badge tone={skill.source === 'global' ? 'accent' : 'neutral'}>{sourceLabel(skill)}</Badge>
            <Badge tone={skill.enabled ? 'success' : 'warning'}>
              {skill.enabled ? '已启用' : '已停用'}
            </Badge>
            {!skill.enabled ? (
              <Badge tone="neutral">{disabledLocationLabel(skill.disabledLocation)}</Badge>
            ) : null}
            {skill.isSymlink ? <Badge tone="accent">软链接</Badge> : null}
            {skill.fileIsSymlink ? <Badge tone="accent">SKILL.md 为软链接</Badge> : null}
            <Badge tone="neutral">{skill.versionCount} 个版本</Badge>
            {skill.session?.active ? (
              <Badge tone={skill.session.auto ? 'accent' : 'warning'}>
                {skill.session.auto ? '自动修改中' : '修改中'}
              </Badge>
            ) : null}
            {relatedProposals.length > 0 ? (
              <Badge tone="warning">{relatedProposals.length} 个遗留提案</Badge>
            ) : null}
            {skill.provenance ? (
              <Badge tone="neutral">
                {skill.provenance.mode === 'symlink' ? '软链接共享' : '复制共享'}
              </Badge>
            ) : null}
            {skill.importSource ? (
              <Badge tone="accent">
                {skill.importSource.sourceKind === 'zip' ? '从 ZIP 压缩包导入' : '从本地目录导入'}
              </Badge>
            ) : null}
          </Row>
          <Button size="xs" icon="close" variant="ghost" onPress={clearSkillSelection}>
            关闭详情
          </Button>
        </Row>

        <Box border radius="sm" padding="sm" background="muted">
          <Stack gap="xs">
            <Row gap="xs" wrap align="center">
              <Badge tone={skill.enabled ? 'success' : 'warning'}>
                {skill.enabled ? `当前生效版本：${activeLabel}` : `当前记录版本：${activeLabel}`}
              </Badge>
              <Text size="xs" muted>
                文件 SKILL.md · SKILL.md 哈希 {skill.hash.slice(0, 10)} · 目录树哈希{' '}
                {skill.treeHash.slice(0, 10)}
              </Text>
            </Row>
            {!skill.enabled ? (
              <Text size="xs" muted>
                该技能已停用（{disabledLocationLabel(skill.disabledLocation)}：{skill.dirPath}），不在生效目录中，新会话不会加载；可点击「启用」直接移回生效目录（仅对新会话生效）。
              </Text>
            ) : null}
            <Row gap="xs" wrap align="center">
              <Badge tone={relatedProposals.length > 0 ? 'warning' : 'neutral'}>
                {relatedProposals.length > 0
                  ? `遗留待发布提案：${relatedProposals.length} 个`
                  : '遗留待发布提案：无'}
              </Badge>
            </Row>
            <Text size="xs" muted>
              编辑、新建、导入、共享、回退、恢复、会话操作均先弹出确认窗口（含操作摘要、风险检查与文件级差异），确认后直接写入生效目录/记录版本，取消不做任何改动。停用/启用与删除为直接操作：点击后立即生效（删除前需二次确认并移入回收站），只对新会话生效——运行中的旧会话不受影响。
            </Text>
          </Stack>
        </Box>

        {session ? (
          <Callout
            tone="warning"
            icon="warning"
            title={
              session.auto
                ? '自动修改会话进行中：由 hook 自动开启，空闲后自动收尾'
                : '修改中（未完成）：检测到 .skill-edit.json 标记'
            }
          >
            <Stack gap="xs">
              <Text size="xs">
                {session.auto
                  ? `检测到写工具命中技能目录，插件已自动创建 ${session.markerFile} 开启修改会话：期间刷新不会写入版本，只保存检查点；最后写入后空闲 ${effectiveAutoSessionIdleMinutes()} 分钟或下次刷新判定空闲后，会自动删除标记并记录 1 个净差异版本（无差异则不记版本）；也可在下方手动完成或放弃。`
                  : `写者正在修改该技能：会话期间刷新不会写入版本（也不会把半成品写成基线），当前整树仅保存为检查点；写者全部改完并删除 ${session.markerFile} 后刷新，会自动只记录 1 个净差异版本（无差异则不记版本）。`}
              </Text>
              <Text size="xs" muted>
                {`作者：${session.author ?? '未填写'} · 说明：${session.note ?? '未填写'} · 开始：${
                  session.startedAt > 0 ? formatTime(session.startedAt) : '未知'
                } · 最近更新：${session.updatedAt > 0 ? formatTime(session.updatedAt) : '未知'}`}
              </Text>
              {session.checkpoint ? (
                <Text size="xs" muted>
                  {`检查点：${session.checkpoint.fileCount} 个文件 · 目录树 ${session.checkpoint.treeHash.slice(
                    0,
                    10
                  )} · ${formatTime(session.checkpoint.at)}`}
                </Text>
              ) : (
                <Text size="xs" muted>
                  检查点尚未保存（请刷新后再查看）。
                </Text>
              )}
              <Text size="xs" muted>
                {session.auto
                  ? '自动会话若写者停滞，会按空闲窗口自动收尾；也可在下方手动处理（先弹出确认窗口，确认后直接删除标记/写磁盘并记录版本）。'
                  : '若写者崩溃或忘记删除标记，不会自动超时、也不会自动记版本；可在下方手动处理（先弹出确认窗口，确认后直接删除标记/写磁盘并记录版本）。'}
              </Text>
              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  variant="outline"
                  tone="success"
                  icon="check"
                  disabled={locked}
                  onPress={() =>
                    void prepareDirectOperationAction(
                      { kind: 'session-commit', skillId: skill.id },
                      { label: '完成修改会话并记录版本' }
                    )
                  }
                >
                  完成并记录版本
                </Button>
                <Button
                  size="xs"
                  variant="outline"
                  tone="danger"
                  icon="close"
                  disabled={locked}
                  onPress={() =>
                    void prepareDirectOperationAction(
                      { kind: 'session-abandon', skillId: skill.id },
                      { label: '放弃修改会话' }
                    )
                  }
                >
                  放弃修改
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  icon="layers"
                  disabled={checkpointLoading}
                  onPress={() => void loadCheckpoint(skill.id, 0)}
                >
                  {checkpointLoading ? '读取检查点…' : checkpointPage ? '重新读取检查点' : '查看检查点'}
                </Button>
                {checkpointPage && skill.treeHash !== checkpointPage.checkpoint.treeHash ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    icon="refresh"
                    disabled={locked}
                    onPress={() =>
                      void prepareDirectOperationAction(
                        { kind: 'checkpoint-restore', skillId: skill.id },
                        { label: '恢复会话检查点' }
                      )
                    }
                  >
                    恢复检查点
                  </Button>
                ) : null}
              </Row>
              {checkpointPage ? (
                <Box border radius="sm" padding="xs" background="muted">
                  <Stack gap="xs">
                    <Text size="xs" weight="semibold">
                      {`检查点内容：${checkpointPage.checkpoint.fileCount} 个文件 · 目录树 ${checkpointPage.checkpoint.treeHash.slice(
                        0,
                        10
                      )} · ${formatTime(checkpointPage.checkpoint.at)}`}
                    </Text>
                    {checkpointPage.skillPreview !== undefined ? (
                      <Collapsible
                        title="检查点 SKILL.md 预览"
                        description={
                          checkpointPage.skillPreviewTruncated
                            ? '内容较长，仅显示前一部分'
                            : '当前会话检查点中的 SKILL.md'
                        }
                      >
                        <CodeView
                          code={checkpointPage.skillPreview}
                          language="markdown"
                          label="检查点 SKILL.md"
                          wrap
                          maxHeight="md"
                        />
                      </Collapsible>
                    ) : null}
                    <Stack gap="xs">
                      {checkpointPage.files.map((file) => (
                        <Text key={`cp-${file.path}`} size="xs" muted>
                          {`${file.path} · ${file.size} 字节 · ${file.hash.slice(0, 10)}${
                            file.encoding === 'base64' ? ' · 二进制' : ''
                          }`}
                        </Text>
                      ))}
                    </Stack>
                    {checkpointPage.hasMore ? (
                      <Row gap="xs" wrap>
                        <Button
                          size="xs"
                          icon="download"
                          variant="outline"
                          disabled={checkpointLoading}
                          onPress={() => void loadCheckpoint(skill.id, checkpointPage.files.length)}
                        >
                          加载更多检查点文件（还剩{' '}
                          {checkpointPage.total - checkpointPage.files.length} 个）
                        </Button>
                      </Row>
                    ) : null}
                  </Stack>
                </Box>
              ) : null}
            </Stack>
          </Callout>
        ) : null}

        {loading ? (
          <Row gap="xs" align="center">
            <Spinner label="读取技能详情" />
            <Text muted size="xs">
              正在读取技能详情…
            </Text>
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
            { label: 'SKILL.md 哈希', value: skill.hash.slice(0, 16), code: true },
            { label: '目录树哈希', value: skill.treeHash.slice(0, 16), code: true },
            { label: 'SKILL.md 大小', value: `${skill.size} 字节` },
            { label: '最新版本时间', value: skill.latestVersionAt ? formatDateTime(skill.latestVersionAt, true) : '（无版本）' },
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
              : []),
            ...(skill.importSource
              ? [
                  {
                    label: '导入来源',
                    value: `${
                      skill.importSource.sourceKind === 'zip' ? 'ZIP 压缩包' : '本地目录'
                    }：${skill.importSource.sourcePath} · ${skill.importSource.fileCount} 个文件 · ${formatTime(skill.importSource.at)}`
                  }
                ]
              : [])
          ]}
        />

        <Row gap="xs" align="center" wrap>
          <Text muted size="xs">
            最后修改：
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
            disabled={locked}
            onPress={() => void startEdit(skill)}
          >
            {editing ? '编辑中' : '编辑草稿'}
          </Button>
          {skill.enabled ? (
            <Button
              size="sm"
              icon="pause"
              variant="outline"
              tone="warning"
              disabled={locked}
              onPress={() => void setSkillEnabled(skill, false)}
            >
              停用
            </Button>
          ) : (
            <Button
              size="sm"
              icon="play"
              variant="outline"
              tone="success"
              disabled={locked}
              onPress={() => void setSkillEnabled(skill, true)}
            >
              启用
            </Button>
          )}
          <Button
            size="sm"
            icon="link"
            variant="outline"
            disabled={locked}
            onPress={() => prepareShare(skill.id)}
          >
            共享给其他 bot
          </Button>
          <Button
            size="sm"
            icon="delete"
            variant="outline"
            tone="danger"
            disabled={locked}
            onPress={() => requestDeleteSkill(skill)}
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
            {relatedProposals.length > 0 ? (
              <Stack gap="xs">
                <Text weight="semibold" size="sm">
                  该技能的遗留待发布提案（{relatedProposals.length}）
                </Text>
                {relatedProposals.map((proposal) => renderProposalCard(proposal))}
              </Stack>
            ) : null}
            {renderSkillContent(
              skill,
              joinedDetail,
              contentState,
              contentLoading,
              resourcesState,
              contentMode
            )}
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
        placeholder="这次改了什么？确认执行时写入版本说明"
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
              title="阻止生成草稿/发布"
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
                生效目录在编辑期间已变化（SKILL.md 或资源文件被外部修改）；确认窗口会提示冲突并禁用确认，请取消后刷新再编辑。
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
          disabled={isActionLocked()}
          onPress={() => void submitEditProposal()}
        >
          保存并应用修改（确认后执行）
        </Button>
        <Button size="sm" variant="ghost" onPress={() => set(editDraftAtom, null)}>
          取消编辑
        </Button>
      </Row>
      <Text muted size="xs">
        点击保存会先弹出确认窗口（展示文件级差异、风险检查与冲突校验）；确认后才会直接写入生效目录并记录版本，取消不做任何改动；仅对新会话生效，不影响运行中的旧会话。
      </Text>
    </Stack>
  )
}

function renderSkillContent(
  skill: SkillSummary,
  detail: SkillDetail | null,
  content: { skillId: string; content: string; truncated: boolean } | null,
  contentLoading: boolean,
  resources: { skillId: string; files: SkillResource[]; total: number; hasMore: boolean } | null,
  contentMode: string
): OrcaNode {
  const loadedContent = content && content.skillId === skill.id ? content : null
  const preview =
    detail && detail.summary.id === skill.id ? detail.skillPreview : undefined
  const previewTruncated = Boolean(
    detail && detail.summary.id === skill.id && detail.skillPreviewTruncated
  )
  const resourceState = resources && resources.skillId === skill.id ? resources : null
  const resourceList = resourceState?.files ?? detail?.resources ?? []
  const resourceTotal = resourceState?.total ?? detail?.resourceTotal ?? resourceList.length
  const hasMoreResources = resourceState?.hasMore ?? detail?.hasMoreResources ?? false
  return (
    <Stack gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Text weight="semibold" size="sm">
          {skill.enabled ? '当前生效的 SKILL.md 内容（新会话读取）' : '已停用技能的 SKILL.md 内容（不在生效目录）'}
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
            onPress={() => {
              set(contentModeAtom, 'source')
              if (!loadedContent && (preview === undefined || previewTruncated)) {
                void loadSkillContent(skill.id)
              }
            }}
          >
            源码
          </Button>
        </Row>
      </Row>

      {loadedContent ? (
        <>
          {contentMode === 'rendered' ? (
            <Markdown content={loadedContent.content} />
          ) : (
            <CodeView
              code={loadedContent.content}
              language="markdown"
              label="SKILL.md（当前）"
              lineNumbers
              wrap
              maxHeight="md"
            />
          )}
          {loadedContent.truncated ? (
            <Callout tone="warning" icon="warning">
              <Text size="xs">
                SKILL.md 内容超过 300000 字符上限，仅加载了前一部分；可到文件目录直接查看完整内容。
              </Text>
            </Callout>
          ) : null}
        </>
      ) : contentLoading ? (
        <Row gap="xs" align="center">
          <Spinner label="读取 SKILL.md 内容" />
          <Text muted size="xs">
            正在按需加载 SKILL.md 完整内容…
          </Text>
        </Row>
      ) : preview !== undefined ? (
        <>
          {contentMode === 'rendered' ? (
            <Markdown content={preview} />
          ) : (
            <CodeView
              code={preview}
              language="markdown"
              label="SKILL.md（预览）"
              lineNumbers
              wrap
              maxHeight="md"
            />
          )}
          {previewTruncated ? (
            <Callout tone="neutral" icon="info" title="当前显示截断预览">
              <Stack gap="xs">
                <Text size="xs">
                  首屏只加载前 {preview.length} 字符以加快打开；编辑草稿或点击下方按钮时会按需加载完整内容（最多 300000 字符）。
                </Text>
                <Row gap="xs" wrap>
                  <Button
                    size="xs"
                    icon="file-text"
                    variant="outline"
                    onPress={() => void loadSkillContent(skill.id)}
                  >
                    查看完整内容
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ) : (
            <Text muted size="xs">
              当前显示 SKILL.md 预览；进入编辑草稿时会按需加载完整内容。
            </Text>
          )}
        </>
      ) : (
        <Row gap="xs" align="center" wrap>
          <Text muted size="xs">
            SKILL.md 内容尚未加载（按需加载，避免每次刷新全量读取）。
          </Text>
          <Button
            size="xs"
            icon="file-text"
            variant="outline"
            onPress={() => void loadSkillContent(skill.id)}
          >
            查看完整内容
          </Button>
        </Row>
      )}

      {detail && !skill.session?.active && (detail.pendingChange || detail.pendingResourcesChanged) ? (
        <Callout tone="warning" icon="warning" title="有尚未入版本的改动">
          <Text size="xs">
            {detail.pendingResourcesChanged
              ? `SKILL.md 未变，但资源文件与最新快照不同（${detail.pendingFileCount} 个文件变化）。`
              : `技能目录与最新快照有 ${detail.pendingFileCount} 个文件不同（可能来自 hook 未观察到的直接写盘）。`}
            刷新扫描会自动补记「直写自动记录」版本（默认 5 分钟内连续改动合并），也可到「版本与变更」手动「记录为新版本」，或让写者使用 .skill-edit.json 声明修改会话。
          </Text>
        </Callout>
      ) : null}

      {resourceTotal > 0 ? (
        <Collapsible
          title={`资源文件（已加载 ${resourceList.length} / ${resourceTotal}）`}
          description="技能目录内的脚本、参考资料等（不含 SKILL.md，随整目录快照保存）"
        >
          <Stack gap="xs">
            {resourceList.map((resource) => (
              <Text key={`res-${resource.path}`} size="xs" muted>
                {resource.path} · {resource.size} 字节 · {resource.hash.slice(0, 10)}
                {resource.encoding === 'base64' ? ' · 二进制' : ''}
              </Text>
            ))}
            {hasMoreResources ? (
              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  icon="download"
                  variant="outline"
                  onPress={() => void loadMoreResources(skill.id)}
                >
                  加载更多资源（还剩 {resourceTotal - resourceList.length} 个）
                </Button>
              </Row>
            ) : null}
          </Stack>
        </Collapsible>
      ) : null}
    </Stack>
  )
}function renderTrash(state: RefreshResult): OrcaNode {
  if (state.trash.length === 0) return null
  return (
    <Collapsible
      title={`回收站（${state.trash.length}）`}
      description="删除的技能已移入各技能根目录下的 .trash；点击恢复后弹出确认窗口，确认即直接移回原位置并记录恢复版本"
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
              <Row gap="xs" wrap>
                <Button
                  size="xs"
                  icon="upload"
                  variant="outline"
                  disabled={isActionLocked()}
                  onPress={() =>
                    void prepareDirectOperationAction(
                      { kind: 'restore', trashId: entry.trashId },
                      { label: `恢复技能「${entry.name}」`, skillId: entry.skillId }
                    )
                  }
                >
                  恢复技能（确认后执行）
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
    label: `${skill.name}（${sourceLabel(skill)}${skill.enabled ? '' : '，已停用'}）`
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
            set(historyVersionsAtom, null)
            set(historyDiffPageAtom, null)
            set(historyDiffLoadingAtom, null)
            set(pendingDiffPageAtom, null)
            set(historyDirtyAtom, false)
            return
          }
          void loadHistoryDetail(value, true)
        }}
      />

      {!historyId ? (
        <EmptyState
          title="选择技能查看版本历史"
          description="每个技能在首次扫描时建立整目录基线快照（SKILL.md + 全部资源文件）；之后编辑/新建/导入/共享/回退/启停/删除/恢复以及显式/自动修改会话结束、自动收尾和未声明直写的「直写自动记录」都会记录为整目录版本；也可手动「记录为新版本」。"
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
  const versionsPage = read(historyVersionsAtom)
  const versions =
    versionsPage && versionsPage.skillId === historyId ? versionsPage.versions : []
  const versionTotal =
    versionsPage && versionsPage.skillId === historyId
      ? versionsPage.total
      : detail.summary.versionCount
  const activeVersionId = detail.summary.activeVersionId ?? null
  const activeVersionNumber = detail.summary.activeVersionNumber
  const activeLabel = activeVersionNumber ? `v${activeVersionNumber}` : '未记录'
  const activeVersion = versions.find((version) => version.id === activeVersionId)
  const activeVersionTime =
    activeVersion?.at ??
    (activeVersionNumber !== undefined && activeVersionNumber === versionTotal
      ? detail.summary.latestVersionAt
      : undefined)
  const latestVersionAt = detail.summary.latestVersionAt
  const relatedProposals = state.proposals.filter(
    (proposal) => proposalTargetId(proposal) === historyId
  )
  const diffPageState = read(historyDiffPageAtom)
  const diffPage = diffPageState && diffPageState.skillId === historyId ? diffPageState : null
  const diffLoadingRaw = read(historyDiffLoadingAtom)
  const diffLoading = diffLoadingRaw && diffLoadingRaw.skillId === historyId ? diffLoadingRaw : null
  const pendingPageRaw = read(pendingDiffPageAtom)
  const pendingPage = pendingPageRaw && pendingPageRaw.id === historyId ? pendingPageRaw : null
  const loadingVersions = read(historyLoadingAtom) && versions.length === 0
  const baseId = read(historyDiffBaseAtom)
  const targetId = read(historyDiffTargetAtom)
  const noteVersionId = read(historyNoteVersionAtom)
  const noteDraft = read(historyNoteDraftAtom)
  const historySession =
    detail.summary.session && detail.summary.session.active ? detail.summary.session : null
  const adjacentPairs = versions
    .map((version) => historyAdjacentPair(versions, versionTotal, version.id))
    .filter((pair): pair is HistoryDiffPair => pair !== null)
  const selectedPair =
    adjacentPairs.find((pair) => pair.base === baseId && pair.target === targetId) ?? null
  const displayedPair =
    diffPage !== null
      ? historyPairForRefs(versions, versionTotal, diffPage.baseRef, diffPage.targetRef)
      : null
  const loadingPair = diffLoading
    ? historyPairForRefs(
        versions,
        versionTotal,
        diffLoading.baseRef,
        diffLoading.targetRef
      )
    : null
  const loadingPairLabel = loadingPair
    ? historyDiffPairLabel(loadingPair)
    : diffLoading
      ? '所选相邻版本'
      : ''
  const actionError = read(lastActionErrorAtom)
  const recordError =
    actionError && actionError.kind === 'record' && actionError.skillId === historyId
      ? actionError
      : null

  return (
    <Stack gap="md">
      <Row gap="xs" wrap align="center">
        <Badge tone="accent">{detail.summary.name}</Badge>
        <Badge tone="neutral">{sourceLabel(detail.summary)}</Badge>
        <Badge tone="neutral">{versionTotal} 个版本</Badge>
        <Badge tone={detail.summary.enabled ? 'success' : 'warning'}>
          {detail.summary.enabled
            ? `当前生效版本：${activeLabel}${
                activeVersionTime !== undefined ? `（${formatDateTime(activeVersionTime)}）` : ''
              }`
            : `已停用 · 当前版本：${activeLabel}${
                activeVersionTime !== undefined ? `（${formatDateTime(activeVersionTime)}）` : ''
              }`}
        </Badge>
        {relatedProposals.length > 0 ? (
          <Badge tone="warning">{relatedProposals.length} 个遗留提案</Badge>
        ) : null}
      </Row>

      {relatedProposals.length > 0 ? (
        <Callout tone="accent" icon="info" title="该技能有历史遗留待发布提案">
          <Stack gap="xs">
            <Text size="xs">
              {relatedProposals.map((proposal) => proposal.preview.title).join('；')}。旧版提案尚未写入生效目录，运行中的旧会话不受影响；请在「待发布」检查差异与风险后发布或丢弃。
            </Text>
            <Row gap="xs" wrap>
              <Button size="xs" icon="upload" variant="outline" onPress={() => set(tabAtom, 'proposals')}>
                前往待发布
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
            {historySession
              ? `当前处于修改会话中（${historySession.auto ? '自动会话' : '手工会话'}）：会话期间只更新检查点、不写入版本；完成会话或自动空闲收尾后会记录 1 个净差异版本，本页不再提供手动记录以免拆分会话。`
              : `对比当前技能目录（SKILL.md 与全部资源文件）与最新版本快照（v${versionTotal}）；未记录的目录改动（未声明的直接写盘）会显示文件级差异与 SKILL.md 行级差异，并可手动记录为新版本。`}
          </Text>
          <Text size="xs" muted>
            {`最新版本 v${versionTotal}${
              latestVersionAt !== undefined ? ` 记录时间：${formatDateTime(latestVersionAt)}` : ''
            } · 当前目录检测参考时间：${formatDateTime(state.scannedAt)}（扫描/刷新时间）`}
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
          {historySession ? (
            <Callout
              tone="warning"
              icon="warning"
              title={
                historySession.auto
                  ? '自动修改会话进行中：完成后或空闲后自动记录'
                  : '修改会话进行中：完成后记录版本'
              }
            >
              <Stack gap="xs">
                <Text size="xs">
                  {historySession.auto
                    ? `当前是写工具触发的自动会话：会话期间不写入版本，只保存检查点；最后写入后空闲 ${effectiveAutoSessionIdleMinutes()} 分钟（或下次刷新判定空闲）会自动收尾并记录 1 个净差异版本（无差异不记版本）。也可在「技能」详情手动完成/放弃，或等待自动收尾。`
                    : '当前是写者用 .skill-edit.json 声明的修改会话：会话期间不写入版本，只保存检查点；写者完成（删除标记）后刷新会自动记录 1 个净差异版本（无差异不记版本）。可在「技能」详情手动完成/放弃会话。'}
                </Text>
                <Text size="xs" muted>
                  {`作者：${historySession.author ?? '未填写'} · 说明：${historySession.note ?? '未填写'} · 开始：${
                    historySession.startedAt > 0 ? formatTime(historySession.startedAt) : '未知'
                  } · 最近更新：${historySession.updatedAt > 0 ? formatTime(historySession.updatedAt) : '未知'}`}
                </Text>
                {historySession.checkpoint ? (
                  <Text size="xs" muted>
                    {`检查点：${historySession.checkpoint.fileCount} 个文件 · 目录树 ${historySession.checkpoint.treeHash.slice(
                      0,
                      10
                    )} · ${formatTime(historySession.checkpoint.at)}`}
                  </Text>
                ) : (
                  <Text size="xs" muted>
                    检查点尚未保存（请刷新后再查看）。
                  </Text>
                )}
                {relatedProposals.length > 0 ? (
                  <Text size="xs" muted>
                    {`该技能另有 ${relatedProposals.length} 个历史遗留待发布提案，请到「待发布」检查。`}
                  </Text>
                ) : null}
              </Stack>
            </Callout>
          ) : detail.pendingChange || detail.pendingResourcesChanged ? (
            <Callout tone="warning" icon="warning" title="检测到未记录的修改">
              <Stack gap="xs">
                {pendingPage && pendingPage.pendingChange ? (
                  <>
                    <Text size="xs">
                      {pendingPage.diff
                        ? `当前 SKILL.md 与最新快照不同（+${pendingPage.diff.adds} / -${pendingPage.diff.dels} 行），共 ${detail.pendingFileCount} 个文件有差异（已加载 ${pendingPage.fileChanges.length} / ${pendingPage.fileTotal} 个文件）。`
                        : `SKILL.md 未变，但资源文件与最新快照不同（共 ${detail.pendingFileCount} 个文件变化，已加载 ${pendingPage.fileChanges.length} / ${pendingPage.fileTotal} 个文件）。`}
                    </Text>
                    {pendingPage.fileChanges.length > 0
                      ? renderFileChangesList(pendingPage.fileChanges)
                      : null}
                    {pendingPage.hasMoreFiles ? (
                      <Row gap="xs" wrap>
                        <Button
                          size="xs"
                          icon="download"
                          variant="outline"
                          onPress={() => void loadMorePendingDiff(historyId)}
                        >
                          加载更多差异文件（还剩 {pendingPage.fileTotal - pendingPage.fileChanges.length} 个）
                        </Button>
                      </Row>
                    ) : null}
                    {pendingPage.diff && !pendingPage.diff.identical ? (
                      renderSkillDiffCard(pendingPage.diff, {
                        label: '修改',
                        tone: 'warning',
                        metaText: `当前磁盘内容 vs 最新快照 v${versionTotal}${
                          latestVersionAt !== undefined
                            ? `（${formatDateTime(latestVersionAt)}）`
                            : ''
                        } · 检测于 ${formatDateTime(state.scannedAt)}`
                      })
                    ) : null}
                  </>
                ) : (
                  <Row gap="xs" align="center">
                    <Spinner label="加载未记录差异" />
                    <Text muted size="xs">
                      正在按需加载未记录的文件差异…
                    </Text>
                  </Row>
                )}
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
                    disabled={isActionLocked()}
                    onPress={() =>
                      set(confirmAtom, {
                        kind: 'record',
                        skillId: historyId,
                        note: read(pendingNoteAtom),
                        label: `记录「${detail.summary.name}」当前目录树为新版本`
                      })
                    }
                  >
                    记录为新版本
                  </Button>
                </Row>
                {recordError ? (
                  <Callout tone="danger" icon="error" title="记录未完成">
                    <Text size="xs">{recordError.message}</Text>
                  </Callout>
                ) : null}
              </Stack>
            </Callout>
          ) : (
            <Text size="xs" tone="success">
              磁盘当前目录内容与最新快照一致。
            </Text>
          )}
        </Stack>
      </Box>

      <Box border radius="sm" padding="sm">
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text weight="semibold" size="sm">
              相邻版本对比
            </Text>
            <Text muted size="xs">
              进入本页或点击版本会自动显示 vN 与 vN-1 的差异；v1 对比空基线。版本列表已加载 {versions.length} /{' '}
              {versionTotal} 个。
            </Text>
          </Row>
          {selectedPair || displayedPair ? (
            <Text size="xs" muted>
              {`对比版本时间：${historyDiffPairDateTimeLabel(
                selectedPair ?? displayedPair!
              )}${
                diffPage && displayedPair && selectedPair && displayedPair.target !== selectedPair.target
                  ? ` · 当前显示：${historyDiffPairDateTimeLabel(displayedPair)}`
                  : ''
              }`}
            </Text>
          ) : null}
          {adjacentPairs.length > 0 ? (
            <Row gap="xs" wrap>
              {adjacentPairs.map((pair) => {
                const selected = selectedPair !== null && selectedPair.target === pair.target
                return (
                  <Button
                    key={`pair-${pair.target}`}
                    size="xs"
                    icon="branch"
                    variant={selected ? 'solid' : 'outline'}
                    tone={selected ? 'accent' : 'neutral'}
                    tooltip={historyDiffPairDateTimeLabel(pair)}
                    onPress={() => void compareHistoryPair(historyId, pair)}
                  >
                    {historyDiffPairLabel(pair)}
                  </Button>
                )
              })}
            </Row>
          ) : null}
          {versions.length > 0 && versions.length < versionTotal ? (
            <Text muted size="xs">
              最早已加载版本之前还有 {versionTotal - versions.length} 个版本；加载更多版本后可对比更早的相邻版本对。
            </Text>
          ) : null}
          {/* Fixed-height status slot: loading text never changes the compare box height. */}
          <Box direction="row" gap="xs" align="center" minHeight={24}>
            {diffLoading ? (
              <>
                <Spinner
                  label={diffLoading.append ? '加载更多差异' : '计算相邻版本差异'}
                />
                <Text muted size="xs" truncate>
                  {diffLoading.append
                    ? '正在加载更多差异文件（当前内容保持不变）…'
                    : `正在计算 ${loadingPairLabel} 的差异…${diffPage ? '（先保留上一份差异，加载完成后原地替换）' : ''}`}
                </Text>
              </>
            ) : (
              <Text muted size="xs" truncate>
                {displayedPair ? `当前显示：${historyDiffPairLabel(displayedPair)}` : ' '}
              </Text>
            )}
          </Box>
          {diffPage ? (
            <Stack gap="sm">
              {renderDiffResult(diffPage.response, displayedPair)}
              {diffPage.response.hasMoreFiles ? (
                <Row gap="xs" wrap>
                  <Button
                    size="xs"
                    icon="download"
                    variant="outline"
                    disabled={diffPage.loadingMore}
                    onPress={() => void runDiff(historyId, true)}
                  >
                    {diffPage.loadingMore
                      ? '加载中…'
                      : `加载更多差异文件（已加载 ${diffPage.response.fileChanges.length} / ${diffPage.response.fileTotal} 个）`}
                  </Button>
                </Row>
              ) : null}
            </Stack>
          ) : diffLoading ? (
            <Row gap="xs" align="center">
              <Spinner label="计算相邻版本差异" />
              <Text muted size="xs">
                {loadingPair
                  ? `正在自动计算 ${historyDiffPairLabel(loadingPair)} 的差异…`
                  : '正在自动计算最新相邻版本的差异…'}
              </Text>
            </Row>
          ) : versions.length === 0 && !loadingVersions ? (
            <Text muted size="xs">
              该技能还没有任何版本，暂无可对比的相邻版本。
            </Text>
          ) : (
            <Row gap="xs" align="center">
              <Text muted size="xs">
                {selectedPair
                  ? `等待计算 ${historyDiffPairLabel(selectedPair)} 的差异…`
                  : '等待最新相邻版本的差异…'}
              </Text>
            </Row>
          )}
        </Stack>
      </Box>

      <Stack gap="xs">
        <Text weight="semibold" size="sm">
          版本时间线（最新在前，已加载 {versions.length} / {versionTotal} 个）
        </Text>
        {loadingVersions ? (
          <Row gap="xs" align="center">
            <Spinner label="读取版本列表" />
            <Text muted size="xs">
              正在加载版本列表…
            </Text>
          </Row>
        ) : null}
        {versions.map((version, index) => {
          const label = `v${versionTotal - index}`
          const isLatest = index === 0
          const editingNote = noteVersionId === version.id
          const matchesCurrent = version.treeHash === detail.summary.treeHash
          const pair = historyAdjacentPair(versions, versionTotal, version.id)
          const isCompared =
            pair !== null && pair.base === baseId && pair.target === targetId
          return (
            <Box
              key={`ver-${version.id}`}
              border={isCompared ? 'accent' : true}
              radius="sm"
              padding="sm"
            >
              <Stack gap="xs">
                <Row justify="between" align="center" gap="xs" wrap>
                  <Row gap="xs" align="center" wrap>
                    <Badge tone={isLatest ? 'accent' : 'neutral'}>{label}</Badge>
                    <Badge tone={originTone(version.origin)}>
                      {versionOriginText(version.origin)}
                    </Badge>
                    {version.origin === 'session' && version.note.startsWith('自动会话') ? (
                      <Badge tone="warning">自动会话</Badge>
                    ) : null}
                    {isLatest ? <Badge tone="success">最新</Badge> : null}
                    {version.id === activeVersionId ? (
                      <Badge tone="success">当前生效</Badge>
                    ) : null}
                    {isCompared ? <Badge tone="accent">当前对比</Badge> : null}
                    <Text size="xs" muted>
                      {`改动时间：${formatDateTime(version.at)}`}
                    </Text>
                    <RelativeTime at={version.at} format="long" muted />
                  </Row>
                  <Text size="xs" muted>
                    {version.hash.slice(0, 10)} · {version.fileCount} 个文件
                  </Text>
                </Row>
                <Text size="sm" weight="medium">
                  {version.note || '（无变更说明）'}
                </Text>
                <Text size="xs" muted>
                  记录时间：{formatDateTime(version.at, true)} · SKILL.md {version.size} 字节 · 目录树{' '}
                  {version.treeHash.slice(0, 10)}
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
                        disabled={isActionLocked()}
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
                    {pair ? (
                      <Button
                        size="xs"
                        icon="branch"
                        variant={isCompared ? 'solid' : 'outline'}
                        tone={isCompared ? 'accent' : 'neutral'}
                        onPress={() => void compareHistoryPair(historyId, pair)}
                      >
                        {`对比 ${historyDiffPairLabel(pair)}`}
                      </Button>
                    ) : (
                      <Button
                        size="xs"
                        icon="branch"
                        variant="outline"
                        disabled
                        tooltip="需要先加载更多版本才能找到上一版本"
                      >
                        需加载更多版本后对比
                      </Button>
                    )}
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
                      disabled={matchesCurrent || isActionLocked()}
                      onPress={() =>
                        void prepareDirectOperationAction(
                          { kind: 'rollback', skillId: historyId, versionId: version.id },
                          { label: `回退到 ${label}（整目录还原）` }
                        )
                      }
                    >
                      回退到此版本（确认后执行）
                    </Button>
                  </Row>
                )}
              </Stack>
            </Box>
          )
        })}
        {versionsPage && versionsPage.hasMore ? (
          <Row gap="xs" wrap>
            <Button
              size="xs"
              icon="download"
              variant="outline"
              disabled={versionsPage.loadingMore}
              onPress={() => void loadMoreVersions(historyId)}
            >
              {versionsPage.loadingMore
                ? '加载中…'
                : `加载更多版本（还剩 ${versionTotal - versions.length} 个）`}
            </Button>
          </Row>
        ) : null}
      </Stack>
    </Stack>
  )
}

function renderDiffResult(
  response: DiffResponse,
  pair: HistoryDiffPair | null = null
): OrcaNode {
  const stats = response.fileStats
  const overallIdentical = response.fileTotal === 0 && response.diff.identical
  const fromEmptyBaseline = response.fromLabel.includes('空基线')
  return (
    <Stack gap="xs">
      {pair ? (
        <Text size="xs" muted>
          {`改动时间：${historyDiffPairDateTimeLabel(pair)}`}
        </Text>
      ) : null}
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
            {!response.diff.identical ? (
              <>
                <Badge tone="success">SKILL.md +{response.diff.adds}</Badge>
                <Badge tone="danger">SKILL.md -{response.diff.dels}</Badge>
              </>
            ) : null}
          </>
        )}
      </Row>
      {overallIdentical ? (
        <Text muted size="xs">
          两个对象的技能目录内容完全相同（SKILL.md 与全部资源文件），没有新增、删除或修改的文件。
        </Text>
      ) : (
        <>
          {!response.diff.identical ? (
            renderSkillDiffCard(response.diff, {
              label: fromEmptyBaseline ? '新增' : '修改',
              tone: fromEmptyBaseline ? 'success' : 'warning'
            })
          ) : null}
          {response.fileTotal > 0 ? (
            <Stack gap="xs">
              <Text weight="semibold" size="xs">
                文件级差异（已加载 {response.fileChanges.length} / {response.fileTotal} 个文件）
              </Text>
              {response.fileChanges.length > 0 ? renderFileChangesList(response.fileChanges) : null}
            </Stack>
          ) : null}
        </>
      )}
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
    label: `${skill.name}（${sourceLabel(skill)}${skill.enabled ? '' : '，已停用'}）`
  }))
  const botOptions = state.bots.map((bot) => ({ value: bot.id, label: `${bot.name}（${bot.id}）` }))
  const source = state.skills.find((skill) => skill.id === sourceId)
  const targetBot = state.bots.find((bot) => bot.id === targetBotId)

  return (
    <Stack gap="md">
      <Callout tone="accent" icon="info" title="共享判定规则">
        <Text size="xs">
          同名技能（frontmatter name 或目录名相同）出现在不同 bot 或全局目录时列为一组。「内容一致」表示各组 SKILL.md 哈希相同，否则为「内容漂移」。软链接会标注指向；指向同一真实目录的成员会标明同路径。共享操作点击后会弹出确认窗口（含文件级预览与风险检查），确认后直接写入目标 bot 的生效目录并记录来源/版本；取消不做任何改动，仅对新会话生效。
        </Text>
      </Callout>

      {state.sharing.length === 0 ? (
        <EmptyState
          title="未发现跨 bot 的同名共享技能"
          description="可以在下方选择共享方式（软链接或复制）；确认执行后这里会显示一致 / 漂移关系。"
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
        description="点击共享后弹出确认窗口（含预览与风险检查），确认即复制或软链接到目标 bot 的 skills 目录并记录来源/版本；取消不做任何改动（仅对新会话生效）。目标已存在同名技能时会拒绝，不会覆盖。"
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
                  '复制技能目录全部文件到目标 bot，并在插件中记录来源、时间与来源哈希；之后副本被修改会在共享分组中显示为「内容漂移」。'
              }
            ]}
            onChange={(value) => set(shareModeAtom, value === 'copy' ? 'copy' : 'symlink')}
          />
          <Row gap="xs" wrap align="center">
            <Button
              size="sm"
              icon="link"
              variant="outline"
              disabled={!source || !targetBot || isActionLocked()}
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
                void prepareDirectOperationAction(
                  {
                    kind: 'share',
                    sourceId: pickedSource.id,
                    targetBotId: pickedBot.id,
                    mode: currentMode
                  },
                  { label: '共享技能' }
                )
              }}
            >
              共享技能（确认后执行）
            </Button>
            <Text muted size="xs">
              点击后弹出确认窗口（含文件级预览与风险检查），确认即直接写入目标 bot；取消不做任何改动。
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
                {!member.enabled ? <Badge tone="warning">已停用</Badge> : null}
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
  const relations =
    filter === 'all' ? state.relations : state.relations.filter((r) => r.type === filter)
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
      label: `${nodeShortName(skill)}${skill.enabled ? '' : '（已停用）'} · ${degree.size} 条关系`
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
        (relation) =>
          relation.type === type && (relation.a === selectedId || relation.b === selectedId)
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
          label: `${nodeShortName(
            selectedSkill ?? { name: nameOf(selectedId), source: 'global' }
          )}（当前节点）`,
          description: `${selectedSkill ? sourceLabel(selectedSkill) : ''} · ${selectedRelationList.length} 条关系 · 点击分支中的节点可切换并高亮其邻居`,
          icon: 'star' as IconName,
          children: groupItems
        }
      ]
    : []
  const expandedState = read(graphExpandedAtom)
  const defaultExpanded = [rootKey, ...groupItems.map((item) => item.key)].filter(
    (key) => key !== ''
  )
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
              bot 共现，名=同名共享。列号对应：
              {matrixNodes.map((skill, index) => `#${index + 1} ${skill.name}`).join('；')}。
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
                    const symbols = cellRelations
                      .map((relation) => RELATION_META[relation.type].symbol)
                      .join('')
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
                  if (
                    skillVisibleInState(
                      state,
                      selectedSkill.id,
                      read(skillFilterAtom),
                      read(skillSearchAtom)
                    )
                  ) {
                    selectSkill(selectedSkill.id)
                  } else {
                    clearSkillSelection()
                  }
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
              {!selectedSkill.enabled ? <Badge tone="warning">已停用</Badge> : null}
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
