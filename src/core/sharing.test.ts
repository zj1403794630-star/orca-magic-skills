import { assert, test } from 'orca/testing'
import { makeSummary } from '../test-fixtures'
import { buildSharingGroups, normalizeSkillName } from './sharing'

test('groups same-named skills across bots and global, reporting drift and symlinks', () => {
  const skills = [
    makeSummary({ id: 'global/thcli-overview', name: 'thcli-overview', hash: 'h-global', realDirPath: '/real/overview' }),
    makeSummary({
      id: 'bot/bot-1/thcli-overview',
      name: 'thcli-overview',
      source: 'bot',
      botId: 'bot-1',
      botName: 'bot1',
      hash: 'h-global',
      isSymlink: true,
      realDirPath: '/real/overview'
    }),
    makeSummary({
      id: 'bot/bot-2/thcli-overview',
      name: 'thcli-overview',
      source: 'bot',
      botId: 'bot-2',
      botName: 'bot2',
      hash: 'h-drifted',
      realDirPath: '/real/bot2-overview'
    }),
    makeSummary({ id: 'global/only-global', name: 'only-global' }),
    makeSummary({ id: 'bot/bot-1/local-same-a', name: 'local-same', source: 'bot', botId: 'bot-1', hash: 'same' }),
    makeSummary({
      id: 'bot/bot-1/local-dup',
      name: 'local-same',
      dirName: 'local-dup',
      source: 'bot',
      botId: 'bot-1',
      hash: 'same'
    })
  ]

  const groups = buildSharingGroups(skills)
  assert.equal(groups.length, 1)
  const group = groups[0]
  assert.equal(group.name, 'thcli-overview')
  assert.equal(group.normalizedName, 'thcli-overview')
  assert.equal(group.status, 'drifted')
  assert.equal(group.hasGlobal, true)
  assert.equal(group.hasSymlink, true)
  assert.equal(group.botCount, 2)
  assert.equal(group.members.length, 3)
  // global member sorts first and shares its real path with the symlinked bot copy
  assert.equal(group.members[0].skillId, 'global/thcli-overview')
  assert.equal(group.members[1].skillId, 'bot/bot-1/thcli-overview')
  assert.equal(group.members[1].samePathAs, 'global/thcli-overview')
  assert.equal(group.members[2].samePathAs, undefined)
})

test('identical groups come after drifted ones and flag consistency', () => {
  const skills = [
    makeSummary({ id: 'bot/b1/one', name: 'one', source: 'bot', botId: 'b1', hash: 'h1' }),
    makeSummary({ id: 'bot/b2/one', name: 'one', source: 'bot', botId: 'b2', hash: 'h2' }),
    makeSummary({ id: 'bot/b1/two', name: 'two', source: 'bot', botId: 'b1', hash: 'h3' }),
    makeSummary({ id: 'bot/b2/two', name: 'two', source: 'bot', botId: 'b2', hash: 'h3' })
  ]
  const groups = buildSharingGroups(skills)
  assert.deepEqual(groups.map((g) => [g.name, g.status]), [
    ['one', 'drifted'],
    ['two', 'identical']
  ])
  assert.equal(groups[1].hasGlobal, false)
  assert.equal(groups[1].hasSymlink, false)
  assert.equal(groups[1].botCount, 2)
})

test('name normalization ignores case and surrounding spaces', () => {
  assert.equal(normalizeSkillName('  MySkill  '), 'myskill')
  const skills = [
    makeSummary({ id: 'bot/b1/x', name: 'MySkill', source: 'bot', botId: 'b1', hash: 'h' }),
    makeSummary({ id: 'bot/b2/y', name: 'myskill ', source: 'bot', botId: 'b2', hash: 'h' })
  ]
  const groups = buildSharingGroups(skills)
  assert.equal(groups.length, 1)
  assert.equal(groups[0].status, 'identical')
})
