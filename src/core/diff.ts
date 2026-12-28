import type { DiffResult } from '../types'
import { normalizeNewlines } from './text'

const CONTEXT_LINES = 3
const MAX_UNIFIED_CHARS = 200_000
/** Above this many DP cells, fall back to block replacement. */
const MAX_DP_CELLS = 4_000_000

function splitLines(text: string): string[] {
  const normalized = normalizeNewlines(text)
  if (normalized === '') return []
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

type Op = { type: 'same' | 'add' | 'del'; text: string }

function diffMiddle(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((text) => ({ type: 'add', text }))
  if (m === 0) return a.map((text) => ({ type: 'del', text }))
  if (n * m > MAX_DP_CELLS) {
    const out: Op[] = []
    for (const text of a) out.push({ type: 'del', text })
    for (const text of b) out.push({ type: 'add', text })
    return out
  }

  // LCS table over suffixes: table[i][j] = LCS length of a[i..] and b[j..].
  const width = m + 1
  const table = new Int32Array((n + 1) * width)
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) table[i * width + j] = table[(i + 1) * width + j + 1] + 1
      else table[i * width + j] = Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
    }
  }

  const out: Op[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] })
      i++
      j++
    } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
      out.push({ type: 'del', text: a[i] })
      i++
    } else {
      out.push({ type: 'add', text: b[j] })
      j++
    }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] })
  while (j < m) out.push({ type: 'add', text: b[j++] })
  return out
}

function diffOps(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((text) => ({ type: 'add', text }))
  if (m === 0) return a.map((text) => ({ type: 'del', text }))
  let start = 0
  while (start < n && start < m && a[start] === b[start]) start++
  let endA = n
  let endB = m
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }
  const prefix: Op[] = a.slice(0, start).map((text) => ({ type: 'same', text }))
  const suffix: Op[] = a.slice(endA).map((text) => ({ type: 'same', text }))
  return [...prefix, ...diffMiddle(a.slice(start, endA), b.slice(start, endB)), ...suffix]
}

function buildUnified(ops: Op[]): string {
  const changed: number[] = []
  for (let i = 0; i < ops.length; i++) if (ops[i].type !== 'same') changed.push(i)
  if (changed.length === 0) return ''

  // Hunks: merge change ranges that are within 2 * CONTEXT_LINES of each other.
  const hunks: { start: number; end: number }[] = []
  for (const index of changed) {
    const start = Math.max(0, index - CONTEXT_LINES)
    const end = Math.min(ops.length, index + CONTEXT_LINES + 1)
    const last = hunks[hunks.length - 1]
    if (last && start <= last.end) last.end = Math.max(last.end, end)
    else hunks.push({ start, end })
  }

  const out: string[] = []
  let oldLine = 1
  let newLine = 1
  let cursor = 0
  for (const hunk of hunks) {
    while (cursor < hunk.start) {
      if (ops[cursor].type === 'same') {
        oldLine++
        newLine++
      } else if (ops[cursor].type === 'del') oldLine++
      else newLine++
      cursor++
    }
    const slice = ops.slice(hunk.start, hunk.end)
    const oldCount = slice.filter((op) => op.type !== 'add').length
    const newCount = slice.filter((op) => op.type !== 'del').length
    out.push(`@@ -${oldLine},${oldCount} +${newLine},${newCount} @@`)
    for (const op of slice) {
      const prefix = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' '
      out.push(`${prefix}${op.text}`)
      if (op.type === 'same') {
        oldLine++
        newLine++
      } else if (op.type === 'del') oldLine++
      else newLine++
    }
    cursor = hunk.end
  }
  return out.join('\n')
}

/** Line-based diff (LCS) with 3 lines of hunk context. CRLF and LF compare equal. */
export function diffLines(oldText: string, newText: string): DiffResult {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  if (oldText === newText || (a.length === b.length && a.every((line, i) => line === b[i]))) {
    return { identical: true, adds: 0, dels: 0, unified: '', truncated: false }
  }

  const ops = diffOps(a, b)
  let adds = 0
  let dels = 0
  for (const op of ops) {
    if (op.type === 'add') adds++
    else if (op.type === 'del') dels++
  }

  const unified = buildUnified(ops)
  if (unified.length > MAX_UNIFIED_CHARS) {
    return {
      identical: false,
      adds,
      dels,
      unified: `${unified.slice(0, MAX_UNIFIED_CHARS)}\n…（差异过长，已截断）`,
      truncated: true
    }
  }
  return { identical: false, adds, dels, unified, truncated: false }
}
