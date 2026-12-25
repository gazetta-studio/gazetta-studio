/**
 * The capability a page or fragment save needs (#1395). A save of a
 * translation (`?locale=` naming a language other than the site's
 * default) passes with `edit:pages` / `edit:fragments` or with
 * `edit:locale-variants`; any other save needs the kind's own
 * capability (design-auth-rbac.md, Locale check).
 */
import type { Context } from 'hono'
import { createMiddleware } from 'hono/factory'
import { defaultLocaleFor, isValidLocale } from '../../locale.js'
import type { SiteManifest } from '../../types.js'
import type { SourceContextResolver } from '../source-context.js'
import type { AuditEnv } from './audit.js'
import { denyWithoutCapability, denyWithoutEither } from './capability.js'

export type EditableKind = 'page' | 'fragment'

/** Whether a save with `locale` writes a translation, not the default-language manifest. */
export function isTranslationSave(locale: string | undefined, site: SiteManifest | undefined): boolean {
  if (locale === undefined || !isValidLocale(locale)) return false
  return locale.toLowerCase() !== (site ? defaultLocaleFor(site) : 'en').toLowerCase()
}

/** The 401/403 for a save of `kind` in `locale`, or null when the principal may make it. */
export function denyItemEdit(
  c: Context<AuditEnv>,
  kind: EditableKind,
  locale: string | undefined,
  site: SiteManifest | undefined,
): Promise<Response | null> {
  const capability = `edit:${kind}s`
  return isTranslationSave(locale, site)
    ? denyWithoutEither(c, capability, 'edit:locale-variants')
    : denyWithoutCapability(c, capability)
}

/** Route middleware for the single save: reads `?target=` and `?locale=`. */
export function requireItemEdit(kind: EditableKind, resolve: SourceContextResolver) {
  return createMiddleware<AuditEnv>(async (c, next) => {
    const locale = c.req.query('locale')
    // Only a translation can pass without the kind's capability, so the
    // target is resolved only then.
    const site = isValidLocale(locale ?? '') ? (await resolve(c.req.query('target'))).manifest : undefined
    const denied = await denyItemEdit(c, kind, locale, site)
    if (denied) return denied
    await next()
  })
}
