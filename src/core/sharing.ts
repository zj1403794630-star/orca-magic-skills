import type { SharingGroup, SharingMember, SkillSummary } from '../types'
import { samePath } from './scanner'

export function normalizeSkillName(name: string): string {
  return name.trim().toLowerCase()
}

function locationOf(skill: { source: 'global' | 'bot'; botId?: string }): string {
  return skill.source === 'global' ? 'global' : `bot:${skill.botId ?? ''}`
}

/**
 * Groups same-named skills installed in more than one place (different bots, or global + bot).
 * `identical` means every member's SKILL.md hash matches; otherwise the group is `drifted`.
 */
export function buildSharingGroups(skills: SkillSummary[]): SharingGroup[] {
  const byName = new Map<string, SkillSummary[]>()
  for (const skill of skills) {
    const key = normalizeSkillName(skill.name) || skill.dirName.toLowerCase()
    const list = byName.get(key) ?? []
    list.push(skill)
    byName.set(key, list)
  }

  const groups: SharingGroup[] = []
  for (const [key, list] of byName) {
    if (list.length < 2) continue
    const locations = new Set(list.map(locationOf))
    if (locations.size < 2) continue

    const members: SharingMember[] = list.map((skill) => ({
      skillId: skill.id,
      name: skill.name,
      source: skill.source,
      botId: skill.botId,
      botName: skill.botName,
      dirPath: skill.dirPath,
      realDirPath: skill.realDirPath,
      isSymlink: skill.isSymlink,
      enabled: skill.enabled,
      hash: skill.hash,
      mtimeMs: skill.mtimeMs,
      provenance: skill.provenance
    }))
    members.sort((a, b) => {
      if (a.source !== b.source) return a.source === 'global' ? -1 : 1
      return (a.botId ?? '').localeCompare(b.botId ?? '') || a.skillId.localeCompare(b.skillId)
    })
    for (let i = 0; i < members.length; i++) {
      for (let j = 0; j < members.length; j++) {
        if (i === j) continue
        if (samePath(members[i].realDirPath, members[j].realDirPath)) {
          members[i].samePathAs = members[j].skillId
          break
        }
      }
    }

    const hashes = new Set(list.map((s) => s.hash))
    const bots = new Set(list.filter((s) => s.source === 'bot').map((s) => s.botId ?? ''))
    groups.push({
      name: list[0].name.trim(),
      normalizedName: key,
      status: hashes.size === 1 ? 'identical' : 'drifted',
      hasGlobal: list.some((s) => s.source === 'global'),
      hasSymlink: list.some((s) => s.isSymlink),
      botCount: bots.size,
      members
    })
  }

  groups.sort((a, b) => {
    if (a.status !== b.status) return a.status === 'drifted' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return groups
}
