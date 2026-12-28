import { assert, test } from 'orca/testing'
import { diffLines } from './diff'

test('identical text reports no differences', () => {
  const result = diffLines('a\nb\nc\n', 'a\nb\nc\n')
  assert.equal(result.identical, true)
  assert.equal(result.adds, 0)
  assert.equal(result.dels, 0)
  assert.equal(result.unified, '')
  assert.deepEqual(result.lines, [])
})

test('CRLF and LF compare equal', () => {
  const result = diffLines('a\r\nb\r\n', 'a\nb\n')
  assert.equal(result.identical, true)
})

test('line addition and removal are counted and numbered', () => {
  const result = diffLines('a\nb\nc\n', 'a\nx\nb\nc\n')
  assert.equal(result.identical, false)
  assert.equal(result.adds, 1)
  assert.equal(result.dels, 0)
  const added = result.lines.find((line) => line.type === 'add')
  assert.equal(added?.text, 'x')
  assert.equal(added?.newLine, 2)
  assert.equal(added?.oldLine, null)
  assert.match(result.unified, /\n\+x/)

  const removed = diffLines('a\nb\nc\n', 'a\nc\n')
  assert.equal(removed.dels, 1)
  assert.equal(removed.lines.find((line) => line.type === 'del')?.text, 'b')
  assert.match(removed.unified, /\n-b/)
})

test('modified line is a delete followed by an add in the same hunk', () => {
  const result = diffLines('one\ntwo\nthree\n', 'one\nTWO\nthree\n')
  assert.equal(result.adds, 1)
  assert.equal(result.dels, 1)
  assert.match(result.unified, /@@ -1,3 \+1,3 @@/)
  assert.match(result.unified, /-two/)
  assert.match(result.unified, /\+TWO/)
})

test('distant changes produce separate hunks with 3 lines of context', () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n')
  const afterLines = before.split('\n')
  afterLines[0] = 'changed 1'
  afterLines[19] = 'changed 20'
  const result = diffLines(before, afterLines.join('\n'))
  const hunks = result.unified.split('\n').filter((line) => line.startsWith('@@'))
  assert.equal(hunks.length, 2)
  assert.equal(result.adds, 2)
  assert.equal(result.dels, 2)
})

test('empty old or new text is handled', () => {
  const created = diffLines('', 'a\nb\n')
  assert.equal(created.adds, 2)
  assert.equal(created.dels, 0)
  const emptied = diffLines('a\nb\n', '')
  assert.equal(emptied.dels, 2)
  assert.equal(emptied.adds, 0)
})
