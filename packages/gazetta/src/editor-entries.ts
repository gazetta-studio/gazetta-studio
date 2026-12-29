import { existsSync, readdirSync } from 'node:fs'
import { access } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Where a template's custom editor lives in `admin/editors/`: a flat file
 * (`hero.tsx`) or a directory with an index (`hero/index.tsx`). The dev schema
 * route, the production build and `hasEditorFile` all resolve editors here, so
 * an editor found by one is loaded by the others.
 */

const FLAT_EXTENSIONS = ['.tsx', '.ts'] as const
const INDEX_FILES = ['index.tsx', 'index.ts'] as const
/** The production build also bundles flat `.jsx` editors. */
const BUILD_FLAT_EXTENSIONS = ['.ts', '.tsx', '.jsx'] as const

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

/** Every editor in `editorsDir` the production build bundles. */
export function listEditorEntries(editorsDir: string): EditorEntry[] {
  if (!existsSync(editorsDir)) return []
  const entries: EditorEntry[] = []
  for (const e of readdirSync(editorsDir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name.startsWith('_')) continue
    if (e.isFile()) {
      const ext = BUILD_FLAT_EXTENSIONS.find(x => e.name.endsWith(x))
      if (ext) entries.push({ name: e.name.slice(0, -ext.length), entryPoint: join(editorsDir, e.name) })
    } else if (e.isDirectory()) {
      const index = INDEX_FILES.find(f => existsSync(join(editorsDir, e.name, f)))
      if (index) entries.push({ name: e.name, entryPoint: join(editorsDir, e.name, index) })
    }
  }
  return entries
}
