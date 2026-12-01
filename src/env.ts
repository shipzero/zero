import { parseDuration } from './duration.ts'
import { parseSize } from './size.ts'

export const IS_DEV = process.env.NODE_ENV !== 'production'
export const DOMAIN = process.env.DOMAIN ?? ''
export const EMAIL = process.env.EMAIL ?? ''
export const TOKEN = process.env.TOKEN ?? ''
export const JWT_SECRET = process.env.JWT_SECRET ?? ''
export const API_PORT = Number(process.env.API_PORT ?? 2020)
export const DEV_PORT = Number(process.env.DEV_PORT ?? 8080)
export const STATE_PATH = process.env.STATE_PATH ?? (IS_DEV ? '.zero/state.json' : '/var/lib/zero/state.json')
export const CERTS_DIR = process.env.CERTS_PATH ?? (IS_DEV ? '.zero/certs' : '/var/lib/zero/certs')
export const CERT_RENEW_BEFORE_DAYS = Number(process.env.CERT_RENEW_BEFORE_DAYS ?? 30)
export const CERT_RENEW_INTERVAL_MS = Number(process.env.CERT_RENEW_INTERVAL_MS ?? 12 * 60 * 60 * 1000)
// On-demand certificates for hosts under a wildcard domain (*.example.com)
export const ON_DEMAND_TLS_ASK = process.env.ON_DEMAND_TLS_ASK ?? ''
export const ON_DEMAND_TLS_PER_HOUR = Number(process.env.ON_DEMAND_TLS_PER_HOUR ?? 20)
export const COMPOSE_BASE_DIR = process.env.COMPOSE_DIR ?? (IS_DEV ? '.zero/compose' : '/var/lib/zero/compose')

function safeParseDuration(name: string, value: string, fallback: string): number {
  try {
    return parseDuration(value)
  } catch {
    console.error(`[config] Invalid ${name} "${value}", falling back to ${fallback}`)
    return parseDuration(fallback)
  }
}

export const PREVIEW_TTL_MS = safeParseDuration('PREVIEW_TTL', process.env.PREVIEW_TTL ?? '7d', '7d')
export const PROXY_REQUEST_TIMEOUT_MS = safeParseDuration(
  'PROXY_REQUEST_TIMEOUT',
  process.env.PROXY_REQUEST_TIMEOUT ?? '5m',
  '5m'
)
export const PROXY_HEADERS_TIMEOUT_MS = safeParseDuration(
  'PROXY_HEADERS_TIMEOUT',
  process.env.PROXY_HEADERS_TIMEOUT ?? '30s',
  '30s'
)
export const PROXY_WS_IDLE_TIMEOUT_MS = safeParseDuration(
  'PROXY_WS_IDLE_TIMEOUT',
  process.env.PROXY_WS_IDLE_TIMEOUT ?? '30m',
  '30m'
)

function safeParseSize(value: string, fallback: string): number {
  try {
    return parseSize(value)
  } catch {
    console.error(`[config] Invalid MAX_BODY_SIZE "${value}", falling back to ${fallback}`)
    return parseSize(fallback)
  }
}

export const MAX_BODY_BYTES = safeParseSize(process.env.MAX_BODY_SIZE ?? '100m', '100m')

// Bodies the API buffers in memory (deploy payloads with a compose file, env updates, webhooks). Independent of
// MAX_BODY_SIZE, which limits what the proxy streams through to apps.
export const API_MAX_BODY_BYTES = 10 * 1024 * 1024
export const WEBHOOK_MAX_BODY_BYTES = 1024 * 1024
