import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { createTempWorkspace, MemoryStore } from '../test-fixtures'
import {
  deleteSkill,
  loadTrash,
  recordSkillVersion,
  restoreTrash,
  shareSkill,
  TRASH_STORAGE_KEY
} from './fsops'
import { loadStoredVersions, type StoreLike } from './history'
import { scanSkills } from './scanner'
import {
  loadStoredSession,
  saveStoredSession,
  sessionMarkerPath
} from './session'

function wrapStore(inner: MemoryStore, shouldFail: (key: string) => boolean): StoreLike {
  return {
    blobs: inner.blobs,
    get: (key) => inner.get(key),
    delete: (key) => inner.delete(key),
    async set(key, value) {
      if (shouldFail(key)) throw new Error(`injected storage failure: ${key}`)
      await inner.set(key, value)
    }
  }
}

const provenanceStorageKey = (skillId: string) =>
  `sp.provenance.${encodeURIComponent(skillId)}`

test('deleteSkill rolls back the directory and trash metadata when version or trash writes fail', async () => {
  const ws = createTempWorkspace()
  try {
    const skillDir = ws.addSkill({ scope: 'global' }, 'delete-rollback', {
      name: 'delete-rollback',
      body: '# v1\n'
    })
    const base = new MemoryStore()
    await recordSkillVersion(ws, base, 'global/delete-rollback', '基线', 1000)

    // Trash metadata write fails after the directory was moved.
    const failTrash = wrapStore(base, (key) => key === TRASH_STORAGE_KEY)
    await assert.rejects(deleteSkill(ws, failTrash, 'global/delete-rollback', 2000))
    assert.equal(fs.existsSync(skillDir), true)
    assert.equal((await loadTrash(base)).length, 0)
    assert.equal(scanSkills(ws).skills.some((skill) => skill.id === 'global/delete-rollback'), true)

    // Version entry write fails after the directory and trash metadata were written.
    const failVersion = wrapStore(base, (key) => key.startsWith('sp.version.'))
    await assert.rejects(deleteSkill(ws, failVersion, 'global/delete-rollback', 3000))
    assert.equal(fs.existsSync(skillDir), true)
    assert.equal(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8').includes('# v1'), true)
    assert.equal((await loadTrash(base)).length, 0)
    const versions = await loadStoredVersions(base, 'global/delete-rollback')
    assert.equal(versions.length, 1)
    assert.equal(versions[0].origin, 'baseline')
    assert.equal(scanSkills(ws).skills.some((skill) => skill.id === 'global/delete-rollback'), true)
  } finally {
    ws.cleanup()
  }
})

test('restoreTrash rolls back to trash and restores the trash entry when version writing fails', async () => {
  const ws = createTempWorkspace()
  try {
    const skillDir = ws.addSkill({ scope: 'global' }, 'restore-rollback', {
      name: 'restore-rollback',
      body: '# v1\n'
    })
    const base = new MemoryStore()
    await recordSkillVersion(ws, base, 'global/restore-rollback', '基线', 1000)
    const deleted = await deleteSkill(ws, base, 'global/restore-rollback', 2000)
    assert.equal(fs.existsSync(skillDir), false)
    const versionsBeforeRestore = await loadStoredVersions(base, 'global/restore-rollback')
    assert.equal(versionsBeforeRestore.length, 2)

    const failVersion = wrapStore(base, (key) => key.startsWith('sp.version.'))
    await assert.rejects(
      restoreTrash(ws, failVersion, deleted.entry.trashId, 3000)
    )
    // Disk was moved back to trash; original path is free; trash index still points there.
    assert.equal(fs.existsSync(skillDir), false)
    assert.equal(fs.existsSync(deleted.entry.trashPath), true)
    assert.equal(
      (await loadTrash(base)).some((entry) => entry.trashId === deleted.entry.trashId),
      true
    )
    assert.equal(scanSkills(ws).skills.some((skill) => skill.id === 'global/restore-rollback'), false)
    const versionsAfterFailedRestore = await loadStoredVersions(base, 'global/restore-rollback')
    assert.deepEqual(
      versionsAfterFailedRestore.map((version) => version.id),
      versionsBeforeRestore.map((version) => version.id)
    )

    // Retry with a working store restores normally.
    const restored = await restoreTrash(ws, base, deleted.entry.trashId, 4000)
    assert.equal(fs.existsSync(skillDir), true)
    assert.equal(restored.version?.origin, 'restore')
    assert.equal((await loadTrash(base)).length, 0)
  } finally {
    ws.cleanup()
  }
})

test('shareSkill removes the created copy/symlink and provenance when metadata or version writing fails', async () => {
  const ws = createTempWorkspace()
  try {
    ws.addBot('bot-1', '目标 bot')
    const sourceDir = ws.addSkill({ scope: 'global' }, 'share-rollback', {
      name: 'share-rollback',
      body: '# source\n'
    })
    const base = new MemoryStore()
    await recordSkillVersion(ws, base, 'global/share-rollback', '基线', 1000)
    const targetPath = path.join(ws.botsDir, 'bot-1', 'skills', 'share-rollback')
    const targetId = 'bot/bot-1/share-rollback'

    // Copy share: provenance write fails after the copy was created.
    const failProvenance = wrapStore(base, (key) => key.startsWith('sp.provenance.'))
    await assert.rejects(
      shareSkill(
        ws,
        failProvenance,
        { sourceId: 'global/share-rollback', targetBotId: 'bot-1', mode: 'copy' },
        2000
      )
    )
    assert.equal(fs.existsSync(targetPath), false)
    assert.equal(await base.get(provenanceStorageKey(targetId)), null)
    assert.equal(fs.existsSync(path.join(sourceDir, 'SKILL.md')), true)
    assert.deepEqual(await loadStoredVersions(base, targetId), [])

    // Symlink share: version entry write fails after link + provenance were created.
    const failVersion = wrapStore(base, (key) => key.startsWith('sp.version.'))
    await assert.rejects(
      shareSkill(
        ws,
        failVersion,
        { sourceId: 'global/share-rollback', targetBotId: 'bot-1', mode: 'symlink' },
        3000
      )
    )
    assert.equal(fs.existsSync(targetPath), false)
    // Rollback must remove only the created link, never the source directory it points to.
    assert.equal(fs.existsSync(path.join(sourceDir, 'SKILL.md')), true)
    assert.equal(fs.readFileSync(path.join(sourceDir, 'SKILL.md'), 'utf8').includes('# source'), true)
    assert.equal(await base.get(provenanceStorageKey(targetId)), null)
    assert.deepEqual(await loadStoredVersions(base, targetId), [])

    // A normal retry succeeds and records provenance/version.
    const shared = await shareSkill(
      ws,
      base,
      { sourceId: 'global/share-rollback', targetBotId: 'bot-1', mode: 'symlink' },
      4000
    )
    assert.equal(fs.existsSync(shared.targetPath), true)
    assert.equal((await base.get(provenanceStorageKey(targetId))) !== null, true)
    assert.equal((await loadStoredVersions(base, targetId)).length, 1)
  } finally {
    ws.cleanup()
  }
})

test('deleteSkill cancels active sessions and restoreTrash cleans stale session markers', async () => {
  const ws = createTempWorkspace()
  try {
    const skillDir = ws.addSkill({ scope: 'global' }, 'session-delete', {
      name: 'session-delete',
      body: '# v1\n'
    })
    const base = new MemoryStore()
    await recordSkillVersion(ws, base, 'global/session-delete', '基线', 1000)
    const markerPath = sessionMarkerPath(skillDir)
    fs.writeFileSync(markerPath, JSON.stringify({ author: 'bot', note: '编辑中', auto: true }))
    await saveStoredSession(base, 'global/session-delete', {
      open: true,
      auto: true,
      author: 'bot',
      note: '编辑中',
      startedAt: 1100,
      updatedAt: 1200
    })

    const deleted = await deleteSkill(ws, base, 'global/session-delete', 2000)
    assert.equal(fs.existsSync(skillDir), false)
    assert.equal(fs.existsSync(path.join(deleted.entry.trashPath, '.skill-edit.json')), false)
    assert.equal(await base.get('sp.session.global%2Fsession-delete'), null)

    // Simulate a legacy trash entry that still had a marker/session state: restore must clean it.
    fs.writeFileSync(
      path.join(deleted.entry.trashPath, '.skill-edit.json'),
      JSON.stringify({ author: 'old', auto: true })
    )
    await saveStoredSession(base, 'global/session-delete', {
      open: true,
      auto: true,
      author: 'old',
      startedAt: 1300,
      updatedAt: 1300
    })
    const restored = await restoreTrash(ws, base, deleted.entry.trashId, 3000)
    assert.equal(restored.skillId, 'global/session-delete')
    assert.equal(fs.existsSync(markerPath), false)
    assert.equal(await base.get('sp.session.global%2Fsession-delete'), null)
    const scanned = scanSkills(ws).skills.find((skill) => skill.id === 'global/session-delete')
    assert.equal(scanned?.sessionMarker.present, false)
    const versions = await loadStoredVersions(base, 'global/session-delete')
    assert.deepEqual(versions.map((version) => version.origin), ['baseline', 'delete', 'restore'])
  } finally {
    ws.cleanup()
  }
})

test('failed delete restores the active session marker and stored session state', async () => {
  const ws = createTempWorkspace()
  try {
    const skillDir = ws.addSkill({ scope: 'global' }, 'session-delete-fail', {
      name: 'session-delete-fail',
      body: '# v1\n'
    })
    const base = new MemoryStore()
    await recordSkillVersion(ws, base, 'global/session-delete-fail', '基线', 1000)
    const markerPath = sessionMarkerPath(skillDir)
    fs.writeFileSync(markerPath, JSON.stringify({ author: 'bot', note: '编辑中' }))
    const session = {
      open: true,
      author: 'bot',
      note: '编辑中',
      startedAt: 1100,
      updatedAt: 1200
    }
    await saveStoredSession(base, 'global/session-delete-fail', session)
    const failVersion = wrapStore(base, (key) => key.startsWith('sp.version.'))
    await assert.rejects(deleteSkill(ws, failVersion, 'global/session-delete-fail', 2000))
    assert.equal(fs.existsSync(skillDir), true)
    assert.equal(fs.existsSync(markerPath), true)
    const restoredMarker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { author?: string }
    assert.equal(restoredMarker.author, 'bot')
    const restoredSession = await loadStoredSession(base, 'global/session-delete-fail')
    assert.equal(restoredSession?.open, true)
    assert.equal(restoredSession?.author, 'bot')
    assert.equal((await loadTrash(base)).length, 0)
  } finally {
    ws.cleanup()
  }
})
