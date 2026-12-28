// `orca plugin test .` runs this in Node with the same runtime and checks Orca uses.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type {
  DiffResponse,
  DraftInfo,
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
  treeHash = `tree-${id}`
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
    size: 120,
    mtimeMs: 1_700_000_000_000,
    resourceCount: 0,
    versionCount: 1,
    changedSinceSnapshot: false,
    treeHash: `tree-${id}`,
    hasDraft: false,
    ...overrides
  }
}

function emptyDraft(overrides: Partial<DraftInfo> = {}): DraftInfo {
  const diff = {
    identical: false,
    adds: 1,
    dels: 0,
    unified: '@@ -1,3 +1,4 @@\n # demo\n+草稿新增\n',
    truncated: false,
    lines: []
  }
  return {
    content: '---\nname: demo\ndescription: x\n---\n\nbody\n',
    note: '',
    baseHash: 'base-hash',
    baseTreeHash: 'base-tree',
    updatedAt: 1_700_000_500_000,
    hash: 'draft-hash',
    issues: [],
    diff,
    fileChanges: [
      {
        path: 'SKILL.md',
        type: 'modified',
        oldHash: 'base-hash',
        newHash: 'draft-hash',
        oldSize: 100,
        newSize: 110,
        diff
      }
    ],
    baseMatchesActive: true,
    ...overrides
  }
}

function createBackend() {
  const calls: { name: string; input: unknown }[] = []
  const bots = [
    { id: 'bot-1', name: '开发主管', skillsDir: 'C:/fake/bots/bot-1/skills', hasSkillsDir: true },
    { id: 'bot-2', name: '调研员', skillsDir: 'C:/fake/bots/bot-2/skills', hasSkillsDir: false }
  ]
  const overviewVersions = [
    version('v1-aaaa', 'hash-overview-v1', 'baseline', '首次扫描：基线快照', 1_700_000_000_000),
    version('v2-bbbb', 'hash-overview-v2', 'edit', '补充说明', 1_700_000_100_000)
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
    })
  ]

  const details: Record<string, SkillDetail> = {}
  for (const skill of skills) {
    details[skill.id] = {
      summary: clone(skill),
      content: `# ${skill.name}\n\n${skill.description}\n`,
      resources:
        skill.resourceCount > 0
          ? [{ path: 'scripts/common.sh', size: 20, hash: 'sha-common-resource' }]
          : [],
      versions: [version('v1-aaaa', skill.hash, 'baseline', '首次扫描：基线快照', 1_700_000_000_000)],
      draft: null,
      pendingChange: false,
      pendingDiff: null,
      pendingFileChanges: [],
      pendingResourcesChanged: false
    }
  }
  details['global/thcli-overview'] = {
    summary: clone(skills[0]),
    content: '---\nname: thcli-overview\ndescription: 总览与导航\n---\n\n# thcli-overview\n\n请先阅读 thcli-shared 的公共协议。\n',
    resources: [],
    versions: clone(overviewVersions),
    draft: null,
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
    sharing,
    relations,
    trash: [],
    warnings: [],
    scannedAt: 1_700_000_200_000,
    roots: { botsDir: 'C:/fake/bots', globalSkillsDir: 'C:/fake/skills' },
    baselineCreated: 0,
    externalRecorded: 0
  }

  const syncSummaryFromDetail = (id: string) => {
    const detail = details[id]
    const row = state.skills.find((skill) => skill.id === id)
    if (!row || !detail) return
    row.hash = detail.summary.hash
    row.versionCount = detail.summary.versionCount
    row.latestVersionId = detail.summary.latestVersionId
    row.latestVersionAt = detail.summary.latestVersionAt
    row.activeVersionId = detail.summary.activeVersionId
    row.hasDraft = detail.summary.hasDraft
    row.draftUpdatedAt = detail.summary.draftUpdatedAt
  }

  let draftCounter = 0
  const handlers = {
    'skills.refresh': () => {
      calls.push({ name: 'skills.refresh', input: undefined })
      return clone(state)
    },
    'skills.detail': (input: { id: string }) => {
      calls.push({ name: 'skills.detail', input: clone(input) })
      const detail = details[input.id]
      if (!detail) throw new Error(`找不到技能 ${input.id}`)
      return clone(detail)
    },
    'skills.saveDraft': (input: {
      id: string
      baseHash: string
      baseTreeHash: string
      content: string
      note: string
    }) => {
      calls.push({ name: 'skills.saveDraft', input: clone(input) })
      const detail = details[input.id]
      draftCounter++
      const draftHash = `draft-hash-${draftCounter}`
      const draftDiff = {
        identical: false,
        adds: 1,
        dels: 0,
        unified: '@@ -1,3 +1,4 @@\n # demo\n+草稿新增\n',
        truncated: false,
        lines: []
      }
      const draft = emptyDraft({
        content: input.content,
        note: input.note,
        baseHash: input.baseHash,
        baseTreeHash: input.baseTreeHash,
        updatedAt: 1_700_000_500_000 + draftCounter,
        hash: draftHash,
        diff: draftDiff,
        fileChanges: [
          {
            path: 'SKILL.md',
            type: 'modified',
            oldHash: detail.summary.hash,
            newHash: draftHash,
            oldSize: detail.summary.size,
            newSize: input.content.length,
            diff: draftDiff
          }
        ],
        baseMatchesActive:
          input.baseHash === detail.summary.hash && input.baseTreeHash === detail.summary.treeHash
      })
      detail.draft = draft
      detail.summary.hasDraft = true
      detail.summary.draftUpdatedAt = draft.updatedAt
      syncSummaryFromDetail(input.id)
      return { id: input.id, draftHash: draft.hash, updatedAt: draft.updatedAt }
    },
    'skills.publishDraft': (input: { id: string; note: string }) => {
      calls.push({ name: 'skills.publishDraft', input: clone(input) })
      const detail = details[input.id]
      const draft = detail.draft
      if (!draft) throw new Error('该技能当前没有草稿')
      const published = version(
        `v${detail.versions.length + 1}-publish`,
        draft.hash,
        'publish',
        input.note.trim() || draft.note.trim() || '发布草稿',
        1_700_000_600_000,
        `tree-published-${detail.versions.length + 1}`
      )
      detail.versions.push(published)
      detail.content = draft.content
      detail.draft = null
      detail.pendingChange = false
      detail.pendingDiff = null
      detail.summary.hash = draft.hash
      detail.summary.treeHash = published.treeHash
      detail.summary.versionCount = detail.versions.length
      detail.summary.latestVersionId = published.id
      detail.summary.latestVersionAt = published.at
      detail.summary.activeVersionId = published.id
      detail.summary.hasDraft = false
      detail.summary.draftUpdatedAt = undefined
      syncSummaryFromDetail(input.id)
      return { id: input.id, versionId: published.id }
    },
    'skills.discardDraft': (input: { id: string }) => {
      calls.push({ name: 'skills.discardDraft', input: clone(input) })
      const detail = details[input.id]
      detail.draft = null
      detail.summary.hasDraft = false
      detail.summary.draftUpdatedAt = undefined
      syncSummaryFromDetail(input.id)
      return { id: input.id }
    },
    'skills.setEnabled': (input: { id: string; enabled: boolean }) => {
      calls.push({ name: 'skills.setEnabled', input: clone(input) })
      return { id: input.id, enabled: input.enabled }
    },
    'skills.delete': (input: { id: string }) => {
      calls.push({ name: 'skills.delete', input: clone(input) })
      return { trashId: 'trash-1' }
    },
    'skills.create': (input: { dirName: string }) => {
      calls.push({ name: 'skills.create', input: clone(input) })
      return { id: `global/${input.dirName}` }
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
        version: version(input.versionId, 'hash-overview-v2', 'edit', input.note, 1_700_000_100_000)
      }
    },
    'history.rollback': (input: { id: string; versionId: string; note: string }) => {
      calls.push({ name: 'history.rollback', input: clone(input) })
      return { id: input.id, versionId: 'v4-dddd', backupVersionId: 'v3-backup' }
    },
    'history.recordCurrent': (input: { id: string; note: string }) => {
      calls.push({ name: 'history.recordCurrent', input: clone(input) })
      return {
        version: version('v3-manual', 'hash-manual', 'manual', input.note || '记录当前磁盘内容', 1_700_000_400_000)
      }
    },
    'trash.restore': (input: { trashId: string }) => {
      calls.push({ name: 'trash.restore', input: clone(input) })
      return { skillId: 'global/removed-skill' }
    },
    'sharing.share': (input: { sourceId: string; targetBotId: string; mode: string }) => {
      calls.push({ name: 'sharing.share', input: clone(input) })
      return {
        targetSkillId: `bot/${input.targetBotId}/thcli-overview`,
        targetPath: `C:/fake/bots/${input.targetBotId}/skills/thcli-overview`
      }
    }
  }

  return { state, details, calls, handlers, relations, sharing, bots, skills }
}

async function mountPanel() {
  const backend = createBackend()
  const host = mockHost({ requests: backend.handlers })
  const view = await mount(panel, { host })
  await view.settled()
  return { view, backend }
}

const VALID_EDIT = `---
name: thcli-overview
description: 总览与导航（修订）
---

# thcli-overview

请先阅读 thcli-shared 的公共协议。
新增内容。
`

test('loads the skill list, shows active/draft state, and switches tabs', async () => {
  const { view, backend } = await mountPanel()

  assert.ok(view.find({ text: /5 个技能/ }))
  assert.equal(view.findAll({ type: 'ListItem' }).length, 5)
  assert.ok(view.find({ text: /SKILL\.md 内容/ }))
  assert.ok(view.find({ text: /技能详情/ }))
  assert.ok(view.find({ text: /当前生效版本：/ }))
  assert.ok(view.find({ text: /草稿：无/ }))
  assert.equal(backend.calls[0].name, 'skills.refresh')
  assert.ok(
    backend.calls.some(
      (call) => call.name === 'skills.detail' && (call.input as { id: string }).id === 'global/thcli-overview'
    )
  )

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

test('editing saves a draft only after confirmation, then publishing needs a second confirmation with risk and diff preview', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '编辑草稿' })
  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, VALID_EDIT, { replace: true })
  await view.type({ label: '变更说明' }, '测试保存')
  assert.ok(view.find({ text: /风险检查通过/ }))

  await view.press({ text: '保存草稿' })
  assert.equal(backend.calls.some((call) => call.name === 'skills.saveDraft'), false)
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /只写入插件存储/ }))
  assert.ok(view.find({ text: /不修改生效目录/ }))

  await view.press({ text: '确认执行' })
  const saves = backend.calls.filter((call) => call.name === 'skills.saveDraft')
  assert.equal(saves.length, 1)
  assert.deepEqual(saves[0].input, {
    id: 'global/thcli-overview',
    baseHash: 'hash-overview-v2',
    baseTreeHash: 'tree-global/thcli-overview',
    content: VALID_EDIT,
    note: '测试保存'
  })
  await view.settled()
  assert.ok(view.find({ text: /草稿已保存/ }))
  // Draft card appears; active version is still v2.
  assert.ok(view.find({ text: /未发布草稿（待生效）/ }))
  assert.ok(view.find({ text: /当前生效版本：/ }))
  assert.ok(view.find({ text: /草稿与当前生效内容差异/ }))

  await view.press({ text: '发布草稿' })
  assert.equal(backend.calls.some((call) => call.name === 'skills.publishDraft'), false)
  assert.ok(view.find({ text: /确认操作/ }))
  assert.ok(view.find({ text: /发布前风险检查/ }))
  const preview = view.find({ type: 'CodeView' })
  assert.ok(preview)
  assert.match(String(preview?.props.label ?? ''), /发布前差异预览/)
  assert.match(String(preview?.props.code ?? ''), /\+草稿新增/)
  assert.ok(view.find({ text: /发布只对新会话生效/ }))

  await view.press({ text: '确认执行' })
  const publishes = backend.calls.filter((call) => call.name === 'skills.publishDraft')
  assert.equal(publishes.length, 1)
  assert.deepEqual(publishes[0].input, { id: 'global/thcli-overview', note: '测试保存' })
  await view.settled()
  assert.ok(view.find({ text: /已发布到生效目录/ }))
  assert.ok(view.find({ text: /发布只对新会话生效/ }))
  assert.equal(view.find({ text: /未发布草稿（待生效）/ }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})

test('live risk checks block saving a draft and cancel leaves no draft', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '编辑草稿' })
  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, '# 没有 frontmatter 的内容\n', { replace: true })
  assert.ok(view.find({ text: /缺少有效的 YAML frontmatter/ }))

  await view.press({ text: '保存草稿' })
  assert.equal(view.find({ text: /确认操作/ }), null)
  assert.ok(view.find({ text: /未通过风险检查/ }))
  assert.equal(backend.calls.some((call) => call.name === 'skills.saveDraft'), false)

  await view.type({ label: 'SKILL.md 内容（草稿编辑）' }, VALID_EDIT, { replace: true })
  await view.press({ text: '保存草稿' })
  assert.ok(view.find({ text: /确认操作/ }))
  await view.press({ text: '取消' })
  assert.equal(view.find({ text: /确认操作/ }), null)
  assert.equal(backend.calls.some((call) => call.name === 'skills.saveDraft'), false)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('a draft with blocking risk cannot be published and can be discarded after confirmation', async () => {
  const { view, backend } = await mountPanel()
  const detail = backend.details['global/thcli-shared']
  detail.draft = emptyDraft({
    content: '---\nname: thcli-shared\ndescription: x\n---\n\nrm -rf /\n',
    note: '危险改动',
    baseHash: detail.summary.hash,
    hash: 'draft-danger',
    issues: [
      {
        level: 'error',
        code: 'destructive-rm-root',
        message: '检测到删除根目录/家目录/系统目录的危险命令（rm -rf ...）。'
      }
    ]
  })
  detail.summary.hasDraft = true
  backend.state.skills[1].hasDraft = true

  const items = view.findAll({ type: 'ListItem' })
  await view.press(items[1])
  await view.settled()

  assert.ok(view.find({ text: /未发布草稿（待生效）/ }))
  assert.ok(view.find({ text: /检测到删除根目录/ }))
  assert.ok(view.find({ text: /1 项阻断/ }))
  const publishButton = view.find({ text: '发布草稿' })
  assert.ok(publishButton)
  assert.equal(publishButton?.disabled, true)

  await view.press({ text: '丢弃草稿' })
  assert.ok(view.find({ text: /确认操作/ }))
  assert.equal(backend.calls.some((call) => call.name === 'skills.discardDraft'), false)
  await view.press({ text: '确认执行' })
  await view.settled()
  assert.equal(backend.calls.filter((call) => call.name === 'skills.discardDraft').length, 1)
  assert.ok(view.find({ text: /已丢弃/ }))
  assert.equal(view.find({ text: /未发布草稿（待生效）/ }), null)
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('delete and disable need confirmation; cancel performs no request', async () => {
  const { view, backend } = await mountPanel()

  await view.press({ text: '删除' })
  assert.ok(view.find({ text: /\.trash 回收站/ }))
  assert.ok(view.find({ text: /确认操作/ }))
  await view.press({ text: '取消' })
  assert.equal(view.find({ text: /确认操作/ }), null)
  assert.equal(backend.calls.some((call) => call.name === 'skills.delete'), false)

  await view.press({ text: '删除' })
  await view.press({ text: '确认执行' })
  await view.settled()
  const deletes = backend.calls.filter((call) => call.name === 'skills.delete')
  assert.equal(deletes.length, 1)
  assert.deepEqual(deletes[0].input, { id: 'global/thcli-overview' })
  assert.ok(view.find({ text: /已移入回收站/ }))

  const items = view.findAll({ type: 'ListItem' })
  await view.press(items[1])
  await view.settled()
  await view.press({ text: '停用' })
  assert.ok(view.find({ text: /SKILL\.md\.disabled 以停用/ }))
  await view.press({ text: '确认执行' })
  await view.settled()
  const toggles = backend.calls.filter((call) => call.name === 'skills.setEnabled')
  assert.equal(toggles.length, 1)
  assert.deepEqual(toggles[0].input, { id: 'global/thcli-shared', enabled: false })
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('history tab shows pending change, diffs versions and rolls back with backup notice', async () => {
  const { view, backend } = await mountPanel()

  await view.select({ type: 'Tabs' }, 'history')
  await view.select({ label: '选择技能' }, 'global/thcli-overview')
  await view.settled()

  assert.ok(view.find({ text: /检测到未记录的修改/ }))
  assert.ok(view.find({ text: /版本时间线/ }))
  assert.ok(view.find({ text: /补充说明/ }))
  assert.ok(view.find({ text: /当前生效版本/ }))

  await view.press({ text: '显示差异' })
  await view.settled()
  const diffCall = backend.calls.find((call) => call.name === 'history.diff')
  assert.deepEqual(diffCall?.input, {
    id: 'global/thcli-overview',
    from: 'v1-aaaa',
    to: 'v2-bbbb'
  })
  assert.ok(view.find({ text: /\+1/ }))
  assert.ok(view.find({ text: /修改文件 1/ }))
  assert.ok(view.find({ text: /新增文件 1/ }))
  assert.ok(view.find({ text: /scripts\/common\.sh/ }))
  const diffView = view.find({ type: 'CodeView' })
  assert.match(String(diffView?.props.label ?? ''), /SKILL\.md/)

  // Newest version is listed first, so the second "回退到此版本" belongs to v1.
  const rollbackButtons = view.findAll({ text: '回退到此版本' })
  assert.equal(rollbackButtons.length, 2)
  await view.press(rollbackButtons[1])
  assert.ok(view.find({ text: /回退前会自动快照当前目录/ }))
  assert.equal(backend.calls.some((call) => call.name === 'history.rollback'), false)
  await view.press({ text: '确认执行' })
  await view.settled()
  const rollbacks = backend.calls.filter((call) => call.name === 'history.rollback')
  assert.equal(rollbacks.length, 1)
  assert.deepEqual(rollbacks[0].input, {
    id: 'global/thcli-overview',
    versionId: 'v1-aaaa',
    note: ''
  })
  assert.ok(view.find({ text: /回退前已自动保留当前版本/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('graph tab highlights neighbors, shows edge sources and recenters on a clicked node', async () => {
  const { view } = await mountPanel()

  await view.select({ type: 'Tabs' }, 'graph')
  await view.settled()

  assert.ok(view.find({ text: /thcli-overview（当前节点）/ }))
  assert.ok(view.find({ text: /提及「thcli-shared」/ }))

  // Clicking a relation cell shows the pair's evidence.
  await view.press({ text: '提' })
  assert.ok(view.find({ text: /选中关系/ }))
  assert.ok(view.find({ text: /第 3 行/ }))

  // Selecting a neighbor node in the relation tree recenters the graph on it.
  await view.selectItem({ type: 'Tree' }, 'n:mention:global/thcli-shared')
  await view.settled()
  assert.ok(view.find({ text: /thcli-shared（当前节点）/ }))
  assert.ok(view.find({ text: /共享资源/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})

test('sharing tab previews provenance and shares only after confirmation', async () => {
  const { view, backend } = await mountPanel()

  await view.select({ type: 'Tabs' }, 'sharing')
  await view.select({ label: '源技能' }, 'global/thcli-overview')
  await view.select({ label: '目标 bot' }, 'bot-2')
  await view.press({ text: '准备共享' })
  assert.equal(backend.calls.some((call) => call.name === 'sharing.share'), false)
  assert.ok(view.find({ text: /确认操作/ }))

  await view.press({ text: '确认执行' })
  await view.settled()
  const shares = backend.calls.filter((call) => call.name === 'sharing.share')
  assert.equal(shares.length, 1)
  assert.deepEqual(shares[0].input, {
    sourceId: 'global/thcli-overview',
    targetBotId: 'bot-2',
    mode: 'symlink'
  })
  assert.ok(view.find({ text: /已共享为/ }))
  assert.deepEqual(view.errors, [])
  await view.unmount()
})
