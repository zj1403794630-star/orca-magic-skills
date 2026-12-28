// Runs src/worker.ts's activate(orca) over a mock host, pointed at temp fixture directories
// through the `sp.config` storage key, with real files on disk.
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

test('refresh scans skills, creates baselines, and derives sharing and relations', async () => {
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

    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'local-a', {
      name: 'local-a',
      body: '# local-a\n\n依赖 local-b 提供的数据。\n'
    })
    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'local-b', { name: 'local-b' })
    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'overview', { content: overviewContent })

    const { instance } = await mountOn(ws)
    const first = await instance.request('skills.refresh')
    assert.equal(first.baselineCreated, 5)
    assert.equal(first.externalRecorded, 0)
    assert.equal(first.skills.length, 5)
    assert.ok(first.skills.every((skill) => skill.versionCount === 1 && !skill.changedSinceSnapshot))
    assert.deepEqual(
      first.bots.map((bot) => [bot.id, bot.name]),
      [
        ['bot-2', '调研员'],
        ['bot-3', '开发主管']
      ]
    )
    assert.deepEqual(first.warnings, [])

    // Global + bot copies share a name; identical content.
    assert.equal(first.sharing.length, 1)
    assert.equal(first.sharing[0].name, 'overview')
    assert.equal(first.sharing[0].status, 'identical')
    assert.equal(first.sharing[0].hasGlobal, true)
    assert.equal(first.sharing[0].botCount, 1)

    const typesFor = (a: string, b: string) =>
      first.relations
        .filter((r) => (r.a === a && r.b === b) || (r.a === b && r.b === a))
        .map((r) => r.type)
        .sort()
    assert.deepEqual(typesFor('global/overview', 'global/shared'), ['mention', 'shared-resource'])
    assert.deepEqual(typesFor('bot/bot-3/local-a', 'bot/bot-3/local-b'), ['co-located', 'mention'])
    assert.deepEqual(typesFor('global/overview', 'bot/bot-3/overview'), ['shared-name'])
    // The copied overview text also mentions "shared" just like the original.
    assert.deepEqual(typesFor('global/shared', 'bot/bot-3/overview'), ['mention'])

    // A second refresh records nothing new.
    const second = await instance.request('skills.refresh')
    assert.equal(second.baselineCreated, 0)
    assert.equal(second.externalRecorded, 0)
    assert.equal(second.skills.every((skill) => skill.versionCount === 1), true)

    // Refreshing never mutates the skill files or posts change events.
    assert.equal(fs.readFileSync(path.join(overviewDir, 'SKILL.md'), 'utf8'), overviewContent)
    assert.deepEqual(instance.posts, [])
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('draft isolation, risk checks, publish, external changes, annotation and rollback flow', async () => {
  await withWorkspace(async (ws) => {
    const original = serializeSkillFile({ name: 'demo', description: '演示', body: 'line a\nline b\n' })
    const dir = ws.addSkill({ scope: 'global' }, 'demo', { content: original })
    const filePath = path.join(dir, 'SKILL.md')
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')
    const codeOf = (error: unknown) => (error as { code?: string }).code

    const initial = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(initial.versions.length, 1)
    assert.equal(initial.versions[0].origin, 'baseline')
    assert.equal(initial.summary.activeVersionId, initial.versions[0].id)
    assert.equal(initial.summary.hasDraft, false)
    assert.equal(initial.draft, null)
    assert.equal(initial.pendingChange, false)
    assert.equal(initial.content, original)
    const v1 = initial.versions[0]

    // Saving an edit goes to a draft in plugin storage: the active directory stays untouched.
    const edited = original.replace('line b', 'line B\nline c')
    const savedDraft = await instance.request('skills.saveDraft', {
      id: 'global/demo',
      baseHash: initial.summary.hash,
      baseTreeHash: initial.summary.treeHash,
      content: edited,
      note: '补充一行'
    })
    assert.ok(savedDraft.draftHash)
    assert.equal(fs.readFileSync(filePath, 'utf8'), original)
    assert.deepEqual(instance.posts[instance.posts.length - 1], {
      event: 'skills.changed',
      payload: { reason: 'draft-save' }
    })

    let detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.content, original)
    assert.equal(detail.summary.hash, initial.summary.hash)
    assert.equal(detail.summary.hasDraft, true)
    assert.equal(detail.versions.length, 1)
    assert.ok(detail.draft)
    assert.equal(detail.draft?.content, edited)
    assert.equal(detail.draft?.note, '补充一行')
    assert.equal(detail.draft?.baseMatchesActive, true)
    assert.deepEqual(detail.draft?.issues, [])
    assert.equal(detail.draft?.diff.identical, false)
    assert.ok((detail.draft?.diff.adds ?? 0) >= 1)
    assert.match(detail.draft?.diff.unified ?? '', /\+line c/)

    // Risk checks, stale base hashes, empty and unchanged drafts are refused; the stored draft stays.
    await assert.rejects(
      instance.request('skills.saveDraft', {
        id: 'global/demo',
        baseHash: initial.summary.hash,
        baseTreeHash: initial.summary.treeHash,
        content: '# no frontmatter\n',
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('skills.saveDraft', {
        id: 'global/demo',
        baseHash: initial.summary.hash,
        baseTreeHash: initial.summary.treeHash,
        content: original.replace('line b', 'line B\nrm -rf /\n'),
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('skills.saveDraft', {
        id: 'global/demo',
        baseHash: 'stale-base-hash',
        baseTreeHash: initial.summary.treeHash,
        content: `${edited}\nstale`,
        note: '过期写入'
      }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await assert.rejects(
      instance.request('skills.saveDraft', {
        id: 'global/demo',
        baseHash: initial.summary.hash,
        baseTreeHash: initial.summary.treeHash,
        content: '   \n',
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('skills.saveDraft', {
        id: 'global/demo',
        baseHash: initial.summary.hash,
        baseTreeHash: initial.summary.treeHash,
        content: original,
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.draft?.content, edited)
    assert.equal(fs.readFileSync(filePath, 'utf8'), original)

    // Publishing writes the draft to the active directory, records a version and clears the draft.
    const published = await instance.request('skills.publishDraft', { id: 'global/demo', note: '' })
    assert.ok(published.versionId)
    assert.equal(fs.readFileSync(filePath, 'utf8'), edited)
    assert.deepEqual(instance.posts[instance.posts.length - 1], {
      event: 'skills.changed',
      payload: { reason: 'publish' }
    })
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.content, edited)
    assert.equal(detail.draft, null)
    assert.equal(detail.summary.hasDraft, false)
    assert.equal(detail.versions.length, 2)
    assert.equal(detail.versions[1].origin, 'publish')
    assert.equal(detail.versions[1].note, '补充一行')
    assert.equal(detail.versions[1].id, published.versionId)
    assert.equal(detail.summary.activeVersionId, published.versionId)
    await assert.rejects(
      instance.request('skills.publishDraft', { id: 'global/demo', note: '' }),
      (error: unknown) => codeOf(error) === 'not_found'
    )

    const diff = await instance.request('history.diff', {
      id: 'global/demo',
      from: v1.id,
      to: published.versionId
    })
    assert.equal(diff.diff.identical, false)
    assert.ok(diff.diff.adds >= 1)
    assert.match(diff.fromLabel, /^v1/)
    assert.match(diff.toLabel, /^v2/)
    assert.match(diff.diff.unified, /\+line c/)

    // External modification on disk is detected and recorded by refresh.
    const external = `${edited}\nexternal line\n`
    fs.writeFileSync(filePath, external, 'utf8')
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.externalRecorded, 1)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions.length, 3)
    assert.equal(detail.versions[2].origin, 'external')
    assert.equal(detail.summary.changedSinceSnapshot, false)
    assert.equal(detail.summary.activeVersionId, detail.versions[2].id)

    // Another external edit after refresh shows up as a pending diff until recorded.
    const pending = `${external}pending line\n`
    fs.writeFileSync(filePath, pending, 'utf8')
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.pendingChange, true)
    assert.ok(detail.pendingDiff && !detail.pendingDiff.identical)
    assert.match(detail.pendingDiff?.unified ?? '', /\+pending line/)
    const recorded = await instance.request('history.recordCurrent', {
      id: 'global/demo',
      note: '手动记录盘上内容'
    })
    assert.equal(recorded.version.origin, 'manual')
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.pendingChange, false)

    // Drafts based on an externally modified active file cannot be published; discarding works.
    const draftOnPending = await instance.request('skills.saveDraft', {
      id: 'global/demo',
      baseHash: detail.summary.hash,
      baseTreeHash: detail.summary.treeHash,
      content: `${original}\n# draft line\n`,
      note: '基于 pending'
    })
    assert.ok(draftOnPending.draftHash)
    const changedAfterDraft = `${pending}changed again\n`
    fs.writeFileSync(filePath, changedAfterDraft, 'utf8')
    await assert.rejects(
      instance.request('skills.publishDraft', { id: 'global/demo', note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.draft?.baseMatchesActive, false)
    assert.equal(fs.readFileSync(filePath, 'utf8'), changedAfterDraft)
    await instance.request('skills.discardDraft', { id: 'global/demo' })
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.draft, null)
    assert.equal(detail.summary.hasDraft, false)
    assert.equal(fs.readFileSync(filePath, 'utf8'), changedAfterDraft)

    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.externalRecorded, 1)

    // Roll back to v1 after an unrecorded external change: current content is auto-preserved.
    const unrecorded = `${changedAfterDraft}unrecorded change\n`
    fs.writeFileSync(filePath, unrecorded, 'utf8')
    const rolled = await instance.request('history.rollback', {
      id: 'global/demo',
      versionId: v1.id,
      note: ''
    })
    assert.ok(rolled.backupVersionId)
    assert.equal(fs.readFileSync(filePath, 'utf8'), original)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    const origins = detail.versions.map((version) => version.origin)
    assert.equal(origins[origins.length - 1], 'rollback')
    assert.equal(origins[origins.length - 2], 'backup')
    assert.equal(detail.versions[detail.versions.length - 2].note, '回退前自动保留当前版本')
    assert.equal(detail.versions[detail.versions.length - 1].id, rolled.versionId)
    assert.equal(detail.summary.activeVersionId, rolled.versionId)
    assert.equal(detail.content, original)
    assert.equal(
      await instance
        .request('history.diff', { id: 'global/demo', from: rolled.backupVersionId!, to: v1.id })
        .then((response) => response.diff.identical),
      false
    )

    // Annotate the baseline note.
    const annotated = await instance.request('history.annotate', {
      id: 'global/demo',
      versionId: v1.id,
      note: '初始基线（已核对）'
    })
    assert.equal(annotated.version.note, '初始基线（已核对）')
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions[0].note, '初始基线（已核对）')

    // Diff against live disk content.
    const currentDiff = await instance.request('history.diff', {
      id: 'global/demo',
      from: v1.id,
      to: 'current'
    })
    assert.equal(currentDiff.diff.identical, true)
    assert.equal(currentDiff.toLabel, '当前磁盘内容')

    // Rolling back to the same content again is refused.
    await assert.rejects(
      instance.request('history.rollback', { id: 'global/demo', versionId: v1.id, note: '' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('disable, delete to trash, restore and create skills', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-3', '开发主管')
    const demoDir = ws.addSkill({ scope: 'global' }, 'demo', { name: 'demo' })
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    // Disable renames SKILL.md -> SKILL.md.disabled and stays readable; enable reverses it.
    const disabled = await instance.request('skills.setEnabled', { id: 'global/demo', enabled: false })
    assert.equal(disabled.enabled, false)
    assert.equal(fs.existsSync(path.join(demoDir, 'SKILL.md')), false)
    assert.equal(fs.existsSync(path.join(demoDir, 'SKILL.md.disabled')), true)
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.skills.find((s) => s.id === 'global/demo')?.enabled, false)
    const disabledDetail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.match(disabledDetail.summary.filePath, /SKILL\.md\.disabled$/)
    assert.match(disabledDetail.content, /name: demo/)
    await instance.request('skills.setEnabled', { id: 'global/demo', enabled: true })
    assert.equal(fs.existsSync(path.join(demoDir, 'SKILL.md')), true)

    // Delete moves the directory into .trash (no hard delete) and keeps history.
    const deleted = await instance.request('skills.delete', { id: 'global/demo' })
    assert.ok(deleted.trashId)
    assert.equal(fs.existsSync(demoDir), false)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.skills.some((s) => s.id === 'global/demo'), false)
    assert.equal(refreshed.trash.length, 1)
    assert.ok(fs.existsSync(refreshed.trash[0].trashPath))
    assert.ok(refreshed.trash[0].trashPath.includes(`${path.sep}.trash${path.sep}`))

    // Restore moves it back and the history is still attached to the same skill id.
    const restored = await instance.request('trash.restore', { trashId: deleted.trashId })
    assert.equal(restored.skillId, 'global/demo')
    assert.equal(fs.existsSync(path.join(demoDir, 'SKILL.md')), true)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.trash.length, 0)
    const restoredSkill = refreshed.skills.find((s) => s.id === 'global/demo')
    assert.ok(restoredSkill)
    assert.ok(restoredSkill.versionCount >= 1)

    // Create a global skill and a bot-private skill.
    const createdGlobal = await instance.request('skills.create', {
      scope: 'global',
      dirName: 'new-skill',
      name: '新技能',
      description: '自动生成模板'
    })
    assert.equal(createdGlobal.id, 'global/new-skill')
    const createdBot = await instance.request('skills.create', {
      scope: 'bot',
      botId: 'bot-3',
      dirName: 'bot-skill',
      content: serializeSkillFile({ name: 'bot-skill', description: '自定义内容' })
    })
    assert.equal(createdBot.id, 'bot/bot-3/bot-skill')
    refreshed = await instance.request('skills.refresh')
    const newSkill = refreshed.skills.find((s) => s.id === 'global/new-skill')
    assert.equal(newSkill?.name, '新技能')
    assert.equal(newSkill?.description, '自动生成模板')
    const newDetail = await instance.request('skills.detail', { id: 'global/new-skill' })
    assert.equal(newDetail.versions[0].origin, 'create')
    assert.ok(refreshed.skills.some((s) => s.id === 'bot/bot-3/bot-skill' && s.botName === '开发主管'))

    // Duplicate create and traversal-like names are refused.
    await assert.rejects(
      instance.request('skills.create', { scope: 'global', dirName: 'new-skill' }),
      (error: unknown) => (error as { code?: string }).code === 'conflict'
    )
    await assert.rejects(
      instance.request('skills.create', { scope: 'global', dirName: '../escape' }),
      (error: unknown) => (error as { code?: string }).code === 'invalid_params'
    )
    await assert.rejects(
      instance.request('skills.create', { scope: 'bot', botId: 'missing-bot', dirName: 'x' }),
      (error: unknown) => (error as { code?: string }).code === 'not_found'
    )
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('share a skill by copy and by symlink, with provenance and drift detection', async () => {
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

    // Copy into bot-1.
    const copied = await instance.request('sharing.share', {
      sourceId: 'global/source-skill',
      targetBotId: 'bot-1',
      mode: 'copy'
    })
    assert.equal(copied.targetSkillId, 'bot/bot-1/source-skill')
    assert.ok(fs.existsSync(path.join(copied.targetPath, 'SKILL.md')))
    assert.ok(fs.existsSync(path.join(copied.targetPath, 'scripts', 'run.sh')))
    let refreshed = await instance.request('skills.refresh')
    let target = refreshed.skills.find((s) => s.id === 'bot/bot-1/source-skill')
    assert.ok(target)
    assert.equal(target.isSymlink, false)
    assert.equal(target.provenance?.mode, 'copy')
    assert.equal(target.provenance?.fromSkillId, 'global/source-skill')
    let group = refreshed.sharing.find((g) => g.name === 'source-skill')
    assert.ok(group)
    assert.equal(group.status, 'identical')
    assert.equal(group.botCount, 1)

    // Editing the copy creates drift, visible in sharing and in refresh.
    fs.appendFileSync(path.join(copied.targetPath, 'SKILL.md'), '\n本地改动\n', 'utf8')
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.externalRecorded, 1)
    group = refreshed.sharing.find((g) => g.name === 'source-skill')
    assert.ok(group)
    assert.equal(group.status, 'drifted')

    // Symlink into bot-2 uses a directory link whose real path matches the source.
    const linked = await instance.request('sharing.share', {
      sourceId: 'global/source-skill',
      targetBotId: 'bot-2',
      mode: 'symlink'
    })
    assert.equal(linked.targetSkillId, 'bot/bot-2/source-skill')
    refreshed = await instance.request('skills.refresh')
    target = refreshed.skills.find((s) => s.id === 'bot/bot-2/source-skill')
    assert.ok(target)
    assert.equal(target.isSymlink, true)
    assert.equal(target.provenance?.mode, 'symlink')
    const sourceSkill = refreshed.skills.find((s) => s.id === 'global/source-skill')
    assert.ok(sourceSkill)
    assert.equal(
      target.realDirPath.toLowerCase(),
      sourceSkill.realDirPath.toLowerCase()
    )
    group = refreshed.sharing.find((g) => g.name === 'source-skill')
    assert.ok(group)
    assert.equal(group.hasSymlink, true)
    assert.equal(group.botCount, 2)
    assert.equal(group.status, 'drifted')
    const linkedMember = group.members.find((m) => m.skillId === 'bot/bot-2/source-skill')
    assert.equal(linkedMember?.samePathAs, 'global/source-skill')

    // Conflicts: same target again, sharing to the same bot, unknown target bot, unknown source.
    await assert.rejects(
      instance.request('sharing.share', {
        sourceId: 'global/source-skill',
        targetBotId: 'bot-2',
        mode: 'symlink'
      }),
      (error: unknown) => (error as { code?: string }).code === 'conflict'
    )
    await assert.rejects(
      instance.request('sharing.share', {
        sourceId: 'bot/bot-1/source-skill',
        targetBotId: 'bot-1',
        mode: 'copy'
      }),
      (error: unknown) => (error as { code?: string }).code === 'invalid_params'
    )
    await assert.rejects(
      instance.request('sharing.share', {
        sourceId: 'global/source-skill',
        targetBotId: 'nope',
        mode: 'copy'
      }),
      (error: unknown) => (error as { code?: string }).code === 'not_found'
    )
    await assert.rejects(
      instance.request('skills.detail', { id: 'global/does-not-exist' }),
      (error: unknown) => (error as { code?: string }).code === 'not_found'
    )
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('whole-directory snapshots, file-level diff and rollback restore scripts, notes and binary assets', async () => {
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
    const codeOf = (error: unknown) => (error as { code?: string }).code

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

    // Publishing a draft replaces SKILL.md and records the whole tree; scripts stay untouched.
    await instance.request('skills.saveDraft', {
      id: 'global/demo',
      baseHash: detail.summary.hash,
      baseTreeHash: detail.summary.treeHash,
      content: edited,
      note: '发布新版本'
    })
    // Any resource change after the draft was saved makes the draft base stale.
    ws.writeFile(dir, 'scripts/run.sh', 'echo v2-tmp\n')
    let staleDetail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(staleDetail.draft?.baseMatchesActive, false)
    await assert.rejects(
      instance.request('skills.publishDraft', { id: 'global/demo', note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await assert.rejects(
      instance.request('skills.saveDraft', {
        id: 'global/demo',
        baseHash: detail.summary.hash,
        baseTreeHash: detail.summary.treeHash,
        content: edited,
        note: ''
      }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await instance.request('skills.discardDraft', { id: 'global/demo' })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    await instance.request('skills.refresh')
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    await instance.request('skills.saveDraft', {
      id: 'global/demo',
      baseHash: detail.summary.hash,
      baseTreeHash: detail.summary.treeHash,
      content: edited,
      note: '发布新版本'
    })
    const published = await instance.request('skills.publishDraft', { id: 'global/demo', note: '' })
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), edited)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo v1\n')
    assert.equal(fs.readFileSync(path.join(dir, 'notes', 'guide.md'), 'utf8'), 'guide v1\n')
    assert.deepEqual(readBytes('assets/logo.bin'), Array.from(originalBytes))
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.versions[1].id, published.versionId)
    assert.equal(detail.versions[1].origin, 'publish')
    assert.equal(detail.versions[1].fileCount, 4)
    assert.equal(detail.versions[1].note, '发布新版本')
    assert.equal(detail.summary.activeVersionId, published.versionId)
    const v2 = detail.versions[1]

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
    assert.equal(detail.pendingChange, false)
    assert.equal(detail.pendingFileChanges.length, 0)

    // File-level diff between the publish version and the external version (SKILL.md unchanged).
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
    assert.equal(treeDiff.fileChanges.find((change) => change.path === 'notes/guide.md')?.oldSize, 9)

    // Unrecorded changes (stray nested file + script edit) before rollback are auto-preserved.
    ws.writeFile(dir, 'scripts/run.sh', 'echo unrecorded\n')
    ws.writeFile(dir, 'stray/deep/file.txt', 'stray\n')
    const rolled = await instance.request('history.rollback', {
      id: 'global/demo',
      versionId: v1.id,
      note: ''
    })
    assert.ok(rolled.backupVersionId)
    // Whole directory is back to the v1 state: SKILL.md, scripts, notes and binary asset restored;
    // files added later are removed and emptied directories pruned.
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), original)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo v1\n')
    assert.equal(fs.readFileSync(path.join(dir, 'notes', 'guide.md'), 'utf8'), 'guide v1\n')
    assert.deepEqual(readBytes('assets/logo.bin'), Array.from(originalBytes))
    assert.equal(fs.existsSync(path.join(dir, 'extra', 'new.txt')), false)
    assert.equal(fs.existsSync(path.join(dir, 'extra')), false)
    assert.equal(fs.existsSync(path.join(dir, 'stray', 'deep', 'file.txt')), false)
    assert.equal(fs.existsSync(path.join(dir, 'stray')), false)

    detail = await instance.request('skills.detail', { id: 'global/demo' })
    const origins = detail.versions.map((version) => version.origin)
    assert.equal(origins[origins.length - 1], 'rollback')
    assert.equal(origins[origins.length - 2], 'backup')
    assert.equal(detail.versions[detail.versions.length - 1].id, rolled.versionId)
    assert.equal(detail.versions[detail.versions.length - 1].treeHash, v1.treeHash)
    assert.equal(detail.summary.activeVersionId, rolled.versionId)
    assert.equal(detail.versions[detail.versions.length - 1].fileCount, 4)
    assert.equal(detail.pendingChange, false)

    // The backup version captured the unrecorded tree including the stray file.
    const backupId = rolled.backupVersionId!
    const backupDiff = await instance.request('history.diff', {
      id: 'global/demo',
      from: v1.id,
      to: backupId
    })
    assert.ok(backupDiff.fileChanges.some((change) => change.type === 'added' && change.path === 'stray/deep/file.txt'))

    // Rollback again to the same version is refused; diff against live disk is clean.
    await assert.rejects(
      instance.request('history.rollback', { id: 'global/demo', versionId: v1.id, note: '' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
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
