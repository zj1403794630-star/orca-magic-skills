import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { BotInfo, RootConfig, SkillResource, SkillSource } from '../types'
import { byteLength, parseSkillFile, sha256Bytes, sha256Text } from './text'

export const SKILL_FILE = 'SKILL.md'
export const DISABLED_SKILL_FILE = 'SKILL.md.disabled'
const MAX_RESOURCES = 500
const MAX_HASHED_RESOURCE_BYTES = 4 * 1024 * 1024

export type ScannedSkill = {
  id: string
  name: string
  dirName: string
  description: string
  source: SkillSource
  botId?: string
  botName?: string
  dirPath: string
  filePath: string
  realDirPath: string
  isSymlink: boolean
  symlinkTarget?: string
  fileIsSymlink: boolean
  enabled: boolean
  content: string
  hash: string
  size: number
  mtimeMs: number
  resources: SkillResource[]
  frontmatter: Record<string, string>
}

export type ScanResult = {
  skills: ScannedSkill[]
  bots: BotInfo[]
  warnings: string[]
}

export function defaultRoots(): RootConfig {
  const home = os.homedir()
  const envBots = process.env.SKILL_PANEL_BOTS_DIR
  const envGlobal = process.env.SKILL_PANEL_GLOBAL_SKILLS_DIR
  return {
    botsDir: envBots && envBots.trim() !== '' ? envBots : path.join(home, '.orca', 'bots'),
    globalSkillsDir:
      envGlobal && envGlobal.trim() !== '' ? envGlobal : path.join(home, '.qoder-cn', 'skills')
  }
}

/** Accepts an untrusted JSON value as a roots override; returns null unless both paths are usable. */
export function parseRoots(value: unknown): RootConfig | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const botsDir = record.botsDir
  const globalSkillsDir = record.globalSkillsDir
  if (typeof botsDir !== 'string' || botsDir.trim() === '') return null
  if (typeof globalSkillsDir !== 'string' || globalSkillsDir.trim() === '') return null
  return { botsDir: path.resolve(botsDir), globalSkillsDir: path.resolve(globalSkillsDir) }
}

export function makeSkillId(source: SkillSource, botId: string | undefined, dirName: string): string {
  return source === 'global' ? `global/${dirName}` : `bot/${botId}/${dirName}`
}

export function parseSkillId(
  id: string
): { source: SkillSource; botId?: string; dirName: string } | null {
  const parts = id.split('/')
  if (parts[0] === 'global' && parts.length === 2 && parts[1] !== '') {
    return { source: 'global', dirName: parts[1] }
  }
  if (parts[0] === 'bot' && parts.length === 3 && parts[1] !== '' && parts[2] !== '') {
    return { source: 'bot', botId: parts[1], dirName: parts[2] }
  }
  return null
}

export function samePath(a: string, b: string): boolean {
  if (a === b) return true
  return process.platform === 'win32' && a.toLowerCase() === b.toLowerCase()
}

function lstatSafe(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

function statSafe(target: string): fs.Stats | null {
  try {
    return fs.statSync(target)
  } catch {
    return null
  }
}

export function listBots(config: RootConfig): BotInfo[] {
  const bots: BotInfo[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(config.botsDir, { withFileTypes: true })
  } catch {
    return bots
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const botDir = path.join(config.botsDir, entry.name)
    const dirStat = statSafe(botDir)
    if (!dirStat || !dirStat.isDirectory()) continue
    let name = entry.name
    let agent: string | undefined
    try {
      const raw = fs.readFileSync(path.join(botDir, 'bot.json'), 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (typeof parsed.name === 'string' && parsed.name.trim() !== '') name = parsed.name.trim()
      if (typeof parsed.agent === 'string' && parsed.agent.trim() !== '') agent = parsed.agent.trim()
    } catch {
      // No bot.json: the folder name is the display name.
    }
    const skillsDir = path.join(botDir, 'skills')
    const skillsStat = statSafe(skillsDir)
    bots.push({
      id: entry.name,
      name,
      agent,
      skillsDir,
      hasSkillsDir: Boolean(skillsStat && skillsStat.isDirectory())
    })
  }
  bots.sort((a, b) => a.id.localeCompare(b.id))
  return bots
}

function collectResources(rootDir: string, warnings: string[]): SkillResource[] {
  const out: SkillResource[] = []
  const visited = new Set<string>()

  const walk = (absDir: string, relDir: string): void => {
    if (out.length >= MAX_RESOURCES) return
    let real: string
    try {
      real = fs.realpathSync(absDir)
    } catch {
      return
    }
    const realKey = process.platform === 'win32' ? real.toLowerCase() : real
    if (visited.has(realKey)) return
    visited.add(realKey)

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (out.length >= MAX_RESOURCES) break
      if (entry.name.startsWith('.')) continue
      const abs = path.join(absDir, entry.name)
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (relDir === '' && (entry.name === SKILL_FILE || entry.name === DISABLED_SKILL_FILE)) continue
      const stat = statSafe(abs)
      if (!stat) continue
      if (stat.isDirectory()) {
        walk(abs, rel)
      } else if (stat.isFile()) {
        let hash: string
        if (stat.size > MAX_HASHED_RESOURCE_BYTES) {
          hash = `size:${stat.size}`
        } else {
          try {
            hash = sha256Bytes(fs.readFileSync(abs))
          } catch (error) {
            warnings.push(`无法读取资源文件 ${abs}：${error instanceof Error ? error.message : String(error)}`)
            continue
          }
        }
        out.push({ path: rel, size: stat.size, hash })
      }
    }
  }

  walk(rootDir, '')
  out.sort((a, b) => a.path.localeCompare(b.path))
  return out
}

type DirContext = {
  dirName: string
  dirPath: string
  source: SkillSource
  botId?: string
  botName?: string
}

function readSkillDir(ctx: DirContext, warnings: string[]): ScannedSkill | null {
  const { dirName, dirPath, source, botId, botName } = ctx
  const dirStat = lstatSafe(dirPath)
  if (!dirStat) return null
  const isSymlink = dirStat.isSymbolicLink()
  let symlinkTarget: string | undefined
  let realDirPath: string
  if (isSymlink) {
    let rawTarget = ''
    try {
      rawTarget = fs.readlinkSync(dirPath)
    } catch {
      rawTarget = ''
    }
    const resolvedTarget =
      rawTarget !== ''
        ? path.isAbsolute(rawTarget)
          ? rawTarget
          : path.resolve(path.dirname(dirPath), rawTarget)
        : undefined
    const targetStat = resolvedTarget ? statSafe(resolvedTarget) : null
    if (!targetStat || !targetStat.isDirectory()) {
      warnings.push(`跳过失效的软链接 ${dirPath}${rawTarget ? `（指向 ${rawTarget}）` : ''}`)
      return null
    }
    symlinkTarget = resolvedTarget
    try {
      realDirPath = fs.realpathSync(dirPath)
    } catch {
      realDirPath = resolvedTarget ?? dirPath
    }
  } else {
    try {
      realDirPath = fs.realpathSync(dirPath)
    } catch {
      realDirPath = path.resolve(dirPath)
    }
  }

  const activePath = path.join(dirPath, SKILL_FILE)
  const disabledPath = path.join(dirPath, DISABLED_SKILL_FILE)
  let filePath: string
  let enabled: boolean
  if (lstatSafe(activePath)) {
    filePath = activePath
    enabled = true
  } else if (lstatSafe(disabledPath)) {
    filePath = disabledPath
    enabled = false
  } else {
    warnings.push(`跳过 ${dirPath}：目录下没有 ${SKILL_FILE}`)
    return null
  }

  let content: string
  try {
    content = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    warnings.push(`跳过 ${dirPath}：无法读取 ${path.basename(filePath)}（${error instanceof Error ? error.message : String(error)}）`)
    return null
  }

  const fileStat = statSafe(filePath) ?? lstatSafe(filePath)
  const parsed = parseSkillFile(content)
  const name = (parsed.data.name ?? '').trim() || dirName
  const description = (parsed.data.description ?? '').trim()
  const resources = collectResources(dirPath, warnings)

  return {
    id: makeSkillId(source, botId, dirName),
    name,
    dirName,
    description,
    source,
    botId,
    botName,
    dirPath,
    filePath,
    realDirPath,
    isSymlink,
    symlinkTarget,
    fileIsSymlink: lstatSafe(filePath)?.isSymbolicLink() ?? false,
    enabled,
    content,
    hash: sha256Text(content),
    size: byteLength(content),
    mtimeMs: fileStat?.mtimeMs ?? 0,
    resources,
    frontmatter: parsed.data
  }
}

function scanDirRoot(
  rootDir: string,
  source: SkillSource,
  botId: string | undefined,
  botName: string | undefined,
  warnings: string[]
): ScannedSkill[] {
  const skills: ScannedSkill[] = []
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return skills
  }
  const names = entries.map((entry) => entry.name).sort((a, b) => a.localeCompare(b))
  for (const dirName of names) {
    if (dirName.startsWith('.')) continue
    const dirPath = path.join(rootDir, dirName)
    const entryStat = lstatSafe(dirPath)
    if (!entryStat) continue
    if (!entryStat.isSymbolicLink() && !entryStat.isDirectory()) continue
    const skill = readSkillDir({ dirName, dirPath, source, botId, botName }, warnings)
    if (skill) skills.push(skill)
  }
  return skills
}

export function scanSkills(config: RootConfig): ScanResult {
  const warnings: string[] = []
  const bots = listBots(config)
  const skills: ScannedSkill[] = []
  skills.push(...scanDirRoot(config.globalSkillsDir, 'global', undefined, undefined, warnings))
  for (const bot of bots) {
    if (!bot.hasSkillsDir) continue
    skills.push(...scanDirRoot(bot.skillsDir, 'bot', bot.id, bot.name, warnings))
  }
  skills.sort((a, b) => {
    if (a.source !== b.source) return a.source === 'global' ? -1 : 1
    const botA = a.botId ?? ''
    const botB = b.botId ?? ''
    if (botA !== botB) return botA.localeCompare(botB)
    return a.name.localeCompare(b.name) || a.dirName.localeCompare(b.dirName)
  })
  return { skills, bots, warnings }
}
