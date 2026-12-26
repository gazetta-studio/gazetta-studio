/**
 * #1397: a hook entry's `phase` types its handler, so an inline handler
 * in `admin.hooks` compiles under `strict`, and a handler whose
 * signature doesn't fit its phase is a type error. Checked with the
 * TypeScript compiler against the built package, since vitest doesn't
 * type-check test files.
 */
import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const pkgDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// The package's real types entry (package.json `exports["."].types`), so
// the check covers what users compile against. CI builds the package
// before running its tests (ci.yml, test-shard).
const builtTypes = resolve(pkgDir, 'dist/index.d.ts')
if (!existsSync(builtTypes)) {
  throw new Error(`${builtTypes} is missing: run \`npm run build\` first`)
}

function typeCheck(code: string): string[] {
  const root = mkdtempSync(join(tmpdir(), 'hook-entry-'))
  try {
    writeFileSync(join(root, 'package.json'), '{"type":"module"}')
    const file = join(root, 'entry.ts')
    writeFileSync(file, code)
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      types: [],
      paths: { gazetta: [builtTypes] },
    })
    const sf = program.getSourceFile(file)!
    return [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)].map(d =>
      ts.flattenDiagnosticMessageText(d.messageText, '\n'),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

describe('HookEntry is keyed by phase (#1397)', () => {
  it('types an inline handler from its phase', () => {
    const errors = typeCheck(
      [
        "import type { HookContribution, HookScope, HookContext, PublishHookResult } from 'gazetta'",
        'export const contribution: HookContribution = {',
        "  source: 'site-local:inline',",
        '  hooks: [',
        '    {',
        "      phase: 'beforeSave',",
        '      handler: (scope, payload, ctx) => {',
        '        const s: HookScope = scope',
        '        const c: HookContext = ctx',
        '        void s; void c',
        '        return payload',
        '      },',
        '    },',
        '    {',
        "      phase: 'afterPublish',",
        '      handler: async (target, result, ctx) => {',
        '        const t: string = target',
        '        const r: PublishHookResult = result',
        '        void t; void r; void ctx.requestId',
        '      },',
        '    },',
        '  ],',
        '}',
      ].join('\n'),
    )
    expect(errors).toEqual([])
  }, 120_000)

  it("rejects a handler whose signature doesn't fit its phase", () => {
    const errors = typeCheck(
      [
        "import type { HookContribution, HookContext, HookScope } from 'gazetta'",
        'export const contribution: HookContribution = {',
        "  source: 'site-local:wrong',",
        '  hooks: [',
        '    {',
        // A beforeSave-shaped handler on an afterPublish entry.
        "      phase: 'afterPublish',",
        '      handler: (scope: HookScope, payload: unknown, ctx: HookContext) => payload,',
        '    },',
        '  ],',
        '}',
      ].join('\n'),
    )
    expect(errors).toHaveLength(1)
    expect(errors[0]).toMatch(/is not assignable to type 'AfterPublishHook'/)
    expect(errors[0]).toMatch(/Types of parameters 'scope' and 'target' are incompatible/)
  }, 120_000)
})
