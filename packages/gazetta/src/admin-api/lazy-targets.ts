import type { StorageProvider, TargetConfig } from '../types.js'

/**
 * Returns a getter for the cross-target storage registry, built on first
 * call. The dev bootstrap pre-initialises only the editable target; routes
 * that reach any configured target build the rest lazily.
 *
 * The init promise is stored before anything awaits, so concurrent first
 * calls share one build. A failed build yields an empty registry.
 */
export function lazyTargetRegistry(
  preInit: Map<string, StorageProvider> | undefined,
  configs: Record<string, TargetConfig> | undefined,
): () => Promise<Map<string, StorageProvider>> {
  let targets: Map<string, StorageProvider> | null = preInit ?? null
  let initPromise: Promise<Map<string, StorageProvider>> | null = null
  return async () => {
    if (targets) return targets
    if (!configs || Object.keys(configs).length === 0) {
      targets = new Map()
      return targets
    }
    if (!initPromise) {
      initPromise = import('../targets.js')
        .then(({ createTargetRegistry }) => createTargetRegistry(configs))
        .then(t => {
          targets = t
          return t
        })
        .catch(() => {
          targets = new Map<string, StorageProvider>()
          return targets
        })
    }
    return initPromise
  }
}
