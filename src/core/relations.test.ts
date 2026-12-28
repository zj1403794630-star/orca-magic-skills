import { assert, test } from 'orca/testing'
import type { SkillResource } from '../types'
import {
  buildPairIndex,
  canonicalPair,
  deriveCoLocatedRelations,
  deriveMentionRelations,
  deriveRelations,
  deriveSharedNameRelations,
  deriveSharedResourceRelations,
  neighborsOf,
  pairKey,
  relationSourceNotes,
  relationsBetween,
  RELATION_TYPES,
  type RelationSkillInput
} from './relations'

function skill(
  id: string,
  name: string,
  content = '',
  overrides: Partial<RelationSkillInput> = {}
): RelationSkillInput {
  const dirName = overrides.dirName ?? name
  return {
    id,
    name,
    dirName,
    source: overrides.source ?? 'global',
    botId: overrides.botId,
    botName: overrides.botName,
    content,
    hash: overrides.hash ?? `hash-${id}`,
    realDirPath: overrides.realDirPath ?? `/skills/${id}`,
    resources: overrides.resources ?? []
  }
}

function resource(path: string, hash: string, size = 10): SkillResource {
  return { path, hash, size }
}

test('mentions are whole-token, case-insensitive, line-numbered and never self-referential', () => {
  const a = skill('global/a', 'alpha', '# alpha\nline2\n请先阅读 beta-tool 的说明。\n再参见 Beta-Tool。\n')
  const b = skill('global/b', 'beta-tool', 'alpha does not mention others')
  const c = skill('global/c', 'gamma', 'alpha-extra should not count as a reference\n')

  const mentions = deriveMentionRelations([a, b, c])
  const ab = mentions.find((r) => r.type === 'mention' && r.a === 'global/a' && r.b === 'global/b')
  assert.ok(ab && ab.type === 'mention')
  // a mentions b's name, and b's text mentions "alpha" back: both directions share one pair edge.
  assert.equal(ab.mentions.length, 2)
  const forward = ab.mentions.find((m) => m.from === 'global/a')
  assert.equal(forward?.to, 'global/b')
  assert.deepEqual(forward?.lines.map((l) => l.line), [3, 4])
  const backward = ab.mentions.find((m) => m.from === 'global/b')
  assert.equal(backward?.to, 'global/a')
  assert.deepEqual(backward?.lines.map((l) => l.line), [1])

  // b lists "alpha" -> mention back; c only has "alpha-extra" which is a different token.
  const ac = mentions.find((r) => r.a === 'global/a' && r.b === 'global/c')
  assert.equal(ac, undefined)
  const bc = mentions.filter((r) => r.a === 'global/b' && r.b === 'global/c')
  assert.equal(bc.length, 0)
})

test('same-name siblings do not count mentioning their shared name as a reference', () => {
  const first = skill('bot/bot-1/dup', 'dup-skill', 'dup-skill is installed here')
  const second = skill('bot/bot-2/dup', 'dup-skill', 'see also other-skill', {
    source: 'bot',
    botId: 'bot-2'
  })
  const other = skill('global/other', 'other-skill', '')
  const mentions = deriveMentionRelations([first, second, other])
  assert.equal(mentions.some((r) => r.a === 'bot/bot-1/dup' && r.b === 'bot/bot-2/dup'), false)
  const secondOther = mentions.find((r) => r.a === 'bot/bot-2/dup' && r.b === 'global/other')
  assert.ok(secondOther)
})

test('skill directory name also matches mentions when it differs from the frontmatter name', () => {
  const a = skill('global/alpha', 'alpha', 'run scripts/from-dir-name.md first', {
    dirName: 'from-dir-name'
  })
  const b = skill('global/beta', 'beta', '')
  const _ = a
  const mentions = deriveMentionRelations([a, b])
  assert.equal(mentions.length, 0)

  const c = skill('global/gamma', 'gamma', 'see from-dir-name/README.md', { dirName: 'gamma-dir' })
  const mentions2 = deriveMentionRelations([a, b, c])
  const ca = mentions2.find((r) => r.a === 'global/alpha' && r.b === 'global/gamma')
  assert.ok(ca && ca.type === 'mention')
  assert.equal(ca.mentions[0].token, 'from-dir-name')
})

test('shared resources connect skills with identical non-empty file content', () => {
  const a = skill('global/a', 'a', '', {
    resources: [resource('scripts/common.py', 'h-common', 20), resource('empty.txt', 'h-empty', 0)]
  })
  const b = skill('global/b', 'b', '', {
    resources: [resource('lib/common.py', 'h-common', 20), resource('other.txt', 'h-other', 5)]
  })
  const c = skill('global/c', 'c', '', {
    resources: [resource('scripts/common.py', 'h-common', 20), resource('big.bin', 'size:999999', 999999)]
  })
  const shared = deriveSharedResourceRelations([a, b, c])
  const pairs = shared.map((r) => `${r.a}|${r.b}`)
  assert.deepEqual(pairs, ['global/a|global/b', 'global/a|global/c', 'global/b|global/c'])
  const ab = shared[0]
  assert.ok(ab.type === 'shared-resource')
  assert.deepEqual(ab.matches, [
    { hash: 'h-common', size: 20, aPath: 'scripts/common.py', bPath: 'lib/common.py' }
  ])
  // empty files and unhashed large files never derive edges
  assert.equal(shared.some((r) => r.type === 'shared-resource' && r.matches.some((m) => m.hash === 'h-empty')), false)
  assert.equal(shared.some((r) => r.type === 'shared-resource' && r.matches.some((m) => m.hash.startsWith('size:'))), false)
})

test('co-located relations group private skills of the same bot only', () => {
  const a = skill('bot/bot-1/a', 'a', '', { source: 'bot', botId: 'bot-1', botName: '开发主管' })
  const b = skill('bot/bot-1/b', 'b', '', { source: 'bot', botId: 'bot-1', botName: '开发主管' })
  const c = skill('bot/bot-2/c', 'c', '', { source: 'bot', botId: 'bot-2', botName: '调研员' })
  const g = skill('global/g', 'g', '')
  const co = deriveCoLocatedRelations([a, b, c, g])
  assert.equal(co.length, 1)
  const rel = co[0]
  assert.ok(rel.type === 'co-located')
  assert.equal(rel.a, 'bot/bot-1/a')
  assert.equal(rel.b, 'bot/bot-1/b')
  assert.deepEqual(rel.bots, [{ botId: 'bot-1', botName: '开发主管' }])
})

test('shared-name relations connect same names across bots and global, flagging drift and links', () => {
  const globalFoo = skill('global/foo', 'foo', '', { hash: 'h1', realDirPath: '/real/foo' })
  const bot1Foo = skill('bot/bot-1/foo', 'foo', '', {
    source: 'bot',
    botId: 'bot-1',
    hash: 'h1',
    realDirPath: '/real/foo'
  })
  const bot2Foo = skill('bot/bot-2/foo', 'foo', '', {
    source: 'bot',
    botId: 'bot-2',
    hash: 'h2',
    realDirPath: '/real/bot2-foo'
  })
  const bot1Bar = skill('bot/bot-1/bar', 'bar', '', { source: 'bot', botId: 'bot-1' })
  const bot1BarDup = skill('bot/bot-1/bar-dup', 'bar', '', {
    source: 'bot',
    botId: 'bot-1',
    dirName: 'bar-dup'
  })
  const relations = deriveSharedNameRelations([globalFoo, bot1Foo, bot2Foo, bot1Bar, bot1BarDup])
  const foo = relations.filter((r) => r.type === 'shared-name' && r.name === 'foo')
  assert.equal(foo.length, 3)
  const gb1 = foo.find((r) => r.a === 'bot/bot-1/foo' && r.b === 'global/foo')
  assert.ok(gb1 && gb1.type === 'shared-name')
  assert.equal(gb1.identical, true)
  assert.equal(gb1.symlink, true)
  const gb2 = foo.find((r) => r.a === 'bot/bot-2/foo' && r.b === 'global/foo')
  assert.ok(gb2 && gb2.type === 'shared-name')
  assert.equal(gb2.identical, false)
  assert.equal(gb2.symlink, false)
  // same bot duplicates are not cross-bot sharing edges
  assert.equal(relations.some((r) => r.type === 'shared-name' && r.name === 'bar'), false)
})

test('deriveRelations merges every type and builds neighbor lookups', () => {
  const a = skill('bot/bot-1/a', 'a', 'see b-skill docs', {
    source: 'bot',
    botId: 'bot-1',
    resources: [resource('scripts/x.sh', 'hx')]
  })
  const b = skill('bot/bot-1/b-skill', 'b-skill', 'no refs here', {
    source: 'bot',
    botId: 'bot-1',
    resources: [resource('scripts/x.sh', 'hx')]
  })
  const c = skill('global/a', 'a', '')
  const relations = deriveRelations([a, b, c])
  const ab = relations.filter((r) => r.a === 'bot/bot-1/a' && r.b === 'bot/bot-1/b-skill')
  assert.deepEqual(ab.map((r) => r.type).sort(), ['co-located', 'mention', 'shared-resource'])

  const neighbors = neighborsOf('bot/bot-1/a', relations)
  const bNeighbor = neighbors.find((n) => n.id === 'bot/bot-1/b-skill')
  assert.ok(bNeighbor)
  assert.deepEqual(bNeighbor.types, ['mention', 'shared-resource', 'co-located'])
  const globalNeighbor = neighbors.find((n) => n.id === 'global/a')
  assert.ok(globalNeighbor)
  assert.deepEqual(globalNeighbor.types, ['shared-name'])

  const index = buildPairIndex(relations)
  const pair = relationsBetween(index, 'bot/bot-1/b-skill', 'bot/bot-1/a')
  assert.equal(pair.length, 3)
  assert.equal(pairKey('b', 'a'), pairKey('a', 'b'))
  assert.deepEqual(canonicalPair('b', 'a'), ['a', 'b'])
  assert.equal(RELATION_TYPES.length, 4)
})

test('relation source notes explain each relation type in Chinese', () => {
  const names: Record<string, string> = {
    'bot/bot-1/a': '技能A',
    'bot/bot-1/b': '技能B',
    'global/g': '全局G'
  }
  const nameOf = (id: string) => names[id] ?? id
  const a = skill('bot/bot-1/a', 'a', '请参考 b-skill', {
    source: 'bot',
    botId: 'bot-1',
    botName: '开发主管',
    resources: [resource('scripts/x.sh', 'hx', 12)]
  })
  const b = skill('bot/bot-1/b', 'b-skill', '', {
    source: 'bot',
    botId: 'bot-1',
    botName: '开发主管',
    resources: [resource('scripts/x.sh', 'hx', 12)]
  })
  const g = skill('global/g', 'a', '')
  const relations = deriveRelations([a, b, g])
  const allNotes = relations.flatMap((r) => relationSourceNotes(r, nameOf))
  assert.ok(allNotes.some((n) => n.includes('技能A 的 SKILL.md 提及「b-skill」：第 1 行')))
  assert.ok(allNotes.some((n) => n.includes('scripts/x.sh') && n.includes('内容相同')))
  assert.ok(allNotes.some((n) => n.includes('共同安装在 bot「开发主管」(bot-1)')))
  assert.ok(allNotes.some((n) => n.includes('同名技能「a」') && n.includes('内容不一致')))
})
