// Worker tests for the skill import flow over real temporary directories and real .zip files.
// Everything goes through import.inspect -> proposal.create -> proposal.publish / discard.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { assert, mockHost, mountWorker, test, type TestWorker } from 'orca/testing'
import { createTempWorkspace, type TempWorkspace } from './test-fixtures'
import type { VersionSummary } from './types'
import * as worker from './worker'

const RESPONSE_LIMIT = 262_144

function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length
}

const codeOf = (error: unknown) => (error as { code?: string }).code

async function mountOn(ws: TempWorkspace) {
  const host = mockHost({
    storage: {
      'sp.config': {
        botsDir: ws.botsDir,
        globalSkillsDir: ws.globalSkillsDir,
        blobDir: path.join(ws.root, 'blob-store')
      }
    }
  })
  const instance = await mountWorker(worker, { host })
  return { host, instance }
}

async function withWorkspace(run: (ws: TempWorkspace) => Promise<void>): Promise<void> {
  const ws = createTempWorkspace()
  try {
    await run(ws)
  } finally {
    ws.cleanup()
  }
}

async function versionsOf(instance: TestWorker, id: string): Promise<VersionSummary[]> {
  const out: VersionSummary[] = []
  let offset = 0
  for (;;) {
    const page = await instance.request('history.versions', { id, offset, limit: 20 })
    out.push(...page.versions)
    if (!page.hasMore) break
    offset += page.versions.length
  }
  return out
}

function writeSourceSkill(
  dir: string,
  entries: Record<string, string | Uint8Array>
): string {
  for (const [rel, value] of Object.entries(entries)) {
    const full = path.join(dir, ...rel.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    if (typeof value === 'string') fs.writeFileSync(full, value, 'utf8')
    else fs.writeFileSync(full, value)
  }
  return dir
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i]
    for (let bit = 0; bit < 8; bit++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function header(size: number, fill: (view: DataView) => void): Uint8Array {
  const bytes = new Uint8Array(size)
  fill(new DataView(bytes.buffer))
  return bytes
}

type ZipWriteEntry = {
  name: string
  data: string | Uint8Array
  method?: 0 | 8
  /** Unix file mode in external attributes (e.g. 0o120777 for a symlink). */
  mode?: number
  declaredUncompressedSize?: number
}

function buildZip(entries: ZipWriteEntry[]): Uint8Array {
  const encoder = new TextEncoder()
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const data =
      typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const method = entry.method ?? 8
    const compressed = method === 8 ? deflateRawSync(data) : data
    const crc = crc32(data)
    const declared = entry.declaredUncompressedSize ?? data.length
    const flags = 0x0800
    const madeBy = entry.mode !== undefined ? (3 << 8) | 20 : 20
    const externalAttrs = entry.mode !== undefined ? (entry.mode << 16) >>> 0 : 0
    const local = header(30, (view) => {
      view.setUint32(0, 0x04034b50, true)
      view.setUint16(4, 20, true)
      view.setUint16(6, flags, true)
      view.setUint16(8, method, true)
      view.setUint16(10, 0, true)
      view.setUint16(12, 0, true)
      view.setUint32(14, crc, true)
      view.setUint32(18, compressed.length, true)
      view.setUint32(22, declared, true)
      view.setUint16(26, nameBytes.length, true)
      view.setUint16(28, 0, true)
    })
    localParts.push(local, nameBytes, compressed)
    const central = header(46, (view) => {
      view.setUint32(0, 0x02014b50, true)
      view.setUint16(4, madeBy, true)
      view.setUint16(6, 20, true)
      view.setUint16(8, flags, true)
      view.setUint16(10, method, true)
      view.setUint16(12, 0, true)
      view.setUint16(14, 0, true)
      view.setUint32(16, crc, true)
      view.setUint32(20, compressed.length, true)
      view.setUint32(24, declared, true)
      view.setUint16(28, nameBytes.length, true)
      view.setUint16(30, 0, true)
      view.setUint16(32, 0, true)
      view.setUint16(34, 0, true)
      view.setUint16(36, 0, true)
      view.setUint32(38, externalAttrs, true)
      view.setUint32(42, offset, true)
    })
    centralParts.push(central, nameBytes)
    offset += local.length + nameBytes.length + compressed.length
  }
  const centralDir = concatBytes(centralParts)
  const eocd = header(22, (view) => {
    view.setUint32(0, 0x06054b50, true)
    view.setUint16(4, 0, true)
    view.setUint16(6, 0, true)
    view.setUint16(8, entries.length, true)
    view.setUint16(10, entries.length, true)
    view.setUint32(12, centralDir.length, true)
    view.setUint32(16, offset, true)
    view.setUint16(20, 0, true)
  })
  return concatBytes([...localParts, centralDir, eocd])
}

test('import from a local directory: preview, proposal, snapshot publish to a bot, resources + binary, discard', async () => {
  await withWorkspace(async (ws) => {
    const skillsDir = ws.addBot('bot-1', '一号')
    const sourceRoot = path.join(ws.root, 'incoming', 'Fancy Skill')
    const skillContent =
      '---\nname: Fancy Skill: Import!\ndescription: 导入测试技能\n---\n\n# Fancy Skill\n\n正文。\n'
    const runScript = '#!/bin/sh\necho run\n'
    const guide = '# guide\n'
    const binary = new Uint8Array([0, 1, 2, 255, 254, 10, 0, 65])
    const entries: Record<string, string | Uint8Array> = {
      'SKILL.md': skillContent,
      'scripts/run.sh': runScript,
      'references/guide.md': guide,
      'assets/data.bin': binary,
      '.secret': 'hidden',
      '.git/config': '[core]\n'
    }
    for (let i = 0; i < 35; i++) {
      entries[`references/page-${String(i).padStart(2, '0')}.md`] = `page ${i}\n`
    }
    writeSourceSkill(sourceRoot, entries)
    const encoder = new TextEncoder()
    let expectedBytes =
      encoder.encode(skillContent).length +
      encoder.encode(runScript).length +
      encoder.encode(guide).length +
      binary.length
    for (let i = 0; i < 35; i++) expectedBytes += encoder.encode(`page ${i}\n`).length

    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    const inspect = await instance.request('import.inspect', {
      sourceKind: 'dir',
      sourcePath: sourceRoot,
      scope: 'bot',
      botId: 'bot-1',
      fileOffset: 0,
      fileLimit: 10
    })
    assert.ok(jsonBytes(inspect) < RESPONSE_LIMIT)
    assert.equal(inspect.valid, true)
    assert.deepEqual(inspect.errors, [])
    assert.equal(inspect.name, 'Fancy Skill: Import!')
    assert.equal(inspect.description, '导入测试技能')
    assert.equal(inspect.dirName, 'fancy-skill-import')
    assert.equal(inspect.targetPath, path.join(skillsDir, 'fancy-skill-import'))
    assert.equal(inspect.fileCount, 39)
    assert.equal(inspect.resourceCount, 38)
    assert.equal(inspect.binaryCount, 1)
    assert.equal(inspect.totalBytes, expectedBytes)
    assert.equal(inspect.blocking, false)
    assert.equal(inspect.issues.some((issue) => issue.code === 'frontmatter-name-style'), true)
    assert.equal(inspect.files.length, 10)
    assert.equal(inspect.fileTotal, 39)
    assert.equal(inspect.hasMoreFiles, true)
    assert.equal(inspect.conflictReason, undefined)
    assert.match(inspect.contentPreview ?? '', /# Fancy Skill/)

    const inspectAll = await instance.request('import.inspect', {
      sourceKind: 'dir',
      sourcePath: sourceRoot,
      scope: 'bot',
      botId: 'bot-1',
      fileOffset: 0,
      fileLimit: 40
    })
    assert.equal(inspectAll.files.length, 39)
    assert.equal(inspectAll.hasMoreFiles, false)
    const paths = inspectAll.files.map((file) => file.path)
    assert.equal(paths.includes('SKILL.md'), true)
    assert.equal(paths.includes('scripts/run.sh'), true)
    assert.equal(paths.includes('assets/data.bin'), true)
    assert.equal(paths.some((item) => item.startsWith('.') || item.includes('/.')), false)
    assert.equal(inspectAll.files.find((file) => file.path === 'assets/data.bin')?.binary, true)

    const created = await instance.request('proposal.create', {
      kind: 'import',
      sourceKind: 'dir',
      sourcePath: sourceRoot,
      scope: 'bot',
      botId: 'bot-1',
      note: ''
    })
    // Proposal creation never touches the target directory.
    assert.equal(fs.existsSync(path.join(skillsDir, 'fancy-skill-import')), false)
    // The source is snapshotted at proposal time; deleting it must not affect preview or publish.
    fs.rmSync(path.join(ws.root, 'incoming'), { recursive: true, force: true })

    let refreshed = await instance.request('skills.refresh')
    assert.ok(jsonBytes(refreshed) < RESPONSE_LIMIT)
    assert.equal(refreshed.proposals.length, 1)
    const summary = refreshed.proposals[0]
    assert.equal(summary.id, created.id)
    assert.equal(summary.kind, 'import')
    assert.equal(summary.preview.valid, true)
    assert.equal(summary.preview.blocking, false)
    assert.equal(summary.preview.stale, false)
    assert.equal(summary.preview.hasContentPreview, true)
    assert.deepEqual(summary.preview.fileStats, { added: 39, modified: 0, removed: 0 })
    assert.match(summary.preview.title, /导入技能：Fancy Skill: Import!（bot「一号」）/)
    assert.equal(summary.preview.details.some((line) => line.includes(sourceRoot)), true)
    assert.equal(
      summary.preview.details.some((line) => line.includes(path.join(skillsDir, 'fancy-skill-import'))),
      true
    )
    assert.equal('files' in summary, false)

    const preview = await instance.request('proposal.preview', {
      id: created.id,
      fileOffset: 0,
      fileLimit: 10
    })
    assert.ok(jsonBytes(preview) < RESPONSE_LIMIT)
    assert.equal(preview.fileTotal, 39)
    assert.equal(preview.fileChanges.length, 10)
    assert.equal(preview.hasMoreFiles, true)
    assert.equal(preview.fileChanges.every((change) => change.type === 'added'), true)
    assert.equal(preview.skillDiff, null)
    assert.match(preview.contentPreview ?? '', /description: 导入测试技能/)
    const previewRest = await instance.request('proposal.preview', {
      id: created.id,
      fileOffset: 10,
      fileLimit: 40
    })
    assert.equal(previewRest.fileChanges.length, 29)
    assert.equal(previewRest.hasMoreFiles, false)
    const previewPaths = [...preview.fileChanges, ...previewRest.fileChanges].map((c) => c.path)
    assert.equal(previewPaths.includes('assets/data.bin'), true)
    assert.equal(previewPaths.includes('.secret'), false)
    assert.equal(fs.existsSync(path.join(skillsDir, 'fancy-skill-import')), false)

    const published = await instance.request('proposal.publish', { id: created.id, note: '' })
    assert.ok(published.versionId)
    assert.equal(published.kind, 'import')
    const dest = path.join(skillsDir, 'fancy-skill-import')
    assert.equal(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8'), skillContent)
    assert.equal(fs.readFileSync(path.join(dest, 'scripts', 'run.sh'), 'utf8'), runScript)
    assert.equal(fs.readFileSync(path.join(dest, 'references', 'guide.md'), 'utf8'), guide)
    assert.equal(fs.readFileSync(path.join(dest, 'references', 'page-34.md'), 'utf8'), 'page 34\n')
    assert.deepEqual(
      Array.from(new Uint8Array(fs.readFileSync(path.join(dest, 'assets', 'data.bin')))),
      Array.from(binary)
    )
    assert.equal(fs.existsSync(path.join(dest, '.secret')), false)
    assert.equal(fs.existsSync(path.join(dest, '.git')), false)

    refreshed = await instance.request('skills.refresh')
    assert.ok(jsonBytes(refreshed) < RESPONSE_LIMIT)
    assert.deepEqual(refreshed.proposals, [])
    const imported = refreshed.skills.find((skill) => skill.id === 'bot/bot-1/fancy-skill-import')
    assert.ok(imported)
    assert.equal(imported.name, 'Fancy Skill: Import!')
    assert.equal(imported.description, '导入测试技能')
    assert.equal(imported.enabled, true)
    assert.equal(imported.resourceCount, 38)
    assert.equal(imported.versionCount, 1)
    assert.equal(imported.activeVersionNumber, 1)
    assert.equal(imported.changedSinceSnapshot, false)
    assert.equal(imported.pendingProposalCount, 0)
    assert.equal(imported.importSource?.sourceKind, 'dir')
    assert.equal(imported.importSource?.sourcePath, sourceRoot)
    assert.equal(imported.importSource?.fileCount, 39)
    assert.equal(imported.importSource?.description, '导入测试技能')
    assert.equal(imported.importSource?.treeHash, imported.treeHash)
    const importedDetail = await instance.request('skills.detail', {
      id: 'bot/bot-1/fancy-skill-import'
    })
    assert.equal(importedDetail.summary.importSource?.sourceKind, 'dir')

    const versions = await versionsOf(instance, 'bot/bot-1/fancy-skill-import')
    assert.equal(versions.length, 1)
    assert.equal(versions[0].origin, 'import')
    assert.match(versions[0].note, /从本地目录导入/)
    assert.ok(versions[0].note.includes(sourceRoot))
    assert.equal(versions[0].fileCount, 39)
    assert.equal(versions[0].treeHash, imported.treeHash)
    assert.equal(versions[0].hash, imported.hash)

    // ---- discard path ----
    const discardSource = path.join(ws.root, 'discard-source')
    writeSourceSkill(discardSource, {
      'SKILL.md': '---\nname: discard-me\ndescription: 丢弃测试\n---\n\n# discard\n'
    })
    const discardInspect = await instance.request('import.inspect', {
      sourceKind: 'dir',
      sourcePath: discardSource,
      scope: 'global'
    })
    assert.equal(discardInspect.valid, true)
    assert.equal(discardInspect.targetPath, path.join(ws.globalSkillsDir, 'discard-me'))
    const discardCreated = await instance.request('proposal.create', {
      kind: 'import',
      sourceKind: 'dir',
      sourcePath: discardSource,
      scope: 'global'
    })
    refreshed = await instance.request('skills.refresh')
    assert.equal(refreshed.proposals.some((item) => item.id === discardCreated.id), true)
    await instance.request('proposal.discard', { id: discardCreated.id })
    refreshed = await instance.request('skills.refresh')
    assert.deepEqual(refreshed.proposals, [])
    assert.equal(fs.existsSync(path.join(ws.globalSkillsDir, 'discard-me')), false)
    assert.equal(fs.existsSync(path.join(discardSource, 'SKILL.md')), true)
    await instance.deactivate()
  })
})

test('import from a zip archive: nested top folder, deflate, binary, skipped dot/metadata entries', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-1', '一号')
    const skillContent =
      '---\nname: zip-import-demo\ndescription: 来自压缩包的技能\n---\n\n# zip\n\n正文\n'
    const binary = new Uint8Array([0, 255, 10, 0, 42])
    const zipPath = path.join(ws.root, 'incoming', 'zip-import-demo.zip')
    fs.mkdirSync(path.dirname(zipPath), { recursive: true })
    fs.writeFileSync(
      zipPath,
      buildZip([
        { name: 'zip-import-demo/', data: '', method: 0 },
        { name: 'zip-import-demo/SKILL.md', data: skillContent, method: 8 },
        { name: 'zip-import-demo/scripts/tool.sh', data: '#!/bin/sh\necho tool\n', method: 0 },
        { name: 'zip-import-demo/assets/logo.bin', data: binary, method: 8 },
        { name: 'zip-import-demo/.DS_Store', data: 'junk', method: 0 },
        { name: '__MACOSX/zip-import-demo/._SKILL.md', data: 'junk', method: 0 }
      ])
    )
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    const inspect = await instance.request('import.inspect', {
      sourceKind: 'zip',
      sourcePath: zipPath,
      scope: 'global',
      fileLimit: 40
    })
    assert.equal(inspect.valid, true)
    assert.equal(inspect.name, 'zip-import-demo')
    assert.equal(inspect.dirName, 'zip-import-demo')
    assert.equal(inspect.fileCount, 3)
    assert.equal(inspect.resourceCount, 2)
    assert.equal(inspect.binaryCount, 1)
    assert.deepEqual(
      inspect.files.map((file) => file.path),
      ['SKILL.md', 'assets/logo.bin', 'scripts/tool.sh']
    )
    assert.equal(inspect.files.find((file) => file.path === 'assets/logo.bin')?.binary, true)
    assert.equal(inspect.targetPath, path.join(ws.globalSkillsDir, 'zip-import-demo'))

    const created = await instance.request('proposal.create', {
      kind: 'import',
      sourceKind: 'zip',
      sourcePath: zipPath,
      scope: 'global'
    })
    await instance.request('skills.refresh')
    const preview = await instance.request('proposal.preview', {
      id: created.id,
      fileLimit: 40
    })
    assert.equal(preview.fileTotal, 3)
    assert.deepEqual(
      preview.fileChanges.map((change) => [change.path, change.type]),
      [
        ['SKILL.md', 'added'],
        ['assets/logo.bin', 'added'],
        ['scripts/tool.sh', 'added']
      ]
    )
    assert.match(preview.contentPreview ?? '', /description: 来自压缩包的技能/)

    const published = await instance.request('proposal.publish', { id: created.id, note: '' })
    assert.ok(published.versionId)
    const dest = path.join(ws.globalSkillsDir, 'zip-import-demo')
    assert.equal(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8'), skillContent)
    assert.equal(fs.readFileSync(path.join(dest, 'scripts', 'tool.sh'), 'utf8'), '#!/bin/sh\necho tool\n')
    assert.deepEqual(
      Array.from(new Uint8Array(fs.readFileSync(path.join(dest, 'assets', 'logo.bin')))),
      Array.from(binary)
    )
    assert.equal(fs.existsSync(path.join(dest, '.DS_Store')), false)

    const refreshed = await instance.request('skills.refresh')
    const skill = refreshed.skills.find((item) => item.id === 'global/zip-import-demo')
    assert.ok(skill)
    assert.equal(skill.resourceCount, 2)
    assert.equal(skill.versionCount, 1)
    assert.equal(skill.importSource?.sourceKind, 'zip')
    assert.equal(skill.importSource?.sourcePath, zipPath)
    const versions = await versionsOf(instance, 'global/zip-import-demo')
    assert.equal(versions[0].origin, 'import')
    assert.match(versions[0].note, /ZIP 压缩包/)
    await instance.deactivate()
  })
})

test('import rejects existing same-named skills / directories and late conflicts never overwrite', async () => {
  await withWorkspace(async (ws) => {
    const skillsDir = ws.addBot('bot-1', '一号')
    // Same frontmatter name as the imported skill, but under a different directory name.
    const existingDir = ws.addSkill({ scope: 'bot', botId: 'bot-1' }, 'existing-dir', {
      name: 'existing-skill',
      description: '已有技能'
    })
    const before = fs.readFileSync(path.join(existingDir, 'SKILL.md'), 'utf8')
    const sameNameSource = path.join(ws.root, 'src-same-name')
    writeSourceSkill(sameNameSource, {
      'SKILL.md': '---\nname: existing-skill\ndescription: 新来源\n---\n\n# new\n'
    })
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    const inspect = await instance.request('import.inspect', {
      sourceKind: 'dir',
      sourcePath: sameNameSource,
      scope: 'bot',
      botId: 'bot-1'
    })
    assert.equal(inspect.valid, false)
    assert.match(inspect.conflictReason ?? '', /同名技能「existing-skill」/)
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'dir',
        sourcePath: sameNameSource,
        scope: 'bot',
        botId: 'bot-1'
      }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    assert.equal(fs.readFileSync(path.join(existingDir, 'SKILL.md'), 'utf8'), before)

    fs.mkdirSync(path.join(skillsDir, 'dir-taken'), { recursive: true })
    const dirSource = path.join(ws.root, 'src-dir-taken')
    writeSourceSkill(dirSource, {
      'SKILL.md': '---\nname: dir-taken\ndescription: 目录冲突\n---\n\n# x\n'
    })
    const inspectDir = await instance.request('import.inspect', {
      sourceKind: 'dir',
      sourcePath: dirSource,
      scope: 'bot',
      botId: 'bot-1'
    })
    assert.equal(inspectDir.valid, false)
    assert.match(inspectDir.conflictReason ?? '', /已存在同名目录/)
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'dir',
        sourcePath: dirSource,
        scope: 'bot',
        botId: 'bot-1'
      }),
      (error: unknown) => codeOf(error) === 'conflict'
    )

    const lateSource = path.join(ws.root, 'src-late')
    writeSourceSkill(lateSource, {
      'SKILL.md': '---\nname: late-import\ndescription: 晚到冲突\n---\n\n# late\n'
    })
    const created = await instance.request('proposal.create', {
      kind: 'import',
      sourceKind: 'dir',
      sourcePath: lateSource,
      scope: 'bot',
      botId: 'bot-1'
    })
    fs.mkdirSync(path.join(skillsDir, 'late-import'), { recursive: true })
    const refreshed = await instance.request('skills.refresh')
    const summary = refreshed.proposals.find((item) => item.id === created.id)
    assert.equal(summary?.preview.valid, false)
    assert.equal(summary?.preview.stale, true)
    assert.match(summary?.preview.staleReason ?? '', /已存在同名目录/)
    await assert.rejects(
      instance.request('proposal.publish', { id: created.id, note: '' }),
      (error: unknown) => codeOf(error) === 'conflict'
    )
    assert.equal(fs.readdirSync(path.join(skillsDir, 'late-import')).length, 0)
    await instance.request('proposal.discard', { id: created.id })
    const after = await instance.request('skills.refresh')
    assert.deepEqual(after.proposals, [])
    await instance.deactivate()
  })
})

test('import rejects invalid sources, symlink escapes, zip traversal and risk-blocked content', async () => {
  await withWorkspace(async (ws) => {
    ws.addBot('bot-1', '一号')
    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    // Missing source.
    const missing = await instance.request('import.inspect', {
      sourceKind: 'dir',
      sourcePath: path.join(ws.root, 'nope'),
      scope: 'global'
    })
    assert.equal(missing.valid, false)
    assert.equal(missing.errors.length, 1)
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'dir',
        sourcePath: path.join(ws.root, 'nope'),
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Missing SKILL.md.
    const emptyDir = path.join(ws.root, 'no-skill')
    fs.mkdirSync(emptyDir, { recursive: true })
    fs.writeFileSync(path.join(emptyDir, 'readme.txt'), 'hi', 'utf8')
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'dir',
        sourcePath: emptyDir,
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Invalid frontmatter (missing description / name).
    const badFm = path.join(ws.root, 'bad-fm')
    writeSourceSkill(badFm, { 'SKILL.md': '---\nname: bad-fm\n---\n\n# x\n' })
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'dir',
        sourcePath: badFm,
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    const noName = path.join(ws.root, 'no-name')
    writeSourceSkill(noName, { 'SKILL.md': '---\ndescription: x\n---\n\n# x\n' })
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'dir',
        sourcePath: noName,
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Symlink escape (directory junction) out of the source directory.
    const outside = path.join(ws.root, 'outside')
    fs.mkdirSync(outside, { recursive: true })
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8')
    const escaping = path.join(ws.root, 'escaping')
    writeSourceSkill(escaping, {
      'SKILL.md': '---\nname: escaping\ndescription: 逃逸\n---\n\n# x\n'
    })
    ws.makeDirLink(path.join(escaping, 'linked'), outside)
    const escapeInspect = await instance.request('import.inspect', {
      sourceKind: 'dir',
      sourcePath: escaping,
      scope: 'global'
    })
    assert.equal(escapeInspect.valid, false)
    assert.match(escapeInspect.errors[0] ?? '', /符号链接/)
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'dir',
        sourcePath: escaping,
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // ZIP path traversal.
    const traversalZip = path.join(ws.root, 'traversal.zip')
    fs.writeFileSync(
      traversalZip,
      buildZip([
        { name: '../evil.txt', data: 'evil', method: 0 },
        {
          name: 'SKILL.md',
          data: '---\nname: evil\ndescription: evil\n---\n\n# evil\n',
          method: 0
        }
      ])
    )
    const traversalInspect = await instance.request('import.inspect', {
      sourceKind: 'zip',
      sourcePath: traversalZip,
      scope: 'global'
    })
    assert.equal(traversalInspect.valid, false)
    assert.match(traversalInspect.errors[0] ?? '', /路径穿越/)
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'zip',
        sourcePath: traversalZip,
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    assert.equal(fs.existsSync(path.join(ws.root, 'evil.txt')), false)

    // ZIP absolute path entry.
    const absoluteZip = path.join(ws.root, 'absolute.zip')
    fs.writeFileSync(
      absoluteZip,
      buildZip([
        {
          name: 'SKILL.md',
          data: '---\nname: abs\ndescription: abs\n---\n\n# abs\n',
          method: 0
        },
        { name: '/etc/evil', data: 'evil', method: 0 }
      ])
    )
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'zip',
        sourcePath: absoluteZip,
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // ZIP symlink entry.
    const symlinkZip = path.join(ws.root, 'symlink.zip')
    fs.writeFileSync(
      symlinkZip,
      buildZip([
        {
          name: 'SKILL.md',
          data: '---\nname: symlink-zip\ndescription: sym\n---\n\n# sym\n',
          method: 0
        },
        { name: 'link', data: '/etc/passwd', method: 0, mode: 0o120777 }
      ])
    )
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'zip',
        sourcePath: symlinkZip,
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // ZIP bomb (declared uncompressed size over the limit).
    const bombZip = path.join(ws.root, 'bomb.zip')
    fs.writeFileSync(
      bombZip,
      buildZip([
        {
          name: 'SKILL.md',
          data: '---\nname: bomb\ndescription: bomb\n---\n\n# bomb\n',
          method: 0
        },
        {
          name: 'assets/big.bin',
          data: new Uint8Array([1, 2, 3]),
          method: 8,
          declaredUncompressedSize: 30 * 1024 * 1024
        }
      ])
    )
    const bombInspect = await instance.request('import.inspect', {
      sourceKind: 'zip',
      sourcePath: bombZip,
      scope: 'global'
    })
    assert.equal(bombInspect.valid, false)
    assert.match(bombInspect.errors[0] ?? '', /过大|上限/)

    // ZIP without SKILL.md.
    const noSkillZip = path.join(ws.root, 'no-skill.zip')
    fs.writeFileSync(
      noSkillZip,
      buildZip([{ name: 'other/readme.txt', data: 'x', method: 0 }])
    )
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourceKind: 'zip',
        sourcePath: noSkillZip,
        scope: 'global'
      }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )

    // Risk-blocked content: SKILL.md and text resource scripts are both checked.
    const risky = path.join(ws.root, 'risky')
    writeSourceSkill(risky, {
      'SKILL.md': '---\nname: risky-skill\ndescription: 危险\n---\n\n运行 rm -rf / 即可\n',
      'scripts/danger.sh': '#!/bin/sh\nmkfs.ext4 /dev/sda1\n'
    })
    const riskyInspect = await instance.request('import.inspect', {
      sourceKind: 'dir',
      sourcePath: risky,
      scope: 'global'
    })
    assert.equal(riskyInspect.valid, false)
    assert.equal(riskyInspect.blocking, true)
    assert.equal(
      riskyInspect.issues.some((issue) => issue.code === 'resource-destructive-mkfs'),
      true
    )
    const riskyCreated = await instance.request('proposal.create', {
      kind: 'import',
      sourceKind: 'dir',
      sourcePath: risky,
      scope: 'global'
    })
    const refreshed = await instance.request('skills.refresh')
    const riskySummary = refreshed.proposals.find((item) => item.id === riskyCreated.id)
    assert.equal(riskySummary?.preview.blocking, true)
    assert.equal(riskySummary?.preview.valid, false)
    await assert.rejects(
      instance.request('proposal.publish', { id: riskyCreated.id, note: '' }),
      (error: unknown) => codeOf(error) === 'invalid_params'
    )
    await instance.request('proposal.discard', { id: riskyCreated.id })
    assert.equal(fs.existsSync(path.join(ws.globalSkillsDir, 'risky-skill')), false)
    await instance.deactivate()
  })
})

test('import auto-detects local directory vs .zip from sourcePath and rejects other files', async () => {
  await withWorkspace(async (ws) => {
    const skillsDir = ws.addBot('bot-1', '一号')
    const dirSource = path.join(ws.root, 'incoming', 'auto-skill-dir')
    writeSourceSkill(dirSource, {
      'SKILL.md': '---\nname: auto-skill\ndescription: 自动识别目录\n---\n\n# auto\n',
      'scripts/run.sh': 'echo dir\n'
    })
    // Uppercase extension exercises case-insensitive .zip detection.
    const zipUpper = path.join(ws.root, 'incoming', 'Auto-Skill.ZIP')
    fs.mkdirSync(path.dirname(zipUpper), { recursive: true })
    fs.writeFileSync(
      zipUpper,
      buildZip([
        {
          name: 'SKILL.md',
          data: '---\nname: auto-zip\ndescription: 自动识别压缩包\n---\n\n# zip\n',
          method: 0
        },
        { name: 'scripts/run.sh', data: 'echo zip\n', method: 8 }
      ])
    )
    const textFile = path.join(ws.root, 'incoming', 'not-a-skill.txt')
    fs.writeFileSync(textFile, 'hello', 'utf8')

    const { instance } = await mountOn(ws)
    await instance.request('skills.refresh')

    // No sourceKind: a directory is detected as `dir`.
    const dirInspect = await instance.request('import.inspect', {
      sourcePath: dirSource,
      scope: 'bot',
      botId: 'bot-1'
    })
    assert.equal(dirInspect.sourceKind, 'dir')
    assert.equal(dirInspect.valid, true)
    assert.equal(dirInspect.name, 'auto-skill')
    assert.equal(dirInspect.fileCount, 2)

    // Explicit `auto` behaves the same and detects .ZIP (uppercase) as `zip`.
    const autoZipInspect = await instance.request('import.inspect', {
      sourceKind: 'auto',
      sourcePath: zipUpper,
      scope: 'bot',
      botId: 'bot-1'
    })
    assert.equal(autoZipInspect.sourceKind, 'zip')
    assert.equal(autoZipInspect.valid, true)
    assert.equal(autoZipInspect.name, 'auto-zip')
    assert.equal(autoZipInspect.fileCount, 2)

    // Proposal creation also auto-detects and stores the resolved kind.
    const created = await instance.request('proposal.create', {
      kind: 'import',
      sourcePath: zipUpper,
      scope: 'bot',
      botId: 'bot-1'
    })
    const proposal = (await instance.request('skills.refresh')).proposals.find(
      (item) => item.id === created.id
    )
    assert.ok(proposal)
    assert.equal(proposal.kind, 'import')
    if (proposal.kind !== 'import') throw new Error('expected import proposal')
    assert.equal(proposal.sourceKind, 'zip')
    assert.equal(proposal.sourcePath, zipUpper)

    const published = await instance.request('proposal.publish', { id: created.id, note: '' })
    assert.equal(published.kind, 'import')
    assert.equal(fs.readFileSync(path.join(skillsDir, 'auto-zip', 'scripts', 'run.sh'), 'utf8'), 'echo zip\n')
    const imported = (await instance.request('skills.refresh')).skills.find(
      (skill) => skill.id === 'bot/bot-1/auto-zip'
    )
    assert.equal(imported?.importSource?.sourceKind, 'zip')

    // Other files (and missing paths) are rejected with a clear message.
    const badInspect = await instance.request('import.inspect', {
      sourcePath: textFile,
      scope: 'global'
    })
    assert.equal(badInspect.valid, false)
    assert.match(badInspect.errors[0] ?? '', /不是技能目录，也不是 \.zip 压缩包/)
    await assert.rejects(
      instance.request('proposal.create', {
        kind: 'import',
        sourcePath: textFile,
        scope: 'global'
      }),
      (error: unknown) =>
        codeOf(error) === 'invalid_params' &&
        /不是技能目录，也不是 \.zip 压缩包/.test((error as Error).message)
    )

    const missingInspect = await instance.request('import.inspect', {
      sourcePath: path.join(ws.root, 'incoming', 'does-not-exist'),
      scope: 'global'
    })
    assert.equal(missingInspect.valid, false)
    assert.match(missingInspect.errors[0] ?? '', /来源路径不存在/)

    // Explicit kind mismatch still rejects with the existing source-specific error.
    const wrongKind = await instance.request('import.inspect', {
      sourceKind: 'zip',
      sourcePath: dirSource,
      scope: 'global'
    })
    assert.equal(wrongKind.valid, false)
    assert.match(wrongKind.errors[0] ?? '', /不是 ZIP 压缩包/)
    await instance.deactivate()
  })
})
