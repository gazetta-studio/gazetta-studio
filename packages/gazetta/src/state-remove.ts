/**
 * Finding and removing the sensitive state a target's storage holds
 * (design-public-storage.md Q6). The `public-storage-config` validator
 * and `gazetta state remove` both go through here, so neither keeps its
 * own folder list or path logic.
 */
import { SENSITIVE_STATE_FOLDERS, type StateFolder, stateFolderPath } from './state-folders.js'
import type { StorageProvider } from './types.js'

/** Built-in object stores: `exists()` on a folder lists at most one key. */
const OBJECT_STORES: ReadonlySet<string> = new Set(['r2', 's3', 'azure'])

/**
 * The sensitive folders present in `storage`, in registry order. Reads
 * only: never creates a bucket or container.
 *
 * On the built-in object stores a folder is present when any key sits
 * under it, so one `exists()` probe per folder answers without paging
 * through every blob. A filesystem can hold an empty directory, which `exists()` would
 * count, and a custom provider's `exists()` may know only exact paths, so
 * there a folder counts only when listing it returns an entry;
 * a listing that fails counts as absent only when the path is missing.
 */
export async function findSensitiveState(storage: StorageProvider): Promise<StateFolder[]> {
  const present: StateFolder[] = []
  for (const folder of SENSITIVE_STATE_FOLDERS) {
    if (await holdsState(storage, stateFolderPath(folder))) present.push(folder)
  }
  return present
}

async function holdsState(storage: StorageProvider, path: string): Promise<boolean> {
  if (storage.kind && OBJECT_STORES.has(storage.kind)) return storage.exists(path)
  try {
    return (await storage.readDir(path)).length > 0
  } catch (err) {
    if (await storage.exists(path)) throw err
    return false
  }
}

/** Delete the given sensitive folders, recursively. Refuses any other folder. */
export async function removeSensitiveState(storage: StorageProvider, folders: readonly StateFolder[]): Promise<void> {
  for (const folder of folders) {
    if (!(SENSITIVE_STATE_FOLDERS as readonly StateFolder[]).includes(folder)) {
      throw new Error(`"${folder}" isn't sensitive state; only ${SENSITIVE_STATE_FOLDERS.join(', ')} can be removed`)
    }
  }
  for (const folder of folders) await storage.rm(stateFolderPath(folder))
}

/** "history", "history and audit", "history, audit and review". */
export function formatFolderList(folders: readonly string[]): string {
  if (folders.length <= 1) return folders.join('')
  return `${folders.slice(0, -1).join(', ')} and ${folders[folders.length - 1]}`
}
