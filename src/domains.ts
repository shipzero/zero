/**
 * Wildcard domains (`*.example.com`) match exactly one extra label, like DNS wildcards and
 * wildcard certificates: `a.example.com` matches, `example.com` and `a.b.example.com` do not.
 */

import { isValidHostname } from './validate.ts'

const WILDCARD_PREFIX = '*.'
// Labels zero uses for preview deployments (`preview-<label>.<primary>`). Wildcards never match them, so a
// destroyed preview does not fall through to the production app and its leftover certificate is not renewed.
const PREVIEW_LABEL_PREFIX = 'preview-'

export function isWildcardDomain(domain: string): boolean {
  return domain.startsWith(WILDCARD_PREFIX)
}

/**
 * The wildcard pattern a host would match, e.g. `a.example.com` → `*.example.com`; null for single-label
 * hosts and for hosts in the preview label space (`preview-*`), which wildcards never cover.
 */
export function wildcardFor(host: string): string | null {
  const dot = host.indexOf('.')
  if (dot <= 0 || dot === host.length - 1) return null
  if (host.startsWith(PREVIEW_LABEL_PREFIX)) return null
  return `${WILDCARD_PREFIX}${host.slice(dot + 1)}`
}

/** Whether `host` is covered by the wildcard `pattern`. */
export function matchesWildcard(host: string, pattern: string): boolean {
  return isWildcardDomain(pattern) && wildcardFor(host) === pattern
}

/**
 * Rejects anything that is not a hostname, and malformed wildcards. Only a leading `*.` followed by at least
 * two labels is allowed (`*.example.com`); `*` anywhere else and bare `*.com` are refused. Domains are used as
 * file names for certificates, so path separators and the like must never get through.
 */
export function validateDomain(domain: string): void {
  if (typeof domain !== 'string' || domain === '') {
    throw new Error('Invalid domain: expected a hostname like app.example.com')
  }
  if (!domain.includes('*')) {
    if (!isValidHostname(domain)) {
      throw new Error(`Invalid domain "${domain}": expected a hostname like app.example.com`)
    }
    return
  }
  const rest = domain.slice(WILDCARD_PREFIX.length)
  if (
    !isWildcardDomain(domain) ||
    rest.includes('*') ||
    rest.split('.').filter(Boolean).length < 2 ||
    !isValidHostname(rest)
  ) {
    throw new Error(`Invalid wildcard domain "${domain}": use the form *.example.com`)
  }
}
