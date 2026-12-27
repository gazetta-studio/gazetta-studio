/**
 * A publish where some items fail reports which ones didn't publish and
 * why (#1408): the target still succeeds (the other items went out), and
 * its result lists the failed items.
 */
import { describe, expect, it } from 'vitest'
import { createAdminApp } from '../src/admin-api/index.js'
import { createSourceContext } from '../src/admin-api/source-context.js'
import type { PublishResult } from '../src/admin-api/schemas/publish.js'
import { memoryStorage } from './_helpers/memory-storage.js'
import { starterTemplatesDir } from './_helpers/starter.js'

function build() {
  const source = memoryStorage()
  source.seed({
    'pages/home/page.json': JSON.stringify({ template: 'page-default', content: { title: 'T' }, components: [] }),
    'pages/broken/page.json': JSON.stringify({ template: 'no-such-template' }),
  })
  const target = memoryStorage()
  const targetConfigs = {
    local: { storage: source, type: 'esi' as const, environment: 'local' as const, editable: true },
    staging: { storage: target, type: 'static' as const, environment: 'staging' as const, publicStorage: false },
  }
  const app = createAdminApp({
    source: createSourceContext({
      storage: source,
      siteDir: '',
      projectSiteDir: '/test-project',
      manifest: { name: 'test-site', targets: targetConfigs },
    }),
    siteDir: '/test-project',
    templatesDir: starterTemplatesDir,
    targets: new Map([
      ['local', source],
      ['staging', target],
    ]),
    targetConfigs,
    disableCacheStatsLogger: true,
  })
  return { app, target }
}

async function readResults(res: Response): Promise<PublishResult[]> {
  const text = await res.text()
  if (res.headers.get('content-type')?.includes('text/event-stream')) {
    const done = text
      .split('\n')
      .filter(l => l.startsWith('data:'))
      .map(l => JSON.parse(l.slice(5)))
      .find(e => e.kind === 'done')
    return done.results
  }
  return JSON.parse(text).results
}

describe('a publish where some items fail', { timeout: 20_000 }, () => {
  it.each(['/api/v1/publish', '/api/v1/publish/stream'])(
    '%s: names the failed item with its reason; the rest publishes',
    async route => {
      const { app, target } = build()
      const res = await app.request(route, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: ['pages/home', 'pages/broken'], targets: ['staging'] }),
      })
      const [result] = await readResults(res)
      expect(result.target).toBe('staging')
      expect(result.success).toBe(true)
      expect(result.failedItems?.map(f => f.item)).toEqual(['pages/broken'])
      expect(result.failedItems?.[0].reason).toContain('no-such-template')
      expect(await target.exists('index.html')).toBe(true)
    },
  )
})
