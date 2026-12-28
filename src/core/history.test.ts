import { assert, test } from 'orca/testing'
import type { StoredDraft } from '../types'
import { MemoryStore } from '../test-fixtures'
import {
  annotateVersion,
  appendVersion,
  commitPublish,
  commitRollback,
  findActiveVersionId,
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

test('commitPublish rejects stale drafts, risky content and unchanged content without writing', async () => {
  const store = new MemoryStore()
  await appendVersion(store, 'global/demo', {
    content: V1,
    resources: [],
    origin: 'baseline',
    note: '基线',
    at: 1000
  })
  const validV2 = '---\nname: demo\ndescription: 演示\n---\n\n# demo\n\n安全的新内容\n'
  let writes = 0
  const write = (content: string) => {
    writes++
    assert.equal(content, validV2)
  }
  const draft = (overrides: Partial<StoredDraft> = {}): StoredDraft => ({
    content: validV2,
    note: '发布说明',
    baseHash: sha256Text(V1),
    updatedAt: 1500,
    ...overrides
  })
  const codeOf = (error: unknown) => (error as { code?: string }).code

  // Active file changed after the draft was based on it.
  await assert.rejects(
    commitPublish({
      store,
      skillId: 'global/demo',
      dirName: 'demo',
      draft: draft({ baseHash: sha256Text(V3) }),
      currentDiskContent: V1,
      currentDiskResources: [],
      note: '',
      at: 2000,
      write
    }),
    (error: unknown) => codeOf(error) === 'conflict'
  )
  // Destructive content is blocked even if it somehow reached the draft store.
  await assert.rejects(
    commitPublish({
      store,
      skillId: 'global/demo',
      dirName: 'demo',
      draft: draft({ content: '---\nname: demo\ndescription: x\n---\n\nrm -rf /\n' }),
      currentDiskContent: V1,
      currentDiskResources: [],
      note: '',
      at: 2000,
      write
    }),
    (error: unknown) => codeOf(error) === 'invalid_params'
  )
  // Missing frontmatter is blocked.
  await assert.rejects(
    commitPublish({
      store,
      skillId: 'global/demo',
      dirName: 'demo',
      draft: draft({ content: '# no frontmatter\n' }),
      currentDiskContent: V1,
      currentDiskResources: [],
      note: '',
      at: 2000,
      write
    }),
    (error: unknown) => codeOf(error) === 'invalid_params'
  )
  // Publishing identical content is a no-op and refused.
  await assert.rejects(
    commitPublish({
      store,
      skillId: 'global/demo',
      dirName: 'demo',
      draft: draft({ content: V1 }),
      currentDiskContent: V1,
      currentDiskResources: [],
      note: '',
      at: 2000,
      write
    }),
    (error: unknown) => codeOf(error) === 'invalid_params'
  )
  assert.equal(writes, 0)
  assert.equal((await loadStoredVersions(store, 'global/demo')).length, 1)
})

test('commitPublish snapshots an unrecorded active version, writes the draft and records a publish version', async () => {
  const store = new MemoryStore()
  await appendVersion(store, 'global/demo', {
    content: V1,
    resources: [],
    origin: 'baseline',
    note: '基线',
    at: 1000
  })
  // Active disk was changed externally to V2 without a sync, and the draft is based on V2.
  const newContent = '---\nname: demo\ndescription: 演示\n---\n\n# demo\n\n发布后的内容\n'
  let written = ''
  const result = await commitPublish({
    store,
    skillId: 'global/demo',
    dirName: 'demo',
    draft: { content: newContent, note: '补充说明', baseHash: sha256Text(V2), updatedAt: 1500 },
    currentDiskContent: V2,
    currentDiskResources: [],
    note: '',
    at: 2000,
    write: (content) => {
      written = content
    }
  })
  assert.equal(written, newContent)
  assert.ok(result.backupVersion)
  assert.equal(result.backupVersion?.origin, 'backup')
  assert.equal(result.backupVersion?.note, '发布前自动快照当前生效版本')
  assert.equal(result.backupVersion?.hash, sha256Text(V2))
  assert.equal(result.version.origin, 'publish')
  assert.equal(result.version.note, '补充说明')
  assert.deepEqual(
    result.versions.map((v) => v.origin),
    ['baseline', 'backup', 'publish']
  )
  assert.equal(await getVersionContent(store, 'global/demo', result.version.id), newContent)
  assert.equal(findActiveVersionId(result.versions, sha256Text(newContent)), result.version.id)
  assert.equal(findActiveVersionId(result.versions, sha256Text(V1)), result.versions[0].id)
  assert.equal(findActiveVersionId(result.versions, 'missing-hash'), null)

  // When the active content is already the newest recorded version, no duplicate backup is added.
  const nextContent = '---\nname: demo\ndescription: 演示\n---\n\n# demo\n\n第二版\n'
  const result2 = await commitPublish({
    store,
    skillId: 'global/demo',
    dirName: 'demo',
    draft: { content: nextContent, note: '第二版说明', baseHash: sha256Text(newContent), updatedAt: 2500 },
    currentDiskContent: newContent,
    currentDiskResources: [],
    note: '覆盖说明',
    at: 3000,
    write: () => undefined
  })
  assert.equal(result2.backupVersion, undefined)
  assert.equal(result2.version.note, '覆盖说明')
  assert.deepEqual(
    result2.versions.map((v) => v.origin),
    ['baseline', 'backup', 'publish', 'publish']
  )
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
