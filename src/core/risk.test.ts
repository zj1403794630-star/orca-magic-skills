import { assert, test } from 'orca/testing'
import { analyzeSkillContent, blockingIssues, DESTRUCTIVE_RULES } from './risk'

test('valid SKILL.md content passes with no issues', () => {
  assert.deepEqual(analyzeSkillContent('---\nname: demo\ndescription: 演示技能\n---\n\n# demo\n\n正常说明。\n', { dirName: 'demo' }), [])
})

test('empty content, missing frontmatter and missing name are blocking errors', () => {
  const empty = analyzeSkillContent('   \n')
  assert.deepEqual(empty.map((i) => i.code), ['empty'])
  assert.equal(blockingIssues(empty).length, 1)

  const noFrontmatter = analyzeSkillContent('# demo\n\njust markdown\n')
  assert.ok(blockingIssues(noFrontmatter).some((i) => i.code === 'frontmatter-missing'))

  const unclosed = analyzeSkillContent('---\nname: demo\ndescription: x\n# missing closing fence\n')
  assert.ok(blockingIssues(unclosed).some((i) => i.code === 'frontmatter-missing'))

  const noName = analyzeSkillContent('---\ndescription: 没有名称\n---\n\n正文\n')
  assert.ok(blockingIssues(noName).some((i) => i.code === 'frontmatter-name-missing'))
})

test('warnings cover naming, description, empty body, mismatch and secrets', () => {
  const warnings = analyzeSkillContent('---\nname: Demo_Skill\n---\n', { dirName: 'other-dir' })
  const codes = warnings.map((i) => i.code)
  assert.ok(codes.includes('frontmatter-name-style'))
  assert.ok(codes.includes('frontmatter-description-missing'))
  assert.ok(codes.includes('frontmatter-name-mismatch'))
  assert.ok(codes.includes('body-empty'))
  assert.equal(blockingIssues(warnings).length, 0)

  const secret = analyzeSkillContent(
    '---\nname: demo\ndescription: x\n---\n\nkey: -----BEGIN RSA PRIVATE KEY-----\n',
    { dirName: 'demo' }
  )
  assert.ok(secret.some((i) => i.code === 'possible-secret' && i.level === 'warning'))
})

test('destructive commands are blocking errors', () => {
  const dangerous = [
    'rm -rf /',
    'rm -rf ~',
    'rm -r -f $HOME',
    'rm -rf C:\\',
    'sudo rm -fr /etc',
    'dd if=/dev/zero of=/dev/sda',
    'mkfs.ext4 /dev/sdb1',
    'format C:',
    'del /f /s /q C:\\*',
    'rd /s /q D:\\',
    'Remove-Item -Recurse -Force C:\\',
    ':(){ :|:& };:'
  ]
  for (const snippet of dangerous) {
    const content = `---\nname: demo\ndescription: x\n---\n\n\`\`\`sh\n${snippet}\n\`\`\`\n`
    const issues = analyzeSkillContent(content, { dirName: 'demo' })
    assert.ok(
      blockingIssues(issues).some((issue) => issue.code.startsWith('destructive-')),
      `expected destructive error for: ${snippet}`
    )
  }
})

test('scoped deletes and normal prose are not flagged', () => {
  const safe = [
    'rm -rf ./dist',
    'rm -rf build/tmp',
    'rm -rf ~/projects/demo/tmp',
    'rm -rf /tmp/skill-panel-test',
    'rm -rf $HOME/.cache/demo',
    'chmod -R 755 ./scripts'
  ]
  for (const snippet of safe) {
    const content = `---\nname: demo\ndescription: x\n---\n\n${snippet}\n`
    const issues = analyzeSkillContent(content, { dirName: 'demo' })
    assert.equal(
      blockingIssues(issues).length,
      0,
      `unexpected blocking issue for: ${snippet} -> ${JSON.stringify(issues)}`
    )
  }
  assert.ok(DESTRUCTIVE_RULES.every((rule) => rule.pattern instanceof RegExp))
})
