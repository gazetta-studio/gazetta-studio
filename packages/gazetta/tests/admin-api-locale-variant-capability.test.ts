/**
 * `edit:locale-variants` lets a role save translations without
 * `edit:pages` / `edit:fragments` (design-auth-rbac.md, Locale check).
 * A save to the site's default language still needs the broader
 * capability.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rm, cp } from 'node:fs/promises'
import { resolve } from 'node:path'
import { Hono } from 'hono'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { createHistoryProvider } from '../src/history-provider.js'
import { createAdminApp } from '../src/admin-api/index.js'
import { requireItemEdit } from '../src/admin-api/middleware/item-edit.js'
import type { Principal } from '../src/admin-api/middleware/principal.js'
import type { SourceContext } from '../src/admin-api/source-context.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { loadSiteConfig, siteConfigToManifest } from '../src/config/loader.js'
import { tempDir } from './_helpers/temp.js'
import { fromConnection } from './_helpers/connection.js'
import './_helpers/load-dompurify.js'

const realStarter = resolve(import.meta.dirname, '../../../examples/starter')
const projectRoot = tempDir(`locale-variant-cap-${Date.now()}-${Math.random()}`)
let app: Hono

beforeAll(async () => {
  await rm(projectRoot, { recursive: true, force: true })
  await cp(realStarter, projectRoot, {
    recursive: true,
    filter: src => !src.includes('/dist') && !src.includes('/node_modules') && !src.includes('/.tmp'),
  })
  const projectSiteDir = resolve(projectRoot, 'sites/main')
  const storage = createFilesystemProvider(resolve(projectSiteDir, 'targets/local'))
  const loaded = await loadSiteConfig(projectSiteDir)
  if (!loaded) throw new Error('site.config.ts missing')
  const manifest = siteConfigToManifest(loaded.config)
  manifest.admin = {
    ...(manifest.admin ?? {}),
    auth: {
      trust: 'forwarded-user',
      trustedProxies: ['10.0.0.0/8'],
      // The translator role from docs/auth.md's custom-roles example.
      roles: {
        translator: { capabilities: ['read:pages', 'read:fragments', 'read:assets', 'edit:locale-variants'] },
      },
      roleMapping: { claim: 'groups', map: { translators: 'translator', editors: 'editor' }, defaultRole: null },
    },
  }
  // History, so a run can be reverted.
  const source = createSourceContext({
    storage,
    siteDir: '',
    projectSiteDir,
    manifest,
    history: createHistoryProvider({ storage }),
  })
  app = createAdminApp({
    source,
    siteDir: projectSiteDir,
    templatesDir: resolve(projectRoot, 'templates'),
    adminDir: resolve(projectRoot, 'admin'),
    disableCacheStatsLogger: true,
  })
})

afterAll(async () => {
  await rm(projectRoot, { recursive: true, force: true })
})

function as(group: string, init: RequestInit = {}): [RequestInit, ReturnType<typeof fromConnection>] {
  return [
    { ...init, headers: { 'X-Forwarded-User': `${group}-user`, 'X-Forwarded-Groups': group, ...init.headers } },
    fromConnection('10.0.0.5'),
  ]
}

async function get(group: string, path: string): Promise<Record<string, unknown>> {
  const res = await app.request(path, ...as(group))
  expect(res.status).toBe(200)
  return res.json()
}

async function put(group: string, path: string, body: Record<string, unknown>): Promise<Response> {
  return app.request(
    path,
    ...as(group, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  )
}

describe('edit:locale-variants', () => {
  it('lets a translator save a page translation', async () => {
    const fr = await get('translators', '/api/v1/pages/home?locale=fr')
    const res = await put('translators', '/api/v1/pages/home?locale=fr', { content: fr.content })
    expect(res.status).toBe(200)
  })

  it('lets a translator save a fragment translation', async () => {
    const fr = await get('translators', '/api/v1/fragments/header?locale=fr')
    const res = await put('translators', '/api/v1/fragments/header?locale=fr', { content: fr.content })
    expect(res.status).toBe(200)
  })

  it('lets a translator create a translation the page lacks', async () => {
    const en = await get('translators', '/api/v1/pages/about')
    const res = await put('translators', '/api/v1/pages/about?locale=ja', { content: en.content })
    expect(res.status).toBe(200)
  })

  it('refuses a translator saving the default language', async () => {
    const en = await get('translators', '/api/v1/pages/home')
    const res = await put('translators', '/api/v1/pages/home', { content: en.content })
    expect(res.status).toBe(403)
    expect((await res.json()).missing).toEqual(['edit:pages'])
  })

  it('treats the default language named in ?locale= as the default', async () => {
    const en = await get('translators', '/api/v1/fragments/header')
    const res = await put('translators', '/api/v1/fragments/header?locale=en', { content: en.content })
    expect(res.status).toBe(403)
    expect((await res.json()).missing).toEqual(['edit:fragments'])
  })

  it('lets an editor save both', async () => {
    const en = await get('editors', '/api/v1/pages/home')
    expect((await put('editors', '/api/v1/pages/home', { content: en.content })).status).toBe(200)
    const fr = await get('editors', '/api/v1/pages/home?locale=fr')
    expect((await put('editors', '/api/v1/pages/home?locale=fr', { content: fr.content })).status).toBe(200)
  })

  it('lets a translator bulk-save translations but not the default language', async () => {
    const etagOf = async (path: string) => (await app.request(path, ...as('translators'))).headers.get('ETag') ?? ''
    const fr = await get('translators', '/api/v1/pages/home?locale=fr')
    const bulk = (items: unknown[]) =>
      app.request(
        '/api/v1/saves',
        ...as('translators', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Gazetta-Run': 'run-locale-cap' },
          body: JSON.stringify({ items }),
        }),
      )
    const ok = await bulk([
      {
        kind: 'page',
        name: 'home',
        locale: 'fr',
        manifest: { content: fr.content },
        ifMatch: await etagOf('/api/v1/pages/home?locale=fr'),
      },
    ])
    expect(ok.status).toBe(200)
    const en = await get('translators', '/api/v1/pages/home')
    const refused = await bulk([
      { kind: 'page', name: 'home', manifest: { content: en.content }, ifMatch: await etagOf('/api/v1/pages/home') },
    ])
    expect(refused.status).toBe(403)
  })
  it('lets a translator revert a run that saved a translation', async () => {
    const fr = await get('translators', '/api/v1/pages/about?locale=fr')
    const etag = (await app.request('/api/v1/pages/about?locale=fr', ...as('translators'))).headers.get('ETag') ?? ''
    const saved = await app.request(
      '/api/v1/saves',
      ...as('translators', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Gazetta-Run': 'run-translator' },
        body: JSON.stringify({
          items: [
            {
              kind: 'page',
              name: 'about',
              locale: 'fr',
              manifest: { content: fr.content, metadata: { title: 'Traduit' } },
              ifMatch: etag,
            },
          ],
        }),
      }),
    )
    expect(saved.status).toBe(200)
    const reverted = await app.request(
      '/api/v1/runs/run-translator/revert',
      ...as('translators', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Gazetta-Run': 'run-translator-revert' },
        body: '{}',
      }),
    )
    expect(reverted.status).toBe(200)
  })

  it('refuses without resolving the target when the caller has neither capability', async () => {
    const viewer: Principal = { id: 'v', role: 'viewer', capabilities: ['read:*'] }
    const bare = new Hono<{ Variables: { principal: Principal } }>()
    bare.use(async (c, next) => {
      c.set('principal', viewer)
      await next()
    })
    let resolved = false
    const resolveTarget = async (): Promise<SourceContext> => {
      resolved = true
      throw new Error('no such target')
    }
    bare.put('/pages/:name', requireItemEdit('page', resolveTarget), c => c.json({ ok: true }))
    const res = await bare.request('/pages/home?locale=fr&target=nowhere', { method: 'PUT' })
    expect(res.status).toBe(403)
    expect(resolved).toBe(false)
  })
})
