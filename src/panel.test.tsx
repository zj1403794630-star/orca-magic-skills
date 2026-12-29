// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type {
  CreateProposalInput,
  DiffResponse,
  DiffResult,
  FileChange,
  FileContentChunk,
  ImportInspection,
  ImportSourceKind,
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

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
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
      return {
        summary: {
          title: `编辑技能：${skillName(input.skillId)}（SKILL.md）`,
          description: '修改 SKILL.md；发布前自动快照当前整目录，发布只对新会话生效。',
          details: ['目标文件：C:/fake/SKILL.md'],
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
    return {
      summary: {
        title: '恢复技能：已删除技能（从回收站）',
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

  const handlers = {
    'skills.refresh': (): RefreshResult => {
      calls.push({ name: 'skills.refresh', input: undefined })
      return clone(buildSnapshot())
    },
    'skills.detail': (input: { id: string }): SkillDetail => {
      calls.push({ name: 'skills.detail', input: clone(input) })
      const row = skillList.find((skill) => skill.id === input.id)
      if (!row) throw hostError('not_found', `找不到技能 ${input.id}`)
      const pending = pendings[input.id]
      const allResources = resources[input.id] ?? []
      const first = allResources.slice(0, 30)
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
        pendingResourcesChanged: pending?.pendingResourcesChanged ?? false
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
    ): { id: string; kind: ProposalKind; versionId?: string; backupVersionId?: string; message: string } => {
      calls.push({ name: 'proposal.publish', input: clone(input) })
      const index = proposalStore.findIndex((stored) => stored.id === input.id)
      if (index < 0) throw hostError('not_found', '找不到待发布提案')
      const stored = proposalStore[index]
      proposalStore.splice(index, 1)
      const proposal = stored.input
      const note = (input.note ?? proposal.note ?? '').trim()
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
          return { id: stored.id, kind: 'edit', versionId: id, message: '编辑草稿已发布到生效目录' }
        }
      }
      if (proposal.kind === 'disable' || proposal.kind === 'enable') {
        const enabled = proposal.kind === 'enable'
        const row = skillList.find((skill) => skill.id === proposal.skillId)
        if (row) {
          row.enabled = enabled
          row.disabledLocation = enabled ? undefined : 'disabled-dir'
          if (!enabled) row.dirPath = `C:/fake/skills-disabled/${row.name}`
        }
        const versionId = pushOperationVersion(
          proposal.skillId,
          proposal.kind,
          enabled ? '启用：移回生效目录' : '停用：移动到禁用目录'
        )
        return {
          id: stored.id,
          kind: proposal.kind,
          versionId,
          message: enabled
            ? `已启用：C:/fake/skills/${skillName(proposal.skillId)}`
            : `已停用并移入禁用目录：C:/fake/skills-disabled/${skillName(proposal.skillId)}`
        }
      }
      if (proposal.kind === 'delete') {
        const idx = skillList.findIndex((skill) => skill.id === proposal.skillId)
        const row = idx >= 0 ? skillList[idx] : undefined
        if (idx >= 0) skillList.splice(idx, 1)
        delete contents[proposal.skillId]
        delete resources[proposal.skillId]
        delete pendings[proposal.skillId]
        trash.unshift({
          trashId: 'trash-1',
          skillId: proposal.skillId,
          name: row?.name ?? proposal.skillId,
          originalPath: row?.dirPath ?? '',
          trashPath: 'C:/fake/skills/.trash/item',
          at: 1_700_001_000_000
        })
        return { id: stored.id, kind: 'delete', versionId: 'v-delete', message: '已移入回收站（trash-1），可在回收站恢复' }
      }
      if (proposal.kind === 'rollback') {
        return { id: stored.id, kind: 'rollback', versionId: 'v-rollback', message: '已回退到 v1（整目录还原）' }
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
          id: stored.id,
          kind: 'import',
          versionId: 'v-import',
          message: `已导入技能 ${importedName}（2 个文件）`
        }
      }
      if (proposal.kind === 'share') {
        return {
          id: stored.id,
          kind: 'share',
          versionId: 'v-import',
          message: `已共享为 bot/${proposal.targetBotId}/${skillName(proposal.sourceId)}（${proposal.mode === 'symlink' ? '软链接' : '复制'}）`
        }
      }
      if (proposal.kind === 'create') {
        return { id: stored.id, kind: 'create', versionId: 'v-create', message: `已新建技能 global/${proposal.dirName}` }
      }
      return { id: stored.id, kind: 'restore', versionId: 'v-restore', message: '已恢复技能 global/source-skill' }
    },
    'history.diff': (
      input: { id: string; from: string; to: string; fileOffset?: number; fileLimit?: number }
    ): DiffResponse => {
      calls.push({ name: 'history.diff', input: clone(input) })
      const skillDiff: DiffResult = {
        identical: false,
        adds: 1,
        dels: 1,
        unified: '@@ -1,3 +1,3 @@\n # thcli-overview\n-旧的一行\n+新的一行\n',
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
        { path: 'scripts/common.sh', type: 'added', newHash: 'sha-script', newSize: 32 }
      ]
      const offset = input.fileOffset ?? 0
      const fileLimit = input.fileLimit ?? 15
      const page = allFiles.slice(offset, offset + fileLimit)
      return {
        fromLabel: 'v1（hash-ove）',
        toLabel: 'v2（hash-ove）',
        fromHash: 'hash-overview-v1',
        toHash: 'hash-overview-v2',
        diff: skillDiff,
        fileChanges: clone(page),
        fileStats: { added: 1, modified: 1, removed: 0 },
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
    }
  }

  return { calls, handlers, skillList, pickResults, pickErrors }
}

async function mountPanel() {
  const backend = createBackend()
  const host = mockHost({ requests: backend.handlers })
  const view = await mount(panel, { host })
  for (let i = 0; i < 3; i++) await view.settled()
  return { view, backend }
}

test('loads active and disabled areas, shows pending state and switches tabs', async () => {
  const { view, backend } = await mountPanel()

  assert.ok(view.find({ text: /7 个技能/ }))
  // Main list only lists active (enabled) skills; disabled ones live in their own area.
  assert.equal(view.findAll({ type: 'ListItem' }).length, 5)
  assert.ok(view.find({ text: /已停用技能/ }))
  assert.ok(view.find({ text: /old-skill/ }))
  assert.ok(view.find({ text: /legacy-skill/ }))
  assert.ok(view.find({ text: /旧停用文件/ }))
  assert.equal(view.findAll({ text: '一键移回启用（生成提案）' }).length, 2)

  assert.ok(view.find({ text: /SKILL\.md 内容/ }))
  assert.ok(view.find({ text: /当前生效版本/ }))
  assert.ok(view.find({ text: /待发布提案：无/ }))
  assert.equal(backend.calls[0].name, 'skills.refresh')

  await view.select({ type: 'Tabs' }, 'proposals')
  assert.ok(view.find({ text: /没有待发布提案/ }))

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

test('editing creates an edit proposal; publishing needs confirmation with risk and diff preview', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '编辑草稿' })
  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, VALID_EDIT, { replace: true })
  await view.type({ label: '变更说明' }, '测试保存')
  assert.ok(view.find({ text: /风险检查通过/ }))

  await view.press({ text: '保存为待发布草稿' })
  await view.settled()
  const creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.equal(creates.length, 1)
  assert.deepEqual(creates[0].input, {
    kind: 'edit',
    skillId: 'global/thcli-overview',
    baseHash: 'hash-overview-v2',
    baseTreeHash: 'tree-global/thcli-overview',
    content: VALID_EDIT,
    note: '测试保存'
  })
  // Creating a proposal does not open a publish confirmation, and the editor closes.
  assert.equal(view.find({ text: /确认操作/ }), null)
  assert.ok(view.find({ text: /已生成待发布提案（编辑草稿）/ }))
  assert.ok(view.find({ text: /该技能的待发布提案/ }))
  assert.ok(view.find({ text: /编辑技能：thcli-overview（SKILL\.md）/ }))
  assert.ok(view.find({ text: /可发布/ }))
  assert.equal(view.find({ label: 'SKILL.md 内容（草稿编辑）' }), null)

  // Heavy file-level preview is loaded lazily on demand.
  assert.equal(view.find({ text: /文件级差异预览/ }), null)
  await view.press({ text: '加载文件级预览' })
  await view.settled()
  assert.ok(view.find({ text: /文件级差异预览/ }))
  const previewCalls = backend.calls.filter((call) => call.name === 'proposal.preview')
  assert.equal(previewCalls.length, 1)
  assert.deepEqual(previewCalls[0].input, { id: 'p-1', fileOffset: 0, fileLimit: 15 })
  const previewDiff = view.findAll({ type: 'CodeView' }).find((node) =>
    String(node.props.label ?? '').includes('SKILL.md')
  )
  assert.match(String(previewDiff?.props.code ?? ''), /\+草稿新增/)

  // Publishing opens the confirmation card with preview; nothing sent until confirmed.
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)
  await view.press({ text: '发布提案' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /将发布待发布提案/ }))
  assert.ok(view.find({ text: /发布只对新会话生效/ }))
  assert.ok(view.find({ text: /文件级差异预览/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)

  await view.press({ text: '确认执行' })
  await view.settled()
  const publishes = backend.calls.filter((call) => call.name === 'proposal.publish')
  assert.equal(publishes.length, 1)
  assert.deepEqual(publishes[0].input, { id: 'p-1', note: '测试保存' })
  assert.ok(view.find({ text: /已发布提案/ }))
  assert.ok(view.find({ text: /发布只对新会话生效/ }))
  assert.equal(view.find({ text: /该技能的待发布提案/ }), null)
  assert.ok(view.find({ text: /当前生效版本/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('live risk checks block creating an edit proposal', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '编辑草稿' })
  await view.settled()
  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, '# 没有 frontmatter 的内容\n', {
    replace: true
  })
  assert.ok(view.find({ text: /缺少有效的 YAML frontmatter/ }))

  await view.press({ text: '保存为待发布草稿' })
  await view.settled()
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.ok(view.find({ text: /未通过风险检查/ }))
  assert.ok(view.find({ label: 'SKILL.md 内容（草稿编辑）' }))

  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, VALID_EDIT, { replace: true })
  await view.press({ text: '保存为待发布草稿' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'proposal.create').length, 1)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('disabled skills area can view a disabled skill and one-click generate an enable proposal', async () => {
  const { view, backend } = await mountPanel()

  const viewButtons = view.findAll({ text: '查看' })
  assert.equal(viewButtons.length, 2)
  await view.press(viewButtons[0])
  await view.settled()
  assert.ok(view.find({ text: /已停用/ }))
  assert.ok(view.find({ text: /当前记录版本/ }))
  assert.ok(view.find({ text: /不在生效目录中/ }))
  assert.ok(view.find({ text: /启用（生成提案）/ }))

  await view.select({ type: 'Tabs' }, 'skills')
  const enableButtons = view.findAll({ text: '一键移回启用（生成提案）' })
  assert.equal(enableButtons.length, 2)
  await view.press(enableButtons[0])
  await view.settled()
  const creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.equal(creates.length, 1)
  assert.deepEqual(creates[0].input, { kind: 'enable', skillId: 'global/old-skill' })
  // Creating an enable proposal jumps to the pending-proposals tab.
  assert.ok(view.find({ text: /启用技能：old-skill（移回生效目录）/ }))
  assert.ok(view.find({ text: /可发布/ }))

  await view.press({ text: '发布提案' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  await view.press({ text: '确认执行' })
  await view.settled()
  const publishes = backend.calls.filter((call) => call.name === 'proposal.publish')
  assert.equal(publishes.length, 1)
  assert.deepEqual(publishes[0].input, { id: 'p-1', note: '' })
  assert.ok(view.find({ text: /已发布提案/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('disable, delete, rollback and share generate proposals; discard and blocking previews work', async () => {
  const { view, backend } = await mountPanel()

  // Disable generates a proposal; no confirm card until publish; discard removes it.
  await view.press({ text: '停用（生成提案）' })
  await view.settled()
  let creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.deepEqual(creates[0].input, { kind: 'disable', skillId: 'global/thcli-overview' })
  assert.ok(view.find({ text: /停用技能：thcli-overview（移动到禁用目录）/ }))
  assert.equal(view.find({ text: /确认操作/ }), null)

  await view.press({ text: '丢弃提案' })
  assert.ok(view.find({ text: /确认操作/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.discard'), false)
  await view.press({ text: '确认执行' })
  await view.settled()
  const discards = backend.calls.filter((call) => call.name === 'proposal.discard')
  assert.equal(discards.length, 1)
  assert.deepEqual(discards[0].input, { id: 'p-1' })
  assert.ok(view.find({ text: /已丢弃待发布提案/ }))
  assert.equal(view.find({ text: /停用技能：thcli-overview/ }), null)

  // Delete generates a proposal.
  await view.press({ text: '删除（生成提案）' })
  await view.settled()
  creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.deepEqual(creates[creates.length - 1].input, {
    kind: 'delete',
    skillId: 'global/thcli-overview'
  })
  assert.ok(view.find({ text: /删除技能：thcli-overview（移入回收站）/ }))
  await view.press({ text: '丢弃提案' })
  await view.press({ text: '确认执行' })
  await view.settled()

  // History rollback button generates a rollback proposal (switches to pending tab).
  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /检测到未记录的修改/ }))
  const rollbackButtons = view.findAll({ text: '回退到此版本（生成提案）' })
  assert.equal(rollbackButtons.length, 2)
  assert.equal(rollbackButtons[0].disabled, true) // v2 matches the current tree
  await view.press(rollbackButtons[1])
  await view.settled()
  creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.deepEqual(creates[creates.length - 1].input, {
    kind: 'rollback',
    skillId: 'global/thcli-overview',
    versionId: 'v1-aaaa'
  })
  assert.ok(view.find({ text: /回退技能：thcli-overview → v1（整目录还原）/ }))

  // Full preview is lazy; loading it shows file-level diff details.
  await view.press({ text: '加载文件级预览' })
  await view.settled()
  assert.ok(view.find({ text: /文件级差异预览/ }))
  assert.ok(view.find({ text: /scripts\/common\.sh/ }))

  // Publish the rollback proposal through confirmation.
  await view.press({ text: '发布提案' })
  await view.settled()
  await view.press({ text: '确认执行' })
  await view.settled()
  const rollbackPublish = backend.calls.filter((call) => call.name === 'proposal.publish').at(-1)
  assert.ok(rollbackPublish)
  assert.ok(view.find({ text: /已回退到 v1/ }))

  // Create form generates a create proposal; risky content preview is blocking.
  await view.select({ type: 'Tabs' }, 'skills')
  await view.press({ text: '新建技能' })
  await view.type({ label: '目录名' }, 'new-skill')
  await view.type({ label: '技能名称' }, '新技能')
  await view.type({ label: '初始内容（可选）' }, '# no frontmatter\n')
  await view.press({ text: '生成新建提案' })
  await view.settled()
  creates = backend.calls.filter((call) => call.name === 'proposal.create')
  const createInput = creates[creates.length - 1].input as { kind: string; dirName: string }
  assert.equal(createInput.kind, 'create')
  assert.equal(createInput.dirName, 'new-skill')
  assert.ok(view.find({ text: /阻止发布/ }))
  const blockedPublish = view.find({ text: '发布提案' })
  assert.equal(blockedPublish?.disabled, true)
  await view.press({ text: '丢弃提案' })
  await view.press({ text: '确认执行' })
  await view.settled()

  // Sharing form generates a share proposal.
  await view.select({ type: 'Tabs' }, 'sharing')
  await view.select({ label: '源技能' }, 'global/thcli-overview')
  await view.select({ label: '目标 bot' }, 'bot-2')
  await view.press({ text: '生成共享提案' })
  await view.settled()
  creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.deepEqual(creates[creates.length - 1].input, {
    kind: 'share',
    sourceId: 'global/thcli-overview',
    targetBotId: 'bot-2',
    mode: 'symlink'
  })
  assert.ok(view.find({ text: /共享技能：thcli-overview → bot「bot-2」（软链接）/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('history diff shows file-level changes and SKILL.md line diff', async () => {
  const { view, backend } = await mountPanel()

  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()
  assert.ok(view.find({ text: /版本时间线/ }))
  assert.ok(view.find({ text: /补充说明/ }))

  await view.press({ text: '显示差异' })
  await view.settled()
  const diffCall = backend.calls.find((call) => call.name === 'history.diff')
  assert.deepEqual(diffCall?.input, {
    id: 'global/thcli-overview',
    from: 'v1-aaaa',
    to: 'v2-bbbb',
    fileOffset: 0,
    fileLimit: 15
  })
  assert.ok(view.find({ text: /修改文件 1/ }))
  assert.ok(view.find({ text: /新增文件 1/ }))
  assert.ok(view.find({ text: /scripts\/common\.sh/ }))
  assert.ok(view.find({ text: /\+1/ }))
  const diffView = view.findAll({ type: 'CodeView' }).find((node) =>
    String(node.props.label ?? '').includes('SKILL.md')
  )
  assert.ok(diffView)
  assert.match(String(diffView?.props.code ?? ''), /\+新的一行/)

  await view.press({ text: '重新检测与最新快照的差异' })
  await view.settled()
  assert.ok(view.find({ text: /检测到未记录的修改/ }))
  assert.ok(view.find({ text: /记录为新版本/ }))
  assert.deepEqual(view.errors, [])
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
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))
  assert.equal(view.findAll({ type: 'ListItem' }).length, 3)

  // Selecting a visible bot skill shows its detail, then switching back to global clears it.
  await view.press({ type: 'ListItem', label: 'local-a' })
  await view.settled()
  assert.ok(view.find({ text: /技能详情：local-a/ }))
  await view.select({ label: '来源筛选' }, 'global')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：local-a/ }), null)
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))

  // Search hiding the selected skill clears the selection, and clearing the search does not revive it.
  await view.press({ type: 'ListItem', label: 'thcli-overview' })
  await view.settled()
  assert.ok(view.find({ text: /技能详情：thcli-overview/ }))
  await view.type({ label: '搜索技能' }, 'shared')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：thcli-overview/ }), null)
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))
  await view.type({ label: '搜索技能' }, '', { replace: true })
  await view.settled()
  assert.equal(view.find({ text: /技能详情：thcli-overview/ }), null)
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('disabled skill selection, close button and refresh respect the visible filter', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '关闭详情' })
  assert.equal(view.find({ text: /技能详情：/ }), null)
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))

  // Viewing a disabled skill from the disabled area still shows detail while it matches the filter.
  await view.press(view.findAll({ text: '查看' })[0])
  await view.settled()
  assert.ok(view.find({ text: /技能详情：old-skill/ }))
  await view.select({ label: '来源筛选' }, 'bot:bot-1')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：old-skill/ }), null)
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))

  // A matching disabled skill can be viewed; searching it out clears the selection.
  await view.select({ label: '来源筛选' }, 'global')
  await view.settled()
  await view.press(view.findAll({ text: '查看' })[0])
  await view.settled()
  assert.ok(view.find({ text: /技能详情：old-skill/ }))
  await view.type({ label: '搜索技能' }, 'thcli')
  await view.settled()
  assert.equal(view.find({ text: /技能详情：old-skill/ }), null)
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))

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
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))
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
  assert.ok(view.find({ text: /从上方选择技能查看详情/ }))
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
test('import flow: choose bot, pick folder, preview, create proposal and publish', async () => {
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

  const importButton = view.find({ text: '导入（生成待发布提案）' })
  assert.ok(importButton)
  assert.equal(importButton.disabled, false)
  await view.press(importButton)
  await view.settled()
  const creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.equal(creates.length, 1)
  assert.deepEqual(creates[0].input, {
    kind: 'import',
    sourcePath: 'C:/incoming/demo-skill',
    scope: 'bot',
    botId: 'bot-2'
  })
  // Creating an import proposal jumps to the pending tab and lists it there.
  assert.ok(view.find({ text: /已生成待发布提案（导入技能）/ }))
  assert.ok(view.find({ text: /导入技能：demo-skill（bot「调研员」）/ }))
  assert.ok(view.find({ text: /可发布/ }))

  await view.press({ text: '发布提案' })
  await view.settled()
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /发布只对新会话生效/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)
  await view.press({ text: '确认执行' })
  await view.settled()
  const publishes = backend.calls.filter((call) => call.name === 'proposal.publish')
  assert.equal(publishes.length, 1)
  assert.deepEqual(publishes[0].input, { id: 'p-1', note: '' })
  assert.ok(view.find({ text: /已发布提案：已导入技能 demo-skill（2 个文件）/ }))
  // The published skill appears in the list and its detail shows the recorded import source.
  await view.select({ type: 'Tabs' }, 'skills')
  await view.settled()
  assert.ok(view.find({ text: /从本地目录导入/ }))
  const importedRow = view
    .findAll({ type: 'ListItem' })
    .find((node) => String(node.props.title ?? '') === 'demo-skill')
  assert.ok(importedRow)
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

  await view.press({ text: '导入（生成待发布提案）' })
  await view.settled()
  const creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.equal(creates.length, 1)
  assert.deepEqual(creates[0].input, {
    kind: 'import',
    sourcePath: 'C:/incoming/demo-skill.zip',
    scope: 'global'
  })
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
  const blockedImport = view.find({ text: '导入（生成待发布提案）' })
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
  const failedImport = view.find({ text: '导入（生成待发布提案）' })
  assert.ok(failedImport)
  assert.equal(failedImport.disabled, true)
  assert.equal(backend.calls.filter((call) => call.name === 'proposal.create').length, 0)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
