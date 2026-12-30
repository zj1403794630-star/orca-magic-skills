import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  BlobData,
  BotInfo,
  DisabledLocation,
  RootConfig,
  SkillResource,
  SkillSource,
  TreeFile
} from '../types'
import { encodeBlob } from './blobCodec'
import { parseSkillFile } from './frontmatter'
import { readSessionMarker, type SessionMarkerRead } from './session'
import { byteLength, sha256Bytes, sha256Text } from './text'
import { compareTreePaths, computeTreeHash, normalizeTreeFiles } from './tree'

export const SKILL_FILE = 'SKILL.md'
export const DISABLED_SKILL_FILE = 'SKILL.md.disabled'
const MAX_RESOURCES = 500
/** Small files are always re-read so rapid same-tick same-size edits cannot be served stale. */
const SCAN_CACHE_MIN_BYTES = 16_384

export type ScanFileCacheEntry = {
  kind: 'skill' | 'resource'
  mtimeMs: number
  ctimeMs: number
  /** Byte size of the file content at cache time. */
  size: number
  hash: string
  blob: BlobData
  /** Decoded UTF-8 text for SKILL.md entries. */
  text?: string
}

export type ScanCache = {
  entries: Map<string, ScanFileCacheEntry>
  hits: number
  misses: number
}

export function createScanCache(): ScanCache {
  return { entries: new Map(), hits: 0, misses: 0 }
}

function cacheKeyFor(filePath: string): string {
  const resolved = path.resolve(filePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function cacheEntryMatches(
  entry: ScanFileCacheEntry | undefined,
  stat: fs.Stats | null
): entry is ScanFileCacheEntry {
  return Boolean(
    entry &&
      stat &&
      entry.mtimeMs === stat.mtimeMs &&
      entry.ctimeMs === stat.ctimeMs &&
      entry.size === stat.size
  )
}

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
  /** Set when disabled: moved to the sibling skills-disabled directory, or legacy SKILL.md.disabled. */
  disabledLocation?: DisabledLocation
  content: string
  hash: string
  size: number
  mtimeMs: number
  /** Resource files other than the logical SKILL.md. */
  resources: SkillResource[]
  /** Whole directory manifest: logical SKILL.md plus every resource file. */
  files: TreeFile[]
  treeHash: string
  /** File contents keyed by sha256 hash (SKILL.md and resources). */
  contents: Record<string, BlobData>
  frontmatter: Record<string, string>
  /** Explicit edit session marker (`.skill-edit.json`) in the skill directory; never part of the tree. */
  sessionMarker: SessionMarkerRead
}

export type ScanResult = {
  skills: ScannedSkill[]
  bots: BotInfo[]
  warnings: string[]
}

export function defaultBlobDir(): string {
  const envDir = process.env.SKILL_PANEL_BLOB_DIR
  return envDir && envDir.trim() !== ''
    ? path.resolve(envDir)
    : path.join(os.homedir(), '.orca', 'skill-panel', 'blobs')
}

export function defaultRoots(): RootConfig {
  const home = os.homedir()
  const envBots = process.env.SKILL_PANEL_BOTS_DIR
  const envGlobal = process.env.SKILL_PANEL_GLOBAL_SKILLS_DIR
  return {
    botsDir: envBots && envBots.trim() !== '' ? envBots : path.join(home, '.orca', 'bots'),
    globalSkillsDir:
      envGlobal && envGlobal.trim() !== '' ? envGlobal : path.join(home, '.orca', 'skills'),
    blobDir: defaultBlobDir()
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
  const blobDir =
    typeof record.blobDir === 'string' && record.blobDir.trim() !== ''
      ? path.resolve(record.blobDir)
      : undefined
  return {
    botsDir: path.resolve(botsDir),
    globalSkillsDir: path.resolve(globalSkillsDir),
    ...(blobDir ? { blobDir } : {})
  }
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

/** Disabled skills live in a sibling directory: `<skillsRoot>-disabled` (e.g. skills-disabled). */
export function disabledRootFor(root: string): string {
  const resolved = path.resolve(root)
  return path.join(path.dirname(resolved), `${path.basename(resolved)}-disabled`)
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

type ResourceCollection = {
  resources: SkillResource[]
  contents: Record<string, BlobData>
}

function collectResources(
  dirPath: string,
  warnings: string[],
  cache: ScanCache | null
): ResourceCollection {
  const resources: SkillResource[] = []
  const contents: Record<string, BlobData> = {}
  const visited = new Set<string>()
  let limitWarned = false

  const walk = (absDir: string, relDir: string): void => {
    if (resources.length >= MAX_RESOURCES) return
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
    entries.sort((a, b) => compareTreePaths(a.name, b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (resources.length >= MAX_RESOURCES) {
        if (!limitWarned) {
          limitWarned = true
          warnings.push(`技能 ${dirPath} 的资源文件超过 ${MAX_RESOURCES} 个，其余文件未纳入快照。`)
        }
        return
      }
      const abs = path.join(absDir, entry.name)
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (relDir === '' && (entry.name === SKILL_FILE || entry.name === DISABLED_SKILL_FILE)) continue
      const stat = statSafe(abs)
      if (!stat) continue
      if (stat.isDirectory()) {
        walk(abs, rel)
      } else if (stat.isFile()) {
        const fileKey = cacheKeyFor(abs)
        const cached = cache?.entries.get(fileKey)
        if (
          cached &&
          cached.kind === 'resource' &&
          stat.size >= SCAN_CACHE_MIN_BYTES &&
          cacheEntryMatches(cached, stat)
        ) {
          if (cache) cache.hits++
          contents[cached.hash] = cached.blob
          resources.push({
            path: rel,
            size: cached.size,
            hash: cached.hash,
            encoding: cached.blob.encoding
          })
          continue
        }
        let bytes: Uint8Array
        try {
          bytes = fs.readFileSync(abs)
        } catch (error) {
          warnings.push(
            `无法读取资源文件 ${abs}：${error instanceof Error ? error.message : String(error)}`
          )
          continue
        }
        const hash = sha256Bytes(bytes)
        const blob = encodeBlob(bytes)
        if (cache) {
          cache.misses++
          if (stat.size >= SCAN_CACHE_MIN_BYTES) {
            cache.entries.set(fileKey, {
              kind: 'resource',
              mtimeMs: stat.mtimeMs,
              ctimeMs: stat.ctimeMs,
              size: stat.size,
              hash,
              blob
            })
          }
        }
        contents[hash] = blob
        resources.push({ path: rel, size: bytes.length, hash, encoding: blob.encoding })
      }
    }
  }

  walk(dirPath, '')
  resources.sort((a, b) => compareTreePaths(a.path, b.path))
  return { resources, contents }
}

type DirContext = {
  dirName: string
  dirPath: string
  source: SkillSource
  botId?: string
  botName?: string
  /** `disabled` for entries under `<skillsRoot>-disabled`. */
  location: 'active' | 'disabled'
}

function readSkillDir(ctx: DirContext, warnings: string[], cache: ScanCache | null): ScannedSkill | null {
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
  let disabledLocation: DisabledLocation | undefined
  if (ctx.location === 'disabled') {
    // Everything under the sibling skills-disabled directory is disabled.
    if (lstatSafe(activePath)) filePath = activePath
    else if (lstatSafe(disabledPath)) filePath = disabledPath
    else {
      warnings.push(`跳过 ${dirPath}：目录下没有 ${SKILL_FILE}`)
      return null
    }
    enabled = false
    disabledLocation = 'disabled-dir'
  } else if (lstatSafe(activePath)) {
    filePath = activePath
    enabled = true
  } else if (lstatSafe(disabledPath)) {
    filePath = disabledPath
    enabled = false
    disabledLocation = 'legacy-file'
  } else {
    warnings.push(`跳过 ${dirPath}：目录下没有 ${SKILL_FILE}`)
    return null
  }

  const fileStat = statSafe(filePath) ?? lstatSafe(filePath)
  const skillKey = cacheKeyFor(filePath)
  const cachedSkill = cache?.entries.get(skillKey)
  let content: string
  let hash: string
  let skillBlob: BlobData
  if (
    cachedSkill &&
    cachedSkill.kind === 'skill' &&
    fileStat !== null &&
    fileStat.size >= SCAN_CACHE_MIN_BYTES &&
    cacheEntryMatches(cachedSkill, fileStat) &&
    cachedSkill.text !== undefined
  ) {
    if (cache) cache.hits++
    content = cachedSkill.text
    hash = cachedSkill.hash
    skillBlob = cachedSkill.blob
  } else {
    try {
      content = fs.readFileSync(filePath, 'utf8')
    } catch (error) {
      warnings.push(
        `跳过 ${dirPath}：无法读取 ${path.basename(filePath)}（${error instanceof Error ? error.message : String(error)}）`
      )
      return null
    }
    hash = sha256Text(content)
    skillBlob = { encoding: 'utf8', data: content }
    if (cache && fileStat) {
      cache.misses++
      if (fileStat.size >= SCAN_CACHE_MIN_BYTES) {
        cache.entries.set(skillKey, {
          kind: 'skill',
          mtimeMs: fileStat.mtimeMs,
          ctimeMs: fileStat.ctimeMs,
          size: fileStat.size,
          hash,
          blob: skillBlob,
          text: content
        })
      }
    }
  }

  const parsed = parseSkillFile(content)
  const name = (parsed.data.name ?? '').trim() || dirName
  const description = (parsed.data.description ?? '').trim()
  const collected = collectResources(dirPath, warnings, cache)

  const sessionMarker = readSessionMarker(dirPath)
  const contents: Record<string, BlobData> = { [hash]: skillBlob, ...collected.contents }
  const skillFile: TreeFile = {
    path: SKILL_FILE,
    hash,
    size: byteLength(content),
    encoding: 'utf8'
  }
  const files = normalizeTreeFiles([skillFile, ...collected.resources])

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
    disabledLocation,
    content,
    hash,
    size: byteLength(content),
    mtimeMs: fileStat?.mtimeMs ?? 0,
    resources: collected.resources,
    files,
    treeHash: computeTreeHash(files),
    contents,
    frontmatter: parsed.data,
    sessionMarker
  }
}

function scanDirRoot(
  rootDir: string,
  source: SkillSource,
  botId: string | undefined,
  botName: string | undefined,
  location: 'active' | 'disabled',
  warnings: string[],
  cache: ScanCache | null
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
    const skill = readSkillDir({ dirName, dirPath, source, botId, botName, location }, warnings, cache)
    if (skill) skills.push(skill)
  }
  return skills
}

export function scanSkills(config: RootConfig, cache?: ScanCache): ScanResult {
  const scanCache = cache ?? null
  const warnings: string[] = []
  const bots = listBots(config)
  const skills: ScannedSkill[] = []
  const seen = new Set<string>()

  const addUnique = (found: ScannedSkill[]): void => {
    for (const skill of found) {
      if (seen.has(skill.id)) {
        warnings.push(
          `跳过重复技能 ${skill.id}（${skill.dirPath}）：已有同名技能${skill.disabledLocation === 'disabled-dir' ? '在生效目录中' : ''}。`
        )
        continue
      }
      seen.add(skill.id)
      skills.push(skill)
    }
  }

  addUnique(
    scanDirRoot(config.globalSkillsDir, 'global', undefined, undefined, 'active', warnings, scanCache)
  )
  addUnique(
    scanDirRoot(disabledRootFor(config.globalSkillsDir), 'global', undefined, undefined, 'disabled', warnings, scanCache)
  )
  for (const bot of bots) {
    if (bot.hasSkillsDir) {
      addUnique(scanDirRoot(bot.skillsDir, 'bot', bot.id, bot.name, 'active', warnings, scanCache))
    }
    addUnique(
      scanDirRoot(disabledRootFor(bot.skillsDir), 'bot', bot.id, bot.name, 'disabled', warnings, scanCache)
    )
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
