import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep, win32 } from 'node:path'
import { describe, expect, it, onTestFinished as cleanupAfterTest, vi } from 'vitest'
import { createContentRoot } from '../src/content-root.js'
import { createHistoryProvider } from '../src/history-provider.js'
import { recordWrite, type WrittenItem } from '../src/history-recorder.js'
import { restoreRevision } from '../src/history-restorer.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { runWithOrigin } from '../src/request-origin.js'
import { loadRunPlan, revertRun, type ArchiveOutcome } from '../src/run-revert.js'
import { loadSite } from '../src/site-loader.js'
import { createValidatorRegistry } from '../src/validation/registry.js'
import type { StorageProvider } from '../src/types.js'

const portable = (path: string) => path.replaceAll('\\', '/')
const page = 'pages/home/page.json'
const nativePage = win32.join('pages', 'home', 'page.json')
const otherNativePage = win32.join('pages', 'hello', 'page.json')
const original = '{"template":"page-default","content":{"title":"Before café"}}\n'
const edited = '{"template":"page-default","content":{"title":"After"}}\n'

/**
 * Use Windows path construction and separator aliasing over isolated
 * real files. This covers path identity on other hosts without pretending
 * to test NTFS or changing how the rest of Vitest resolves its paths.
 */
async function fixture(windows: boolean, clean: (fn: () => Promise<void>) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'gazetta-history-paths-'))
  clean(() => rm(dir, { recursive: true, force: true }))
  const physical = createFilesystemProvider(dir)
  const alias =
    <A extends unknown[], T>(fn: (path: string, ...args: A) => Promise<T>) =>
    (path: string, ...args: A) =>
      fn(portable(path), ...args)
  const storage: StorageProvider = windows
    ? {
        ...physical,
        readFile: alias(physical.readFile),
        writeFile: alias(physical.writeFile),
        readDir: alias(physical.readDir),
        exists: alias(physical.exists),
        mkdir: alias(physical.mkdir),
        rm: alias(physical.rm),
        readBytes: alias(physical.readBytes),
        writeBytes: alias(physical.writeBytes),
        readStream: alias(physical.readStream),
        writeStream: alias(physical.writeStream),
      }
    : physical
  const root = createContentRoot(storage)
  const contentRoot = windows ? { ...root, path: (...parts: string[]) => win32.join(...parts) } : root
  return { physical, storage, contentRoot, history: createHistoryProvider({ storage }) }
}

async function runRevertFixture(
  env: Awaited<ReturnType<typeof fixture>>,
  runId: string,
  force: string[] = [],
  archive: (kind: 'page' | 'fragment', name: string) => Promise<ArchiveOutcome> = async () => {
    throw new Error('unexpected archive')
  },
) {
  const { storage, contentRoot, history } = env
  const manifest = { name: 'test' }
  const source = { storage, contentRoot, history, manifest, cache: { invalidatePrefix: async () => 0 } }
  const plan = (await loadRunPlan(source, runId))!
  const outcomes = await revertRun({
    plan,
    force,
    site: await loadSite({ contentRoot, manifest }),
    source,
    principal: { id: 'fixture', role: 'admin', trustMode: 'none', capabilities: [] },
    audit: { record: async () => ({ failed: 0 }) },
    validators: createValidatorRegistry(),
    archive,
  })
  return { plan, outcomes }
}

describe('history path identity on Windows-style storage', () => {
  it('undoes the first edit of an existing page without deleting it', async ({ onTestFinished }) => {
    const { physical, contentRoot, history } = await fixture(true, onTestFinished)
    await physical.mkdir('pages/home')
    await physical.writeFile(page, original)

    const save = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: contentRoot.relative(contentRoot.path('pages', 'home', 'page.json')), content: edited }],
    })
    await contentRoot.storage.writeFile(contentRoot.path(page), edited)
    const [, baseline] = await history.listRevisions(2)
    expect(Object.keys((await history.readRevision(baseline!.id)).snapshot)).toEqual([page])
    const restored = await restoreRevision({ history, contentRoot, revisionId: baseline!.id })

    expect(await physical.exists(page)).toBe(true)
    expect(await physical.readFile(page)).toBe(original)
    expect(Object.keys((await history.readRevision(save.id)).snapshot)).toEqual([page])
    expect(save.items).toEqual([page])
    expect(restored.items).toEqual([page])
  })

  it('uses known target bytes when legacy aliases disagree in the head, and still deletes a real addition', async ({
    onTestFinished,
  }) => {
    const { physical, storage, contentRoot, history } = await fixture(true, onTestFinished)
    const baseline = await history.recordRevision({ operation: 'save', items: new Map([[page, original]]) })
    await history.recordRevision({
      operation: 'save',
      items: new Map([
        [page, original],
        [nativePage, edited],
        [portable(otherNativePage), original],
        [otherNativePage, edited],
      ]),
    })
    await physical.mkdir('pages/home')
    await physical.mkdir('pages/hello')
    await physical.writeFile(page, edited)
    await physical.writeFile(portable(otherNativePage), edited)
    const remove = vi.spyOn(storage, 'rm')

    const restored = await restoreRevision({ history, contentRoot, revisionId: baseline.id })
    expect(await physical.readFile(page)).toBe(original)
    expect(await physical.exists(portable(otherNativePage))).toBe(false)
    expect(remove.mock.calls.map(([p]) => portable(p)).filter(p => p.startsWith('pages/'))).toEqual([
      portable(otherNativePage),
    ])
    expect((await history.readRevision(restored.id)).snapshot).toEqual(
      (await history.readRevision(baseline.id)).snapshot,
    )
    expect(restored.items).toEqual([portable(otherNativePage), page])
  })

  it('rejects conflicting aliases in the requested snapshot before editing content or history', async ({
    onTestFinished,
  }) => {
    const { physical, contentRoot, history } = await fixture(true, onTestFinished)
    const ambiguous = await history.recordRevision({
      operation: 'save',
      items: new Map([
        [page, original],
        [nativePage, edited],
      ]),
    })
    const current = await history.recordRevision({
      operation: 'save',
      items: new Map([
        [page, edited],
        [otherNativePage, edited],
      ]),
    })
    await physical.mkdir('pages/home')
    await physical.mkdir('pages/hello')
    await physical.writeFile(page, edited)
    await physical.writeFile(portable(otherNativePage), edited)

    await expect(restoreRevision({ history, contentRoot, revisionId: ambiguous.id })).rejects.toThrow(page)
    expect(await physical.readFile(page)).toBe(edited)
    expect(await physical.readFile(portable(otherNativePage))).toBe(edited)
    expect((await history.listRevisions()).map(rev => rev.id)).toEqual([current.id, ambiguous.id])
  })

  it('collapses equivalent aliases in a requested snapshot and restores a genuinely absent path', async ({
    onTestFinished,
  }) => {
    const { physical, contentRoot, history } = await fixture(true, onTestFinished)
    const aliased = await history.recordRevision({
      operation: 'save',
      items: new Map([
        [page, original],
        [nativePage, original],
      ]),
    })
    await history.recordRevision({ operation: 'save', items: new Map(), changed: [page] })
    expect(await physical.exists('pages/home')).toBe(false)

    const restored = await restoreRevision({ history, contentRoot, revisionId: aliased.id })
    expect(await physical.readFile(page)).toBe(original)
    expect(Object.keys((await history.readRevision(restored.id)).snapshot)).toEqual([page])
    expect(restored.items).toEqual([page])
  })

  it.each([
    { target: 'deletion', native: false },
    { target: 'deletion', native: true },
    { target: 'older content', native: false },
    { target: 'older content', native: true },
  ])(
    'restores $target without trusting a stale alias at an explicit deletion (native=$native)',
    async ({ target, native }) => {
      const { physical, contentRoot, history } = await fixture(true, cleanupAfterTest)
      await physical.mkdir('pages/home')
      await physical.writeFile(page, original)
      const baseline = await history.recordRevision({ operation: 'save', items: new Map([[page, original]]) })
      // An older Windows save added the native-spelled key to the same
      // snapshot, before a later operation removed one exact spelling.
      await history.recordRevision({
        operation: 'save',
        items: new Map([
          [page, original],
          [nativePage, original],
        ]),
        changed: [nativePage],
      })
      const deletion = await history.recordRevision({
        operation: 'publish',
        items: new Map([[native ? page : nativePage, original]]),
        changed: [native ? nativePage : page],
      })
      await physical.rm(page)

      const undoToDeletion = target === 'deletion'
      if (undoToDeletion) {
        await history.recordRevision({
          operation: 'publish',
          items: new Map([[page, edited]]),
          changed: [page],
        })
        await physical.writeFile(page, edited)
      }

      const result = await restoreRevision({
        history,
        contentRoot,
        revisionId: undoToDeletion ? deletion.id : baseline.id,
      })
      expect(await physical.exists(page)).toBe(!undoToDeletion)
      if (!undoToDeletion) expect(await physical.readFile(page)).toBe(original)
      expect(result.items).toEqual([page])
      const { snapshot } = await history.readRevision(result.id)
      expect(Object.keys(snapshot)).toEqual(undoToDeletion ? [] : [page])
    },
  )

  it.each([false, true])(
    'restores known target bytes instead of skipping a carried head alias (live edit=%s)',
    async editedLive => {
      const { physical, contentRoot, history } = await fixture(true, cleanupAfterTest)
      const wanted = await history.recordRevision({
        operation: 'save',
        items: new Map([
          [page, original],
          [nativePage, original],
        ]),
      })
      await history.recordRevision({
        operation: 'publish',
        items: new Map([[nativePage, original]]),
        changed: [page],
      })
      await history.recordRevision({
        operation: 'save',
        items: new Map([
          [nativePage, original],
          ['note.txt', 'unrelated'],
        ]),
        changed: ['note.txt'],
      })
      await physical.writeFile('note.txt', 'unrelated')
      if (editedLive) {
        await physical.mkdir('pages/home')
        await physical.writeFile(page, edited)
      }

      const restored = await restoreRevision({ history, contentRoot, revisionId: wanted.id })
      expect(await physical.exists(page)).toBe(true)
      expect(await physical.readFile(page)).toBe(original)
      expect(restored.items).toContain(page)
    },
  )

  it('restores a legitimately carried native alias when history did not record a deletion', async ({
    onTestFinished,
  }) => {
    const { physical, contentRoot, history } = await fixture(true, onTestFinished)
    await physical.mkdir('pages/home')
    await physical.writeFile(page, original)
    await history.recordRevision({ operation: 'save', items: new Map([[nativePage, original]]) })
    const prior = await history.recordRevision({
      operation: 'save',
      items: new Map([
        [nativePage, original],
        ['note.txt', 'unrelated'],
      ]),
      changed: ['note.txt'],
    })
    await physical.writeFile('note.txt', 'unrelated')
    await history.recordRevision({
      operation: 'publish',
      items: new Map([
        [page, edited],
        ['note.txt', 'unrelated'],
      ]),
      changed: [page],
    })
    await physical.writeFile(page, edited)

    await restoreRevision({ history, contentRoot, revisionId: prior.id })
    expect(await physical.readFile(page)).toBe(original)
    expect(await physical.readFile('note.txt')).toBe('unrelated')
  })

  it('rejects an older target with contradictory explicitly changed spellings before writing', async ({
    onTestFinished,
  }) => {
    const { physical, contentRoot, history } = await fixture(true, onTestFinished)
    const target = await history.recordRevision({
      operation: 'publish',
      items: new Map([[nativePage, original]]),
      changed: [page, nativePage],
    })
    const head = await history.recordRevision({
      operation: 'publish',
      items: new Map([[page, edited]]),
      changed: [page],
    })
    await physical.mkdir('pages/home')
    await physical.writeFile(page, edited)

    await expect(restoreRevision({ history, contentRoot, revisionId: target.id })).rejects.toThrow(page)
    expect(await physical.readFile(page)).toBe(edited)
    expect(await history.listRevisions(1)).toMatchObject([{ id: head.id }])
  })

  it.each([false, true])(
    'accepts a legacy rollback that deleted an alias then rewrote the file (as head=%s)',
    async asHead => {
      const { physical, contentRoot, history } = await fixture(true, cleanupAfterTest)
      const baseline = await history.recordRevision({ operation: 'save', items: new Map([[page, original]]) })
      await history.recordRevision({ operation: 'publish', items: new Map([[page, edited]]), changed: [page] })
      await history.recordRevision({
        operation: 'save',
        items: new Map([
          [page, edited],
          [nativePage, '{"template":"page-default","content":{"title":"Native edit"}}'],
        ]),
        changed: [nativePage],
      })
      // This is the manifest written by the old delete-then-write restore:
      // it removed the native spelling and rewrote the canonical one.
      const rollback = await history.recordRevision({
        operation: 'rollback',
        restoredFrom: baseline.id,
        items: new Map([[page, original]]),
        changed: [nativePage, page],
      })
      await physical.mkdir('pages/home')
      await physical.writeFile(page, original)
      if (!asHead) {
        await history.recordRevision({
          operation: 'publish',
          items: new Map([[page, edited]]),
          changed: [page],
        })
        await physical.writeFile(page, edited)
      }

      const restored = await restoreRevision({
        history,
        contentRoot,
        revisionId: asHead ? baseline.id : rollback.id,
      })
      expect(await physical.readFile(page)).toBe(original)
      expect(restored.items).toEqual(asHead ? [] : [page])
    },
  )

  it('still rejects an old rollback with two different surviving alias hashes', async ({ onTestFinished }) => {
    const { physical, contentRoot, history } = await fixture(true, onTestFinished)
    const before = await history.recordRevision({ operation: 'save', items: new Map([[page, original]]) })
    const target = await history.recordRevision({
      operation: 'rollback',
      restoredFrom: before.id,
      items: new Map([
        [page, original],
        [nativePage, edited],
      ]),
      changed: [page, nativePage, 'pages\\home/page.json'],
    })
    await physical.mkdir('pages/home')
    await physical.writeFile(page, edited)

    await expect(restoreRevision({ history, contentRoot, revisionId: target.id })).rejects.toThrow(page)
    expect(await physical.readFile(page)).toBe(edited)
    expect(await history.listRevisions(1)).toMatchObject([{ id: target.id }])
  })

  it('deletes a live leftover when the previous publish recorded its deletion before an unsuccessful rm', async ({
    onTestFinished,
  }) => {
    const { physical, storage, contentRoot, history } = await fixture(true, onTestFinished)
    const empty = await history.recordRevision({ operation: 'save', items: new Map() })
    await history.recordRevision({
      operation: 'save',
      items: new Map([
        [page, original],
        [nativePage, original],
      ]),
    })
    await history.recordRevision({
      operation: 'publish',
      items: new Map([[nativePage, original]]),
      changed: [page],
    })
    // The publish recorded before performing its deletion, so the file
    // can still exist even though the head says the given path is gone.
    await physical.mkdir('pages/home')
    await physical.writeFile(page, original)
    const remove = vi.spyOn(storage, 'rm')

    const restored = await restoreRevision({ history, contentRoot, revisionId: empty.id })
    expect(await physical.exists(page)).toBe(false)
    expect(restored.items).toEqual([page])
    expect(remove.mock.calls.filter(([path]) => portable(path) === page)).toHaveLength(1)
  })

  it.each([
    { name: 'ambiguous', conflict: true, status: 'skipped-failed' },
    { name: 'unambiguous backslash-only', conflict: false, status: 'reverted' },
  ])('handles an $name pre-run snapshot without choosing a stale hash', async ({ conflict, status }) => {
    const { physical, storage, contentRoot, history } = await fixture(true, cleanupAfterTest)
    await physical.mkdir('pages/home')
    await physical.writeFile(page, edited)
    const priorItems = new Map([[nativePage, edited]])
    if (conflict) priorItems.set(page, original)
    await history.recordRevision({ operation: 'save', items: priorItems })
    const run = '{"template":"page-default","content":{"title":"Agent edit"}}'
    await runWithOrigin({ channel: 'token', author: 'agent', runId: 'new-run' }, () =>
      recordWrite({ history, contentRoot, operation: 'save', items: [{ path: nativePage, content: run }] }),
    )
    await physical.writeFile(page, run)

    const manifest = { name: 'test' }
    const source = { storage, contentRoot, history, manifest, cache: { invalidatePrefix: async () => 0 } }
    const plan = (await loadRunPlan(source, 'new-run'))!
    expect(plan).toHaveLength(1)
    expect(plan[0]).toMatchObject({ item: 'pages.home', path: page, changed: false })
    const outcome = await revertRun({
      plan,
      force: ['pages.home'],
      site: await loadSite({ contentRoot, manifest }),
      source,
      principal: { id: 'fixture', role: 'admin', trustMode: 'none', capabilities: [] },
      audit: { record: async () => ({ failed: 0 }) },
      validators: createValidatorRegistry(),
      archive: async () => {
        throw new Error('unexpected archive')
      },
    })
    expect(outcome[0]?.outcome.status).toBe(status)
    expect(JSON.parse(await physical.readFile(page))).toEqual(JSON.parse(conflict ? run : edited))
  })

  it.each([false, true])('records WrittenItem getters (wrapped provider=%s)', async wrap => {
    const { contentRoot, history } = await fixture(true, cleanupAfterTest)
    // These fields are on the prototype, not enumerable object keys. Public
    // WrittenItem is structural and can be implemented by computed getters.
    class Write implements WrittenItem {
      constructor(private bytes: string | null) {}
      get path() {
        return nativePage
      }
      get content() {
        return this.bytes
      }
      get created() {
        return this.bytes !== null
      }
    }
    const provider = wrap ? { ...history } : history
    const save = await recordWrite({
      history: provider,
      contentRoot,
      operation: 'save',
      items: [new Write(original)],
    })
    expect(save.items).toEqual([page])
    expect(save.created).toEqual([page])
    const { snapshot } = await history.readRevision(save.id)
    expect(new TextDecoder().decode(await history.readBlob(snapshot[page]!))).toBe(original)

    const next = await recordWrite({
      history: provider,
      contentRoot,
      operation: 'save',
      items: [new Write(null)],
    })
    expect((await history.readRevision(next.id)).snapshot).not.toHaveProperty(page)
  })

  it('records logical selectors for translated page and fragment runs in safe filenames', async ({
    onTestFinished,
  }) => {
    const { physical, storage, contentRoot, history } = await fixture(true, onTestFinished)
    const writes = vi.spyOn(storage, 'writeFile')
    const record = await runWithOrigin({ channel: 'token', author: 'agent', runId: 'localized' }, () =>
      recordWrite({
        history,
        contentRoot,
        operation: 'save',
        items: [
          { path: win32.join('pages', 'home', 'page.fr.json'), content: original, created: true },
          { path: win32.join('fragments', 'header', 'fragment.fr.json'), content: '{"template":"header"}' },
        ],
      }),
    )

    const directory = '.gazetta/history/runs/localized/items'
    const names = (await physical.readDir(directory)).map(entry => entry.name)
    expect(names).toHaveLength(2)
    expect(names.every(name => !name.includes(':'))).toBe(true)
    expect(
      writes.mock.calls.filter(([path]) => portable(path).startsWith(directory + '/')).map(([path]) => portable(path)),
    ).toHaveLength(2)
    expect(await history.runs!.listItems('localized')).toEqual(['fragments.header:fr', 'pages.home:fr'])
    expect(await history.runs!.listRevisions('localized')).toEqual([record.id])
  })

  it('keeps readable Unicode in a valid translated item index filename', async ({ onTestFinished }) => {
    const { physical, contentRoot, history } = await fixture(true, onTestFinished)
    const name = '中文'.repeat(16)
    const revision = await runWithOrigin({ channel: 'token', author: 'agent', runId: 'unicode' }, () =>
      recordWrite({
        history,
        contentRoot,
        operation: 'save',
        items: [{ path: win32.join('pages', name, 'page.fr.json'), content: original }],
      }),
    )

    const leaves = await physical.readDir('.gazetta/history/runs/unicode/items')
    expect(leaves).toHaveLength(1)
    expect(leaves[0]!.name).toContain(name)
    expect(leaves[0]!.name).not.toContain(':')
    expect(await history.runs!.listItems('unicode')).toEqual(['pages.' + name + ':fr'])
    expect(await history.runs!.listRevisions('unicode')).toEqual([revision.id])
  })

  it('archives a page created before the upgrade and edited in the same run after it', async ({ onTestFinished }) => {
    const env = await fixture(true, onTestFinished)
    const { physical, contentRoot, history } = env
    const origin = { channel: 'token' as const, author: 'agent', runId: 'same-run' }
    await history.recordRevision({
      operation: 'save',
      origin,
      items: new Map([[nativePage, original]]),
      changed: [nativePage],
      created: [nativePage],
    })
    await physical.mkdir('pages/home')
    await physical.writeFile(page, original)
    await runWithOrigin(origin, () =>
      recordWrite({ history, contentRoot, operation: 'save', items: [{ path: nativePage, content: edited }] }),
    )
    await physical.writeFile(page, edited)

    const archive = vi.fn(async (_kind: 'page' | 'fragment', _name: string) => {
      await physical.rm(page)
      return { ok: true } as const
    })
    const { plan, outcomes } = await runRevertFixture(env, origin.runId, [], archive)

    expect(plan[0]).toMatchObject({ item: 'pages.home', created: true, changed: false })
    expect(outcomes[0]?.outcome.status).toBe('archived')
    expect(archive).toHaveBeenCalledExactlyOnceWith('page', 'home')
    expect(await physical.exists(page)).toBe(false)
  })

  it('matches the indexed revision id rather than a stale id in its manifest', async ({ onTestFinished }) => {
    const { physical, storage, contentRoot, history } = await fixture(true, onTestFinished)
    await history.recordRevision({ operation: 'save', items: new Map([[page, original]]) })
    const run = await history.recordRevision({
      operation: 'save',
      origin: { channel: 'token', runId: 'indexed' },
      changed: [page],
      items: new Map([[page, edited]]),
    })
    await physical.mkdir('pages/home')
    await physical.writeFile(page, edited)
    const wrapped = {
      ...history,
      async readRevision(id: string) {
        const revision = await history.readRevision(id)
        return id === run.id ? { ...revision, id: 'stale-body-id' } : revision
      },
    }
    const source = {
      storage,
      contentRoot,
      history: wrapped,
      manifest: { name: 'test' },
      cache: { invalidatePrefix: async () => 0 },
    }
    expect(await loadRunPlan(source, 'indexed')).toMatchObject([{ item: 'pages.home', changed: false }])
  })

  it.each([false, true])(
    'does not resurrect a later deletion from a conflicting run snapshot (force=%s)',
    async force => {
      const env = await fixture(true, cleanupAfterTest)
      const { physical, history } = env
      const sibling = portable(otherNativePage)
      await physical.mkdir('pages/home')
      await physical.mkdir('pages/hello')
      await physical.writeFile(page, original)
      await physical.writeFile(sibling, original)
      await history.recordRevision({
        operation: 'save',
        items: new Map([
          [page, original],
          [nativePage, original],
          [sibling, original],
        ]),
      })
      await history.recordRevision({
        operation: 'publish',
        origin: { channel: 'token', runId: 'legacy-publish' },
        items: new Map([
          [page, edited],
          [nativePage, original],
          [sibling, edited],
        ]),
        changed: [page, sibling],
      })
      await physical.writeFile(page, edited)
      await physical.writeFile(sibling, edited)
      await physical.rm(page)
      const { plan, outcomes } = await runRevertFixture(env, 'legacy-publish', force ? ['pages.home'] : [])

      expect(await physical.exists(page)).toBe(false)
      expect(outcomes.find(result => result.item === 'pages.home')?.outcome.status).toBe('skipped-failed')
      expect(plan.find(item => item.item === 'pages.home')).toMatchObject({ after: undefined, historyConflict: true })
      expect(outcomes.find(result => result.item === 'pages.hello')?.outcome.status).toBe('reverted')
      expect(JSON.parse(await physical.readFile(sibling))).toEqual(JSON.parse(original))
    },
  )

  it.each([false, true])(
    'correctly reverts a legacy run that actually deleted the page (native spelling=%s)',
    async native => {
      const env = await fixture(true, cleanupAfterTest)
      const { physical, history } = env
      await physical.mkdir('pages/home')
      await physical.writeFile(page, original)
      await history.recordRevision({
        operation: 'save',
        items: new Map([
          [page, original],
          [nativePage, original],
        ]),
      })
      const origin = { channel: 'token' as const, runId: 'legacy-removal' }
      if (native) {
        // An earlier slash-spelled publish in the same run indexed the
        // item; the old Windows-native deletion itself didn't index it.
        await history.recordRevision({
          operation: 'publish',
          origin,
          items: new Map([
            [page, original],
            [nativePage, original],
          ]),
          changed: [page],
        })
      }
      await history.recordRevision({
        operation: 'publish',
        origin,
        // Old publish deleted the exact key it named, leaving the other
        // spelling of the same file in the saved snapshot by mistake.
        items: new Map([[native ? page : nativePage, original]]),
        changed: [native ? nativePage : page],
      })
      await physical.rm(page)

      const { plan, outcomes } = await runRevertFixture(env, 'legacy-removal')
      expect(outcomes[0]?.outcome.status).toBe('reverted')
      expect(plan[0]).toMatchObject({ item: 'pages.home', after: null, changed: false })
      expect(JSON.parse(await physical.readFile(page))).toEqual(JSON.parse(original))
    },
  )

  it.each([false, true])('does not restore a stale alias from before the run (carried=%s)', async carried => {
    const env = await fixture(true, cleanupAfterTest)
    const { physical, contentRoot, history } = env
    await physical.mkdir('pages/home')
    await physical.writeFile(page, original)
    await history.recordRevision({
      operation: 'save',
      items: new Map([
        [page, original],
        [nativePage, original],
      ]),
    })
    await history.recordRevision({
      operation: 'publish',
      items: new Map([[nativePage, original]]),
      changed: [page],
    })
    await physical.rm(page)
    if (carried) {
      // A later old revision didn't touch this page, but carried forward
      // the stale alias, without the earlier explicit deletion evidence.
      await history.recordRevision({
        operation: 'save',
        items: new Map([
          [nativePage, original],
          ['note.txt', 'unrelated'],
        ]),
        changed: ['note.txt'],
      })
    }
    const origin = { channel: 'token' as const, author: 'agent', runId: 'new-publish' }
    await runWithOrigin(origin, () =>
      // A publish doesn't claim it created the file, even if this copy
      // happened to be the first live one after a removal.
      recordWrite({ history, contentRoot, operation: 'publish', items: [{ path: page, content: edited }] }),
    )
    await physical.writeFile(page, edited)

    const { plan, outcomes } = await runRevertFixture(env, origin.runId, ['pages.home'])
    expect(await physical.readFile(page)).toBe(edited)
    expect(plan[0]).toMatchObject({ item: 'pages.home', before: undefined, created: false })
    expect(outcomes[0]?.outcome.status).toBe('skipped-failed')
  })

  it.each([
    { name: 'replacement', content: edited },
    { name: 'deletion', content: null },
  ])('preserves unrelated legacy aliases until an explicit $name', async ({ content }) => {
    const { contentRoot, history } = await fixture(true, cleanupAfterTest)
    const prior = await history.recordRevision({
      operation: 'save',
      items: new Map([
        [page, original],
        [nativePage, edited],
      ]),
    })
    const opts = { history, contentRoot, operation: 'save' as const }
    const unrelated = await recordWrite({ ...opts, items: [{ path: 'unrelated.txt', content: 'hello' }] })
    const oldSnapshot = (await history.readRevision(prior.id)).snapshot
    const carried = (await history.readRevision(unrelated.id)).snapshot
    expect(carried[page]).toBe(oldSnapshot[page])
    expect(carried[nativePage]).toBe(oldSnapshot[nativePage])

    const next = await recordWrite({ ...opts, items: [{ path: nativePage, content }] })
    const { snapshot } = await history.readRevision(next.id)
    expect(next.items).toEqual([page])
    expect(Object.keys(snapshot).sort()).toEqual(content === null ? ['unrelated.txt'] : [page, 'unrelated.txt'])
    if (content !== null) {
      expect(new TextDecoder().decode(await history.readBlob(snapshot[page]!))).toBe(content)
    }
  })
})

it.skipIf(sep === '\\')(
  'keeps a literal backslash in a POSIX filename distinct from a slash',
  async ({ onTestFinished }) => {
    const { physical, contentRoot, history } = await fixture(false, onTestFinished)
    const baseline = await history.recordRevision({ operation: 'save', items: new Map([[page, original]]) })
    const save = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: nativePage, content: edited }],
    })
    await physical.mkdir('pages/home')
    await physical.writeFile(page, original)
    await physical.writeFile(nativePage, edited)
    expect(Object.keys((await history.readRevision(save.id)).snapshot).sort()).toEqual([nativePage, page].sort())

    await restoreRevision({ history, contentRoot, revisionId: baseline.id })
    expect(await physical.readFile(page)).toBe(original)
    expect(await physical.exists(nativePage)).toBe(false)
  },
)

it.skipIf(sep === '\\')(
  'keeps a valid POSIX literal even when its alternate path is invalid',
  async ({ onTestFinished }) => {
    const { physical, contentRoot, history } = await fixture(false, onTestFinished)
    const literal = 'artifact\\..\\..'
    await physical.writeFile(literal, original)
    const baseline = await history.recordRevision({ operation: 'save', items: new Map([[literal, original]]) })
    const next = await recordWrite({
      history,
      contentRoot,
      operation: 'save',
      items: [{ path: literal, content: edited }],
    })
    await physical.writeFile(literal, edited)
    expect(Object.keys((await history.readRevision(next.id)).snapshot)).toEqual([literal])

    await restoreRevision({ history, contentRoot, revisionId: baseline.id })
    expect(await physical.readFile(literal)).toBe(original)
  },
)
