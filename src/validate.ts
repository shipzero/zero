const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/
const TAG_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/
const HOST_LABEL = '[a-zA-Z0-9_](?:[a-zA-Z0-9_-]{0,61}[a-zA-Z0-9_])?'
const HOSTNAME_PATTERN = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})*$`)
const MAX_HOSTNAME_LENGTH = 253

export function isValidAppName(name: unknown): name is string {
  return typeof name === 'string' && NAME_PATTERN.test(name)
}

export function isValidPreviewLabel(label: unknown): label is string {
  return typeof label === 'string' && NAME_PATTERN.test(label)
}

export function isValidImageTag(tag: unknown): tag is string {
  return typeof tag === 'string' && TAG_PATTERN.test(tag)
}

export function isValidHostname(host: unknown): host is string {
  return typeof host === 'string' && host.length <= MAX_HOSTNAME_LENGTH && HOSTNAME_PATTERN.test(host)
}

const REGISTRY_SERVER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9.-]*(:\d{1,5})?$/
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Registry server like `ghcr.io`, `docker.io`, or `registry.internal:5000`. Must start alphanumeric (also rules out `__proto__`). */
export function isValidRegistryServer(server: unknown): server is string {
  if (typeof server !== 'string' || !REGISTRY_SERVER_PATTERN.test(server)) return false
  const [host, port] = server.split(':')
  if (!isValidHostname(host)) return false
  if (port !== undefined && !(Number(port) >= 0 && Number(port) <= 65535)) return false
  return !FORBIDDEN_OBJECT_KEYS.has(server)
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
