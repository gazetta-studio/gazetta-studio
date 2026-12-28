/**
 * Sitemap hreflang follows the deployment strategy (design-i18n.md,
 * "hreflang strategy: HTML for subpath, sitemap for cross-domain", #1431):
 *
 * - A subpath target (several languages on one domain) links in its
 *   sitemap only to the versions it holds. (The design puts its hreflang
 *   in each page's <head> instead, but publish writes none there, so the
 *   sitemap keeps it.)
 * - A per-domain target (one language) carries hreflang in its sitemap,
 *   linking only to pages the other domain's target holds, so a domain
 *   never points at a page the other one doesn't serve yet. Once every
 *   target of a run has published, their sitemaps are written again so
 *   each links to the others.
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { createSidecarListings, publishToTarget, refreshCrossDomainSitemaps } from '../src/publish-target.js'
import { createPublishSnapshot, type PublishSnapshot } from '../src/publish-snapshot.js'
import { createContentRoot } from '../src/content-root.js'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { scanTemplates, type TemplateInfo } from '../src/templates-scan.js'
import type { SiteManifest, StorageProvider, TargetConfig } from '../src/types.js'
import type { PublishItemRef } from '../src/publish-run.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterManifest, starterProjectRoot, starterTargetDir, starterTemplatesDir } from './_helpers/starter.js'
import './_helpers/load-dompurify.js'

const target = (extra: Partial<TargetConfig>): TargetConfig =>
  ({ type: 'esi', environment: 'production', publicStorage: false, ...extra }) as TargetConfig

function alternates(xml: string, loc: string): string[] {
  const entry = xml.split('<url>').find(u => u.includes(`<loc>${loc}</loc>`))
  if (!entry) throw new Error(`no <url> for ${loc} in\n${xml}`)
  return [...entry.matchAll(/hreflang="([^"]+)" href="([^"]+)"/g)].map(m => `${m[1]} ${m[2]}`).sort()
}

describe('sitemap hreflang per deployment strategy (#1431)', { timeout: 30_000 }, () => {
  let base: SiteManifest
  let snapshot: PublishSnapshot
  let templateInfos: TemplateInfo[]

  beforeAll(async () => {
    base = await starterManifest()
    const sourceRoot = createContentRoot(createFilesystemProvider(starterTargetDir), '')
    snapshot = await createPublishSnapshot({
      contentRoot: sourceRoot,
      manifest: base,
      templatesDir: starterTemplatesDir,
    })
    templateInfos = await scanTemplates(starterTemplatesDir, starterProjectRoot)
  })

  const publish = (
    siteManifest: SiteManifest,
    targetName: string,
    targetStorage: StorageProvider,
    itemRefs: PublishItemRef[],
    peerStorages?: ReadonlyMap<string, StorageProvider>,
    sitemapListings?: ReturnType<typeof createSidecarListings>,
  ) =>
    publishToTarget({
      targetName,
      targetStorage,
      targetConfig: siteManifest.targets![targetName],
      snapshot,
      sourceName: 'local',
      siteManifest,
      items: [...new Set(itemRefs.map(r => `pages/${r.name}`))],
      itemRefs,
      templateInfos,
      purgeScope: 'all',
      peerStorages,
      sitemapListings,
    })

  const perDomain = (): SiteManifest => ({
    ...base,
    targets: {
      'production-en': target({ siteUrl: 'https://example.com', locales: ['en'] }),
      'production-fr': target({ siteUrl: 'https://example.fr', locales: ['fr'] }),
    },
  })

  /** Counts listings of the storage's `pages` folder: the top of listSidecars' walk, and of history's scan when history is on. */
  function countingListings(storage: StorageProvider): { storage: StorageProvider; count: () => number } {
    let n = 0
    return {
      storage: {
        ...storage,
        readDir: (path: string) => {
          if (path === 'pages') n++
          return storage.readDir(path)
        },
      },
      count: () => n,
    }
  }

  it('a subpath target links only to the versions it holds', async () => {
    const storage = memoryStorage()
    const manifest: SiteManifest = {
      ...base,
      targets: { production: target({ siteUrl: 'https://example.com', locales: ['en', 'fr'] }) },
    }
    // showcase has no French version.
    await publish(manifest, 'production', storage, [
      { kind: 'page', name: 'about' },
      { kind: 'page', name: 'about', locale: 'fr' },
      { kind: 'page', name: 'showcase' },
    ])

    const xml = await storage.readFile('sitemap.xml')
    expect(alternates(xml, 'https://example.com/fr/about')).toEqual([
      'en https://example.com/about',
      'fr https://example.com/fr/about',
      'x-default https://example.com/about',
    ])
    expect(alternates(xml, 'https://example.com/showcase')).toEqual([])
  })

  it("two per-domain targets in one run each link to the other's page only once that target holds it", async () => {
    const en = memoryStorage()
    const fr = memoryStorage()
    const manifest: SiteManifest = {
      ...base,
      targets: {
        'production-en': target({ siteUrl: 'https://example.com', locales: ['en'] }),
        'production-fr': target({ siteUrl: 'https://example.fr', locales: ['fr'] }),
      },
    }
    const peers = new Map<string, StorageProvider>([
      ['production-en', en],
      ['production-fr', fr],
    ])
    const enRefs: PublishItemRef[] = [{ kind: 'page', name: 'about' }]
    const frRefs: PublishItemRef[] = [{ kind: 'page', name: 'about', locale: 'fr' }]

    // production-en goes first: production-fr doesn't serve /about yet.
    await publish(manifest, 'production-en', en, enRefs, peers)
    expect(alternates(await en.readFile('sitemap.xml'), 'https://example.com/about')).toEqual([])

    // production-fr goes second: production-en already holds /about.
    await publish(manifest, 'production-fr', fr, frRefs, peers)
    expect(alternates(await fr.readFile('sitemap.xml'), 'https://example.fr/about')).toEqual([
      'en https://example.com/about',
      'fr https://example.fr/about',
      'x-default https://example.com/about',
    ])

    // After the run, both sitemaps link to each other.
    await refreshCrossDomainSitemaps({
      siteManifest: manifest,
      site: snapshot.site,
      runs: [
        { targetName: 'production-en', targetStorage: en, itemRefs: enRefs },
        { targetName: 'production-fr', targetStorage: fr, itemRefs: frRefs },
      ],
      peerStorages: peers,
    })
    expect(alternates(await en.readFile('sitemap.xml'), 'https://example.com/about')).toEqual([
      'en https://example.com/about',
      'fr https://example.fr/about',
      'x-default https://example.com/about',
    ])
  })

  it('links to nothing on a per-domain target whose storage the caller did not give', async () => {
    const en = memoryStorage()
    const manifest: SiteManifest = {
      ...base,
      targets: {
        'production-en': target({ siteUrl: 'https://example.com', locales: ['en'] }),
        'production-fr': target({ siteUrl: 'https://example.fr', locales: ['fr'] }),
      },
    }
    await publish(manifest, 'production-en', en, [{ kind: 'page', name: 'about' }])
    expect(await en.readFile('sitemap.xml')).not.toContain('xhtml:link')
  })

  it('links to no page that failed to publish, in either sitemap', async () => {
    const en = memoryStorage()
    const frBacking = memoryStorage()
    // production-fr can't write showcase's HTML, so its French version fails to publish.
    const fr: StorageProvider = {
      ...frBacking,
      writeFile: (path, content) =>
        path === 'showcase/index.html'
          ? Promise.reject(new Error('write refused'))
          : frBacking.writeFile(path, content),
    }
    const manifest = perDomain()
    const peers = new Map<string, StorageProvider>([
      ['production-en', en],
      ['production-fr', fr],
    ])
    const enRefs: PublishItemRef[] = [
      { kind: 'page', name: 'about' },
      { kind: 'page', name: 'showcase' },
    ]
    const frRefs: PublishItemRef[] = [
      { kind: 'page', name: 'about', locale: 'fr' },
      { kind: 'page', name: 'showcase', locale: 'fr' },
    ]
    const enResult = await publish(manifest, 'production-en', en, enRefs, peers)
    const frResult = await publish(manifest, 'production-fr', fr, frRefs, peers)
    expect(frResult.failedItems.map(f => f.item)).toEqual(['pages/showcase:fr'])
    expect(frResult.publishedRefs).toEqual([{ kind: 'page', name: 'about', locale: 'fr' }])
    expect(await fr.readFile('sitemap.xml')).not.toContain('https://example.fr/showcase')

    await refreshCrossDomainSitemaps({
      siteManifest: manifest,
      site: snapshot.site,
      runs: [
        { targetName: 'production-en', targetStorage: en, itemRefs: enResult.publishedRefs },
        { targetName: 'production-fr', targetStorage: fr, itemRefs: frResult.publishedRefs },
      ],
      peerStorages: peers,
    })
    expect(await fr.readFile('sitemap.xml')).not.toContain('https://example.fr/showcase')
    expect(alternates(await en.readFile('sitemap.xml'), 'https://example.com/showcase')).toEqual([])
    expect(alternates(await en.readFile('sitemap.xml'), 'https://example.com/about')).toContain(
      'fr https://example.fr/about',
    )
  })

  it("drops a page another run target removed, even while that target's listing still has it", async () => {
    const en = memoryStorage()
    const fr = memoryStorage()
    const manifest = perDomain()
    const peers = new Map<string, StorageProvider>([
      ['production-en', en],
      ['production-fr', fr],
    ])
    await publish(manifest, 'production-fr', fr, [{ kind: 'page', name: 'about', locale: 'fr' }], peers)
    await publish(manifest, 'production-en', en, [{ kind: 'page', name: 'about' }], peers)

    // fr's sidecars are still there, as an R2 listing can return them just after the removal.
    await refreshCrossDomainSitemaps({
      siteManifest: manifest,
      site: snapshot.site,
      runs: [
        { targetName: 'production-en', targetStorage: en, itemRefs: [{ kind: 'page', name: 'about' }] },
        {
          targetName: 'production-fr',
          targetStorage: fr,
          itemRefs: [],
          removed: [{ kind: 'page', name: 'about', locale: 'fr' }],
        },
      ],
      peerStorages: peers,
    })
    expect(alternates(await en.readFile('sitemap.xml'), 'https://example.com/about')).toEqual([])
  })

  it("keeps refreshing the other targets' sitemaps when one fails", async () => {
    const en = memoryStorage()
    const fr = memoryStorage()
    const manifest = perDomain()
    const peers = new Map<string, StorageProvider>([
      ['production-en', en],
      ['production-fr', fr],
    ])
    const enRefs: PublishItemRef[] = [{ kind: 'page', name: 'about' }]
    const frRefs: PublishItemRef[] = [{ kind: 'page', name: 'about', locale: 'fr' }]
    await publish(manifest, 'production-en', en, enRefs, peers)
    await publish(manifest, 'production-fr', fr, frRefs, peers)
    const broken: StorageProvider = {
      ...en,
      writeFile: async () => {
        throw new Error('write refused')
      },
    }

    const refreshed = await refreshCrossDomainSitemaps({
      siteManifest: manifest,
      site: snapshot.site,
      runs: [
        { targetName: 'production-en', targetStorage: broken, itemRefs: enRefs },
        { targetName: 'production-fr', targetStorage: fr, itemRefs: frRefs },
      ],
      peerStorages: peers,
    })
    expect(refreshed).toEqual(['production-fr'])
  })

  it('lists each storage at most twice in a run and its refresh, once before and once after it publishes', async () => {
    const names = ['production-en', 'production-fr', 'production-de']
    // History off: its baseline scan lists `pages` too.
    const noHistory = { history: { enabled: false } }
    const manifest: SiteManifest = {
      ...base,
      locales: { ...base.locales!, supported: [...new Set([...(base.locales?.supported ?? []), 'de'])] },
      targets: {
        'production-en': target({ siteUrl: 'https://example.com', locales: ['en'], ...noHistory }),
        'production-fr': target({ siteUrl: 'https://example.fr', locales: ['fr'], ...noHistory }),
        'production-de': target({ siteUrl: 'https://example.de', locales: ['de'], ...noHistory }),
      },
    }
    const counted = new Map(names.map(n => [n, countingListings(memoryStorage())]))
    const peers = new Map(names.map(n => [n, counted.get(n)!.storage]))
    const listings = createSidecarListings()
    const refs: Record<string, PublishItemRef[]> = {
      'production-en': [{ kind: 'page', name: 'about' }],
      'production-fr': [{ kind: 'page', name: 'about', locale: 'fr' }],
      'production-de': [],
    }
    for (const n of names) await publish(manifest, n, peers.get(n)!, refs[n], peers, listings)
    await refreshCrossDomainSitemaps({
      siteManifest: manifest,
      site: snapshot.site,
      runs: names.map(n => ({ targetName: n, targetStorage: peers.get(n)!, itemRefs: refs[n] })),
      peerStorages: peers,
      listings,
    })
    for (const n of names) expect(counted.get(n)!.count(), n).toBeLessThanOrEqual(2)
    expect(alternates(await peers.get('production-en')!.readFile('sitemap.xml'), 'https://example.com/about')).toEqual([
      'en https://example.com/about',
      'fr https://example.fr/about',
      'x-default https://example.com/about',
    ])
  })
})
