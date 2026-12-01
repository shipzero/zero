/**
 * Validation for identifiers that end up in file paths, container names, compose files and hostnames.
 * Everything here is deliberately strict: these values are joined into paths (`/var/lib/zero/compose/<name>`,
 * `<certs>/<domain>.key`) and written into YAML, so separators, dots-only segments and control characters
 * must never get through.
 */

const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/
const TAG_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/
const HOST_LABEL = '[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?'
const HOSTNAME_PATTERN = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`)
const MAX_HOSTNAME_LENGTH = 253

export function isValidAppName(name: unknown): name is string {
  return typeof name === 'string' && NAME_PATTERN.test(name)
}

/** Preview labels become part of a hostname (`preview-<label>.<domain>`), a container name and a directory. */
export function isValidPreviewLabel(label: unknown): label is string {
  return typeof label === 'string' && NAME_PATTERN.test(label)
}

export function isValidImageTag(tag: unknown): tag is string {
  return typeof tag === 'string' && TAG_PATTERN.test(tag)
}

/** A plain hostname: no wildcard, no port, no path, no trailing dot. */
export function isValidHostname(host: unknown): host is string {
  return typeof host === 'string' && host.length <= MAX_HOSTNAME_LENGTH && HOSTNAME_PATTERN.test(host)
}

export function assertValidAppName(name: unknown): asserts name is string {
  if (!isValidAppName(name)) {
    throw new Error(
      `Invalid app name "${String(name)}": use letters, digits, ".", "_" and "-" (max 63 characters, starting with a letter or digit)`
    )
  }
}

export function assertValidPreviewLabel(label: unknown): asserts label is string {
  if (!isValidPreviewLabel(label)) {
    throw new Error(
      `Invalid preview label "${String(label)}": use letters, digits, ".", "_" and "-" (max 63 characters, starting with a letter or digit)`
    )
  }
}
