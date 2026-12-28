import { createHash } from 'node:crypto'

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

export function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

export function shortHash(hash: string, length = 8): string {
  return hash.slice(0, length)
}

export function truncateText(text: string, max = 100): string {
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

export type ParsedSkillFile = {
  data: Record<string, string>
  body: string
  hasFrontmatter: boolean
}

function unquoteScalar(raw: string): string {
  const value = raw.trim()
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if (first === '"' && last === '"') {
      try {
        return JSON.parse(value) as string
      } catch {
        return value.slice(1, -1)
      }
    }
    if (first === "'" && last === "'") {
      return value.slice(1, -1).replace(/''/g, "'")
    }
  }
  return value
}

/** Parses the small YAML frontmatter subset skills use: flat `key: value` and folded/literal blocks. */
export function parseSkillFile(text: string): ParsedSkillFile {
  const normalized = normalizeNewlines(text)
  const lines = normalized.split('\n')
  if (lines[0]?.trim() !== '---') return { data: {}, body: normalized, hasFrontmatter: false }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (trimmed === '---' || trimmed === '...') {
      end = i
      break
    }
  }
  if (end === -1) return { data: {}, body: normalized, hasFrontmatter: false }

  const data: Record<string, string> = {}
  let i = 1
  while (i < end) {
    const line = lines[i]
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!match) {
      i++
      continue
    }
    const key = match[1]
    const rest = match[2].trim()
    i++
    if (rest === '' || /^[>|][+-]?$/.test(rest)) {
      const block: string[] = []
      while (i < end && (lines[i].startsWith(' ') || lines[i].startsWith('\t') || lines[i].trim() === '')) {
        block.push(lines[i].trim())
        i++
      }
      const literal = rest.startsWith('|')
      data[key] = block
        .join(literal ? '\n' : ' ')
        .replace(/\s+/g, ' ')
        .trim()
    } else {
      data[key] = unquoteScalar(rest)
    }
  }
  return { data, body: lines.slice(end + 1).join('\n'), hasFrontmatter: true }
}

function yamlScalar(value: string): string {
  const single = value.replace(/\r?\n/g, ' ').trim()
  if (single === '') return ''
  if (/[:#]|^\s|\s$|^[-?&*!|>'"%@`]/.test(single)) return JSON.stringify(single)
  return single
}

export function serializeSkillFile(info: { name: string; description?: string; body?: string }): string {
  const lines = ['---', `name: ${yamlScalar(info.name)}`]
  if (info.description !== undefined && info.description !== '') {
    lines.push(`description: ${yamlScalar(info.description)}`)
  }
  lines.push('---', '')
  const body = info.body ?? `# ${info.name}\n\n在此描述技能的用途、步骤与注意事项。\n`
  return `${lines.join('\n')}\n${normalizeNewlines(body)}`
}

/** Tokens a skill's SKILL.md may name it by: the frontmatter name and its directory name. */
export function skillNameTokens(name: string, dirName: string): string[] {
  const seen = new Set<string>()
  const tokens: string[] = []
  for (const raw of [name, dirName]) {
    const token = raw.trim()
    if (token.length < 3) continue
    const key = token.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tokens.push(token)
  }
  return tokens
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
