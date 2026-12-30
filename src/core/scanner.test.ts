import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { createTempWorkspace } from '../test-fixtures'
import {
  defaultRoots,
  disabledRootFor,
  listBots,
  makeSkillId,
  parseSkillId,
  samePath,
  createScanCache,
  scanSkills
} from './scanner'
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


test('session marker (.skill-edit.json) is read for active/disabled/legacy skills and never enters snapshots', () => {
  const ws = createTempWorkspace()
  try {
    const dir = ws.addSkill({ scope: 'global' }, 'editing', { name: 'editing' })
    ws.writeFile(dir, 'scripts/run.sh', 'echo v1\n')
    const before = scanSkills(ws).skills.find((skill) => skill.id === 'global/editing')!
    assert.equal(before.sessionMarker.present, false)
    const treeHashWithoutMarker = before.treeHash

    // Valid marker JSON: read author/note, excluded from resources/files/tree hash.
    ws.writeFile(dir, '.skill-edit.json', JSON.stringify({ author: 'bot', note: '重写脚本' }))
    const opened = scanSkills(ws).skills.find((skill) => skill.id === 'global/editing')!
    assert.equal(opened.sessionMarker.present, true)
    assert.equal(opened.sessionMarker.author, 'bot')
    assert.equal(opened.sessionMarker.note, '重写脚本')
    assert.equal(opened.treeHash, treeHashWithoutMarker)
    assert.deepEqual(
      opened.resources.map((resource) => resource.path),
      ['scripts/run.sh']
    )
    assert.equal(opened.files.some((file) => file.path.includes('.skill-edit.json')), false)
    assert.equal(Object.values(opened.contents).some((blob) => blob.data.includes('重写脚本')), false)

    // Broken or empty marker still opens the session with default (undefined) fields.
    ws.writeFile(dir, '.skill-edit.json', '{not json')
    const broken = scanSkills(ws).skills.find((skill) => skill.id === 'global/editing')!
    assert.equal(broken.sessionMarker.present, true)
    assert.equal(broken.sessionMarker.author, undefined)
    assert.equal(broken.sessionMarker.note, undefined)
    assert.equal(broken.treeHash, treeHashWithoutMarker)
    ws.writeFile(dir, '.skill-edit.json', '')
    const empty = scanSkills(ws).skills.find((skill) => skill.id === 'global/editing')!
    assert.equal(empty.sessionMarker.present, true)
    assert.equal(empty.treeHash, treeHashWithoutMarker)

    // Marker also applies to skills in the disabled root and legacy SKILL.md.disabled skills.
    const parked = ws.addSkill({ scope: 'global' }, 'parked', { name: 'parked' })
    const disabledRoot = `${ws.globalSkillsDir}-disabled`
    fs.mkdirSync(disabledRoot, { recursive: true })
    fs.renameSync(parked, path.join(disabledRoot, 'parked'))
    ws.writeFile(path.join(disabledRoot, 'parked'), '.skill-edit.json', '{"note":"停用技能改造"}')
    const legacy = ws.addSkill({ scope: 'global' }, 'legacy', { name: 'legacy', disabled: true })
    ws.writeFile(legacy, '.skill-edit.json', '{}')
    const scan = scanSkills(ws)
    assert.equal(scan.skills.find((skill) => skill.id === 'global/parked')?.sessionMarker.note, '停用技能改造')
    assert.equal(scan.skills.find((skill) => skill.id === 'global/legacy')?.sessionMarker.present, true)
    assert.equal(
      scan.skills.find((skill) => skill.id === 'global/parked')?.files.some((file) => file.path.startsWith('.')),
      false
    )
  } finally {
    ws.cleanup()
  }
})

test('defaultRoots uses the shared ~/.orca/skills global directory and sibling skills-disabled', () => {
  const previousGlobal = process.env.SKILL_PANEL_GLOBAL_SKILLS_DIR
  const previousBots = process.env.SKILL_PANEL_BOTS_DIR
  delete process.env.SKILL_PANEL_GLOBAL_SKILLS_DIR
  delete process.env.SKILL_PANEL_BOTS_DIR
  try {
    const roots = defaultRoots()
    assert.equal(roots.globalSkillsDir, path.join(os.homedir(), '.orca', 'skills'))
    assert.equal(disabledRootFor(roots.globalSkillsDir), path.join(os.homedir(), '.orca', 'skills-disabled'))
    assert.equal(roots.botsDir, path.join(os.homedir(), '.orca', 'bots'))
  } finally {
    if (previousGlobal !== undefined) process.env.SKILL_PANEL_GLOBAL_SKILLS_DIR = previousGlobal
    if (previousBots !== undefined) process.env.SKILL_PANEL_BOTS_DIR = previousBots
  }
  process.env.SKILL_PANEL_GLOBAL_SKILLS_DIR = 'C:/custom/global-skills'
  try {
    assert.equal(defaultRoots().globalSkillsDir, 'C:/custom/global-skills')
  } finally {
    if (previousGlobal === undefined) delete process.env.SKILL_PANEL_GLOBAL_SKILLS_DIR
    else process.env.SKILL_PANEL_GLOBAL_SKILLS_DIR = previousGlobal
  }
})

test('scanSkills reuses cached large file contents when mtime and size are unchanged', async () => {
  const ws = createTempWorkspace()
  try {
    const dir = ws.addSkill({ scope: 'global' }, 'cached', {
      name: 'cached',
      body: `# cached\n${'a'.repeat(20_000)}\n`
    })
    ws.writeFile(dir, 'scripts/run.sh', `echo one ${'b'.repeat(20_000)}\n`)
    const cache = createScanCache()
    const first = scanSkills(ws, cache)
    assert.equal(first.skills.length, 1)
    assert.ok(cache.misses >= 2)
    assert.equal(cache.hits, 0)

    const hitsAfterFirst = cache.hits
    const missesAfterFirst = cache.misses
    const second = scanSkills(ws, cache)
    assert.equal(second.skills[0].treeHash, first.skills[0].treeHash)
    assert.equal(second.skills[0].content, first.skills[0].content)
    assert.equal(cache.misses, missesAfterFirst)
    assert.equal(cache.hits, hitsAfterFirst + 2)

    // Small files are always re-read, so rapid same-size changes are never served stale.
    await new Promise((resolve) => setTimeout(resolve, 20))
    ws.writeFile(dir, 'scripts/small.sh', 'echo a\n')
    const smallBefore = scanSkills(ws, cache)
    const smallFileBefore = smallBefore.skills[0].files.find((f) => f.path === 'scripts/small.sh')!
    ws.writeFile(dir, 'scripts/small.sh', 'echo b\n')
    const smallAfter = scanSkills(ws, cache)
    const smallFileAfter = smallAfter.skills[0].files.find((f) => f.path === 'scripts/small.sh')!
    assert.notEqual(smallFileAfter.hash, smallFileBefore.hash)
    assert.ok(smallAfter.skills[0].contents[smallFileAfter.hash]?.data.includes('echo b'))

    // Changed large content invalidates only the changed file's cache entry.
    const missesBeforeLargeChange = cache.misses
    ws.writeFile(dir, 'scripts/run.sh', `echo two changed ${'c'.repeat(20_000)}\n`)
    const third = scanSkills(ws, cache)
    // Changed large resource + the small file (always re-read) => 2 misses.
    assert.equal(cache.misses, missesBeforeLargeChange + 2)
    assert.ok(third.skills[0].contents[third.skills[0].files.find((f) => f.path === 'scripts/run.sh')!.hash]?.data.includes('two changed'))
  } finally {
    ws.cleanup()
  }
})
