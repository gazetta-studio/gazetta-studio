/**
 * Deletion-only gate for the mechanical-cleanup recipe.
 *
 * That recipe has no counterfactual, so its safety rests on the diff
 * being pure deletion. The orchestrator checks this mechanically on
 * Agent A's branch before Agent B runs, rather than trusting Agent A's
 * own claim.
 */

export type DeletionGateResult = { ok: true } | { ok: false; reason: string }

/**
 * Judge `git diff --numstat` output. Any added line, binary change, rename,
 * row that deletes nothing or empty diff fails: an added line means the
 * change did more than delete, and a `0 0` row (a mode change,
 * an empty new file) changes a file without deleting from it.
 */
export function checkDeletionOnly(numstat: string): DeletionGateResult {
  const rows = numstat
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
  if (rows.length === 0) return { ok: false, reason: 'the branch changes no files' }

  const offending: string[] = []
  for (const row of rows) {
    const [added, deleted, ...pathParts] = row.split('\t')
    const path = pathParts.join('\t')
    if (added === '-') offending.push(`${path} (binary change)`)
    else if (Number(added) !== 0) offending.push(`${path} (+${added})`)
    // git writes a rename as `old => new` or `dir/{old => new}`.
    else if (path.includes(' => ')) offending.push(`${path} (rename)`)
    else if (Number(deleted) === 0) offending.push(`${path} (nothing deleted)`)
  }
  if (offending.length > 0) {
    return {
      ok: false,
      reason: `mechanical-cleanup diffs may only delete lines, but these files add lines, are renamed or delete nothing: ${offending.join(', ')}`,
    }
  }
  return { ok: true }
}
