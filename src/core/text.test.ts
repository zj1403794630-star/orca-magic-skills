import { assert, test } from 'orca/testing'
import { parseSkillFile, serializeSkillFile, skillNameTokens } from './text'

test('parses frontmatter name and description with colons inside', () => {
  const parsed = parseSkillFile(
    '---\nname: thcli-overview\ndescription: 用 thcli 查询：模型、密钥\n---\n\n# 标题\n正文\n'
  )
  assert.equal(parsed.hasFrontmatter, true)
  assert.equal(parsed.data.name, 'thcli-overview')
  assert.equal(parsed.data.description, '用 thcli 查询：模型、密钥')
  assert.match(parsed.body, /# 标题/)
})

test('parses quoted scalars and folded/literal blocks', () => {
  const parsed = parseSkillFile(
    '---\nname: "quoted: name"\ndescription: >\n  first line\n  second line\nnotes: |\n  keep\n  lines\n---\nbody'
  )
  assert.equal(parsed.data.name, 'quoted: name')
  assert.equal(parsed.data.description, 'first line second line')
  assert.equal(parsed.data.notes, 'keep lines')
})

test('no frontmatter returns the whole text as body', () => {
  const parsed = parseSkillFile('# just markdown\n')
  assert.equal(parsed.hasFrontmatter, false)
  assert.deepEqual(parsed.data, {})
  assert.equal(parsed.body, '# just markdown\n')
})

test('serializes quoted values that need YAML quoting', () => {
  const text = serializeSkillFile({ name: 'demo', description: '用途: 演示 #1' })
  const parsed = parseSkillFile(text)
  assert.equal(parsed.data.name, 'demo')
  assert.equal(parsed.data.description, '用途: 演示 #1')
})

test('skillNameTokens includes name and dirName, drops short tokens', () => {
  assert.deepEqual(skillNameTokens('Alpha', 'alpha-dir'), ['Alpha', 'alpha-dir'])
  assert.deepEqual(skillNameTokens('ab', 'ab'), [])
  assert.deepEqual(skillNameTokens('same', 'same'), ['same'])
})
