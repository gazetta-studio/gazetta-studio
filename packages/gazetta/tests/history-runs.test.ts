/**
 * The per-run index (design-agent-access.md Q48) and retention that
 * counts a run as one entry (Q51).
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createContentRoot } from '../src/content-root.js'
import { createHistoryProvider, groupIntoEntries } from '../src/history-provider.js'
import { recordWrite } from '../src/history-recorder.js'
import { createRunIndex, runItemName } from '../src/history-runs.js'
import { isSafeItemName } from '../src/item-name.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { runWithOrigin } from '../src/request-origin.js'
import { loadRunPlan } from '../src/run-revert.js'
import { removeSensitiveState } from '../src/state-remove.js'
import { StorageConditionalFailedError } from '../src/storage-errors.js'
import { memoryStorage } from './_helpers/memory-storage.js'

const ROOT = '.gazetta/history'
const LONG_PAGE = 'pages/' + 'a'.repeat(117) + '/' + 'b'.repeat(117) + '/page.fr.json'

describe('runItemName', () => {
  it.each([
    ['pages/home/page.json', 'pages.home'],
    ['pages/home/page.fr.json', 'pages.home:fr'],
    ['pages/blog/[slug]/page.json', 'pages.blog.[slug]'],
    ['pages/about/team/page.json', 'pages.about.team'],
    ['fragments/header/fragment.json', 'fragments.header'],
    ['fragments/header/fragment.ar.json', 'fragments.header:ar'],
    ['assets/hero.asset.json', 'assets.hero'],
    ['assets/hero.asset.fr.json', 'assets.hero:fr'],
    ['assets/hero.asset.fr.dark.json', 'assets.hero:fr.dark'],
  ])('%s → %s', (path, name) => {
    expect(runItemName(path)).toBe(name)
  })

  it.each([
    'assets/hero-a3b2c1d4.jpg',
    'assets/hero-a3b2c1d4-400w.jpg',
    'site.config.ts',
    'pages/home/hero/index.html',
  ])('%s is not an item', path => {
    expect(runItemName(path)).toBeNull()
  })
})

describe('the run index', () => {
  it('lists each item once and every revision', async () => {
    const index = createRunIndex(memoryStorage(), ROOT)
    await index.record('r1', 'rev-1-1-aaaaaaaa', ['pages/home/page.json', 'assets/hero-a3b2c1d4.jpg'])
    await index.record('r1', 'rev-2-1-bbbbbbbb', ['pages/about/page.json'])
    await index.record('r1', 'rev-3-1-cccccccc', ['pages/home/page.json', 'pages/home/page.fr.json'])
    expect(await index.listItems('r1')).toEqual(['pages.about', 'pages.home', 'pages.home:fr'])
    expect((await index.listRevisions('r1')).sort()).toEqual([
      'rev-1-1-aaaaaaaa',
      'rev-2-1-bbbbbbbb',
      'rev-3-1-cccccccc',
    ])
    expect(await index.listRuns()).toEqual(['r1'])
  })

  it('two instances writing the same entries leave one file each, without errors', async () => {
    const storage = memoryStorage()
    const a = createRunIndex(storage, ROOT)
    const b = createRunIndex(storage, ROOT)
    await Promise.all([
      a.record('r1', 'rev-1-1-aaaaaaaa', ['pages/home/page.json']),
      b.record('r1', 'rev-1-1-aaaaaaaa', ['pages/home/page.json']),
    ])
    expect([...storage.dump().keys()].filter(k => k.startsWith(`${ROOT}/runs/`)).sort()).toEqual([
      `${ROOT}/runs/r1/items/pages.home`,
      `${ROOT}/runs/r1/revisions/rev-1-1-aaaaaaaa`,
    ])
  })

  it('merges legacy colon filenames with the filesystem-safe index entries without a name collision', async () => {
    const storage = memoryStorage()
    const index = createRunIndex(storage, ROOT)
    const items = `${ROOT}/runs/r1/items`
    await storage.mkdir(items)
    await storage.writeFile(`${items}/pages.home:fr`, '')
    await storage.writeFile(`${items}/fragments.header:ar`, '')
    await storage.writeFile(`${items}/pages.home%3Afr`, '')
    await storage.writeFile(`${items}/pages.home%3A:fr`, '')
    const expected = ['fragments.header:ar', 'pages.home%3A:fr', 'pages.home%3Afr', 'pages.home:fr']
    expect(await index.listItems('r1')).toEqual(expected)

    await index.record('r1', 'rev-1-1-aaaaaaaa', [
      'pages/home/page.fr.json',
      'fragments/header/fragment.ar.json',
      'pages/home%3A/page.fr.json',
    ])
    expect(await index.listItems('r1')).toEqual(expected)
    const names = (await storage.readDir(items)).map(entry => entry.name)
    expect(names).toHaveLength(7)
    for (const name of names.filter(name => !name.includes(':') && name !== 'pages.home%3Afr')) {
      await storage.rm(`${items}/${name}`)
    }
    expect(await index.listItems('r1')).toEqual(expected)
  })

  it('records a valid nested localized file whose escaped name exceeds the atomic write budget', async ({
    onTestFinished,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'gazetta-long-run-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const storage = createFilesystemProvider(dir)
    const contentRoot = createContentRoot(storage)
    const history = createHistoryProvider({ storage })
    const name = ['a'.repeat(117), 'b'.repeat(117)].join('/')
    expect(isSafeItemName(name)).toBe(true)
    const path = 'pages/' + name + '/page.fr.json'
    const item = runItemName(path)!
    expect(Buffer.byteLength(item)).toBe(244)
    expect(Buffer.byteLength('~' + item.replace(':', '%3A'))).toBe(247)

    const itemsDir = ROOT + '/runs/real/items'
    if (process.platform !== 'win32') {
      // The legacy 244-byte basename fits the filesystem's atomic
      // temporary name too. Its literal colon is only valid outside Windows.
      await storage.mkdir(itemsDir)
      await storage.writeFile(itemsDir + '/' + item, '')
      expect(await history.runs!.listItems('real')).toEqual([item])
    }

    const original = '{"template":"page-default","content":{"title":"Avant"}}'
    const edited = '{"template":"page-default","content":{"title":"Après"}}'
    await history.recordRevision({ operation: 'save', items: new Map([[path, original]]) })
    await storage.mkdir('pages/' + name)
    await storage.writeFile(path, original)
    const revision = await runWithOrigin({ channel: 'token', author: 'agent', runId: 'real' }, () =>
      recordWrite({ history, contentRoot, operation: 'save', items: [{ path, content: edited }] }),
    )
    await storage.writeFile(path, edited)

    expect((await storage.readDir(itemsDir)).map(entry => entry.name)).toContainEqual(
      expect.stringMatching(/^~sha256-[0-9a-f]{64}$/),
    )
    expect(await history.runs!.listItems('real')).toEqual([item])
    expect(await history.runs!.listRevisions('real')).toEqual([revision.id])
    const source = {
      storage,
      contentRoot,
      history,
      manifest: { name: 'test' },
      cache: { invalidatePrefix: async () => 0 },
    }
    expect(await loadRunPlan(source, 'real')).toMatchObject([{ item, path, name, locale: 'fr', changed: false }])
  })

  it('keeps an escaped name at the byte budget as an ordinary zero-byte entry', async () => {
    const storage = memoryStorage()
    const index = createRunIndex(storage, ROOT)
    const path = 'pages/' + 'a'.repeat(115) + '/' + 'b'.repeat(116) + '/page.fr.json'
    const item = runItemName(path)!
    const escaped = '~' + item.replace(':', '%3A')
    expect(Buffer.byteLength(escaped)).toBe(244)
    await index.record('edge', 'rev-1-1-aaaaaaaa', [path])
    const read = vi.spyOn(storage, 'readFile')
    expect(await index.listItems('edge')).toEqual([item])
    expect(read).not.toHaveBeenCalled()
    expect(await storage.readFile(ROOT + '/runs/edge/items/' + escaped)).toBe('')
  })

  it('deduplicates long Unicode and percent selectors across raw, escaped and hash filenames', async () => {
    const storage = memoryStorage()
    const a = createRunIndex(storage, ROOT)
    const b = createRunIndex(storage, ROOT)
    const paths = [
      'pages/' + '中文'.repeat(23) + '/' + '页面'.repeat(23) + '/page.fr.json',
      'fragments/' + 'ref%'.repeat(42) + '/' + 'hero'.repeat(10) + '/fragment.ar.json',
    ]
    const dir = ROOT + '/runs/mixed/items'
    const items = paths.map(path => runItemName(path)!)
    const short = 'pages.home:fr'
    await storage.mkdir(dir)
    for (const item of items) {
      const escaped = '~' + item.replaceAll('%', '%25').replaceAll(':', '%3A')
      expect(Buffer.byteLength(escaped)).toBeGreaterThan(244)
      // Object storage may have written both previous formats without
      // any 255-byte filename restriction.
      await storage.writeFile(dir + '/' + item, '')
      await storage.writeFile(dir + '/' + escaped, '')
    }

    await Promise.all([
      a.record('mixed', 'rev-1-1-aaaaaaaa', [...paths, 'pages/home/page.fr.json']),
      b.record('mixed', 'rev-1-1-aaaaaaaa', paths),
    ])
    const hashed = (await storage.readDir(dir)).filter(entry => /^~sha256-[0-9a-f]{64}$/.test(entry.name))
    expect(hashed).toHaveLength(2)
    expect(await a.listItems('mixed')).toEqual([...items, short].sort())
    expect(await b.listRevisions('mixed')).toEqual(['rev-1-1-aaaaaaaa'])
    const read = vi.spyOn(storage, 'readFile')
    for (const entry of (await storage.readDir(dir)).map(entry => entry.name)) {
      if (!hashed.some(file => file.name === entry)) await storage.rm(dir + '/' + entry)
    }
    expect(await b.listItems('mixed')).toEqual([...items].sort())
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does not return or overwrite a mismatched hash entry', async () => {
    const storage = memoryStorage()
    const index = createRunIndex(storage, ROOT)
    const path = LONG_PAGE
    const dir = ROOT + '/runs/conflict/items'
    await index.record('conflict', 'rev-1-1-aaaaaaaa', [
      path,
      'pages/home/page.fr.json',
      'pages/~sha256-example/page.json',
    ])
    const hash = (await storage.readDir(dir)).find(entry => /^~sha256-[0-9a-f]{64}$/.test(entry.name))!
    const key = dir + '/' + hash.name
    const mismatched = JSON.stringify('pages.someone-else:fr')
    await storage.writeFile(key, mismatched)
    await storage.writeFile(key + '.123.tmp', mismatched)
    expect(await index.listItems('conflict')).toEqual(['pages.home:fr', 'pages.~sha256-example'])
    await expect(index.record('conflict', 'rev-2-1-bbbbbbbb', [path])).rejects.toThrow(/conflicting run item/i)
    expect(await storage.readFile(key)).toBe(mismatched)
    expect(await index.listRevisions('conflict')).toEqual(['rev-1-1-aaaaaaaa'])
  })

  it('ignores a long entry whose run is evicted after it was listed', async () => {
    const storage = memoryStorage()
    const index = createRunIndex(storage, ROOT)
    await index.record('retired', 'rev-1-1-aaaaaaaa', [LONG_PAGE])
    const readDir = storage.readDir
    vi.spyOn(storage, 'readDir').mockImplementation(async path => {
      const entries = await readDir(path)
      if (path === ROOT + '/runs/retired/items') await index.deleteRun('retired')
      return entries
    })

    expect(await index.listItems('retired')).toEqual([])
    expect(await index.listRuns()).toEqual([])
  })

  it.each(['present', 'failed probe', 'false probe but still listed'])(
    'surfaces a body read failure unless absence is confirmed (%s)',
    async probe => {
      const storage = memoryStorage()
      const index = createRunIndex(storage, ROOT)
      await index.record('io', 'rev-1-1-aaaaaaaa', [LONG_PAGE])
      const failure = new Error('body read failed')
      vi.spyOn(storage, 'readFile').mockRejectedValueOnce(failure)
      if (probe !== 'present') {
        const exists = storage.exists
        vi.spyOn(storage, 'exists').mockImplementation(path => {
          if (path.includes('/~sha256-')) {
            return probe === 'failed probe'
              ? Promise.reject(new Error('existence check failed'))
              : Promise.resolve(false)
          }
          return exists(path)
        })
      }
      await expect(index.listItems('io')).rejects.toBe(failure)
    },
  )

  it.each([false, true])(
    'retries a vanished conditional entry at most once in a live run (repeated=%s)',
    async repeat => {
      const storage = memoryStorage()
      const index = createRunIndex(storage, ROOT)
      await index.record('active', 'rev-1-1-aaaaaaaa', ['pages/home/page.fr.json'])
      const write = storage.writeFile
      let acquisitions = 0
      vi.spyOn(storage, 'writeFile').mockImplementation(async (path, contents, options) => {
        if (options?.ifNoneMatch === '*' && (++acquisitions === 1 || repeat)) {
          // Another writer acquired this entry, but it is gone before we
          // can compare the body after losing the conditional write.
          await write(path, contents, options)
          await storage.rm(path)
          throw new StorageConditionalFailedError(path)
        }
        return write(path, contents, options)
      })

      const next = index.record('active', 'rev-2-1-bbbbbbbb', [LONG_PAGE])
      if (repeat) {
        await expect(next).rejects.toThrow(/run item disappeared/i)
        expect(await index.listRevisions('active')).toEqual(['rev-1-1-aaaaaaaa'])
      } else {
        await next
        expect(await index.listItems('active')).toEqual([runItemName(LONG_PAGE), 'pages.home:fr'])
        expect((await index.listRevisions('active')).sort()).toEqual(['rev-1-1-aaaaaaaa', 'rev-2-1-bbbbbbbb'])
      }
      expect(acquisitions).toBe(2)
    },
  )

  it('does not deliberately recreate an evicted run after losing a conditional index write', async () => {
    const storage = memoryStorage()
    const index = createRunIndex(storage, ROOT)
    await index.record('retired', 'rev-1-1-aaaaaaaa', ['pages/home/page.fr.json'])
    const write = storage.writeFile
    let acquisitions = 0
    vi.spyOn(storage, 'writeFile').mockImplementation(async (path, contents, options) => {
      await write(path, contents, options)
      if (options?.ifNoneMatch === '*') {
        acquisitions++
        await index.deleteRun('retired')
        throw new StorageConditionalFailedError(path)
      }
    })

    await expect(index.record('retired', 'rev-2-1-bbbbbbbb', [LONG_PAGE])).rejects.toThrow(/run item disappeared/i)
    expect(acquisitions).toBe(1)
    expect(await index.listRuns()).toEqual([])
    expect(await index.listRevisions('retired')).toEqual([])
  })

  it('deletes a run', async () => {
    const index = createRunIndex(memoryStorage(), ROOT)
    await index.record('r1', 'rev-1-1-aaaaaaaa', ['pages/home/page.json'])
    await index.record('r2', 'rev-2-1-bbbbbbbb', ['pages/home/page.json'])
    await index.deleteRun('r1')
    expect(await index.listRuns()).toEqual(['r2'])
    expect(await index.listItems('r1')).toEqual([])
  })

  it.each(['.', '..', '', 'a/b', 'x'.repeat(65)])('refuses the run id %j', async runId => {
    const index = createRunIndex(memoryStorage(), ROOT)
    await expect(index.record(runId, 'rev-1-1-aaaaaaaa', [])).rejects.toThrow('invalid run id')
  })

  it('goes with history when state is removed', async () => {
    const storage = memoryStorage()
    await createRunIndex(storage, ROOT).record('r1', 'rev-1-1-aaaaaaaa', ['pages/home/page.json'])
    await removeSensitiveState(storage, ['history'])
    expect([...storage.dump().keys()].some(k => k.startsWith(`${ROOT}/`))).toBe(false)
  })
})

describe('recordRevision and the run index', () => {
  const item = (path: string) => new Map([[path, `{"v":"${path}"}`]])

  it('indexes revisions that carry a run, and nothing else', async () => {
    const storage = memoryStorage()
    const history = createHistoryProvider({ storage })
    const r1 = await history.recordRevision({
      operation: 'save',
      items: item('pages/home/page.json'),
      origin: { channel: 'token', runId: 'r1' },
    })
    await history.recordRevision({ operation: 'save', items: item('pages/about/page.json') })
    const index = createRunIndex(storage, ROOT)
    expect(await index.listRuns()).toEqual(['r1'])
    expect(await index.listRevisions('r1')).toEqual([r1.id])
    expect(await index.listItems('r1')).toEqual(['pages.home'])
  })
})

describe('retention counts a run as one entry', () => {
  const save = (history: ReturnType<typeof createHistoryProvider>, runId?: string) =>
    history.recordRevision({
      operation: 'save',
      items: new Map([['pages/home/page.json', `{"n":${Math.random()}}`]]),
      ...(runId ? { origin: { channel: 'token' as const, runId } } : {}),
    })

  it('keeps a run whole, then evicts it whole with its index folder', async () => {
    const storage = memoryStorage()
    const history = createHistoryProvider({ storage, retention: 3 })
    for (let i = 0; i < 5; i++) await save(history, 'r1')
    await save(history)
    await save(history)
    // Three entries: the run, and two plain saves.
    expect(await history.listRevisions()).toHaveLength(7)
    expect(await createRunIndex(storage, ROOT).listRuns()).toEqual(['r1'])

    await save(history)
    const left = await history.listRevisions()
    expect(left).toHaveLength(3)
    expect(left.every(r => r.runId === undefined)).toBe(true)
    expect([...storage.dump().keys()].some(k => k.startsWith(`${ROOT}/runs/`))).toBe(false)
  })

  it('plain revisions keep the default limit of 50', async () => {
    const history = createHistoryProvider({ storage: memoryStorage() })
    for (let i = 0; i < 52; i++) await save(history)
    expect(await history.listRevisions()).toHaveLength(50)
  })

  it('orders entries by their newest revision', () => {
    const runs: Record<string, string> = { a: 'r1', c: 'r1' }
    expect(groupIntoEntries(['a', 'b', 'c', 'd'], id => runs[id])).toEqual([
      { revisions: ['b'] },
      { runId: 'r1', revisions: ['a', 'c'] },
      { revisions: ['d'] },
    ])
  })
})
