// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type {
  CreateProposalInput,
  DiffResponse,
  ProposalKind,
  ProposalPreview,
  ProposalSummary,
  RefreshResult,
  Relation,
  SharingGroup,
  SkillDetail,
  SkillSummary,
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

const EDIT_DIFF = {
  identical: false,
  adds: 1,
  dels: 0,
  unified: '@@ -1,3 +1,4 @@\n # demo\n+草稿新增\n',
  truncated: false,
  lines: []
}

const VALID_EDIT = `---
name: thcli-overview
description: 总览与导航（修订）
---

# thcli-overview

请先阅读 thcli-shared 的公共协议。
新增内容。
`

function createBackend() {
  const calls: { name: string; input: unknown }[] = []
  const bots = [
    { id: 'bot-1', name: '开发主管', skillsDir: 'C:/fake/bots/bot-1/skills', hasSkillsDir: true },
    { id: 'bot-2', name: '调研员', skillsDir: 'C:/fake/bots/bot-2/skills', hasSkillsDir: false }
  ]
  const overviewVersions = [
    version('v1-aaaa', 'hash-overview-v1', 'baseline', '首次扫描：基线快照', 1_700_000_000_000, 'tree-overview-v1'),
    version(
      'v2-bbbb',
      'hash-overview-v2',
      'edit',
      '补充说明',
      1_700_000_100_000,
      'tree-global/thcli-overview'
    )
  ]
  const skills: SkillSummary[] = [
    summary({
      id: 'global/thcli-overview',
      name: 'thcli-overview',
      description: '总览与导航',
      hash: 'hash-overview-v2',
      versionCount: 2,
      latestVersionId: 'v2-bbbb',
      latestVersionAt: 1_700_000_100_000,
      activeVersionId: 'v2-bbbb',
      resourceCount: 1,
      mtimeMs: 1_700_000_100_000
    }),
    summary({
      id: 'global/thcli-shared',
      name: 'thcli-shared',
      description: '公共执行协议',
      resourceCount: 1,
      activeVersionId: 'v1-aaaa',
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
      activeVersionId: 'v1-aaaa'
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
      activeVersionId: 'v1-aaaa'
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
      activeVersionId: 'v1-aaaa'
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
      activeVersionId: 'v1-aaaa'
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
      activeVersionId: 'v1-aaaa'
    })
  ]

  const details: Record<string, SkillDetail> = {}
  for (const skill of skills) {
    details[skill.id] = {
      summary: clone(skill),
      content: `---\nname: ${skill.name}\ndescription: ${skill.description}\n---\n\n# ${skill.name}\n\n${skill.description}\n`,
      resources:
        skill.resourceCount > 0
          ? [{ path: 'scripts/common.sh', size: 20, hash: 'sha-common-resource', encoding: 'utf8' }]
          : [],
      versions: [
        version('v1-aaaa', skill.hash, 'baseline', '首次扫描：基线快照', 1_700_000_000_000, skill.treeHash)
      ],
      pendingChange: false,
      pendingDiff: null,
      pendingFileChanges: [],
      pendingResourcesChanged: false
    }
  }
  details['global/thcli-overview'] = {
    summary: clone(skills[0]),
    content:
      '---\nname: thcli-overview\ndescription: 总览与导航\n---\n\n# thcli-overview\n\n请先阅读 thcli-shared 的公共协议。\n',
    resources: [],
    versions: clone(overviewVersions),
    pendingChange: true,
    pendingDiff: {
      identical: false,
      adds: 1,
      dels: 0,
      unified: '@@ -1,3 +1,4 @@\n # thcli-overview\n \n 请先阅读 thcli-shared 的公共协议。\n+外部新增的一行\n',
      truncated: false,
      lines: []
    },
    pendingFileChanges: [
      {
        path: 'SKILL.md',
        type: 'modified',
        oldHash: 'hash-overview-v2',
        newHash: 'hash-overview-pending',
        oldSize: 120,
        newSize: 140,
        diff: {
          identical: false,
          adds: 1,
          dels: 0,
          unified: '@@ -1,3 +1,4 @@\n # thcli-overview\n \n 请先阅读 thcli-shared 的公共协议。\n+外部新增的一行\n',
          truncated: false,
          lines: []
        }
      }
    ],
    pendingResourcesChanged: false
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

  const state: RefreshResult = {
    skills,
    bots,
    proposals: [],
    sharing,
    relations,
    trash: [],
    warnings: [],
    scannedAt: 1_700_000_200_000,
    roots: { botsDir: 'C:/fake/bots', globalSkillsDir: 'C:/fake/skills' },
    baselineCreated: 0,
    externalRecorded: 0
  }

  const proposals: ProposalSummary[] = []
  let proposalCounter = 0

  const skillName = (id: string) => state.skills.find((skill) => skill.id === id)?.name ?? id
  const proposalTarget = (proposal: ProposalSummary): string | null => {
    if (proposal.kind === 'share') return proposal.sourceId
    if (proposal.kind === 'create') return null
    return proposal.skillId
  }

  function previewFor(input: CreateProposalInput): ProposalPreview {
    const base = {
      details: [] as string[],
      issues: [] as ProposalPreview['issues'],
      blocking: false,
      fileChanges: [] as ProposalPreview['fileChanges'],
      diff: null as ProposalPreview['diff'],
      stale: false,
      valid: true
    }
    if (input.kind === 'edit') {
      return {
        ...base,
        title: `编辑技能：${skillName(input.skillId)}（SKILL.md）`,
        description: '修改 SKILL.md；发布前自动快照当前整目录，发布只对新会话生效。',
        details: ['目标文件：C:/fake/SKILL.md'],
        fileChanges: [
          {
            path: 'SKILL.md',
            type: 'modified',
            oldHash: input.baseHash,
            newHash: 'hash-draft',
            oldSize: 120,
            newSize: input.content.length,
            diff: EDIT_DIFF
          }
        ],
        diff: EDIT_DIFF
      }
    }
    if (input.kind === 'create') {
      const content =
        input.content ??
        `---\nname: ${input.name ?? input.dirName}\ndescription: ${input.description ?? ''}\n---\n\n# ${input.name ?? input.dirName}\n`
      const blocking = !content.includes('name:')
      return {
        ...base,
        title: `新建技能：${input.name ?? input.dirName}（全局技能目录）`,
        description: '创建新的技能目录与 SKILL.md 并记录初始版本；新建即生效，仅对新会话生效。',
        details: [`目标目录：C:/fake/skills/${input.dirName}`],
        issues: blocking
          ? [{ level: 'error', code: 'frontmatter-missing', message: '缺少有效的 YAML frontmatter。' }]
          : [],
        blocking,
        valid: !blocking,
        fileChanges: [{ path: 'SKILL.md', type: 'added', newHash: 'hash-new', newSize: content.length }],
        contentPreview: content
      }
    }
    if (input.kind === 'share') {
      const modeLabel = input.mode === 'symlink' ? '软链接' : '复制'
      return {
        ...base,
        title: `共享技能：${skillName(input.sourceId)} → bot「${input.targetBotId}」（${modeLabel}）`,
        description: '共享会写入目标 bot 的生效目录（仅对新会话生效），并记录来源与导入版本。',
        details: [input.mode === 'symlink' ? '创建目录软链接' : '复制文件到目标 bot'],
        fileChanges:
          input.mode === 'copy'
            ? [{ path: 'SKILL.md', type: 'added', newHash: 'hash-import', newSize: 120 }]
            : []
      }
    }
    if (input.kind === 'disable') {
      return {
        ...base,
        title: `停用技能：${skillName(input.skillId)}（移动到禁用目录）`,
        description: '把整个技能目录移动到独立的禁用目录（不被扫描加载）；发布前自动快照当前整目录。',
        details: ['禁用目录：C:/fake/skills-disabled/' + skillName(input.skillId)]
      }
    }
    if (input.kind === 'enable') {
      return {
        ...base,
        title: `启用技能：${skillName(input.skillId)}（移回生效目录）`,
        description: '把整个技能目录从禁用目录移回生效目录并记录启用版本（仅对新会话生效）。',
        details: ['生效目录：C:/fake/skills/' + skillName(input.skillId)]
      }
    }
    if (input.kind === 'delete') {
      return {
        ...base,
        title: `删除技能：${skillName(input.skillId)}（移入回收站）`,
        description: '不硬删除：把整个技能目录移动到回收站（.trash）并保留版本历史。',
        details: ['回收站目录：C:/fake/skills/.trash']
      }
    }
    if (input.kind === 'rollback') {
      return {
        ...base,
        title: `回退技能：${skillName(input.skillId)} → v1（整目录还原）`,
        description: '回退会先自动快照当前整棵目录，再把 SKILL.md 与全部资源文件还原到该版本。',
        details: ['目标版本：v1'],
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
              truncated: false,
              lines: []
            }
          }
        ]
      }
    }
    return {
      ...base,
      title: '恢复技能：已删除技能（从回收站）',
      description: '把回收站中的整个技能目录移回原位置并记录恢复版本；仅对新会话生效。',
      details: ['恢复到原位置']
    }
  }

  const refreshSummaryCounts = (): SkillSummary[] => {
    const counts = new Map<string, number>()
    for (const proposal of proposals) {
      const target = proposalTarget(proposal)
      if (target) counts.set(target, (counts.get(target) ?? 0) + 1)
    }
    return state.skills.map((skill) => ({
      ...skill,
      pendingProposalCount: counts.get(skill.id) ?? 0
    }))
  }

  const pushOperationVersion = (skillId: string, origin: VersionSummary['origin'], note: string) => {
    const detail = details[skillId]
    if (!detail) return undefined
    const id = `v${detail.versions.length + 1}-${origin}`
    const v = version(id, detail.summary.hash, origin, note, 1_700_001_000_000, detail.summary.treeHash)
    detail.versions.push(v)
    detail.summary.versionCount = detail.versions.length
    detail.summary.latestVersionId = id
    detail.summary.latestVersionAt = v.at
    detail.summary.activeVersionId = id
    return id
  }

  const handlers = {
    'skills.refresh': () => {
      calls.push({ name: 'skills.refresh', input: undefined })
      const skillsNow = refreshSummaryCounts()
      for (const skill of skillsNow) {
        const detail = details[skill.id]
        if (detail) detail.summary.pendingProposalCount = skill.pendingProposalCount
      }
      return clone({ ...state, skills: skillsNow, proposals })
    },
    'skills.detail': (input: { id: string }) => {
      calls.push({ name: 'skills.detail', input: clone(input) })
      const detail = details[input.id]
      if (!detail) throw new Error(`找不到技能 ${input.id}`)
      const count = proposals.filter((proposal) => proposalTarget(proposal) === input.id).length
      detail.summary.pendingProposalCount = count
      return clone(detail)
    },
    'proposal.create': (input: CreateProposalInput) => {
      calls.push({ name: 'proposal.create', input: clone(input) })
      const note = typeof input.note === 'string' ? input.note : ''
      if (input.kind === 'edit') {
        const existing = proposals.findIndex(
          (proposal) => proposal.kind === 'edit' && proposal.skillId === input.skillId
        )
        const id = existing >= 0 ? proposals[existing].id : `p-${++proposalCounter}`
        const proposal = {
          id,
          createdAt: 1_700_001_000_000 + proposalCounter,
          note,
          ...input,
          preview: previewFor(input)
        } as ProposalSummary
        if (existing >= 0) proposals[existing] = proposal
        else proposals.unshift(proposal)
        return { id }
      }
      const id = `p-${++proposalCounter}`
      const proposal = {
        id,
        createdAt: 1_700_001_000_000 + proposalCounter,
        note,
        ...input,
        preview: previewFor(input)
      } as ProposalSummary
      proposals.unshift(proposal)
      return { id }
    },
    'proposal.discard': (input: { id: string }) => {
      calls.push({ name: 'proposal.discard', input: clone(input) })
      const index = proposals.findIndex((proposal) => proposal.id === input.id)
      if (index >= 0) proposals.splice(index, 1)
      return { id: input.id }
    },
    'proposal.publish': (
      input: { id: string; note?: string }
    ): { id: string; kind: ProposalKind; versionId?: string; backupVersionId?: string; message: string } => {
      calls.push({ name: 'proposal.publish', input: clone(input) })
      const index = proposals.findIndex((proposal) => proposal.id === input.id)
      if (index < 0) throw new Error('找不到待发布提案')
      const proposal = proposals[index]
      proposals.splice(index, 1)
      const note = (input.note ?? proposal.note ?? '').trim()
      if (proposal.kind === 'edit') {
        const detail = details[proposal.skillId]
        if (detail) {
          detail.content = proposal.content
          detail.summary.hash = 'hash-draft'
          detail.summary.treeHash = 'tree-published'
          detail.pendingChange = false
          detail.pendingDiff = null
          detail.pendingFileChanges = []
          const id = `v${detail.versions.length + 1}-publish`
          const v = version(id, 'hash-draft', 'publish', note || '发布草稿', 1_700_001_000_000, 'tree-published')
          detail.versions.push(v)
          detail.summary.versionCount = detail.versions.length
          detail.summary.latestVersionId = id
          detail.summary.latestVersionAt = v.at
          detail.summary.activeVersionId = id
          const row = state.skills.find((skill) => skill.id === proposal.skillId)
          if (row) {
            row.hash = detail.summary.hash
            row.treeHash = detail.summary.treeHash
            row.versionCount = detail.versions.length
            row.latestVersionId = id
            row.activeVersionId = id
          }
          return { id: proposal.id, kind: 'edit', versionId: id, message: '编辑草稿已发布到生效目录' }
        }
      }
      if (proposal.kind === 'disable' || proposal.kind === 'enable') {
        const enabled = proposal.kind === 'enable'
        const row = state.skills.find((skill) => skill.id === proposal.skillId)
        const detail = details[proposal.skillId]
        if (row) {
          row.enabled = enabled
          row.disabledLocation = enabled ? undefined : 'disabled-dir'
          if (!enabled) row.dirPath = `C:/fake/skills-disabled/${row.name}`
        }
        if (detail) {
          detail.summary.enabled = enabled
          detail.summary.disabledLocation = enabled ? undefined : 'disabled-dir'
        }
        const versionId = pushOperationVersion(proposal.skillId, proposal.kind, enabled ? '启用：移回生效目录' : '停用：移动到禁用目录')
        return {
          id: proposal.id,
          kind: proposal.kind,
          versionId,
          message: enabled
            ? `已启用：C:/fake/skills/${skillName(proposal.skillId)}`
            : `已停用并移入禁用目录：C:/fake/skills-disabled/${skillName(proposal.skillId)}`
        }
      }
      if (proposal.kind === 'delete') {
        const idx = state.skills.findIndex((skill) => skill.id === proposal.skillId)
        const row = idx >= 0 ? state.skills[idx] : undefined
        if (idx >= 0) state.skills.splice(idx, 1)
        delete details[proposal.skillId]
        state.trash.unshift({
          trashId: 'trash-1',
          skillId: proposal.skillId,
          name: row?.name ?? proposal.skillId,
          originalPath: row?.dirPath ?? '',
          trashPath: 'C:/fake/skills/.trash/item',
          at: 1_700_001_000_000
        })
        return { id: proposal.id, kind: 'delete', versionId: 'v-delete', message: '已移入回收站（trash-1），可在回收站恢复' }
      }
      if (proposal.kind === 'rollback') {
        return { id: proposal.id, kind: 'rollback', versionId: 'v-rollback', message: '已回退到 v1（整目录还原）' }
      }
      if (proposal.kind === 'share') {
        return {
          id: proposal.id,
          kind: 'share',
          versionId: 'v-import',
          message: `已共享为 bot/${proposal.targetBotId}/${skillName(proposal.sourceId)}（${proposal.mode === 'symlink' ? '软链接' : '复制'}）`
        }
      }
      if (proposal.kind === 'create') {
        return { id: proposal.id, kind: 'create', versionId: 'v-create', message: `已新建技能 global/${proposal.dirName}` }
      }
      return { id: proposal.id, kind: 'restore', versionId: 'v-restore', message: '已恢复技能 global/source-skill' }
    },
    'history.diff': (input: { id: string; from: string; to: string }): DiffResponse => {
      calls.push({ name: 'history.diff', input: clone(input) })
      const skillDiff = {
        identical: false,
        adds: 1,
        dels: 1,
        unified: '@@ -1,3 +1,3 @@\n # thcli-overview\n-旧的一行\n+新的一行\n',
        truncated: false,
        lines: []
      }
      return {
        fromLabel: 'v1（hash-ove）',
        toLabel: 'v2（hash-ove）',
        fromHash: 'hash-overview-v1',
        toHash: 'hash-overview-v2',
        diff: skillDiff,
        fileChanges: [
          {
            path: 'SKILL.md',
            type: 'modified',
            oldHash: 'hash-overview-v1',
            newHash: 'hash-overview-v2',
            oldSize: 100,
            newSize: 110,
            diff: skillDiff
          },
          { path: 'scripts/common.sh', type: 'added', newHash: 'sha-script', newSize: 32 }
        ]
      }
    },
    'history.annotate': (input: { id: string; versionId: string; note: string }) => {
      calls.push({ name: 'history.annotate', input: clone(input) })
      return {
        version: version(
          input.versionId,
          'hash-overview-v2',
          'edit',
          input.note,
          1_700_000_100_000,
          'tree-global/thcli-overview'
        )
      }
    },
    'history.recordCurrent': (input: { id: string; note: string }) => {
      calls.push({ name: 'history.recordCurrent', input: clone(input) })
      return {
        version: version(
          'v3-manual',
          'hash-manual',
          'manual',
          input.note || '记录当前目录内容',
          1_700_000_400_000,
          'tree-global/thcli-overview'
        )
      }
    }
  }

  return { state, details, calls, handlers, relations, sharing, bots, skills, proposals }
}

async function mountPanel() {
  const backend = createBackend()
  const host = mockHost({ requests: backend.handlers })
  const view = await mount(panel, { host })
  await view.settled()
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
  await view.settled()
  assert.ok(view.find({ text: /已生成待发布提案（编辑草稿）/ }))
  assert.ok(view.find({ text: /该技能的待发布提案/ }))
  assert.ok(view.find({ text: /编辑技能：thcli-overview（SKILL\.md）/ }))
  assert.ok(view.find({ text: /可发布/ }))
  assert.ok(view.find({ text: /文件级差异预览/ }))
  assert.equal(view.find({ label: 'SKILL.md 内容（草稿编辑）' }), null)

  // Publishing opens the confirmation card with preview; nothing sent until confirmed.
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)
  await view.press({ text: '发布提案' })
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /将发布待发布提案/ }))
  assert.ok(view.find({ text: /发布只对新会话生效/ }))
  assert.equal(backend.calls.some((call) => call.name === 'proposal.publish'), false)

  await view.press({ text: '确认执行' })
  const publishes = backend.calls.filter((call) => call.name === 'proposal.publish')
  assert.equal(publishes.length, 1)
  assert.deepEqual(publishes[0].input, { id: 'p-1', note: '测试保存' })
  await view.settled()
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
  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, '# 没有 frontmatter 的内容\n', {
    replace: true
  })
  assert.ok(view.find({ text: /缺少有效的 YAML frontmatter/ }))

  await view.press({ text: '保存为待发布草稿' })
  assert.equal(backend.calls.some((call) => call.name === 'proposal.create'), false)
  assert.ok(view.find({ text: /未通过风险检查/ }))
  assert.ok(view.find({ label: 'SKILL.md 内容（草稿编辑）' }))

  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, VALID_EDIT, { replace: true })
  await view.press({ text: '保存为待发布草稿' })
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
  const creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.equal(creates.length, 1)
  assert.deepEqual(creates[0].input, { kind: 'enable', skillId: 'global/old-skill' })
  await view.settled()
  // Creating an enable proposal jumps to the pending-proposals tab.
  assert.ok(view.find({ text: /启用技能：old-skill（移回生效目录）/ }))
  assert.ok(view.find({ text: /可发布/ }))

  await view.press({ text: '发布提案' })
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
  let creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.deepEqual(creates[0].input, { kind: 'disable', skillId: 'global/thcli-overview' })
  await view.settled()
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
  creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.deepEqual(creates[creates.length - 1].input, {
    kind: 'delete',
    skillId: 'global/thcli-overview'
  })
  await view.settled()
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
  creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.deepEqual(creates[creates.length - 1].input, {
    kind: 'rollback',
    skillId: 'global/thcli-overview',
    versionId: 'v1-aaaa'
  })
  await view.settled()
  assert.ok(view.find({ text: /回退技能：thcli-overview → v1（整目录还原）/ }))
  assert.ok(view.find({ text: /文件级差异预览/ }))

  // Publish the rollback proposal through confirmation.
  await view.press({ text: '发布提案' })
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
  creates = backend.calls.filter((call) => call.name === 'proposal.create')
  const createInput = creates[creates.length - 1].input as { kind: string; dirName: string }
  assert.equal(createInput.kind, 'create')
  assert.equal(createInput.dirName, 'new-skill')
  await view.settled()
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
  creates = backend.calls.filter((call) => call.name === 'proposal.create')
  assert.deepEqual(creates[creates.length - 1].input, {
    kind: 'share',
    sourceId: 'global/thcli-overview',
    targetBotId: 'bot-2',
    mode: 'symlink'
  })
  await view.settled()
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
    to: 'v2-bbbb'
  })
  assert.ok(view.find({ text: /修改文件 1/ }))
  assert.ok(view.find({ text: /新增文件 1/ }))
  assert.ok(view.find({ text: /scripts\/common\.sh/ }))
  assert.ok(view.find({ text: /\+1/ }))
  const diffView = view.find({ type: 'CodeView' })
  assert.match(String(diffView?.props.label ?? ''), /SKILL\.md/)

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
