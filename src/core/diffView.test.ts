import { assert, test } from 'orca/testing'
import { parseUnifiedDiff, preserveDiffIndentation } from './diffView'

test('unified diff parser assigns old/new line numbers and row kinds', () => {
  const rows = parseUnifiedDiff(
    '@@ -10,2 +10,2 @@\n keep\n-old line\n+new line\n@@ -20,1 +20,1 @@\n tail\n'
  )
  assert.deepEqual(
    rows.map((row) => [row.kind, row.marker, row.oldLine, row.newLine, row.text]),
    [
      ['hunk', '', null, null, '@@ -10,2 +10,2 @@'],
      ['context', ' ', 10, 10, 'keep'],
      ['del', '-', 11, null, 'old line'],
      ['add', '+', null, 11, 'new line'],
      ['hunk', '', null, null, '@@ -20,1 +20,1 @@'],
      ['context', ' ', 20, 20, 'tail']
    ]
  )
})

test('empty baseline diff and truncation notes stay readable rows', () => {
  const rows = parseUnifiedDiff('@@ -0,0 +1,2 @@\n+first\n+second\n…（差异过长，已截断）\n')
  assert.deepEqual(
    rows.map((row) => [row.kind, row.marker, row.oldLine, row.newLine, row.text]),
    [
      ['hunk', '', null, null, '@@ -0,0 +1,2 @@'],
      ['add', '+', null, 1, 'first'],
      ['add', '+', null, 2, 'second'],
      ['meta', '', null, null, '…（差异过长，已截断）']
    ]
  )
  assert.deepEqual(parseUnifiedDiff(''), [])
})

test('diff indentation keeps leading spaces visible and expands tabs', () => {
  assert.equal(preserveDiffIndentation('  indented'), '\u00a0\u00a0indented')
  assert.equal(preserveDiffIndentation('\tcode'), '\u00a0\u00a0\u00a0\u00a0code')
  assert.equal(preserveDiffIndentation('no indent'), 'no indent')
})