/**
 * A target's sitemap.xml, written as one step of the shared
 * target-publish function and again after a run of per-domain targets
 * (design-i18n.md, "hreflang strategy", #1431).
 *
 * hreflang links only to versions a target holds, read from the
 * targets' sidecars, so no sitemap points at a page another domain
 * doesn't serve yet: Google ignores a whole cluster when one alternate
 * is missing. A per-domain target (one language) links to the other
 * targets with a `siteUrl`; peers without a storage aren't linked.
 * Subpath targets keep their sitemap hreflang too: their pages' <head>
 * carries none.
 */
import {
  defaultLocaleFor,
  localeRoutePrefix,
  normalizeLocale,
  resolveSiteLocales,
  resolveTargetLocales,
} from './locale.js'
import { listSidecars, type SidecarState } from './sidecars.js'
import { generateSitemap } from './sitemap.js'
import { resolveTargetLanguages, versionRoutePrefix } from './target-locales.js'
import type { PublishItemRef } from './publish-run.js'
import type { PublishRemovalRef } from './publish-remove.js'
import type { Site } from './site-loader.js'
import type { SiteManifest, StorageProvider, TargetConfig } from './types.js'

export interface WriteTargetSitemapInput {
  readonly targetName: string
  readonly targetStorage: StorageProvider
  /** Must have a `siteUrl`; the caller handles targets without one. */
  readonly targetConfig: TargetConfig
  readonly siteManifest: SiteManifest
  readonly site: Site
  /** Pages this run published to the target: merged into its listing, which R2 can return without them. */
  readonly itemRefs: readonly PublishItemRef[]
  /** Pages this run removed from the target: dropped from its listing. */
  readonly removed?: readonly PublishRemovalRef[]
  /** Other targets' storages, read to see which pages they hold. */
  readonly peerStorages?: ReadonlyMap<string, StorageProvider>
  /** Pages this run published to other targets, merged into their listings. */
  readonly peerItemRefs?: ReadonlyMap<string, readonly PublishItemRef[]>
  /** Pages this run removed from other targets, dropped from their listings. */
  readonly peerRemoved?: ReadonlyMap<string, readonly PublishRemovalRef[]>
  /**
   * The run's sidecar listings, by target name. Without one, every
   * storage is listed again.
   */
  readonly listings?: SidecarListings
  /**
   * `cached`: reuse the target's listing from `listings` (the refresh,
   * after the target published). `fresh` (default): list it again and
   * keep the new listing for later readers.
   */
  readonly ownListing?: 'fresh' | 'cached'
}

/**
 * Sidecar listings taken during one publish run, by target name, so each
 * target's storage is listed once before it publishes (as a peer) and
 * once after, not once per sitemap that reads it (5,000-page envelope).
 */
export type SidecarListings = Map<string, Promise<ReadonlyMap<string, SidecarState>>>

export function createSidecarListings(): SidecarListings {
  return new Map()
}

/** A copy of the target's page listing, from `listings` when it has one. */
async function listedPages(
  listings: SidecarListings,
  targetName: string,
  storage: StorageProvider,
  fresh: boolean,
): Promise<Map<string, SidecarState>> {
  let listing = fresh ? undefined : listings.get(targetName)
  if (!listing) {
    listing = listSidecars(storage, 'pages')
    listings.set(targetName, listing)
  }
  return new Map(await listing)
}

/** Drops removed pages from a listing, which can still return just-deleted sidecars (R2 list consistency). */
function dropRemoved(pages: Map<string, SidecarState>, removed: readonly PublishRemovalRef[]): void {
  for (const ref of removed) {
    if (ref.kind !== 'page') continue
    if (ref.locale) {
      pages.delete(`${ref.name}:${normalizeLocale(ref.locale)}`)
    } else {
      for (const key of [...pages.keys()]) {
        if (key === ref.name || key.startsWith(`${ref.name}:`)) pages.delete(key)
      }
    }
  }
}

/** A target serving one language: its sitemap carries the cross-domain hreflang. */
export function isPerDomainTarget(siteManifest: SiteManifest, targetConfig: TargetConfig | undefined): boolean {
  const siteLocales = resolveSiteLocales(siteManifest)
  if (!siteLocales) return false
  const resolved = (targetConfig && resolveTargetLocales(targetConfig, siteManifest)) || siteLocales
  return resolved.supported.length <= 1
}

/** The sidecar key of a page's version in a language (`about`, `about:fr`). */
function pageKey(siteManifest: SiteManifest, name: string, locale: string): string {
  const contentDefault = defaultLocaleFor(siteManifest)
  const lang = normalizeLocale(locale)
  return lang === contentDefault ? name : `${name}:${lang}`
}

function refKey(ref: PublishItemRef): string {
  return ref.locale ? `${ref.name}:${normalizeLocale(ref.locale)}` : ref.name
}

/** Writes or deletes the target's sitemap.xml. Returns what it did. */
export async function writeTargetSitemap(input: WriteTargetSitemapInput): Promise<'written' | 'deleted' | 'none'> {
  const { targetStorage, targetConfig, siteManifest, site } = input
  const siteUrl = targetConfig.siteUrl!
  const listings = input.listings ?? createSidecarListings()
  const pages = await listedPages(listings, input.targetName, targetStorage, input.ownListing !== 'cached')
  // A removed page must not reach the sitemap.
  dropRemoved(pages, input.removed ?? [])
  // Merge the items published in THIS RUN only: the listing may miss
  // just-written entries on R2, but a page the target never received must
  // not reach the sitemap (a partial publish would point at 404s).
  const now = new Date().toISOString()
  for (const ref of input.itemRefs) {
    if (ref.kind !== 'page') continue
    const key = ref.locale ? `${ref.name}:${ref.locale}` : ref.name
    if (pages.has(key)) continue
    const metadata = ref.locale
      ? site.pageLocales.get(ref.name)?.locales.get(ref.locale)?.metadata
      : site.pages.get(ref.name)?.metadata
    pages.set(key, { hash: '', pub: { lastPublished: now, noindex: !!metadata?.robots?.includes('noindex') } })
  }

  const defLoc = defaultLocaleFor(siteManifest)
  const hreflangGroups = await hreflangGroupsFor(input, listings, siteUrl, pages)

  const languages = resolveTargetLanguages(siteManifest, targetConfig)
  const xml = generateSitemap({
    siteUrl,
    pages,
    systemPages: site.manifest.systemPages,
    hreflangGroups: hreflangGroups.size > 0 ? hreflangGroups : undefined,
    defaultLocale: defLoc,
    routePrefix: locale => versionRoutePrefix(languages, locale ?? undefined),
  })
  if (xml) {
    await targetStorage.writeFile('sitemap.xml', xml)
    return 'written'
  }
  if (await targetStorage.exists('sitemap.xml')) {
    // No URL content: delete a previously published sitemap rather than
    // leaving it live (design-publish-undo.md Q4).
    await targetStorage.rm('sitemap.xml')
    return 'deleted'
  }
  return 'none'
}

/** hreflang per page: the versions this target holds, plus each other target's that holds the page. */
async function hreflangGroupsFor(
  input: WriteTargetSitemapInput,
  listings: SidecarListings,
  siteUrl: string,
  ownPages: ReadonlyMap<string, SidecarState>,
): Promise<Map<string, { locale: string; url: string }[]>> {
  const { targetName, targetConfig, siteManifest, site } = input
  const groups = new Map<string, { locale: string; url: string }[]>()
  const siteLocales = resolveSiteLocales(siteManifest)
  if (!siteLocales) return groups
  const own = {
    siteUrl,
    locales: resolveTargetLocales(targetConfig, siteManifest) ?? siteLocales,
    held: ownPages,
  }

  const peers: (typeof own)[] = []
  if (isPerDomainTarget(siteManifest, targetConfig)) {
    for (const [name, config] of Object.entries(siteManifest.targets ?? {})) {
      if (name === targetName || !config.siteUrl) continue
      const storage = input.peerStorages?.get(name)
      if (!storage) continue
      const held = await listedPages(listings, name, storage, false)
      dropRemoved(held, input.peerRemoved?.get(name) ?? [])
      for (const ref of input.peerItemRefs?.get(name) ?? []) {
        if (ref.kind === 'page' && !held.has(refKey(ref))) held.set(refKey(ref), { hash: '', pub: null })
      }
      peers.push({ siteUrl: config.siteUrl, locales: resolveTargetLocales(config, siteManifest) ?? siteLocales, held })
    }
  }

  for (const [pageName, page] of site.pages) {
    if (pageName.includes('[')) continue
    const routeFor = (prefix: string) => (page.route === '/' ? prefix || '/' : `${prefix}${page.route}`)
    const alternates: { locale: string; url: string }[] = []
    for (const t of [own, ...peers]) {
      for (const loc of t.locales.supported) {
        if (alternates.some(a => a.locale === loc)) continue
        const state = t.held.get(pageKey(siteManifest, pageName, loc))
        if (!state || state.pub?.noindex) continue
        alternates.push({ locale: loc, url: `${t.siteUrl}${routeFor(localeRoutePrefix(loc, t.locales))}` })
      }
    }
    if (alternates.length > 1) groups.set(pageName, alternates)
  }
  return groups
}

/** A target one publish run published to. */
export interface CrossDomainSitemapRun {
  readonly targetName: string
  readonly targetStorage: StorageProvider
  /** The pages the run published there: publishToTarget's `publishedRefs`, not the refs it was asked for. */
  readonly itemRefs: readonly PublishItemRef[]
  readonly removed?: readonly PublishRemovalRef[]
}

export interface RefreshCrossDomainSitemapsInput {
  readonly siteManifest: SiteManifest
  readonly site: Site
  /** The targets one publish run published to, in any order. */
  readonly runs: readonly CrossDomainSitemapRun[]
  /** Storages of every target the caller can reach, run targets included. */
  readonly peerStorages?: ReadonlyMap<string, StorageProvider>
  /** The run's sidecar listings, shared with its publishToTarget calls. */
  readonly listings?: SidecarListings
}

/**
 * After a run, writes the sitemaps of its per-domain targets again, so a
 * target published before its peers links to the pages they now hold.
 * Returns the targets whose sitemap it wrote or deleted.
 */
export async function refreshCrossDomainSitemaps(input: RefreshCrossDomainSitemapsInput): Promise<string[]> {
  const { siteManifest, site } = input
  const perDomain = input.runs.filter(r => {
    const config = siteManifest.targets?.[r.targetName]
    return config?.siteUrl && isPerDomainTarget(siteManifest, config)
  })
  if (perDomain.length < 2) return []
  const peerStorages = new Map(input.peerStorages ?? [])
  for (const r of input.runs) peerStorages.set(r.targetName, r.targetStorage)
  const peerItemRefs = new Map(input.runs.map(r => [r.targetName, r.itemRefs]))
  const peerRemoved = new Map(input.runs.map(r => [r.targetName, r.removed ?? []]))
  const listings = input.listings ?? createSidecarListings()
  const refreshed: string[] = []
  for (const run of perDomain) {
    // One target's failure must not leave the others' sitemaps stale.
    try {
      const outcome = await writeTargetSitemap({
        targetName: run.targetName,
        targetStorage: run.targetStorage,
        targetConfig: siteManifest.targets![run.targetName],
        siteManifest,
        site,
        itemRefs: run.itemRefs,
        removed: run.removed,
        peerStorages,
        peerItemRefs,
        peerRemoved,
        listings,
        ownListing: 'cached',
      })
      if (outcome !== 'none') refreshed.push(run.targetName)
    } catch (err) {
      console.warn(`  ${run.targetName}: sitemap refresh failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return refreshed
}
