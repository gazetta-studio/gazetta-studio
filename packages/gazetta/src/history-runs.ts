/**
 * The per-run index: which items and revisions an agent run wrote
 * (design-agent-access.md Q48). Files inside history's own folder, so
 * the index exists only where history does and goes with it:
 *
 *   {history}/runs/{runId}/items/{encoded item}     one per item the run touched
 *   {history}/runs/{runId}/revisions/{revisionId}   one per revision the run wrote
 *
 * Logical item names match the other sidecars: `pages.home`,
 * `fragments.header`, `assets.hero`, with `:<locale>` for a language
 * version (`pages.home:fr`). Paths that aren't an item's manifest
 * (asset bytes, `site.config.ts`) aren't indexed; the run's revisions,
 * which list every path they wrote, cover them. Localized names are
 * escaped again for disk because a colon isn't a Windows filename.
 * Normal entries are empty; a long escaped name uses a fixed-size hash
 * filename and stores the original selector in its contents.
 *
 * Nothing rebuilds this index from history: it is written with each
 * revision, and drift is a bug, not something a reindex should paper
 * over.
 *
 * Per-edge files, no aggregate: two instances writing for the same run
 * write the same entries, regardless of what else the run has touched.
 */
import { createHash } from 'node:crypto'
import { encodeRefName } from './hash.js'
import { isRunId } from './request-origin.js'
import { StorageConditionalFailedError } from './storage-errors.js'
import type { StorageProvider } from './types.js'

const ITEM_MANIFEST = /^(pages|fragments)\/(.+)\/(?:page|fragment)(?:\.([^/.]+))?\.json$/
const ASSET_MANIFEST = /^assets\/([^.]+)\.asset(?:\.([^/]+))?\.json$/

/**
 * The index entry for a content path, or null when the path isn't an
 * item's manifest. A dotted name can't be encoded (dots are reserved);
 * such a path isn't indexed either.
 */
export function runItemName(path: string): string | null {
  const item = ITEM_MANIFEST.exec(path)
  const asset = item ? null : ASSET_MANIFEST.exec(path)
  const match = item ?? asset
  if (!match) return null
  const [kind, name, selector] = item ? [item[1], item[2], item[3]] : ['assets', asset![1], asset![2]]
  if (name!.includes('.')) return null
  return `${kind}.${encodeRefName(name!)}${selector ? `:${selector}` : ''}`
}

// Tracked legacy files always start with their kind, e.g. "pages.".
// A leading "~" cannot be produced by runItemName, whatever the slug.
const LOCALIZED_ITEM_PREFIX = '~'
// Existing escaped files start with "~pages.", "~fragments." or "~assets.".
const HASHED_ITEM_PREFIX = '~sha256-'
const HASHED_ITEM_NAME = /^~sha256-[0-9a-f]{64}$/
// Leave room for write-file-atomic to append "." and a decimal uint32
// to the filename component (at most 11 bytes of a 255-byte limit).
const MAX_ITEM_FILENAME_BYTES = 255 - 11

function isLocalizedItemName(item: unknown): item is string {
  return typeof item === 'string' && /^(pages|fragments|assets)\./.test(item) && item.includes(':')
}

function itemFilename(item: string): string {
  // Keep Unicode in its original form so ordinary localized slugs do
  // not expand beyond the filesystem's per-component byte limit.
  return item.includes(':') ? LOCALIZED_ITEM_PREFIX + item.replaceAll('%', '%25').replaceAll(':', '%3A') : item
}

function itemFromFilename(name: string): string {
  if (!name.startsWith(LOCALIZED_ITEM_PREFIX)) return name
  const item = name.slice(LOCALIZED_ITEM_PREFIX.length).replace(/%(25|3A)/g, (_, code) => (code === '25' ? '%' : ':'))
  return isLocalizedItemName(item) && itemFilename(item) === name ? item : name
}

function hashedItemFilename(body: string): string {
  return HASHED_ITEM_PREFIX + createHash('sha256').update(body).digest('hex')
}

export interface RunIndex {
  /** Record that `revisionId` belongs to `runId` and wrote `paths`. */
  record(runId: string, revisionId: string, paths: readonly string[]): Promise<void>
  /** Encoded items the run touched, sorted. */
  listItems(runId: string): Promise<string[]>
  /** Revision ids the run wrote, unsorted. */
  listRevisions(runId: string): Promise<string[]>
  /** Run ids that have an index folder. */
  listRuns(): Promise<string[]>
  /** Remove the run's folder. */
  deleteRun(runId: string): Promise<void>
}

/** The run index under `historyRoot` (`.gazetta/history` by default). */
export function createRunIndex(storage: StorageProvider, historyRoot: string): RunIndex {
  const runsRoot = `${historyRoot}/runs`
  const runPath = (runId: string): string => {
    if (!isRunId(runId)) throw new Error(`invalid run id "${runId}"`)
    return `${runsRoot}/${runId}`
  }

  async function touch(dir: string, name: string): Promise<void> {
    await storage.mkdir(dir)
    await storage.writeFile(`${dir}/${name}`, '')
  }

  async function itemWasRemoved(dir: string, name: string): Promise<boolean> {
    if ((await storage.exists(`${dir}/${name}`)) !== false) return false
    // Some providers' existence probes can miss an unreadable object.
    // Confirm from its listing; on a missing directory confirm that too.
    try {
      return !(await storage.readDir(dir)).some(entry => entry.name === name)
    } catch {
      return (await storage.exists(dir)) === false
    }
  }

  async function readHashedBody(dir: string, name: string): Promise<string | null> {
    try {
      return await storage.readFile(`${dir}/${name}`)
    } catch (error) {
      // Retention can remove a run between a listing and fetching an
      // entry, or between a failed create-if-absent and fetching its body.
      if (await itemWasRemoved(dir, name).catch(() => false)) return null
      throw error
    }
  }

  async function recordItem(run: string, item: string): Promise<void> {
    const dir = `${run}/items`
    const filename = itemFilename(item)
    if (!item.includes(':') || Buffer.byteLength(filename) <= MAX_ITEM_FILENAME_BYTES) return touch(dir, filename)

    const body = JSON.stringify(item)
    const hashedName = hashedItemFilename(body)
    const path = `${dir}/${hashedName}`
    await storage.mkdir(dir)
    for (let attempt = 0; ; attempt++) {
      try {
        await storage.writeFile(path, body, { ifNoneMatch: '*' })
        return
      } catch (error) {
        if (!(error instanceof StorageConditionalFailedError)) throw error
        const existing = await readHashedBody(dir, hashedName)
        if (existing === body) return
        // Never replace a different selector (or corrupt metadata) at this key.
        if (existing !== null) throw new Error(`Conflicting run item at ${path}`, { cause: error })
        // Retry only a verified missing edge once. Do not intentionally
        // recreate a run that retention has already removed.
        if (attempt > 0 || !(await storage.exists(run))) {
          throw new Error(`Run item disappeared while recording ${path}`, { cause: error })
        }
      }
    }
  }

  async function readHashedItem(dir: string, name: string): Promise<string | null> {
    // Ignore unfinished atomic writes and other non-entries in this namespace.
    if (!HASHED_ITEM_NAME.test(name)) return null
    const body = await readHashedBody(dir, name)
    if (body === null || hashedItemFilename(body) !== name) return null
    try {
      const item: unknown = JSON.parse(body)
      return isLocalizedItemName(item) ? item : null
    } catch {
      return null
    }
  }

  async function names(dir: string): Promise<string[]> {
    if (!(await storage.exists(dir))) return []
    return (await storage.readDir(dir)).filter(e => !e.isDirectory).map(e => e.name)
  }

  return {
    async record(runId, revisionId, paths) {
      const run = runPath(runId)
      const items = new Set(paths.map(runItemName).filter((n): n is string => n !== null))
      for (const item of items) await recordItem(run, item)
      await touch(`${run}/revisions`, revisionId)
    },
    async listItems(runId) {
      const dir = `${runPath(runId)}/items`
      const items = new Set<string>()
      for (const name of await names(dir)) {
        const item = name.startsWith(HASHED_ITEM_PREFIX) ? await readHashedItem(dir, name) : itemFromFilename(name)
        if (item !== null) items.add(item)
      }
      return [...items].sort()
    },
    async listRevisions(runId) {
      return names(`${runPath(runId)}/revisions`)
    },
    async listRuns() {
      if (!(await storage.exists(runsRoot))) return []
      return (await storage.readDir(runsRoot)).filter(e => e.isDirectory && isRunId(e.name)).map(e => e.name)
    },
    async deleteRun(runId) {
      await storage.rm(runPath(runId))
    },
  }
}
