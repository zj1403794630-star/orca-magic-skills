// Runs src/worker.ts's activate(orca) over a mock host, pointed at temp fixture directories
// through the `sp.config` storage key, with real files on disk. Every write operation goes
// through proposal.create -> proposal.publish (or proposal.discard). Responses are slim:
// contents, versions, diffs and proposal previews are fetched lazily in bounded pages.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { createTempWorkspace, type TempWorkspace } from './test-fixtures'
import { serializeSkillFile } from './core/text'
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

    const refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.externalRecorded, 1)
    versions = await versionsOf(instance, 'global/demo')
    assert.equal(versions.length, 3)
    const v3 = versions[0]
    assert.equal(v3.origin, 'external')
    assert.match(v3.note, /SKILL\.md 未变/)
    assert.match(v3.note, /文件变化：新增 1、修改 2、删除 1/)
    assert.equal(v3.fileCount, 4)
    detail = await instance.request('skills.detail', { id: 'global/demo' })
    assert.equal(detail.summary.activeVersionId, v3.id)
    assert.equal(detail.pendingChange, false)

    // File-level diff between publish version and external version (SKILL.md unchanged).
    const treeDiff = await instance.request('history.diff', {
      id: 'global/demo',
      from: v2.id,
      to: v3.id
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

    // 5) Modify 50 files, delete 10, add 5 (plus modify the huge binary) -> external version.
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

    const refreshed2 = await instance.request('skills.refresh')
    assert.equal(refreshed2.externalRecorded, 1)
    assert.ok(jsonBytes(refreshed2) < RESPONSE_LIMIT)
    const versions2 = await instance.request('history.versions', {
      id: 'global/big-skill',
      offset: 0,
      limit: 20
    })
    assert.equal(versions2.total, 2)
    const externalVersionId = versions2.versions[0].id
    assert.equal(versions2.versions[0].origin, 'external')

    // 6) Page through history.diff between baseline and external version: every page is bounded.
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

    // 7) Modify 60 more files without refresh -> pending diff pages stay bounded.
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
    assert.equal(olderVersions.versions[0].origin, 'external')
    assert.equal(olderVersions.versions[1].origin, 'external')
    assert.equal(olderVersions.versions[2].origin, 'baseline')
    assert.equal(olderVersions.versions[1].treeHash === skillTreeHash, false)
    assert.equal(olderVersions.versions[2].treeHash, skillTreeHash)
    assert.deepEqual(instance.refusals, [])
    await instance.deactivate()
  })
})