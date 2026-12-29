import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { Hono } from 'hono'
import { createFilesystemProvider } from '../src/providers/filesystem.js'
import { principalMiddleware } from '../src/admin-api/middleware/principal.js'
import { findEditorEntry, listEditorEntries } from '../src/editor-entries.js'
import { checkProject } from '../src/cli/project-checks.js'
import { tempDir } from './_helpers/temp.js'

// A custom editor is either admin/editors/<template>.ts(x) or
// admin/editors/<template>/index.ts(x); both loading paths (dev schema route,
// production build) must find both forms (#1532).

describe('editor entries', () => {
  let dir: string

  beforeEach(async () => {
    dir = tempDir(`editor-entries-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await mkdir(join(dir, 'editors'), { recursive: true })
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('finds a flat editor and a directory editor', async () => {
    const editors = join(dir, 'editors')
    await writeFile(join(editors, 'card.tsx'), 'export default {}')
    await mkdir(join(editors, 'hero'))
    await writeFile(join(editors, 'hero', 'index.tsx'), 'export default {}')
    await writeFile(join(editors, 'hero', 'helpers.ts'), 'export const x = 1')

    expect(await findEditorEntry(editors, 'card')).toBe(join(editors, 'card.tsx'))
    expect(await findEditorEntry(editors, 'hero')).toBe(join(editors, 'hero', 'index.tsx'))
    expect(await findEditorEntry(editors, 'missing')).toBeNull()

    const entries = listEditorEntries(editors).sort((a, b) => a.name.localeCompare(b.name))
    expect(entries).toEqual([
      { name: 'card', entryPoint: join(editors, 'card.tsx') },
      { name: 'hero', entryPoint: join(editors, 'hero', 'index.tsx') },
    ])
  })

  it('skips directories without an index and private entries', async () => {
    const editors = join(dir, 'editors')
    await mkdir(join(editors, '_shared'))
    await writeFile(join(editors, '_shared', 'index.ts'), 'export {}')
    await mkdir(join(editors, 'notes'))
    await writeFile(join(editors, 'notes', 'readme.md'), '#')
    await writeFile(join(editors, '_util.ts'), 'export {}')

    expect(listEditorEntries(editors)).toEqual([])
    expect(listEditorEntries(join(dir, 'nope'))).toEqual([])
  })

  it('bundles the editor dev mounts when a template has several', async () => {
    const editors = join(dir, 'editors')
    await mkdir(join(editors, 'hero'))
    await writeFile(join(editors, 'hero', 'index.tsx'), 'export default {}')
    await writeFile(join(editors, 'hero.ts'), 'export default {}')
    await writeFile(join(editors, 'hero.tsx'), 'export default {}')

    expect(listEditorEntries(editors)).toEqual([
      { name: 'hero', entryPoint: (await findEditorEntry(editors, 'hero')) as string },
    ])
  })

  it('lists a symlinked editor and skips a broken link', async () => {
    const editors = join(dir, 'editors')
    await writeFile(join(dir, 'shared.tsx'), 'export default {}')
    await symlink(join(dir, 'shared.tsx'), join(editors, 'card.tsx'))
    await symlink(join(dir, 'gone.tsx'), join(editors, 'old.tsx'))

    expect(listEditorEntries(editors)).toEqual([{ name: 'card', entryPoint: join(editors, 'card.tsx') }])
  })

  it('gazetta validate reports a directory editor without a template', async () => {
    const editors = join(dir, 'admin', 'editors')
    await mkdir(join(editors, 'gone'), { recursive: true })
    await writeFile(join(editors, 'gone', 'index.tsx'), 'export default {}')

    const issues = await checkProject(dir, join(dir, 'templates'))
    expect(issues.map(i => i.path)).toEqual(['admin/editors/gone/index.tsx'])
  })

  it('schema route returns an editorUrl for a directory editor in dev mode', async () => {
    const projectRoot = join(import.meta.dirname, '../../../examples/starter')
    const adminDir = dir
    await mkdir(join(adminDir, 'editors', 'hero'), { recursive: true })
    await writeFile(join(adminDir, 'editors', 'hero', 'index.tsx'), 'export default {}')

    const { templateRoutes } = await import('../src/admin-api/routes/templates.js')
    const { createSourceContext, staticSourceResolver } = await import('../src/admin-api/source-context.js')
    const source = createSourceContext({
      storage: createFilesystemProvider(),
      siteDir: join(projectRoot, 'sites/main'),
    })
    const app = new Hono()
    app.use('/api/*', principalMiddleware())
    app.route('/api/v1', templateRoutes(staticSourceResolver(source), join(projectRoot, 'templates'), adminDir))

    const res = await app.request('/api/v1/templates/hero/schema')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { hasEditor: boolean; editorUrl?: string }
    expect(body.hasEditor).toBe(true)
    expect(body.editorUrl).toBe(`/admin/@fs/${join(adminDir, 'editors', 'hero', 'index.tsx')}`)
  })
})
