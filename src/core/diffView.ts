import type { UnifiedDiffRow } from '../types'

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/

/**
 * Parses the plugin's unified diff text (`@@ -old,count +new,count @@`, `+`, `-`, ` `)
 * into rows with old/new line numbers for rendering.
 */
export function parseUnifiedDiff(unified: string): UnifiedDiffRow[] {
  if (unified === '') return []
  const rawLines = unified.split('\n')
  if (rawLines[rawLines.length - 1] === '') rawLines.pop()
  const rows: UnifiedDiffRow[] = []
  let oldLine = 1
  let newLine = 1
  for (const line of rawLines) {
    const hunk = HUNK_HEADER.exec(line)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[3])
      rows.push({ kind: 'hunk', marker: '', oldLine: null, newLine: null, text: line })
      continue
    }
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', marker: '+', oldLine: null, newLine, text: line.slice(1) })
      newLine++
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', marker: '-', oldLine, newLine: null, text: line.slice(1) })
      oldLine++
    } else if (line.startsWith(' ')) {
      rows.push({ kind: 'context', marker: ' ', oldLine, newLine, text: line.slice(1) })
      oldLine++
      newLine++
    } else {
      rows.push({ kind: 'meta', marker: '', oldLine: null, newLine: null, text: line })
    }
  }
  return rows
}

/** Expands tabs and keeps leading indentation visible in the normal whitespace-collapsing Text renderer. */
export function preserveDiffIndentation(text: string): string {
  const expanded = text.replace(/\t/g, '    ')
  const leading = /^ +/.exec(expanded)
  if (!leading) return expanded
  return `${'\u00a0'.repeat(leading[0].length)}${expanded.slice(leading[0].length)}`
}