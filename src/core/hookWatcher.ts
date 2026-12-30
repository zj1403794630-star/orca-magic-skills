// Pure heuristics that turn an Orca agent tool hook event into the skill directory a bot is
// about to write. Hooks are observe-only for most agents (including qoder-cn), so the worker
// uses these helpers to maintain `.skill-edit.json` itself instead of relying on hook results.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { RootConfig } from '../types'
import { disabledRootFor, listBots, makeSkillId } from './scanner'
import { SESSION_MARKER_FILE } from './session'

export type WatchedSkillTarget = {
  skillDir: string
  skillId: string
  source: 'global' | 'bot'
  botId?: string
  botName?: string
  /** Path relative to the skill directory (or the skill directory name itself). */
  relativePath: string
}

const WRITE_VERB_RE =
  /(write|edit|create|delete|remove|patch|replace|append|move|rename|save|mkdir|touch|chmod|symlink|copy|truncate|unlink|destroy)/i
const READ_ONLY_TOOL_RE =
  /^(read|readfile|view|viewfile|list|listdir|glob|grep|search|find|stat|ls|cat|head|tail|open|get|show|describe|todo|todoread|plan|ask|question|bash|shell|terminal|execute|run|command|exec|cmd)(_|-|\b)/i

const PATH_KEY_NAMES = new Set([
  'file',
  'files',
  'filepath',
  'path',
  'paths',
  'filename',
  'targetfile',
  'targetpath',
  'notebookpath',
  'newpath',
  'oldpath',
  'sourcepath',
  'destpath',
  'destination',
  'dest',
  'target',
  'relativepath',
  'directory',
  'dir',
  'source'
])

const MAX_CANDIDATE_CHARS = 32_768
const MAX_PATCH_SCAN_CHARS = 200_000

function normalizeKey(key: string): string {
  return key.replace(/[-_]/g, '').toLowerCase()
}

export function isWriteLikeTool(tool: string): boolean {
  const normalized = tool.trim()
  if (normalized === '') return false
  if (READ_ONLY_TOOL_RE.test(normalized)) return false
  return WRITE_VERB_RE.test(normalized)
}

function stripPathString(value: string): string {
  return value.trim().replace(/^["'`]+|["'`]+$/g, '')
}

function extractPatchPaths(text: string): string[] {
  const out: string[] = []
  const scan = text.length > MAX_PATCH_SCAN_CHARS ? text.slice(0, MAX_PATCH_SCAN_CHARS) : text
  const patterns = [
    /^\s*\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+?)\s*$/gm,
    /^\s*\*\*\*\s+Move to:\s*(.+?)\s*$/gm,
    /^diff --git\s+a\/(\S+)\s+b\/(\S+)\s*$/gm,
    /^(?:---|\+\+\+)\s+(?:[ab]\/)?([^\t\r\n]+?)\s*$/gm
  ]
  for (const pattern of patterns) {
    for (const match of scan.matchAll(pattern)) {
      for (const group of match.slice(1)) {
        if (!group) continue
        const cleaned = stripPathString(group)
        if (cleaned === '' || cleaned === '/dev/null' || cleaned === 'dev/null') continue
        out.push(cleaned)
      }
    }
  }
  return out
}

function collectPathStrings(value: unknown, keyHint: string | null, out: string[], depth: number): void {
  if (depth > 8 || value === null || value === undefined) return
  if (typeof value === 'string') {
    if (keyHint && PATH_KEY_NAMES.has(normalizeKey(keyHint))) {
      const cleaned = stripPathString(value)
      if (cleaned !== '' && cleaned.length <= MAX_CANDIDATE_CHARS) out.push(cleaned)
    }
    return
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 1000)) collectPathStrings(item, keyHint, out, depth + 1)
    return
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      collectPathStrings(child, key, out, depth + 1)
    }
  }
}

/**
 * Extracts candidate filesystem paths from a write-like agent tool call input.
 * Supports structured `file_path`/`path` fields and common unified/apply-patch text formats.
 */
export function extractWritePaths(tool: string, input: unknown): string[] {
  if (!isWriteLikeTool(tool)) return []
  const candidates: string[] = []
  collectPathStrings(input, null, candidates, 0)

  const patchish = /(patch|diff|apply)/i.test(tool)
  const visitStrings = (value: unknown, depth: number): void => {
    if (depth > 8 || value === null || value === undefined) return
    if (typeof value === 'string') {
      if (
        patchish ||
        value.includes('*** Begin Patch') ||
        value.includes('*** Add File:') ||
        value.includes('*** Update File:') ||
        value.includes('*** Delete File:') ||
        value.includes('diff --git ')
      ) {
        candidates.push(...extractPatchPaths(value))
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 1000)) visitStrings(item, depth + 1)
      return
    }
    if (typeof value === 'object') {
      for (const child of Object.values(value as Record<string, unknown>)) {
        visitStrings(child, depth + 1)
      }
    }
  }
  visitStrings(input, 0)

  const seen = new Set<string>()
  const unique: string[] = []
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    unique.push(candidate)
  }
  return unique
}

type RootEntry = {
  root: string
  source: 'global' | 'bot'
  botId?: string
  botName?: string
}

function watchedRoots(config: RootConfig): RootEntry[] {
  const roots: RootEntry[] = [
    { root: config.globalSkillsDir, source: 'global' },
    { root: disabledRootFor(config.globalSkillsDir), source: 'global' }
  ]
  for (const bot of listBots(config)) {
    roots.push({ root: bot.skillsDir, source: 'bot', botId: bot.id, botName: bot.name })
    roots.push({
      root: disabledRootFor(bot.skillsDir),
      source: 'bot',
      botId: bot.id,
      botName: bot.name
    })
  }
  return roots.sort((a, b) => b.root.length - a.root.length)
}

function hasSkillFile(dirPath: string): boolean {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false
  } catch {
    return false
  }
  return (
    fs.existsSync(path.join(dirPath, 'SKILL.md')) ||
    fs.existsSync(path.join(dirPath, 'SKILL.md.disabled'))
  )
}

function expandHome(cleaned: string): string {
  if (cleaned === '~') return os.homedir()
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.join(os.homedir(), cleaned.slice(2))
  }
  return cleaned
}

function resolveAbsoluteWatchedSkill(
  config: RootConfig,
  absolute: string
): WatchedSkillTarget | null {
  for (const entry of watchedRoots(config)) {
    const rel = path.relative(path.resolve(entry.root), absolute)
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) continue
    const parts = rel.split(path.sep).filter((part) => part !== '')
    if (parts.length === 0) continue
    const dirName = parts[0]
    if (dirName.startsWith('.')) continue
    return {
      skillDir: path.join(entry.root, dirName),
      skillId: makeSkillId(entry.source, entry.botId, dirName),
      source: entry.source,
      ...(entry.botId !== undefined ? { botId: entry.botId } : {}),
      ...(entry.botName !== undefined ? { botName: entry.botName } : {}),
      relativePath: parts.slice(1).join('/') || dirName
    }
  }
  return null
}

/**
 * Resolves a relative candidate against the configured skill roots (and their parents, so
 * `skills/<dir>/...` style paths work). Only returns a target whose skill directory actually
 * contains SKILL.md/SKILL.md.disabled; workspace-relative paths outside known roots still need
 * an absolute path (hooks do not receive a workspace root here).
 */
function resolveRelativeWatchedSkill(
  config: RootConfig,
  relative: string
): WatchedSkillTarget | null {
  if (path.isAbsolute(relative)) return null
  const normalized = path.join(relative)
  if (normalized === '.' || normalized === '..' || normalized.startsWith(`..${path.sep}`)) return null
  const entries = watchedRoots(config)
  for (const entry of entries) {
    const direct = resolveAbsoluteWatchedSkill(config, path.resolve(entry.root, normalized))
    if (direct && hasSkillFile(direct.skillDir)) return direct
  }
  for (const entry of entries) {
    const viaParent = resolveAbsoluteWatchedSkill(
      config,
      path.resolve(path.dirname(entry.root), normalized)
    )
    if (viaParent && hasSkillFile(viaParent.skillDir)) return viaParent
  }
  return null
}

/**
 * Maps a written path to the skill directory under global or bot skills roots. Absolute paths
 * (and `~/...` paths) are matched directly; relative paths are matched against known skill roots
 * when the target skill directory exists. Unresolvable relative paths return null.
 */
export function resolveWatchedSkill(
  config: RootConfig,
  candidatePath: string
): WatchedSkillTarget | null {
  const cleaned = stripPathString(candidatePath)
  if (cleaned === '') return null
  const expanded = expandHome(cleaned)
  if (path.basename(expanded) === SESSION_MARKER_FILE) return null
  if (path.isAbsolute(expanded)) {
    return resolveAbsoluteWatchedSkill(config, path.resolve(expanded))
  }
  return resolveRelativeWatchedSkill(config, expanded)
}

export function autoSessionAuthor(target: WatchedSkillTarget, agent: string): string {
  if (target.source === 'bot') {
    const botId = target.botId ?? 'bot'
    const botName = target.botName?.trim() ?? ''
    return botName !== '' && botName !== botId ? `${botName}（${botId}）` : botId
  }
  const agentName = agent.trim()
  return agentName !== '' ? agentName : 'agent'
}