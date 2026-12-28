import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { createTempWorkspace } from '../test-fixtures'
import { listBots, makeSkillId, parseSkillId, samePath, scanSkills } from './scanner'
import { computeTreeHash } from './tree'

test('scans global skills, bot private skills, disabled skills and resources', async () => {
  const ws = createTempWorkspace()
  try {
    ws.addBot('bot-3', '开发主管')
    ws.addBot('empty-bot', '空 bot')

    const globalDir = ws.addSkill({ scope: 'global' }, 'alpha', {
      name: 'alpha',
      description: '全局技能',
      body: '# alpha\n'
    })
    ws.writeFile(globalDir, 'scripts/run.sh', 'echo hi\n')
    ws.writeFile(globalDir, 'notes/guide.md', '# guide\n')

    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'beta', { name: 'beta', description: '私有技能' })
    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'gamma', {
      name: 'gamma',
      description: '停用的技能',
      disabled: true
    })

    // A directory without SKILL.md is skipped with a warning, not a crash.
    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'not-a-skill')
    fs.rmSync(path.join(ws.botsDir, 'bot-3', 'skills', 'not-a-skill', 'SKILL.md'))

    const scan = scanSkills(ws)
    assert.equal(scan.skills.length, 3)
    assert.deepEqual(
      scan.skills.map((s) => s.id),
      ['global/alpha', 'bot/bot-3/beta', 'bot/bot-3/gamma']
    )

    const alpha = scan.skills[0]
    assert.equal(alpha.name, 'alpha')
    assert.equal(alpha.description, '全局技能')
    assert.equal(alpha.source, 'global')
    assert.equal(alpha.enabled, true)
    assert.equal(alpha.isSymlink, false)
    assert.equal(alpha.resources.length, 2)
    assert.deepEqual(alpha.resources.map((r) => r.path), ['notes/guide.md', 'scripts/run.sh'])
    assert.equal(alpha.hash.length, 64)

    const beta = scan.skills[1]
    assert.equal(beta.source, 'bot')
    assert.equal(beta.botId, 'bot-3')
    assert.equal(beta.botName, '开发主管')
    assert.equal(beta.dirPath, path.join(ws.botsDir, 'bot-3', 'skills', 'beta'))

    const gamma = scan.skills[2]
    assert.equal(gamma.enabled, false)
    assert.match(gamma.filePath, /SKILL\.md\.disabled$/)

    const bots = listBots(ws)
    assert.deepEqual(bots.map((b) => [b.id, b.name]), [
      ['bot-3', '开发主管'],
      ['empty-bot', '空 bot']
    ])
    assert.equal(bots.find((b) => b.id === 'empty-bot')?.hasSkillsDir, false)
    assert.ok(scan.warnings.some((w) => w.includes('not-a-skill') && w.includes('SKILL.md')))
  } finally {
    ws.cleanup()
  }
})

test('detects directory symlinks and skips broken links with a warning', async () => {
  const ws = createTempWorkspace()
  try {
    const globalDir = ws.addSkill({ scope: 'global' }, 'shared', { name: 'shared' })
    const botSkills = ws.addBot('bot-1')
    ws.makeDirLink(path.join(botSkills, 'shared-link'), globalDir)
    ws.makeDirLink(path.join(ws.globalSkillsDir, 'broken-link'), path.join(ws.root, 'missing-target'))

    const scan = scanSkills(ws)
    const linked = scan.skills.find((s) => s.id === 'bot/bot-1/shared-link')
    assert.ok(linked)
    assert.equal(linked.isSymlink, true)
    assert.equal(linked.name, 'shared')
    assert.equal(linked.enabled, true)
    assert.ok(linked.symlinkTarget)

    const original = scan.skills.find((s) => s.id === 'global/shared')
    assert.ok(original)
    assert.ok(samePath(linked.realDirPath, original.realDirPath))
    assert.ok(scan.warnings.some((w) => w.includes('失效的软链接') && w.includes('broken-link')))
    assert.equal(scan.skills.some((s) => s.id === 'global/broken-link'), false)
  } finally {
    ws.cleanup()
  }
})

test('skill ids round-trip and malformed ids are rejected', () => {
  assert.equal(makeSkillId('global', undefined, 'alpha'), 'global/alpha')
  assert.equal(makeSkillId('bot', 'bot-3', 'beta'), 'bot/bot-3/beta')
  assert.deepEqual(parseSkillId('global/alpha'), { source: 'global', dirName: 'alpha' })
  assert.deepEqual(parseSkillId('bot/bot-3/beta'), { source: 'bot', botId: 'bot-3', dirName: 'beta' })
  assert.equal(parseSkillId('bot/bot-3'), null)
  assert.equal(parseSkillId('weird'), null)
})

test('builds a whole-directory manifest with content hashes, encodings and tree hash', () => {
  const ws = createTempWorkspace()
  try {
    const dir = ws.addSkill({ scope: 'global' }, 'tree-demo', { name: 'tree-demo', body: '# tree\n' })
    ws.writeFile(dir, 'scripts/run.sh', '#!/bin/sh\necho v1\n')
    ws.writeFile(dir, 'nested/deep/note.txt', 'deep note\n')
    const binary = new Uint8Array([0, 1, 2, 255, 254])
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'assets', 'logo.bin'), binary)

    const first = scanSkills(ws)
    const skill = first.skills[0]
    assert.deepEqual(
      skill.files.map((file) => file.path),
      ['SKILL.md', 'assets/logo.bin', 'nested/deep/note.txt', 'scripts/run.sh']
    )
    assert.deepEqual(
      skill.resources.map((resource) => resource.path),
      ['assets/logo.bin', 'nested/deep/note.txt', 'scripts/run.sh']
    )
    const binaryEntry = skill.files.find((file) => file.path === 'assets/logo.bin')
    assert.equal(binaryEntry?.encoding, 'base64')
    assert.equal(binaryEntry?.size, binary.length)
    assert.equal(binaryEntry?.hash.length, 64)
    assert.equal(skill.files.find((file) => file.path === 'scripts/run.sh')?.encoding, 'utf8')
    assert.equal(skill.contents[binaryEntry!.hash]?.encoding, 'base64')
    assert.equal(skill.treeHash.length, 64)
    assert.equal(skill.treeHash, computeTreeHash(skill.files))
    const skillFile = skill.files.find((file) => file.path === 'SKILL.md')!
    assert.equal(skillFile.hash, skill.hash)
    assert.equal(skill.contents[skillFile.hash]?.data, skill.content)

    // A resource-only edit changes the tree hash while the SKILL.md hash stays the same.
    ws.writeFile(dir, 'scripts/run.sh', '#!/bin/sh\necho v2\n')
    const second = scanSkills(ws)
    const changed = second.skills[0]
    assert.equal(changed.hash, skill.hash)
    assert.notEqual(changed.treeHash, skill.treeHash)
    assert.match(changed.contents[changed.files.find((f) => f.path === 'scripts/run.sh')!.hash]!.data, /echo v2/)
  } finally {
    ws.cleanup()
  }
})

test('scans sibling skills-disabled directories and legacy SKILL.md.disabled skills', () => {
  const ws = createTempWorkspace()
  try {
    const botSkills = ws.addBot('bot-3', '开发主管')
    ws.addSkill({ scope: 'global' }, 'active-skill', { name: 'active-skill' })
    const parked = ws.addSkill({ scope: 'global' }, 'parked-skill', { name: 'parked-skill' })
    const parkedDisabledRoot = `${ws.globalSkillsDir}-disabled`
    fs.mkdirSync(parkedDisabledRoot, { recursive: true })
    fs.renameSync(parked, path.join(parkedDisabledRoot, 'parked-skill'))
    ws.addSkill({ scope: 'global' }, 'legacy-skill', { name: 'legacy-skill', disabled: true })
    ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'bot-active', { name: 'bot-active' })
    const botParked = ws.addSkill({ scope: 'bot', botId: 'bot-3' }, 'bot-parked', { name: 'bot-parked' })
    const botDisabledRoot = `${botSkills}-disabled`
    fs.mkdirSync(botDisabledRoot, { recursive: true })
    fs.renameSync(botParked, path.join(botDisabledRoot, 'bot-parked'))

    // A duplicate id in the disabled root is skipped (active entry wins) with a warning.
    ws.addSkill({ scope: 'global' }, 'dup', { name: 'dup', body: 'active copy\n' })
    const disabledDup = path.join(parkedDisabledRoot, 'dup')
    fs.mkdirSync(disabledDup, { recursive: true })
    fs.writeFileSync(path.join(disabledDup, 'SKILL.md'), '---\nname: dup\n---\n\ndisabled copy\n', 'utf8')

    const scan = scanSkills(ws)
    const byId = new Map(scan.skills.map((skill) => [skill.id, skill]))

    const active = byId.get('global/active-skill')
    assert.equal(active?.enabled, true)
    assert.equal(active?.disabledLocation, undefined)

    const parkedSkill = byId.get('global/parked-skill')
    assert.ok(parkedSkill)
    assert.equal(parkedSkill.enabled, false)
    assert.equal(parkedSkill.disabledLocation, 'disabled-dir')
    assert.equal(parkedSkill.dirPath, path.join(parkedDisabledRoot, 'parked-skill'))
    assert.match(parkedSkill.filePath, /SKILL\.md$/)
    assert.equal(parkedSkill.files.length, 1)

    const legacy = byId.get('global/legacy-skill')
    assert.equal(legacy?.enabled, false)
    assert.equal(legacy?.disabledLocation, 'legacy-file')
    assert.match(legacy?.filePath ?? '', /SKILL\.md\.disabled$/)

    assert.equal(byId.get('bot/bot-3/bot-parked')?.enabled, false)
    assert.equal(byId.get('bot/bot-3/bot-parked')?.disabledLocation, 'disabled-dir')
    assert.equal(byId.get('bot/bot-3/bot-parked')?.botName, '开发主管')
    assert.equal(byId.get('bot/bot-3/bot-active')?.enabled, true)

    const dup = byId.get('global/dup')
    assert.equal(dup?.enabled, true)
    assert.equal(dup?.dirPath, path.join(ws.globalSkillsDir, 'dup'))
    assert.ok(scan.warnings.some((warning) => warning.includes('跳过重复技能 global/dup')))
  } finally {
    ws.cleanup()
  }
})

test('missing roots return an empty scan without throwing', () => {
  const scan = scanSkills({
    botsDir: 'Z:/definitely-missing-bots-dir',
    globalSkillsDir: 'Z:/definitely-missing-skills-dir'
  })
  assert.deepEqual(scan.skills, [])
  assert.deepEqual(scan.bots, [])
})
