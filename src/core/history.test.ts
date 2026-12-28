import { assert, test } from 'orca/testing'
import { MemoryStore } from '../test-fixtures'
import {
  annotateVersion,
  appendVersion,
  commitRollback,
  commitSave,
  getVersionContent,
  loadStoredVersions,
  recordCurrentVersion,
  syncHistory
} from './history'
import { sha256Text } from './text'

const V1 = '# skill\nline a\nline b\n'
const V2 = '# skill\nline a\nline B\nline c\n'
const V3 = '# skill v3\n'

test('syncHistory creates a baseline, then detects external content and resource changes', async () => {
  const store = new MemoryStore()
  const first = await syncHistory(store, 'global/demo', {
    content: V1,
    hash: sha256Text(V1),
    resources: [{ path: 'scripts/a.sh', hash: 'ha', size: 3 }],
    at: 1000
  })
  assert.equal(first.kind, 'baseline')
  assert.equal(first.version?.origin, 'baseline')
  assert.equal(first.versions.length, 1)

  const same = await syncHistory(store, 'global/demo', {
    content: V1,
    hash: sha256Text(V1),
    resources: [{ path: 'scripts/a.sh', hash: 'ha', size: 3 }],
    at: 2000
  })
  assert.equal(same.kind, 'unchanged')
  assert.equal(same.versions.length, 1)

  const external = await syncHistory(store, 'global/demo', {
    content: V2,
    hash: sha256Text(V2),
    resources: [{ path: 'scripts/a.sh', hash: 'ha', size: 3 }],
    at: 3000
  })
  assert.equal(external.kind, 'external')
  assert.equal(external.version?.origin, 'external')
  assert.match(external.version?.note ?? '', /检测到外部修改/)
  assert.equal(external.versions.length, 2)
  assert.equal(await getVersionContent(store, 'global/demo', external.version!.id), V2)

  const resourceOnly = await syncHistory(store, 'global/demo', {
    content: V2,
    hash: sha256Text(V2),
    resources: [
      { path: 'scripts/a.sh', hash: 'ha', size: 3 },
      { path: 'scripts/b.sh', hash: 'hb', size: 4 }
    ],
    at: 4000
  })
  assert.equal(resourceOnly.kind, 'external')
  assert.match(resourceOnly.version?.note ?? '', /资源文件变化：新增 1/)
  assert.equal(resourceOnly.versions.length, 3)
})

test('commitSave rejects a stale base hash and unchanged content without writing', async () => {
  const store = new MemoryStore()
  await appendVersion(store, 'global/demo', {
    content: V1,
    resources: [],
    origin: 'baseline',
    note: '基线',
    at: 1000
  })
  let writes = 0
  const write = (content: string) => {
    writes++
    assert.equal(content, V2)
  }

  await assert.rejects(
    commitSave({
      store,
      skillId: 'global/demo',
      baseHash: sha256Text(V3),
      currentDiskContent: V2,
      currentDiskResources: [],
      newContent: V3,
      note: 'stale',
      at: 2000,
      write
    }),
    (error: unknown) => (error as { code?: string }).code === 'conflict'
  )
  await assert.rejects(
    commitSave({
      store,
      skillId: 'global/demo',
      baseHash: sha256Text(V1),
      currentDiskContent: V1,
      currentDiskResources: [],
      newContent: V1,
      note: 'same',
      at: 2000,
      write
    }),
    (error: unknown) => (error as { code?: string }).code === 'invalid_params'
  )
  assert.equal(writes, 0)
})

test('commitSave backfills an unrecorded disk version before writing the edit', async () => {
  const store = new MemoryStore()
  await appendVersion(store, 'global/demo', {
    content: V1,
    resources: [],
    origin: 'baseline',
    note: '基线',
    at: 1000
  })
  // Disk was changed externally to V2 without a refresh/sync.
  let written = ''
  const result = await commitSave({
    store,
    skillId: 'global/demo',
    baseHash: sha256Text(V2),
    currentDiskContent: V2,
    currentDiskResources: [],
    newContent: V3,
    note: '重构说明',
    at: 2000,
    write: (content) => {
      written = content
    }
  })
  assert.equal(written, V3)
  assert.ok(result.backupVersion)
  assert.equal(result.backupVersion?.hash, sha256Text(V2))
  assert.equal(result.backupVersion?.origin, 'external')
  assert.equal(result.version.origin, 'edit')
  assert.equal(result.version.note, '重构说明')
  assert.equal(result.versions.length, 3)
  const stored = await loadStoredVersions(store, 'global/demo')
  assert.deepEqual(stored.map((v) => v.origin), ['baseline', 'external', 'edit'])
  assert.equal(await getVersionContent(store, 'global/demo', result.version.id), V3)
})

test('commitRollback preserves the current disk content before writing the target version', async () => {
  const store = new MemoryStore()
  await syncHistory(store, 'global/demo', { content: V1, hash: sha256Text(V1), resources: [], at: 1000 })
  const v2 = await appendVersion(store, 'global/demo', {
    content: V2,
    resources: [],
    origin: 'edit',
    note: '第二版',
    at: 2000
  })
  const versions = await loadStoredVersions(store, 'global/demo')
  const v1 = versions[0]

  // Disk currently holds V2 (matches latest). Rolling back to v1 needs no extra backup.
  const written: string[] = []
  const first = await commitRollback({
    store,
    skillId: 'global/demo',
    versionId: v1.id,
    currentDiskContent: V2,
    currentDiskResources: [],
    note: '',
    at: 3000,
    write: (content) => {
      written.push(content)
    }
  })
  assert.deepEqual(written, [V1])
  assert.equal(first.backupVersion, undefined)
  assert.equal(first.targetLabel, 'v1')
  assert.equal(first.version.origin, 'rollback')
  assert.match(first.version.note, /回退到 v1/)
  assert.equal(first.versions.length, 3)

  // Now disk holds V1 (rollback version), but let us simulate an external edit to V3.
  const secondWritten: string[] = []
  const second = await commitRollback({
    store,
    skillId: 'global/demo',
    versionId: v2.id,
    currentDiskContent: V3,
    currentDiskResources: [],
    note: '恢复到第二版',
    at: 4000,
    write: (content) => {
      secondWritten.push(content)
    }
  })
  assert.deepEqual(secondWritten, [V2])
  assert.ok(second.backupVersion)
  assert.equal(second.backupVersion?.origin, 'backup')
  assert.equal(second.backupVersion?.note, '回退前自动保留当前版本')
  assert.equal(second.backupVersion?.hash, sha256Text(V3))
  assert.equal(second.version.note, '恢复到第二版')
  assert.equal(second.target.id, v2.id)
  const all = await loadStoredVersions(store, 'global/demo')
  assert.equal(all[all.length - 1].origin, 'rollback')
  assert.equal(all[all.length - 2].origin, 'backup')
})

test('commitRollback rejects same-content targets and missing versions', async () => {
  const store = new MemoryStore()
  await syncHistory(store, 'global/demo', { content: V1, hash: sha256Text(V1), resources: [], at: 1000 })
  const [v1] = await loadStoredVersions(store, 'global/demo')
  await assert.rejects(
    commitRollback({
      store,
      skillId: 'global/demo',
      versionId: v1.id,
      currentDiskContent: V1,
      currentDiskResources: [],
      note: '',
      at: 2000,
      write: () => {
        throw new Error('must not write')
      }
    }),
    (error: unknown) => (error as { code?: string }).code === 'invalid_params'
  )
  await assert.rejects(
    commitRollback({
      store,
      skillId: 'global/demo',
      versionId: 'missing',
      currentDiskContent: V2,
      currentDiskResources: [],
      note: '',
      at: 2000,
      write: () => undefined
    }),
    (error: unknown) => (error as { code?: string }).code === 'not_found'
  )
})

test('annotateVersion edits only the note and recordCurrentVersion records pending content', async () => {
  const store = new MemoryStore()
  const baseline = await appendVersion(store, 'global/demo', {
    content: V1,
    resources: [],
    origin: 'baseline',
    note: '基线',
    at: 1000
  })
  const updated = await annotateVersion(store, 'global/demo', baseline.id, '  重要基线  ')
  assert.equal(updated.note, '重要基线')
  assert.equal(updated.hash, baseline.hash)
  assert.equal(await getVersionContent(store, 'global/demo', baseline.id), V1)

  await assert.rejects(
    recordCurrentVersion({
      store,
      skillId: 'global/demo',
      content: V1,
      resources: [],
      note: '',
      at: 2000
    }),
    (error: unknown) => (error as { code?: string }).code === 'invalid_params'
  )
  const recorded = await recordCurrentVersion({
    store,
    skillId: 'global/demo',
    content: V2,
    resources: [],
    note: '盘上已改',
    at: 2000
  })
  assert.equal(recorded.origin, 'manual')
  assert.equal(recorded.note, '盘上已改')
  assert.equal((await loadStoredVersions(store, 'global/demo')).length, 2)
})
