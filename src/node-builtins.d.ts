// Minimal Node.js builtin typings. A plugin has no @types/node (the generated tsconfig pins
// `types`), so declare here only what this plugin's worker and tests use.
declare module 'node:fs' {
  export type Stats = {
    size: number
    mtimeMs: number
    ctimeMs: number
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export type Dirent = {
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export type WriteFileOptions = { encoding?: 'utf8'; flag?: string }
  export type CpOptions = {
    recursive?: boolean
    dereference?: boolean
    filter?: (source: string) => boolean
  }
  export function existsSync(path: string): boolean
  export function lstatSync(path: string): Stats
  export function statSync(path: string): Stats
  export function readdirSync(path: string): string[]
  export function readdirSync(path: string, options: { withFileTypes: true }): Dirent[]
  export function readFileSync(path: string, encoding: 'utf8'): string
  export function readFileSync(path: string): Uint8Array
  export function writeFileSync(path: string, data: string | Uint8Array, options?: 'utf8' | WriteFileOptions): void
  export function appendFileSync(path: string, data: string, options?: 'utf8' | WriteFileOptions): void
  export function utimesSync(path: string, atime: Date | number, mtime: Date | number): void
  export function renameSync(oldPath: string, newPath: string): void
  export function mkdirSync(path: string, options?: { recursive?: boolean }): void
  export function rmdirSync(path: string): void
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void
  export function cpSync(source: string, destination: string, options?: CpOptions): void
  export function symlinkSync(target: string, path: string, type?: 'dir' | 'file' | 'junction'): void
  export function readlinkSync(path: string): string
  export function realpathSync(path: string): string
}

declare module 'node:path' {
  export const sep: string
  export function join(...parts: string[]): string
  export function resolve(...parts: string[]): string
  export function dirname(p: string): string
  export function basename(p: string, ext?: string): string
  export function extname(p: string): string
  export function relative(from: string, to: string): string
  export function isAbsolute(p: string): boolean
}

declare module 'node:crypto' {
  export type Hash = {
    update(data: string | Uint8Array): Hash
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: string): Hash
}

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
}

declare module 'node:child_process' {
  export type SpawnSyncResult = {
    status: number | null
    stdout: string
    stderr: string
  }
  export function spawnSync(
    command: string,
    args?: readonly string[],
    options?: { cwd?: string; env?: Record<string, string | undefined>; encoding?: 'utf8' }
  ): SpawnSyncResult
  export type ChildStream = {
    setEncoding(encoding: 'utf8'): void
    on(event: 'data', listener: (chunk: string) => void): ChildStream
  }
  export type ChildProcess = {
    stdout: ChildStream | null
    stderr: ChildStream | null
    on(event: 'error', listener: (error: Error) => void): ChildProcess
    on(event: 'close', listener: (code: number | null) => void): ChildProcess
    kill(signal?: string): boolean
  }
  export type SpawnOptions = {
    windowsHide?: boolean
    stdio?: ReadonlyArray<'ignore' | 'pipe' | 'inherit'>
    env?: Record<string, string | undefined>
  }
  export function spawn(
    command: string,
    args?: readonly string[],
    options?: SpawnOptions
  ): ChildProcess
}

declare module 'node:zlib' {
  export function inflateRawSync(
    buffer: Uint8Array,
    options?: { maxOutputLength?: number }
  ): Uint8Array
  export function deflateRawSync(buffer: Uint8Array): Uint8Array
}

declare const process: {
  readonly platform: string
  readonly pid: number
  readonly env: Record<string, string | undefined>
  cwd(): string
}
