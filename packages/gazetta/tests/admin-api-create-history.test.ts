/**
 * Creating pages, fragments and redirects records history (#1734), so
 * undo and the History panel see them, and a run that created one can
 * be reverted (design-agent-access.md Q47, Q48).
 */
import { exportPKCS8 } from 'jose'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import { generateSigningKeys } from '../src/auth/tokens/keys.js'
import { createHistoryProvider } from '../src/history-provider.js'
import type { SiteManifest, StorageProvider } from '../src/types.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterTemplatesDir } from './_helpers/starter.js'

beforeEach(async () => {
  vi.stubEnv('GAZETTA_SIGNING_KEY', await exportPKCS8((await generateSigningKeys()).current.privateKey))
})
afterEach(() => vi.unstubAllEnvs())

const alice = { 'X-Forwarded-User': 'alice', 'X-Forwarded-Groups': 'admins' }
const page = (title: string) => ({
  template: 'page-default',
  content: {},
  components: [{ name: 'hero', template: 'hero', content: { title } }],
})

function setup() {
  const local = memoryStorage()
  const secondary = memoryStorage()
  local.seed({ 'pages/home/page.json': JSON.stringify(page('Home')) })
  secondary.seed({ 'pages/home/page.json': JSON.stringify(page('Secondary home')) })
  const targetConfigs = {
    local: {
      storage: local,
      type: 'dynamic' as const,
      environment: 'local' as const,
      editable: true,
      publicStorage: false,
    },
    secondary: { storage: secondary, editable: true, publicStorage: false },
  }
  const manifest: SiteManifest = {
    name: 'site',
    targets: targetConfigs,
    admin: {
      auth: {
        trust: 'forwarded-user' as const,
        allowAnyOrigin: true,
        roleMapping: { claim: 'groups', map: { admins: 'admin' }, defaultRole: 'editor' },
      },
    },
  }
  const app = createAdminApp({
    source: createSourceContext({ storage: local, siteDir: '', projectSiteDir: '/p', manifest, targetName: 'local' }),
    siteDir: '/p',
    templatesDir: starterTemplatesDir,
    targets: new Map<string, StorageProvider>([
      ['local', local],
      ['secondary', secondary],
    ]),
    targetConfigs,
    disableCacheStatsLogger: true,
  })
  return { app, local, secondary }
}
type App = ReturnType<typeof setup>['app']

const post = (body: unknown, headers: Record<string, string>): RequestInit => ({
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body),
})

async function signIn(app: App): Promise<Record<string, string>> {
  const s = (await (await app.request('/api/v1/auth/logins', post({ machine: 'laptop' }, {}))).json()) as {
    code: string
    pollSecret: string
  }
  await app.request(`/api/v1/auth/logins/${s.code}/approve`, { method: 'POST', headers: alice })
  const r = (await (
    await app.request(`/api/v1/auth/logins/${s.code}/redeem`, post({ pollSecret: s.pollSecret }, {}))
  ).json()) as { token: string }
  return { 'Gazetta-Token': r.token }
}

const newest = async (local: StorageProvider) => (await createHistoryProvider({ storage: local }).listRevisions(1))[0]!
const created = async (local: StorageProvider, id: string) =>
  (await createHistoryProvider({ storage: local }).readRevision(id)).created

describe('creating records history (#1734)', () => {
  it('a page, as created, with its author', async () => {
    const { app, local } = setup()
    const res = await app.request('/api/v1/pages', post({ name: 'news', template: 'page-default' }, alice))
    expect(res.status, await res.clone().text()).toBeLessThan(300)
    const rev = await newest(local)
    expect(rev).toMatchObject({ author: 'alice', items: ['pages/news/page.json'] })
    expect(await created(local, rev.id)).toEqual(['pages/news/page.json'])
  })

  it('a fragment, as created', async () => {
    const { app, local } = setup()
    const res = await app.request('/api/v1/fragments', post({ name: 'banner', template: 'hero' }, alice))
    expect(res.status, await res.clone().text()).toBeLessThan(300)
    const rev = await newest(local)
    expect(rev.items).toEqual(['fragments/banner/fragment.json'])
    expect(await created(local, rev.id)).toEqual(['fragments/banner/fragment.json'])
  })

  it('a redirect, as created', async () => {
    const { app, local } = setup()
    const res = await app.request('/api/v1/page-redirects', post({ from: 'old-home', to: 'home' }, alice))
    expect(res.status, await res.clone().text()).toBe(201)
    const rev = await newest(local)
    expect(await created(local, rev.id)).toEqual(['pages/old-home/page.json'])
  })

  it('a moved-aside archive at its new name, and the new page at the old one', async () => {
    const { app, local } = setup()
    local.seed({ 'pages/promo/page.json': JSON.stringify({ ...page('Old promo'), archived: true }) })
    const res = await app.request(
      '/api/v1/pages?onConflict=moveAside',
      post({ name: 'promo', template: 'page-default' }, alice),
    )
    expect(res.status, await res.clone().text()).toBeLessThan(300)
    const rev = await newest(local)
    const aside = rev.items.find(p => p !== 'pages/promo/page.json')!
    expect(aside).toMatch(/^pages\/promo-archived-\d{8}(-\d+)?\/page\.json$/)
    expect(rev.items).toContain('pages/promo/page.json')
    expect(await created(local, rev.id)).toEqual([aside])
  })

  it('through a token in a run, so reverting the run archives what it created', async () => {
    const { app, local } = setup()
    const token = await signIn(app)
    const res = await app.request(
      '/api/v1/pages',
      post({ name: 'news', template: 'page-default' }, { ...token, 'Gazetta-Run': 'r1' }),
    )
    expect(res.status, await res.clone().text()).toBeLessThan(300)
    expect(await newest(local)).toMatchObject({ channel: 'token', runId: 'r1', author: 'alice' })

    const reverted = await app.request('/api/v1/runs/r1/revert', post({}, token))
    expect(await reverted.json()).toMatchObject({ items: [{ item: 'pages.news', status: 'archived' }] })
    expect(JSON.parse(await local.readFile('pages/news/page.json')).archived).toBe(true)
  })
})

describe('admin save reuses history hashes (#1657)', () => {
  it('avoids old blob reads and preserves separate histories for two default-configured targets', async ({
    onTestFinished,
  }) => {
    const { createHash } = await import('node:crypto')
    const { rm } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const { createFilesystemProvider } = await import('../src/providers/filesystem.js')
    const { tempDir } = await import('./_helpers/temp.js')
    const siteDir = tempDir('admin-save-history-' + Date.now())
    onTestFinished(() => rm(siteDir, { recursive: true, force: true }))
    const local = createFilesystemProvider(join(siteDir, 'local'))
    const secondary = createFilesystemProvider(join(siteDir, 'secondary'))
    const targetConfigs = {
      local: { storage: local, editable: true, publicStorage: false, environment: 'local' as const },
      secondary: { storage: secondary, editable: true, publicStorage: false },
    }
    const manifest: SiteManifest = { name: 'site', targets: targetConfigs }
    const app = createAdminApp({
      source: createSourceContext({
        storage: local,
        siteDir: '',
        projectSiteDir: siteDir,
        manifest,
        targetName: 'local',
      }),
      siteDir,
      templatesDir: starterTemplatesDir,
      targets: new Map([
        ['local', local],
        ['secondary', secondary],
      ]),
      targetConfigs,
      disableCacheStatsLogger: true,
    })
    // Seed an old snapshot with the platform's native path. The next
    // write uses one portable history key rather than keeping both.
    const path = join('pages', 'home', 'page.json')
    const historyPath = 'pages/home/page.json'
    const digest = (text: string) => createHash('sha256').update(text).digest('hex')
    const targets = { local, secondary }
    for (const [label, storage] of Object.entries(targets)) {
      const before = JSON.stringify(page(label))
      const retained = label + '-only.bin'
      await storage.mkdir('pages/home')
      await storage.writeFile(path, before)
      await storage.writeFile(retained, label)
      await createHistoryProvider({ storage }).recordRevision({
        operation: 'save',
        items: new Map([
          [retained, label],
          [path, before],
        ]),
      })
    }

    const calls = Object.values(targets).flatMap(storage => [
      vi.spyOn(storage, 'readBytes'),
      vi.spyOn(storage, 'readFile'),
      vi.spyOn(storage, 'readStream'),
      vi.spyOn(storage, 'readDir'),
    ])
    for (const [label, storage] of Object.entries(targets)) {
      const uri = '/api/v1/pages/home' + (label === 'local' ? '' : '?target=secondary')
      const content = { title: 'Edited on ' + label }
      const res = await app.request(uri, { ...post({ content }, {}), method: 'PUT' })
      expect(res.status, await res.clone().text()).toBe(200)
      const text = await storage.readFile(path)
      expect(JSON.parse(text).content).toEqual(content)
      const history = createHistoryProvider({ storage })
      const revisions = await history.listRevisions()
      expect(revisions).toHaveLength(2)
      const [saved, prior] = revisions
      expect(saved).toMatchObject({ operation: 'save', items: [historyPath] })
      const retained = label + '-only.bin'
      expect((await history.readRevision(prior!.id)).snapshot).toEqual({
        [retained]: digest(label),
        [path]: digest(JSON.stringify(page(label))),
      })
      expect((await history.readRevision(saved!.id)).snapshot).toEqual({
        [retained]: digest(label),
        [historyPath]: digest(text),
      })
    }
    for (const call of calls) {
      expect(call.mock.calls.filter(([key]) => /[/\\]history[/\\]objects(?:[/\\]|$)/.test(key))).toHaveLength(0)
    }
  })
})

it('keeps the original page after the first Admin save and Undo on the native filesystem', async ({
  onTestFinished,
}) => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { createFilesystemProvider } = await import('../src/providers/filesystem.js')
  const dir = await mkdtemp(join(tmpdir(), 'gazetta-admin-history-undo-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const storage = createFilesystemProvider(dir)
  const targets = new Map([['local', storage]])
  const targetConfigs = { local: { storage, editable: true, publicStorage: false } }
  const manifest: SiteManifest = { name: 'Undo history test', targets: targetConfigs }
  const app = createAdminApp({
    source: createSourceContext({ storage, siteDir: '', projectSiteDir: dir, manifest, targetName: 'local' }),
    siteDir: dir,
    templatesDir: starterTemplatesDir,
    targets,
    targetConfigs,
    disableCacheStatsLogger: true,
  })
  const path = 'pages/home/page.json'
  const before = JSON.stringify({ ...page('Before'), content: { title: 'Before café' } }) + '\n'
  await storage.mkdir('pages/home')
  await storage.writeFile(path, before)
  const history = createHistoryProvider({ storage })
  expect(await history.listRevisions()).toHaveLength(0)

  const saved = await app.request('/api/v1/pages/home', {
    ...post({ content: { title: 'After' } }, {}),
    method: 'PUT',
  })
  expect(saved.status, await saved.clone().text()).toBe(200)
  expect(JSON.parse(await storage.readFile(path)).content.title).toBe('After')
  const [edit, baseline] = await history.listRevisions(2)
  expect(baseline?.message).toBe('Initial baseline')
  expect(Object.keys((await history.readRevision(edit!.id)).snapshot)).toEqual([path])

  const undo = await app.request('/api/v1/history/undo?target=local', { method: 'POST' })
  expect(undo.status, await undo.clone().text()).toBe(200)
  expect(await undo.json()).toMatchObject({ restoredFrom: baseline!.id })
  expect(await storage.readFile(path)).toBe(before)
  const reloaded = await app.request('/api/v1/pages/home')
  expect(reloaded.status, await reloaded.clone().text()).toBe(200)
})
