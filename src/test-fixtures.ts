import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { memoryBlobStore, type MemoryBlobStore } from './core/blobStore'
import type { StoreLike } from './core/history'
import { byteLength, serializeSkillFile, sha256Text } from './core/text'
import { computeTreeHash, normalizeTreeFiles } from './core/tree'
import type { BlobData, RootConfig, SkillSummary, TreeFile, TreeSnapshot } from './types'

export type TempWorkspace = RootConfig & {
  root: string
  addBot(id: string, name?: string): string
  addSkill(
    target: { scope: 'global' } | { scope: 'bot'; botId: string },
    dirName: string,
    options?: {
      name?: string
      description?: string
      body?: string
      content?: string
      disabled?: boolean
    }
  ): string
  writeFile(dirPath: string, relPath: string, content: string): void
  makeDirLink(linkPath: string, targetPath: string): void
  cleanup(): void
}

export function createTempWorkspace(): TempWorkspace {
  const root = path.join(
    os.tmpdir(),
    `magic-skills-test-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  )
  const botsDir = path.join(root, 'bots')
  const globalSkillsDir = path.join(root, 'global-skills')
  fs.mkdirSync(botsDir, { recursive: true })
  fs.mkdirSync(globalSkillsDir, { recursive: true })

  return {
    root,
    botsDir,
    globalSkillsDir,
    addBot(id: string, name?: string): string {
      const botDir = path.join(botsDir, id)
      fs.mkdirSync(botDir, { recursive: true })
      fs.writeFileSync(
        path.join(botDir, 'bot.json'),
        JSON.stringify({ id: `${id}-uuid`, name: name ?? id }, null, 2),
        'utf8'
      )
      const skillsDir = path.join(botDir, 'skills')
      return skillsDir
    },
    addSkill(target, dirName, options = {}): string {
      const rootDir =
        target.scope === 'global'
          ? globalSkillsDir
          : path.join(botsDir, target.botId, 'skills')
      const dirPath = path.join(rootDir, dirName)
      fs.mkdirSync(dirPath, { recursive: true })
      const name = options.name ?? dirName
      const content =
        options.content ??
        serializeSkillFile({
          name,
          description: options.description ?? `${name} 的描述`,
          body: options.body ?? `# ${name}\n\n正文内容。\n`
        })
      fs.writeFileSync(
        path.join(dirPath, options.disabled ? 'SKILL.md.disabled' : 'SKILL.md'),
        content,
        'utf8'
      )
      return dirPath
    },
    writeFile(dirPath: string, relPath: string, content: string): void {
      const full = path.join(dirPath, relPath)
      fs.mkdirSync(path.dirname(full), { recursive: true })
      fs.writeFileSync(full, content, 'utf8')
    },
    makeDirLink(linkPath: string, targetPath: string): void {
      fs.mkdirSync(path.dirname(linkPath), { recursive: true })
      fs.symlinkSync(targetPath, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    },
    cleanup(): void {
      try {
        fs.rmSync(root, { recursive: true, force: true })
      } catch {
        // Windows may briefly hold a handle on junction targets; tests already ran.
      }
    }
  }
}

/** JSON-cloning in-memory stand-in for `orca.storage` plus an in-memory blob store. */
export class MemoryStore implements StoreLike {
  private readonly values = new Map<string, string>()
  readonly blobs: MemoryBlobStore = memoryBlobStore()

  constructor(initial: Record<string, unknown> = {}) {
    for (const [key, value] of Object.entries(initial)) {
      this.values.set(key, JSON.stringify(value))
    }
  }

  async get(key: string): Promise<unknown> {
    const raw = this.values.get(key)
    return raw === undefined ? null : (JSON.parse(raw) as unknown)
  }

  async set(key: string, value: unknown): Promise<void> {
    this.values.set(key, JSON.stringify(value))
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key)
  }

  keys(): string[] {
    return [...this.values.keys()].sort()
  }

  snapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    for (const [key, raw] of this.values) out[key] = JSON.parse(raw) as unknown
    return out
  }
}

export function makeSummary(overrides: Partial<SkillSummary> & { id: string; name: string }): SkillSummary {
  return {
    dirName: overrides.name,
    description: '',
    source: 'global',
    dirPath: `/skills/${overrides.id}`,
    filePath: `/skills/${overrides.id}/SKILL.md`,
    realDirPath: `/skills/${overrides.id}`,
    isSymlink: false,
    fileIsSymlink: false,
    enabled: true,
    hash: `hash-${overrides.id}`,
    size: 100,
    mtimeMs: 1_700_000_000_000,
    resourceCount: 0,
    versionCount: 1,
    changedSinceSnapshot: false,
    treeHash: `tree-${overrides.id}`,
    pendingProposalCount: 0,
    ...overrides
  }
}

/** Builds a whole-directory tree snapshot from UTF-8 text files keyed by logical path. */
export function makeTextSnapshot(entries: Record<string, string>): TreeSnapshot {
  const contents: Record<string, BlobData> = {}
  const files: TreeFile[] = []
  for (const [filePath, text] of Object.entries(entries)) {
    const hash = sha256Text(text)
    contents[hash] = { encoding: 'utf8', data: text }
    files.push({ path: filePath, hash, size: byteLength(text), encoding: 'utf8' })
  }
  const normalized = normalizeTreeFiles(files)
  return { files: normalized, treeHash: computeTreeHash(normalized), contents }
}
