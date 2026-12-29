import { existsSync } from 'node:fs'
import { resolve } from 'node:path'

/** Gazetta's own package.json, from the built or the source CLI; undefined if neither is found. */
export function findOwnPackageJson(): string | undefined {
  return ['../../package.json', '../package.json']
    .map(candidate => resolve(import.meta.dirname, candidate))
    .find(candidate => existsSync(candidate))
}
