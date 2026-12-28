import * as fs from 'node:fs'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { createTempWorkspace } from '../test-fixtures'
import { listBots, makeSkillId, parseSkillId, samePath, scanSkills } from './scanner'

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

test('missing roots return an empty scan without throwing', () => {
  const scan = scanSkills({
    botsDir: 'Z:/definitely-missing-bots-dir',
    globalSkillsDir: 'Z:/definitely-missing-skills-dir'
  })
  assert.deepEqual(scan.skills, [])
  assert.deepEqual(scan.bots, [])
})
