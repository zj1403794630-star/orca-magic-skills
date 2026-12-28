import type { JsonValue } from 'orca/worker'
import type { BlobData } from '../types'

/** Content-addressed snapshot blob storage (files on disk in the plugin data directory). */
export type BlobStore = {
  get(hash: string): Promise<BlobData | null>
  put(hash: string, blob: BlobData): Promise<void>
  has(hash: string): Promise<boolean>
}

/** The slice of `orca.storage` (or an in-memory double) that version metadata & proposals use. */
export type StoreLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  blobs: BlobStore
}

/** Adapter from Orca's storage API + a blob store to StoreLike. */
export function createStoreLike(
  storage: {
    get(key: string): Promise<JsonValue | null>
    set(key: string, value: JsonValue): Promise<void>
    delete(key: string): Promise<void>
  },
  blobs: BlobStore
): StoreLike {
  return {
    get: (key) => storage.get(key),
    set: (key, value) => storage.set(key, JSON.parse(JSON.stringify(value)) as JsonValue),
    delete: (key) => storage.delete(key),
    blobs
  }
}
