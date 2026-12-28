import type { MentionLine, Relation, RelationType, SkillResource, SkillSource } from '../types'
import { samePath } from './scanner'
import { normalizeSkillName } from './sharing'
import { escapeRegExp, skillNameTokens, truncateText } from './text'

export type RelationSkillInput = {
  id: string
  name: string
  dirName: string
  source: SkillSource
  botId?: string
  botName?: string
  content: string
  hash: string
  realDirPath: string
  resources: SkillResource[]
}

export const RELATION_TYPES: RelationType[] = [
  'mention',
  'shared-resource',
  'co-located',
  'shared-name'
]

const MAX_MENTION_LINES_PER_ENTRY = 5

export function canonicalPair(x: string, y: string): [string, string] {
  return x <= y ? [x, y] : [y, x]
}

export function pairKey(x: string, y: string): string {
  const [a, b] = canonicalPair(x, y)
  return `${a}\u0000${b}`
}

/**
 * Skill A's SKILL.md names skill B (frontmatter name or directory name) as a whole token.
 * Same-name siblings do not count: mentioning one's own name is not a reference to the other.
 */
export function deriveMentionRelations(skills: RelationSkillInput[]): Relation[] {
  const sorted = [...skills].sort((a, b) => a.id.localeCompare(b.id))
  const prepared = sorted.map((skill) => {
    const tokens = skillNameTokens(skill.name, skill.dirName)
    return {
      skill,
      tokens,
      ownTokens: new Set(tokens.map((token) => token.toLowerCase())),
      lines: skill.content.split(/\r?\n/)
    }
  })

  type MentionEntry = { from: string; to: string; token: string; lines: MentionLine[] }
  const byPair = new Map<string, MentionEntry[]>()

  for (const source of prepared) {
    if (source.lines.length === 0) continue
    for (const target of prepared) {
      if (target.skill.id === source.skill.id) continue
      const tokens = target.tokens.filter((token) => !source.ownTokens.has(token.toLowerCase()))
      if (tokens.length === 0) continue
      const matchers = tokens.map((token) => ({
        token,
        pattern: new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(token)}(?![A-Za-z0-9_-])`, 'i')
      }))
      const matched: MentionLine[] = []
      let matchedToken = ''
      for (let index = 0; index < source.lines.length; index++) {
        if (matched.length >= MAX_MENTION_LINES_PER_ENTRY) break
        const line = source.lines[index]
        if (line.trim() === '') continue
        const hit = matchers.find((m) => m.pattern.test(line))
        if (!hit) continue
        matchedToken = hit.token
        matched.push({ line: index + 1, text: truncateText(line, 120) })
      }
      if (matched.length === 0) continue
      const [a, b] = canonicalPair(source.skill.id, target.skill.id)
      const key = pairKey(a, b)
      const entries = byPair.get(key) ?? []
      entries.push({ from: source.skill.id, to: target.skill.id, token: matchedToken, lines: matched })
      byPair.set(key, entries)
    }
  }

  const relations: Relation[] = []
  for (const [key, rawEntries] of byPair) {
    const [a, b] = key.split('\u0000')
    const merged: MentionEntry[] = []
    for (const entry of rawEntries) {
      const existing = merged.find(
        (m) => m.from === entry.from && m.to === entry.to && m.token === entry.token
      )
      if (!existing) {
        merged.push({ ...entry, lines: [...entry.lines] })
        continue
      }
      for (const line of entry.lines) {
        if (existing.lines.length >= MAX_MENTION_LINES_PER_ENTRY) break
        if (!existing.lines.some((known) => known.line === line.line)) existing.lines.push(line)
      }
    }
    merged.sort((x, y) => x.from.localeCompare(y.from) || x.to.localeCompare(y.to))
    relations.push({ a, b, type: 'mention', mentions: merged })
  }
  relations.sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
  return relations
}

/** Two different skills ship a resource file with identical content (same sha256, non-empty). */
export function deriveSharedResourceRelations(skills: RelationSkillInput[]): Relation[] {
  const byHash = new Map<string, { skillId: string; path: string; size: number }[]>()
  for (const skill of skills) {
    for (const resource of skill.resources) {
      if (resource.size <= 0 || resource.hash.startsWith('size:')) continue
      const list = byHash.get(resource.hash) ?? []
      list.push({ skillId: skill.id, path: resource.path, size: resource.size })
      byHash.set(resource.hash, list)
    }
  }

  type ResourceMatch = { hash: string; size: number; aPath: string; bPath: string }
  const byPair = new Map<string, { a: string; b: string; matches: ResourceMatch[] }>()
  for (const [hash, items] of byHash) {
    const firstPerSkill = new Map<string, { path: string; size: number }>()
    for (const item of items) {
      if (!firstPerSkill.has(item.skillId)) {
        firstPerSkill.set(item.skillId, { path: item.path, size: item.size })
      }
    }
    const ids = [...firstPerSkill.keys()].sort()
    if (ids.length < 2) continue
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = ids[i]
        const b = ids[j]
        const key = pairKey(a, b)
        const entry = byPair.get(key) ?? { a: canonicalPair(a, b)[0], b: canonicalPair(a, b)[1], matches: [] }
        if (!entry.matches.some((m) => m.hash === hash)) {
          const aFile = firstPerSkill.get(a)!
          const bFile = firstPerSkill.get(b)!
          const [first, second] = a < b ? [aFile, bFile] : [bFile, aFile]
          entry.matches.push({ hash, size: first.size, aPath: first.path, bPath: second.path })
        }
        byPair.set(key, entry)
      }
    }
  }
  const relations: Relation[] = [...byPair.values()]
    .map((entry) => ({
      a: entry.a,
      b: entry.b,
      type: 'shared-resource' as const,
      matches: entry.matches.sort((x, y) => x.hash.localeCompare(y.hash))
    }))
  relations.sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
  return relations
}

/** Two private skills installed in the same bot's skills directory. */
export function deriveCoLocatedRelations(skills: RelationSkillInput[]): Relation[] {
  const byBot = new Map<string, { botName?: string; ids: string[] }>()
  for (const skill of skills) {
    if (skill.source !== 'bot' || !skill.botId) continue
    const entry = byBot.get(skill.botId) ?? { botName: skill.botName, ids: [] }
    entry.ids.push(skill.id)
    byBot.set(skill.botId, entry)
  }

  const byPair = new Map<string, { a: string; b: string; bots: { botId: string; botName?: string }[] }>()
  for (const [botId, entry] of byBot) {
    const ids = [...entry.ids].sort()
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const [a, b] = canonicalPair(ids[i], ids[j])
        const key = pairKey(a, b)
        const pair = byPair.get(key) ?? { a, b, bots: [] }
        if (!pair.bots.some((bot) => bot.botId === botId)) {
          pair.bots.push({ botId, botName: entry.botName })
        }
        byPair.set(key, pair)
      }
    }
  }
  const relations: Relation[] = [...byPair.values()].map((pair) => ({
    a: pair.a,
    b: pair.b,
    type: 'co-located' as const,
    bots: pair.bots.sort((x, y) => x.botId.localeCompare(y.botId))
  }))
  relations.sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
  return relations
}

function isCrossLocation(a: RelationSkillInput, b: RelationSkillInput): boolean {
  if (a.source === 'global' && b.source === 'global') return false
  if (a.source === 'bot' && b.source === 'bot' && a.botId === b.botId) return false
  return true
}

/** Same frontmatter name installed in different places (bot↔bot or global↔bot). */
export function deriveSharedNameRelations(skills: RelationSkillInput[]): Relation[] {
  const byName = new Map<string, RelationSkillInput[]>()
  for (const skill of skills) {
    const key = normalizeSkillName(skill.name) || skill.dirName.toLowerCase()
    const list = byName.get(key) ?? []
    list.push(skill)
    byName.set(key, list)
  }

  const relations: Relation[] = []
  for (const group of byName.values()) {
    if (group.length < 2) continue
    const sorted = [...group].sort((x, y) => x.id.localeCompare(y.id))
    for (let i = 0; i < sorted.length; i++) {
      for (let j = i + 1; j < sorted.length; j++) {
        const x = sorted[i]
        const y = sorted[j]
        if (!isCrossLocation(x, y)) continue
        const [a, b] = canonicalPair(x.id, y.id)
        const first = a === x.id ? x : y
        const second = a === x.id ? y : x
        relations.push({
          a,
          b,
          type: 'shared-name',
          name: first.name.trim(),
          identical: first.hash === second.hash,
          symlink: samePath(first.realDirPath, second.realDirPath),
          aHash: first.hash,
          bHash: second.hash
        })
      }
    }
  }
  relations.sort((x, y) => x.a.localeCompare(y.a) || x.b.localeCompare(y.b))
  return relations
}

export function deriveRelations(skills: RelationSkillInput[]): Relation[] {
  const all: Relation[] = [
    ...deriveMentionRelations(skills),
    ...deriveSharedResourceRelations(skills),
    ...deriveCoLocatedRelations(skills),
    ...deriveSharedNameRelations(skills)
  ]
  const typeOrder = new Map(RELATION_TYPES.map((type, index) => [type, index]))
  all.sort(
    (x, y) =>
      x.a.localeCompare(y.a) ||
      x.b.localeCompare(y.b) ||
      (typeOrder.get(x.type) ?? 0) - (typeOrder.get(y.type) ?? 0)
  )
  return all
}

export type PairIndex = Map<string, Relation[]>

export function buildPairIndex(relations: Relation[]): PairIndex {
  const index: PairIndex = new Map()
  for (const relation of relations) {
    const key = pairKey(relation.a, relation.b)
    const list = index.get(key) ?? []
    list.push(relation)
    index.set(key, list)
  }
  return index
}

export function relationsBetween(index: PairIndex, x: string, y: string): Relation[] {
  return index.get(pairKey(x, y)) ?? []
}

export type NeighborInfo = { id: string; types: RelationType[] }

export function neighborsOf(skillId: string, relations: Relation[]): NeighborInfo[] {
  const map = new Map<string, Set<RelationType>>()
  for (const relation of relations) {
    let other: string | null = null
    if (relation.a === skillId) other = relation.b
    else if (relation.b === skillId) other = relation.a
    if (!other) continue
    const set = map.get(other) ?? new Set<RelationType>()
    set.add(relation.type)
    map.set(other, set)
  }
  return [...map.entries()]
    .map(([id, types]) => ({ id, types: RELATION_TYPES.filter((t) => types.has(t)) }))
    .sort((x, y) => x.id.localeCompare(y.id))
}

export { relationSourceNotes } from './relationNotes'
