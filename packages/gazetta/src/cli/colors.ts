/** ANSI colour helpers for CLI output: no dependency, plain text when NO_COLOR is set or stdout isn't a terminal. */
const noColor = !!process.env.NO_COLOR || !process.stdout.isTTY

export const c = {
  bold: (s: string) => (noColor ? s : `\x1b[1m${s}\x1b[22m`),
  dim: (s: string) => (noColor ? s : `\x1b[2m${s}\x1b[22m`),
  cyan: (s: string) => (noColor ? s : `\x1b[36m${s}\x1b[39m`),
  green: (s: string) => (noColor ? s : `\x1b[32m${s}\x1b[39m`),
  yellow: (s: string) => (noColor ? s : `\x1b[33m${s}\x1b[39m`),
  red: (s: string) => (noColor ? s : `\x1b[31m${s}\x1b[39m`),
  magenta: (s: string) => (noColor ? s : `\x1b[35m${s}\x1b[39m`),
  bgGreen: (s: string) => (noColor ? s : `\x1b[42m\x1b[30m${s}\x1b[39m\x1b[49m`),
}
