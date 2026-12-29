/**
 * `gazetta init` only writes files, so it must not load the module graph
 * the other commands need (#1550): loading jsdom, axe-core, sharp and the
 * admin API made `init --no-install` take over a minute on a busy CI runner.
 */
import { spawnSync } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tempDir } from './_helpers/temp.js'

const cli = resolve(import.meta.dirname, '../dist/cli/index.js')
const workDir = tempDir('cli-init-module-load-' + Date.now())

afterEach(async () => {
  await rm(workDir, { recursive: true, force: true })
})

/** Packages the other commands load that init has no use for. */
const HEAVY_PACKAGES = ['jsdom', 'axe-core', 'sharp', 'html-validate', 'hono', 'jiti', 'music-metadata']

async function packagesLoadedBy(args: string[]): Promise<Set<string>> {
  await mkdir(workDir, { recursive: true })
  const hook = join(workDir, 'record-packages.mjs')
  const out = join(workDir, 'packages.json')
  await writeFile(
    hook,
    `import { registerHooks } from 'node:module'
import { writeFileSync } from 'node:fs'
const seen = new Set()
registerHooks({
  load(url, context, next) {
    const m = url.match(/node_modules\\/((?:@[^/]+\\/)?[^/]+)/)
    if (m) seen.add(m[1])
    return next(url, context)
  },
})
process.on('exit', () => writeFileSync(${JSON.stringify(out)}, JSON.stringify([...seen])))
`,
  )
  const result = spawnSync('node', ['--import', hook, cli, ...args], { encoding: 'utf-8', cwd: workDir })
  expect(result.status, result.stderr).toBe(0)
  return new Set(JSON.parse(await readFile(out, 'utf-8')) as string[])
}

describe('gazetta init module loading (#1550)', () => {
  it('scaffolds without loading the other commands’ dependencies', { timeout: 60000 }, async () => {
    const loaded = await packagesLoadedBy(['init', join(workDir, 'site'), '--no-install'])
    expect(HEAVY_PACKAGES.filter(name => loaded.has(name))).toEqual([])
  })

  it('still loads the full CLI for other commands', { timeout: 60000 }, async () => {
    // Control: the recorder sees the heavy graph when a command needs it,
    // so an empty result above isn't the hook missing loads.
    const loaded = await packagesLoadedBy(['help'])
    expect(loaded.has('hono')).toBe(true)
  })
})
