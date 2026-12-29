import { existsSync, readdirSync, statSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Where a template's custom editor lives in `admin/editors/`: a flat file
 * (`hero.tsx`) or a directory with an index (`hero/index.tsx`). The dev schema
 * route, the production build and `gazetta validate` all resolve editors here,
 * so an editor found by one is loaded by the others.
 */

const FLAT_EXTENSIONS = ['.tsx', '.ts'] as const
const INDEX_FILES = ['index.tsx', 'index.ts'] as const
/** The production build also bundles flat `.jsx` editors. */
const BUILD_FLAT_EXTENSIONS = [...FLAT_EXTENSIONS, '.jsx'] as const

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** The entry file of a template's editor, or null when it has none. */
export async function findEditorEntry(editorsDir: string, templateName: string): Promise<string | null> {
  for (const ext of FLAT_EXTENSIONS) {
    const path = join(editorsDir, `${templateName}${ext}`)
    if (await exists(path)) return path
  }
  for (const index of INDEX_FILES) {
    const path = join(editorsDir, templateName, index)
    if (await exists(path)) return path
  }
  return null
}

export interface EditorEntry {
  /** Template name; the production bundle is `editors/<name>.js`. */
  name: string
  entryPoint: string
}

/**
 * Every editor in `editorsDir` the production build bundles, one per name.
 * When a template has several, `findEditorEntry`'s choice wins, so production
 * mounts the editor dev does.
 */
export function listEditorEntries(editorsDir: string): EditorEntry[] {
  if (!existsSync(editorsDir)) return []
  const names = new Set<string>()
  for (const file of readdirSync(editorsDir)) {
    if (file.startsWith('.') || file.startsWith('_')) continue
    // statSync follows symlinks; a broken one is skipped.
    const stat = statSync(join(editorsDir, file), { throwIfNoEntry: false })
    if (stat?.isDirectory()) names.add(file)
    else if (stat && BUILD_FLAT_EXTENSIONS.some(x => file.endsWith(x))) names.add(file.replace(/\.(ts|tsx|jsx)$/, ''))
  }
  const entries: EditorEntry[] = []
  for (const name of [...names].sort()) {
    const candidates = [...BUILD_FLAT_EXTENSIONS.map(x => `${name}${x}`), ...INDEX_FILES.map(f => join(name, f))]
    const file = candidates.find(f => existsSync(join(editorsDir, f)))
    if (file) entries.push({ name, entryPoint: join(editorsDir, file) })
  }
  return entries
}
