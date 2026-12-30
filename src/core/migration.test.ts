import * as fs from 'node:fs'
import * as path from 'node:path'
import { spawnSync } from 'node:child_process'
import { assert, test } from 'orca/testing'
import { createTempWorkspace } from '../test-fixtures'
import { sha256Text } from './text'
import { detectLegacyMigration } from './migration'

const SCRIPT = path.resolve(process.cwd(), 'scripts', 'migrate-legacy.mjs')

function runScript(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8' })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

test('migration script is idempotent, backs up storage, copies sp.*/global skills and validates hashes', () => {
  const ws = createTempWorkspace()
  try {
    const oldGlobal = path.join(ws.root, 'old-global')
    const newGlobal = path.join(ws.root, 'new-global')
    const oldSkillDir = path.join(oldGlobal, 'old-skill')
    fs.mkdirSync(oldSkillDir, { recursive: true })
    const skillContent = '---\nname: old-skill\ndescription: legacy\n---\n\n# old-skill\n'
    fs.writeFileSync(path.join(oldSkillDir, 'SKILL.md'), skillContent, 'utf8')
    fs.writeFileSync(path.join(oldSkillDir, '.skill-edit.json'), '{"author":"old"}', 'utf8')
    const mismatchDir = path.join(oldGlobal, 'mismatch-skill')
    fs.mkdirSync(mismatchDir, { recursive: true })
    fs.writeFileSync(path.join(mismatchDir, 'SKILL.md'), skillContent, 'utf8')

    const encodedOld = encodeURIComponent('global/old-skill')
    const encodedMismatch = encodeURIComponent('global/mismatch-skill')
    const oldStoragePath = path.join(ws.root, 'old-storage.json')
    const newStoragePath = path.join(ws.root, 'new-storage.json')
    const backupDir = path.join(ws.root, 'backups')
    const oldStorage = {
      ['sp.versionIndex.' + encodedOld]: ['v1'],
      ['sp.version.' + encodedOld + '.v1']: {
        id: 'v1',
        at: 1,
        hash: sha256Text(skillContent),
        treeHash: 'tree-old-skill',
        size: skillContent.length,
        origin: 'baseline',
        note: 'legacy baseline',
        fileCount: 1,
        files: []
      },
      ['sp.versionIndex.' + encodedMismatch]: ['v1'],
      ['sp.version.' + encodedMismatch + '.v1']: {
        id: 'v1',
        at: 1,
        hash: 'deadbeef',
        treeHash: 'tree-mismatch',
        size: 10,
        origin: 'baseline',
        note: 'legacy baseline',
        fileCount: 1,
        files: []
      },
      'sp.trash': ['legacy'],
      'nonSp.settings': { keep: true }
    }
    fs.writeFileSync(oldStoragePath, JSON.stringify(oldStorage), 'utf8')
    fs.writeFileSync(newStoragePath, JSON.stringify({ 'sp.trash': ['new-current'] }), 'utf8')

    const baseArgs = [
      '--old-storage', oldStoragePath,
      '--new-storage', newStoragePath,
      '--old-global', oldGlobal,
      '--new-global', newGlobal,
      '--backup-dir', backupDir
    ]

    // Dry-run only reports plans and writes nothing.
    const dry = runScript(['--dry-run', ...baseArgs])
    assert.equal(dry.status, 0, dry.stderr)
    const dryReport = JSON.parse(dry.stdout) as {
      dryRun: boolean
      storage: { copiedKeys: string[]; skippedConflictKeys: string[] }
      globalSkills: { copied: string[] }
      validation: { skillId: string; latestHashMatches: boolean | null }[]
      backups: string[]
    }
    assert.equal(dryReport.dryRun, true)
    assert.deepEqual(dryReport.storage.copiedKeys.sort(), [
      'sp.trash',
      'sp.version.' + encodedOld + '.v1',
      'sp.version.' + encodedMismatch + '.v1',
      'sp.versionIndex.' + encodedMismatch,
      'sp.versionIndex.' + encodedOld
    ].sort().filter((key) => key !== 'sp.trash'))
    assert.deepEqual(dryReport.storage.skippedConflictKeys, ['sp.trash'])
    assert.deepEqual(dryReport.globalSkills.copied.sort(), ['mismatch-skill', 'old-skill'])
    assert.equal(dryReport.backups.length, 0)
    assert.equal(fs.readFileSync(newStoragePath, 'utf8').includes('new-current'), true)
    assert.equal(fs.existsSync(newGlobal), false)
    assert.equal(
      dryReport.validation.find((item) => item.skillId === 'global/old-skill')?.latestHashMatches,
      true
    )
    assert.equal(
      dryReport.validation.find((item) => item.skillId === 'global/mismatch-skill')?.latestHashMatches,
      false
    )

    // Real run: backups old/new storage, copies non-conflicting sp.* keys and skills safely.
    const first = runScript(baseArgs)
    assert.equal(first.status, 0, first.stderr)
    const report = JSON.parse(first.stdout) as {
      storage: { copiedKeys: string[]; skippedConflictKeys: string[]; backupFiles: string[] }
      globalSkills: { copied: string[]; copiedFiles: number }
      validation: { skillId: string; latestHashMatches: boolean | null; versionCount: number }[]
      warnings: string[]
    }
    assert.deepEqual(report.storage.skippedConflictKeys, ['sp.trash'])
    assert.ok(report.storage.copiedKeys.includes('sp.versionIndex.' + encodedOld))
    assert.ok(!report.storage.copiedKeys.includes('nonSp.settings'))
    assert.equal(report.storage.backupFiles.length, 2)
    for (const backup of report.storage.backupFiles) assert.equal(fs.existsSync(backup), true)
    const copied = JSON.parse(fs.readFileSync(newStoragePath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(copied['sp.trash'], ['new-current'])
    assert.equal(copied['nonSp.settings'], undefined)
    assert.deepEqual(copied['sp.versionIndex.' + encodedOld], ['v1'])
    assert.deepEqual(report.globalSkills.copied.sort(), ['mismatch-skill', 'old-skill'])
    assert.ok(report.globalSkills.copiedFiles >= 2)
    assert.equal(fs.existsSync(path.join(newGlobal, 'old-skill', 'SKILL.md')), true)
    assert.equal(fs.existsSync(path.join(newGlobal, 'old-skill', '.skill-edit.json')), false)
    assert.equal(
      report.validation.find((item) => item.skillId === 'global/old-skill')?.latestHashMatches,
      true
    )
    assert.equal(
      report.validation.find((item) => item.skillId === 'global/mismatch-skill')?.latestHashMatches,
      false
    )
    assert.ok(report.warnings.some((warning) => warning.includes('mismatch-skill')))

    // Second run is idempotent: no copies, no overwrites, no new backups.
    const second = runScript(baseArgs)
    assert.equal(second.status, 0, second.stderr)
    const secondReport = JSON.parse(second.stdout) as typeof report
    assert.deepEqual(secondReport.storage.copiedKeys, [])
    assert.equal(secondReport.storage.backupFiles.length, 0)
    assert.deepEqual(secondReport.globalSkills.copied, [])
    assert.ok(report.globalSkills.copied.every((name) => report.globalSkills.copied.includes(name)))
    assert.deepEqual(
      JSON.parse(fs.readFileSync(newStoragePath, 'utf8')) as Record<string, unknown>,
      copied
    )

    const help = runScript(['--help'])
    assert.equal(help.status, 0)
    assert.match(help.stdout, /--dry-run/)
  } finally {
    ws.cleanup()
  }
})

test('legacy migration detection reports old storage and old global directory for empty first-run', () => {
  const ws = createTempWorkspace()
  try {
    const oldStorage = path.join(ws.root, 'legacy-storage.json')
    fs.writeFileSync(oldStorage, JSON.stringify({ 'sp.versionIndex.global%2Fold': ['v1'] }), 'utf8')
    const oldGlobal = path.join(ws.root, 'legacy-global')
    const oldSkill = path.join(oldGlobal, 'legacy-skill')
    fs.mkdirSync(oldSkill, { recursive: true })
    fs.writeFileSync(path.join(oldSkill, 'SKILL.md'), '# legacy', 'utf8')
    const newGlobal = path.join(ws.root, 'new-global')
    const config = {
      botsDir: path.join(ws.root, 'bots'),
      globalSkillsDir: newGlobal,
      blobDir: path.join(ws.root, 'blobs')
    }
    const status = detectLegacyMigration(config, {
      force: true,
      currentStorageKeys: [],
      legacyStoragePath: oldStorage,
      legacyGlobalDir: oldGlobal
    })
    assert.equal(status.needsMigration, true)
    assert.deepEqual(status.legacyStorage, { path: oldStorage, keyCount: 1, spKeyCount: 1 })
    assert.equal(status.legacyGlobalDir?.path, oldGlobal)
    assert.equal(status.legacyGlobalDir?.skillCount, 1)
    assert.match(status.scriptHint, /migrate-legacy/)

    // Once the new storage has plugin data and the new global dir has the skill, no hint remains.
    const targetSkill = path.join(newGlobal, 'legacy-skill')
    fs.mkdirSync(targetSkill, { recursive: true })
    fs.writeFileSync(path.join(targetSkill, 'SKILL.md'), '# legacy', 'utf8')
    const migrated = detectLegacyMigration(config, {
      force: true,
      currentStorageKeys: ['sp.versionIndex.global%2Flegacy-skill'],
      legacyStoragePath: oldStorage,
      legacyGlobalDir: oldGlobal
    })
    assert.equal(migrated.needsMigration, false)
    assert.equal(migrated.legacyStorage, undefined)
    assert.equal(migrated.legacyGlobalDir, undefined)
  } finally {
    ws.cleanup()
  }
})