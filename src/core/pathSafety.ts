// Safe directory/file-name rules shared by skill creation, sharing and imports.
import { SkillPanelError } from './errors'

export const DIR_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export const RESERVED_WINDOWS_NAMES = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  'com1',
  'com2',
  'com3',
  'com4',
  'com5',
  'com6',
  'com7',
  'com8',
  'com9',
  'lpt1',
  'lpt2',
  'lpt3',
  'lpt4',
  'lpt5',
  'lpt6',
  'lpt7',
  'lpt8',
  'lpt9'
])

export function validateDirName(input: string): string {
  const dirName = input.trim()
  if (!DIR_NAME_PATTERN.test(dirName)) {
    throw new SkillPanelError(
      'invalid_params',
      '技能目录名只能包含字母、数字、点、下划线和连字符，以字母或数字开头，最长 64 个字符。'
    )
  }
  if (dirName.endsWith('.')) {
    throw new SkillPanelError('invalid_params', '技能目录名不能以点结尾。')
  }
  const stem = dirName.split('.')[0].toLowerCase()
  if (RESERVED_WINDOWS_NAMES.has(stem)) {
    throw new SkillPanelError('invalid_params', `「${dirName}」是 Windows 保留名称，请换一个目录名。`)
  }
  return dirName
}

function slugSegments(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-._]+|[-._]+$/g, '')
}

/** Normalizes a frontmatter name / source folder to a safe lowercase skill directory name. */
export function normalizeImportDirName(frontmatterName: string, fallback = ''): string {
  let base = slugSegments(frontmatterName)
  if (base === '') base = slugSegments(fallback)
  if (base === '') base = 'imported-skill'
  base = base.replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '')
  if (base.length > 64) {
    base = base.slice(0, 64).replace(/[-._]+$/g, '')
  }
  if (base.length > 0) {
    const stem = base.split('.')[0]
    if (RESERVED_WINDOWS_NAMES.has(stem)) base = `${base.slice(0, 60)}-skill`
  }
  if (!DIR_NAME_PATTERN.test(base)) {
    base = `imported-skill`
  }
  return validateDirName(base)
}

/**
 * True when `path` is a safe skill-relative path with `/` separators: no absolute path,
 * no `..`/`.` segments, no dot-prefixed entries, no Windows-unsafe characters or names.
 */
export function isSafeRelativeSkillPath(path: string): boolean {
  if (path === '' || path.length > 1024) return false
  if (path.includes('\\') || path.includes('\u0000')) return false
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false
  for (const part of path.split('/')) {
    if (part === '' || part === '.' || part === '..' || part.startsWith('.')) return false
    if (/[<>:"|?*\u0000-\u001f]/.test(part)) return false
    if (/[. ]$/.test(part)) return false
    if (part.length > 255) return false
    if (RESERVED_WINDOWS_NAMES.has(part.split('.')[0].toLowerCase())) return false
  }
  return true
}
