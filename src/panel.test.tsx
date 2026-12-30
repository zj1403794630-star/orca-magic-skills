// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { validateAutoPolicyMinutes } from './core/limits'
import type {
  CheckpointPage,
  CreateProposalInput,
  DiffResponse,
  DiffResult,
  FileChange,
  FileContentChunk,
  ImportInspection,
  ImportSourceKind,
  MigrationStatus,
  OperationExecuteResult,
  PendingDiffPage,
  ProposalKind,
  ProposalListItem,
  ProposalPreviewPage,
  ProposalPreviewSummary,
  RefreshResult,
  Relation,
  ResourcePage,
  SharingGroup,
  SkillDetail,
  SkillResource,
  SkillSummary,
  TrashEntry,
  VersionPage,
  VersionSummary
} from './types'
import { EMPTY_DIFF_REF } from './types'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

type SnapshotNode = {
  type: string
  key?: string
  props?: Record<string, unknown>
  children?: (SnapshotNode | string)[]
}

function snapshotNodes(root: unknown): SnapshotNode[] {
  if (root === null || typeof root !== 'object' || Array.isArray(root)) return []
  const node = root as SnapshotNode
  const out: SnapshotNode[] = [node]
  for (const child of node.children ?? []) {
    if (typeof child === 'object' && child !== null) out.push(...snapshotNodes(child))
  }
  return out
}

function snapshotText(node: SnapshotNode): string {
  return (node.children ?? [])
    .map((child) => (typeof child === 'string' ? child : snapshotText(child)))
    .join('')
}

function snapshotChildren(node: SnapshotNode | undefined): SnapshotNode[] {
  if (!node) return []
  return (node.children ?? []).filter(
    (child): child is SnapshotNode => typeof child === 'object' && child !== null
  )
}

async function flushUi(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function localMinute(ms: number): string {
  const d = new Date(ms)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}`
}

function localSecond(ms: number): string {
  const d = new Date(ms)
  return `${localMinute(ms)}:${String(d.getSeconds()).padStart(2, '0')}`
}

function version(
  id: string,
  hash: string,
  origin: VersionSummary['origin'],
  note: string,
  at: number,
  treeHash: string
): VersionSummary {
  return { id, at, hash, treeHash, size: 120, origin, note, fileCount: 2 }
}

function summary(overrides: Partial<SkillSummary> & { id: string; name: string }): SkillSummary {
  const id = overrides.id
  return {
    dirName: overrides.name,
    description: '',
    source: 'global',
    dirPath: `C:/fake/skills/${id}`,
    filePath: `C:/fake/skills/${id}/SKILL.md`,
    realDirPath: `C:/fake/skills/${id}`,
    isSymlink: false,
    fileIsSymlink: false,
    enabled: true,
    hash: `hash-${id}`,
    treeHash: `tree-${id}`,
    size: 120,
    mtimeMs: 1_700_000_000_000,
    resourceCount: 0,
    versionCount: 1,
    changedSinceSnapshot: false,
    pendingProposalCount: 0,
    ...overrides
  }
}

const EDIT_DIFF: DiffResult = {
  identical: false,
  adds: 1,
  dels: 0,
  unified: '@@ -1,3 +1,4 @@\n # demo\n+草稿新增\n',
  truncated: false
}

const PENDING_DIFF: DiffResult = {
  identical: false,
  adds: 1,
  dels: 0,
  unified: '@@ -1,3 +1,4 @@\n # thcli-overview\n \n 请先阅读 thcli-shared 的公共协议。\n+外部新增的一行\n',
  truncated: false
}

const VALID_EDIT = `---
name: thcli-overview
description: 总览与导航（修订）
---

# thcli-overview

请先阅读 thcli-shared 的公共协议。
新增内容。
`

const ZERO_STATS = { added: 0, modified: 0, removed: 0 }

type StoredProposal = {
  id: string
  createdAt: number
  note: string
  input: CreateProposalInput
  preview: {
    summary: ProposalPreviewSummary
    fileChanges: FileChange[]
    skillDiff: DiffResult | null
    contentPreview?: string
  }
}

function createBackend() {
  const calls: { name: string; input: unknown }[] = []
  const historyDiffControl = {
    hold: false,
    waiters: [] as (() => void)[]
  }
  const releaseHistoryDiff = (): void => {
    historyDiffControl.hold = false
    for (const resolve of historyDiffControl.waiters.splice(0)) resolve()
  }
  const actionControl = {
    hold: false,
    waiters: [] as (() => void)[]
  }
  const releaseActions = (): void => {
    actionControl.hold = false
    for (const resolve of actionControl.waiters.splice(0)) resolve()
  }
  const autoPolicyControl = {
    autoSessionIdleMinutes: null as number | null,
    autoWriteDebounceMinutes: null as number | null,
    envIdle: false,
    envDebounce: false
  }
  const autoPolicyDefaults = { autoSessionIdleMinutes: 15, autoWriteDebounceMinutes: 5 }
  const buildAutoPolicy = () => {
    const idleSource = autoPolicyControl.envIdle
      ? 'env'
      : autoPolicyControl.autoSessionIdleMinutes !== null
        ? 'config'
        : 'default'
    const debounceSource = autoPolicyControl.envDebounce
      ? 'env'
      : autoPolicyControl.autoWriteDebounceMinutes !== null
        ? 'config'
        : 'default'
    const idleEffective = autoPolicyControl.envIdle
      ? 30
      : (autoPolicyControl.autoSessionIdleMinutes ?? autoPolicyDefaults.autoSessionIdleMinutes)
    const debounceEffective = autoPolicyControl.envDebounce
      ? 10
      : (autoPolicyControl.autoWriteDebounceMinutes ?? autoPolicyDefaults.autoWriteDebounceMinutes)
    return {
      defaults: { ...autoPolicyDefaults },
      configured: {
        autoSessionIdleMinutes: autoPolicyControl.autoSessionIdleMinutes,
        autoWriteDebounceMinutes: autoPolicyControl.autoWriteDebounceMinutes
      },
      effective: {
        autoSessionIdleMinutes: idleEffective,
        autoWriteDebounceMinutes: debounceEffective
      },
      envOverrides: {
        autoSessionIdle: autoPolicyControl.envIdle,
        autoWriteDebounce: autoPolicyControl.envDebounce
      },
      effectiveSource: {
        autoSessionIdle: idleSource as 'env' | 'config' | 'default',
        autoWriteDebounce: debounceSource as 'env' | 'config' | 'default'
      }
    }
  }
  const migrationStatus: MigrationStatus = {
    needsMigration: false,
    currentGlobalDir: 'C:/fake/skills',
    currentStorageHasData: false,
    scriptHint:
      '在插件源码目录运行（可加 --dry-run 先预览）：node scripts/migrate-legacy.mjs'
  }
  const bots = [
    { id: 'bot-1', name: '开发主管', skillsDir: 'C:/fake/bots/bot-1/skills', hasSkillsDir: true },
    { id: 'bot-2', name: '调研员', skillsDir: 'C:/fake/bots/bot-2/skills', hasSkillsDir: false }
  ]
  const overviewV2 = version(
    'v2-bbbb',
    'hash-overview-v2',
    'edit',
    '补充说明',
    1_700_000_100_000,
    'tree-global/thcli-overview'
  )
  const overviewV1 = version(
    'v1-aaaa',
    'hash-overview-v1',
    'baseline',
    '首次扫描：基线快照',
    1_700_000_000_000,
    'tree-overview-v1'
  )
  const skillList: SkillSummary[] = [
    summary({
      id: 'global/thcli-overview',
      name: 'thcli-overview',
      description: '总览与导航',
      hash: 'hash-overview-v2',
      versionCount: 2,
      latestVersionId: 'v2-bbbb',
      latestVersionAt: 1_700_000_100_000,
      activeVersionId: 'v2-bbbb',
      activeVersionNumber: 2,
      resourceCount: 1,
      mtimeMs: 1_700_000_100_000
    }),
    summary({
      id: 'global/thcli-shared',
      name: 'thcli-shared',
      description: '公共执行协议',
      resourceCount: 1,
      activeVersionId: 'v1-shared',
      activeVersionNumber: 1,
      mtimeMs: 1_700_000_050_000
    }),
    summary({
      id: 'bot/bot-1/local-a',
      name: 'local-a',
      dirName: 'local-a',
      description: '本地技能 A',
      source: 'bot',
      botId: 'bot-1',
      botName: '开发主管',
      dirPath: 'C:/fake/bots/bot-1/skills/local-a',
      filePath: 'C:/fake/bots/bot-1/skills/local-a/SKILL.md',
      realDirPath: 'C:/fake/bots/bot-1/skills/local-a',
      hash: 'hash-local-a',
      resourceCount: 1,
      activeVersionId: 'v1-local-a',
      activeVersionNumber: 1
    }),
    summary({
      id: 'bot/bot-1/local-b',
      name: 'local-b',
      dirName: 'local-b',
      description: '本地技能 B',
      source: 'bot',
      botId: 'bot-1',
      botName: '开发主管',
      dirPath: 'C:/fake/bots/bot-1/skills/local-b',
      filePath: 'C:/fake/bots/bot-1/skills/local-b/SKILL.md',
      realDirPath: 'C:/fake/bots/bot-1/skills/local-b',
      hash: 'hash-local-b',
      activeVersionId: 'v1-local-b',
      activeVersionNumber: 1
    }),
    summary({
      id: 'bot/bot-1/thcli-overview',
      name: 'thcli-overview',
      dirName: 'thcli-overview',
      description: '开发主管的副本',
      source: 'bot',
      botId: 'bot-1',
      botName: '开发主管',
      dirPath: 'C:/fake/bots/bot-1/skills/thcli-overview',
      filePath: 'C:/fake/bots/bot-1/skills/thcli-overview/SKILL.md',
      realDirPath: 'C:/fake/bots/bot-1/skills/thcli-overview',
      hash: 'hash-overview-drift',
      activeVersionId: 'v1-drift',
      activeVersionNumber: 1
    }),
    summary({
      id: 'global/old-skill',
      name: 'old-skill',
      description: '已移动到禁用目录的技能',
      enabled: false,
      disabledLocation: 'disabled-dir',
      dirPath: 'C:/fake/skills-disabled/old-skill',
      filePath: 'C:/fake/skills-disabled/old-skill/SKILL.md',
      realDirPath: 'C:/fake/skills-disabled/old-skill',
      hash: 'hash-old-skill',
      treeHash: 'tree-old-skill',
      activeVersionId: 'v1-old-skill',
      activeVersionNumber: 1
    }),
    summary({
      id: 'bot/bot-1/legacy-skill',
      name: 'legacy-skill',
      description: '旧停用机制的技能',
      source: 'bot',
      botId: 'bot-1',
      botName: '开发主管',
      enabled: false,
      disabledLocation: 'legacy-file',
      dirPath: 'C:/fake/bots/bot-1/skills/legacy-skill',
      filePath: 'C:/fake/bots/bot-1/skills/legacy-skill/SKILL.md.disabled',
      realDirPath: 'C:/fake/bots/bot-1/skills/legacy-skill',
      hash: 'hash-legacy',
      treeHash: 'tree-legacy',
      activeVersionId: 'v1-legacy',
      activeVersionNumber: 1
    })
  ]

  const contents: Record<string, string> = {}
  const resources: Record<string, SkillResource[]> = {}
  for (const skill of skillList) {
    contents[skill.id] =
      skill.id === 'global/thcli-overview'
        ? '---\nname: thcli-overview\ndescription: 总览与导航\n---\n\n# thcli-overview\n\n请先阅读 thcli-shared 的公共协议。\n'
        : `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n# ${skill.name}\n\n${skill.description}\n`
    resources[skill.id] =
      skill.resourceCount > 0
        ? [{ path: 'scripts/common.sh', size: 20, hash: 'sha-common-resource', encoding: 'utf8' }]
        : []
  }

  const versionsById: Record<string, VersionSummary[]> = {}
  for (const skill of skillList) {
    if (skill.id === 'global/thcli-overview') {
      versionsById[skill.id] = [overviewV2, overviewV1]
    } else {
      versionsById[skill.id] = [
        version(
          `v1-${skill.name}`,
          skill.hash,
          'baseline',
          '首次扫描：基线快照',
          1_700_000_000_000,
          skill.treeHash
        )
      ]
    }
  }

  const pendings: Record<
    string,
    { diff: DiffResult | null; fileChanges: FileChange[]; pendingResourcesChanged: boolean }
  > = {
    'global/thcli-overview': {
      diff: PENDING_DIFF,
      fileChanges: [
        {
          path: 'SKILL.md',
          type: 'modified',
          oldHash: 'hash-overview-v2',
          newHash: 'hash-overview-pending',
          oldSize: 120,
          newSize: 140,
          diffOmitted: true
        }
      ],
      pendingResourcesChanged: false
    }
  }

  const relations: Relation[] = [
    {
      a: 'global/thcli-overview',
      b: 'global/thcli-shared',
      type: 'mention',
      mentions: [
        {
          from: 'global/thcli-overview',
          to: 'global/thcli-shared',
          token: 'thcli-shared',
          lines: [{ line: 3, text: '请先阅读 thcli-shared 的公共协议。' }]
        }
      ]
    },
    {
      a: 'bot/bot-1/local-a',
      b: 'global/thcli-shared',
      type: 'shared-resource',
      matches: [
        { hash: 'sha-common-resource', size: 20, aPath: 'scripts/common.sh', bPath: 'scripts/common.sh' }
      ]
    },
    {
      a: 'bot/bot-1/local-a',
      b: 'bot/bot-1/local-b',
      type: 'co-located',
      bots: [{ botId: 'bot-1', botName: '开发主管' }]
    },
    {
      a: 'bot/bot-1/thcli-overview',
      b: 'global/thcli-overview',
      type: 'shared-name',
      name: 'thcli-overview',
      identical: false,
      symlink: false,
      aHash: 'hash-overview-drift',
      bHash: 'hash-overview-v2'
    }
  ]

  const sharing: SharingGroup[] = [
    {
      name: 'thcli-overview',
      normalizedName: 'thcli-overview',
      status: 'drifted',
      hasGlobal: true,
      hasSymlink: false,
      botCount: 1,
      members: [
        {
          skillId: 'global/thcli-overview',
          name: 'thcli-overview',
          source: 'global',
          dirPath: 'C:/fake/skills/global/thcli-overview',
          realDirPath: 'C:/fake/skills/global/thcli-overview',
          isSymlink: false,
          enabled: true,
          hash: 'hash-overview-v2',
          mtimeMs: 1_700_000_100_000
        },
        {
          skillId: 'bot/bot-1/thcli-overview',
          name: 'thcli-overview',
          source: 'bot',
          botId: 'bot-1',
          botName: '开发主管',
          dirPath: 'C:/fake/bots/bot-1/skills/thcli-overview',
          realDirPath: 'C:/fake/bots/bot-1/skills/thcli-overview',
          isSymlink: false,
          enabled: true,
          hash: 'hash-overview-drift',
          mtimeMs: 1_700_000_000_000
        }
      ]
    }
  ]

  const trash: TrashEntry[] = []
  const proposalStore: StoredProposal[] = []
  let proposalCounter = 0
  let trashCounter = 0
  const pickResults = { folder: '', zip: '' }
  const pickErrors: { folder?: unknown; zip?: unknown } = {}

  const detectImportKind = (
    sourcePath: string,
    sourceKind?: ImportSourceKind | 'auto'
  ): ImportSourceKind =>
    sourceKind === 'dir' || sourceKind === 'zip'
      ? sourceKind
      : sourcePath.toLowerCase().endsWith('.zip')
        ? 'zip'
        : 'dir'
  const skillName = (id: string) => skillList.find((skill) => skill.id === id)?.name ?? id

  const proposalTargetId = (input: CreateProposalInput): string | null => {
    if (input.kind === 'share') return input.sourceId
    if (input.kind === 'create' || input.kind === 'import' || input.kind === 'restore') return null
    return input.skillId
  }

  function previewFor(input: CreateProposalInput): StoredProposal['preview'] {
    if (input.kind === 'edit') {
      const blocking = !input.content.includes('name:')
      return {
        summary: {
          title: `编辑技能：${skillName(input.skillId)}（SKILL.md）`,
          description: '修改 SKILL.md；确认后自动快照当前整目录并写入生效目录，仅对新会话生效。',
          details: ['目标文件：C:/fake/SKILL.md'],
          issues: blocking
            ? [{ level: 'error' as const, code: 'frontmatter-missing', message: '缺少有效的 YAML frontmatter。' }]
            : [],
          blocking,
          stale: false,
          valid: !blocking,
          fileStats: { added: 0, modified: 1, removed: 0 },
          hasFileChanges: true,
          hasContentPreview: false
        },
        fileChanges: [
          {
            path: 'SKILL.md',
            type: 'modified',
            oldHash: input.baseHash,
            newHash: 'hash-draft',
            oldSize: 120,
            newSize: input.content.length,
            diffOmitted: true
          }
        ],
        skillDiff: EDIT_DIFF
      }
    }
    if (input.kind === 'create') {
      const content =
        input.content ??
        `---\nname: ${input.name ?? input.dirName}\ndescription: ${input.description ?? ''}\n---\n\n# ${input.name ?? input.dirName}\n`
      const blocking = !content.includes('name:')
      return {
        summary: {
          title: `新建技能：${input.name ?? input.dirName}（全局技能目录）`,
          description: '创建新的技能目录与 SKILL.md 并记录初始版本；新建即生效，仅对新会话生效。',
          details: [`目标目录：C:/fake/skills/${input.dirName}`],
          issues: blocking
            ? [{ level: 'error', code: 'frontmatter-missing', message: '缺少有效的 YAML frontmatter。' }]
            : [],
          blocking,
          stale: false,
          valid: !blocking,
          fileStats: { added: 1, modified: 0, removed: 0 },
          hasFileChanges: true,
          hasContentPreview: true
        },
        fileChanges: [{ path: 'SKILL.md', type: 'added', newHash: 'hash-new', newSize: content.length }],
        skillDiff: null,
        contentPreview: content
      }
    }
    if (input.kind === 'import') {
      const importedName = input.sourcePath.includes('existing') ? 'existing-skill' : 'demo-skill'
      const botLabel = input.botId === 'bot-1' ? '开发主管' : '调研员'
      const where = input.scope === 'global' ? '全局技能目录' : `bot「${botLabel}」`
      const conflict = input.sourcePath.includes('existing')
      const sourceKind = detectImportKind(input.sourcePath, input.sourceKind)
      const fileChanges: FileChange[] = [
        { path: 'SKILL.md', type: 'added', newHash: 'hash-import-skill', newSize: 120 },
        { path: 'scripts/run.sh', type: 'added', newHash: 'hash-import-script', newSize: 32 }
      ]
      return {
        summary: {
          title: `导入技能：${importedName}（${where}）`,
          description:
            '从压缩包导入整个技能目录（含脚本、参考与二进制资源）；提案生成时已快照来源内容，发布后记录 import 版本，仅对新会话生效。',
          details: [
            `来源：${sourceKind === 'zip' ? 'ZIP 压缩包' : '本地目录'}：${input.sourcePath}`,
            `目标目录：C:/fake/bots/${input.botId ?? ''}/skills/${importedName}`,
            '文件：2 个（152 字节；资源 1 个，二进制 0 个）'
          ],
          issues: conflict
            ? [
                {
                  level: 'error' as const,
                  code: 'import-test-conflict',
                  message: '目标位置已存在同名技能，已拒绝导入（不会覆盖）。'
                }
              ]
            : [],
          blocking: conflict,
          stale: conflict,
          ...(conflict
            ? { staleReason: '目标位置已存在同名技能「existing-skill」，已拒绝导入（不会覆盖）。' }
            : {}),
          valid: !conflict,
          fileStats: { added: 2, modified: 0, removed: 0 },
          hasFileChanges: true,
          hasContentPreview: true
        },
        fileChanges,
        skillDiff: null,
        contentPreview: `---\nname: ${importedName}\ndescription: 来自压缩包的技能\n---\n\n# ${importedName}\n`
      }
    }
    if (input.kind === 'share') {
      const modeLabel = input.mode === 'symlink' ? '软链接' : '复制'
      const files: FileChange[] =
        input.mode === 'copy'
          ? [{ path: 'SKILL.md', type: 'added', newHash: 'hash-import', newSize: 120 }]
          : []
      return {
        summary: {
          title: `共享技能：${skillName(input.sourceId)} → bot「${input.targetBotId}」（${modeLabel}）`,
          description: '共享会写入目标 bot 的生效目录（仅对新会话生效），并记录来源与导入版本。',
          details: [input.mode === 'symlink' ? '创建目录软链接' : '复制文件到目标 bot'],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: input.mode === 'copy' ? { added: 1, modified: 0, removed: 0 } : ZERO_STATS,
          hasFileChanges: files.length > 0,
          hasContentPreview: false
        },
        fileChanges: files,
        skillDiff: null
      }
    }
    if (input.kind === 'disable') {
      return {
        summary: {
          title: `停用技能：${skillName(input.skillId)}（移动到禁用目录）`,
          description: '把整个技能目录移动到独立的禁用目录（不被扫描加载）；发布前自动快照当前整目录。',
          details: ['禁用目录：C:/fake/skills-disabled/' + skillName(input.skillId)],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: ZERO_STATS,
          hasFileChanges: false,
          hasContentPreview: false
        },
        fileChanges: [],
        skillDiff: null
      }
    }
    if (input.kind === 'enable') {
      return {
        summary: {
          title: `启用技能：${skillName(input.skillId)}（移回生效目录）`,
          description: '把整个技能目录从禁用目录移回生效目录并记录启用版本（仅对新会话生效）。',
          details: ['生效目录：C:/fake/skills/' + skillName(input.skillId)],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: ZERO_STATS,
          hasFileChanges: false,
          hasContentPreview: false
        },
        fileChanges: [],
        skillDiff: null
      }
    }
    if (input.kind === 'delete') {
      return {
        summary: {
          title: `删除技能：${skillName(input.skillId)}（移入回收站）`,
          description: '不硬删除：把整个技能目录移动到回收站（.trash）并保留版本历史。',
          details: ['回收站目录：C:/fake/skills/.trash'],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: ZERO_STATS,
          hasFileChanges: false,
          hasContentPreview: false
        },
        fileChanges: [],
        skillDiff: null
      }
    }
    if (input.kind === 'session-commit') {
      return {
        summary: {
          title: `完成修改会话：${skillName(input.skillId)}（删除标记并记录 1 个版本）`,
          description: '删除 .skill-edit.json 标记，仅把最终净差异记录为 1 个版本（origin=session），并清理检查点与会话状态。',
          details: ['会话：作者：bot；说明：重写脚本', '净差异：1 个文件'],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: { added: 0, modified: 1, removed: 0 },
          hasFileChanges: true,
          hasContentPreview: false
        },
        fileChanges: [
          {
            path: 'scripts/common.sh',
            type: 'modified',
            oldHash: 'sha-old',
            newHash: 'sha-new',
            oldSize: 20,
            newSize: 22
          }
        ],
        skillDiff: null
      }
    }
    if (input.kind === 'session-abandon') {
      return {
        summary: {
          title: `放弃修改会话：${skillName(input.skillId)}（删除标记并还原）`,
          description: '删除 .skill-edit.json 标记，并把整个技能目录还原到最新版本（不新增版本）。',
          details: ['恢复到最新版本：v1'],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: { added: 0, modified: 1, removed: 0 },
          hasFileChanges: true,
          hasContentPreview: false
        },
        fileChanges: [
          {
            path: 'scripts/common.sh',
            type: 'modified',
            oldHash: 'sha-old',
            newHash: 'sha-new',
            oldSize: 20,
            newSize: 22
          }
        ],
        skillDiff: null
      }
    }
    if (input.kind === 'checkpoint-restore') {
      return {
        summary: {
          title: `恢复检查点：${skillName(input.skillId)}（会话进行中）`,
          description: '把整个技能目录恢复到进行中会话的检查点内容（不记录版本，会话继续进行）。',
          details: ['检查点：2 个文件'],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: { added: 0, modified: 1, removed: 0 },
          hasFileChanges: true,
          hasContentPreview: false
        },
        fileChanges: [
          {
            path: 'scripts/common.sh',
            type: 'modified',
            oldHash: 'sha-old',
            newHash: 'sha-new',
            oldSize: 20,
            newSize: 22
          }
        ],
        skillDiff: null
      }
    }
    if (input.kind === 'rollback') {
      return {
        summary: {
          title: `回退技能：${skillName(input.skillId)} → v1（整目录还原）`,
          description: '回退会先自动快照当前整棵目录，再把 SKILL.md 与全部资源文件还原到该版本。',
          details: ['目标版本：v1'],
          issues: [],
          blocking: false,
          stale: false,
          valid: true,
          fileStats: { added: 0, modified: 1, removed: 0 },
          hasFileChanges: true,
          hasContentPreview: false
        },
        fileChanges: [
          {
            path: 'scripts/common.sh',
            type: 'modified',
            oldHash: 'sha-old',
            newHash: 'sha-new',
            oldSize: 20,
            newSize: 22,
            diff: {
              identical: false,
              adds: 1,
              dels: 1,
              unified: '@@ -1 +1 @@\n-echo old\n+echo new\n',
              truncated: false
            }
          }
        ],
        skillDiff: null
      }
    }
    const restoreEntry = trash.find((entry) => entry.trashId === input.trashId)
    return {
      summary: {
        title: `恢复技能：${restoreEntry?.name ?? '已删除技能'}（从回收站）`,
        description: '把回收站中的整个技能目录移回原位置并记录恢复版本；仅对新会话生效。',
        details: ['恢复到原位置'],
        issues: [],
        blocking: false,
        stale: false,
        valid: true,
        fileStats: ZERO_STATS,
        hasFileChanges: false,
        hasContentPreview: false
      },
      fileChanges: [],
      skillDiff: null
    }
  }

  const toListItem = (stored: StoredProposal): ProposalListItem =>
    ({ ...clone(stored.input), id: stored.id, createdAt: stored.createdAt, note: stored.note, preview: clone(stored.preview.summary) }) as ProposalListItem

  const pendingCounts = (): Map<string, number> => {
    const counts = new Map<string, number>()
    for (const stored of proposalStore) {
      const target = proposalTargetId(stored.input)
      if (target) counts.set(target, (counts.get(target) ?? 0) + 1)
    }
    return counts
  }

  const buildSnapshot = (): RefreshResult => {
    const counts = pendingCounts()
    return {
      skills: skillList.map((skill) => ({
        ...clone(skill),
        pendingProposalCount: counts.get(skill.id) ?? 0
      })),
      bots: clone(bots),
      proposals: proposalStore.map(toListItem),
      sharing: clone(sharing),
      relations: clone(relations),
      trash: clone(trash),
      warnings: [],
      scannedAt: 1_700_000_200_000,
      roots: { botsDir: 'C:/fake/bots', globalSkillsDir: 'C:/fake/skills' },
      baselineCreated: 0,
      sessionRecorded: 0,
      autoSessionRecorded: 0,
      autoRecorded: 0,
      autoMerged: 0,
      sessionsActive: skillList.filter((skill) => skill.session?.active).length,
      externalRecorded: 0
    }
  }

  const pushOperationVersion = (skillId: string, origin: VersionSummary['origin'], note: string) => {
    const row = skillList.find((skill) => skill.id === skillId)
    const list = versionsById[skillId]
    if (!row || !list) return undefined
    const id = `v${list.length + 1}-${origin}`
    const v = version(id, row.hash, origin, note, 1_700_001_000_000, row.treeHash)
    list.unshift(v)
    row.versionCount = list.length
    row.latestVersionId = id
    row.latestVersionAt = v.at
    row.activeVersionId = id
    row.activeVersionNumber = list.length
    return id
  }

  const applySetEnabled = (skillId: string, enabled: boolean): string | undefined => {
    const row = skillList.find((skill) => skill.id === skillId)
    if (!row) throw hostError('not_found', `找不到技能 ${skillId}`)
    if (row.enabled === enabled) {
      throw hostError(
        'invalid_params',
        enabled ? '该技能已经处于启用状态。' : '该技能已经处于停用状态。'
      )
    }
    row.enabled = enabled
    row.disabledLocation = enabled ? undefined : 'disabled-dir'
    if (!enabled) row.dirPath = `C:/fake/skills-disabled/${row.name}`
    return pushOperationVersion(
      skillId,
      enabled ? 'enable' : 'disable',
      enabled ? '启用：移回生效目录' : '停用：移动到禁用目录'
    )
  }

  const applyDelete = (skillId: string): string => {
    const idx = skillList.findIndex((skill) => skill.id === skillId)
    if (idx < 0) throw hostError('not_found', `找不到技能 ${skillId}`)
    const row = skillList[idx]
    skillList.splice(idx, 1)
    delete contents[skillId]
    delete resources[skillId]
    delete pendings[skillId]
    const trashId = `trash-${++trashCounter}`
    trash.unshift({
      trashId,
      skillId,
      name: row.name,
      originalPath: row.dirPath,
      trashPath: 'C:/fake/skills/.trash/item',
      at: 1_700_001_000_000
    })
    return trashId
  }

  type MockPreparedOperation = {
    token: string
    input: CreateProposalInput
    preview: StoredProposal['preview']
  }
  const preparedOperations = new Map<string, MockPreparedOperation>()
  let operationCounter = 0
  const operationControl = {
    staleNext: false,
    executeError: null as unknown
  }
  const previewPageFrom = (
    id: string,
    preview: StoredProposal['preview'],
    offset: number,
    fileLimit: number
  ): ProposalPreviewPage => {
    const all = preview.fileChanges
    const page = all.slice(offset, offset + fileLimit)
    return {
      id,
      ...clone(preview.summary),
      fileChanges: clone(page),
      fileOffset: offset,
      fileLimit,
      fileTotal: all.length,
      hasMoreFiles: offset + page.length < all.length,
      skillDiff: preview.skillDiff ? clone(preview.skillDiff) : null,
      ...(preview.contentPreview !== undefined
        ? { contentPreview: preview.contentPreview, contentPreviewTruncated: false }
        : {})
    }
  }
  const applyOperation = (
    proposal: CreateProposalInput,
    noteInput: string | undefined
  ): { kind: ProposalKind; versionId?: string; backupVersionId?: string; message: string } => {
    const note = (noteInput ?? proposal.note ?? '').trim()
    if (proposal.kind === 'edit') {
      const row = skillList.find((skill) => skill.id === proposal.skillId)
      const list = versionsById[proposal.skillId]
      if (row && list) {
        contents[proposal.skillId] = proposal.content
        row.hash = 'hash-draft'
        row.treeHash = 'tree-published'
        delete pendings[proposal.skillId]
        const id = `v${list.length + 1}-publish`
        const v = version(id, 'hash-draft', 'publish', note || '发布草稿', 1_700_001_000_000, 'tree-published')
        list.unshift(v)
        row.versionCount = list.length
        row.latestVersionId = id
        row.latestVersionAt = v.at
        row.activeVersionId = id
        row.activeVersionNumber = list.length
        return { kind: 'edit', versionId: id, message: '编辑修改已应用到生效目录' }
      }
    }
    if (proposal.kind === 'disable' || proposal.kind === 'enable') {
      const enabled = proposal.kind === 'enable'
      const versionId = applySetEnabled(proposal.skillId, enabled)
      return {
        kind: proposal.kind,
        versionId,
        message: enabled
          ? `已启用：C:/fake/skills/${skillName(proposal.skillId)}`
          : `已停用并移入禁用目录：C:/fake/skills-disabled/${skillName(proposal.skillId)}`
      }
    }
    if (proposal.kind === 'delete') {
      const trashId = applyDelete(proposal.skillId)
      return { kind: 'delete', versionId: 'v-delete', message: `已移入回收站（${trashId}），可在回收站恢复` }
    }
    if (proposal.kind === 'rollback') {
      return { kind: 'rollback', versionId: 'v-rollback', message: '已回退到 v1（整目录还原）' }
    }
    if (proposal.kind === 'import') {
      const importedName = proposal.sourcePath.includes('existing') ? 'existing-skill' : 'demo-skill'
      const sourceKind = detectImportKind(proposal.sourcePath, proposal.sourceKind)
      const skillId =
        proposal.scope === 'global'
          ? `global/${importedName}`
          : `bot/${proposal.botId}/${importedName}`
      if (!skillList.some((skill) => skill.id === skillId)) {
        const botName = proposal.botId === 'bot-1' ? '开发主管' : '调研员'
        const dirPath =
          proposal.scope === 'global'
            ? `C:/fake/skills/${importedName}`
            : `C:/fake/bots/${proposal.botId}/skills/${importedName}`
        skillList.push(
          summary({
            id: skillId,
            name: importedName,
            dirName: importedName,
            description: '来自压缩包的技能',
            source: proposal.scope,
            botId: proposal.scope === 'bot' ? proposal.botId : undefined,
            botName: proposal.scope === 'bot' ? botName : undefined,
            dirPath,
            filePath: `${dirPath}/SKILL.md`,
            realDirPath: dirPath,
            hash: 'hash-import-skill',
            treeHash: 'tree-import',
            resourceCount: 1,
            versionCount: 1,
            latestVersionId: 'v-import',
            latestVersionAt: 1_700_001_000_000,
            activeVersionId: 'v-import',
            activeVersionNumber: 1,
            importSource: {
              sourceKind,
              sourcePath: proposal.sourcePath,
              name: importedName,
              description: '来自压缩包的技能',
              fileCount: 2,
              treeHash: 'tree-import',
              at: 1_700_001_000_000
            }
          })
        )
        contents[skillId] = `---\nname: ${importedName}\ndescription: 来自压缩包的技能\n---\n\n# ${importedName}\n`
        resources[skillId] = [
          { path: 'scripts/run.sh', size: 32, hash: 'hash-import-script', encoding: 'utf8' }
        ]
        versionsById[skillId] = [
          version(
            'v-import',
            'hash-import-skill',
            'import',
            `从${sourceKind === 'zip' ? 'ZIP 压缩包' : '本地目录'}导入：${proposal.sourcePath}`,
            1_700_001_000_000,
            'tree-import'
          )
        ]
      }
      return {
        kind: 'import',
        versionId: 'v-import',
        message: `已导入技能 ${importedName}（2 个文件）`
      }
    }
    if (proposal.kind === 'share') {
      return {
        kind: 'share',
        versionId: 'v-import',
        message: `已共享为 bot/${proposal.targetBotId}/${skillName(proposal.sourceId)}（${proposal.mode === 'symlink' ? '软链接' : '复制'}）`
      }
    }
    if (proposal.kind === 'create') {
      const content =
        proposal.content ??
        `---\nname: ${proposal.name ?? proposal.dirName}\ndescription: ${proposal.description ?? ''}\n---\n\n# ${proposal.name ?? proposal.dirName}\n`
      const skillId =
        proposal.scope === 'global'
          ? `global/${proposal.dirName}`
          : `bot/${proposal.botId}/${proposal.dirName}`
      if (!skillList.some((skill) => skill.id === skillId)) {
        const dirPath =
          proposal.scope === 'global'
            ? `C:/fake/skills/${proposal.dirName}`
            : `C:/fake/bots/${proposal.botId}/skills/${proposal.dirName}`
        skillList.push(
          summary({
            id: skillId,
            name: proposal.name ?? proposal.dirName,
            dirName: proposal.dirName,
            description: proposal.description ?? '',
            source: proposal.scope,
            botId: proposal.scope === 'bot' ? proposal.botId : undefined,
            dirPath,
            filePath: `${dirPath}/SKILL.md`,
            realDirPath: dirPath,
            hash: 'hash-new',
            treeHash: 'tree-create',
            resourceCount: 0,
            versionCount: 1,
            latestVersionId: 'v-create',
            latestVersionAt: 1_700_001_000_000,
            activeVersionId: 'v-create',
            activeVersionNumber: 1
          })
        )
        contents[skillId] = content
        versionsById[skillId] = [
          version('v-create', 'hash-new', 'create', note || '新建技能', 1_700_001_000_000, 'tree-create')
        ]
      }
      return { kind: 'create', versionId: 'v-create', message: `已新建技能 ${skillId}` }
    }
    if (proposal.kind === 'session-commit') {
      const row = skillList.find((skill) => skill.id === proposal.skillId)
      if (row) {
        row.session = undefined
        row.changedSinceSnapshot = false
      }
      return { kind: 'session-commit', versionId: 'v-session', message: '已结束修改会话并记录 1 个版本（v-session）' }
    }
    if (proposal.kind === 'session-abandon') {
      const row = skillList.find((skill) => skill.id === proposal.skillId)
      if (row) {
        row.session = undefined
        row.changedSinceSnapshot = false
      }
      return { kind: 'session-abandon', message: '已放弃修改：删除标记并把技能目录恢复到最新版本（未新增版本）' }
    }
    if (proposal.kind === 'checkpoint-restore') {
      const row = skillList.find((skill) => skill.id === proposal.skillId)
      if (row) row.treeHash = 'tree-checkpoint-v1'
      return { kind: 'checkpoint-restore', message: '已将技能目录恢复到会话检查点（未记录版本，会话仍在进行中）' }
    }
    if (proposal.kind === 'restore') {
      const index = trash.findIndex((entry) => entry.trashId === proposal.trashId)
      let restoredSkillId = 'global/source-skill'
      if (index >= 0) {
        const entry = trash[index]
        restoredSkillId = entry.skillId
        trash.splice(index, 1)
        if (!skillList.some((skill) => skill.id === entry.skillId)) {
          const dirName = entry.name
          skillList.push(
            summary({
              id: entry.skillId,
              name: entry.name,
              dirName,
              dirPath: entry.originalPath,
              filePath: `${entry.originalPath}/SKILL.md`,
              realDirPath: entry.originalPath,
              hash: 'hash-restored',
              treeHash: 'tree-restored',
              versionCount: 1,
              latestVersionId: 'v-restore',
              activeVersionId: 'v-restore',
              activeVersionNumber: 1
            })
          )
          contents[entry.skillId] = `---\nname: ${entry.name}\ndescription: restored\n---\n\n# ${entry.name}\n`
        }
      }
      return { kind: 'restore', versionId: 'v-restore', message: `已恢复技能 ${restoredSkillId}` }
    }
    return { kind: 'restore', versionId: 'v-restore', message: '已恢复技能' }
  }
  const operationPreview = (
    token: string,
    input: CreateProposalInput
  ): ProposalPreviewPage => {
    const preview = previewFor(input)
    if (operationControl.staleNext) {
      operationControl.staleNext = false
      preview.summary = {
        ...preview.summary,
        stale: true,
        valid: false,
        staleReason: '模拟冲突：技能状态已在确认前发生变化，请取消后重新操作。'
      }
    }
    preparedOperations.set(token, { token, input: clone(input), preview })
    return previewPageFrom(token, preview, 0, 15)
  }

  const handlers = {
    'skills.refresh': (): RefreshResult => {
      calls.push({ name: 'skills.refresh', input: undefined })
      return clone(buildSnapshot())
    },
    'skills.setEnabled': async (input: { id: string; enabled: boolean }) => {
      calls.push({ name: 'skills.setEnabled', input: clone(input) })
      if (actionControl.hold) {
        await new Promise<void>((resolve) => actionControl.waiters.push(resolve))
      }
      const versionId = applySetEnabled(input.id, input.enabled)
      return {
        id: input.id,
        enabled: input.enabled,
        versionId,
        message: input.enabled
          ? `已移回生效目录：C:/fake/skills/${skillName(input.id)}`
          : `已移入禁用目录：C:/fake/skills-disabled/${skillName(input.id)}`
      }
    },
    'skills.delete': (input: { id: string }) => {
      calls.push({ name: 'skills.delete', input: clone(input) })
      const trashId = applyDelete(input.id)
      return {
        id: input.id,
        trashId,
        versionId: 'v-delete',
        message: `已移入回收站（${trashId}），可在回收站恢复`
      }
    },
    'skills.detail': (input: { id: string }): SkillDetail => {
      calls.push({ name: 'skills.detail', input: clone(input) })
      const row = skillList.find((skill) => skill.id === input.id)
      if (!row) throw hostError('not_found', `找不到技能 ${input.id}`)
      const pending = pendings[input.id]
      const allResources = resources[input.id] ?? []
      const first = allResources.slice(0, 30)
      const fullContent = contents[input.id] ?? ''
      const previewCap = 2000
      return clone({
        summary: {
          ...row,
          pendingProposalCount: proposalStore.filter(
            (stored) => proposalTargetId(stored.input) === input.id
          ).length
        },
        resources: first,
        resourceTotal: allResources.length,
        hasMoreResources: allResources.length > first.length,
        pendingChange: Boolean(pending),
        pendingFileCount: pending?.fileChanges.length ?? 0,
        pendingResourcesChanged: pending?.pendingResourcesChanged ?? false,
        skillPreview:
          fullContent.length > previewCap
            ? `${fullContent.slice(0, previewCap)}…`
            : fullContent,
        skillPreviewTruncated: fullContent.length > previewCap
      })
    },
    'skills.files': (
      input: { id: string; offset?: number; limit?: number }
    ): ResourcePage => {
      calls.push({ name: 'skills.files', input: clone(input) })
      const all = resources[input.id] ?? []
      const offset = input.offset ?? 0
      const limit = input.limit ?? 30
      const page = all.slice(offset, offset + limit)
      return {
        id: input.id,
        files: clone(page),
        total: all.length,
        offset,
        limit,
        hasMore: offset + page.length < all.length
      }
    },
    'skills.fileContent': (
      input: { id: string; path: string; offset?: number; limit?: number }
    ): FileContentChunk => {
      calls.push({ name: 'skills.fileContent', input: clone(input) })
      const text =
        input.path === 'SKILL.md'
          ? contents[input.id]
          : resources[input.id]?.some((resource) => resource.path === input.path)
            ? `# ${input.path}\n`
            : undefined
      if (text === undefined) throw hostError('not_found', `找不到文件 ${input.path}`)
      const offset = Math.max(0, input.offset ?? 0)
      const limit = Math.min(32_000, Math.max(1, input.limit ?? 32_000))
      const content = text.slice(offset, offset + limit)
      return {
        id: input.id,
        path: input.path,
        encoding: 'utf8',
        offset,
        limit,
        totalLength: text.length,
        content,
        hasMore: offset + content.length < text.length
      }
    },
    'skills.pendingDiff': (
      input: { id: string; fileOffset?: number; fileLimit?: number }
    ): PendingDiffPage => {
      calls.push({ name: 'skills.pendingDiff', input: clone(input) })
      const pending = pendings[input.id]
      const fileLimit = input.fileLimit ?? 15
      if (!pending) {
        return {
          id: input.id,
          pendingChange: false,
          pendingResourcesChanged: false,
          diff: null,
          fileChanges: [],
          fileStats: { ...ZERO_STATS },
          fileTotal: 0,
          fileOffset: 0,
          fileLimit,
          hasMoreFiles: false
        }
      }
      const offset = input.fileOffset ?? 0
      const all = pending.fileChanges
      const page = all.slice(offset, offset + fileLimit)
      const stats = { ...ZERO_STATS }
      for (const change of all) stats[change.type]++
      return {
        id: input.id,
        pendingChange: true,
        pendingResourcesChanged: pending.pendingResourcesChanged,
        diff: pending.diff ? clone(pending.diff) : null,
        fileChanges: clone(page),
        fileStats: stats,
        fileTotal: all.length,
        fileOffset: offset,
        fileLimit,
        hasMoreFiles: offset + page.length < all.length
      }
    },
    'import.pickFolder': (input: { title?: string; defaultPath?: string }) => {
      calls.push({ name: 'import.pickFolder', input: clone(input) })
      if (pickErrors.folder !== undefined) throw pickErrors.folder
      return { path: pickResults.folder }
    },
    'import.pickZip': (input: { title?: string; defaultPath?: string }) => {
      calls.push({ name: 'import.pickZip', input: clone(input) })
      if (pickErrors.zip !== undefined) throw pickErrors.zip
      return { path: pickResults.zip }
    },
    'import.inspect': (input: {
      sourceKind?: ImportSourceKind | 'auto'
      sourcePath: string
      scope: 'global' | 'bot'
      botId?: string
      fileOffset?: number
      fileLimit?: number
    }): ImportInspection => {
      calls.push({ name: 'import.inspect', input: clone(input) })
      const sourceKind = detectImportKind(input.sourcePath, input.sourceKind)
      if (input.sourcePath.includes('missing')) {
        return {
          sourceKind,
          sourcePath: input.sourcePath,
          scope: input.scope,
          ...(input.botId !== undefined ? { botId: input.botId } : {}),
          valid: false,
          errors: [`来源目录不存在：${input.sourcePath}`],
          name: '',
          description: '',
          dirName: '',
          targetPath: '',
          fileCount: 0,
          totalBytes: 0,
          resourceCount: 0,
          binaryCount: 0,
          issues: [],
          blocking: false,
          files: [],
          fileOffset: 0,
          fileLimit: input.fileLimit ?? 20,
          fileTotal: 0,
          hasMoreFiles: false
        }
      }
      const conflict = input.sourcePath.includes('existing')
      const name = conflict ? 'existing-skill' : 'demo-skill'
      const allFiles = [
        {
          path: 'SKILL.md',
          size: 120,
          hash: 'hash-import-skill',
          encoding: 'utf8' as const,
          binary: false
        },
        {
          path: 'scripts/run.sh',
          size: 32,
          hash: 'hash-import-script',
          encoding: 'utf8' as const,
          binary: false
        }
      ]
      const offset = Math.max(0, input.fileOffset ?? 0)
      const limit = Math.max(1, Math.min(40, input.fileLimit ?? 20))
      const page = allFiles.slice(offset, offset + limit)
      const targetPath =
        input.scope === 'global'
          ? `C:/fake/skills/${name}`
          : `C:/fake/bots/${input.botId ?? ''}/skills/${name}`
      return {
        sourceKind,
        sourcePath: input.sourcePath,
        scope: input.scope,
        ...(input.botId !== undefined ? { botId: input.botId } : {}),
        valid: !conflict,
        errors: [],
        ...(conflict
          ? {
              conflictReason: `目标位置已存在同名技能「${name}」（目录 ${name}），已拒绝导入（不会覆盖）。`
            }
          : {}),
        name,
        description: conflict ? '已存在的技能' : '来自压缩包的技能',
        dirName: name,
        targetPath,
        fileCount: 2,
        totalBytes: 152,
        resourceCount: 1,
        binaryCount: 0,
        issues: [],
        blocking: false,
        files: clone(page),
        fileOffset: offset,
        fileLimit: limit,
        fileTotal: allFiles.length,
        hasMoreFiles: offset + page.length < allFiles.length,
        contentPreview: `---\nname: ${name}\ndescription: 来自压缩包的技能\n---\n\n# ${name}\n`,
        contentPreviewTruncated: false
      }
    },
    'session.checkpoint': (
      input: { id: string; fileOffset?: number; fileLimit?: number }
    ): CheckpointPage => {
      calls.push({ name: 'session.checkpoint', input: clone(input) })
      const row = skillList.find((skill) => skill.id === input.id)
      if (!row || !row.session?.checkpoint) throw hostError('not_found', '当前没有修改会话检查点')
      const allFiles = [
        { path: 'SKILL.md', size: 120, hash: row.hash, encoding: 'utf8' as const },
        { path: 'scripts/common.sh', size: 20, hash: 'sha-common-resource', encoding: 'utf8' as const }
      ]
      const offset = input.fileOffset ?? 0
      const limit = input.fileLimit ?? 30
      const page = allFiles.slice(offset, offset + limit)
      return {
        id: input.id,
        checkpoint: clone(row.session.checkpoint),
        files: clone(page),
        total: allFiles.length,
        offset,
        limit,
        hasMore: offset + page.length < allFiles.length,
        skillPreview: `# ${row.name}\n\n检查点中的 SKILL.md 内容。\n`,
        skillPreviewTruncated: false
      }
    },
    'proposal.create': (input: CreateProposalInput) => {
      calls.push({ name: 'proposal.create', input: clone(input) })
      const note = typeof input.note === 'string' ? input.note : ''
      let existing = -1
      if (input.kind === 'edit') {
        const editSkillId = input.skillId
        existing = proposalStore.findIndex(
          (stored) => stored.input.kind === 'edit' && stored.input.skillId === editSkillId
        )
      }
      const id = existing >= 0 ? proposalStore[existing].id : `p-${++proposalCounter}`
      const stored: StoredProposal = {
        id,
        createdAt: existing >= 0 ? proposalStore[existing].createdAt : 1_700_001_000_000 + proposalCounter,
        note,
        input: clone(input),
        preview: previewFor(input)
      }
      if (existing >= 0) proposalStore[existing] = stored
      else proposalStore.unshift(stored)
      return { id }
    },
    'proposal.preview': (
      input: { id: string; fileOffset?: number; fileLimit?: number }
    ): ProposalPreviewPage => {
      calls.push({ name: 'proposal.preview', input: clone(input) })
      const stored = proposalStore.find((item) => item.id === input.id)
      if (!stored) throw hostError('not_found', '找不到待发布提案')
      const offset = input.fileOffset ?? 0
      const fileLimit = input.fileLimit ?? 15
      const all = stored.preview.fileChanges
      const page = all.slice(offset, offset + fileLimit)
      return {
        id: stored.id,
        ...clone(stored.preview.summary),
        fileChanges: clone(page),
        fileOffset: offset,
        fileLimit,
        fileTotal: all.length,
        hasMoreFiles: offset + page.length < all.length,
        skillDiff: stored.preview.skillDiff ? clone(stored.preview.skillDiff) : null,
        ...(stored.preview.contentPreview !== undefined
          ? { contentPreview: stored.preview.contentPreview, contentPreviewTruncated: false }
          : {})
      }
    },
    'proposal.discard': (input: { id: string }) => {
      calls.push({ name: 'proposal.discard', input: clone(input) })
      const index = proposalStore.findIndex((stored) => stored.id === input.id)
      if (index >= 0) proposalStore.splice(index, 1)
      return { id: input.id }
    },
    'proposal.publish': (
      input: { id: string; note?: string }
    ): OperationExecuteResult => {
      calls.push({ name: 'proposal.publish', input: clone(input) })
      const index = proposalStore.findIndex((stored) => stored.id === input.id)
      if (index < 0) throw hostError('not_found', '找不到待发布提案')
      const stored = proposalStore[index]
      proposalStore.splice(index, 1)
      const result = applyOperation(stored.input, input.note)
      return { id: stored.id, ...result }
    },
    'operation.prepare': (input: CreateProposalInput): ProposalPreviewPage => {
      calls.push({ name: 'operation.prepare', input: clone(input) })
      const token = `op-${++operationCounter}`
      return operationPreview(token, input)
    },
    'operation.preview': (
      input: { token: string; fileOffset?: number; fileLimit?: number }
    ): ProposalPreviewPage => {
      calls.push({ name: 'operation.preview', input: clone(input) })
      const entry = preparedOperations.get(input.token)
      if (!entry) throw hostError('not_found', '操作确认已过期或已取消，请重新点击操作。')
      const offset = input.fileOffset ?? 0
      const fileLimit = input.fileLimit ?? 15
      return previewPageFrom(entry.token, entry.preview, offset, fileLimit)
    },
    'operation.discard': (input: { token: string }) => {
      calls.push({ name: 'operation.discard', input: clone(input) })
      preparedOperations.delete(input.token)
      return { id: input.token }
    },
    'operation.execute': (
      input: { token: string; note?: string }
    ): OperationExecuteResult => {
      calls.push({ name: 'operation.execute', input: clone(input) })
      const entry = preparedOperations.get(input.token)
      if (!entry) throw hostError('not_found', '操作确认已过期或已取消，请重新点击操作。')
      preparedOperations.delete(input.token)
      if (operationControl.executeError) {
        const error = operationControl.executeError
        operationControl.executeError = null
        throw error
      }
      if (entry.preview.summary.stale || !entry.preview.summary.valid || entry.preview.summary.blocking) {
        throw hostError(
          entry.preview.summary.stale ? 'conflict' : 'invalid_params',
          entry.preview.summary.staleReason ??
            '风险检查存在阻断项或操作已失效，当前不能执行。'
        )
      }
      const result = applyOperation(entry.input, input.note)
      return { id: entry.token, ...result }
    },
    'history.diff': async (
      input: { id: string; from: string; to: string; fileOffset?: number; fileLimit?: number }
    ): Promise<DiffResponse> => {
      calls.push({ name: 'history.diff', input: clone(input) })
      if (historyDiffControl.hold) {
        await new Promise<void>((resolve) => historyDiffControl.waiters.push(resolve))
      }
      const offset = input.fileOffset ?? 0
      const fileLimit = input.fileLimit ?? 15
      if (input.from === EMPTY_DIFF_REF) {
        const allFiles: FileChange[] = [
          {
            path: 'SKILL.md',
            type: 'added',
            newHash: 'hash-overview-v1',
            newSize: 90,
            diffOmitted: true
          },
          {
            path: 'scripts/common.sh',
            type: 'added',
            newHash: 'sha-script',
            newSize: 32,
            diff: {
              identical: false,
              adds: 1,
              dels: 0,
              unified: '@@ -0,0 +1,1 @@\n+#!/bin/sh\n',
              truncated: false
            }
          }
        ]
        const page = allFiles.slice(offset, offset + fileLimit)
        return {
          fromLabel: '空基线（无文件）',
          toLabel: 'v1（hash-ove）',
          fromHash: '',
          toHash: 'hash-overview-v1',
          diff: {
            identical: false,
            adds: 2,
            dels: 0,
            unified: '@@ -0,0 +1,2 @@\n+# thcli-overview\n+初始版本\n',
            truncated: false
          },
          fileChanges: clone(page),
          fileStats: { added: 2, modified: 0, removed: 0 },
          fileTotal: allFiles.length,
          fileOffset: offset,
          fileLimit,
          hasMoreFiles: offset + page.length < allFiles.length
        }
      }
      const skillDiff: DiffResult = {
        identical: false,
        adds: 1,
        dels: 1,
        unified: '@@ -998,3 +1000,3 @@\n # thcli-overview\n-旧的一行\n+新的一行\n',
        truncated: false
      }
      const allFiles: FileChange[] = [
        {
          path: 'SKILL.md',
          type: 'modified',
          oldHash: 'hash-overview-v1',
          newHash: 'hash-overview-v2',
          oldSize: 100,
          newSize: 110,
          diffOmitted: true
        },
        {
          path: 'old/legacy.txt',
          type: 'removed',
          oldHash: 'old-legacy',
          oldSize: 20,
          diff: {
            identical: false,
            adds: 0,
            dels: 1,
            unified: '@@ -1,1 +0,0 @@\n-legacy line\n',
            truncated: false
          }
        },
        {
          path: 'scripts/common.sh',
          type: 'added',
          newHash: 'sha-script',
          newSize: 32,
          diff: {
            identical: false,
            adds: 1,
            dels: 0,
            unified: '@@ -0,0 +1,1 @@\n+#!/bin/sh\n',
            truncated: false
          }
        }
      ]
      const page = allFiles.slice(offset, offset + fileLimit)
      return {
        fromLabel: 'v1（hash-ove）',
        toLabel: 'v2（hash-ove）',
        fromHash: 'hash-overview-v1',
        toHash: 'hash-overview-v2',
        diff: skillDiff,
        fileChanges: clone(page),
        fileStats: { added: 1, modified: 1, removed: 1 },
        fileTotal: allFiles.length,
        fileOffset: offset,
        fileLimit,
        hasMoreFiles: offset + page.length < allFiles.length
      }
    },
    'history.versions': (
      input: { id: string; offset?: number; limit?: number }
    ): VersionPage => {
      calls.push({ name: 'history.versions', input: clone(input) })
      const all = versionsById[input.id] ?? []
      const offset = input.offset ?? 0
      const limit = input.limit ?? 20
      const page = all.slice(offset, offset + limit)
      return {
        id: input.id,
        versions: clone(page),
        total: all.length,
        offset,
        limit,
        hasMore: offset + page.length < all.length
      }
    },
    'history.annotate': (input: { id: string; versionId: string; note: string }) => {
      calls.push({ name: 'history.annotate', input: clone(input) })
      const list = versionsById[input.id] ?? []
      const target = list.find((item) => item.id === input.versionId)
      const updated = {
        ...(target ?? version(input.versionId, 'hash-overview-v2', 'edit', input.note, 1_700_000_100_000, 'tree-global/thcli-overview')),
        note: input.note
      }
      if (target) target.note = input.note
      return { version: clone(updated) }
    },
    'history.recordCurrent': (input: { id: string; note: string }) => {
      calls.push({ name: 'history.recordCurrent', input: clone(input) })
      const row = skillList.find((skill) => skill.id === input.id)
      const list = versionsById[input.id] ?? []
      const v = version(
        `v${list.length + 1}-manual`,
        row?.hash ?? 'hash-manual',
        'manual',
        input.note || '记录当前目录内容',
        1_700_000_400_000,
        row?.treeHash ?? 'tree-manual'
      )
      list.unshift(v)
      if (row) {
        row.versionCount = list.length
        row.activeVersionId = v.id
        row.activeVersionNumber = list.length
      }
      delete pendings[input.id]
      return { version: clone(v) }
    },
    'autoPolicy.get': () => {
      calls.push({ name: 'autoPolicy.get', input: undefined })
      return clone(buildAutoPolicy())
    },
    'autoPolicy.update': (input: {
      autoSessionIdleMinutes?: number
      autoWriteDebounceMinutes?: number
    }) => {
      calls.push({ name: 'autoPolicy.update', input: clone(input) })
      if (input.autoSessionIdleMinutes !== undefined) {
        const idle = validateAutoPolicyMinutes(input.autoSessionIdleMinutes, '自动会话空闲窗口')
        if (!idle.ok) throw hostError('invalid_params', idle.error)
        autoPolicyControl.autoSessionIdleMinutes = idle.value
      }
      if (input.autoWriteDebounceMinutes !== undefined) {
        const debounce = validateAutoPolicyMinutes(input.autoWriteDebounceMinutes, '直写防抖窗口')
        if (!debounce.ok) throw hostError('invalid_params', debounce.error)
        autoPolicyControl.autoWriteDebounceMinutes = debounce.value
      }
      return clone(buildAutoPolicy())
    },
    'migration.status': () => {
      calls.push({ name: 'migration.status', input: undefined })
      return clone(migrationStatus)
    }
  }

  return {
    calls,
    handlers,
    skillList,
    versionsById,
    contents,
    pendings,
    pickResults,
    pickErrors,
    historyDiffControl,
    releaseHistoryDiff,
    actionControl,
    releaseActions,
    autoPolicyControl,
    migrationStatus,
    operationControl,
    preparedOperations
  }
}

async function mountPanel(configure?: (backend: ReturnType<typeof createBackend>) => void) {
  const backend = createBackend()
  configure?.(backend)
  const host = mockHost({ requests: backend.handlers })
  const view = await mount(panel, { host })
  for (let i = 0; i < 3; i++) await view.settled()
  return { view, backend }
}

test('loads active and disabled areas, shows pending state and switches tabs', async () => {
  const { view, backend } = await mountPanel()

  assert.ok(view.find({ text: /7 个技能/ }))
  assert.ok(view.find({ text: /魔法技能/ }))
  // Main list lists active skills (5); disabled ones live in their own area (2 clickable rows).
  assert.equal(view.findAll({ type: 'ListItem' }).length, 7)
  assert.ok(view.find({ text: /已停用技能/ }))
  assert.ok(view.find({ text: /old-skill/ }))
  assert.ok(view.find({ text: /legacy-skill/ }))
  assert.ok(view.find({ text: /旧停用文件/ }))
  assert.equal(view.findAll({ text: '启用（直接生效）' }).length, 2)

  assert.ok(view.find({ text: /SKILL\.md 内容/ }))
  assert.ok(view.find({ text: /当前生效版本/ }))
  assert.ok(view.find({ text: /最新版本时间/ }))
  assert.ok(view.find({ text: new RegExp(`最新版本时间\\s*${localSecond(1_700_000_100_000)}`) }))
  assert.ok(view.find({ text: /遗留待发布提案：无/ }))
  assert.equal(backend.calls[0].name, 'skills.refresh')

  await view.select({ type: 'Tabs' }, 'proposals')
  assert.ok(view.find({ text: /没有遗留待发布提案/ }))

  await view.select({ type: 'Tabs' }, 'sharing')
  assert.ok(view.find({ text: /内容漂移/ }))
  assert.ok(view.find({ text: /处安装/ }))

  await view.select({ type: 'Tabs' }, 'graph')
  assert.ok(view.find({ text: /关系图（以所选节点为中心）/ }))
  assert.ok(view.find({ text: /提及\/引用/ }))
  assert.ok(view.find({ text: /关系邻接图/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('skills list and detail are shown side by side with selection highlight, switching and close', async () => {
  const { view } = await mountPanel()

  const list = view.find({ type: 'List', label: '技能列表' })
  assert.ok(list)
  assert.ok(view.find({ text: /技能详情：thcli-overview/ }))

  const treeText = JSON.stringify(view.tree())
  const splitIndex = treeText.indexOf(
    '"type":"Box","props":{"direction":"row","gap":"md","wrap":true,"align":"start"}'
  )
  const listIndex = treeText.indexOf('"type":"List","props":{"label":"技能列表"}')
  const detailIndex = treeText.indexOf('技能详情：thcli-overview')
  assert.ok(splitIndex >= 0)
  assert.ok(listIndex > splitIndex)
  assert.ok(detailIndex > listIndex)
  // Narrow panels wrap the detail below the list; wide panels keep the grow pane beside it.
  assert.ok(treeText.includes('"width":"34%","minWidth":200,"maxWidth":280,"grow":true'))
  assert.ok(treeText.includes('"width":"50%","grow":true,"minWidth":280'))

  assert.equal(view.find({ type: 'ListItem', label: 'thcli-overview' })?.props.current, true)
  assert.equal(view.find({ type: 'ListItem', label: 'local-a' })?.props.current, false)

  await view.press({ type: 'ListItem', label: 'local-a' })
  await view.settled()
  assert.ok(view.find({ text: /技能详情：local-a/ }))
  assert.ok(view.find({ type: 'List', label: '技能列表' }))
  assert.equal(view.find({ type: 'ListItem', label: 'thcli-overview' })?.props.current, false)
  assert.equal(view.find({ type: 'ListItem', label: 'local-a' })?.props.current, true)

  await view.press({ text: '关闭详情' })
  assert.equal(view.find({ text: /技能详情：/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))
  assert.ok(view.find({ type: 'List', label: '技能列表' }))
  assert.equal(view.find({ type: 'ListItem', label: 'local-a' })?.props.current, false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('editing opens confirmation with risk/diff preview and executes directly on confirm', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '编辑草稿' })
  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, VALID_EDIT, { replace: true })
  await view.type({ label: '变更说明' }, '测试保存')
  assert.ok(view.find({ text: /风险检查通过/ }))

  await view.press({ text: '保存并应用修改（确认后执行）' })
  await view.settled()
  const prepares = backend.calls.filter((call) => call.name === 'operation.prepare')
  assert.equal(prepares.length, 1)
  assert.deepEqual(prepares[0].input, {
    kind: 'edit',
    skillId: 'global/thcli-overview',
    baseHash: 'hash-overview-v2',
    baseTreeHash: 'tree-global/thcli-overview',
    content: VALID_EDIT,
    note: '测试保存'
  })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)

  // The confirmation modal already includes summary, risk check, and file-level diff/content.
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /编辑技能：thcli-overview（SKILL\.md）/ }))
  assert.ok(view.find({ text: /风险检查通过/ }))
  assert.ok(view.find({ text: /文件级差异预览/ }))
  assert.equal(view.find({ label: '操作说明（可选，写入版本说明）' })?.props.value, '测试保存')
  const previewAddRow = snapshotNodes(view.tree()).find(
    (node) =>
      node.type === 'Box' &&
      node.props?.background === 'success' &&
      snapshotText(node).includes('+') &&
      snapshotText(node).includes('草稿新增')
  )
  assert.ok(previewAddRow)
  assert.equal(view.find({ text: '确认执行' })?.disabled, false)

  // Cancel discards the prepared token and leaves the editor/draft untouched (no disk write).
  await view.press({ text: '取消' })
  await view.settled()
  const discards = backend.calls.filter((call) => call.name === 'operation.discard')
  assert.equal(discards.length, 1)
  assert.deepEqual(discards[0].input, { token: 'op-1' })
  assert.equal(backend.calls.some((call) => call.name === 'operation.execute'), false)
  assert.ok(view.find({ label: 'SKILL.md 内容（草稿编辑）' }))

  // Re-open and confirm: executes directly with the optional note, writes and records a version.
  await view.press({ text: '保存并应用修改（确认后执行）' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  await view.type({ label: '操作说明（可选，写入版本说明）' }, '最终说明', { replace: true })
  await view.press({ text: '确认执行' })
  await view.settled()
  const executes = backend.calls.filter((call) => call.name === 'operation.execute')
  assert.equal(executes.length, 1)
  assert.deepEqual(executes[0].input, { token: 'op-2', note: '最终说明' })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)
  assert.ok(view.find({ text: /已完成「编辑技能：thcli-overview（SKILL\.md）」/ }))
  assert.ok(view.find({ text: /编辑修改已应用到生效目录/ }))
  assert.ok(view.find({ text: /仅对新会话生效/ }))
  assert.equal(view.find({ label: 'SKILL.md 内容（草稿编辑）' }), null)
  assert.equal(backend.contents['global/thcli-overview'], VALID_EDIT)
  assert.ok(view.find({ text: /当前生效版本：v3/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('live risk checks block direct edit execution until content is fixed', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '编辑草稿' })
  await view.settled()
  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, '# 没有 frontmatter 的内容\n', {
    replace: true
  })
  assert.ok(view.find({ text: /缺少有效的 YAML frontmatter/ }))

  await view.press({ text: '保存并应用修改（确认后执行）' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'operation.prepare').length, 1)
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /阻止执行/ }))
  assert.equal(view.find({ text: '确认执行' })?.disabled, true)
  assert.equal(backend.calls.some((call) => call.name === 'operation.execute'), false)
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  await view.press({ text: '取消' })
  await view.settled()
  assert.equal(
    backend.calls.filter((call) => call.name === 'operation.execute').length,
    0
  )
  assert.ok(view.find({ label: 'SKILL.md 内容（草稿编辑）' }))

  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, VALID_EDIT, { replace: true })
  await view.press({ text: '保存并应用修改（确认后执行）' })
  await view.settled()
  assert.equal(view.find({ text: '确认执行' })?.disabled, false)
  await view.press({ text: '确认执行' })
  await view.settled()
  assert.equal(
    backend.calls.filter((call) => call.name === 'operation.execute').length,
    1
  )
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('disabled skills area can view a disabled skill and enable it directly', async () => {
  const { view, backend } = await mountPanel()

  const viewButtons = view.findAll({ text: '查看' })
  assert.equal(viewButtons.length, 2)
  await view.press(viewButtons[0])
  await view.settled()
  assert.ok(view.find({ text: /已停用/ }))
  assert.ok(view.find({ text: /当前记录版本/ }))
  assert.ok(view.find({ text: /不在生效目录中/ }))
  assert.ok(view.find({ text: '启用' }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)

  const enableButtons = view.findAll({ text: '启用（直接生效）' })
  assert.equal(enableButtons.length, 2)
  await view.press(enableButtons[0])
  await view.settled()
  const toggles = backend.calls.filter((call) => call.name === 'skills.setEnabled')
  assert.equal(toggles.length, 1)
  assert.deepEqual(toggles[0].input, { id: 'global/old-skill', enabled: true })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.ok(view.find({ text: /已启用技能「old-skill」/ }))
  assert.ok(view.find({ text: /已移回生效目录/ }))
  assert.ok(view.find({ text: /当前生效版本/ }))
  assert.ok(view.find({ text: '停用' }))
  assert.equal(view.findAll({ text: '启用（直接生效）' }).length, 1)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('disabled skills can be selected by clicking and deleted with confirmation (including legacy SKILL.md.disabled)', async () => {
  const { view, backend } = await mountPanel()

  // Clicking the disabled skill row selects it, highlights it, and shows its detail panel.
  await view.press({ type: 'ListItem', label: 'old-skill' })
  await view.settled()
  assert.equal(view.find({ type: 'ListItem', label: 'old-skill' })?.props.current, true)
  assert.ok(view.find({ text: /技能详情：old-skill/ }))
  assert.ok(view.find({ text: /已停用/ }))
  assert.ok(view.find({ text: /当前记录版本/ }))
  assert.ok(view.find({ text: /禁用目录/ }))
  assert.ok(view.find({ text: /C:\/fake\/skills-disabled\/old-skill/ }))
  assert.ok(view.find({ text: /不在生效目录中/ }))
  assert.ok(view.find({ text: '启用' }))
  assert.ok(view.find({ text: '删除' }))

  // Deletion lives in the detail panel (not duplicated on the disabled card).
  assert.equal(view.findAll({ text: '删除（移入回收站）' }).length, 0)
  await view.press({ text: '删除' })
  assert.ok(view.find({ text: /确认删除技能/ }))
  assert.ok(view.find({ text: /移入回收站/ }))
  assert.equal(backend.calls.some((call) => call.name === 'skills.delete'), false)
  await view.press({ text: '取消' })
  assert.equal(view.find({ text: /确认删除技能/ }), null)
  assert.equal(backend.calls.some((call) => call.name === 'skills.delete'), false)

  await view.press({ text: '删除' })
  await view.press({ text: '确认删除' })
  await view.settled()
  let deletes = backend.calls.filter((call) => call.name === 'skills.delete')
  assert.equal(deletes.length, 1)
  assert.deepEqual(deletes[0].input, { id: 'global/old-skill' })
  assert.ok(view.find({ text: /已删除技能「old-skill」/ }))
  assert.equal(view.find({ type: 'ListItem', label: 'old-skill' }), null)
  assert.equal(view.find({ text: /技能详情：old-skill/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))
  assert.ok(view.find({ text: /已停用技能（1）/ }))
  assert.equal(view.findAll({ text: '删除（移入回收站）' }).length, 0)

  // Legacy SKILL.md.disabled skill: select and delete from its detail panel.
  await view.press({ type: 'ListItem', label: 'legacy-skill' })
  await view.settled()
  assert.equal(view.find({ type: 'ListItem', label: 'legacy-skill' })?.props.current, true)
  assert.ok(view.find({ text: /技能详情：legacy-skill/ }))
  assert.ok(view.find({ text: /旧停用文件/ }))
  assert.ok(view.find({ text: '启用' }))
  await view.press({ text: '删除' })
  assert.ok(view.find({ text: /确认删除技能/ }))
  await view.press({ text: '确认删除' })
  await view.settled()
  deletes = backend.calls.filter((call) => call.name === 'skills.delete')
  assert.equal(deletes.length, 2)
  assert.deepEqual(deletes[1].input, { id: 'bot/bot-1/legacy-skill' })
  assert.ok(view.find({ text: /已删除技能「legacy-skill」/ }))
  assert.equal(view.find({ type: 'ListItem', label: 'legacy-skill' }), null)
  assert.ok(view.find({ text: /已停用技能（0）/ }))
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('detail toggle disables/enables directly and delete asks for confirmation before moving to trash', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '停用' })
  await view.settled()
  let toggles = backend.calls.filter((call) => call.name === 'skills.setEnabled')
  assert.equal(toggles.length, 1)
  assert.deepEqual(toggles[0].input, { id: 'global/thcli-overview', enabled: false })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.ok(view.find({ text: /已停用技能「thcli-overview」/ }))
  assert.ok(view.find({ text: /已移入禁用目录/ }))
  assert.ok(view.find({ text: '启用' }))

  await view.press({ text: '启用' })
  await view.settled()
  toggles = backend.calls.filter((call) => call.name === 'skills.setEnabled')
  assert.equal(toggles.length, 2)
  assert.deepEqual(toggles[1].input, { id: 'global/thcli-overview', enabled: true })
  assert.ok(view.find({ text: /已启用技能「thcli-overview」/ }))
  assert.ok(view.find({ text: '停用' }))

  await view.press({ text: '删除' })
  assert.ok(view.find({ text: /确认删除技能/ }))
  assert.ok(view.find({ text: /移入回收站/ }))
  assert.equal(backend.calls.some((call) => call.name === 'skills.delete'), false)
  await view.press({ text: '取消' })
  assert.equal(view.find({ text: /确认删除技能/ }), null)
  assert.equal(backend.calls.some((call) => call.name === 'skills.delete'), false)

  await view.press({ text: '删除' })
  await view.press({ text: '确认删除' })
  await view.settled()
  const deletes = backend.calls.filter((call) => call.name === 'skills.delete')
  assert.equal(deletes.length, 1)
  assert.deepEqual(deletes[0].input, { id: 'global/thcli-overview' })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.ok(view.find({ text: /已删除技能「thcli-overview」/ }))
  assert.ok(view.find({ text: /已移入回收站/ }))
  assert.equal(view.find({ text: /技能详情：thcli-overview/ }), null)
  assert.ok(view.find({ text: /回收站（1）/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('rollback, create and share confirm then execute directly; blocking/stale validation works', async () => {
  const { view, backend } = await mountPanel()

  // History rollback opens a direct confirmation modal with file diff preview.
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /检测到未记录的修改/ }))
  const rollbackButtons = view.findAll({ text: '回退到此版本（确认后执行）' })
  assert.equal(rollbackButtons.length, 2)
  assert.equal(rollbackButtons[0].disabled, true) // v2 matches the current tree
  await view.press(rollbackButtons[1])
  await view.settled()
  let prepares = backend.calls.filter((call) => call.name === 'operation.prepare')
  assert.deepEqual(prepares[prepares.length - 1].input, {
    kind: 'rollback',
    skillId: 'global/thcli-overview',
    versionId: 'v1-aaaa'
  })
  assert.ok(view.find({ text: /回退技能：thcli-overview → v1（整目录还原）/ }))
  assert.ok(view.find({ text: /scripts\/common\.sh/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)

  // Cancel makes no write.
  await view.press({ text: '取消' })
  await view.settled()
  assert.equal(backend.calls.some((call) => call.name === 'operation.execute'), false)

  // Re-open and confirm: direct rollback execution.
  await view.press(rollbackButtons[1])
  await view.settled()
  await view.press({ text: '确认执行' })
  await view.settled()
  const rollbackExecute = backend.calls.filter((call) => call.name === 'operation.execute').at(-1)
  assert.deepEqual(rollbackExecute?.input, { token: 'op-2', note: '' })
  assert.ok(view.find({ text: /已完成「回退技能：thcli-overview → v1（整目录还原）」/ }))
  assert.ok(view.find({ text: /已回退到 v1/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)

  // Create form: risky content blocks confirmation; valid content executes directly.
  await view.select({ type: 'Tabs' }, 'skills')
  await view.press({ text: '新建技能' })
  await view.type({ label: '目录名' }, 'new-skill')
  await view.type({ label: '技能名称' }, '新技能')
  await view.type({ label: '初始内容（可选）' }, '# no frontmatter\n')
  await view.press({ text: '新建技能（确认后执行）' })
  await view.settled()
  prepares = backend.calls.filter((call) => call.name === 'operation.prepare')
  const createInput = prepares[prepares.length - 1].input as { kind: string; dirName: string }
  assert.equal(createInput.kind, 'create')
  assert.equal(createInput.dirName, 'new-skill')
  assert.ok(view.find({ text: /阻止执行/ }))
  const blockedConfirm = view.find({ text: '确认执行' })
  assert.equal(blockedConfirm?.disabled, true)
  await view.press({ text: '取消' })
  await view.settled()
  assert.ok(view.find({ label: '目录名' }))
  assert.equal(backend.calls.filter((call) => call.name === 'operation.execute').length, 1)

  await view.type(
    { label: '初始内容（可选）' },
    '---\nname: new-skill\ndescription: 新技能\n---\n\n# new-skill\n',
    { replace: true }
  )
  await view.press({ text: '新建技能（确认后执行）' })
  await view.settled()
  assert.ok(view.find({ text: /新建技能：新技能（全局技能目录）/ }))
  await view.press({ text: '确认执行' })
  await view.settled()
  assert.equal(
    backend.calls.filter((call) => call.name === 'operation.execute').length,
    2
  )
  assert.ok(view.find({ text: /已完成「新建技能：新技能（全局技能目录）」/ }))
  assert.ok(view.find({ text: /已新建技能 global\/new-skill/ }))
  assert.ok(view.find({ type: 'ListItem', label: '新技能' }))

  // Sharing form opens confirmation modal and executes directly.
  await view.select({ type: 'Tabs' }, 'sharing')
  await view.select({ label: '源技能' }, 'global/thcli-overview')
  await view.select({ label: '目标 bot' }, 'bot-2')
  await view.press({ text: '共享技能（确认后执行）' })
  await view.settled()
  prepares = backend.calls.filter((call) => call.name === 'operation.prepare')
  assert.deepEqual(prepares[prepares.length - 1].input, {
    kind: 'share',
    sourceId: 'global/thcli-overview',
    targetBotId: 'bot-2',
    mode: 'symlink'
  })
  assert.ok(view.find({ text: /共享技能：thcli-overview → bot「bot-2」（软链接）/ }))
  await view.press({ text: '确认执行' })
  await view.settled()
  assert.equal(
    backend.calls.filter((call) => call.name === 'operation.execute').length,
    3
  )
  assert.ok(view.find({ text: /已完成「共享技能：thcli-overview → bot「bot-2」（软链接）」/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('history comparison auto-loads the latest adjacent pair with GitHub-like diff rows', async () => {
  const { view, backend } = await mountPanel()

  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /版本时间线/ }))
  assert.ok(view.find({ text: /补充说明/ }))
  // Latest version (v2) is compared against its previous version (v1) automatically:
  // no manual two-version selection or "显示差异" button is required.
  assert.equal(view.find({ text: '显示差异' }), null)
  assert.equal(view.find({ label: '基准版本（旧）' }), null)
  assert.equal(view.find({ label: '对比版本（新）' }), null)
  assert.ok(view.find({ text: 'v1 → v2' }))
  assert.ok(view.find({ text: /当前对比/ }))
  const diffCalls = backend.calls.filter((call) => call.name === 'history.diff')
  assert.equal(diffCalls.length, 1)
  assert.deepEqual(diffCalls[0].input, {
    id: 'global/thcli-overview',
    from: 'v1-aaaa',
    to: 'v2-bbbb',
    fileOffset: 0,
    fileLimit: 15
  })
  assert.ok(view.find({ text: /修改文件 1/ }))
  assert.ok(view.find({ text: /新增文件 1/ }))
  assert.ok(view.find({ text: /删除文件 1/ }))
  assert.ok(view.find({ text: /scripts\/common\.sh/ }))
  assert.ok(view.find({ text: /\+1/ }))
  assert.ok(view.find({ text: /\-1/ }))

  // Explicit local date/time (minute precision) on timeline cards, comparison header and pending check.
  const v1Time = localMinute(1_700_000_000_000)
  const v2Time = localMinute(1_700_000_100_000)
  const scanTime = localMinute(1_700_000_200_000)
  const historyPageText = snapshotText(view.tree() as SnapshotNode)
  assert.ok(historyPageText.includes(`当前生效版本：v2（${v2Time}）`))
  assert.ok(historyPageText.includes(`改动时间：${v1Time}`))
  assert.ok(historyPageText.includes(`改动时间：${v2Time}`))
  assert.ok(historyPageText.includes(`记录时间：${localSecond(1_700_000_100_000)} · SKILL.md`))
  assert.ok(historyPageText.includes(`对比版本时间：v1（${v1Time}） → v2（${v2Time}）`))
  assert.ok(historyPageText.includes(`改动时间：v1（${v1Time}） → v2（${v2Time}）`))
  assert.ok(historyPageText.includes(`最新版本 v2 记录时间：${v2Time}`))
  assert.ok(historyPageText.includes(`当前目录检测参考时间：${scanTime}`))
  assert.ok(historyPageText.includes(`当前磁盘内容 vs 最新快照 v2（${v2Time}）`))
  assert.ok(historyPageText.includes(`检测于 ${scanTime}`))

  // Structured GitHub-like code diff: colored rows, +/- markers, line numbers and hunk headers.
  const snapshot = snapshotNodes(view.tree())
  const addRow = snapshot.find(
    (node) =>
      node.type === 'Box' &&
      node.props?.background === 'success' &&
      snapshotText(node).includes('+') &&
      snapshotText(node).includes('新的一行')
  )
  const delRow = snapshot.find(
    (node) =>
      node.type === 'Box' &&
      node.props?.background === 'danger' &&
      snapshotText(node).includes('-') &&
      snapshotText(node).includes('旧的一行')
  )
  const contextRow = snapshot.find(
    (node) =>
      node.type === 'Box' &&
      node.props?.background === 'none' &&
      snapshotText(node).includes('# thcli-overview') &&
      snapshotText(node).includes('998') &&
      snapshotText(node).includes('1000') &&
      !snapshotText(node).includes('@@')
  )
  const hunkRow = snapshot.find(
    (node) =>
      node.type === 'Box' &&
      node.props?.background === 'muted' &&
      snapshotText(node).includes('@@ -998,3 +1000,3 @@')
  )
  assert.ok(addRow)
  assert.ok(delRow)
  assert.ok(contextRow)
  assert.ok(hunkRow)

  // Fixed-column alignment: 4-digit line numbers reserve 48px gutters for old/new, a fixed 22px
  // marker column, non-shrinking gutters/marker, and one flexible wrapping content column.
  const alignmentRows: [string, SnapshotNode, string, string, string][] = [
    ['add', addRow, '', '1001', '+'],
    ['del', delRow, '999', '', '-'],
    ['context', contextRow, '998', '1000', '']
  ]
  for (const [label, row, oldNum, newNum, marker] of alignmentRows) {
    const parts = snapshotChildren(row)
    assert.equal(parts.length, 4, `${label} row has four columns`)
    const [oldGutter, newGutter, markerCell, contentCell] = parts
    assert.equal(oldGutter.props?.width, 48, `${label} old gutter width`)
    assert.equal(newGutter.props?.width, 48, `${label} new gutter width`)
    assert.equal(oldGutter.props?.minWidth, 48)
    assert.equal(oldGutter.props?.maxWidth, 48)
    assert.equal(newGutter.props?.minWidth, 48)
    assert.equal(newGutter.props?.maxWidth, 48)
    assert.equal(oldGutter.props?.shrink, false, `${label} old gutter does not shrink`)
    assert.equal(newGutter.props?.shrink, false, `${label} new gutter does not shrink`)
    assert.equal(oldGutter.props?.align, 'end')
    assert.equal(newGutter.props?.align, 'end')
    assert.equal(snapshotText(oldGutter).trim(), oldNum, `${label} old line number/placeholder`)
    assert.equal(snapshotText(newGutter).trim(), newNum, `${label} new line number/placeholder`)
    assert.equal(markerCell.props?.width, 22, `${label} marker width`)
    assert.equal(markerCell.props?.minWidth, 22)
    assert.equal(markerCell.props?.maxWidth, 22)
    assert.equal(markerCell.props?.shrink, false, `${label} marker does not shrink`)
    assert.equal(markerCell.props?.align, 'center')
    assert.equal(snapshotText(markerCell).trim(), marker)
    assert.equal(contentCell.props?.grow, true, `${label} content column grows`)
    assert.equal(contentCell.props?.shrink, true, `${label} content column wraps/shrinks`)
    assert.equal(contentCell.props?.minWidth, 0, `${label} content column minWidth=0`)
    assert.equal(contentCell.props?.paddingX, 'sm')
  }
  // Hunk header uses the same fixed columns and is separated by a muted bordered row.
  const hunkParts = snapshotChildren(hunkRow)
  assert.equal(hunkParts.length, 4)
  assert.equal(hunkParts[0].props?.width, 48)
  assert.equal(hunkParts[1].props?.width, 48)
  assert.equal(hunkParts[2].props?.width, 22)
  assert.equal(hunkRow.props?.border, true)
  assert.equal(hunkRow.props?.background, 'muted')
  assert.equal(hunkRow.props?.paddingY, 'xs')
  assert.equal(snapshotText(hunkParts[3]).trim(), '@@ -998,3 +1000,3 @@')
  // Added/removed markers use matching semantic tones; line numbers are rendered in gutters.
  assert.ok(
    snapshot.some(
      (node) =>
        node.type === 'Text' &&
        snapshotText(node).trim() === '+' &&
        node.props?.tone === 'success'
    )
  )
  assert.ok(
    snapshot.some(
      (node) =>
        node.type === 'Text' &&
        snapshotText(node).trim() === '-' &&
        node.props?.tone === 'danger'
    )
  )
  // Added/removed resource files get their own file cards with labels and +/- counts.
  assert.ok(view.find({ text: /old\/legacy\.txt/ }))
  assert.ok(
    snapshot.some(
      (node) =>
        node.type === 'Box' &&
        node.props?.background === 'danger' &&
        snapshotText(node).includes('-') &&
        snapshotText(node).includes('legacy line')
    )
  )
  assert.ok(
    snapshot.some(
      (node) =>
        node.type === 'Box' &&
        node.props?.background === 'success' &&
        snapshotText(node).includes('+') &&
        snapshotText(node).includes('#!/bin/sh')
    )
  )

  // Adjacent pair switcher: v1 compares against the empty baseline automatically.
  await view.press({ text: '空基线 → v1' })
  await view.settled()
  const afterBaseline = backend.calls.filter((call) => call.name === 'history.diff')
  assert.deepEqual(afterBaseline[afterBaseline.length - 1].input, {
    id: 'global/thcli-overview',
    from: EMPTY_DIFF_REF,
    to: 'v1-aaaa',
    fileOffset: 0,
    fileLimit: 15
  })
  assert.ok(view.find({ text: /空基线（无文件） → v1/ }))
  assert.ok(view.find({ text: /新增文件 2/ }))
  const baselinePageText = snapshotText(view.tree() as SnapshotNode)
  assert.ok(baselinePageText.includes(`对比版本时间：空基线 → v1（${v1Time}）`))
  assert.ok(baselinePageText.includes(`改动时间：空基线 → v1（${v1Time}）`))

  // Clicking a timeline version also switches the automatic adjacent comparison, reusing the
  // cached v1→v2 page instead of hitting the worker again.
  await view.press({ text: '对比 v1 → v2' })
  await view.settled()
  const afterTimelineClick = backend.calls.filter((call) => call.name === 'history.diff')
  assert.equal(afterTimelineClick.length, afterBaseline.length)
  assert.ok(view.find({ text: /修改文件 1/ }))
  assert.ok(view.find({ text: /旧的一行/ }))

  await view.press({ text: '重新检测与最新快照的差异' })
  await view.settled()
  assert.ok(view.find({ text: /检测到未记录的修改/ }))
  assert.ok(view.find({ text: /记录为新版本/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('switching adjacent pairs keeps old diff visible with local loading and does not reload the panel', async () => {
  const { view, backend } = await mountPanel()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /旧的一行/ }))
  assert.ok(view.find({ text: /当前显示：v1 → v2/ }))

  const callsBefore = backend.calls.length
  const detailBefore = backend.calls.filter((call) => call.name === 'skills.detail').length
  const versionsBefore = backend.calls.filter((call) => call.name === 'history.versions').length
  const refreshBefore = backend.calls.filter((call) => call.name === 'skills.refresh').length
  const diffBefore = backend.calls.filter((call) => call.name === 'history.diff').length
  const rootBefore = view.tree() as SnapshotNode
  const rootChildrenBefore = rootBefore.children?.length ?? 0
  assert.ok(rootChildrenBefore >= 1)

  backend.historyDiffControl.hold = true
  const pendingPress = view.press({ text: '空基线 → v1' })
  await flushUi()

  // While the new pair loads: old diff remains rendered (no height collapse), the status slot
  // shows a local loading message, and no global busy row is inserted above the scroll area.
  assert.equal(view.find({ text: /正在执行：/ }), null)
  assert.ok(view.find({ text: /旧的一行/ }))
  assert.ok(view.find({ text: /新的一行/ }))
  assert.ok(view.find({ text: /v1（hash-ove） → v2（hash-ove）/ }))
  assert.ok(view.find({ text: /正在计算 空基线 → v1 的差异/ }))
  assert.ok(view.find({ text: /先保留上一份差异/ }))
  assert.ok(view.find({ text: /版本时间线/ }))
  const rootDuring = view.tree() as SnapshotNode
  // The root keeps the same children (no inserted global busy row) and the main scroll
  // container with grow + scroll="y" stays in place.
  assert.equal(rootDuring.children?.length, rootChildrenBefore)
  const scrollDuring = snapshotNodes(rootDuring).find(
    (node) =>
      node.type === 'Box' && node.props?.scroll === 'y' && node.props?.grow === true
  )
  assert.ok(scrollDuring)
  assert.ok(snapshotText(scrollDuring).includes('版本时间线'))
  assert.ok(snapshotText(scrollDuring).includes('旧的一行'))
  assert.equal(backend.calls.filter((call) => call.name === 'history.diff').length, diffBefore + 1)
  assert.equal(backend.calls.filter((call) => call.name === 'skills.detail').length, detailBefore)
  assert.equal(backend.calls.filter((call) => call.name === 'history.versions').length, versionsBefore)
  assert.equal(backend.calls.filter((call) => call.name === 'skills.refresh').length, refreshBefore)
  assert.equal(callsBefore + 1, backend.calls.length)

  backend.releaseHistoryDiff()
  await pendingPress
  await view.settled()
  // New diff replaces the old in place once loaded; structure, timeline and scroll container stay.
  assert.equal(view.find({ text: /正在计算 空基线 → v1 的差异/ }), null)
  assert.equal(view.find({ text: /旧的一行/ }), null)
  assert.ok(view.find({ text: /初始版本/ }))
  assert.ok(view.find({ text: /空基线（无文件） → v1（hash-ove）/ }))
  assert.ok(view.find({ text: /当前显示：空基线 → v1/ }))
  assert.ok(view.find({ text: /版本时间线/ }))
  assert.equal(backend.calls.filter((call) => call.name === 'history.diff').length, diffBefore + 1)
  assert.equal(backend.calls.filter((call) => call.name === 'skills.detail').length, detailBefore)
  assert.equal(backend.calls.filter((call) => call.name === 'history.versions').length, versionsBefore)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('adjacent pair diff cache makes switching back and forth instant without extra requests', async () => {
  const { view, backend } = await mountPanel()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  const diffCallsAfterInitial = backend.calls.filter((call) => call.name === 'history.diff').length
  assert.equal(diffCallsAfterInitial, 1)
  assert.ok(view.find({ text: /旧的一行/ }))

  await view.press({ text: '空基线 → v1' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'history.diff').length, 2)
  assert.ok(view.find({ text: /初始版本/ }))

  // Switching back to the cached v1→v2 pair is synchronous and does not hit the worker.
  await view.press({ text: 'v1 → v2' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'history.diff').length, 2)
  assert.equal(view.find({ text: /正在计算/ }), null)
  assert.ok(view.find({ text: /旧的一行/ }))
  assert.ok(view.find({ text: /当前显示：v1 → v2/ }))
  assert.equal(view.find({ text: /初始版本/ }), null)

  // The empty-baseline pair is cached as well.
  await view.press({ text: '空基线 → v1' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'history.diff').length, 2)
  assert.equal(view.find({ text: /正在计算/ }), null)
  assert.ok(view.find({ text: /初始版本/ }))
  assert.ok(view.find({ text: /当前显示：空基线 → v1/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('single-version history defaults to comparing v1 against the empty baseline', async () => {
  const { view, backend } = await mountPanel()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-shared')
  await view.settled()
  const diffCalls = backend.calls.filter((call) => call.name === 'history.diff')
  const call = diffCalls[diffCalls.length - 1]
  assert.deepEqual(call?.input, {
    id: 'global/thcli-shared',
    from: EMPTY_DIFF_REF,
    to: 'v1-thcli-shared',
    fileOffset: 0,
    fileLimit: 15
  })
  assert.ok(view.find({ text: '空基线 → v1' }))
  assert.ok(view.find({ text: /新增文件 2/ }))
  assert.ok(view.find({ text: /空基线（无文件） → v1/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('history pending check records current tree through the always-visible confirm modal and refreshes history detail', async () => {
  const { view, backend } = await mountPanel()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /与最新快照检测/ }))
  assert.ok(view.find({ text: /检测到未记录的修改/ }))

  await view.type({ label: '记录说明（可选）' }, '手动留存')
  await view.press({ text: '记录为新版本' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /手动留存/ }))
  assert.equal(backend.calls.some((call) => call.name === 'history.recordCurrent'), false)
  // Confirmation is a full-viewport modal layer: the scrollable history page is replaced, so
  // there is no way for the prompt to be off-screen regardless of scroll position.
  assert.equal(view.find({ text: /与最新快照检测/ }), null)
  const tree = JSON.stringify(view.tree())
  assert.ok(tree.includes('"background":"muted"'))

  await view.press({ text: '确认执行' })
  await view.settled()
  const records = backend.calls.filter((call) => call.name === 'history.recordCurrent')
  assert.equal(records.length, 1)
  assert.deepEqual(records[0].input, { id: 'global/thcli-overview', note: '手动留存' })
  assert.ok(view.find({ text: /已将当前目录树记录为新版本/ }))
  assert.ok(view.find({ text: /3 个版本/ }))
  assert.ok(view.find({ text: /手动留存/ }))
  assert.equal(view.find({ text: /检测到未记录的修改/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('background refresh reloads history detail, clears stale pending confirm and shows auto-recorded version', async () => {
  const { view, backend } = await mountPanel()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /检测到未记录的修改/ }))
  await view.press({ text: '记录为新版本' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))

  // Simulate the auto fallback recording the pending change during a background refresh.
  const row = backend.skillList.find((skill) => skill.id === 'global/thcli-overview')
  assert.ok(row)
  backend.versionsById['global/thcli-overview'].unshift({
    id: 'v-auto-history',
    at: 1_700_003_000_000,
    hash: row.hash,
    treeHash: row.treeHash,
    size: row.size,
    origin: 'auto-write',
    note: '直写自动记录：检测到未声明直写（无 .skill-edit.json，可能来自 bash/外部程序）；文件变化：新增 0、修改 1、删除 0',
    fileCount: 2
  })
  delete backend.pendings['global/thcli-overview']

  // A background skills.changed refresh runs while the modal is open and clears the stale confirm.
  await view.post('skills.changed', { reason: 'auto-write' })
  await view.settled()
  assert.equal(view.find({ text: /检测到未记录的修改/ }), null)
  assert.equal(view.find({ text: /确认操作/ }), null)
  assert.ok(view.find({ text: /直写自动记录/ }))
  assert.ok(view.find({ text: /磁盘当前目录内容与最新快照一致/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('history tab shows session/checkpoint status instead of pending record during an active session', async () => {
  const { view, backend } = await mountPanel()
  const row = backend.skillList.find((skill) => skill.id === 'global/thcli-overview')
  assert.ok(row)
  // Keep the backend pending diff too: history must still prefer the session state over
  // "未记录改动 + 记录为新版本".
  row.session = {
    active: true,
    auto: true,
    markerFile: '.skill-edit.json',
    author: '开发主管（bot-1）',
    note: '自动开启：qoder-cn 调用 Write 写入 SKILL.md',
    startedAt: 1_700_002_000_000,
    updatedAt: 1_700_002_100_000,
    checkpoint: {
      at: 1_700_002_100_000,
      treeHash: 'tree-session-checkpoint',
      hash: row.hash,
      size: row.size,
      fileCount: 2,
      filesHash: 'files-hash-session-checkpoint'
    }
  }
  await view.press({ label: '刷新扫描' })
  await view.settled()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()

  assert.ok(view.find({ text: /自动修改会话进行中：完成后或空闲后自动记录/ }))
  assert.ok(view.find({ text: /会话期间只更新检查点、不写入版本/ }))
  assert.ok(view.find({ text: /作者：开发主管（bot-1）/ }))
  assert.ok(view.find({ text: /检查点：2 个文件/ }))
  assert.equal(view.find({ text: /检测到未记录的修改/ }), null)
  assert.equal(view.find({ text: '记录为新版本' }), null)
  assert.equal(backend.calls.some((call) => call.name === 'history.recordCurrent'), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('graph tab highlights neighbors, shows edge sources and recenters on a clicked node', async () => {
  const { view } = await mountPanel()

  await view.select({ type: 'Tabs' }, 'graph')
  await view.settled()

  assert.ok(view.find({ text: /thcli-overview（当前节点）/ }))
  assert.ok(view.find({ text: /提及「thcli-shared」/ }))

  await view.press({ text: '提' })
  assert.ok(view.find({ text: /选中关系/ }))
  assert.ok(view.find({ text: /第 3 行/ }))

  await view.selectItem({ type: 'Tree' }, 'n:mention:global/thcli-shared')
  await view.settled()
  assert.ok(view.find({ text: /thcli-shared（当前节点）/ }))
  assert.ok(view.find({ text: /共享资源/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('source filter and search clear a selection that falls outside the visible list', async () => {
  const { view } = await mountPanel()

  assert.ok(view.find({ text: /技能详情：thcli-overview/ }))

  // Switching the source filter hides the selected global skill; its detail must not stay visible.
  await view.select({ label: '来源筛选' }, 'bot:bot-1')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：thcli-overview/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))
  // 3 active bot skills + 1 disabled legacy bot skill row.
  assert.equal(view.findAll({ type: 'ListItem' }).length, 4)

  // Selecting a visible bot skill shows its detail, then switching back to global clears it.
  await view.press({ type: 'ListItem', label: 'local-a' })
  await view.settled()
  assert.ok(view.find({ text: /技能详情：local-a/ }))
  await view.select({ label: '来源筛选' }, 'global')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：local-a/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))

  // Search hiding the selected skill clears the selection, and clearing the search does not revive it.
  await view.press({ type: 'ListItem', label: 'thcli-overview' })
  await view.settled()
  assert.ok(view.find({ text: /技能详情：thcli-overview/ }))
  await view.type({ label: '搜索技能' }, 'shared')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：thcli-overview/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))
  await view.type({ label: '搜索技能' }, '', { replace: true })
  await view.settled()
  assert.equal(view.find({ text: /技能详情：thcli-overview/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('disabled skill selection, close button and refresh respect the visible filter', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '关闭详情' })
  assert.equal(view.find({ text: /技能详情：/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))

  // Viewing a disabled skill from the disabled area still shows detail while it matches the filter.
  await view.press(view.findAll({ text: '查看' })[0])
  await view.settled()
  assert.ok(view.find({ text: /技能详情：old-skill/ }))
  await view.select({ label: '来源筛选' }, 'bot:bot-1')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：old-skill/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))

  // A matching disabled skill can be viewed; searching it out clears the selection.
  await view.select({ label: '来源筛选' }, 'global')
  await view.settled()
  await view.press(view.findAll({ text: '查看' })[0])
  await view.settled()
  assert.ok(view.find({ text: /技能详情：old-skill/ }))
  await view.type({ label: '搜索技能' }, 'thcli')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：old-skill/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))

  // A refresh that makes the selected skill stop matching the search also clears it.
  await view.type({ label: '搜索技能' }, '总览', { replace: true })
  await view.settled()
  await view.press({ type: 'ListItem', label: 'thcli-overview' })
  await view.settled()
  assert.ok(view.find({ text: /技能详情：thcli-overview/ }))
  const target = backend.skillList.find((skill) => skill.id === 'global/thcli-overview')
  assert.ok(target)
  target.description = '描述已变化'
  await view.press({ label: '刷新扫描' })
  await view.settled()
  assert.equal(view.find({ text: /技能详情：thcli-overview/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('graph handoff to the skills tab never shows a skill hidden by the current filter', async () => {
  const { view } = await mountPanel()

  await view.select({ label: '来源筛选' }, 'global')
  await view.settled()
  await view.select({ type: 'Tabs' }, 'graph')
  await view.settled()

  // Hidden node: the handoff clears the selection and shows the placeholder.
  await view.select({ label: '当前节点' }, 'bot/bot-1/local-a')
  await view.settled()
  assert.ok(view.find({ text: /local-a@开发主管（当前节点）/ }))
  await view.press({ text: '在技能列表中查看' })
  await view.settled()
  assert.equal(view.find({ text: /技能详情：local-a/ }), null)
  assert.ok(view.find({ text: /从技能列表选择技能查看详情/ }))
  await view.select({ label: '来源筛选' }, 'all')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：local-a/ }), null)

  // Visible node: the handoff still selects and shows it normally.
  await view.select({ label: '来源筛选' }, 'global')
  await view.settled()
  await view.select({ type: 'Tabs' }, 'graph')
  await view.settled()
  await view.select({ label: '当前节点' }, 'global/thcli-shared')
  await view.settled()
  await view.press({ text: '在技能列表中查看' })
  await view.settled()
  assert.ok(view.find({ text: /技能详情：thcli-shared/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('refresh failure stops auto retries, shows an error with a manual retry button, and recovers', async () => {
  const backend = createBackend()
  let fail = true
  const handlers = {
    ...backend.handlers,
    'skills.refresh': () => {
      if (fail) {
        backend.calls.push({ name: 'skills.refresh', input: undefined })
        throw hostError('action_failed', 'value exceeds 262144 bytes')
      }
      return backend.handlers['skills.refresh']()
    }
  }
  const host = mockHost({ requests: handlers })
  const view = await mount(panel, { host })
  for (let i = 0; i < 3; i++) await view.settled()

  assert.ok(view.find({ text: /操作未完成/ }))
  assert.ok(view.find({ text: /刷新失败：value exceeds 262144 bytes/ }))
  assert.ok(view.find({ text: /已停止自动重试/ }))
  assert.ok(view.find({ text: /失败后已停止自动刷新，避免触发请求限流/ }))
  assert.ok(view.find({ text: '重试' }))
  const callsAfterFailure = backend.calls.filter((call) => call.name === 'skills.refresh').length
  assert.equal(callsAfterFailure, 1)

  // Event-driven auto refreshes must stay off after a failure instead of looping.
  await view.post('skills.changed', { reason: 'proposal-create' })
  for (let i = 0; i < 3; i++) await view.settled()
  assert.equal(
    backend.calls.filter((call) => call.name === 'skills.refresh').length,
    callsAfterFailure
  )
  assert.ok(view.find({ text: /刷新失败：value exceeds 262144 bytes/ }))

  // Manual retry succeeds, clears the error and resumes normal rendering.
  fail = false
  await view.press({ text: '重试' })
  for (let i = 0; i < 3; i++) await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'skills.refresh').length, 2)
  assert.equal(view.find({ text: /刷新失败/ }), null)
  assert.equal(view.find({ text: /操作未完成/ }), null)
  assert.ok(view.find({ text: /7 个技能/ }))
  assert.ok(view.find({ text: /SKILL\.md 内容/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
test('import flow: choose bot, pick folder, preview source, then confirm modal executes directly', async () => {
  const { view, backend } = await mountPanel()

  // Default target follows the current filter; with no bot filter it is the first bot.
  await view.press({ text: '导入技能' })
  await view.settled()
  assert.ok(view.find({ text: /步骤：① 选择目标 bot/ }))
  assert.equal(view.find({ label: '目标位置' }), null)
  assert.equal(view.find({ label: '来源类型' }), null)
  assert.equal(view.find({ label: '选择目标 bot' })?.props.value, 'bot:bot-1')
  await view.select({ label: '来源筛选' }, 'bot:bot-2')
  // Reopen so the default target reflects the newly filtered bot.
  await view.press({ text: '收起导入' })
  await view.press({ text: '导入技能' })
  await view.settled()
  assert.equal(view.find({ label: '选择目标 bot' })?.props.value, 'bot:bot-2')

  // Folder picker returns a directory; preview runs automatically (zip/dir auto-detected).
  backend.pickResults.folder = 'C:/incoming/demo-skill'
  await view.press({ text: '打开文件夹…' })
  await view.settled()
  const picks = backend.calls.filter((call) => call.name === 'import.pickFolder')
  assert.equal(picks.length, 1)
  const inspections = backend.calls.filter((call) => call.name === 'import.inspect')
  assert.equal(inspections.length, 1)
  assert.deepEqual(inspections[0].input, {
    sourcePath: 'C:/incoming/demo-skill',
    scope: 'bot',
    botId: 'bot-2',
    fileOffset: 0,
    fileLimit: 20
  })
  assert.ok(view.find({ text: /校验通过/ }))
  assert.ok(view.find({ text: /demo-skill/ }))
  assert.ok(view.find({ text: /来自压缩包的技能/ }))
  assert.ok(view.find({ text: /目标路径：C:\/fake\/bots\/bot-2\/skills\/demo-skill/ }))
  assert.ok(view.find({ text: /2 个文件/ }))
  assert.ok(view.find({ text: /风险检查通过/ }))
  assert.ok(view.find({ text: /scripts\/run\.sh/ }))

  const importButton = view.find({ text: '导入技能（确认后执行）' })
  assert.ok(importButton)
  assert.equal(importButton.disabled, false)
  await view.press(importButton)
  await view.settled()
  const prepares = backend.calls.filter((call) => call.name === 'operation.prepare')
  assert.equal(prepares.length, 1)
  assert.deepEqual(prepares[0].input, {
    kind: 'import',
    sourcePath: 'C:/incoming/demo-skill',
    scope: 'bot',
    botId: 'bot-2'
  })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /导入技能：demo-skill（bot「调研员」）/ }))
  assert.ok(view.find({ text: /文件级差异预览/ }))
  assert.ok(view.find({ text: /风险检查通过/ }))
  assert.equal(view.find({ text: '确认执行' })?.disabled, false)

  // Cancel returns to the still-open import form with no write.
  await view.press({ text: '取消' })
  await view.settled()
  assert.equal(backend.calls.some((call) => call.name === 'operation.execute'), false)
  assert.ok(view.find({ label: '选择目标 bot' }))

  // Re-open confirmation and execute directly (no pending proposal generated).
  await view.press(importButton)
  await view.settled()
  await view.press({ text: '确认执行' })
  await view.settled()
  const executes = backend.calls.filter((call) => call.name === 'operation.execute')
  assert.equal(executes.length, 1)
  assert.deepEqual(executes[0].input, { token: 'op-2', note: '' })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)
  assert.ok(view.find({ text: /已完成「导入技能：demo-skill（bot「调研员」）」/ }))
  assert.ok(view.find({ text: /已导入技能 demo-skill（2 个文件）/ }))
  // After direct execution the import form closes and the skill appears in the list.
  const importedRow = view
    .findAll({ type: 'ListItem' })
    .find((node) => String(node.props.title ?? '') === 'demo-skill')
  assert.ok(importedRow)
  assert.ok(view.find({ text: /从本地目录导入/ }))
  await view.press(importedRow)
  await view.settled()
  assert.ok(view.find({ text: /技能详情：demo-skill/ }))
  assert.ok(view.find({ text: /导入来源/ }))
  assert.ok(view.find({ text: /本地目录：C:\/incoming\/demo-skill/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('import picker cancel is silent; zip picker auto-detects zip and target changes re-preview', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '导入技能' })
  await view.settled()
  assert.equal(view.find({ label: '选择目标 bot' })?.props.value, 'bot:bot-1')

  // Cancelling the native picker returns an empty path: no error, no request.
  backend.pickResults.folder = ''
  await view.press({ text: '打开文件夹…' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'import.pickFolder').length, 1)
  assert.equal(backend.calls.filter((call) => call.name === 'import.inspect').length, 0)
  assert.equal(view.find({ text: /导入未完成/ }), null)
  assert.equal(view.find({ text: /校验通过/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])

  // Secondary zip entry uses the zip picker; the path auto-detects as a ZIP archive.
  backend.pickResults.zip = 'C:/incoming/demo-skill.zip'
  await view.press({ text: '选择 zip 文件…' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'import.pickZip').length, 1)
  assert.ok(view.find({ text: /ZIP 压缩包/ }))
  assert.ok(view.find({ text: /校验通过/ }))
  let inspections = backend.calls.filter((call) => call.name === 'import.inspect')
  assert.equal(inspections.length, 1)
  assert.deepEqual(inspections[0].input, {
    sourcePath: 'C:/incoming/demo-skill.zip',
    scope: 'bot',
    botId: 'bot-1',
    fileOffset: 0,
    fileLimit: 20
  })

  // Switching the target automatically re-previews the same path for the new target.
  await view.select({ label: '选择目标 bot' }, 'global')
  for (let i = 0; i < 3; i++) await view.settled()
  inspections = backend.calls.filter((call) => call.name === 'import.inspect')
  assert.equal(inspections.length, 2)
  assert.deepEqual(inspections[1].input, {
    sourcePath: 'C:/incoming/demo-skill.zip',
    scope: 'global',
    fileOffset: 0,
    fileLimit: 20
  })
  assert.ok(view.find({ text: /目标路径：C:\/fake\/skills\/demo-skill/ }))

  await view.press({ text: '导入技能（确认后执行）' })
  await view.settled()
  const prepares = backend.calls.filter((call) => call.name === 'operation.prepare')
  assert.equal(prepares.length, 1)
  assert.deepEqual(prepares[0].input, {
    kind: 'import',
    sourcePath: 'C:/incoming/demo-skill.zip',
    scope: 'global'
  })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.ok(view.find({ text: /确认操作/ }))
  await view.press({ text: '取消' })
  await view.settled()
  assert.equal(backend.calls.some((call) => call.name === 'operation.execute'), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('import shows conflicts and validation errors; picker failure falls back to manual path', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '导入技能' })
  await view.settled()
  await view.select({ label: '选择目标 bot' }, 'bot:bot-1')
  backend.pickResults.folder = 'C:/incoming/existing-skill'
  await view.press({ text: '打开文件夹…' })
  await view.settled()

  assert.ok(view.find({ text: /目标冲突（已拒绝，不会覆盖）/ }))
  assert.ok(view.find({ text: /已存在同名技能「existing-skill」/ }))
  assert.ok(view.find({ text: /不可导入/ }))
  const blockedImport = view.find({ text: '导入技能（确认后执行）' })
  assert.ok(blockedImport)
  assert.equal(blockedImport.disabled, true)

  // Picker failure surfaces a clear inline error and leaves the manual fallback available.
  backend.pickErrors.folder = hostError('unavailable', '系统文件夹选择框目前仅支持 Windows')
  await view.press({ text: '打开文件夹…' })
  await view.settled()
  assert.ok(view.find({ text: /打开系统文件夹选择框失败/ }))
  assert.ok(view.find({ text: /手动输入 \/ 粘贴路径（备用）/ }))

  // Manual fallback (collapsed by default): type an invalid path and preview it.
  await view.toggle({ type: 'Collapsible', text: /手动输入 \/ 粘贴路径（备用）/ })
  await view.settled()
  const pathInput = view.find({ label: '本地技能目录或 .zip 路径' })
  assert.ok(pathInput)
  await view.type({ label: '本地技能目录或 .zip 路径' }, 'C:/incoming/missing-dir', { replace: true })
  assert.equal(view.find({ text: /校验通过/ }), null)
  await view.press({ text: '预览路径' })
  await view.settled()
  assert.ok(view.find({ text: /来源校验未通过/ }))
  assert.ok(view.find({ text: /来源目录不存在/ }))
  const failedImport = view.find({ text: '导入技能（确认后执行）' })
  assert.ok(failedImport)
  assert.equal(failedImport.disabled, true)
  assert.equal(backend.calls.filter((call) => call.name === 'proposal.create').length, 0)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})


test('active edit session manual actions confirm then execute directly (commit/abandon/checkpoint)', async () => {
  const { view, backend } = await mountPanel()
  const row = backend.skillList.find((skill) => skill.id === 'global/thcli-shared')
  assert.ok(row)
  const makeSession = () => ({
    active: true,
    markerFile: '.skill-edit.json',
    author: 'bot',
    note: '重写公共脚本',
    startedAt: 1_700_002_000_000,
    updatedAt: 1_700_002_100_000,
    checkpoint: {
      at: 1_700_002_100_000,
      treeHash: 'tree-checkpoint-v1',
      hash: row.hash,
      size: row.size,
      fileCount: 2,
      filesHash: 'files-hash-checkpoint'
    }
  })
  row.session = makeSession()
  row.changedSinceSnapshot = true
  await view.press({ label: '刷新扫描' })
  await view.settled()
  assert.ok(view.find({ text: /修改中（未完成）：重写公共脚本/ }))
  assert.ok(view.find({ text: /正在修改中（未完成）/ }))

  await view.press({ type: 'ListItem', label: 'thcli-shared' })
  await view.settled()
  assert.ok(view.find({ text: /技能详情：thcli-shared/ }))
  assert.ok(view.find({ text: /修改中（未完成）：检测到 \.skill-edit\.json 标记/ }))
  assert.ok(view.find({ text: /作者：bot · 说明：重写公共脚本/ }))
  assert.ok(view.find({ text: /检查点：2 个文件/ }))
  assert.ok(view.find({ text: /完成并记录版本/ }))
  assert.ok(view.find({ text: /放弃修改/ }))

  // "完成并记录版本": cancel first (no write), then confirm executes directly.
  await view.press({ text: '完成并记录版本' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /完成修改会话：thcli-shared（删除标记并记录 1 个版本）/ }))
  assert.ok(view.find({ text: /净差异/ }))
  await view.press({ text: '取消' })
  await view.settled()
  assert.equal(backend.calls.some((call) => call.name === 'operation.execute'), false)
  assert.equal(row.session?.active, true)

  await view.press({ text: '完成并记录版本' })
  await view.settled()
  await view.press({ text: '确认执行' })
  await view.settled()
  let executes = backend.calls.filter((call) => call.name === 'operation.execute')
  assert.equal(executes.length, 1)
  assert.deepEqual(executes[0].input, { token: 'op-2', note: '' })
  assert.ok(view.find({ text: /已完成「完成修改会话：thcli-shared/ }))
  assert.ok(view.find({ text: /已结束修改会话并记录 1 个版本/ }))
  assert.equal(row.session, undefined)
  assert.equal(view.find({ text: /完成并记录版本/ }), null)

  // Reset an active session to test "放弃修改".
  row.session = makeSession()
  row.changedSinceSnapshot = true
  await view.press({ label: '刷新扫描' })
  await view.settled()
  await view.press({ text: '放弃修改' })
  await view.settled()
  assert.ok(view.find({ text: /放弃修改会话：thcli-shared（删除标记并还原）/ }))
  await view.press({ text: '确认执行' })
  await view.settled()
  executes = backend.calls.filter((call) => call.name === 'operation.execute')
  assert.equal(executes.length, 2)
  assert.ok(view.find({ text: /已完成「放弃修改会话：thcli-shared/ }))
  assert.ok(view.find({ text: /已放弃修改：删除标记并把技能目录恢复到最新版本/ }))
  assert.equal(row.session, undefined)
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)

  // Reset again to test checkpoint viewing + restore.
  row.session = makeSession()
  row.changedSinceSnapshot = true
  await view.press({ label: '刷新扫描' })
  await view.settled()
  await view.press({ text: '查看检查点' })
  await view.settled()
  const checkpointCall = backend.calls.find((call) => call.name === 'session.checkpoint')
  assert.ok(checkpointCall)
  assert.deepEqual(checkpointCall.input, { id: 'global/thcli-shared', fileOffset: 0, fileLimit: 30 })
  assert.ok(view.find({ text: /检查点 SKILL\.md 预览/ }))
  assert.ok(view.find({ text: /scripts\/common\.sh/ }))
  assert.ok(view.find({ text: /恢复检查点/ }))
  await view.press({ text: '恢复检查点' })
  await view.settled()
  assert.ok(view.find({ text: /恢复检查点：thcli-shared（会话进行中）/ }))
  await view.press({ text: '确认执行' })
  await view.settled()
  executes = backend.calls.filter((call) => call.name === 'operation.execute')
  assert.equal(executes.length, 3)
  assert.ok(view.find({ text: /已完成「恢复检查点：thcli-shared/ }))
  assert.ok(view.find({ text: /已将技能目录恢复到会话检查点/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('auto sessions and auto-recorded versions are visibly distinguished', async () => {
  const { view, backend } = await mountPanel()
  const row = backend.skillList.find((skill) => skill.id === 'global/thcli-overview')
  assert.ok(row)
  row.session = {
    active: true,
    auto: true,
    markerFile: '.skill-edit.json',
    author: '开发主管（bot-1）',
    note: '自动开启：qoder-cn 调用 Write 写入 SKILL.md（空闲 15 分钟自动收尾）',
    startedAt: 1_700_002_000_000,
    updatedAt: 1_700_002_100_000,
    checkpoint: {
      at: 1_700_002_100_000,
      treeHash: 'tree-auto-checkpoint',
      hash: row.hash,
      size: row.size,
      fileCount: 2,
      filesHash: 'files-hash-auto-checkpoint'
    }
  }
  row.changedSinceSnapshot = false
  backend.versionsById['global/thcli-overview'].unshift(
    {
      id: 'v-auto-session',
      at: 1_700_003_000_000,
      hash: row.hash,
      treeHash: row.treeHash,
      size: row.size,
      origin: 'session',
      note: '自动会话收尾（空闲 15 分钟，作者：开发主管（bot-1）；说明：自动开启）：检测到修改（SKILL.md 有变化）；文件变化：新增 0、修改 1、删除 0',
      fileCount: 2
    },
    {
      id: 'v-auto-write',
      at: 1_700_002_500_000,
      hash: row.hash,
      treeHash: 'tree-auto-write',
      size: row.size,
      origin: 'auto-write',
      note: '直写自动记录：检测到未声明直写（无 .skill-edit.json，可能来自 bash/外部程序）；文件变化：新增 0、修改 1、删除 0',
      fileCount: 2
    }
  )
  await view.press({ label: '刷新扫描' })
  await view.settled()
  assert.ok(view.find({ text: /自动修改中（空闲自动收尾）：自动开启/ }))
  assert.ok(view.find({ text: /自动修改会话进行中：由 hook 自动开启，空闲后自动收尾/ }))
  assert.ok(view.find({ text: /自动修改中/ }))

  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /直写自动记录/ }))
  assert.ok(view.find({ text: /自动会话/ }))
  assert.ok(view.find({ text: /自动会话收尾（空闲 15 分钟/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})


test('mutating, proposal and session buttons are disabled while an action is in flight', async () => {
  const { view, backend } = await mountPanel()
  backend.actionControl.hold = true
  const pending = view.press({ text: '停用' })
  await flushUi()
  assert.ok(view.find({ text: /正在执行：\s*停用技能/ }))
  assert.equal(view.find({ text: '停用' })?.disabled, true)
  assert.equal(view.find({ text: '编辑草稿' })?.disabled, true)
  assert.equal(view.find({ text: '删除' })?.disabled, true)
  assert.equal(view.find({ text: '共享给其他 bot' })?.disabled, true)
  for (const button of view.findAll({ text: '启用（直接生效）' })) {
    assert.equal(button.disabled, true)
  }
  backend.releaseActions()
  await pending
  await view.settled()
  const toggles = backend.calls.filter((call) => call.name === 'skills.setEnabled')
  assert.equal(toggles.length, 1)
  assert.deepEqual(toggles[0].input, { id: 'global/thcli-overview', enabled: false })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('history detail is marked dirty while another tab is open and reloaded lazily on return', async () => {
  const { view, backend } = await mountPanel()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  const versionsBefore = backend.calls.filter((call) => call.name === 'history.versions').length
  assert.equal(versionsBefore, 1)
  const diffBefore = backend.calls.filter((call) => call.name === 'history.diff').length

  await view.select({ type: 'Tabs' }, 'skills')
  await view.settled()
  backend.versionsById['global/thcli-overview'].unshift({
    id: 'v-lazy-history',
    at: 1_700_005_000_000,
    hash: 'hash-lazy',
    treeHash: 'tree-lazy',
    size: 120,
    origin: 'auto-write',
    note: '后台自动记录（懒加载验证）',
    fileCount: 2
  })
  await view.post('skills.changed', { reason: 'auto-write' })
  await view.settled()
  // Background refresh while the history tab is closed must not reload history detail.
  assert.equal(backend.calls.filter((call) => call.name === 'history.versions').length, versionsBefore)
  assert.equal(backend.calls.filter((call) => call.name === 'history.diff').length, diffBefore)

  await view.select({ type: 'Tabs' }, 'history')
  await view.settled()
  assert.equal(
    backend.calls.filter((call) => call.name === 'history.versions').length,
    versionsBefore + 1
  )
  assert.ok(view.find({ text: /后台自动记录（懒加载验证）/ }))
  assert.ok(view.find({ text: /3 个版本/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('SKILL.md preview loads lazily: edit/full content triggers fileContent only on demand', async () => {
  const longContent = `---\nname: thcli-shared\ndescription: 公共执行协议\n---\n\n# thcli-shared\n\n${'内容'.repeat(2000)}\n`
  const { view, backend } = await mountPanel((b) => {
    b.contents['global/thcli-shared'] = longContent
  })
  const fileCalls = () => backend.calls.filter((call) => call.name === 'skills.fileContent').length
  assert.equal(fileCalls(), 0)
  assert.ok(view.find({ text: /SKILL\.md 内容/ }))

  // Editing loads the full SKILL.md on demand.
  await view.press({ text: '编辑草稿' })
  await view.settled()
  assert.ok(fileCalls() >= 1)
  assert.ok(view.find({ label: 'SKILL.md 内容（草稿编辑）' }))
  await view.press({ text: '取消编辑' })
  await view.settled()

  // Selecting a long skill shows a bounded preview without requesting the full content.
  const callsBeforeSelect = fileCalls()
  await view.press({ type: 'ListItem', label: 'thcli-shared' })
  await view.settled()
  assert.equal(fileCalls(), callsBeforeSelect)
  assert.ok(view.find({ text: /当前显示截断预览/ }))
  assert.ok(view.find({ text: '查看完整内容' }))
  await view.press({ text: '查看完整内容' })
  await view.settled()
  assert.ok(fileCalls() > callsBeforeSelect)
  const lastContentCall = backend.calls
    .filter((call) => call.name === 'skills.fileContent')
    .pop()
  assert.deepEqual(lastContentCall?.input, {
    id: 'global/thcli-shared',
    path: 'SKILL.md',
    offset: 0,
    limit: 32000
  })
  assert.equal(view.find({ text: /当前显示截断预览/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('auto policy settings validate input, save immediately, and show env override state', async () => {
  const { view, backend } = await mountPanel()
  await view.toggle({ type: 'Collapsible', text: /自动策略设置/ })
  await view.settled()
  const idleInput = () => view.find({ label: '自动会话空闲窗口（分钟，0=关闭自动收尾）' })
  assert.equal(idleInput()?.props.value, '15')

  await view.type(
    { label: '自动会话空闲窗口（分钟，0=关闭自动收尾）' },
    '-1',
    { replace: true }
  )
  await view.press({ text: '保存并立即生效' })
  await view.settled()
  assert.ok(view.find({ text: /自动会话空闲窗口需在 0–1440 分钟之间/ }))
  assert.equal(backend.calls.some((call) => call.name === 'autoPolicy.update'), false)

  await view.type(
    { label: '自动会话空闲窗口（分钟，0=关闭自动收尾）' },
    '30',
    { replace: true }
  )
  await view.type(
    { label: '直写防抖窗口（分钟，0=关闭连续合并）' },
    '0.5',
    { replace: true }
  )
  await view.press({ text: '保存并立即生效' })
  await view.settled()
  const updates = backend.calls.filter((call) => call.name === 'autoPolicy.update')
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0].input, {
    autoSessionIdleMinutes: 30,
    autoWriteDebounceMinutes: 0.5
  })
  assert.ok(view.find({ text: /自动策略已保存并立即生效：自动会话空闲 30 分钟/ }))
  assert.ok(view.find({ text: /当前生效：自动会话空闲收尾 30 分钟（0=关闭） · 直写防抖合并 0.5 分钟（0=关闭合并）/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()

  const env = await mountPanel((b) => {
    b.autoPolicyControl.envIdle = true
  })
  await env.view.toggle({ type: 'Collapsible', text: /自动策略设置/ })
  await env.view.settled()
  assert.equal(
    env.view.find({ label: '自动会话空闲窗口（分钟，0=关闭自动收尾）' })?.disabled,
    true
  )
  assert.ok(env.view.find({ text: /环境变量覆盖生效值/ }))
  await env.view.type(
    { label: '直写防抖窗口（分钟，0=关闭连续合并）' },
    '7',
    { replace: true }
  )
  await env.view.press({ text: '保存并立即生效' })
  await env.view.settled()
  const envUpdates = env.backend.calls.filter((call) => call.name === 'autoPolicy.update')
  assert.deepEqual(envUpdates[0].input, { autoWriteDebounceMinutes: 7 })
  assert.ok(env.view.find({ text: /实际生效以环境变量为准/ }))
  assert.deepEqual(env.view.errors, [])
  await env.view.unmount()
})

test('migration hint guides first-run users instead of showing a silent empty list', async () => {
  const { view } = await mountPanel((b) => {
    b.migrationStatus.needsMigration = true
    b.migrationStatus.legacyStorage = {
      path: 'C:/AppData/orca/plugins-data/local.skill-panel/storage.json',
      keyCount: 12,
      spKeyCount: 8
    }
    b.migrationStatus.legacyGlobalDir = {
      path: 'C:/Users/me/.qoder-cn/skills',
      skillCount: 3
    }
    b.migrationStatus.currentGlobalDir = 'C:/Users/me/.orca/skills'
  })
  assert.ok(view.find({ text: /检测到旧版插件数据或旧全局技能目录/ }))
  assert.ok(view.find({ text: /local\.skill-panel\/storage\.json/ }))
  assert.ok(view.find({ text: /8 个 sp\.\* 键/ }))
  assert.ok(view.find({ text: /旧全局技能目录：C:\/Users\/me\/\.qoder-cn\/skills（3 个技能/ }))
  assert.ok(view.find({ text: /node scripts\/migrate-legacy\.mjs/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('record failure is surfaced inline using structured action error state, not message prefixes', async () => {
  const { view, backend } = await mountPanel()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /检测到未记录的修改/ }))
  const original = backend.handlers['history.recordCurrent']
  backend.handlers['history.recordCurrent'] = () => {
    throw hostError('action_failed', '存储拒绝写入')
  }
  await view.press({ text: '记录为新版本' })
  await view.settled()
  await view.press({ text: '确认执行' })
  await view.settled()
  backend.handlers['history.recordCurrent'] = original
  assert.ok(view.find({ text: /记录未完成/ }))
  assert.ok(view.find({ text: /记录当前内容失败：存储拒绝写入/ }))
  assert.equal(view.find({ text: /确认操作/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('side-by-side panes cap at 480px and detail can expand to full width with single-page scroll', async () => {
  const { view } = await mountPanel()
  const initialTree = JSON.stringify(view.tree())
  assert.ok(initialTree.includes('"maxHeight":480'))
  assert.ok(view.find({ text: /并排模式：列表与详情各自限高 480px/ }))
  assert.ok(view.find({ type: 'List', label: '技能列表' }))
  await view.press({ text: '展开详情（隐藏列表）' })
  await view.settled()
  assert.equal(view.find({ type: 'List', label: '技能列表' }), null)
  assert.ok(view.find({ text: /详情展开模式：列表已收起/ }))
  assert.ok(view.find({ text: /技能详情：thcli-overview/ }))
  assert.equal(JSON.stringify(view.tree()).includes('"maxHeight":480'), false)
  await view.press({ text: '恢复并排布局' })
  await view.settled()
  assert.ok(view.find({ type: 'List', label: '技能列表' }))
  assert.ok(JSON.stringify(view.tree()).includes('"maxHeight":480'))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})


test('trash restore opens confirmation modal and executes directly on confirm', async () => {
  const { view, backend } = await mountPanel()
  await view.press({ text: '删除' })
  await view.press({ text: '确认删除' })
  await view.settled()
  assert.ok(view.find({ text: /回收站（1）/ }))

  await view.toggle({ type: 'Collapsible', text: /回收站（1）/ })
  await view.settled()
  const restoreButton = view.find({ text: '恢复技能（确认后执行）' })
  assert.ok(restoreButton)
  await view.press(restoreButton)
  await view.settled()
  let prepares = backend.calls.filter((call) => call.name === 'operation.prepare')
  assert.deepEqual(prepares[prepares.length - 1].input, {
    kind: 'restore',
    trashId: 'trash-1'
  })
  assert.ok(view.find({ text: /恢复技能：thcli-overview（从回收站）/ }))
  await view.press({ text: '取消' })
  await view.settled()
  assert.equal(backend.calls.some((call) => call.name === 'operation.execute'), false)
  assert.ok(view.find({ text: /回收站（1）/ }))
  await view.toggle({ type: 'Collapsible', text: /回收站（1）/ })
  await view.settled()
  const restoreButtonAgain = view.find({ text: '恢复技能（确认后执行）' })
  assert.ok(restoreButtonAgain)

  await view.press(restoreButtonAgain)
  await view.settled()
  await view.press({ text: '确认执行' })
  await view.settled()
  const executes = backend.calls.filter((call) => call.name === 'operation.execute')
  assert.equal(executes.length, 1)
  assert.deepEqual(executes[0].input, { token: 'op-2', note: '' })
  assert.ok(view.find({ text: /已完成「恢复技能：thcli-overview（从回收站）」/ }))
  assert.ok(view.find({ text: /已恢复技能 global\/thcli-overview/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.equal(view.find({ text: /回收站（1）/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('stale validation blocks confirm and execute failure leaves disk/versions unchanged', async () => {
  const { view, backend } = await mountPanel()
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /检测到未记录的修改/ }))

  // Simulated stale/conflict state shows up in the confirmation modal and disables confirm.
  backend.operationControl.staleNext = true
  const rollbackButtons = view.findAll({ text: '回退到此版本（确认后执行）' })
  await view.press(rollbackButtons[1])
  await view.settled()
  assert.ok(view.find({ text: /操作当前不可执行/ }))
  assert.ok(view.find({ text: /模拟冲突：技能状态已在确认前发生变化/ }))
  assert.equal(view.find({ text: '确认执行' })?.disabled, true)
  await view.press({ text: '取消' })
  await view.settled()
  assert.equal(backend.calls.some((call) => call.name === 'operation.execute'), false)

  // Execute failure: clear error shown, editor/draft kept, no content or version changes.
  await view.select({ type: 'Tabs' }, 'skills')
  await view.press({ text: '编辑草稿' })
  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, VALID_EDIT, { replace: true })
  const contentBefore = backend.contents['global/thcli-overview']
  const versionsBefore = backend.versionsById['global/thcli-overview'].length
  await view.press({ text: '保存并应用修改（确认后执行）' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  backend.operationControl.executeError = hostError('action_failed', '模拟写入失败')
  await view.press({ text: '确认执行' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'operation.execute').length, 1)
  assert.ok(view.find({ text: /保存编辑修改失败：模拟写入失败/ }))
  assert.ok(view.find({ label: 'SKILL.md 内容（草稿编辑）' }))
  assert.equal(backend.contents['global/thcli-overview'], contentBefore)
  assert.equal(backend.versionsById['global/thcli-overview'].length, versionsBefore)
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('legacy pending proposals remain visible, publishable and discardable alongside direct operations', async () => {
  const { view, backend } = await mountPanel((b) => {
    b.handlers['proposal.create']({
      kind: 'rollback',
      skillId: 'global/thcli-overview',
      versionId: 'v1-aaaa',
      note: '旧版遗留提案'
    })
  })
  await view.select({ type: 'Tabs' }, 'proposals')
  await view.settled()
  assert.ok(view.find({ text: /待发布提案（仅历史遗留）/ }))
  assert.ok(view.find({ text: /回退技能：thcli-overview → v1（整目录还原）/ }))
  assert.ok(view.find({ text: /旧版遗留提案/ }))
  await view.press({ text: '发布提案' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /将发布待发布提案/ }))
  await view.press({ text: '确认执行' })
  await view.settled()
  const legacyPublishes = backend.calls.filter((call) => call.name === 'proposal.publish')
  assert.equal(legacyPublishes.length, 1)
  assert.deepEqual(legacyPublishes[0].input, { id: 'p-1', note: '旧版遗留提案' })
  assert.ok(view.find({ text: /已发布提案/ }))
  assert.ok(view.find({ text: /没有遗留待发布提案/ }))

  // Seed a legacy share proposal after mount, refresh, then discard it.
  backend.handlers['proposal.create']({
    kind: 'share',
    sourceId: 'global/thcli-overview',
    targetBotId: 'bot-2',
    mode: 'copy',
    note: '旧共享提案'
  })
  await view.press({ label: '刷新扫描' })
  await view.settled()
  await view.select({ type: 'Tabs' }, 'proposals')
  await view.press({ text: '丢弃提案' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /丢弃待发布提案/ }))
  await view.press({ text: '确认执行' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'proposal.discard').length, 1)
  assert.ok(view.find({ text: /已丢弃待发布提案/ }))
  assert.ok(view.find({ text: /没有遗留待发布提案/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
