import * as path from 'node:path'
import { assert, test } from 'orca/testing'
import { createTempWorkspace } from '../test-fixtures'
import {
  autoSessionAuthor,
  extractWritePaths,
  isWriteLikeTool,
  resolveWatchedSkill
} from './hookWatcher'

test('hookWatcher identifies write-like tools and extracts file paths', () => {
  assert.equal(isWriteLikeTool('Write'), true)
  assert.equal(isWriteLikeTool('Edit'), true)
  assert.equal(isWriteLikeTool('MultiEdit'), true)
  assert.equal(isWriteLikeTool('write_file'), true)
  assert.equal(isWriteLikeTool('apply_patch'), true)
  assert.equal(isWriteLikeTool('Read'), false)
  assert.equal(isWriteLikeTool('Grep'), false)
  assert.equal(isWriteLikeTool('Bash'), false)
  assert.equal(isWriteLikeTool('run_command'), false)

  assert.deepEqual(
    extractWritePaths('Write', { file_path: '/x/skills/demo/SKILL.md' }),
    ['/x/skills/demo/SKILL.md']
  )
  assert.deepEqual(
    extractWritePaths('MultiEdit', {
      edits: [{ path: '/x/skills/demo/a.sh' }, { path: '/x/skills/demo/b.sh' }]
    }),
    ['/x/skills/demo/a.sh', '/x/skills/demo/b.sh']
  )
  assert.deepEqual(extractWritePaths('Read', { file_path: '/x/skills/demo/SKILL.md' }), [])
  assert.deepEqual(
    extractWritePaths('apply_patch', {
      patch:
        '*** Begin Patch\n*** Update File: /x/skills/demo/SKILL.md\n*** Add File: /x/skills/demo/notes/a.md\n*** Move to: /x/skills/demo/notes/b.md\n*** End Patch\n'
    }),
    ['/x/skills/demo/SKILL.md', '/x/skills/demo/notes/a.md', '/x/skills/demo/notes/b.md']
  )
})

test('hookWatcher maps written paths to bot/global skill directories and authors', () => {
  const ws = createTempWorkspace()
  try {
    ws.addBot('bot-1', '开发主管')
    const botDir = ws.addSkill({ scope: 'bot', botId: 'bot-1' }, 'skill-a', { name: 'skill-a' })
    const globalDir = ws.addSkill({ scope: 'global' }, 'global-a', { name: 'global-a' })
    const config = {
      botsDir: ws.botsDir,
      globalSkillsDir: ws.globalSkillsDir,
      blobDir: path.join(ws.root, 'blobs')
    }

    const botTarget = resolveWatchedSkill(config, path.join(botDir, 'scripts', 'run.sh'))
    assert.ok(botTarget)
    assert.equal(botTarget?.skillId, 'bot/bot-1/skill-a')
    assert.equal(botTarget?.relativePath, 'scripts/run.sh')
    assert.equal(autoSessionAuthor(botTarget!, 'qoder-cn'), '开发主管（bot-1）')

    const globalTarget = resolveWatchedSkill(config, path.join(globalDir, 'SKILL.md'))
    assert.ok(globalTarget)
    assert.equal(globalTarget?.skillId, 'global/global-a')
    assert.equal(autoSessionAuthor(globalTarget!, 'qoder-cn'), 'qoder-cn')

    // The marker itself is never treated as a skill write, nor are paths outside the roots.
    assert.equal(resolveWatchedSkill(config, path.join(botDir, '.skill-edit.json')), null)
    assert.equal(resolveWatchedSkill(config, path.join(ws.root, 'other', 'SKILL.md')), null)
    assert.equal(resolveWatchedSkill(config, 'relative/unmatched/SKILL.md'), null)

    // Relative paths are resolved against known skill roots when the skill directory exists.
    const relativeBot = resolveWatchedSkill(config, path.join('skill-a', 'SKILL.md'))
    assert.equal(relativeBot?.skillId, 'bot/bot-1/skill-a')
    assert.equal(relativeBot?.relativePath, 'SKILL.md')
    const relativeGlobal = resolveWatchedSkill(config, path.join('global-a', 'scripts', 'x.sh'))
    assert.equal(relativeGlobal?.skillId, 'global/global-a')
    assert.equal(relativeGlobal?.relativePath, 'scripts/x.sh')
    const viaSkillsDir = resolveWatchedSkill(
      config,
      path.join('skills', 'skill-a', 'SKILL.md')
    )
    assert.equal(viaSkillsDir?.skillId, 'bot/bot-1/skill-a')
    // Tilde paths expand to the home directory only when they point into a watched root.
    assert.equal(resolveWatchedSkill(config, '~/definitely-not-a-skill/SKILL.md'), null)
  } finally {
    ws.cleanup()
  }
})