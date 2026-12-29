// Loads and validates a skill from a local directory or a .zip archive for the import flow.
// Sources are snapshotted into the blob store at proposal creation; publish writes that exact
// snapshot into the target bot/global skills directory.
import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  BlobData,
  ImportFileSummary,
  ImportInspection,
  ImportSourceKind,
  ImportSourceKindInput,
  RiskIssue,
  RootConfig,
  SkillSource,
  TreeFile
} from '../types'
import { decodeUtf8Strict, encodeBlob, blobToText } from './blobCodec'
import { SkillPanelError } from './errors'
import { parseSkillFile } from './frontmatter'
import {
  clampInt,
  IMPORT_FILES_PAGE_DEFAULT,
  IMPORT_FILES_PAGE_MAX,
  IMPORT_MAX_FILE_BYTES,
  IMPORT_MAX_FILES,
  IMPORT_MAX_ISSUES,
  IMPORT_MAX_RESOURCES,
  IMPORT_MAX_TOTAL_BYTES,
  IMPORT_MAX_ZIP_BYTES,
  PREVIEW_CONTENT_CAP,
  truncateString
} from './limits'
import { isSafeRelativeSkillPath, normalizeImportDirName } from './pathSafety'
import { analyzeResourceContent, analyzeSkillContent, blockingIssues } from './risk'
import { listBots, scanSkills, type ScanResult } from './scanner'
import { normalizeSkillName } from './sharing'
import { sha256Bytes, sha256Text } from './text'
import { compareTreePaths, computeTreeHash, normalizeTreeFiles } from './tree'
import { extractZipEntries } from './zip'

const SKILL_FILE = 'SKILL.md'

function lstatSafe(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target)
  } catch {
    return null
  }
}

function statSafe(target: string): fs.Stats | null {
  try {
    return fs.statSync(target)
  } catch {
    return null
  }
}

function normalizeForCompare(target: string): string {
  const resolved = path.resolve(target)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function isInside(root: string, target: string): boolean {
  const normalizedRoot = normalizeForCompare(root)
  const normalizedTarget = normalizeForCompare(target)
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(prefix)
}

function invalid(message: string): SkillPanelError {
  return new SkillPanelError('invalid_params', message)
}

export type LoadedImportSource = {
  sourceKind: ImportSourceKind
  /** Absolute path of the local directory / zip archive. */
  sourcePath: string
  /** Frontmatter name (raw). */
  name: string
  description: string
  /** Normalized safe directory name for the imported skill. */
  dirName: string
  skillContent: string
  files: TreeFile[]
  contents: Record<string, BlobData>
  treeHash: string
  fileCount: number
  resourceCount: number
  binaryCount: number
  totalBytes: number
  issues: RiskIssue[]
  blocking: boolean
}

type RawFile = { path: string; bytes: Uint8Array }

function readDirectorySource(sourcePath: string): RawFile[] {
  const stat = statSafe(sourcePath)
  if (!stat) throw invalid(`来源目录不存在：${sourcePath}`)
  if (!stat.isDirectory()) throw invalid(`来源路径不是技能目录：${sourcePath}`)
  let realRoot: string
  try {
    realRoot = fs.realpathSync(sourcePath)
  } catch {
    throw invalid(`无法解析来源目录：${sourcePath}`)
  }
  const files: RawFile[] = []
  const visited = new Set<string>()
  let totalBytes = 0

  const walk = (absDir: string, relDir: string): void => {
    let realDir: string
    try {
      realDir = fs.realpathSync(absDir)
    } catch {
      throw invalid(`无法解析来源目录：${absDir}`)
    }
    const key = process.platform === 'win32' ? realDir.toLowerCase() : realDir
    if (visited.has(key)) return
    visited.add(key)
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true })
    } catch (error) {
      throw invalid(
        `无法读取来源目录 ${absDir}：${error instanceof Error ? error.message : String(error)}`
      )
    }
    entries.sort((a, b) => compareTreePaths(a.name, b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const abs = path.join(absDir, entry.name)
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      const linkStat = lstatSafe(abs)
      if (!linkStat) continue
      let targetStat = linkStat
      if (linkStat.isSymbolicLink()) {
        let real: string
        try {
          real = fs.realpathSync(abs)
        } catch {
          throw invalid(`来源包含失效的符号链接：${rel}`)
        }
        if (!isInside(realRoot, real)) {
          throw invalid(`来源包含指向技能目录外的符号链接，已拒绝导入：${rel}`)
        }
        const followed = statSafe(abs)
        if (!followed) throw invalid(`来源包含失效的符号链接：${rel}`)
        targetStat = followed
      }
      if (targetStat.isDirectory()) {
        walk(abs, rel)
        continue
      }
      if (!targetStat.isFile()) continue
      if (!isSafeRelativeSkillPath(rel)) {
        throw invalid(`来源包含不支持的文件名，已拒绝导入：${rel}`)
      }
      if (files.length >= IMPORT_MAX_FILES) {
        throw invalid(`技能文件数超过上限（最多 ${IMPORT_MAX_FILES} 个文件），已拒绝导入。`)
      }
      let bytes: Uint8Array
      try {
        bytes = fs.readFileSync(abs)
      } catch (error) {
        throw invalid(
          `无法读取来源文件 ${rel}：${error instanceof Error ? error.message : String(error)}`
        )
      }
      if (bytes.length > IMPORT_MAX_FILE_BYTES) {
        throw invalid(
          `来源文件过大（${rel}，${bytes.length} 字节，单文件上限 ${IMPORT_MAX_FILE_BYTES} 字节）。`
        )
      }
      totalBytes += bytes.length
      if (totalBytes > IMPORT_MAX_TOTAL_BYTES) {
        throw invalid(`来源总大小超过上限（上限 ${IMPORT_MAX_TOTAL_BYTES} 字节），已拒绝导入。`)
      }
      files.push({ path: rel, bytes })
    }
  }

  walk(sourcePath, '')
  return files
}

function readZipSource(sourcePath: string): RawFile[] {
  const stat = statSafe(sourcePath)
  if (!stat) throw invalid(`来源压缩包不存在：${sourcePath}`)
  if (!stat.isFile()) throw invalid(`来源路径不是 ZIP 压缩包：${sourcePath}`)
  if (stat.size > IMPORT_MAX_ZIP_BYTES) {
    throw invalid(`ZIP 压缩包过大（${stat.size} 字节，上限 ${IMPORT_MAX_ZIP_BYTES} 字节）。`)
  }
  let bytes: Uint8Array
  try {
    bytes = fs.readFileSync(sourcePath)
  } catch (error) {
    throw invalid(
      `无法读取 ZIP 压缩包：${error instanceof Error ? error.message : String(error)}`
    )
  }
  const entries = extractZipEntries(bytes)
  const hasRootSkill = entries.some((entry) => entry.path === SKILL_FILE)
  let base = ''
  if (!hasRootSkill) {
    const firstSegments = new Set(entries.map((entry) => entry.path.split('/')[0]))
    if (firstSegments.size === 1) {
      const top = [...firstSegments][0]
      if (entries.some((entry) => entry.path === `${top}/${SKILL_FILE}`)) base = `${top}/`
    }
    if (base === '') {
      throw invalid('来源压缩包缺少 SKILL.md（需位于压缩包根目录或唯一顶层目录内）。')
    }
  }
  const files: RawFile[] = []
  for (const entry of entries) {
    if (base !== '' && !entry.path.startsWith(base)) continue
    const rel = base !== '' ? entry.path.slice(base.length) : entry.path
    if (rel === '' || rel === SKILL_FILE) {
      if (rel === SKILL_FILE) files.push({ path: rel, bytes: entry.data })
      continue
    }
    if (!isSafeRelativeSkillPath(rel)) {
      throw invalid(`压缩包包含不安全的文件路径，已拒绝导入：${rel}`)
    }
    if (files.length >= IMPORT_MAX_FILES) {
      throw invalid(`技能文件数超过上限（最多 ${IMPORT_MAX_FILES} 个文件），已拒绝导入。`)
    }
    files.push({ path: rel, bytes: entry.data })
  }
  return files
}

function capIssues(issues: RiskIssue[]): RiskIssue[] {
  const errors = issues.filter((issue) => issue.level === 'error')
  const warnings = issues.filter((issue) => issue.level === 'warning')
  return [...errors, ...warnings].slice(0, IMPORT_MAX_ISSUES)
}

/**
 * Resolves the source kind: explicit `dir`/`zip` stays as given; `auto`/omitted detects from the
 * path (directory vs `.zip` file).
 */
export function resolveImportSourceKind(
  rawPath: string,
  requested?: ImportSourceKindInput | null
): ImportSourceKind {
  if (requested === 'dir' || requested === 'zip') return requested
  if (requested !== undefined && requested !== null && requested !== 'auto') {
    throw invalid('来源类型只能是自动识别（auto）、本地技能目录（dir）或 ZIP 压缩包（zip）。')
  }
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw invalid('请填写来源路径。')
  }
  const sourcePath = path.resolve(rawPath.trim())
  const stat = statSafe(sourcePath)
  if (!stat) throw invalid(`来源路径不存在：${sourcePath}`)
  if (stat.isDirectory()) return 'dir'
  if (stat.isFile() && path.extname(sourcePath).toLowerCase() === '.zip') return 'zip'
  throw invalid(`来源路径不是技能目录，也不是 .zip 压缩包：${sourcePath}`)
}

/** Loads and validates a local directory or zip archive as a skill snapshot. */
export function loadImportSource(
  sourceKindInput: ImportSourceKindInput | undefined,
  rawPath: string
): LoadedImportSource {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw invalid('请填写来源路径。')
  }
  const sourcePath = path.resolve(rawPath.trim())
  const sourceKind = resolveImportSourceKind(sourcePath, sourceKindInput)
  const rawFiles = sourceKind === 'dir' ? readDirectorySource(sourcePath) : readZipSource(sourcePath)
  rawFiles.sort((a, b) => compareTreePaths(a.path, b.path))
  const skillRaw = rawFiles.find((file) => file.path === SKILL_FILE)
  if (!skillRaw) {
    throw invalid(
      sourceKind === 'zip'
        ? '来源压缩包缺少 SKILL.md（需位于压缩包根目录或唯一顶层目录内）。'
        : `来源目录缺少 SKILL.md：${sourcePath}`
    )
  }
  if (rawFiles.length > IMPORT_MAX_FILES) {
    throw invalid(`技能文件数超过上限（最多 ${IMPORT_MAX_FILES} 个文件），已拒绝导入。`)
  }
  if (rawFiles.length - 1 > IMPORT_MAX_RESOURCES) {
    throw invalid(`技能资源文件数超过上限（最多 ${IMPORT_MAX_RESOURCES} 个），已拒绝导入。`)
  }

  const skillContent = decodeUtf8Strict(skillRaw.bytes)
  if (skillContent === null) {
    throw invalid('来源 SKILL.md 不是有效的 UTF-8 文本。')
  }
  const parsed = parseSkillFile(skillContent)
  if (!parsed.hasFrontmatter) {
    throw invalid('来源 SKILL.md 缺少有效的 YAML frontmatter（需要 --- 包裹的 name 与 description）。')
  }
  const name = (parsed.data.name ?? '').trim()
  const description = (parsed.data.description ?? '').trim()
  if (name === '') throw invalid('来源 SKILL.md 的 frontmatter 缺少 name。')
  if (description === '') throw invalid('来源 SKILL.md 的 frontmatter 缺少 description。')
  const fallback =
    sourceKind === 'dir' ? path.basename(sourcePath) : path.basename(sourcePath, path.extname(sourcePath))
  const dirName = normalizeImportDirName(name, fallback)

  const files: TreeFile[] = []
  const contents: Record<string, BlobData> = {}
  let totalBytes = 0
  let binaryCount = 0
  for (const raw of rawFiles) {
    const hash = sha256Bytes(raw.bytes)
    const blob = encodeBlob(raw.bytes)
    if (blob.encoding === 'base64') binaryCount++
    contents[hash] = blob
    files.push({ path: raw.path, hash, size: raw.bytes.length, encoding: blob.encoding })
    totalBytes += raw.bytes.length
  }
  const normalizedFiles = normalizeTreeFiles(files)
  const treeHash = computeTreeHash(normalizedFiles)

  const allIssues: RiskIssue[] = [...analyzeSkillContent(skillContent, { dirName })]
  for (const file of normalizedFiles) {
    if (file.path === SKILL_FILE) continue
    const blob = contents[file.hash]
    if (!blob || blob.encoding !== 'utf8') continue
    allIssues.push(...analyzeResourceContent(file.path, blob.data))
  }
  const blocking = blockingIssues(allIssues).length > 0

  return {
    sourceKind,
    sourcePath,
    name,
    description,
    dirName,
    skillContent,
    files: normalizedFiles,
    contents,
    treeHash,
    fileCount: normalizedFiles.length,
    resourceCount: normalizedFiles.length - 1,
    binaryCount,
    totalBytes,
    issues: capIssues(allIssues),
    blocking
  }
}

export type ImportTarget = {
  scope: SkillSource
  botId?: string
  botName?: string
  root: string
  where: string
}

/** Resolves the import target root (a scanned bot's skills dir, or the global skills dir). */
export function resolveImportTarget(
  config: RootConfig,
  scope: SkillSource,
  botId?: string
): ImportTarget {
  if (scope === 'global') {
    return { scope: 'global', root: config.globalSkillsDir, where: '全局技能目录' }
  }
  if (scope !== 'bot') {
    throw invalid('目标只能是某个 bot 或「全局」。')
  }
  if (typeof botId !== 'string' || botId.trim() === '') {
    throw invalid('请选择要导入到的目标 bot。')
  }
  const bot = listBots(config).find((item) => item.id === botId)
  if (!bot) {
    throw new SkillPanelError('not_found', `找不到目标 bot：${botId}`)
  }
  return {
    scope: 'bot',
    botId: bot.id,
    botName: bot.name,
    root: bot.skillsDir,
    where: `bot「${bot.name}」`
  }
}

/** Returns a conflict message when the target already has the same dir or same-named skill. */
export function findImportTargetConflict(
  scan: ScanResult,
  target: ImportTarget,
  dirName: string,
  name: string
): string | null {
  const dest = path.join(target.root, dirName)
  if (lstatSafe(dest)) {
    return `目标位置已存在同名目录：${dest}，已拒绝导入（不会覆盖）。`
  }
  const normalizedName = normalizeSkillName(name)
  const same = scan.skills.find(
    (skill) =>
      skill.source === target.scope &&
      (target.scope === 'global' || skill.botId === target.botId) &&
      (normalizeSkillName(skill.name) === normalizedName ||
        skill.dirName.toLowerCase() === dirName.toLowerCase())
  )
  if (same) {
    return `目标位置已存在同名技能「${same.name}」（目录 ${same.dirName}），已拒绝导入（不会覆盖）。`
  }
  return null
}

export type ImportInspectInput = {
  sourceKind?: unknown
  sourcePath?: unknown
  scope?: unknown
  botId?: unknown
  fileOffset?: unknown
  fileLimit?: unknown
}

/** Validates a source and builds the bounded preview shown before creating an import proposal. */
export function inspectImportSource(
  config: RootConfig,
  input: ImportInspectInput
): ImportInspection {
  const requestedKind = input.sourceKind
  const hasRequestedKind =
    requestedKind !== undefined &&
    requestedKind !== null &&
    requestedKind !== '' &&
    requestedKind !== 'auto'
  if (
    hasRequestedKind &&
    requestedKind !== 'dir' &&
    requestedKind !== 'zip'
  ) {
    throw invalid('来源类型只能是自动识别（auto）、本地技能目录（dir）或 ZIP 压缩包（zip）。')
  }
  const scope: SkillSource | null =
    input.scope === 'global' || input.scope === 'bot' ? input.scope : null
  if (!scope) throw invalid('请选择导入目标：某个 bot 或「全局」。')
  const sourcePathRaw = typeof input.sourcePath === 'string' ? input.sourcePath.trim() : ''
  const botId =
    scope === 'bot' && typeof input.botId === 'string' && input.botId.trim() !== ''
      ? input.botId.trim()
      : undefined
  const fileOffset = clampInt(input.fileOffset, 0, Number.MAX_SAFE_INTEGER, 0)
  const fileLimit = clampInt(input.fileLimit, 1, IMPORT_FILES_PAGE_MAX, IMPORT_FILES_PAGE_DEFAULT)
  const hintKind: ImportSourceKind =
    requestedKind === 'dir' || requestedKind === 'zip'
      ? requestedKind
      : sourcePathRaw.toLowerCase().endsWith('.zip')
        ? 'zip'
        : 'dir'

  const base: ImportInspection = {
    sourceKind: hintKind,
    sourcePath: sourcePathRaw,
    scope,
    botId,
    valid: false,
    errors: [],
    name: '',
    description: '',
    dirName: '',
    targetPath: '',
    fileCount: 0,
    totalBytes: 0,
    resourceCount: 0,
    binaryCount: 0,
    issues: [],
    blocking: false,
    files: [],
    fileOffset: 0,
    fileLimit,
    fileTotal: 0,
    hasMoreFiles: false
  }

  let loaded: LoadedImportSource
  try {
    loaded = loadImportSource(
      hasRequestedKind ? (requestedKind as ImportSourceKind) : 'auto',
      sourcePathRaw
    )
  } catch (error) {
    if (error instanceof SkillPanelError) {
      return { ...base, errors: [error.message] }
    }
    throw error
  }

  let target: ImportTarget
  try {
    target = resolveImportTarget(config, scope, botId)
  } catch (error) {
    if (error instanceof SkillPanelError) {
      return {
        ...base,
        sourceKind: loaded.sourceKind,
        sourcePath: loaded.sourcePath,
        name: loaded.name,
        description: truncateString(loaded.description, 400),
        dirName: loaded.dirName,
        fileCount: loaded.fileCount,
        totalBytes: loaded.totalBytes,
        resourceCount: loaded.resourceCount,
        binaryCount: loaded.binaryCount,
        issues: loaded.issues,
        blocking: loaded.blocking,
        fileTotal: loaded.files.length,
        errors: [error.message]
      }
    }
    throw error
  }

  const scan = scanSkills(config)
  const conflictReason = findImportTargetConflict(scan, target, loaded.dirName, loaded.name)
  const safeOffset = Math.min(fileOffset, loaded.files.length)
  const page = loaded.files.slice(safeOffset, safeOffset + fileLimit)
  const files: ImportFileSummary[] = page.map((file) => ({
    path: file.path,
    size: file.size,
    hash: file.hash,
    encoding: file.encoding ?? 'utf8',
    binary: file.encoding === 'base64'
  }))
  const targetPath = path.join(target.root, loaded.dirName)
  const truncated = loaded.skillContent.length > PREVIEW_CONTENT_CAP
  return {
    ...base,
    sourceKind: loaded.sourceKind,
    valid: conflictReason === null && !loaded.blocking,
    ...(conflictReason !== null ? { conflictReason } : {}),
    sourcePath: loaded.sourcePath,
    name: loaded.name,
    description: truncateString(loaded.description, 400),
    dirName: loaded.dirName,
    targetPath,
    fileCount: loaded.fileCount,
    totalBytes: loaded.totalBytes,
    resourceCount: loaded.resourceCount,
    binaryCount: loaded.binaryCount,
    issues: loaded.issues,
    blocking: loaded.blocking,
    files,
    fileOffset: safeOffset,
    fileLimit,
    fileTotal: loaded.files.length,
    hasMoreFiles: safeOffset + page.length < loaded.files.length,
    contentPreview: truncateString(loaded.skillContent, PREVIEW_CONTENT_CAP),
    contentPreviewTruncated: truncated
  }
}

/** Serializes an import manifest and its storage hash (stored as a utf8 blob). */
export function encodeImportManifest(files: TreeFile[]): { manifest: string; filesHash: string } {
  const manifest = JSON.stringify(normalizeTreeFiles(files))
  return { manifest, filesHash: sha256Text(manifest) }
}

/** Parses and re-validates a stored import manifest (defense in depth on load/publish). */
export function parseImportManifest(raw: string): TreeFile[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new SkillPanelError('action_failed', '导入快照清单损坏，无法解析。')
  }
  if (!Array.isArray(parsed)) {
    throw new SkillPanelError('action_failed', '导入快照清单格式无效。')
  }
  const files: TreeFile[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) {
      throw new SkillPanelError('action_failed', '导入快照清单条目无效。')
    }
    const record = item as Record<string, unknown>
    const filePath = record.path
    const hash = record.hash
    const size = record.size
    const encoding = record.encoding
    if (typeof filePath !== 'string' || !isSafeRelativeSkillPath(filePath)) {
      throw new SkillPanelError('action_failed', `导入快照清单包含不安全的路径：${String(filePath)}`)
    }
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
      throw new SkillPanelError('action_failed', `导入快照清单包含无效哈希：${filePath}`)
    }
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) {
      throw new SkillPanelError('action_failed', `导入快照清单包含无效大小：${filePath}`)
    }
    if (encoding !== 'utf8' && encoding !== 'base64') {
      throw new SkillPanelError('action_failed', `导入快照清单包含无效编码：${filePath}`)
    }
    files.push({ path: filePath, hash, size, encoding })
  }
  if (files.length > IMPORT_MAX_FILES) {
    throw new SkillPanelError('invalid_params', '导入快照清单文件数超过上限。')
  }
  if (!files.some((file) => file.path === SKILL_FILE)) {
    throw new SkillPanelError('action_failed', '导入快照清单缺少 SKILL.md。')
  }
  return normalizeTreeFiles(files)
}

/** Re-runs risk checks over a snapshot (SKILL.md + text resources). */
export function analyzeImportFiles(
  files: TreeFile[],
  contents: Record<string, BlobData>,
  dirName?: string
): { issues: RiskIssue[]; blocking: boolean } {
  const all: RiskIssue[] = []
  const skillFile = files.find((file) => file.path === SKILL_FILE)
  const skillBlob = skillFile ? contents[skillFile.hash] : undefined
  const skillText = skillBlob ? blobToText(skillBlob) : null
  if (skillText !== null) {
    all.push(...analyzeSkillContent(skillText, dirName ? { dirName } : undefined))
  }
  for (const file of files) {
    if (file.path === SKILL_FILE) continue
    const blob = contents[file.hash]
    if (!blob || blob.encoding !== 'utf8') continue
    all.push(...analyzeResourceContent(file.path, blob.data))
  }
  return { issues: capIssues(all), blocking: blockingIssues(all).length > 0 }
}
