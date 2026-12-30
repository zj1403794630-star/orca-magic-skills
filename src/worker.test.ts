// Runs src/worker.ts's activate(orca) over a mock host, pointed at temp fixture directories
// through the `sp.config` storage key, with real files on disk. Proposal-backed writes go
// through proposal.create -> proposal.publish (or proposal.discard); enable/disable and delete
// call the direct skills.setEnabled / skills.delete handlers. Responses are slim: contents,
// versions, diffs and proposal previews are fetched lazily in bounded pages.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { createTempWorkspace, type TempWorkspace } from './test-fixtures'
import { serializeSkillFile } from './core/text'
import { EMPTY_DIFF_REF } from './types'
import type { VersionSummary } from './types'
import * as worker from './worker'

const COMMON_SCRIPT = '#!/bin/sh\necho common\n'
const RESPONSE_LIMIT = 262_144

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

async function mountOn(ws: TempWorkspace) {
  const host = mockHost({
    storage: {
      'sp.config': {
        botsDir: ws.botsDir,
        globalSkillsDir: ws.globalSkillsDir,
        blobDir: path.join(ws.root, 'blob-store')
      }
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

async function versionsOf(instance: TestWorker, id: string): Promise<VersionSummary[]> {
  const out: VersionSummary[] = []
  let offset = 0
  for (;;) {
    const page = await instance.request('history.versions', { id, offset, limit: 20 })
    out.push(...page.versions)
    if (!page.hasMore) break
    offset += page.versions.length
  }
  return out
}


async function waitForCondition(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('timed out waiting for condition')
}

async function contentOf(instance: TestWorker, id: string, filePath = 'SKILL.md'): Promise<string> {
  let offset = 0
  let text = ''
  for (;;) {
    const chunk = await instance.request('skills.fileContent', {
      id,
      path: filePath,
      offset,
      limit: 32_000
    })
    text += chunk.content
    if (!chunk.hasMore) break
    offset += chunk.content.length
  }
  return text
}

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

    const { host, instance } = await mountOn(ws)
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
    assert.ok(jsonBytes(first) < RESPONSE_LIMIT)

    // Snapshot contents live in the disk blob store, never in orca.storage (256 KiB per value).
    const storageKeys = Object.keys(host.data().storage)
    assert.equal(storageKeys.some((key) => key.startsWith('sp.blob.')), false)
    assert.ok(fs.readdirSync(path.join(ws.root, 'blob-store')).length > 0)

    const parked = first.skills.find((skill) => skill.id === 'global/parked')
    assert.ok(parked)
    assert.equal(parked.enabled, false)
    assert.equal(parked.disabledLocation, 'disabled-dir')
    assert.equal(parked.dirPath, path.join(disabledRoot, 'parked'))
    assert.ok(parked.activeVersionId)
    assert.equal(parked.activeVersionNumber, 1)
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

test('edit proposals: slim detail, lazy content, preview, publish and discard', async () => {
  await withWorkspace(async (ws) => {
    const original = serializeSkillFile({ name: 'demo', description: '演示', body: 'line a\nline b\n' })
    const dir = ws.addSkill({ scope: 'global' }, 'demo', { content: original })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    const filePath = path.join(dir, 'SKILL.md')
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    const initial = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(initial.summary.pendingProposalCount, 0)
    assert.equal(initial.summary.activeVersionNumber, 1)
    assert.equal(initial.resourceTotal, 1)
    assert.equal('content' in initial, false)
    assert.equal('versions' in initial, false)
    assert.equal(await contentOf(instance, 'global/demo'), original)
    const initialVersions = await versionsOf(instance, 'global/demo')
    assert.equal(initialVersions.length, 1)
    assert.equal(initialVersions[0].fileCount, 2)
    const v1 = initialVersions[0]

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
    assert.deepEqual(summary.preview.fileStats, { added: 0, modified: 1, removed: 0 })
    assert.equal(summary.preview.hasFileChanges, true)
    assert.equal('fileChanges' in summary.preview, false)
    assert.equal(summary.note, '补充一行')
    assert.equal(refreshed.skills.find((skill) => skill.id === 'global/demo')?.pendingProposalCount, 1)
    assert.ok(jsonBytes(refreshed) < RESPONSE_LIMIT)

    const preview = await instance.request('proposal.preview', { id: created.id })
    assert.equal(preview.fileTotal, 1)
    assert.deepEqual(preview.fileChanges.map((change) => change.path), ['SKILL.md'])
    assert.match(preview.skillDiff?.unified ?? '', /\+line c/)
    assert.equal(preview.hasMoreFiles, false)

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
    const replacedPreview = await instance.request('proposal.preview', { id: replaced.id })
    assert.match(replacedPreview.skillDiff?.unified ?? '', /\+second draft/)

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
    const detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.summary.activeVersionId, published.versionId)
    assert.equal(detail.summary.activeVersionNumber, 2)
    assert.equal(detail.summary.pendingProposalCount, 0)
    assert.equal(await contentOf(instance, 'global/demo'), edited)
    const versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions.length, 2)
    assert.equal(versions[0].origin, 'publish')
    assert.equal(versions[0].note, '补充一行')
    assert.equal(versions[0].id, published.versionId)
    assert.equal(versions[0].fileCount, 2)
    assert.equal(versions[1].id, v1.id)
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
    assert.deepEqual(diff.fileStats, { added: 0, modified: 1, removed: 0 })
    assert.equal(diff.fileChanges.length, 1)
    assert.equal(diff.fileChanges[0].path, 'SKILL.md')
    assert.equal(diff.fileChanges[0].diffOmitted, true)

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
    assert.match(staleSummary.preview.staleReason ?? '', /生效目录在打开编辑后已变化/)
    await assert.rejects(
      instance.request('proposal.publish', { id: staleDraft.id, note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    await instance.request('proposal.discard', { id: staleDraft.id })
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('whole-directory snapshots, paged diffs and rollback proposals restore scripts, notes and binary assets', async () => {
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
    assert.equal(detail.resourceTotal, 3)
    assert.deepEqual(
      detail.resources.map((resource) => resource.path),
      ['assets/logo.bin', 'notes/guide.md', 'scripts/run.sh']
    )
    assert.equal(
      detail.resources.find((resource) => resource.path === 'assets/logo.bin')?.encoding,
      'base64'
    )
    assert.equal(detail.pendingChange, false)
    let versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions.length, 1)
    assert.equal(versions[0].fileCount, 4)
    const v1 = versions[0]
    // The oldest version can be compared against the empty baseline (all files added).
    const baselineDiff = await instance.request('history.diff', {
      id: 'global/demo',
      from: EMPTY_DIFF_REF,
      to: v1.id
    })
    assert.match(baselineDiff.fromLabel, /空基线/)
    assert.equal(baselineDiff.fromHash, '')
    assert.equal(baselineDiff.diff.identical, false)
    assert.ok(baselineDiff.diff.adds > 0)
    assert.equal(baselineDiff.diff.dels, 0)
    assert.deepEqual(baselineDiff.fileStats, { added: 4, modified: 0, removed: 0 })
    const baselineScript = baselineDiff.fileChanges.find((change) => change.path === 'scripts/run.sh')
    assert.equal(baselineScript?.type, 'added')
    assert.match(baselineScript?.diff?.unified ?? '', /\+echo v1/)
    assert.equal(
      baselineDiff.fileChanges.find((change) => change.path === 'assets/logo.bin')?.binary,
      true
    )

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
    versions = await versionsOf(instance, 'global/demo')
    const v2 = versions[0]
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

    // Before refresh: slim detail flags + lazy pending diff page expose the unrecorded changes.
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.pendingChange, true)
    assert.equal(detail.pendingFileCount, 4)
    assert.equal(detail.pendingResourcesChanged, true)
    const pendingPage = await instance.request('skills.pendingDiff', {
      id: 'global/demo',
      fileOffset: 0,
      fileLimit: 15
    })
    assert.equal(pendingPage.pendingChange, true)
    assert.equal(pendingPage.diff, null)
    assert.deepEqual(pendingPage.fileStats, { added: 1, modified: 2, removed: 1 })
    assert.deepEqual(
      pendingPage.fileChanges.map((change) => `${change.type}:${change.path}`),
      [
        'modified:assets/logo.bin',
        'added:extra/new.txt',
        'removed:notes/guide.md',
        'modified:scripts/run.sh'
      ]
    )
    assert.match(
      pendingPage.fileChanges.find((change) => change.path === 'scripts/run.sh')?.diff?.unified ?? '',
      /\+echo v2/
    )
    assert.equal(pendingPage.fileChanges.find((change) => change.path === 'assets/logo.bin')?.binary, true)

    // Undeclared direct writes are auto-recorded clearly as "直写自动记录".
    const undeclaredRefresh = await instance.request('skills.refresh')
    assert.equal(undeclaredRefresh.externalRecorded, 0)
    assert.equal(undeclaredRefresh.sessionRecorded, 0)
    assert.equal(undeclaredRefresh.autoRecorded, 1)
    assert.equal(undeclaredRefresh.autoMerged, 0)
    assert.equal(undeclaredRefresh.sessionsActive, 0)
    versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions.length, 3)
    const autoVersion = versions[0]
    assert.equal(autoVersion.origin, 'auto-write')
    assert.match(autoVersion.note, /直写自动记录/)
    assert.match(autoVersion.note, /文件变化：新增 1、修改 2、删除 1/)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.pendingChange, false)
    assert.equal(detail.summary.session, undefined)

    // Explicit session: marker present -> only checkpoint, even across several refreshes/edits.
    ws.writeFile(dir, '.skill-edit.json', JSON.stringify({ author: 'bot', note: '升级脚本与资源' }))
    const openRefresh = await instance.request('skills.refresh')
    assert.equal(openRefresh.externalRecorded, 0)
    assert.equal(openRefresh.sessionRecorded, 0)
    assert.equal(openRefresh.autoSessionRecorded, 0)
    assert.equal(openRefresh.sessionsActive, 1)
    versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions.length, 3)
    const activeSkill = openRefresh.skills.find((skill) => skill.id === 'global/demo')
    assert.equal(activeSkill?.session?.active, true)
    assert.equal(activeSkill?.session?.auto, undefined)
    assert.equal(activeSkill?.session?.author, 'bot')
    assert.equal(activeSkill?.session?.note, '升级脚本与资源')
    assert.equal(activeSkill?.session?.markerFile, '.skill-edit.json')
    assert.equal(activeSkill?.session?.checkpoint?.treeHash, activeSkill?.treeHash)
    assert.equal(activeSkill?.session?.checkpoint?.fileCount, 4)
    assert.equal(activeSkill?.changedSinceSnapshot, false)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.summary.session?.active, true)
    const checkpointPage = await instance.request('session.checkpoint', {
      id: 'global/demo',
      fileOffset: 0,
      fileLimit: 10
    })
    assert.equal(checkpointPage.total, 4)
    assert.equal(checkpointPage.hasMore, false)
    assert.equal(checkpointPage.files.some((file) => file.path.startsWith('.')), false)
    assert.equal(checkpointPage.checkpoint.treeHash, activeSkill?.treeHash)
    assert.ok(jsonBytes(checkpointPage) < RESPONSE_LIMIT)

    // More edits while the session is open still produce no version; checkpoint refreshes.
    ws.writeFile(dir, 'scripts/run.sh', 'echo v2b\n')
    const openRefresh2 = await instance.request('skills.refresh')
    assert.equal(openRefresh2.sessionsActive, 1)
    assert.equal(openRefresh2.sessionRecorded, 0)
    versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions.length, 3)
    const activeSkill2 = openRefresh2.skills.find((skill) => skill.id === 'global/demo')
    assert.notEqual(activeSkill2?.session?.checkpoint?.treeHash, activeSkill?.session?.checkpoint?.treeHash)
    assert.equal(activeSkill2?.session?.checkpoint?.fileCount, 4)

    // Marker removed: exactly ONE session version for the net change, checkpoint/session cleared.
    fs.rmSync(path.join(dir, '.skill-edit.json'))
    const refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.externalRecorded, 0)
    assert.equal(refreshed.sessionRecorded, 1)
    assert.equal(refreshed.sessionsActive, 0)
    versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions.length, 4)
    const v3 = versions[0]
    assert.equal(v3.origin, 'session')
    assert.match(v3.note, /会话结束：SKILL\.md 未变/)
    assert.match(v3.note, /作者：bot/)
    assert.match(v3.note, /说明：升级脚本与资源/)
    assert.match(v3.note, /文件变化：新增 0、修改 1、删除 0/)
    assert.equal(v3.fileCount, 4)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.summary.activeVersionId, v3.id)
    assert.equal(detail.pendingChange, false)
    assert.equal(detail.summary.session, undefined)
    await assert.rejects(
      instance.request('session.checkpoint', { id: 'global/demo' }),
      (error: unknown) => codeOf(error) === 'not_found'
    )

    // File-level diff between publish version and external version (SKILL.md unchanged).
    const treeDiff = await instance.request('history.diff', {
      id: 'global/demo',
      from: v2.id,
      to: autoVersion.id
    })
    assert.equal(treeDiff.diff.identical, true)
    assert.deepEqual(treeDiff.fileStats, { added: 1, modified: 2, removed: 1 })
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
    const addedChange = treeDiff.fileChanges.find((change) => change.path === 'extra/new.txt')
    assert.equal(addedChange?.type, 'added')
    assert.match(addedChange?.diff?.unified ?? '', /\+added later/)
    const removedChange = treeDiff.fileChanges.find((change) => change.path === 'notes/guide.md')
    assert.equal(removedChange?.type, 'removed')
    assert.match(removedChange?.diff?.unified ?? '', /-guide v1/)
    const binaryChange = treeDiff.fileChanges.find((change) => change.path === 'assets/logo.bin')
    assert.equal(binaryChange?.binary, true)
    assert.equal(binaryChange?.diff, undefined)

    // Rollback is also a proposal; its full preview is paged lazily.
    const rollbackProposal = await instance.request('proposal.create', {
      kind: 'rollback',
      skillId: 'global/demo',
      versionId: v1.id,
      note: '回到基线'
    })
    const withProposals = await instance.request('skills.refresh')
    const rollbackSummary = withProposals.proposals.find((item) => item.id === rollbackProposal.id)
    assert.ok(rollbackSummary)
    assert.equal(rollbackSummary.preview.valid, true)
    assert.equal(rollbackSummary.preview.blocking, false)
    assert.deepEqual(rollbackSummary.preview.fileStats, { added: 1, modified: 3, removed: 1 })
    assert.ok(jsonBytes(withProposals) < RESPONSE_LIMIT)
    const rollbackPreview = await instance.request('proposal.preview', {
      id: rollbackProposal.id,
      fileOffset: 0,
      fileLimit: 15
    })
    assert.equal(rollbackPreview.fileTotal, 5)
    assert.equal(rollbackPreview.hasMoreFiles, false)
    assert.deepEqual(
      rollbackPreview.fileChanges.map((change) => `${change.type}:${change.path}`),
      [
        'modified:SKILL.md',
        'modified:assets/logo.bin',
        'removed:extra/new.txt',
        'added:notes/guide.md',
        'modified:scripts/run.sh'
      ]
    )
    assert.match(rollbackPreview.skillDiff?.unified ?? '', /-line B/)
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
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'), original)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo v1\n')
    assert.equal(fs.readFileSync(path.join(dir, 'notes', 'guide.md'), 'utf8'), 'guide v1\n')
    assert.deepEqual(readBytes('assets/logo.bin'), Array.from(originalBytes))
    assert.equal(fs.existsSync(path.join(dir, 'extra', 'new.txt')), false)
    assert.equal(fs.existsSync(path.join(dir, 'extra')), false)
    assert.equal(fs.existsSync(path.join(dir, 'stray')), false)
    versions = await versionsOf(instance, 'global/demo')
    const origins = versions.map((version) => version.origin)
    assert.equal(origins[1], 'backup')
    assert.equal(origins[0], 'rollback')
    assert.equal(versions[0].id, rolled.versionId)
    assert.equal(versions[0].treeHash, v1.treeHash)
    assert.equal(versions[0].note, '回到基线')
    assert.equal(versions[0].fileCount, 4)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.summary.activeVersionId, rolled.versionId)
    assert.equal(detail.pendingChange, false)

    // A rollback proposal whose target already matches the current tree is invalid and refused.
    const sameProposal = await instance.request('proposal.create', {
      kind: 'rollback',
      skillId: 'global/demo',
      versionId: v1.id,
      note: ''
    })
    const withSame = await instance.request('skills.refresh')
    const sameSummary = withSame.proposals.find((item) => item.id === sameProposal.id)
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
    assert.equal(liveDiff.fileTotal, 0)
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
    let versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions[0].origin, 'disable')
    assert.equal(versions[0].note, '暂时停用')
    assert.equal(demo?.activeVersionId, versions[0].id)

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
    versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions[0].origin, 'enable')
    assert.equal(demo?.activeVersionId, versions[0].id)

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

test('direct setEnabled and delete take effect immediately without proposals and record versions', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-3', '开发主管')
    const demoDir = ws.addSkill({ scope: 'global' }, 'demo', { name: 'demo', body: '# demo\n' })
    ws.writeFile(demoDir, 'scripts/run.sh', 'echo demo\n')
    const legacyDir = ws.addSkill({ scope: 'global' }, 'legacy', {
      name: 'legacy',
      description: '旧停用机制技能',
      disabled: true
    })
    const { instance } = await mountOn(ws)
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.proposals.length, 0)

    // Disable moves the whole directory immediately and records a disable version.
    const disabled = await instance.request('skills.setEnabled', {
      id: 'global/demo',
      enabled: false
    })
    assert.equal(disabled.enabled, false)
    assert.ok(disabled.versionId)
    assert.match(disabled.message, /禁用目录/)
    const disabledPath = path.join(`${ws.globalSkillsDir}-disabled`, 'demo')
    assert.equal(fs.existsSync(demoDir), false)
    assert.equal(fs.existsSync(path.join(disabledPath, 'SKILL.md')), true)
    assert.equal(fs.readFileSync(path.join(disabledPath, 'scripts', 'run.sh'), 'utf8'), 'echo demo\n')
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.proposals.length, 0)
    const disabledRow = refreshed.skills.find((skill) => skill.id === 'global/demo')
    assert.equal(disabledRow?.enabled, false)
    assert.equal(disabledRow?.disabledLocation, 'disabled-dir')
    let versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions[0].origin, 'disable')
    assert.equal(versions[0].id, disabled.versionId)

    await assert.rejects(
      instance.request('skills.setEnabled', { id: 'global/demo', enabled: false }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Enable moves it back and records an enable version.
    const enabled = await instance.request('skills.setEnabled', {
      id: 'global/demo',
      enabled: true
    })
    assert.equal(enabled.enabled, true)
    assert.ok(enabled.versionId)
    assert.equal(fs.existsSync(demoDir), true)
    assert.equal(fs.existsSync(disabledPath), false)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.proposals.length, 0)
    const enabledRow = refreshed.skills.find((skill) => skill.id === 'global/demo')
    assert.equal(enabledRow?.enabled, true)
    assert.equal(enabledRow?.disabledLocation, undefined)
    versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions[0].origin, 'enable')

    // Legacy SKILL.md.disabled skills are restored directly too.
    const legacyEnabled = await instance.request('skills.setEnabled', {
      id: 'global/legacy',
      enabled: true
    })
    assert.equal(legacyEnabled.enabled, true)
    assert.equal(fs.existsSync(path.join(legacyDir, 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(legacyDir, 'SKILL.md.disabled')), false)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.skills.find((skill) => skill.id === 'global/legacy')?.enabled, true)
    assert.equal(refreshed.proposals.length, 0)

    // Delete moves the directory into .trash immediately and records a delete version.
    const deleted = await instance.request('skills.delete', { id: 'global/demo' })
    assert.ok(deleted.trashId)
    assert.ok(deleted.versionId)
    assert.match(deleted.message, /回收站/)
    assert.equal(fs.existsSync(demoDir), false)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.proposals.length, 0)
    assert.equal(refreshed.skills.some((skill) => skill.id === 'global/demo'), false)
    assert.equal(refreshed.trash.length, 1)
    assert.equal(refreshed.trash[0].trashId, deleted.trashId)
    const trashPath = refreshed.trash[0].trashPath
    assert.equal(fs.existsSync(path.join(trashPath, 'SKILL.md')), true)
    assert.equal(fs.readFileSync(path.join(trashPath, 'scripts', 'run.sh'), 'utf8'), 'echo demo\n')

    await assert.rejects(
      instance.request('skills.delete', { id: 'global/demo' }),
      (error: unknown) => codeOf(error) === 'not_found'
    )

    // Restoring the trash entry brings it back; the delete version is recorded.
    const restoreProposal = await instance.request('proposal.create', {
      kind: 'restore',
      trashId: deleted.trashId
    })
    await instance.request('proposal.publish', { id: restoreProposal.id, note: '' })
    versions = await versionsOf(instance, 'global/demo')
    assert.ok(versions.some((version) => version.origin === 'delete' && version.id === deleted.versionId))
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('direct delete works for disabled-directory, bot-disabled and legacy SKILL.md.disabled skills', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-1', '开发主管')
    const legacyDir = ws.addSkill({ scope: 'global' }, 'legacy-del', {
      name: 'legacy-del',
      disabled: true
    })
    const parkedDir = ws.addSkill({ scope: 'global' }, 'parked-del', { name: 'parked-del' })
    const globalDisabledRoot = ws.globalSkillsDir + '-disabled'
    fs.mkdirSync(globalDisabledRoot, { recursive: true })
    const parkedPath = path.join(globalDisabledRoot, 'parked-del')
    fs.renameSync(parkedDir, parkedPath)

    const botParkedDir = ws.addSkill({ scope: 'bot', botId: 'bot-1' }, 'bot-parked', {
      name: 'bot-parked'
    })
    const botDisabledRoot = path.join(ws.botsDir, 'bot-1', 'skills-disabled')
    fs.mkdirSync(botDisabledRoot, { recursive: true })
    fs.renameSync(botParkedDir, path.join(botDisabledRoot, 'bot-parked'))

    const { instance } = await mountOn(ws)
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.skills.length, 3)
    assert.ok(
      refreshed.skills
        .filter((skill) => skill.id === 'global/legacy-del' || skill.id === 'global/parked-del' || skill.id === 'bot/bot-1/bot-parked')
        .every((skill) => skill.enabled === false)
    )

    // Disabled-directory skill: trash lives under the disabled root and records a delete version.
    const deletedParked = await instance.request('skills.delete', { id: 'global/parked-del' })
    assert.ok(deletedParked.trashId)
    assert.ok(deletedParked.versionId)
    assert.match(deletedParked.message, /回收站/)
    assert.equal(fs.existsSync(parkedPath), false)
    refreshed = await instance.request('skills.refresh')
    const parkedEntry = refreshed.trash.find((entry) => entry.trashId === deletedParked.trashId)
    assert.ok(parkedEntry)
    assert.equal(parkedEntry.originalPath, parkedPath)
    assert.ok(parkedEntry.trashPath.startsWith(path.join(globalDisabledRoot, '.trash') + path.sep))
    assert.equal(fs.existsSync(path.join(parkedEntry.trashPath, 'SKILL.md')), true)
    assert.equal(refreshed.skills.some((skill) => skill.id === 'global/parked-del'), false)

    // Legacy SKILL.md.disabled skill: whole directory moves to the active root's .trash.
    const deletedLegacy = await instance.request('skills.delete', { id: 'global/legacy-del' })
    assert.ok(deletedLegacy.trashId)
    assert.ok(deletedLegacy.versionId)
    assert.equal(fs.existsSync(legacyDir), false)
    refreshed = await instance.request('skills.refresh')
    const legacyEntry = refreshed.trash.find((entry) => entry.trashId === deletedLegacy.trashId)
    assert.ok(legacyEntry)
    assert.equal(legacyEntry.originalPath, legacyDir)
    assert.ok(legacyEntry.trashPath.startsWith(path.join(ws.globalSkillsDir, '.trash') + path.sep))
    assert.equal(
      fs.existsSync(path.join(legacyEntry.trashPath, 'SKILL.md.disabled')),
      true
    )
    assert.equal(refreshed.skills.some((skill) => skill.id === 'global/legacy-del'), false)

    // Bot disabled-directory skill: trash lives under that bot's skills-disabled root.
    const deletedBot = await instance.request('skills.delete', { id: 'bot/bot-1/bot-parked' })
    assert.ok(deletedBot.versionId)
    refreshed = await instance.request('skills.refresh')
    const botEntry = refreshed.trash.find((entry) => entry.trashId === deletedBot.trashId)
    assert.ok(botEntry)
    assert.ok(botEntry.trashPath.startsWith(path.join(botDisabledRoot, '.trash') + path.sep))
    assert.equal(refreshed.skills.length, 0)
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
    assert.equal(createSummary.preview.hasContentPreview, true)
    assert.deepEqual(createSummary.preview.fileStats, { added: 1, modified: 0, removed: 0 })
    const createPreview = await instance.request('proposal.preview', { id: createProposal.id })
    assert.match(createPreview.contentPreview ?? '', /name: 新技能/)
    assert.deepEqual(createPreview.fileChanges.map((change) => change.type), ['added'])
    assert.equal(fs.existsSync(path.join(ws.globalSkillsDir, 'new-skill')), false)
    const created = await instance.request('proposal.publish', { id: createProposal.id, note: '' })
    assert.ok(created.versionId)
    assert.equal(fs.existsSync(path.join(ws.globalSkillsDir, 'new-skill', 'SKILL.md')), true)
    refreshed = await instance.request('skills.refresh')
    const newSkill = refreshed.skills.find((skill) => skill.id === 'global/new-skill')
    assert.equal(newSkill?.name, '新技能')
    assert.equal(newSkill?.description, '提案创建')
    const newVersions = await versionsOf(instance, 'global/new-skill')
    assert.equal(newVersions[0].origin, 'create')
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
    assert.deepEqual(shareSummary?.preview.fileStats, { added: 2, modified: 0, removed: 0 })
    const copyPreview = await instance.request('proposal.preview', { id: copyProposal.id })
    assert.equal(copyPreview.fileTotal, 2)
    assert.equal(
      copyPreview.fileChanges.some((change) => change.path === 'scripts/run.sh' && change.type === 'added'),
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
    assert.deepEqual(shareSummary?.preview.fileStats, { added: 0, modified: 0, removed: 0 })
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
    const restoredVersions = await versionsOf(instance, 'global/source-skill')
    const origins = restoredVersions.map((version) => version.origin)
    assert.ok(origins.includes('delete'))
    assert.ok(origins.includes('restore'))
    assert.equal(origins[0], 'restore')
    assert.equal(restoredDetail.summary.activeVersionId, restored.versionId)
    assert.equal(restoredVersions[0].note, '从回收站恢复')
    assert.equal(restoredVersions[1].origin, 'delete')
    assert.equal(restoredVersions[1].note, '清理重复技能')

    await assert.rejects(
      instance.request('proposal.create', { kind: 'restore', trashId: 'missing-trash' }),
      (error: unknown) => codeOf(error) === 'not_found'
    )
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('agent tool hooks auto-open sessions for skill writes without relying on hook results, and refresh auto-closes them after idle', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-1', '开发主管')
    const botDir = ws.addSkill({ scope: 'bot', botId: 'bot-1' }, 'skill-a', {
      name: 'skill-a',
      body: '# a1\n'
    })
    ws.writeFile(botDir, 'scripts/run.sh', 'echo a1\n')
    const globalDir = ws.addSkill({ scope: 'global' }, 'global-a', {
      name: 'global-a',
      body: '# g1\n'
    })
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')
    const markerPath = path.join(botDir, '.skill-edit.json')

    // Read-only tools and shell tools are ignored by the hook watcher.
    await instance.hooks.fire('agent.tool.before', {
      agent: 'qoder-cn',
      workspaceId: 'ws-1',
      terminalId: 't-1',
      tool: 'Read',
      input: { file_path: path.join(botDir, 'SKILL.md') },
      callId: 'c-read'
    })
    await instance.hooks.fire('agent.tool.before', {
      agent: 'qoder-cn',
      workspaceId: 'ws-1',
      terminalId: 't-1',
      tool: 'Bash',
      input: { command: 'echo x >> scripts/run.sh' },
      callId: 'c-bash'
    })
    assert.equal(fs.existsSync(markerPath), false)

    // A write tool targeting a bot skill creates an auto marker (qoder-cn ignores hook results, so
    // the plugin does the work itself). Author uses bot name/id; note marks auto-open.
    const writeEvent = {
      agent: 'qoder-cn',
      workspaceId: 'ws-1',
      terminalId: 't-1',
      tool: 'Write',
      input: { file_path: path.join(botDir, 'SKILL.md') },
      callId: 'c-write'
    }
    const decision = await instance.hooks.fire('agent.tool.before', writeEvent)
    assert.equal(decision.kind, 'continue')
    assert.equal(fs.existsSync(markerPath), true)
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as {
      author?: string
      note?: string
      auto?: boolean
    }
    assert.equal(marker.auto, true)
    assert.equal(marker.author, '开发主管（bot-1）')
    assert.match(marker.note ?? '', /自动开启/)
    assert.match(marker.note ?? '', /Write/)
    assert.ok(
      instance.posts.some(
        (post) =>
          post.event === 'skills.changed' &&
          (post.payload as { reason?: string } | undefined)?.reason === 'auto-session-open'
      )
    )

    ws.writeFile(
      botDir,
      'SKILL.md',
      serializeSkillFile({ name: 'skill-a', description: 'skill-a 描述', body: '# a2\n' })
    )
    await instance.hooks.fire('agent.tool.after', {
      ...writeEvent,
      output: { ok: true }
    })

    // Refresh only checkpoints the auto session; no version is appended while it is active.
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionsActive, 1)
    assert.equal(refreshed.sessionRecorded, 0)
    assert.equal(refreshed.autoSessionRecorded, 0)
    assert.equal(refreshed.autoRecorded, 0)
    let botSkill = refreshed.skills.find((skill) => skill.id === 'bot/bot-1/skill-a')
    assert.equal(botSkill?.session?.active, true)
    assert.equal(botSkill?.session?.auto, true)
    assert.equal(botSkill?.session?.author, '开发主管（bot-1）')
    assert.match(botSkill?.session?.note ?? '', /自动开启/)
    assert.equal(botSkill?.versionCount, 1)

    // A global skill write uses the observing agent as author.
    const globalMarkerPath = path.join(globalDir, '.skill-edit.json')
    await instance.hooks.fire('agent.tool.before', {
      agent: 'qoder-cn',
      workspaceId: 'ws-1',
      terminalId: 't-1',
      tool: 'Edit',
      input: { file_path: path.join(globalDir, 'SKILL.md') },
      callId: 'c-global'
    })
    const globalMarker = JSON.parse(fs.readFileSync(globalMarkerPath, 'utf8')) as {
      author?: string
      auto?: boolean
    }
    assert.equal(globalMarker.auto, true)
    assert.equal(globalMarker.author, 'qoder-cn')

    // Simulate 20 minutes of inactivity on the auto marker: next refresh auto-closes it and
    // records exactly one session version with an explicit auto-close note.
    const old = new Date(Date.now() - 20 * 60_000)
    fs.utimesSync(markerPath, old, old)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.autoSessionRecorded, 1)
    assert.equal(refreshed.sessionRecorded, 0)
    assert.equal(refreshed.sessionsActive, 1) // global auto session is still recent
    assert.equal(fs.existsSync(markerPath), false)
    botSkill = refreshed.skills.find((skill) => skill.id === 'bot/bot-1/skill-a')
    assert.equal(botSkill?.session, undefined)
    assert.equal(botSkill?.versionCount, 2)
    let versions = await versionsOf(instance, 'bot/bot-1/skill-a')
    assert.equal(versions.length, 2)
    assert.equal(versions[0].origin, 'session')
    assert.match(versions[0].note, /自动会话收尾（空闲 15 分钟，作者：开发主管（bot-1）/)
    assert.match(versions[0].note, /自动开启/)
    assert.match(versions[0].note, /文件变化：新增 0、修改 1、删除 0/)

    // A bot-owned manual marker (no auto: true) is never auto-closed even if old.
    const manualDir = ws.addSkill({ scope: 'global' }, 'manual-skill', {
      name: 'manual-skill',
      body: '# manual\n'
    })
    const manualMarker = path.join(manualDir, '.skill-edit.json')
    fs.writeFileSync(manualMarker, JSON.stringify({ author: 'bot', note: '手工会话' }))
    fs.utimesSync(manualMarker, old, old)
    refreshed = await instance.request('skills.refresh')
    const manualSkill = refreshed.skills.find((skill) => skill.id === 'global/manual-skill')
    assert.equal(manualSkill?.session?.active, true)
    assert.equal(manualSkill?.session?.auto, undefined)
    assert.equal(fs.existsSync(manualMarker), true)
    assert.equal(refreshed.autoSessionRecorded, 0)
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('unhooked direct writes auto-record with debounce merge and manual record still works', async () => {
  await withWorkspace(async (ws) => {
    const dir = ws.addSkill({ scope: 'global' }, 'direct-demo', {
      name: 'direct-demo',
      body: '# v1\n'
    })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    // Simulate bash/external direct write without marker or hook.
    ws.writeFile(dir, 'scripts/run.sh', 'echo v2\n')
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.autoRecorded, 1)
    assert.equal(refreshed.autoMerged, 0)
    assert.equal(refreshed.sessionRecorded, 0)
    let versions = await versionsOf(instance, 'global/direct-demo')
    assert.equal(versions.length, 2)
    assert.equal(versions[0].origin, 'auto-write')
    assert.match(versions[0].note, /直写自动记录/)
    assert.match(versions[0].note, /可能来自 bash\/外部程序/)
    assert.match(versions[0].note, /文件变化：新增 0、修改 1、删除 0/)
    const autoId = versions[0].id
    let detail = await instance.request('skills.detail', { id: 'global/direct-demo' })
    assert.equal(detail.pendingChange, false)

    // A second direct write inside the debounce window merges into the same auto-write version.
    ws.writeFile(dir, 'scripts/run.sh', 'echo v3\n')
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.autoRecorded, 0)
    assert.equal(refreshed.autoMerged, 1)
    versions = await versionsOf(instance, 'global/direct-demo')
    assert.equal(versions.length, 2)
    assert.equal(versions[0].id, autoId)
    assert.match(versions[0].note, /直写自动记录/)
    assert.match(versions[0].note, /已自动合并连续改动/)
    detail = await instance.request('skills.detail', { id: 'global/direct-demo' })
    assert.equal(detail.pendingChange, false)
    const mergedHistory = await instance.request('history.diff', {
      id: 'global/direct-demo',
      from: autoId,
      to: 'current'
    })
    assert.equal(mergedHistory.diff.identical, true)

    // Manual "记录为新版本" remains available: record a fresh direct edit before the next refresh.
    ws.writeFile(dir, 'scripts/run.sh', 'echo manual\n')
    const manual = await instance.request('history.recordCurrent', {
      id: 'global/direct-demo',
      note: '手动留存'
    })
    assert.equal(manual.version.origin, 'manual')
    versions = await versionsOf(instance, 'global/direct-demo')
    assert.equal(versions.length, 3)
    assert.equal(versions[0].origin, 'manual')
    // A later direct change starts a new auto-write batch after a manual version.
    ws.writeFile(dir, 'scripts/run.sh', 'echo v4\n')
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.autoRecorded, 1)
    versions = await versionsOf(instance, 'global/direct-demo')
    assert.equal(versions.length, 4)
    assert.equal(versions[0].origin, 'auto-write')
    assert.notEqual(versions[0].id, autoId)
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('large skill (300+ files, >256 KiB binary, big diffs): every panel response stays under 262144 bytes', async () => {
  await withWorkspace(async (ws) => {
    // SKILL.md bigger than one content page (forces lazy paging).
    const bigBody = ['# big-skill', ''].concat(
      Array.from({ length: 2200 }, (_, i) => `line ${i + 1}: ${'内容内容内容'.repeat(2)}`)
    ).join('\n')
    const skillContent = serializeSkillFile({
      name: 'big-skill',
      description: '大数据测试技能',
      body: `${bigBody}\n`
    })
    assert.ok(skillContent.length > 32_000)
    const dir = ws.addSkill({ scope: 'global' }, 'big-skill', { content: skillContent })
    const expectedResources = 321
    for (let i = 0; i < 320; i++) {
      const folder = `files/${String(Math.floor(i / 20)).padStart(2, '0')}`
      ws.writeFile(dir, `${folder}/file-${String(i).padStart(3, '0')}.txt`, `resource ${i} ${'x'.repeat(20)}\n`)
    }
    // A binary file whose base64 blob is larger than Orca's 256 KiB per-value storage limit.
    const hugeBytes = new Uint8Array(320 * 1024)
    for (let i = 0; i < hugeBytes.length; i++) hugeBytes[i] = i % 251
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'assets', 'huge.bin'), hugeBytes)

    const { host, instance } = await mountOn(ws)

    // 1) Refresh payload stays small and blobs are stored on disk (not in orca.storage).
    const refreshed = await instance.request('skills.refresh')
    const refreshBytes = jsonBytes(refreshed)
    assert.ok(refreshBytes < RESPONSE_LIMIT, `refresh bytes ${refreshBytes}`)
    assert.ok(refreshBytes < 100_000, `expected a slim refresh, got ${refreshBytes}`)
    const storageKeys = Object.keys(host.data().storage)
    assert.equal(storageKeys.some((key) => key.startsWith('sp.blob.')), false)
    const blobFiles = fs.readdirSync(path.join(ws.root, 'blob-store'))
    assert.ok(blobFiles.length >= expectedResources + 1)
    const largeBlobOnDisk = blobFiles.some(
      (file) => fs.statSync(path.join(ws.root, 'blob-store', file)).size > RESPONSE_LIMIT
    )
    assert.equal(largeBlobOnDisk, true)

    // 2) Slim detail + paged resource manifest.
    const detail = await instance.request('skills.detail', { id: 'global/big-skill' })
    assert.ok(jsonBytes(detail) < RESPONSE_LIMIT)
    assert.equal(detail.resourceTotal, expectedResources)
    assert.equal(detail.resources.length, 30)
    assert.equal(detail.hasMoreResources, true)
    assert.equal(detail.summary.activeVersionNumber, 1)
    const seenFiles = [...detail.resources]
    let fileOffset = detail.resources.length
    let maxFilesPage = jsonBytes(detail)
    for (;;) {
      const page = await instance.request('skills.files', {
        id: 'global/big-skill',
        offset: fileOffset,
        limit: 50
      })
      maxFilesPage = Math.max(maxFilesPage, jsonBytes(page))
      seenFiles.push(...page.files)
      fileOffset += page.files.length
      if (!page.hasMore) break
    }
    assert.equal(seenFiles.length, expectedResources)
    assert.equal(seenFiles.some((file) => file.path === 'assets/huge.bin'), true)
    assert.ok(maxFilesPage < RESPONSE_LIMIT)

    // 3) Paged SKILL.md content and large binary content.
    const contentChunks: number[] = []
    let assembled = ''
    let offset = 0
    for (;;) {
      const chunk = await instance.request('skills.fileContent', {
        id: 'global/big-skill',
        path: 'SKILL.md',
        offset,
        limit: 32_000
      })
      contentChunks.push(jsonBytes(chunk))
      assembled += chunk.content
      if (!chunk.hasMore) break
      offset += chunk.content.length
    }
    assert.equal(assembled, skillContent)
    assert.ok(contentChunks.length >= 2)
    assert.ok(Math.max(...contentChunks) < RESPONSE_LIMIT)

    const binaryFirst = await instance.request('skills.fileContent', {
      id: 'global/big-skill',
      path: 'assets/huge.bin',
      offset: 0,
      limit: 32_000
    })
    assert.equal(binaryFirst.encoding, 'base64')
    assert.equal(binaryFirst.content.length, 32_000)
    assert.equal(binaryFirst.hasMore, true)
    assert.ok(binaryFirst.totalLength > RESPONSE_LIMIT)
    assert.ok(jsonBytes(binaryFirst) < RESPONSE_LIMIT)

    // 4) Fresh baseline version metadata pages.
    const versionsPage = await instance.request('history.versions', {
      id: 'global/big-skill',
      offset: 0,
      limit: 20
    })
    assert.equal(versionsPage.total, 1)
    assert.equal(versionsPage.hasMore, false)
    assert.ok(jsonBytes(versionsPage) < RESPONSE_LIMIT)
    const firstVersionId = versionsPage.versions[0].id
    const skillTreeHash = versionsPage.versions[0].treeHash

    // 5) Explicit session: modify 50 files, delete 10, add 5 (plus modify the huge binary).
    const changedFiles: string[] = []
    for (let i = 0; i < 50; i++) {
      const folder = `files/${String(Math.floor(i / 20)).padStart(2, '0')}`
      const file = `${folder}/file-${String(i).padStart(3, '0')}.txt`
      changedFiles.push(file)
      const lines = Array.from({ length: 40 }, (_, n) => `changed ${i}-${n} ${'y'.repeat(48)}`).join('\n')
      ws.writeFile(dir, file, `${lines}\n`)
    }
    for (let i = 300; i < 310; i++) {
      fs.rmSync(path.join(dir, `files/${String(Math.floor(i / 20)).padStart(2, '0')}/file-${String(i).padStart(3, '0')}.txt`))
    }
    for (let i = 0; i < 5; i++) {
      ws.writeFile(dir, `files/extra/new-${i}.txt`, `new file ${i}\n`)
    }
    const changedHugeBytes = new Uint8Array(hugeBytes)
    changedHugeBytes[5] = 7
    fs.writeFileSync(path.join(dir, 'assets', 'huge.bin'), changedHugeBytes)

    ws.writeFile(dir, '.skill-edit.json', JSON.stringify({ author: 'big-bot', note: '批量重构' }))
    const refreshedOpen = await instance.request('skills.refresh')
    assert.equal(refreshedOpen.sessionRecorded, 0)
    assert.equal(refreshedOpen.sessionsActive, 1)
    assert.equal(refreshedOpen.externalRecorded, 0)
    assert.ok(jsonBytes(refreshedOpen) < RESPONSE_LIMIT)
    const bigActive = refreshedOpen.skills.find((skill) => skill.id === 'global/big-skill')
    assert.equal(bigActive?.session?.active, true)
    assert.equal(bigActive?.session?.author, 'big-bot')
    const checkpointFileCount = expectedResources - 10 + 5 + 1
    assert.equal(bigActive?.session?.checkpoint?.fileCount, checkpointFileCount)
    assert.equal(bigActive?.session?.checkpoint?.treeHash, bigActive?.treeHash)
    // Refresh again while still editing: still one version, checkpoint kept, payload bounded.
    const refreshedOpen2 = await instance.request('skills.refresh')
    assert.equal(refreshedOpen2.sessionRecorded, 0)
    assert.equal(refreshedOpen2.sessionsActive, 1)
    assert.ok(jsonBytes(refreshedOpen2) < RESPONSE_LIMIT)
    assert.equal(
      (await instance.request('history.versions', { id: 'global/big-skill', offset: 0, limit: 20 })).total,
      1
    )
    // Detail + paged checkpoint manifest for the large skill all stay under the response limit.
    const openDetail = await instance.request('skills.detail', { id: 'global/big-skill' })
    assert.equal(openDetail.summary.session?.active, true)
    assert.equal(openDetail.summary.session?.checkpoint?.fileCount, checkpointFileCount)
    assert.ok(jsonBytes(openDetail) < RESPONSE_LIMIT)
    const checkpointPages: number[] = []
    let checkpointSeen = 0
    let checkpointOffset = 0
    for (;;) {
      const page = await instance.request('session.checkpoint', {
        id: 'global/big-skill',
        fileOffset: checkpointOffset,
        fileLimit: 40
      })
      const bytes = jsonBytes(page)
      assert.ok(bytes < RESPONSE_LIMIT, `session.checkpoint page bytes ${bytes}`)
      checkpointPages.push(bytes)
      assert.equal(page.files.some((file) => file.path.startsWith('.')), false)
      checkpointSeen += page.files.length
      checkpointOffset += page.files.length
      if (!page.hasMore) break
    }
    assert.equal(checkpointSeen, checkpointFileCount)
    assert.ok(checkpointPages.length >= 2)
    assert.ok(checkpointPages.every((bytes) => bytes < RESPONSE_LIMIT))

    // End the session: exactly one `session` version for the whole edit.
    fs.rmSync(path.join(dir, '.skill-edit.json'))
    const refreshed2 = await instance.request('skills.refresh')
    assert.equal(refreshed2.externalRecorded, 0)
    assert.equal(refreshed2.sessionRecorded, 1)
    assert.equal(refreshed2.sessionsActive, 0)
    assert.ok(jsonBytes(refreshed2) < RESPONSE_LIMIT)
    const versions2 = await instance.request('history.versions', {
      id: 'global/big-skill',
      offset: 0,
      limit: 20
    })
    assert.equal(versions2.total, 2)
    const externalVersionId = versions2.versions[0].id
    assert.equal(versions2.versions[0].origin, 'session')
    assert.match(versions2.versions[0].note, /作者：big-bot/)
    assert.ok(jsonBytes(versions2) < RESPONSE_LIMIT)
    const bigStorageKeys = Object.keys(instance.host.data().storage)
    assert.equal(bigStorageKeys.some((key) => key.startsWith('sp.versions.')), false)
    assert.ok(bigStorageKeys.includes('sp.versionIndex.global%2Fbig-skill'))
    assert.equal(
      bigStorageKeys.filter((key) => key.startsWith('sp.version.global%2Fbig-skill.')).length,
      2
    )

    // 6) Page through history.diff between baseline and session version: every page is bounded.
    const diffPages: { bytes: number; count: number; hasMore: boolean }[] = []
    const collectedDiffPaths: string[] = []
    let diffOffset = 0
    for (;;) {
      const page = await instance.request('history.diff', {
        id: 'global/big-skill',
        from: firstVersionId,
        to: externalVersionId,
        fileOffset: diffOffset,
        fileLimit: 40
      })
      const bytes = jsonBytes(page)
      assert.ok(bytes < RESPONSE_LIMIT, `history.diff page bytes ${bytes}`)
      diffPages.push({ bytes, count: page.fileChanges.length, hasMore: page.hasMoreFiles })
      assert.equal(page.fileTotal, 66)
      assert.deepEqual(page.fileStats, { added: 5, modified: 51, removed: 10 })
      assert.equal(page.diff.identical, true)
      collectedDiffPaths.push(...page.fileChanges.map((change) => change.path))
      diffOffset += page.fileChanges.length
      if (!page.hasMoreFiles) break
    }
    assert.equal(new Set(collectedDiffPaths).size, 66)
    assert.ok(diffPages.length >= 2)
    assert.ok(diffPages.every((entry) => entry.bytes < RESPONSE_LIMIT))

    // 7) Undeclared direct writes of 60 more files without refresh -> pending diff pages stay bounded (auto-recorded on next refresh).
    for (let i = 50; i < 110; i++) {
      const folder = `files/${String(Math.floor(i / 20)).padStart(2, '0')}`
      const file = `${folder}/file-${String(i).padStart(3, '0')}.txt`
      if (!fs.existsSync(path.join(dir, file))) continue
      ws.writeFile(dir, file, `pending ${i} ${'z'.repeat(200)}\n`)
    }
    const pendingDetail = await instance.request('skills.detail', { id: 'global/big-skill' })
    assert.equal(pendingDetail.pendingChange, true)
    assert.ok(pendingDetail.pendingFileCount >= 50)
    const pendingPages: number[] = []
    let pendingOffset = 0
    let pendingSeen = 0
    for (;;) {
      const page = await instance.request('skills.pendingDiff', {
        id: 'global/big-skill',
        fileOffset: pendingOffset,
        fileLimit: 40
      })
      const bytes = jsonBytes(page)
      assert.ok(bytes < RESPONSE_LIMIT, `pendingDiff page bytes ${bytes}`)
      pendingPages.push(bytes)
      pendingSeen += page.fileChanges.length
      pendingOffset += page.fileChanges.length
      if (!page.hasMoreFiles) break
    }
    assert.equal(pendingSeen, pendingDetail.pendingFileCount)
    assert.ok(pendingPages.every((bytes) => bytes < RESPONSE_LIMIT))

    // 8) Rollback proposal summary is tiny in refresh; its full preview pages stay bounded.
    const rollbackProposal = await instance.request('proposal.create', {
      kind: 'rollback',
      skillId: 'global/big-skill',
      versionId: firstVersionId,
      note: '回到基线'
    })
    const withProposal = await instance.request('skills.refresh')
    assert.equal(withProposal.externalRecorded, 0)
    assert.equal(withProposal.sessionRecorded, 0)
    assert.equal(withProposal.autoRecorded, 1)
    assert.equal(withProposal.sessionsActive, 0)
    assert.equal(
      (await instance.request('history.versions', { id: 'global/big-skill', offset: 0, limit: 20 })).total,
      3
    )
    assert.ok(jsonBytes(withProposal) < RESPONSE_LIMIT)
    const proposalSummary = withProposal.proposals.find((item) => item.id === rollbackProposal.id)
    assert.ok(proposalSummary)
    assert.equal(proposalSummary.preview.valid, true)
    assert.equal('fileChanges' in proposalSummary.preview, false)

    const previewPages: number[] = []
    const previewPaths = new Set<string>()
    let previewOffset = 0
    let previewTotal = 0
    for (;;) {
      const page = await instance.request('proposal.preview', {
        id: rollbackProposal.id,
        fileOffset: previewOffset,
        fileLimit: 40
      })
      const bytes = jsonBytes(page)
      assert.ok(bytes < RESPONSE_LIMIT, `proposal.preview page bytes ${bytes}`)
      previewPages.push(bytes)
      previewTotal = page.fileTotal
      for (const change of page.fileChanges) previewPaths.add(change.path)
      previewOffset += page.fileChanges.length
      if (!page.hasMoreFiles) break
    }
    assert.equal(previewPaths.size, previewTotal)
    assert.ok(previewTotal >= 66)
    assert.ok(previewPages.every((bytes) => bytes < RESPONSE_LIMIT))

    // 9) Publishing the rollback restores every file including the >256 KiB binary.
    const rolled = await instance.request('proposal.publish', { id: rollbackProposal.id, note: '' })
    assert.ok(rolled.versionId)
    assert.deepEqual(
      Array.from(fs.readFileSync(path.join(dir, 'assets', 'huge.bin'))),
      Array.from(hugeBytes)
    )
    assert.equal(fs.readFileSync(path.join(dir, 'files/00/file-000.txt'), 'utf8'), `resource 0 ${'x'.repeat(20)}\n`)
    assert.equal(fs.existsSync(path.join(dir, 'files/extra/new-0.txt')), false)
    const finalRefresh = await instance.request('skills.refresh')
    assert.ok(jsonBytes(finalRefresh) < RESPONSE_LIMIT)
    const finalVersions = await instance.request('history.versions', {
      id: 'global/big-skill',
      offset: 0,
      limit: 1
    })
    assert.equal(finalVersions.total, 4)
    assert.equal(finalVersions.hasMore, true)
    assert.equal(finalVersions.versions[0].origin, 'rollback')
    const olderVersions = await instance.request('history.versions', {
      id: 'global/big-skill',
      offset: 1,
      limit: 20
    })
    assert.ok(jsonBytes(olderVersions) < RESPONSE_LIMIT)
    assert.equal(olderVersions.versions.length, 3)
    assert.equal(olderVersions.versions[0].origin, 'auto-write')
    assert.equal(olderVersions.versions[1].origin, 'session')
    assert.equal(olderVersions.versions[2].origin, 'baseline')
    assert.equal(olderVersions.versions[1].treeHash === skillTreeHash, false)
    assert.equal(olderVersions.versions[2].treeHash, skillTreeHash)
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('explicit sessions: checkpoint-only while open, one version on end, manual finish/abandon and checkpoint restore', async () => {
  await withWorkspace(async (ws) => {
    const original = serializeSkillFile({ name: 'session-demo', description: '会话技能', body: '# v1\n' })
    const dir = ws.addSkill({ scope: 'global' }, 'session-demo', { content: original })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    const markerPath = path.join(dir, '.skill-edit.json')
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    // No active session: manual session proposals are rejected up front.
    await assert.rejects(
      instance.request('proposal.create', { kind: 'session-commit', skillId: 'global/session-demo' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('proposal.create', { kind: 'session-abandon', skillId: 'global/session-demo' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('proposal.create', { kind: 'checkpoint-restore', skillId: 'global/session-demo' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Broken/empty marker JSON still opens a session with default info; marker never enters the tree.
    ws.writeFile(dir, '.skill-edit.json', '{broken json')
    ws.writeFile(dir, 'notes/new.md', 'note\n')
    ws.writeFile(dir, 'scripts/run.sh', 'echo v2\n')
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionsActive, 1)
    assert.equal(refreshed.sessionRecorded, 0)
    assert.equal(refreshed.externalRecorded, 0)
    let skill = refreshed.skills.find((item) => item.id === 'global/session-demo')
    assert.ok(skill)
    assert.equal(skill.versionCount, 1)
    assert.equal(skill.session?.active, true)
    assert.equal(skill.session?.author, undefined)
    assert.equal(skill.session?.note, undefined)
    assert.equal(skill.session?.markerFile, '.skill-edit.json')
    assert.equal(skill.session?.checkpoint?.fileCount, 3)
    assert.equal(skill.session?.checkpoint?.treeHash, skill.treeHash)
    assert.equal(skill.resourceCount, 2)
    let versions = await versionsOf(instance, 'global/session-demo')
    assert.equal(versions.length, 1)
    let detail = await instance.request('skills.detail', { id: 'global/session-demo' })
    assert.equal(detail.summary.session?.active, true)
    const checkpointPage = await instance.request('session.checkpoint', {
      id: 'global/session-demo',
      fileOffset: 0,
      fileLimit: 10
    })
    assert.equal(checkpointPage.total, 3)
    assert.equal(checkpointPage.files.some((file) => file.path.startsWith('.')), false)
    assert.equal(checkpointPage.hasMore, false)
    assert.equal(checkpointPage.checkpoint.treeHash, skill.treeHash)

    // Manual "完成并记录版本" is a pending proposal: nothing changes on disk until published.
    const commitProposal = await instance.request('proposal.create', {
      kind: 'session-commit',
      skillId: 'global/session-demo'
    })
    refreshed = await instance.request('skills.refresh')
    assert.equal(fs.existsSync(markerPath), true)
    versions = await versionsOf(instance, 'global/session-demo')
    assert.equal(versions.length, 1)
    assert.equal(refreshed.sessionRecorded, 0)
    assert.equal(refreshed.sessionsActive, 1)
    const commitSummary = refreshed.proposals.find((item) => item.id === commitProposal.id)
    assert.ok(commitSummary)
    assert.equal(commitSummary.kind, 'session-commit')
    assert.equal(commitSummary.preview.valid, true)
    assert.deepEqual(commitSummary.preview.fileStats, { added: 1, modified: 1, removed: 0 })
    const commitPreview = await instance.request('proposal.preview', {
      id: commitProposal.id,
      fileOffset: 0,
      fileLimit: 15
    })
    assert.equal(commitPreview.fileTotal, 2)
    assert.ok(jsonBytes(commitPreview) < RESPONSE_LIMIT)

    const committed = await instance.request('proposal.publish', { id: commitProposal.id, note: '' })
    assert.ok(committed.versionId)
    assert.equal(fs.existsSync(markerPath), false)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo v2\n')
    versions = await versionsOf(instance, 'global/session-demo')
    assert.equal(versions.length, 2)
    assert.equal(versions[0].origin, 'session')
    assert.match(versions[0].note, /未填写作者\/说明/)
    assert.match(versions[0].note, /文件变化：新增 1、修改 1、删除 0/)
    assert.equal(versions[0].fileCount, 3)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.skills.find((item) => item.id === 'global/session-demo')?.session, undefined)
    detail = await instance.request('skills.detail', { id: 'global/session-demo' })
    assert.equal(detail.summary.session, undefined)
    assert.equal(detail.pendingChange, false)
    await assert.rejects(
      instance.request('session.checkpoint', { id: 'global/session-demo' }),
      (error: unknown) => codeOf(error) === 'not_found'
    )

    // Manual "完成并记录版本" when nothing changed versus the newest version records no version.
    ws.writeFile(dir, '.skill-edit.json', '{"note":"空会话"}')
    await instance.request('skills.refresh')
    const emptyCommit = await instance.request('proposal.create', {
      kind: 'session-commit',
      skillId: 'global/session-demo'
    })
    refreshed = await instance.request('skills.refresh')
    const emptyCommitSummary = refreshed.proposals.find((item) => item.id === emptyCommit.id)
    assert.equal(emptyCommitSummary?.preview.valid, true)
    assert.equal(emptyCommitSummary?.preview.hasFileChanges, false)
    const emptyCommitted = await instance.request('proposal.publish', { id: emptyCommit.id, note: '' })
    assert.equal(emptyCommitted.versionId, undefined)
    assert.equal(fs.existsSync(markerPath), false)
    assert.equal((await versionsOf(instance, 'global/session-demo')).length, 2)

    // Unclosed session with destructive edits: abandon proposal restores the newest version, no new version.
    ws.writeFile(dir, '.skill-edit.json', JSON.stringify({ author: 'bot', note: '危险实验' }))
    ws.writeFile(dir, 'scripts/run.sh', 'echo broken\n')
    fs.rmSync(path.join(dir, 'notes', 'new.md'))
    ws.writeFile(dir, 'stray.txt', 'stray\n')
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionsActive, 1)
    skill = refreshed.skills.find((item) => item.id === 'global/session-demo')
    assert.equal(skill?.session?.author, 'bot')
    assert.equal(skill?.session?.note, '危险实验')
    assert.equal(skill?.session?.checkpoint?.fileCount, 3)
    const abandonProposal = await instance.request('proposal.create', {
      kind: 'session-abandon',
      skillId: 'global/session-demo'
    })
    refreshed = await instance.request('skills.refresh')
    const abandonSummary = refreshed.proposals.find((item) => item.id === abandonProposal.id)
    assert.ok(abandonSummary)
    assert.equal(abandonSummary.preview.valid, true)
    assert.deepEqual(abandonSummary.preview.fileStats, { added: 1, modified: 1, removed: 1 })
    const abandonPreview = await instance.request('proposal.preview', {
      id: abandonProposal.id,
      fileOffset: 0,
      fileLimit: 15
    })
    assert.equal(abandonPreview.fileTotal, 3)
    assert.ok(jsonBytes(abandonPreview) < RESPONSE_LIMIT)
    assert.equal(fs.existsSync(markerPath), true)
    const abandoned = await instance.request('proposal.publish', { id: abandonProposal.id, note: '' })
    assert.match(abandoned.message, /恢复到最新版本/)
    assert.equal(fs.existsSync(markerPath), false)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo v2\n')
    assert.equal(fs.readFileSync(path.join(dir, 'notes', 'new.md'), 'utf8'), 'note\n')
    assert.equal(fs.existsSync(path.join(dir, 'stray.txt')), false)
    assert.equal((await versionsOf(instance, 'global/session-demo')).length, 2)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.skills.find((item) => item.id === 'global/session-demo')?.session, undefined)
    assert.equal(refreshed.skills.find((item) => item.id === 'global/session-demo')?.changedSinceSnapshot, false)

    // Checkpoint restore: capture checkpoint A, corrupt disk, refresh (updates session checkpoint),
    // the proposal still restores to captured A without recording a version or deleting the marker.
    ws.writeFile(dir, '.skill-edit.json', '{"note":"检查点恢复"}')
    ws.writeFile(dir, 'scripts/run.sh', 'echo checkpoint-state\n')
    await instance.request('skills.refresh')
    const captured = await instance.request('skills.detail', { id: 'global/session-demo' })
    assert.equal(captured.summary.session?.checkpoint?.fileCount, 3)
    ws.writeFile(dir, 'scripts/run.sh', 'echo corrupted\n')
    ws.writeFile(dir, 'junk.txt', 'junk\n')
    const restoreProposal = await instance.request('proposal.create', {
      kind: 'checkpoint-restore',
      skillId: 'global/session-demo'
    })
    // Even a refresh that moves the session checkpoint forward keeps the captured checkpoint.
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionsActive, 1)
    assert.equal(refreshed.sessionRecorded, 0)
    const restoreSummary = refreshed.proposals.find((item) => item.id === restoreProposal.id)
    assert.ok(restoreSummary)
    assert.equal(restoreSummary.preview.valid, true)
    assert.deepEqual(restoreSummary.preview.fileStats, { added: 0, modified: 1, removed: 1 })
    const restorePreview = await instance.request('proposal.preview', {
      id: restoreProposal.id,
      fileOffset: 0,
      fileLimit: 15
    })
    assert.equal(restorePreview.fileTotal, 2)
    assert.ok(jsonBytes(restorePreview) < RESPONSE_LIMIT)
    const restored = await instance.request('proposal.publish', { id: restoreProposal.id, note: '' })
    assert.match(restored.message, /恢复到会话检查点/)
    assert.equal(restored.versionId, undefined)
    assert.equal(fs.existsSync(markerPath), true)
    assert.equal(fs.readFileSync(path.join(dir, 'scripts', 'run.sh'), 'utf8'), 'echo checkpoint-state\n')
    assert.equal(fs.existsSync(path.join(dir, 'junk.txt')), false)
    assert.equal((await versionsOf(instance, 'global/session-demo')).length, 2)
    // Same captured checkpoint now matches disk: restoring again is refused as stale/identical.
    const sameRestore = await instance.request('proposal.create', {
      kind: 'checkpoint-restore',
      skillId: 'global/session-demo'
    })
    const samePreview = await instance.request('proposal.preview', { id: sameRestore.id, fileOffset: 0 })
    assert.equal(samePreview.valid, false)
    await assert.rejects(
      instance.request('proposal.publish', { id: sameRestore.id, note: '' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await instance.request('proposal.discard', { id: sameRestore.id })

    // End the restored session: one version for the net change versus the previous newest version.
    fs.rmSync(markerPath)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionRecorded, 1)
    assert.equal(refreshed.sessionsActive, 0)
    versions = await versionsOf(instance, 'global/session-demo')
    assert.equal(versions.length, 3)
    assert.equal(versions[0].origin, 'session')
    assert.match(versions[0].note, /说明：检查点恢复/)
    assert.match(versions[0].note, /文件变化：新增 0、修改 1、删除 0/)

    // A brand-new skill first seen with a marker: no baseline while open; first version on end.
    const newDir = ws.addSkill({ scope: 'global' }, 'fresh-session', {
      content: serializeSkillFile({ name: 'fresh-session', description: '新技能', body: '# fresh\n' })
    })
    ws.writeFile(newDir, '.skill-edit.json', '{"author":"creator","note":"首次编写"}')
    ws.writeFile(newDir, 'refs/guide.md', 'guide\n')
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.baselineCreated, 0)
    assert.equal(refreshed.sessionsActive, 1)
    let freshSkill = refreshed.skills.find((item) => item.id === 'global/fresh-session')
    assert.equal(freshSkill?.versionCount, 0)
    assert.equal(freshSkill?.session?.active, true)
    assert.equal(freshSkill?.session?.checkpoint?.fileCount, 2)
    assert.equal((await versionsOf(instance, 'global/fresh-session')).length, 0)
    // Refresh again while still in progress: still no baseline/version.
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionsActive, 1)
    assert.equal((await versionsOf(instance, 'global/fresh-session')).length, 0)
    fs.rmSync(path.join(newDir, '.skill-edit.json'))
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionRecorded, 1)
    freshSkill = refreshed.skills.find((item) => item.id === 'global/fresh-session')
    assert.equal(freshSkill?.versionCount, 1)
    assert.equal(freshSkill?.session, undefined)
    const freshVersions = await versionsOf(instance, 'global/fresh-session')
    assert.equal(freshVersions.length, 1)
    assert.equal(freshVersions[0].origin, 'session')
    assert.match(freshVersions[0].note, /首次记录整目录快照/)
    assert.match(freshVersions[0].note, /作者：creator/)
    assert.match(freshVersions[0].note, /说明：首次编写/)
    assert.match(freshVersions[0].note, /文件变化：新增 2、修改 0、删除 0/)

    // Abandon on a skill without any history: conservative (delete marker only, keep files, no version).
    const bareDir = ws.addSkill({ scope: 'global' }, 'never-versioned', {
      content: serializeSkillFile({ name: 'never-versioned', description: '无版本', body: '# bare\n' })
    })
    ws.writeFile(bareDir, '.skill-edit.json', '{"note":"裸写"}')
    ws.writeFile(bareDir, 'extra.txt', 'keep me\n')
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionsActive, 1)
    assert.equal(refreshed.skills.find((item) => item.id === 'global/never-versioned')?.versionCount, 0)
    const bareAbandon = await instance.request('proposal.create', {
      kind: 'session-abandon',
      skillId: 'global/never-versioned'
    })
    const barePreview = await instance.request('proposal.preview', {
      id: bareAbandon.id,
      fileOffset: 0,
      fileLimit: 15
    })
    assert.equal(barePreview.valid, true)
    assert.equal(barePreview.hasFileChanges, false)
    const bareResult = await instance.request('proposal.publish', { id: bareAbandon.id, note: '' })
    assert.match(bareResult.message, /没有任何历史版本/)
    assert.equal(fs.existsSync(path.join(bareDir, '.skill-edit.json')), false)
    assert.equal(fs.readFileSync(path.join(bareDir, 'extra.txt'), 'utf8'), 'keep me\n')
    assert.equal((await versionsOf(instance, 'global/never-versioned')).length, 0)
    // Next scan without marker treats the kept files as a first-scan baseline (no data lost).
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionsActive, 0)
    assert.equal(refreshed.baselineCreated, 1)
    const bareVersions = await versionsOf(instance, 'global/never-versioned')
    assert.equal(bareVersions.length, 1)
    assert.equal(bareVersions[0].origin, 'baseline')
    assert.equal(bareVersions[0].fileCount, 2)

    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('deleting an active-session skill cleans session marker/state and restoring it never revives the session', async () => {
  await withWorkspace(async (ws) => {
    const dir = ws.addSkill({ scope: 'global' }, 'session-delete', {
      name: 'session-delete',
      body: '# v1\n'
    })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    const { instance, host } = await mountOn(ws)
    await instance.request('skills.refresh')

    const markerPath = path.join(dir, '.skill-edit.json')
    fs.writeFileSync(markerPath, JSON.stringify({ author: 'bot', note: '会话中删除', auto: true }))
    ws.writeFile(dir, 'scripts/run.sh', 'echo v2\n')
    const activeRefresh = await instance.request('skills.refresh')
    assert.equal(activeRefresh.sessionsActive, 1)
    assert.ok(host.data().storage['sp.session.global%2Fsession-delete'])

    const deleted = await instance.request('skills.delete', { id: 'global/session-delete' })
    assert.equal(fs.existsSync(dir), false)
    assert.equal(host.data().storage['sp.session.global%2Fsession-delete'], undefined)
    const afterDelete = await instance.request('skills.refresh')
    const trashEntry = afterDelete.trash.find((entry) => entry.trashId === deleted.trashId)
    assert.ok(trashEntry)
    assert.equal(fs.existsSync(path.join(trashEntry!.trashPath, '.skill-edit.json')), false)

    // Simulate an older trash entry that still had a marker; restore must not revive it either.
    fs.writeFileSync(
      path.join(trashEntry!.trashPath, '.skill-edit.json'),
      JSON.stringify({ author: 'legacy', auto: true })
    )
    const restoreProposal = await instance.request('proposal.create', {
      kind: 'restore',
      trashId: deleted.trashId
    })
    await instance.request('proposal.publish', { id: restoreProposal.id, note: '' })
    const restored = await instance.request('skills.refresh')
    assert.equal(restored.sessionRecorded, 0)
    assert.equal(restored.autoSessionRecorded, 0)
    assert.equal(restored.sessionsActive, 0)
    assert.equal(fs.existsSync(markerPath), false)
    assert.equal(host.data().storage['sp.session.global%2Fsession-delete'], undefined)
    const restoredSkill = restored.skills.find((skill) => skill.id === 'global/session-delete')
    assert.equal(restoredSkill?.session, undefined)
    const versions = await versionsOf(instance, 'global/session-delete')
    assert.equal(versions.some((version) => version.origin === 'session'), false)
    assert.ok(versions.some((version) => version.origin === 'delete'))
    assert.ok(versions.some((version) => version.origin === 'restore'))
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('editor.save.before opens auto sessions (absolute and relative paths) and worker startup sweeps idle auto sessions', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-1', '开发主管')
    const globalDir = ws.addSkill({ scope: 'global' }, 'editor-auto', {
      name: 'editor-auto',
      body: '# editor\n'
    })
    const botDir = ws.addSkill({ scope: 'bot', botId: 'bot-1' }, 'bot-edit', {
      name: 'bot-edit',
      body: '# bot edit\n'
    })
    const staleDir = ws.addSkill({ scope: 'global' }, 'stale-auto', {
      name: 'stale-auto',
      body: '# stale\n'
    })
    const staleMarker = path.join(staleDir, '.skill-edit.json')
    fs.writeFileSync(staleMarker, JSON.stringify({ author: 'old-agent', note: '旧自动会话', auto: true }))
    const old = new Date(Date.now() - 20 * 60_000)
    fs.utimesSync(staleMarker, old, old)

    const { instance } = await mountOn(ws)
    // Startup sweep runs on worker activation (before any panel refresh): the stale auto session closes.
    await waitForCondition(() => !fs.existsSync(staleMarker))
    const staleVersions = await versionsOf(instance, 'global/stale-auto')
    assert.equal(staleVersions.length, 1)
    assert.equal(staleVersions[0].origin, 'session')
    assert.match(staleVersions[0].note, /自动会话收尾/)
    assert.ok(
      instance.posts.some(
        (post) =>
          post.event === 'skills.changed' &&
          (post.payload as { reason?: string } | undefined)?.reason === 'auto-session-sweep'
      )
    )

    // Orca editor save with an absolute path opens an auto session.
    const globalMarker = path.join(globalDir, '.skill-edit.json')
    await instance.hooks.fire('editor.save.before', {
      workspaceId: null,
      path: path.join(globalDir, 'SKILL.md'),
      languageId: 'markdown',
      text: '# editor saved\n'
    })
    assert.equal(fs.existsSync(globalMarker), true)
    const marker = JSON.parse(fs.readFileSync(globalMarker, 'utf8')) as {
      auto?: boolean
      author?: string
      note?: string
    }
    assert.equal(marker.auto, true)
    assert.equal(marker.author, 'Orca 编辑器')
    assert.match(marker.note ?? '', /Orca 编辑器保存/)
    assert.match(marker.note ?? '', /写入 SKILL\.md/)

    // A relative editor/agent path is resolved against known skill roots when the skill exists.
    const botMarker = path.join(botDir, '.skill-edit.json')
    await instance.hooks.fire('editor.save.before', {
      workspaceId: 'ws-1',
      path: path.join('bot-edit', 'SKILL.md'),
      languageId: 'markdown',
      text: '# relative save\n'
    })
    assert.equal(fs.existsSync(botMarker), true)
    const relativeMarker = JSON.parse(fs.readFileSync(botMarker, 'utf8')) as { auto?: boolean }
    assert.equal(relativeMarker.auto, true)

    // Writing the marker itself via editor hook is ignored.
    const beforeCount = fs.readFileSync(globalMarker, 'utf8')
    await instance.hooks.fire('editor.save.before', {
      workspaceId: null,
      path: path.join(globalDir, '.skill-edit.json'),
      text: '{}'
    })
    assert.equal(fs.readFileSync(globalMarker, 'utf8'), beforeCount)
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('auto policy can be updated at runtime, validates input, and applies idle/debounce changes immediately', async () => {
  await withWorkspace(async (ws) => {
    const dir = ws.addSkill({ scope: 'global' }, 'policy-demo', {
      name: 'policy-demo',
      body: '# policy\n'
    })
    ws.writeFile(dir, 'scripts/run.sh', 'echo one\n')
    const { instance, host } = await mountOn(ws)
    await instance.request('skills.refresh')
    const initial = await instance.request('autoPolicy.get')
    assert.equal(initial.effective.autoSessionIdleMinutes, 15)
    assert.equal(initial.effective.autoWriteDebounceMinutes, 5)

    await assert.rejects(
      instance.request('autoPolicy.update', { autoSessionIdleMinutes: -1 }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('autoPolicy.update', { autoWriteDebounceMinutes: 1.234 }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await assert.rejects(
      instance.request('autoPolicy.update', { autoSessionIdleMinutes: 2000 }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    const updated = await instance.request('autoPolicy.update', {
      autoSessionIdleMinutes: 1,
      autoWriteDebounceMinutes: 0
    })
    assert.equal(updated.effective.autoSessionIdleMinutes, 1)
    assert.equal(updated.effective.autoWriteDebounceMinutes, 0)
    assert.equal(updated.configured.autoWriteDebounceMinutes, 0)
    assert.deepEqual(host.data().storage['sp.autoPolicy'], {
      autoSessionIdleMinutes: 1,
      autoWriteDebounceMinutes: 0
    })

    // Debounce 0 disables auto-write merging immediately.
    ws.writeFile(dir, 'scripts/run.sh', 'echo two\n')
    let refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.autoRecorded, 1)
    let versions = await versionsOf(instance, 'global/policy-demo')
    assert.equal(versions.length, 2)
    ws.writeFile(dir, 'scripts/run.sh', 'echo three\n')
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.autoRecorded, 1)
    assert.equal(refreshed.autoMerged, 0)
    versions = await versionsOf(instance, 'global/policy-demo')
    assert.equal(versions.length, 3)

    // Idle 0 disables auto idle closing; changing back to 1 closes an old auto session immediately.
    const markerPath = path.join(dir, '.skill-edit.json')
    fs.writeFileSync(markerPath, JSON.stringify({ author: 'agent', note: '策略测试', auto: true }))
    ws.writeFile(dir, 'scripts/run.sh', 'echo session-policy\n')
    const old = new Date(Date.now() - 5 * 60_000)
    fs.utimesSync(markerPath, old, old)
    await instance.request('autoPolicy.update', { autoSessionIdleMinutes: 0 })
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.sessionsActive, 1)
    assert.equal(refreshed.autoSessionRecorded, 0)
    assert.equal(fs.existsSync(markerPath), true)

    await instance.request('autoPolicy.update', { autoSessionIdleMinutes: 1 })
    // The updated idle window takes effect immediately via rescheduled timers and/or refresh.
    await waitForCondition(() => !fs.existsSync(markerPath))
    versions = await versionsOf(instance, 'global/policy-demo')
    assert.equal(versions[0].origin, 'session')
    assert.match(versions[0].note, /自动会话收尾（空闲 1 分钟/)
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.autoSessionRecorded, 0)
    assert.equal(fs.existsSync(markerPath), false)
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('skills.detail returns a bounded SKILL.md preview and full content stays lazy', async () => {
  await withWorkspace(async (ws) => {
    const prefix = '---\nname: long-preview\ndescription: 长内容预览\n---\n\n'
    const body = `${prefix}${'# long-preview\n'}\n${'x'.repeat(4000)}\n`
    ws.addSkill({ scope: 'global' }, 'long-preview', {
      name: 'long-preview',
      content: body
    })
    const { instance } = await mountOn(ws)
    const refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.skills.length, 1)
    const detail = await instance.request('skills.detail', { id: 'global/long-preview' })
    assert.equal(detail.skillPreviewTruncated, true)
    assert.ok((detail.skillPreview ?? '').length <= 2001)
    assert.ok((detail.skillPreview ?? '').length < body.length)
    assert.ok((detail.skillPreview ?? '').startsWith(prefix))
    assert.ok(jsonBytes(detail) < RESPONSE_LIMIT)
    const full = await contentOf(instance, 'global/long-preview')
    assert.equal(full, body)
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('direct operations: prepare/execute skip proposal storage; discard, risk blocking and stale conflicts make no writes', async () => {
  await withWorkspace(async (ws) => {
    const dir = ws.addSkill({ scope: 'global' }, 'direct-op', {
      name: 'direct-op',
      body: '# v1\n'
    })
    const originalContent = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8')
    const { instance, host } = await mountOn(ws)
    await instance.request('skills.refresh')
    const before = await versionsOf(instance, 'global/direct-op')

    // Cancel path: prepare + discard leaves disk, versions and proposal storage untouched.
    const cancelled = await instance.request('operation.prepare', {
      kind: 'edit',
      skillId: 'global/direct-op',
      baseHash: before[0].hash,
      baseTreeHash: before[0].treeHash,
      content: serializeSkillFile({ name: 'direct-op', description: '取消测试', body: '# cancel\n' })
    })
    assert.equal(cancelled.valid, true)
    assert.equal(host.data().storage['sp.proposals'], undefined)
    const paged = await instance.request('operation.preview', {
      token: cancelled.id,
      fileOffset: 0,
      fileLimit: 15
    })
    assert.equal(paged.id, cancelled.id)
    assert.ok(paged.skillDiff && !paged.skillDiff.identical)
    await instance.request('operation.discard', { token: cancelled.id })
    await assert.rejects(
      instance.request('operation.execute', { token: cancelled.id }),
      (error: unknown) => codeOf(error) === 'not_found'
    )
    assert.equal(
      fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').includes('# v1'),
      true
    )
    assert.equal((await versionsOf(instance, 'global/direct-op')).length, before.length)
    assert.equal(host.data().storage['sp.proposals'], undefined)

    // Risk blocking preview returns blocking=true/valid=false and execution is refused without writes.
    const risky = await instance.request('operation.prepare', {
      kind: 'edit',
      skillId: 'global/direct-op',
      baseHash: before[0].hash,
      baseTreeHash: before[0].treeHash,
      content: '# no frontmatter\n'
    })
    assert.equal(risky.blocking, true)
    assert.equal(risky.valid, false)
    await assert.rejects(
      instance.request('operation.execute', { token: risky.id, note: '' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').includes('# v1'), true)
    assert.equal((await versionsOf(instance, 'global/direct-op')).length, before.length)

    // Stale base conflict: external disk change after prepare makes execute fail before writing.
    const prepared = await instance.request('operation.prepare', {
      kind: 'edit',
      skillId: 'global/direct-op',
      baseHash: before[0].hash,
      baseTreeHash: before[0].treeHash,
      content: serializeSkillFile({ name: 'direct-op', description: '新内容', body: '# direct\n' })
    })
    assert.equal(prepared.valid, true)
    ws.writeFile(
      dir,
      'SKILL.md',
      serializeSkillFile({ name: 'direct-op', description: '外部修改', body: '# external\n' })
    )
    await assert.rejects(
      instance.request('operation.execute', { token: prepared.id, note: '直接保存' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').includes('# external'), true)
    assert.equal((await versionsOf(instance, 'global/direct-op')).length, before.length)
    // Restore the original disk content so the next prepared edit base matches v1 again.
    fs.writeFileSync(path.join(dir, 'SKILL.md'), originalContent, 'utf8')

    // Valid edit executes directly and records a version; no proposal is stored.
    const edit2 = await instance.request('operation.prepare', {
      kind: 'edit',
      skillId: 'global/direct-op',
      baseHash: before[0].hash,
      baseTreeHash: before[0].treeHash,
      content: serializeSkillFile({ name: 'direct-op', description: '直接修改', body: '# direct\n' })
    })
    const result = await instance.request('operation.execute', {
      token: edit2.id,
      note: '直接保存'
    })
    assert.equal(result.kind, 'edit')
    assert.ok(result.versionId)
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').includes('# direct'), true)
    const versions = await versionsOf(instance, 'global/direct-op')
    assert.equal(versions.length, before.length + 1)
    assert.equal(versions[0].id, result.versionId)
    assert.match(versions[0].note, /直接保存/)
    assert.equal(host.data().storage['sp.proposals'], undefined)
    await assert.rejects(
      instance.request('operation.execute', { token: edit2.id }),
      (error: unknown) => codeOf(error) === 'not_found'
    )
    await assert.rejects(
      instance.request('operation.prepare', { kind: 'delete', skillId: 'global/direct-op' } as never),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})

test('direct operations cover share, rollback, trash restore and session commit without proposals', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-1', '开发主管')
    const dir = ws.addSkill({ scope: 'global' }, 'direct-all', {
      name: 'direct-all',
      body: '# v1\n'
    })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    const { instance, host } = await mountOn(ws)
    await instance.request('skills.refresh')
    const baseline = (await versionsOf(instance, 'global/direct-all'))[0]

    // Share (copy) direct execution.
    const sharePreview = await instance.request('operation.prepare', {
      kind: 'share',
      sourceId: 'global/direct-all',
      targetBotId: 'bot-1',
      mode: 'copy'
    })
    assert.equal(sharePreview.valid, true)
    const shared = await instance.request('operation.execute', {
      token: sharePreview.id,
      note: '直接共享'
    })
    assert.equal(shared.kind, 'share')
    const sharedDir = path.join(ws.botsDir, 'bot-1', 'skills', 'direct-all')
    assert.equal(fs.existsSync(path.join(sharedDir, 'SKILL.md')), true)
    assert.equal((await versionsOf(instance, 'bot/bot-1/direct-all'))[0].origin, 'import')

    // Edit to v2, then rollback directly to v1.
    const editPreview = await instance.request('operation.prepare', {
      kind: 'edit',
      skillId: 'global/direct-all',
      baseHash: baseline.hash,
      baseTreeHash: baseline.treeHash,
      content: serializeSkillFile({ name: 'direct-all', description: 'v2', body: '# v2\n' })
    })
    await instance.request('operation.execute', { token: editPreview.id, note: '' })
    const rollbackPreview = await instance.request('operation.prepare', {
      kind: 'rollback',
      skillId: 'global/direct-all',
      versionId: baseline.id
    })
    assert.equal(rollbackPreview.valid, true)
    const rolled = await instance.request('operation.execute', {
      token: rollbackPreview.id,
      note: '直接回退'
    })
    assert.equal(rolled.kind, 'rollback')
    assert.equal(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8').includes('# v1'), true)
    assert.equal((await versionsOf(instance, 'global/direct-all'))[0].origin, 'rollback')

    // Delete then restore from trash directly.
    const deleted = await instance.request('skills.delete', { id: 'global/direct-all' })
    const restorePreview = await instance.request('operation.prepare', {
      kind: 'restore',
      trashId: deleted.trashId
    })
    assert.equal(restorePreview.valid, true)
    const restored = await instance.request('operation.execute', {
      token: restorePreview.id,
      note: ''
    })
    assert.equal(restored.kind, 'restore')
    assert.equal(fs.existsSync(path.join(dir, 'SKILL.md')), true)
    assert.equal((await versionsOf(instance, 'global/direct-all'))[0].origin, 'restore')

    // Session commit directly ends the session and records one version.
    fs.writeFileSync(path.join(dir, '.skill-edit.json'), JSON.stringify({ author: 'bot', note: '会话提交' }))
    ws.writeFile(dir, 'scripts/run.sh', 'echo session\n')
    await instance.request('skills.refresh')
    const commitPreview = await instance.request('operation.prepare', {
      kind: 'session-commit',
      skillId: 'global/direct-all'
    })
    assert.equal(commitPreview.valid, true)
    const committed = await instance.request('operation.execute', {
      token: commitPreview.id,
      note: '直接提交'
    })
    assert.equal(committed.kind, 'session-commit')
    assert.equal(fs.existsSync(path.join(dir, '.skill-edit.json')), false)
    const versions = await versionsOf(instance, 'global/direct-all')
    assert.equal(versions[0].origin, 'session')
    assert.match(versions[0].note, /直接提交/)
    assert.equal(host.data().storage['sp.proposals'], undefined)
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})
