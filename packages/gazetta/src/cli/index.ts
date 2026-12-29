#!/usr/bin/env node
// `init` loads only its own module; every other command loads the full CLI (#1550).
if (process.argv[2] === 'init') {
  const { runInitCommand } = await import('./init.js')
  await runInitCommand(process.argv.slice(3)).catch((err: unknown) => {
    console.error(`\n  Error: ${(err as Error).message}\n`)
    process.exit(1)
  })
} else {
  await import('./commands.js')
}
