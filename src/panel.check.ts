// `orca plugin check` renders the panel once per scenario, each with the worker on a fresh
// host. Fixtures live in a temp folder and the scenarios point the worker at them through the
// `sp.config` storage key, so check is deterministic and never touches real skill directories.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { defineCheck } from 'orca/testing'
import { byteLength, serializeSkillFile, sha256Text } from './core/text'
import { computeTreeHash } from './core/tree'

const fixtureRoot = path.join(os.tmpdir(), 'orca-skill-panel-check-fixture')

type CheckRoots = { botsDir: string; globalSkillsDir: string; blobDir: string }

function resetFixture(name: string): CheckRoots {
  const root = path.join(fixtureRoot, name)
  fs.rmSync(root, { recursive: true, force: true })
  const botsDir = path.join(root, 'bots')
  const globalSkillsDir = path.join(root, 'global-skills')
  const blobDir = path.join(root, 'blobs')
  fs.mkdirSync(botsDir, { recursive: true })
  fs.mkdirSync(globalSkillsDir, { recursive: true })
  return { botsDir, globalSkillsDir, blobDir }
}

function writeJson(target: string, value: unknown): void {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, JSON.stringify(value, null, 2), 'utf8')
}

function writeSkill(rootDir: string, dirName: string, info: { name: string; description: string; body?: string }): string {
  const dir = path.join(rootDir, dirName)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    serializeSkillFile({ name: info.name, description: info.description, body: info.body }),
    'utf8'
  )
  return dir
}

function writeBots(botsDir: string): void {
  writeJson(path.join(botsDir, 'bot-3', 'bot.json'), { id: 'bot-3', name: '开发主管', agent: 'qoder-cn' })
  writeJson(path.join(botsDir, 'bot-2', 'bot.json'), { id: 'bot-2', name: '调研员', agent: 'codebuddy' })
}

// Scenario 1: a coherent graph with mentions, shared resources, co-location and shared names.
const fresh = resetFixture('fresh')
{
  const sharedContent = serializeSkillFile({
    name: 'thcli-shared',
    description: '公共执行协议',
    body: '# thcli-shared\n\n公共约定。\n'
  })
  const sharedDir = writeSkill(fresh.globalSkillsDir, 'thcli-shared', {
    name: 'thcli-shared',
    description: '公共执行协议',
    body: '# thcli-shared\n\n公共约定。\n'
  })
  fs.mkdirSync(path.join(sharedDir, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(sharedDir, 'scripts', 'common.sh'), '#!/bin/sh\necho shared\n', 'utf8')
  const overviewBody = '# thcli-overview\n\n请先阅读 thcli-shared 里的公共协议。\n'
  const overviewDir = writeSkill(fresh.globalSkillsDir, 'thcli-overview', {
    name: 'thcli-overview',
    description: '总览与导航',
    body: overviewBody
  })
  fs.mkdirSync(path.join(overviewDir, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(overviewDir, 'scripts', 'common.sh'), '#!/bin/sh\necho shared\n', 'utf8')
  writeBots(fresh.botsDir)
  const botSkills = path.join(fresh.botsDir, 'bot-3', 'skills')
  writeSkill(botSkills, 'local-a', {
    name: 'local-a',
    description: '本地技能 A，依赖 local-b',
    body: '# local-a\n\n需要配合 local-b 使用。\n'
  })
  writeSkill(botSkills, 'local-b', { name: 'local-b', description: '本地技能 B', body: '# local-b\n' })
  const botOverview = writeSkill(botSkills, 'thcli-overview', {
    name: 'thcli-overview',
    description: '开发主管的全局技能副本',
    body: overviewBody
  })
  fs.writeFileSync(path.join(botOverview, 'SKILL.md'), `${sharedContent}\n<!-- drift -->\n`, 'utf8')
}

// Scenario 2: a disabled skill, a symlinked skill and an unusable symlink (warning).
const special = resetFixture('special')
{
  writeBots(special.botsDir)
  writeSkill(special.globalSkillsDir, 'disabled-skill', {
    name: 'disabled-skill',
    description: '已停用的技能',
    body: '# disabled-skill\n'
  })
  const disabledDir = path.join(special.globalSkillsDir, 'disabled-skill')
  fs.renameSync(path.join(disabledDir, 'SKILL.md'), path.join(disabledDir, 'SKILL.md.disabled'))
  const realDir = writeSkill(special.globalSkillsDir, 'linked-skill', {
    name: 'linked-skill',
    description: '软链接关联的技能',
    body: '# linked-skill\n'
  })
  const botSkills = path.join(special.botsDir, 'bot-3', 'skills')
  fs.mkdirSync(botSkills, { recursive: true })
  fs.symlinkSync(
    realDir,
    path.join(botSkills, 'linked-skill'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  fs.symlinkSync(
    path.join(special.globalSkillsDir, 'missing-target'),
    path.join(special.globalSkillsDir, 'broken-skill'),
    process.platform === 'win32' ? 'junction' : 'dir'
  )
  // A skill parked in the sibling skills-disabled directory.
  writeSkill(`${special.globalSkillsDir}-disabled`, 'parked-skill', {
    name: 'parked-skill',
    description: '已移动到禁用目录的技能',
    body: '# parked-skill\n'
  })
}

// Scenario 3: an unpublished draft stored in plugin storage (active directory keeps the old text).
const drafted = resetFixture('drafted')
const draftedStorage: Record<string, unknown> = {}
{
  writeBots(drafted.botsDir)
  const activeContent = serializeSkillFile({
    name: 'draft-demo',
    description: '带草稿的技能',
    body: '# draft-demo\n\n当前生效版本的内容。\n'
  })
  const dir = path.join(drafted.globalSkillsDir, 'draft-demo')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'SKILL.md'), activeContent, 'utf8')
  const draftContent = serializeSkillFile({
    name: 'draft-demo',
    description: '带草稿的技能（草稿修订）',
    body: '# draft-demo\n\n这是尚未发布的草稿内容。\n'
  })
  const activeHash = sha256Text(activeContent)
  const activeTreeHash = computeTreeHash([
    { path: 'SKILL.md', hash: activeHash, size: byteLength(activeContent), encoding: 'utf8' }
  ])
  draftedStorage['sp.proposals'] = [
    {
      id: 'p-check-edit',
      createdAt: 1_700_000_500_000,
      note: '草稿示例：补充说明',
      kind: 'edit',
      skillId: 'global/draft-demo',
      baseHash: activeHash,
      baseTreeHash: activeTreeHash,
      content: draftContent
    }
  ]
}

function rootsStorage(current: CheckRoots, extra: Record<string, unknown> = {}) {
  return {
    'sp.config': {
      botsDir: current.botsDir,
      globalSkillsDir: current.globalSkillsDir,
      blobDir: current.blobDir
    },
    ...extra
  }
}

export default defineCheck({
  fresh: { storage: rootsStorage(fresh) },
  disabledAndLinked: { storage: rootsStorage(special) },
  draftPending: { storage: rootsStorage(drafted, draftedStorage) }
})
