// Pre-publish risk checks for SKILL.md content. Pure (no Node imports) so the panel can run
// the same checks live while editing and the worker enforces them on save/publish.
import type { RiskIssue } from '../types'
import { parseSkillFile } from './frontmatter'

type DestructiveRule = { code: string; pattern: RegExp; message: string }

const ROOT_TARGET = String.raw`(?:\/(?:\*|\s|$)|\/(?:etc|usr|bin|sbin|boot|var|home|root|opt|dev|proc|sys)(?:\/)?(?:\*|\s|$)|\*\s*$|~(?:\/)?(?:\*|\s|$)|\$HOME(?:\/)?(?:\*|\s|$)|[A-Za-z]:[\\/]?(?:\*|\s|$))`

export const DESTRUCTIVE_RULES: DestructiveRule[] = [
  {
    code: 'destructive-rm-root',
    pattern: new RegExp(
      String.raw`\brm\s+(?:(?:-[A-Za-z]+\s+)*-[A-Za-z]*(?:rf|fr)[A-Za-z]*\s+|(?:-[A-Za-z]+\s+)*-[A-Za-z]*r[A-Za-z]*\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*f[A-Za-z]*\s+|(?:-[A-Za-z]+\s+)*-[A-Za-z]*f[A-Za-z]*\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*r[A-Za-z]*\s+)(?:--no-preserve-root\s+)?${ROOT_TARGET}`,
      'i'
    ),
    message: '检测到删除根目录/家目录/系统目录的危险命令（rm -rf ...）。'
  },
  {
    code: 'destructive-fork-bomb',
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/,
    message: '检测到 fork 炸弹命令。'
  },
  {
    code: 'destructive-mkfs',
    pattern: /\bmkfs(?:\.[a-z0-9]+)?\b/i,
    message: '检测到格式化文件系统命令（mkfs）。'
  },
  {
    code: 'destructive-format-drive',
    pattern: /\bformat\s+[a-z]:/i,
    message: '检测到格式化磁盘命令（format 盘符）。'
  },
  {
    code: 'destructive-windows-del',
    pattern: /\b(?:del|erase)\s+(?:\/[fsq]\s+)+[a-z]:[\\/]?\*?/i,
    message: '检测到 Windows 批量删除命令（del /s /q 盘符）。'
  },
  {
    code: 'destructive-windows-rd',
    pattern: /\b(?:rd|rmdir)\s+\/s\s+\/q\s+[a-z]:[\\/]?(?:\s|$)/i,
    message: '检测到 Windows 递归删除命令（rd /s /q 盘符）。'
  },
  {
    code: 'destructive-powershell-remove',
    pattern: /\bRemove-Item\b[^\n]*(?:-Recurse\b[^\n]*-Force|-Force\b[^\n]*-Recurse)[^\n]*(?:[A-Za-z]:\\|\$HOME|~|\/\s*$|\s\/\s)/i,
    message: '检测到 PowerShell 递归强删根目录/家目录/盘符的命令。'
  },
  {
    code: 'destructive-dd-device',
    pattern: /\bdd\s+if=\/dev\/(?:zero|urandom|random)\s+of=\/dev\/(?:sd[a-z]|nvme\d+n\d+|disk\d+|hd[a-z])/i,
    message: '检测到覆写磁盘设备的危险命令（dd of=/dev/...）。'
  },
  {
    code: 'destructive-chmod-root',
    pattern: /\bchmod\s+-R\s+777\s+\/(?:\s|$)/i,
    message: '检测到对根目录递归赋予 777 权限的危险命令。'
  }
]

const SECRET_PATTERN = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-[A-Za-z0-9]{20,}\b/

/**
 * Checks a candidate SKILL.md text. `error` blocks saving a draft / publishing; `warning` is
 * shown for confirmation only.
 */
export function analyzeSkillContent(content: string, context?: { dirName?: string }): RiskIssue[] {
  const issues: RiskIssue[] = []
  if (content.trim() === '') {
    issues.push({ level: 'error', code: 'empty', message: 'SKILL.md 内容不能为空。' })
    return issues
  }

  const parsed = parseSkillFile(content)
  if (!parsed.hasFrontmatter) {
    issues.push({
      level: 'error',
      code: 'frontmatter-missing',
      message: '缺少有效的 YAML frontmatter：文件必须以 --- 开头、以 --- 结束，并包含 name 与 description。'
    })
  } else {
    const name = (parsed.data.name ?? '').trim()
    const description = (parsed.data.description ?? '').trim()
    if (name === '') {
      issues.push({ level: 'error', code: 'frontmatter-name-missing', message: 'frontmatter 缺少 name。' })
    } else if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
      issues.push({
        level: 'warning',
        code: 'frontmatter-name-style',
        message: `frontmatter name「${name}」建议只用小写字母、数字和连字符（Orca 技能包分享要求这种格式）。`
      })
    }
    if (description === '') {
      issues.push({
        level: 'warning',
        code: 'frontmatter-description-missing',
        message: 'frontmatter 缺少 description，新会话可能无法判断何时使用该技能。'
      })
    }
    if (context?.dirName && name !== '' && name.toLowerCase() !== context.dirName.toLowerCase()) {
      issues.push({
        level: 'warning',
        code: 'frontmatter-name-mismatch',
        message: `frontmatter name「${name}」与目录名「${context.dirName}」不一致；扫描后以 name 为准，提及关系同时匹配二者。`
      })
    }
    if (parsed.body.trim() === '') {
      issues.push({ level: 'warning', code: 'body-empty', message: 'frontmatter 之后没有正文内容。' })
    }
  }

  for (const rule of DESTRUCTIVE_RULES) {
    if (rule.pattern.test(content)) {
      issues.push({ level: 'error', code: rule.code, message: rule.message })
    }
  }
  if (SECRET_PATTERN.test(content)) {
    issues.push({
      level: 'warning',
      code: 'possible-secret',
      message: '内容中可能包含私钥或 API Key，请确认不要把它写进技能目录。'
    })
  }
  return issues
}

export function blockingIssues(issues: RiskIssue[]): RiskIssue[] {
  return issues.filter((issue) => issue.level === 'error')
}

const RESOURCE_RISK_SCAN_CAP = 200_000

/** Heuristic checks for imported text resources (scripts, references, ...). */
export function analyzeResourceContent(filePath: string, content: string): RiskIssue[] {
  const issues: RiskIssue[] = []
  if (content === '') return issues
  const sample = content.length > RESOURCE_RISK_SCAN_CAP ? content.slice(0, RESOURCE_RISK_SCAN_CAP) : content
  for (const rule of DESTRUCTIVE_RULES) {
    if (rule.pattern.test(sample)) {
      issues.push({
        level: 'error',
        code: `resource-${rule.code}`,
        message: `资源文件 ${filePath}：${rule.message}`
      })
    }
  }
  if (SECRET_PATTERN.test(sample)) {
    issues.push({
      level: 'warning',
      code: 'resource-possible-secret',
      message: `资源文件 ${filePath} 可能包含私钥或 API Key，请确认来源可信。`
    })
  }
  return issues
}
