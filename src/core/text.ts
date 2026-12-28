import { createHash } from 'node:crypto'

export {
  escapeRegExp,
  normalizeNewlines,
  parseSkillFile,
  serializeSkillFile,
  skillNameTokens,
  truncateText,
  type ParsedSkillFile
} from './frontmatter'

export function sha256Text(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

export function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

export function shortHash(hash: string, length = 8): string {
  return hash.slice(0, length)
}
