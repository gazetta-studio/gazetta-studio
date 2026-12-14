/**
 * Apply a past revision's snapshot to a target's content tree.
 *
 * This is the write side of undo / rollback. Design-publishing.md:
 *   "Undo and rollback restore a prior revision — both are soft
 *    (forward-only; create a new revision reverting to the past state,
 *    never destroy history)."
 *
 * Algorithm:
 *   1. Load the target revision's snapshot (itemPath → blob hash).
 *   2. Diff against the current on-disk content (via the HistoryProvider's
 *      most-recent revision). Anything present now but absent from the
 *      target snapshot is deleted; everything in the snapshot is written
 *      from its blob.
 *   3. Record a new revision with operation='rollback' and
 *      restoredFrom=<targetRevId>, so the audit trail shows where the
 *      state came from and history stays forward-only.
 *
 * The caller (admin-api / CLI) owns orchestration — picking which
 * revision to restore (head-1 for undo, arbitrary for rollback) and
 * any side effects beyond the content tree (e.g., sidecar writer
 * invalidation).
 */

import { currentOrigin, originFields } from './request-origin.js'
import type { ContentRoot } from './content-root.js'
import { historyPath, historySnapshotPaths } from './history-paths.js'
import type { HistoryProvider, Revision, RevisionManifest, RevisionOperation } from './history.js'
import type { SiteManifest } from './types.js'

export interface RestoreRevisionOptions {
  /** HistoryProvider for the target being restored. */
  history: HistoryProvider
  /** Content root of the target — destination for the restore writes. */
  contentRoot: ContentRoot
  /** Id of the revision to restore to (see `formatId` for the id scheme). */
  revisionId: string
  /** Free-form author identifier passed to the forward revision. */
  author?: string
  /** Human-readable note ("Undo publish from local"). */
  message?: string
  /**
   * The target is static and not editable: its rebuilt indices get the
   * flattened page edges publish writes there. An editable target keeps
   * direct edges, as its saves write.
   */
  flattenStaticPages?: boolean
  /** The site's manifest, so the rebuild resolves language versions as publish does. */
  siteManifest?: SiteManifest
}

/**
 * Restore `revisionId`'s content onto the target. Writes any items
 * present in the snapshot (content fetched via `readBlob`); deletes
 * items that exist today but aren't in the restored snapshot. Returns
 * the new forward revision — always operation='rollback' so audit
 * consumers can distinguish restores from normal saves/publishes.
 */
export async function restoreRevision(opts: RestoreRevisionOptions): Promise<Revision> {
  const { history, contentRoot, revisionId } = opts
  const target = await history.readRevision(revisionId)
  const wanted = new Map<string, string>()
  for (const [path, hash] of historySnapshotPaths(contentRoot, target)) {
    if (hash === null) throw new Error(`Conflicting history paths for ${path} in revision ${revisionId}`)
    wanted.set(path, hash)
  }
  // Current state = the most recent revision's snapshot. If none
  // exists yet we're restoring onto an empty tree — nothing to delete
  // and no "unchanged" entries to skip.
  const head = await loadHeadRevision(history)
  const rawHead = head ? head.snapshot : {}
  const currentSnapshot = head ? historySnapshotPaths(contentRoot, head) : new Map<string, string | null>()

  // A publish records its intended removals before attempting them.
  // Preserve the old cleanup for paths that may still exist on disk,
  // without deleting an alias of any path the target wants to keep.
  const toDelete = [...new Set(Object.keys(rawHead).map(path => historyPath(contentRoot, path)))].filter(
    path => !wanted.has(path),
  )
  // Only write items whose blob hash differs from what's currently on
  // disk (per head snapshot). Without this, restoring typically rewrites
  // every item in the snapshot — an undo of a single-page edit would
  // touch every page + fragment manifest, triggering a storm of file-
  // watch events and SSE reloads in the dev server. Equal hashes →
  // same content → skip the write. When legacy aliases disagree about
  // the current hash, write the requested bytes rather than guessing.
  // Equal normalized hashes can still come from differently spelled
  // legacy paths. Preserve the writes the old spelling comparison would
  // do: a carried alias in the head can match the hash even if the actual
  // file is missing. Only write the one effective desired path.
  const aliasWrites = new Set<string>()
  for (const [original, hash] of Object.entries(target.snapshot)) {
    if (rawHead[original] === hash) continue
    const path = historyPath(contentRoot, original)
    if (wanted.get(path) === hash && currentSnapshot.get(path) === hash) aliasWrites.add(path)
  }
  const toWrite = [...wanted].filter(([path, hash]) => currentSnapshot.get(path) !== hash || aliasWrites.has(path))

  // Delete first: rolling back a "delete" in the old revision means the
  // item came back; rolling back an "add" means the item goes away.
  // Delete-before-write keeps storage from briefly holding both.
  for (const path of toDelete) {
    const abs = contentRoot.path(path)
    try {
      await contentRoot.storage.rm(abs)
    } catch {
      // Best-effort: a missing path at rm time is fine (already gone).
    }
  }

  for (const [path, hash] of toWrite) {
    const bytes = await history.readBlob(hash)
    const abs = contentRoot.path(path)
    const lastSlash = path.lastIndexOf('/')
    const parent = lastSlash > 0 ? contentRoot.path(path.slice(0, lastSlash)) : contentRoot.rootPath
    if (parent) await contentRoot.storage.mkdir(parent)
    // Restore via writeBytes — uniform bytes-in for both text and
    // binary content. Text blobs are UTF-8-encoded bytes
    // (indistinguishable from what writeFile would have stored);
    // binary blobs (asset bytes, variants) round-trip raw.
    await contentRoot.storage.writeBytes(abs, bytes)
  }

  // After restoring manifests, rebuild the dep-sidecar indices.
  // Manifests are the source of truth; a restore can change which
  // assets and fragments each item references, which would leave the
  // per-edge dep sidecars stale. Easier to rebuild than diff per-item —
  // we have the full set of post-restore manifests on disk.
  if (toWrite.length > 0 || toDelete.length > 0) {
    try {
      const { loadSite } = await import('./site-loader.js')
      const { rebuildAllDepIndices } = await import('./publish-rendered.js')
      const site = await loadSite({ contentRoot, manifest: opts.siteManifest ?? { name: '(history-restore)' } })
      await rebuildAllDepIndices(site, contentRoot.storage, contentRoot.rootPath, {
        flattenStaticPages: opts.flattenStaticPages,
      })
    } catch (err) {
      // Non-fatal: if site config is missing or load fails, dep indices
      // might drift. Reindex CLI recovers.
      // eslint-disable-next-line no-console
      console.warn(`dep-sidecar rebuild after restore failed: ${(err as Error).message}`)
    }
  }

  // Record a new forward revision capturing the restored state. Uses
  // the same snapshot we just wrote — no need to re-read from disk.
  return recordFromSnapshot(history, wanted, {
    operation: 'rollback',
    restoredFrom: revisionId,
    author: opts.author,
    message: opts.message,
    changed: [...toDelete, ...toWrite.map(([path]) => path)],
  })
}

/**
 * Re-record an existing snapshot as a forward revision. Blobs already
 * exist (they're the same content), so the HistoryProvider's exists()
 * check skips the writes — cheap.
 *
 * Items map carries `Uint8Array` because that's what `readBlob`
 * returns. Text and binary blobs round-trip identically — the
 * provider hashes raw bytes either way, so dedup holds.
 */
async function recordFromSnapshot(
  history: HistoryProvider,
  targetSnapshot: ReadonlyMap<string, string>,
  meta: {
    operation: RevisionOperation
    restoredFrom?: string
    author?: string
    message?: string
    changed?: readonly string[]
  },
): Promise<Revision> {
  const items = new Map<string, Uint8Array>()
  for (const [path, hash] of targetSnapshot) {
    items.set(path, await history.readBlob(hash))
  }
  // Where the restore came from, as recordWrite does (Q47).
  const origin = currentOrigin()
  return history.recordRevision({
    operation: meta.operation,
    author: meta.author ?? origin?.author,
    origin: originFields(origin),
    message: meta.message,
    restoredFrom: meta.restoredFrom,
    items,
    changed: meta.changed,
  })
}

// The head's original item spellings are needed to detect legacy deletes.
async function loadHeadRevision(history: HistoryProvider): Promise<RevisionManifest | undefined> {
  const [head] = await history.listRevisions(1)
  return head ? history.readRevision(head.id) : undefined
}
