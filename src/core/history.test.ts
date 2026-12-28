import { assert, test } from 'orca/testing'
import type { StoredDraft, TreeSnapshot } from '../types'
import { MemoryStore, makeTextSnapshot } from '../test-fixtures'
import { bytesToBase64 } from './base64'
import { blobStorageKey } from './blobs'
import { blobToBytes } from './blobCodec'
import {
  annotateVersion,
  appendVersion,
  commitPublish,
  commitRollback,
  findActiveVersionId,
  loadStoredVersions,
  loadVersionSnapshot,
  recordCurrentVersion,
  syncHistory
} from './history'
import { sha256Bytes, sha256Text } from './text'
import { computeTreeHash } from './tree'

const S1 = '---\nname: demo\ndescription: 演示\n---\n\n# demo\n\nv1\n'
const S2 = '---\nname: demo\ndescription: 演示\n---\n\n# demo\n\nv2\n'
const S3 = '---\nname: demo\ndescription: 演示\n---\n\n# demo\n\nv3\n'

function tree1(): TreeSnapshot {
  return makeTextSnapshot({
    'SKILL.md': S1,
    'scripts/run.sh': 'echo v1\n',
    'notes/guide.md': '# guide\n'
  })
}

function tree2(): TreeSnapshot {
  return makeTextSnapshot({
    'SKILL.md': S1,
    'scripts/run.sh': 'echo v2\n',
    'notes/guide.md': '# guide v2\n',
    'assets/new.txt': 'added later\n'
  })
}

function draftFor(base: TreeSnapshot, content: string, note = ''): StoredDraft {
  const skillFile = base.files.find((file) => file.path === 'SKILL.md')!
  return {
    content,
    note,
    baseHash: skillFile.hash,
    baseTreeHash: base.treeHash,
    updatedAt: 1500
  }
}

const codeOf = (error: unknown) => (error as { code?: string }).code

test('syncHistory baselines the whole directory, then records external tree changes', async () => {
  const store = new MemoryStore()
  const first = tree1()
  const baseline = await syncHistory(store, 'global/demo', {
    files: first.files,
    treeHash: first.treeHash,
    contents: first.contents,
    at: 1000
  })
  assert.equal(baseline.kind, 'baseline')
  assert.equal(baseline.version?.origin, 'baseline')
  assert.equal(baseline.version?.treeHash, first.treeHash)
  assert.deepEqual(
    baseline.version?.files.map((file) => file.path),
    ['SKILL.md', 'notes/guide.md', 'scripts/run.sh']
  )
  assert.equal(baseline.version?.fileCount, 3)
  const loaded = await loadVersionSnapshot(store, 'global/demo', baseline.version!.id)
  assert.equal(loaded.snapshot.contents[loaded.version.hash]?.data, S1)
  const scriptFile = loaded.version.files.find((file) => file.path === 'scripts/run.sh')!
  assert.equal(loaded.snapshot.contents[scriptFile.hash]?.data, 'echo v1\n')

  const same = await syncHistory(store, 'global/demo', {
    files: first.files,
    treeHash: first.treeHash,
    contents: first.contents,
    at: 2000
  })
  assert.equal(same.kind, 'unchanged')
  assert.equal(same.versions.length, 1)

  // Script modified, notes changed, one file added: SKILL.md itself is unchanged.
  const second = tree2()
  const external = await syncHistory(store, 'global/demo', {
    files: second.files,
    treeHash: second.treeHash,
    contents: second.contents,
    at: 3000
  })
  assert.equal(external.kind, 'external')
  assert.equal(external.version?.origin, 'external')
  assert.match(external.version?.note ?? '', /SKILL\.md 未变/)
  assert.match(external.version?.note ?? '', /文件变化：新增 1、修改 2、删除 0/)
  assert.equal(external.version?.fileCount, 4)
  const secondLoaded = await loadVersionSnapshot(store, 'global/demo', external.version!.id)
  const changedScript = secondLoaded.version.files.find((file) => file.path === 'scripts/run.sh')!
  assert.equal(secondLoaded.snapshot.contents[changedScript.hash]?.data, 'echo v2\n')

  // SKILL.md changes too: the note names the content change.
  const third = makeTextSnapshot({
    'SKILL.md': S2,
    'scripts/run.sh': 'echo v2\n',
    'notes/guide.md': '# guide v2\n',
    'assets/new.txt': 'added later\n'
  })
  const contentChange = await syncHistory(store, 'global/demo', {
    files: third.files,
    treeHash: third.treeHash,
    contents: third.contents,
    at: 4000
  })
  assert.match(contentChange.version?.note ?? '', /检测到外部修改/)
  assert.match(contentChange.version?.note ?? '', /文件变化：新增 0、修改 1、删除 0/)
  assert.equal(contentChange.versions.length, 3)
})

test('whole-tree snapshots keep binary files and report missing blobs', async () => {
  const store = new MemoryStore()
  const bytes = new Uint8Array([0, 1, 2, 255, 254, 10])
  const hash = sha256Bytes(bytes)
  const text = '---\nname: demo\ndescription: x\n---\n\nbody\n'
  const textHash = sha256Text(text)
  const snapshot: TreeSnapshot = {
    files: [
      { path: 'SKILL.md', hash: textHash, size: text.length, encoding: 'utf8' },
      { path: 'assets/logo.bin', hash, size: bytes.length, encoding: 'base64' }
    ],
    treeHash: '',
    contents: {
      [textHash]: { encoding: 'utf8', data: text },
      [hash]: { encoding: 'base64', data: bytesToBase64(bytes) }
    }
  }
  snapshot.treeHash = computeTreeHash(snapshot.files)
  const version = await appendVersion(store, 'global/bin', {
    files: snapshot.files,
    contents: snapshot.contents,
    origin: 'baseline',
    note: 'binary',
    at: 1000
  })
  const loaded = await loadVersionSnapshot(store, 'global/bin', version.id)
  const binBlob = loaded.snapshot.contents[hash]
  assert.equal(binBlob?.encoding, 'base64')
  assert.deepEqual(Array.from(blobToBytes(binBlob!)), Array.from(bytes))

  await store.delete(blobStorageKey(hash))
  await assert.rejects(
    loadVersionSnapshot(store, 'global/bin', version.id),
    (error: unknown) => codeOf(error) === 'not_found'
  )
})

test('commitPublish rejects stale base trees, risky content and identical content without applying', async () => {
  const store = new MemoryStore()
  const base = tree1()
  await syncHistory(store, 'global/demo', {
    files: base.files,
    treeHash: base.treeHash,
    contents: base.contents,
    at: 1000
  })
  let applied = 0
  const applyTree = () => {
    applied++
  }

  await assert.rejects(
    commitPublish({
      store,
      skillId: 'global/demo',
      dirName: 'demo',
      draft: { ...draftFor(base, S2, '发布'), baseTreeHash: 'stale-tree' },
      current: base,
      note: '',
      at: 2000,
      applyTree
    }),
    (error: unknown) => codeOf(error) === 'conflict'
  )
  await assert.rejects(
    commitPublish({
      store,
      skillId: 'global/demo',
      dirName: 'demo',
      draft: draftFor(base, '---\nname: demo\ndescription: x\n---\n\nrm -rf /\n'),
      current: base,
      note: '',
      at: 2000,
      applyTree
    }),
    (error: unknown) => codeOf(error) === 'invalid_params'
  )
  await assert.rejects(
    commitPublish({
      store,
      skillId: 'global/demo',
      dirName: 'demo',
      draft: draftFor(base, S1),
      current: base,
      note: '',
      at: 2000,
      applyTree
    }),
    (error: unknown) => codeOf(error) === 'invalid_params'
  )
  assert.equal(applied, 0)
  assert.equal((await loadStoredVersions(store, 'global/demo')).length, 1)
})

test('commitPublish snapshots the current tree, applies the new tree and records a publish version', async () => {
  const store = new MemoryStore()
  const v1 = tree1()
  await syncHistory(store, 'global/demo', {
    files: v1.files,
    treeHash: v1.treeHash,
    contents: v1.contents,
    at: 1000
  })
  // Active tree changed externally (script edited) without a sync; the draft is based on it.
  const current = makeTextSnapshot({
    'SKILL.md': S1,
    'scripts/run.sh': 'echo v2-external\n',
    'notes/guide.md': '# guide\n'
  })
  const draft = draftFor(current, S2, '发布说明')
  const applied: { target?: TreeSnapshot; current?: TreeSnapshot } = {}

  const result = await commitPublish({
    store,
    skillId: 'global/demo',
    dirName: 'demo',
    draft,
    current,
    note: '',
    at: 2000,
    applyTree: (target, live) => {
      applied.target = target
      applied.current = live
    }
  })

  assert.ok(applied.target)
  assert.ok(applied.current)
  assert.equal(applied.current.treeHash, current.treeHash)
  const target = applied.target
  assert.deepEqual(
    target.files.map((file) => file.path),
    ['SKILL.md', 'notes/guide.md', 'scripts/run.sh']
  )
  const newSkill = target.files.find((file) => file.path === 'SKILL.md')!
  assert.equal(newSkill.hash, sha256Text(S2))
  assert.equal(target.contents[newSkill.hash]?.data, S2)
  // Resource files are kept in the published tree.
  const script = target.files.find((file) => file.path === 'scripts/run.sh')!
  assert.equal(target.contents[script.hash]?.data, 'echo v2-external\n')

  assert.ok(result.backupVersion)
  assert.equal(result.backupVersion?.origin, 'backup')
  assert.equal(result.backupVersion?.note, '发布前自动快照当前生效版本')
  assert.equal(result.backupVersion?.treeHash, current.treeHash)
  assert.equal(result.version.origin, 'publish')
  assert.equal(result.version.note, '发布说明')
  assert.equal(result.version.treeHash, target.treeHash)
  assert.equal(result.version.fileCount, 3)
  assert.deepEqual(
    result.versions.map((version) => version.origin),
    ['baseline', 'backup', 'publish']
  )

  const loaded = await loadVersionSnapshot(store, 'global/demo', result.version.id)
  const loadedSkill = loaded.version.files.find((file) => file.path === 'SKILL.md')!
  assert.equal(loaded.snapshot.contents[loadedSkill.hash]?.data, S2)
  const loadedScript = loaded.version.files.find((file) => file.path === 'scripts/run.sh')!
  assert.equal(loaded.snapshot.contents[loadedScript.hash]?.data, 'echo v2-external\n')
  assert.equal(findActiveVersionId(result.versions, target.treeHash), result.version.id)

  // Publishing again when the active tree is already the newest recorded version adds no backup.
  const result2 = await commitPublish({
    store,
    skillId: 'global/demo',
    dirName: 'demo',
    draft: draftFor(target, S3, '第二版说明'),
    current: target,
    note: '覆盖说明',
    at: 3000,
    applyTree: () => undefined
  })
  assert.equal(result2.backupVersion, undefined)
  assert.equal(result2.version.note, '覆盖说明')
  assert.deepEqual(
    result2.versions.map((version) => version.origin),
    ['baseline', 'backup', 'publish', 'publish']
  )
})

test('commitRollback restores the whole tree (added, modified and removed files) and preserves current', async () => {
  const store = new MemoryStore()
  const v1 = tree1()
  const v2 = makeTextSnapshot({
    'SKILL.md': S2,
    'scripts/run.sh': 'echo v2\n',
    'notes/new.md': 'new notes\n'
  })
  await syncHistory(store, 'global/demo', {
    files: v1.files,
    treeHash: v1.treeHash,
    contents: v1.contents,
    at: 1000
  })
  const second = await syncHistory(store, 'global/demo', {
    files: v2.files,
    treeHash: v2.treeHash,
    contents: v2.contents,
    at: 2000
  })
  const [firstVersion, secondVersion] = await loadStoredVersions(store, 'global/demo')
  assert.equal(second.kind, 'external')

  // Live tree has extra files and modified content that are not recorded yet.
  const current = makeTextSnapshot({
    'SKILL.md': S3,
    'scripts/run.sh': 'echo v3\n',
    'extra/tmp.txt': 'should be removed on rollback\n'
  })
  const applied: { target?: TreeSnapshot; current?: TreeSnapshot } = {}
  const rolled = await commitRollback({
    store,
    skillId: 'global/demo',
    versionId: firstVersion.id,
    current,
    note: '',
    at: 3000,
    applyTree: (target, live) => {
      applied.target = target
      applied.current = live
    }
  })
  assert.equal(applied.current?.treeHash, current.treeHash)
  const target = applied.target!
  assert.equal(target.treeHash, v1.treeHash)
  assert.deepEqual(
    target.files.map((file) => file.path),
    ['SKILL.md', 'notes/guide.md', 'scripts/run.sh']
  )
  const targetScript = target.files.find((file) => file.path === 'scripts/run.sh')!
  assert.equal(target.contents[targetScript.hash]?.data, 'echo v1\n')

  assert.ok(rolled.backupVersion)
  assert.equal(rolled.backupVersion?.origin, 'backup')
  assert.equal(rolled.backupVersion?.note, '回退前自动保留当前版本')
  assert.equal(rolled.backupVersion?.treeHash, current.treeHash)
  assert.deepEqual(
    rolled.backupVersion?.files.map((file) => file.path),
    ['SKILL.md', 'extra/tmp.txt', 'scripts/run.sh']
  )
  assert.equal(rolled.targetLabel, 'v1')
  assert.equal(rolled.version.origin, 'rollback')
  assert.match(rolled.version.note, /回退到 v1/)
  assert.equal(rolled.version.treeHash, v1.treeHash)
  assert.equal(rolled.snapshot.treeHash, v1.treeHash)
  const all = await loadStoredVersions(store, 'global/demo')
  assert.deepEqual(
    all.map((version) => version.origin),
    ['baseline', 'external', 'backup', 'rollback']
  )
  assert.equal(all[all.length - 1].treeHash, v1.treeHash)
  assert.equal(secondVersion.treeHash, v2.treeHash)

  // Rolling back when the live tree already equals the target is refused.
  await assert.rejects(
    commitRollback({
      store,
      skillId: 'global/demo',
      versionId: firstVersion.id,
      current: v1,
      note: '',
      at: 4000,
      applyTree: () => {
        throw new Error('must not apply')
      }
    }),
    (error: unknown) => codeOf(error) === 'invalid_params'
  )
  await assert.rejects(
    commitRollback({
      store,
      skillId: 'global/demo',
      versionId: 'missing-version',
      current,
      note: '',
      at: 4000,
      applyTree: () => undefined
    }),
    (error: unknown) => codeOf(error) === 'not_found'
  )
})

test('recordCurrentVersion and annotateVersion work on whole-tree snapshots', async () => {
  const store = new MemoryStore()
  const base = tree1()
  const baseline = await appendVersion(store, 'global/demo', {
    files: base.files,
    contents: base.contents,
    origin: 'baseline',
    note: '基线',
    at: 1000
  })
  await assert.rejects(
    recordCurrentVersion({
      store,
      skillId: 'global/demo',
      snapshot: tree1(),
      note: '',
      at: 2000
    }),
    (error: unknown) => codeOf(error) === 'invalid_params'
  )
  const recorded = await recordCurrentVersion({
    store,
    skillId: 'global/demo',
    snapshot: tree2(),
    note: '手动记录目录',
    at: 2000
  })
  assert.equal(recorded.origin, 'manual')
  assert.equal(recorded.note, '手动记录目录')
  assert.equal(recorded.treeHash, tree2().treeHash)

  const updated = await annotateVersion(store, 'global/demo', baseline.id, '  重要基线  ')
  assert.equal(updated.note, '重要基线')
  assert.equal(updated.treeHash, baseline.treeHash)
  const loaded = await loadVersionSnapshot(store, 'global/demo', baseline.id)
  assert.equal(loaded.snapshot.treeHash, tree1().treeHash)
})

test('findActiveVersionId distinguishes versions with the same SKILL.md but different resources', () => {
  const v1 = {
    id: 'v1',
    treeHash: makeTextSnapshot({ 'SKILL.md': S1, 'scripts/a.sh': '1' }).treeHash
  }
  const v2 = {
    id: 'v2',
    treeHash: makeTextSnapshot({ 'SKILL.md': S1, 'scripts/a.sh': '2' }).treeHash
  }
  assert.notEqual(v1.treeHash, v2.treeHash)
  assert.equal(findActiveVersionId([v1, v2], v1.treeHash), 'v1')
  assert.equal(findActiveVersionId([v1, v2], v2.treeHash), 'v2')
  assert.equal(findActiveVersionId([v1, v2], 'other-tree'), null)
})
