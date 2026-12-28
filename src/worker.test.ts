// Runs src/worker.ts's activate(orca) over a mock host, pointed at temp fixture directories
// through the `sp.config` storage key, with real files on disk. Every write operation goes
// through proposal.create -> proposal.publish (or proposal.discard).
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { createTempWorkspace, type TempWorkspace } from './test-fixtures'
import { serializeSkillFile } from './core/text'
import * as worker from './worker'

const COMMON_SCRIPT = '#!/bin/sh\necho common\n'

async function mountOn(ws: TempWorkspace) {
  const host = mockHost({
    storage: {
      'sp.config': { botsDir: ws.botsDir, globalSkillsDir: ws.globalSkillsDir }
    }
  })
  const instance = await mountWorker(worker, { host })
  return { host, instance }
}

async function withWorkspace(run: (ws: TempWorkspace) => Promise<void>): Promise<void> {
  const ws = createTempWorkspace()
  try {
    await run(ws)
  } finally {
    ws.cleanup()
  }
}

const codeOf = (error: unknown) => (error as { code?: string }).code

test('refresh scans active + disabled skills, builds whole-tree baselines, sharing and relations', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-3', '开发主管')
    ws.addBot('bot-2', '调研员')
    const overviewContent = serializeSkillFile({
      name: 'overview',
      description: '总览技能',
      body: '# overview\n\n请先阅读 shared 技能里的公共协议。\n'
    })
    const sharedContent = serializeSkillFile({
      name: 'shared',
      description: '公共协议',
      body: '# shared\n\n公共约定。\n'
    })
    const overviewDir = ws.addSkill({ scope: 'global' }, 'overview', { content: overviewContent })
    ws.writeFile(overviewDir, 'scripts/common.sh', COMMON_SCRIPT)
    const sharedDir = ws.addSkill({ scope: 'global' }, 'shared', { content: sharedContent })
    ws.writeFile(sharedDir, 'scripts/common.sh', COMMON_SCRIPT)

    // A skill already parked in the sibling skills-disabled directory.
    const parkedDir = ws.addSkill({ scope: 'global' }, 'parked', {
      name: 'parked',
      description: '停用技能'
    })
    const disabledRoot = `${ws.globalSkillsDir}-disabled`
    fs.mkdirSync(disabledRoot, { recursive: true })
    fs.renameSync(parkedDir, path.join(disabledRoot, 'parked'))

    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'local-a', {
      name: 'local-a',
      body: '# local-a\n\n依赖 local-b 提供的数据。\n'
    })
    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'local-b', { name: 'local-b' })
    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'overview', { content: overviewContent })

    const { instance } = await mountOn(ws)
    const first = await instance.request('skills.refresh')
    assert.equal(first.baselineCreated, 6)
    assert.equal(first.externalRecorded, 0)
    assert.equal(first.skills.length, 6)
    assert.ok(first.skills.every((skill) => skill.versionCount === 1 && !skill.changedSinceSnapshot))
    assert.deepEqual(first.proposals, [])
    assert.ok(first.skills.every((skill) => skill.pendingProposalCount === 0))
    assert.deepEqual(
      first.bots.map((bot) => [bot.id, bot.name]),
      [
        ['bot-2', '调研员'],
        ['bot-3', '开发主管']
      ]
    )
    assert.deepEqual(first.warnings, [])

    const parked = first.skills.find((skill) => skill.id === 'global/parked')
    assert.ok(parked)
    assert.equal(parked.enabled, false)
    assert.equal(parked.disabledLocation, 'disabled-dir')
    assert.equal(parked.dirPath, path.join(disabledRoot, 'parked'))
    assert.ok(parked.activeVersionId)
    const activeOverview = first.skills.find((skill) => skill.id === 'global/overview')
    assert.equal(activeOverview?.enabled, true)
    assert.equal(activeOverview?.disabledLocation, undefined)
    assert.equal(activeOverview?.resourceCount, 1)

    assert.equal(first.sharing.length, 1)
    assert.equal(first.sharing[0].name, 'overview')
    assert.equal(first.sharing[0].status, 'identical')
    assert.equal(first.sharing[0].hasGlobal, true)

    const typesFor = (a: string, b: string) =>
      first.relations
        .filter((r) => (r.a === a && r.b === b) || (r.a === b && r.b === a))
        .map((r) => r.type)
        .sort()
    assert.deepEqual(typesFor('global/overview', 'global/shared'), ['mention', 'shared-resource'])
    assert.deepEqual(typesFor('bot/bot-3/local-a', 'bot/bot-3/local-b'), ['co-located', 'mention'])
    assert.deepEqual(typesFor('global/overview', 'bot/bot-3/overview'), ['shared-name'])
    assert.deepEqual(typesFor('global/shared', 'bot/bot-3/overview'), ['mention'])

    const second = await instance.request('skills.refresh')
    assert.equal(second.baselineCreated, 0)
    assert.equal(second.externalRecorded, 0)
    assert.deepEqual(instance.posts, [])
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('edit proposals: draft isolation, risk checks, preview, publish and discard', async () => {
  await withWorkspace(async (ws) => {
    const original = serializeSkillFile({ name: 'demo', description: '演示', body: 'line a\nline b\n' })
    const dir = ws.addSkill({ scope: 'global' }, 'demo', { content: original })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    const filePath = path.join(dir, 'SKILL.md')
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    const initial = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(initial.versions.length, 1)
    assert.equal(initial.versions[0].fileCount, 2)
    assert.equal(initial.summary.pendingProposalCount, 0)
    const v1 = initial.versions[0]

    const edited = original.replace('line b', 'line B\nline c')
    const created = await instance.request('proposal.create', {
      kind: 'edit',
      skillId: 'global/demo',
      baseHash: initial.summary.hash,
      baseTreeHash: initial.summary.treeHash,
      content: edited,
      note: '补充一行'
    })
    // Proposal creation never touches the active directory or history.
    assert.equal(fs.readFileSync(filePath, 'utf8'), original)
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.proposals.length, 1)
    const summary = refreshed.proposals[0]
    assert.equal(summary.id, created.id)
    assert.equal(summary.kind, 'edit')
    assert.equal(summary.preview.valid, true)
    assert.equal(summary.preview.blocking, false)
    assert.deepEqual(summary.preview.issues, [])
    assert.deepEqual(summary.preview.fileChanges.map((change) => change.path), ['SKILL.md'])
    assert.match(summary.preview.fileChanges[0].diff?.unified ?? '', /\+line c/)
    assert.equal(summary.note, '补充一行')
    assert.equal(refreshed.skills.find((skill) => skill.id === 'global/demo')?.pendingProposalCount, 1)
    let detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions.length, 1)
    assert.equal(detail.content, original)
    assert.equal(detail.summary.pendingProposalCount, 1)

    // Re-creating an edit proposal replaces the pending draft for the same skill.
    const replaced = await instance.request('proposal.create', {
      kind: 'edit',
      skillId: 'global/demo',
      baseHash: initial.summary.hash,
      baseTreeHash: initial.summary.treeHash,
      content: `${edited}\nsecond draft\n`,
      note: '第二版草稿'
    })
    assert.equal(replaced.id, created.id)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.proposals.length, 1)
    assert.match(refreshed.proposals[0].preview.fileChanges[0].diff?.unified ?? '', /\+second draft/)

    // Invalid proposals are refused at creation.
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'edit',
        skillId: 'global/demo',
        baseHash: initial.summary.hash,
        baseTreeHash: initial.summary.treeHash,
        content: '# no frontmatter\n',
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'edit',
        skillId: 'global/demo',
        baseHash: initial.summary.hash,
        baseTreeHash: initial.summary.treeHash,
        content: original.replace('line b', 'line B\nrm -rf /\n'),
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'edit',
        skillId: 'global/demo',
        baseHash: initial.summary.hash,
        baseTreeHash: 'stale-tree',
        content: edited,
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'edit',
        skillId: 'global/demo',
        baseHash: initial.summary.hash,
        baseTreeHash: initial.summary.treeHash,
        content: original,
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Discard the pending draft without touching anything.
    await instance.request('proposal.discard', { id: created.id })
    refreshed = await instance.request('skills.refresh')
    assert.deepEqual(refreshed.proposals, [])
    assert.equal(fs.readFileSync(filePath, 'utf8'), original)
    await assert.rejects(
      instance.request('proposal.discard', { id: created.id }),
      (error: unknown) => codeOf(error) === 'not_found'
    )

    // Create + publish: writes the new SKILL.md, keeps resource files, records a publish version.
    const publishDraft = await instance.request('proposal.create', {
      kind: 'edit',
      skillId: 'global/demo',
      baseHash: initial.summary.hash,
      baseTreeHash: initial.summary.treeHash,
      content: edited,
      note: '补充一行'
    })
    const published = await instance.request('proposal.publish', {
      id: publishDraft.id,
      note: ''
    })
    assert.equal(published.kind, 'edit')
    assert.ok(published.versionId)
    assert.equal(fs.readFileSync(filePath, 'utf8'), edited)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo v1\n')
    assert.deepEqual(instance.posts[instance.posts.length - 1], {
      event: 'skills.changed',
      payload: { reason: 'proposal-publish' }
    })
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.content, edited)
    assert.equal(detail.versions.length, 2)
    assert.equal(detail.versions[1].origin, 'publish')
    assert.equal(detail.versions[1].note, '补充一行')
    assert.equal(detail.versions[1].id, published.versionId)
    assert.equal(detail.versions[1].fileCount, 2)
    assert.equal(detail.summary.activeVersionId, published.versionId)
    assert.equal(detail.summary.pendingProposalCount, 0)
    assert.equal(published.backupVersionId, undefined)
    await assert.rejects(
      instance.request('proposal.publish', { id: publishDraft.id, note: '' }),
      (error: unknown) => codeOf(error) === 'not_found'
    )
    const diff = await instance.request('history.diff', {
      id: 'global/demo',
      from: v1.id,
      to: published.versionId
    })
    assert.equal(diff.diff.identical, false)
    assert.match(diff.diff.unified, /\+line c/)
    assert.ok(diff.fileChanges.some((change) => change.path === 'SKILL.md' && change.type === 'modified'))

    // A draft based on an older tree is invalidated when any resource file changes.
    const staleDraft = await instance.request('proposal.create', {
      kind: 'edit',
      skillId: 'global/demo',
      baseHash: detail.summary.hash,
      baseTreeHash: detail.summary.treeHash,
      content: `${edited}\nnext\n`,
      note: '会被资源改动弄过期'
    })
    ws.writeFile(dir, 'scripts/run.sh', 'echo changed-outside\n')
    refreshed = await instance.request('skills.refresh')
    const staleSummary = refreshed.proposals.find((proposal) => proposal.id === staleDraft.id)
    assert.ok(staleSummary)
    assert.equal(staleSummary.preview.valid, false)
    assert.match(staleSummary.preview.staleReason ?? '', /生效目录在草稿生成后已变化/)
    await assert.rejects(
      instance.request('proposal.publish', { id: staleDraft.id, note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await instance.request('proposal.discard', { id: staleDraft.id })
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('whole-directory snapshots, file-level diff and rollback proposals restore scripts, notes and binary assets', async () => {
  await withWorkspace(async (ws) => {
    const original = serializeSkillFile({ name: 'demo', description: '演示', body: 'line a\nline b\n' })
    const edited = original.replace('line b', 'line B\nline c')
    const dir = ws.addSkill({ scope: 'global' }, 'demo', { content: original })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    ws.writeFile(dir, 'notes/guide.md', 'guide v1\n')
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
    const originalBytes = new Uint8Array([0, 1, 2, 255, 254])
    fs.writeFileSync(path.join(dir, 'assets', 'logo.bin'), originalBytes)
    const readBytes = (rel: string) => Array.from(fs.readFileSync(path.join(dir, rel)))

    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    let detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions.length, 1)
    assert.equal(detail.versions[0].fileCount, 4)
    assert.equal(detail.summary.activeVersionId, detail.versions[0].id)
    assert.deepEqual(
      detail.resources.map((resource) => resource.path),
      ['assets/logo.bin', 'notes/guide.md', 'scripts/run.sh']
    )
    assert.equal(
      detail.resources.find((resource) => resource.path === 'assets/logo.bin')?.encoding,
      'base64'
    )
    assert.equal(detail.pendingFileChanges.length, 0)
    const v1 = detail.versions[0]

    // Publish an edit proposal: whole-tree version keeps scripts/notes/binary untouched.
    const editProposal = await instance.request('proposal.create', {
      kind: 'edit',
      skillId: 'global/demo',
      baseHash: detail.summary.hash,
      baseTreeHash: detail.summary.treeHash,
      content: edited,
      note: '发布新版本'
    })
    const published = await instance.request('proposal.publish', { id: editProposal.id, note: '' })
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions.length, 2)
    const v2 = detail.versions[1]
    assert.equal(v2.id, published.versionId)
    assert.equal(v2.origin, 'publish')
    assert.equal(v2.fileCount, 4)
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), edited)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo v1\n')
    assert.deepEqual(readBytes('assets/logo.bin'), Array.from(originalBytes))

    // External changes: script modified, notes deleted, extra file added, binary asset modified.
    ws.writeFile(dir, 'scripts/run.sh', 'echo v2\n')
    fs.rmSync(path.join(dir, 'notes', 'guide.md'))
    ws.writeFile(dir, 'extra/new.txt', 'added later\n')
    const changedBytes = new Uint8Array([0, 9, 9, 255, 254])
    fs.writeFileSync(path.join(dir, 'assets', 'logo.bin'), changedBytes)
    const refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.externalRecorded, 1)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions.length, 3)
    const v3 = detail.versions[2]
    assert.equal(v3.origin, 'external')
    assert.match(v3.note, /SKILL\.md 未变/)
    assert.match(v3.note, /文件变化：新增 1、修改 2、删除 1/)
    assert.equal(v3.fileCount, 4)
    assert.equal(detail.summary.activeVersionId, v3.id)

    // File-level diff between publish version and external version (SKILL.md unchanged).
    const treeDiff = await instance.request('history.diff', {
      id: 'global/demo',
      from: v2.id,
      to: v3.id
    })
    assert.equal(treeDiff.diff.identical, true)
    assert.deepEqual(
      treeDiff.fileChanges.map((change) => `${change.type}:${change.path}`),
      [
        'modified:assets/logo.bin',
        'added:extra/new.txt',
        'removed:notes/guide.md',
        'modified:scripts/run.sh'
      ]
    )
    const scriptChange = treeDiff.fileChanges.find((change) => change.path === 'scripts/run.sh')
    assert.match(scriptChange?.diff?.unified ?? '', /-echo v1/)
    assert.match(scriptChange?.diff?.unified ?? '', /\+echo v2/)
    const binaryChange = treeDiff.fileChanges.find((change) => change.path === 'assets/logo.bin')
    assert.equal(binaryChange?.binary, true)
    assert.equal(binaryChange?.diff, undefined)

    // Rollback is also a proposal with a full-tree preview.
    const rollbackProposal = await instance.request('proposal.create', {
      kind: 'rollback',
      skillId: 'global/demo',
      versionId: v1.id,
      note: '回到基线'
    })
    let withProposals = await instance.request('skills.refresh')
    const rollbackSummary = withProposals.proposals.find((item) => item.id === rollbackProposal.id)
    assert.ok(rollbackSummary)
    assert.equal(rollbackSummary.preview.valid, true)
    assert.equal(rollbackSummary.preview.blocking, false)
    assert.deepEqual(
      rollbackSummary.preview.fileChanges.map((change) => `${change.type}:${change.path}`),
      [
        'modified:SKILL.md',
        'modified:assets/logo.bin',
        'removed:extra/new.txt',
        'added:notes/guide.md',
        'modified:scripts/run.sh'
      ]
    )
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), edited)

    // Unrecorded changes right before publish are auto-preserved by the publish snapshot.
    ws.writeFile(dir, 'scripts/run.sh', 'echo unrecorded\n')
    ws.writeFile(dir, 'stray/deep/file.txt', 'stray\n')
    const rolled = await instance.request('proposal.publish', {
      id: rollbackProposal.id,
      note: ''
    })
    assert.equal(rolled.kind, 'rollback')
    assert.ok(rolled.backupVersionId)
    assert.ok(rolled.versionId)
    // Whole directory back to v1: SKILL.md, scripts, notes and binary restored; added files removed.
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), original)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo v1\n')
    assert.equal(fs.readFileSync(path.join(dir, 'notes', 'guide.md'), 'utf8'), 'guide v1\n')
    assert.deepEqual(readBytes('assets/logo.bin'), Array.from(originalBytes))
    assert.equal(fs.existsSync(path.join(dir, 'extra', 'new.txt')), false)
    assert.equal(fs.existsSync(path.join(dir, 'extra')), false)
    assert.equal(fs.existsSync(path.join(dir, 'stray')), false)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    const origins = detail.versions.map((version) => version.origin)
    assert.equal(origins[origins.length - 1], 'rollback')
    assert.equal(origins[origins.length - 2], 'backup')
    assert.equal(detail.versions[detail.versions.length - 1].id, rolled.versionId)
    assert.equal(detail.versions[detail.versions.length - 1].treeHash, v1.treeHash)
    assert.equal(detail.versions[detail.versions.length - 1].note, '回到基线')
    assert.equal(detail.versions[detail.versions.length - 1].fileCount, 4)
    assert.equal(detail.summary.activeVersionId, rolled.versionId)
    withProposals = await instance.request('skills.refresh')
    assert.deepEqual(withProposals.proposals, [])

    // A rollback proposal whose target already matches the current tree is invalid and refused.
    const sameProposal = await instance.request('proposal.create', {
      kind: 'rollback',
      skillId: 'global/demo',
      versionId: v1.id,
      note: ''
    })
    withProposals = await instance.request('skills.refresh')
    const sameSummary = withProposals.proposals.find((item) => item.id === sameProposal.id)
    assert.equal(sameSummary?.preview.valid, false)
    assert.match(sameSummary?.preview.staleReason ?? '', /当前目录内容与该版本一致/)
    await assert.rejects(
      instance.request('proposal.publish', { id: sameProposal.id, note: '' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await instance.request('proposal.discard', { id: sameProposal.id })

    // Diff against live disk content is clean.
    const liveDiff = await instance.request('history.diff', {
      id: 'global/demo',
      from: v1.id,
      to: 'current'
    })
    assert.equal(liveDiff.diff.identical, true)
    assert.deepEqual(liveDiff.fileChanges, [])
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('disable/enable proposals move the whole directory to skills-disabled and support legacy disabled files', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-3', '开发主管')
    const demoDir = ws.addSkill({ scope: 'global' }, 'demo', { name: 'demo', body: '# demo\n' })
    ws.writeFile(demoDir, 'scripts/run.sh', 'echo demo\n')
    const legacyDir = ws.addSkill({ scope: 'global' }, 'legacy', {
      name: 'legacy',
      description: '旧停用机制技能',
      disabled: true
    })
    const botDir = ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'bot-demo', { name: 'bot-demo' })
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    let refreshed = await instance.request('skills.refresh')
    const legacySummary = refreshed.skills.find((skill) => skill.id === 'global/legacy')
    assert.equal(legacySummary?.enabled, false)
    assert.equal(legacySummary?.disabledLocation, 'legacy-file')

    // Create disable proposal: nothing moves until publish.
    const disableProposal = await instance.request('proposal.create', {
      kind: 'disable',
      skillId: 'global/demo',
      note: '暂时停用'
    })
    refreshed = await instance.request('skills.refresh')
    const disableSummary = refreshed.proposals.find((item) => item.id === disableProposal.id)
    assert.ok(disableSummary)
    assert.equal(disableSummary.kind, 'disable')
    assert.equal(disableSummary.preview.valid, true)
    assert.equal(disableSummary.preview.blocking, false)
    assert.equal(fs.existsSync(demoDir), true)
    assert.equal(fs.existsSync(path.join(`${ws.globalSkillsDir}-disabled`, 'demo')), false)

    const disabled = await instance.request('proposal.publish', { id: disableProposal.id, note: '' })
    assert.equal(disabled.kind, 'disable')
    assert.ok(disabled.versionId)
    const disabledPath = path.join(`${ws.globalSkillsDir}-disabled`, 'demo')
    assert.equal(fs.existsSync(demoDir), false)
    assert.equal(fs.existsSync(path.join(disabledPath, 'SKILL.md')), true)
    assert.equal(fs.readFileSync(path.join(disabledPath, 'scripts', 'run.sh'), 'utf8'), 'echo demo\n')
    refreshed = await instance.request('skills.refresh')
    let demo = refreshed.skills.find((skill) => skill.id === 'global/demo')
    assert.equal(demo?.enabled, false)
    assert.equal(demo?.disabledLocation, 'disabled-dir')
    assert.equal(demo?.dirPath, disabledPath)
    assert.equal(refreshed.proposals.length, 0)
    let detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions[detail.versions.length - 1].origin, 'disable')
    assert.equal(detail.versions[detail.versions.length - 1].note, '暂时停用')
    assert.equal(detail.summary.activeVersionId, detail.versions[detail.versions.length - 1].id)

    // Cannot create a disable proposal for an already disabled skill.
    await assert.rejects(
      instance.request('proposal.create', { kind: 'disable', skillId: 'global/demo', note: '' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Enable proposal moves the whole directory back.
    const enableProposal = await instance.request('proposal.create', {
      kind: 'enable',
      skillId: 'global/demo'
    })
    refreshed = await instance.request('skills.refresh')
    const enableSummary = refreshed.proposals.find((item) => item.id === enableProposal.id)
    assert.equal(enableSummary?.preview.valid, true)
    assert.match(enableSummary?.preview.title ?? '', /移回生效目录/)
    const enabled = await instance.request('proposal.publish', { id: enableProposal.id, note: '' })
    assert.ok(enabled.versionId)
    assert.equal(fs.existsSync(demoDir), true)
    assert.equal(fs.existsSync(disabledPath), false)
    refreshed = await instance.request('skills.refresh')
    demo = refreshed.skills.find((skill) => skill.id === 'global/demo')
    assert.equal(demo?.enabled, true)
    assert.equal(demo?.disabledLocation, undefined)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions[detail.versions.length - 1].origin, 'enable')
    assert.equal(detail.summary.activeVersionId, detail.versions[detail.versions.length - 1].id)

    // Legacy SKILL.md.disabled skill can be enabled through a proposal (renames the file back).
    const legacyProposal = await instance.request('proposal.create', {
      kind: 'enable',
      skillId: 'global/legacy'
    })
    refreshed = await instance.request('skills.refresh')
    const legacyPreview = refreshed.proposals.find((item) => item.id === legacyProposal.id)
    assert.equal(legacyPreview?.preview.valid, true)
    assert.match(legacyPreview?.preview.title ?? '', /兼容旧停用文件/)
    await instance.request('proposal.publish', { id: legacyProposal.id, note: '' })
    assert.equal(fs.existsSync(path.join(legacyDir, 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(legacyDir, 'SKILL.md.disabled')), false)
    refreshed = await instance.request('skills.refresh')
    const legacyAfter = refreshed.skills.find((skill) => skill.id === 'global/legacy')
    assert.equal(legacyAfter?.enabled, true)
    assert.equal(legacyAfter?.disabledLocation, undefined)
    await assert.rejects(
      instance.request('proposal.create', { kind: 'enable', skillId: 'global/legacy' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Conflict: disable destination already exists in skills-disabled.
    const conflictDisable = await instance.request('proposal.create', {
      kind: 'disable',
      skillId: 'bot/bot-3/bot-demo'
    })
    const botDisabledRoot = path.join(ws.botsDir, 'bot-3', 'skills-disabled')
    fs.mkdirSync(path.join(botDisabledRoot, 'bot-demo'), { recursive: true })
    fs.writeFileSync(path.join(botDisabledRoot, 'bot-demo', 'SKILL.md'), 'occupied', 'utf8')
    refreshed = await instance.request('skills.refresh')
    const conflictSummary = refreshed.proposals.find((item) => item.id === conflictDisable.id)
    assert.equal(conflictSummary?.preview.valid, false)
    assert.match(conflictSummary?.preview.staleReason ?? '', /禁用目录中已存在同名目录/)
    await assert.rejects(
      instance.request('proposal.publish', { id: conflictDisable.id, note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await instance.request('proposal.discard', { id: conflictDisable.id })
    assert.equal(fs.existsSync(botDir), true)

    // Conflict: re-enabling when the active path is occupied.
    const disableAgain = await instance.request('proposal.create', {
      kind: 'disable',
      skillId: 'global/demo'
    })
    await instance.request('proposal.publish', { id: disableAgain.id, note: '' })
    fs.mkdirSync(demoDir, { recursive: true })
    const blockedEnable = await instance.request('proposal.create', {
      kind: 'enable',
      skillId: 'global/demo'
    })
    refreshed = await instance.request('skills.refresh')
    const blockedSummary = refreshed.proposals.find((item) => item.id === blockedEnable.id)
    assert.equal(blockedSummary?.preview.valid, false)
    assert.match(blockedSummary?.preview.staleReason ?? '', /生效目录中已存在同名技能目录/)
    await assert.rejects(
      instance.request('proposal.publish', { id: blockedEnable.id, note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await instance.request('proposal.discard', { id: blockedEnable.id })
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('create, share, delete and restore proposals publish only after confirmation with previews', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-1', '一号')
    ws.addBot('bot-2', '二号')
    const sourceDir = ws.addSkill({ scope: 'global' }, 'source-skill', {
      name: 'source-skill',
      description: '待共享技能',
      body: '# source\n\n共享正文\n'
    })
    ws.writeFile(sourceDir, 'scripts/run.sh', '#!/bin/sh\necho run\n')
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    // ---- create proposal ----
    const createProposal = await instance.request('proposal.create', {
      kind: 'create',
      scope: 'global',
      dirName: 'new-skill',
      name: '新技能',
      description: '提案创建'
    })
    let refreshed = await instance.request('skills.refresh')
    let createSummary = refreshed.proposals.find((item) => item.id === createProposal.id)
    assert.ok(createSummary)
    assert.equal(createSummary.preview.valid, true)
    assert.equal(createSummary.preview.contentPreview?.includes('name: 新技能'), true)
    assert.deepEqual(createSummary.preview.fileChanges.map((change) => change.type), ['added'])
    assert.equal(fs.existsSync(path.join(ws.globalSkillsDir, 'new-skill')), false)
    const created = await instance.request('proposal.publish', { id: createProposal.id, note: '' })
    assert.ok(created.versionId)
    assert.equal(fs.existsSync(path.join(ws.globalSkillsDir, 'new-skill', 'SKILL.md')), true)
    refreshed = await instance.request('skills.refresh')
    const newSkill = refreshed.skills.find((skill) => skill.id === 'global/new-skill')
    assert.equal(newSkill?.name, '新技能')
    assert.equal(newSkill?.description, '提案创建')
    const newDetail = await instance.request('skills.detail', { id: 'global/new-skill' })
    assert.equal(newDetail.versions[0].origin, 'create')
    await assert.rejects(
      instance.request('proposal.create', { kind: 'create', scope: 'global', dirName: 'new-skill' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )

    // Risk-blocked create proposal: preview blocks publishing and publish refuses it.
    const riskyCreate = await instance.request('proposal.create', {
      kind: 'create',
      scope: 'global',
      dirName: 'risky-skill',
      content: '# no frontmatter\n'
    })
    refreshed = await instance.request('skills.refresh')
    const riskySummary = refreshed.proposals.find((item) => item.id === riskyCreate.id)
    assert.equal(riskySummary?.preview.valid, false)
    assert.equal(riskySummary?.preview.blocking, true)
    await assert.rejects(
      instance.request('proposal.publish', { id: riskyCreate.id, note: '' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await instance.request('proposal.discard', { id: riskyCreate.id })
    assert.equal(fs.existsSync(path.join(ws.globalSkillsDir, 'risky-skill')), false)

    // Conflict appearing between proposal creation and publish.
    const conflictedCreate = await instance.request('proposal.create', {
      kind: 'create',
      scope: 'bot',
      botId: 'bot-1',
      dirName: 'late-conflict',
      name: 'late-conflict'
    })
    fs.mkdirSync(path.join(ws.botsDir, 'bot-1', 'skills', 'late-conflict'), { recursive: true })
    fs.writeFileSync(path.join(ws.botsDir, 'bot-1', 'skills', 'late-conflict', 'SKILL.md'), 'x', 'utf8')
    refreshed = await instance.request('skills.refresh')
    assert.equal(
      refreshed.proposals.find((item) => item.id === conflictedCreate.id)?.preview.valid,
      false
    )
    await assert.rejects(
      instance.request('proposal.publish', { id: conflictedCreate.id, note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await instance.request('proposal.discard', { id: conflictedCreate.id })
    fs.rmSync(path.join(ws.botsDir, 'bot-1', 'skills', 'late-conflict'), { recursive: true, force: true })

    // ---- share proposals ----
    const copyProposal = await instance.request('proposal.create', {
      kind: 'share',
      sourceId: 'global/source-skill',
      targetBotId: 'bot-1',
      mode: 'copy'
    })
    refreshed = await instance.request('skills.refresh')
    let shareSummary = refreshed.proposals.find((item) => item.id === copyProposal.id)
    assert.equal(shareSummary?.preview.valid, true)
    assert.equal(
      shareSummary?.preview.fileChanges.some((change) => change.path === 'scripts/run.sh' && change.type === 'added'),
      true
    )
    assert.equal(fs.existsSync(path.join(ws.botsDir, 'bot-1', 'skills', 'source-skill')), false)
    const copied = await instance.request('proposal.publish', { id: copyProposal.id, note: '' })
    assert.ok(copied.versionId)
    const copiedDir = path.join(ws.botsDir, 'bot-1', 'skills', 'source-skill')
    assert.equal(fs.existsSync(path.join(copiedDir, 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(copiedDir, 'scripts', 'run.sh')), true)
    refreshed = await instance.request('skills.refresh')
    let target = refreshed.skills.find((skill) => skill.id === 'bot/bot-1/source-skill')
    assert.equal(target?.provenance?.mode, 'copy')
    assert.equal(refreshed.sharing.find((group) => group.name === 'source-skill')?.status, 'identical')

    const linkProposal = await instance.request('proposal.create', {
      kind: 'share',
      sourceId: 'global/source-skill',
      targetBotId: 'bot-2',
      mode: 'symlink'
    })
    refreshed = await instance.request('skills.refresh')
    shareSummary = refreshed.proposals.find((item) => item.id === linkProposal.id)
    assert.equal(shareSummary?.preview.valid, true)
    assert.equal(shareSummary?.preview.details.some((line) => line.includes('软链接')), true)
    await instance.request('proposal.publish', { id: linkProposal.id, note: '' })
    refreshed = await instance.request('skills.refresh')
    target = refreshed.skills.find((skill) => skill.id === 'bot/bot-2/source-skill')
    assert.equal(target?.isSymlink, true)
    assert.equal(target?.provenance?.mode, 'symlink')

    // Target conflict makes a new share proposal invalid at preview and refused at publish.
    const conflictShare = await instance.request('proposal.create', {
      kind: 'share',
      sourceId: 'global/source-skill',
      targetBotId: 'bot-1',
      mode: 'copy'
    })
    refreshed = await instance.request('skills.refresh')
    const conflictShareSummary = refreshed.proposals.find((item) => item.id === conflictShare.id)
    assert.equal(conflictShareSummary?.preview.valid, false)
    await assert.rejects(
      instance.request('proposal.publish', { id: conflictShare.id, note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await instance.request('proposal.discard', { id: conflictShare.id })
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'share',
        sourceId: 'bot/bot-1/source-skill',
        targetBotId: 'bot-1',
        mode: 'copy'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'share',
        sourceId: 'global/source-skill',
        targetBotId: 'nope',
        mode: 'copy'
      }),
      (error: unknown) => codeOf(error) === 'not_found'
    )

    // ---- delete and restore proposals ----
    const deleteProposal = await instance.request('proposal.create', {
      kind: 'delete',
      skillId: 'global/source-skill',
      note: '清理重复技能'
    })
    refreshed = await instance.request('skills.refresh')
    const deleteSummary = refreshed.proposals.find((item) => item.id === deleteProposal.id)
    assert.equal(deleteSummary?.preview.valid, true)
    assert.match(deleteSummary?.preview.title ?? '', /移入回收站/)
    assert.equal(fs.existsSync(sourceDir), true)
    const deleted = await instance.request('proposal.publish', { id: deleteProposal.id, note: '' })
    assert.ok(deleted.versionId)
    assert.equal(fs.existsSync(sourceDir), false)
    assert.ok(deleted.message.includes('回收站'))
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.skills.some((skill) => skill.id === 'global/source-skill'), false)
    assert.equal(refreshed.trash.length, 1)
    const trashId = refreshed.trash[0].trashId
    assert.ok(refreshed.trash[0].trashPath.includes(`${path.sep}.trash${path.sep}`))

    const restoreProposal = await instance.request('proposal.create', {
      kind: 'restore',
      trashId
    })
    refreshed = await instance.request('skills.refresh')
    const restoreSummary = refreshed.proposals.find((item) => item.id === restoreProposal.id)
    assert.equal(restoreSummary?.preview.valid, true)
    assert.equal(fs.existsSync(sourceDir), false)
    const restored = await instance.request('proposal.publish', { id: restoreProposal.id, note: '' })
    assert.ok(restored.versionId)
    assert.equal(fs.existsSync(path.join(sourceDir, 'SKILL.md')), true)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.trash.length, 0)
    const restoredDetail = await instance.request('skills.detail', { id: 'global/source-skill' })
    const origins = restoredDetail.versions.map((version) => version.origin)
    assert.ok(origins.includes('delete'))
    assert.ok(origins.includes('restore'))
    assert.equal(origins[origins.length - 1], 'restore')
    assert.equal(restoredDetail.summary.activeVersionId, restored.versionId)
    assert.equal(restoredDetail.versions[restoredDetail.versions.length - 1].note, '从回收站恢复')
    assert.equal(restoredDetail.versions[restoredDetail.versions.length - 2].origin, 'delete')
    assert.equal(restoredDetail.versions[restoredDetail.versions.length - 2].note, '清理重复技能')

    // Restoring a missing trash id is refused.
    await assert.rejects(
      instance.request('proposal.create', { kind: 'restore', trashId: 'missing-trash' }),
      (error: unknown) => codeOf(error) === 'not_found'
    )
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})
