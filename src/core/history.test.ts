import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import type { StoredDraft, TreeSnapshot } from '../types'
import { MemoryStore, makeTextSnapshot } from '../test-fixtures'
import { bytesToBase64 } from './base64'
import { blobToBytes } from './blobCodec'
import {
  annotateVersion,
  appendVersion,
  commitPublish,
  commitRollback,
  findActiveVersionId,
  loadStoredVersions,
  loadVersionSnapshot,
  migrateLegacyVersionKeys,
  recordCurrentVersion,
  syncHistory,
  versionIndexStorageKey,
  versionStorageKey,
  versionsStorageKey
} from './history'
import {
  loadSessionCheckpointFiles,
  loadStoredSession,
  parseSessionMarkerText
} from './session'
import { byteLength, sha256Bytes, sha256Text } from './text'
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

test('syncHistory baselines once, auto-records undeclared writes, and records one version per explicit session', async () => {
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

  // Script modified, notes changed, one file added without a session marker: auto-recorded.
  const second = tree2()
  const undeclared = await syncHistory(store, 'global/demo', {
    files: second.files,
    treeHash: second.treeHash,
    contents: second.contents,
    at: 3000
  })
  assert.equal(undeclared.kind, 'auto-recorded')
  assert.equal(undeclared.version?.origin, 'auto-write')
  assert.match(undeclared.version?.note ?? '', /直写自动记录/)
  assert.match(undeclared.version?.note ?? '', /文件变化：新增 1、修改 2、删除 0/)
  assert.equal(undeclared.versions.length, 2)

  // Explicit session opens: checkpoint only, still no version.
  const opened = await syncHistory(store, 'global/demo', {
    files: second.files,
    treeHash: second.treeHash,
    contents: second.contents,
    at: 3100,
    marker: { present: true, author: 'bot', note: '改写脚本', mtimeMs: 3000 }
  })
  assert.equal(opened.kind, 'session-open')
  assert.equal(opened.versions.length, 2)
  assert.equal(opened.session?.open, true)
  assert.equal(opened.session?.author, 'bot')
  assert.equal(opened.session?.note, '改写脚本')
  assert.equal(opened.session?.startedAt, 3000)
  assert.equal(opened.session?.updatedAt, 3100)
  assert.equal(opened.session?.checkpoint?.treeHash, second.treeHash)
  assert.equal(opened.session?.checkpoint?.fileCount, 4)
  const checkpointFiles = await loadSessionCheckpointFiles(store, opened.session!.checkpoint!)
  assert.deepEqual(
    checkpointFiles.map((file) => file.path),
    ['SKILL.md', 'assets/new.txt', 'notes/guide.md', 'scripts/run.sh']
  )

  // SKILL.md changes too while the session stays open: still one checkpoint, no versions.
  const third = makeTextSnapshot({
    'SKILL.md': S2,
    'scripts/run.sh': 'echo v2\n',
    'notes/guide.md': '# guide v2\n',
    'assets/new.txt': 'added later\n'
  })
  const stillOpen = await syncHistory(store, 'global/demo', {
    files: third.files,
    treeHash: third.treeHash,
    contents: third.contents,
    at: 4000,
    marker: { present: true, author: 'bot', note: '改写脚本', mtimeMs: 3000 }
  })
  assert.equal(stillOpen.kind, 'session-open')
  assert.equal(stillOpen.versions.length, 2)
  assert.equal(stillOpen.session?.startedAt, 3000)
  assert.equal(stillOpen.session?.updatedAt, 4000)
  assert.equal(stillOpen.session?.checkpoint?.treeHash, third.treeHash)
  assert.equal((await loadStoredSession(store, 'global/demo'))?.checkpoint?.treeHash, third.treeHash)

  // Marker removed: exactly one session version with session info and net delta.
  const ended = await syncHistory(store, 'global/demo', {
    files: third.files,
    treeHash: third.treeHash,
    contents: third.contents,
    at: 5000,
    marker: { present: false, mtimeMs: 0 }
  })
  assert.equal(ended.kind, 'session-recorded')
  assert.equal(ended.versions.length, 3)
  assert.equal(ended.session, undefined)
  assert.equal(ended.version?.origin, 'session')
  assert.match(ended.version?.note ?? '', /会话结束：检测到外部修改/)
  assert.match(ended.version?.note ?? '', /作者：bot/)
  assert.match(ended.version?.note ?? '', /说明：改写脚本/)
  assert.match(ended.version?.note ?? '', /文件变化：新增 0、修改 1、删除 0/)
  assert.equal(ended.version?.fileCount, 4)
  assert.equal(await loadStoredSession(store, 'global/demo'), null)
  const secondLoaded = await loadVersionSnapshot(store, 'global/demo', ended.version!.id)
  const changedScript = secondLoaded.version.files.find((file) => file.path === 'scripts/run.sh')!
  assert.equal(secondLoaded.snapshot.contents[changedScript.hash]?.data, 'echo v2\n')
  assert.equal(secondLoaded.snapshot.contents[secondLoaded.version.hash]?.data, S2)

  // Another undeclared change afterwards is also auto-recorded (new batch, last version is session).
  const fourth = makeTextSnapshot({
    'SKILL.md': S3,
    'scripts/run.sh': 'echo v2\n',
    'notes/guide.md': '# guide v2\n',
    'assets/new.txt': 'added later\n'
  })
  const undeclaredAgain = await syncHistory(store, 'global/demo', {
    files: fourth.files,
    treeHash: fourth.treeHash,
    contents: fourth.contents,
    at: 6000
  })
  assert.equal(undeclaredAgain.kind, 'auto-recorded')
  assert.equal(undeclaredAgain.version?.origin, 'auto-write')
  assert.equal(undeclaredAgain.versions.length, 4)

  // A session that ends with no net change versus the newest version records no version.
  await syncHistory(store, 'global/demo', {
    files: fourth.files,
    treeHash: fourth.treeHash,
    contents: fourth.contents,
    at: 7000,
    marker: { present: true, mtimeMs: 7000 }
  })
  const noChangeEnd = await syncHistory(store, 'global/demo', {
    files: fourth.files,
    treeHash: fourth.treeHash,
    contents: fourth.contents,
    at: 8000,
    marker: { present: false, mtimeMs: 0 }
  })
  assert.equal(noChangeEnd.kind, 'unchanged')
  assert.equal(noChangeEnd.versions.length, 4)
  assert.equal(await loadStoredSession(store, 'global/demo'), null)

  // A brand-new skill first seen with a marker gets no baseline; session end records its first version.
  const fresh = tree1()
  const freshOpen = await syncHistory(store, 'global/brand-new', {
    files: fresh.files,
    treeHash: fresh.treeHash,
    contents: fresh.contents,
    at: 9000,
    marker: { present: true, note: '新技能草稿', mtimeMs: 9000 }
  })
  assert.equal(freshOpen.kind, 'session-open')
  assert.equal(freshOpen.versions.length, 0)
  assert.ok((await loadStoredSession(store, 'global/brand-new'))?.checkpoint)
  const freshEnd = await syncHistory(store, 'global/brand-new', {
    files: fresh.files,
    treeHash: fresh.treeHash,
    contents: fresh.contents,
    at: 9500,
    marker: { present: false, mtimeMs: 0 }
  })
  assert.equal(freshEnd.kind, 'session-recorded')
  assert.equal(freshEnd.versions.length, 1)
  assert.equal(freshEnd.version?.origin, 'session')
  assert.match(freshEnd.version?.note ?? '', /首次记录整目录快照/)
  assert.match(freshEnd.version?.note ?? '', /说明：新技能草稿/)
  assert.match(freshEnd.version?.note ?? '', /文件变化：新增 3、修改 0、删除 0/)

  // Marker JSON parsing is tolerant: empty / broken JSON still opens a session with defaults.
  assert.deepEqual(parseSessionMarkerText(''), {})
  assert.deepEqual(parseSessionMarkerText('{not-json'), {})
  assert.deepEqual(parseSessionMarkerText('[]'), {})
  assert.deepEqual(parseSessionMarkerText('{"author":"  bot  ","note":"改脚本"}'), {
    author: 'bot',
    note: '改脚本'
  })
  assert.deepEqual(parseSessionMarkerText('{"author":"auto","note":"自动开启","auto":true}'), {
    author: 'auto',
    note: '自动开启',
    auto: true
  })
})

test('auto sessions close after idle window and undeclared direct writes debounce-merge', async () => {
  const store = new MemoryStore()
  const first = tree1()
  const baseline = await syncHistory(store, 'global/demo', {
    files: first.files,
    treeHash: first.treeHash,
    contents: first.contents,
    at: 1000
  })
  assert.equal(baseline.kind, 'baseline')

  // Auto-opened marker: while the idle window has not elapsed it only updates the checkpoint.
  const second = tree2()
  const autoOpen = await syncHistory(store, 'global/demo', {
    files: second.files,
    treeHash: second.treeHash,
    contents: second.contents,
    at: 2000,
    marker: { present: true, auto: true, author: '开发主管（bot-1）', note: '自动开启', mtimeMs: 2000 }
  })
  assert.equal(autoOpen.kind, 'session-open')
  assert.equal(autoOpen.session?.auto, true)
  assert.equal(autoOpen.versions.length, 1)
  const stillAutoOpen = await syncHistory(store, 'global/demo', {
    files: second.files,
    treeHash: second.treeHash,
    contents: second.contents,
    at: 2000 + 60_000,
    marker: { present: true, auto: true, author: '开发主管（bot-1）', note: '自动开启', mtimeMs: 2000 }
  })
  assert.equal(stillAutoOpen.kind, 'session-open')
  assert.equal(stillAutoOpen.versions.length, 1)

  const markerDir = path.join(os.tmpdir(), 'magic-skills-history-auto-' + Date.now().toString(36))
  fs.mkdirSync(markerDir, { recursive: true })
  try {
    const autoMarker = path.join(markerDir, '.skill-edit.json')
    fs.writeFileSync(
      autoMarker,
      JSON.stringify({ author: '开发主管（bot-1）', note: '自动开启', auto: true })
    )
    // Manual marker without auto: never auto-closed even when old.
    fs.utimesSync(autoMarker, new Date(2000), new Date(2000))
    const manualOld = await syncHistory(store, 'global/demo', {
      files: second.files,
      treeHash: second.treeHash,
      contents: second.contents,
      at: 2000 + 3600_000,
      marker: { present: true, author: 'bot', note: '手工会话', mtimeMs: 2000 },
      dirPath: markerDir
    })
    assert.equal(manualOld.kind, 'session-open')
    assert.equal(manualOld.session?.auto, undefined)
    assert.equal(manualOld.versions.length, 1)

    // Auto marker idle past the 15-minute window closes and records exactly one session version.
    const autoClosed = await syncHistory(store, 'global/demo', {
      files: second.files,
      treeHash: second.treeHash,
      contents: second.contents,
      at: 2000 + 3600_000,
      marker: { present: true, auto: true, author: '开发主管（bot-1）', note: '自动开启', mtimeMs: 2000 },
      dirPath: markerDir
    })
    assert.equal(autoClosed.kind, 'auto-session-recorded')
    assert.equal(autoClosed.versions.length, 2)
    assert.equal(autoClosed.version?.origin, 'session')
    assert.match(autoClosed.version?.note ?? '', /自动会话收尾（空闲 15 分钟，作者：开发主管（bot-1）/)
    assert.match(autoClosed.version?.note ?? '', /文件变化：新增 1、修改 2、删除 0/)
    assert.equal(fs.existsSync(autoMarker), false)
    assert.equal(await loadStoredSession(store, 'global/demo'), null)
  } finally {
    fs.rmSync(markerDir, { recursive: true, force: true })
  }

  // Undeclared direct writes auto-record and consecutive changes within 5 minutes merge into one version.
  const store2 = new MemoryStore()
  const base = await syncHistory(store2, 'global/debounce', {
    files: first.files,
    treeHash: first.treeHash,
    contents: first.contents,
    at: 1000
  })
  assert.equal(base.kind, 'baseline')
  const rec1 = await syncHistory(store2, 'global/debounce', {
    files: second.files,
    treeHash: second.treeHash,
    contents: second.contents,
    at: 2000
  })
  assert.equal(rec1.kind, 'auto-recorded')
  assert.equal(rec1.version?.origin, 'auto-write')
  assert.equal(rec1.versions.length, 2)
  const third = makeTextSnapshot({
    'SKILL.md': S2,
    'scripts/run.sh': 'echo v2\n',
    'notes/guide.md': '# guide v2\n',
    'assets/new.txt': 'added later\n'
  })
  const merged = await syncHistory(store2, 'global/debounce', {
    files: third.files,
    treeHash: third.treeHash,
    contents: third.contents,
    at: 2000 + 60_000
  })
  assert.equal(merged.kind, 'auto-merged')
  assert.equal(merged.versions.length, 2)
  assert.equal(merged.version?.id, rec1.version?.id)
  assert.equal(merged.version?.at, 2000 + 60_000)
  assert.equal(merged.version?.treeHash, third.treeHash)
  assert.match(merged.version?.note ?? '', /已自动合并连续改动/)
  const mergedLoaded = await loadVersionSnapshot(store2, 'global/debounce', merged.version!.id)
  assert.equal(mergedLoaded.snapshot.contents[mergedLoaded.version.hash]?.data, S2)
  const fourth = makeTextSnapshot({
    'SKILL.md': S3,
    'scripts/run.sh': 'echo v2\n',
    'notes/guide.md': '# guide v2\n',
    'assets/new.txt': 'added later\n'
  })
  const afterGap = await syncHistory(store2, 'global/debounce', {
    files: fourth.files,
    treeHash: fourth.treeHash,
    contents: fourth.contents,
    at: 2000 + 60_000 + 5 * 60_000 + 1
  })
  assert.equal(afterGap.kind, 'auto-recorded')
  assert.equal(afterGap.versions.length, 3)
  assert.notEqual(afterGap.version?.id, rec1.version?.id)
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

  store.blobs.remove(hash)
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
  await syncHistory(store, 'global/demo', {
    files: v2.files,
    treeHash: v2.treeHash,
    contents: v2.contents,
    at: 2000,
    marker: { present: true, author: 'bot', note: 'v2', mtimeMs: 2000 }
  })
  const second = await syncHistory(store, 'global/demo', {
    files: v2.files,
    treeHash: v2.treeHash,
    contents: v2.contents,
    at: 2100,
    marker: { present: false, mtimeMs: 0 }
  })
  const [firstVersion, secondVersion] = await loadStoredVersions(store, 'global/demo')
  assert.equal(second.kind, 'session-recorded')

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
    ['baseline', 'session', 'backup', 'rollback']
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

test('versions use per-version keys with legacy aggregate migration and bounded per-value size', async () => {
  // Build a legacy aggregate value (old `sp.versions.<id>` array) and verify first-read migration.
  const temp = new MemoryStore()
  const first = tree1()
  const v1 = await appendVersion(temp, 'global/legacy-skill', {
    files: first.files,
    contents: first.contents,
    origin: 'baseline',
    note: 'v1',
    at: 1000
  })
  const second = tree2()
  const v2 = await appendVersion(temp, 'global/legacy-skill', {
    files: second.files,
    contents: second.contents,
    origin: 'manual',
    note: 'v2',
    at: 2000,
    existing: [v1]
  })
  const legacyKey = versionsStorageKey('global/legacy-skill')
  const legacyStore = new MemoryStore({ [legacyKey]: [v1, v2] })
  const migrated = await loadStoredVersions(legacyStore, 'global/legacy-skill')
  assert.deepEqual(migrated.map((version) => version.id), [v1.id, v2.id])
  assert.equal(migrated[0].treeHash, first.treeHash)
  assert.equal(migrated[1].treeHash, second.treeHash)
  assert.equal(await legacyStore.get(legacyKey), null)
  assert.deepEqual(await legacyStore.get(versionIndexStorageKey('global/legacy-skill')), [
    v1.id,
    v2.id
  ])
  const migratedEntry = await legacyStore.get(versionStorageKey('global/legacy-skill', v2.id))
  assert.equal((migratedEntry as { id?: string } | null)?.id, v2.id)

  // Appending uses a new per-version key and only grows the small index.
  const third = makeTextSnapshot({
    'SKILL.md': S3,
    'scripts/run.sh': 'echo v3\n',
    'notes/guide.md': '# guide v3\n',
    'assets/new.txt': 'third\n'
  })
  const v3 = await appendVersion(legacyStore, 'global/legacy-skill', {
    files: third.files,
    contents: third.contents,
    origin: 'manual',
    note: 'v3',
    at: 3000
  })
  assert.deepEqual(await legacyStore.get(versionIndexStorageKey('global/legacy-skill')), [
    v1.id,
    v2.id,
    v3.id
  ])
  assert.equal((await legacyStore.get(versionStorageKey('global/legacy-skill', v3.id))) !== null, true)

  // Annotating rewrites only that version entry, not an aggregate array.
  await annotateVersion(legacyStore, 'global/legacy-skill', v1.id, '改说明')
  const reloaded = await loadStoredVersions(legacyStore, 'global/legacy-skill')
  assert.equal(reloaded[0].note, '改说明')
  assert.equal(reloaded.length, 3)

  // Multi-version large manifest: each per-version storage value stays below 262144 bytes even
  // when the aggregate total would exceed the limit.
  const bigStore = new MemoryStore()
  const skillText = S1
  const hash = sha256Text(skillText)
  const size = byteLength(skillText)
  const contents = { [hash]: { encoding: 'utf8' as const, data: skillText } }
  const bigFiles = [
    { path: 'SKILL.md', hash, size, encoding: 'utf8' as const },
    ...Array.from({ length: 399 }, (_, i) => ({
      path: `files/f-${String(i).padStart(3, '0')}.txt`,
      hash,
      size,
      encoding: 'utf8' as const
    }))
  ]
  for (let i = 0; i < 12; i++) {
    await appendVersion(bigStore, 'global/big-versions', {
      files: bigFiles,
      contents,
      origin: 'auto-write',
      note: `batch ${i}`,
      at: 1000 + i
    })
  }
  const snapshot = bigStore.snapshot()
  const encoder = new TextEncoder()
  let totalVersionBytes = 0
  let maxVersionBytes = 0
  for (const [key, value] of Object.entries(snapshot)) {
    assert.equal(key.startsWith('sp.versions.'), false, `legacy aggregate key must be unused: ${key}`)
    if (key.startsWith('sp.version.')) {
      const bytes = encoder.encode(JSON.stringify(value)).length
      totalVersionBytes += bytes
      maxVersionBytes = Math.max(maxVersionBytes, bytes)
      assert.ok(bytes < 262_144, `version entry ${key} bytes ${bytes}`)
    }
    if (key.startsWith('sp.versionIndex.')) {
      const bytes = encoder.encode(JSON.stringify(value)).length
      assert.ok(bytes < 262_144)
    }
  }
  assert.ok(totalVersionBytes > 262_144)
  assert.ok(maxVersionBytes < 262_144)
  assert.equal((await loadStoredVersions(bigStore, 'global/big-versions')).length, 12)

  // Startup sweep migrates orphan legacy keys (e.g. a skill currently in trash) too.
  const orphanStore = new MemoryStore({
    [versionsStorageKey('bot/bot/trashed-skill')]: [v1]
  })
  await migrateLegacyVersionKeys(orphanStore, orphanStore.keys())
  assert.equal(await orphanStore.get(versionsStorageKey('bot/bot/trashed-skill')), null)
  assert.deepEqual(await orphanStore.get(versionIndexStorageKey('bot/bot/trashed-skill')), [v1.id])
  assert.equal(
    (await orphanStore.get(versionStorageKey('bot/bot/trashed-skill', v1.id))) !== null,
    true
  )
})
