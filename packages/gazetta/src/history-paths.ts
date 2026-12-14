import type { ContentRoot } from './content-root.js'
import type { RevisionManifest } from './history.js'

/**
 * History uses slash-separated paths when both spellings reach the same
 * content path. Native Windows joins treat backslashes as separators;
 * a POSIX path can instead contain a literal backslash.
 */
export function historyPath(root: ContentRoot, path: string): string {
  const slashPath = path.replaceAll('\\', '/')
  if (slashPath === path) return path
  const actual = root.path(path)
  try {
    return actual === root.path(slashPath) ? slashPath : path
  } catch {
    // Only the speculative alias failed validation; retain the valid name.
    return path
  }
}

/**
 * Effective view of a revision. A null hash means the legacy spellings
 * are ambiguous, not that the file is absent. Old revisions could delete one spelling
 * and accidentally keep the other in the snapshot.
 */
export function historySnapshotPaths(
  root: ContentRoot,
  {
    snapshot,
    items,
    operation,
    restoredFrom,
  }: Pick<RevisionManifest, 'snapshot' | 'items' | 'operation' | 'restoredFrom'>,
  { requireAliasWrite = false }: { readonly requireAliasWrite?: boolean } = {},
): Map<string, string | null> {
  const paths = new Map<string, string | null>()
  for (const [path, hash] of Object.entries(snapshot)) {
    const key = historyPath(root, path)
    const existing = paths.get(key)
    paths.set(key, existing === undefined || existing === hash ? hash : null)
  }

  // The original spelling in "items" tells us what the old writer
  // actually touched. If it is absent, its leftover alias is not a
  // live entry. If several touched spellings disagree about deletion,
  // we don't know which happened last.
  const removedByPath = new Map<string, boolean | null>()
  for (const path of items) {
    const key = historyPath(root, path)
    const removed = !Object.hasOwn(snapshot, path)
    const seen = removedByPath.get(key)
    removedByPath.set(key, seen === undefined || seen === removed ? removed : null)
  }
  // A rollback with a source revision did have a defined order: it
  // deleted first, then wrote its chosen snapshot. Its consistent
  // surviving hash wins over any spelling it deleted along the way.
  const orderedRollback = operation === 'rollback' && Boolean(restoredFrom)
  for (const [path, removed] of removedByPath) {
    if (removed === true) paths.delete(path)
    else if (removed === null && !orderedRollback) paths.set(path, null)
  }

  if (requireAliasWrite) {
    for (const path of paths.keys()) {
      if (!Object.hasOwn(snapshot, path) && !removedByPath.has(path)) {
        // A lone carried alias is not proof of a known pre-run version.
        paths.set(path, null)
      }
    }
  }
  return paths
}
