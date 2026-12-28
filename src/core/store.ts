import type { JsonValue } from 'orca/worker'

/** The slice of `orca.storage` (or an in-memory double) snapshots keep their data in. */
export type StoreLike = {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

/** Adapter from Orca's storage API to StoreLike. */
export function createStoreLike(storage: {
  get(key: string): Promise<JsonValue | null>
  set(key: string, value: JsonValue): Promise<void>
  delete(key: string): Promise<void>
}): StoreLike {
  return {
    get: (key) => storage.get(key),
    set: (key, value) =>
      storage.set(key, JSON.parse(JSON.stringify(value)) as JsonValue),
    delete: (key) => storage.delete(key)
  }
}
