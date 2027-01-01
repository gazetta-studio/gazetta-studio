/**
 * `gazetta state remove` with no target on a one-target site uses that
 * target, as the other target commands do (#1577). Spawns the CLI against
 * a temp copy of the starter with a single filesystem target holding history.
 */
import { spawn } from 'node:child_process'
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tempDir } from './_helpers/temp.js'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../../..')
const starterDir = resolve(repoRoot, 'examples/starter')
const cliPath = resolve(repoRoot, 'packages/gazetta/src/cli/index.ts')
const tsxBin = resolve(repoRoot, 'node_modules/.bin/tsx')

const ONE_TARGET_CONFIG = `import { defineSite, filesystemStorage } from 'gazetta'

export default defineSite({
  name: 'Gazetta Starter',
  version: '1.0.0',
  systemPages: ['404'],
  targets: {
    local: {
      storage: filesystemStorage({ path: './targets/local' }),
      publicStorage: false,
    },
  },
})
`

function runCli(cwd: string, args: string[]): Promise<{ output: string; code: number }> {
  return new Promise(done => {
    const child = spawn(tsxBin, [cliPath, ...args], {
      cwd,
      env: { ...process.env, CI: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout?.on('data', d => (output += d.toString()))
    child.stderr?.on('data', d => (output += d.toString()))
    child.on('close', code => done({ output, code: code ?? 0 }))
  })
}

describe('gazetta state remove on a one-target site', { timeout: 120000 }, () => {
  let projectDir: string

  beforeEach(async () => {
    projectDir = tempDir(`cli-state-remove-one-target-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    await cp(starterDir, projectDir, {
      recursive: true,
      filter: src => !src.includes('/node_modules') && !src.includes('/dist'),
    })
    await writeFile(resolve(projectDir, 'sites/main/site.config.ts'), ONE_TARGET_CONFIG)
    const history = join(projectDir, 'sites/main/targets/local/.gazetta/history/revisions')
    await mkdir(history, { recursive: true })
    await writeFile(join(history, 'rev-1.json'), '{}')
  })

  afterEach(async () => {
    await rm(projectDir, { recursive: true, force: true })
  })

  it.each([
    ['no argument', []],
    ['only a site', ['sites/main']],
  ])('uses the only target when given %s', async (_label, siteArgs) => {
    const res = await runCli(projectDir, ['state', 'remove', ...siteArgs, '--yes'])
    expect(res.output).toMatch(/Removed history\b.* from `local`/)
    expect(res.code).toBe(0)
    const gazettaDir = await readdir(join(projectDir, 'sites/main/targets/local/.gazetta'))
    expect(gazettaDir).not.toContain('history')
  })
})
