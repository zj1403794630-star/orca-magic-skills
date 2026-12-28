import type { DiffLine, DiffResult } from '../types'
import { normalizeNewlines } from './text'

const CONTEXT_LINES = 3
const MAX_DIFF_LINES = 4000
/** Above this many DP cells, fall back to prefix/suffix trimming and block replacement. */
const MAX_DP_CELLS = 4_000_000

function splitLines(text: string): string[] {
  const normalized = normalizeNewlines(text)
  if (normalized === '') return []
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

type Op = { type: 'same' | 'add' | 'del'; text: string }

function pushDel(out: Op[], text: string): void {
  out.push({ type: 'del', text })
}

function diffCore(a: string[], b: string[]): Op[] {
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

  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)
  const prefix: Op[] = a.slice(0, start).map((text) => ({ type: 'same', text }))
  const suffix: Op[] = a.slice(endA).map((text) => ({ type: 'same', text }))

  const mid = diffMiddle(midA, midB)
  return [...prefix, ...mid, ...suffix]
}

function diffMiddle(a: string[], b: string[]): Op[] {
  const n = a.length
  const m = b.length
  if (n === 0) return b.map((text) => ({ type: 'add', text }))
  if (m === 0) return a.map((text) => ({ type: 'del', text }))
  if (n * m > MAX_DP_CELLS) {
    const out: Op[] = []
    for (const text of a) pushDel(out, text)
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
      pushDel(out, a[i])
      i++
    } else {
      out.push({ type: 'add', text: b[j] })
      j++
    }
  }
  while (i < n) pushDel(out, a[i++])
  while (j < m) out.push({ type: 'add', text: b[j++] })
  return out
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

  const oldAt: number[] = []
  const newAt: number[] = []
  let oldLine = 1
  let newLine = 1
  for (const op of ops) {
    oldAt.push(oldLine)
    newAt.push(newLine)
    if (op.type === 'same') {
      oldLine++
      newLine++
    } else if (op.type === 'del') oldLine++
    else newLine++
  }

  const out: string[] = []
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end)
    const oldCount = slice.filter((op) => op.type !== 'add').length
    const newCount = slice.filter((op) => op.type !== 'del').length
    out.push(
      `@@ -${oldAt[hunk.start]},${oldCount} +${newAt[hunk.start]},${newCount} @@`
    )
    for (const op of slice) {
      const prefix = op.type === 'add' ? '+' : op.type === 'del' ? '-' : ' '
      out.push(`${prefix}${op.text}`)
    }
  }
  return out.join('\n')
}

/** Line-based diff (LCS) with 3 lines of hunk context. CRLF and LF compare equal. */
export function diffLines(oldText: string, newText: string): DiffResult {
  const a = splitLines(oldText)
  const b = splitLines(newText)
  if (oldText === newText || (a.length === b.length && a.every((line, i) => line === b[i]))) {
    return { identical: true, adds: 0, dels: 0, unified: '', truncated: false, lines: [] }
  }

  const ops = diffCore(a, b)
  let adds = 0
  let dels = 0
  for (const op of ops) {
    if (op.type === 'add') adds++
    else if (op.type === 'del') dels++
  }

  const lines: DiffLine[] = []
  let oldLine = 1
  let newLine = 1
  let truncated = false
  for (const op of ops) {
    if (lines.length >= MAX_DIFF_LINES) {
      truncated = true
      break
    }
    if (op.type === 'same') {
      lines.push({ type: 'same', text: op.text, oldLine, newLine })
      oldLine++
      newLine++
    } else if (op.type === 'del') {
      lines.push({ type: 'del', text: op.text, oldLine, newLine: null })
      oldLine++
    } else {
      lines.push({ type: 'add', text: op.text, oldLine: null, newLine })
      newLine++
    }
  }

  const unified = buildUnified(ops)
  return {
    identical: false,
    adds,
    dels,
    unified: unified.length > 200_000 ? `${unified.slice(0, 200_000)}\n…（差异过长，已截断）` : unified,
    truncated,
    lines
  }
}
