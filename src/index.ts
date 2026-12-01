import { startApi } from './api.ts'
import { managedDomains, renewExpiringCerts, secureCertsDir } from './certs.ts'
import { pruneDanglingImages, startImagePruneInterval } from './docker.ts'
import { API_PORT, CERT_RENEW_INTERVAL_MS, DOMAIN, IS_DEV, JWT_SECRET, TOKEN } from './env.ts'
import { cleanupExpiredPreviews, startPreviewCleanupInterval } from './preview.ts'
import {
  closeAllPortListeners,
  restoreRoutes,
  startDevProxy,
  startHTTPProxy,
  startTLSProxy,
  updateProxyRoute
} from './proxy.ts'
import { getApps, loadState } from './state.ts'
import { isTLSEnabled } from './url.ts'
import { VERSION } from './version.ts'

if (!TOKEN) {
  if (IS_DEV) {
    console.warn('[warn] TOKEN not set — API is unprotected')
  } else {
    console.error('[fatal] TOKEN must be set in production')
    process.exit(1)
  }
}

if (!JWT_SECRET) {
  if (IS_DEV) {
    console.warn(
      TOKEN
        ? '[warn] JWT_SECRET not set — the API rejects every request until it is set'
        : '[warn] JWT_SECRET not set — API is unprotected'
    )
  } else {
    console.error('[fatal] JWT_SECRET must be set in production')
    process.exit(1)
  }
}

console.log('┌──────────┐')
console.log('│   zero   │')
console.log('└──────────┘')
console.log(`[zero] ${IS_DEV ? 'dev' : `${VERSION} (production)`}`)

// zero is the single entry point for every app on this server: one stray error in a connection or a background
// task must not take all of them down. Log it and keep serving.
let isReady = false
process.on('uncaughtException', (err) => {
  console.error('[zero] Uncaught exception:', err)
  // Failing to start (e.g. a port that is already taken) stays fatal so the container restarts visibly.
  const isListenFailure = (err as NodeJS.ErrnoException).syscall === 'listen'
  if (!isReady || isListenFailure) process.exit(1)
})
process.on('unhandledRejection', (reason) => {
  console.error('[zero] Unhandled rejection:', reason)
})

loadState()
secureCertsDir()
restoreRoutes(getApps())

void renewExpiringCerts(managedDomains(getApps(), DOMAIN))

const certRenewTimer = setInterval(() => {
  void renewExpiringCerts(managedDomains(getApps(), DOMAIN))
}, CERT_RENEW_INTERVAL_MS)
certRenewTimer.unref()

void cleanupExpiredPreviews()
const previewCleanupTimer = startPreviewCleanupInterval()
previewCleanupTimer.unref()

void pruneDanglingImages()
const imagePruneTimer = startImagePruneInterval()
imagePruneTimer.unref()

const servers = IS_DEV ? [startDevProxy()] : isTLSEnabled() ? [startHTTPProxy(), startTLSProxy()] : [startHTTPProxy()]

const apiServer = await startApi()
servers.push(apiServer)

if (DOMAIN) {
  updateProxyRoute(DOMAIN, API_PORT)
}

isReady = true
console.log('[zero] ready')

const GRACEFUL_TIMEOUT_MS = 10_000

function shutdown(signal: string) {
  console.log(`[zero] ${signal} received, draining connections...`)

  const timeout = setTimeout(() => {
    console.warn('[zero] Graceful timeout exceeded, forcing exit')
    process.exit(1)
  }, GRACEFUL_TIMEOUT_MS)
  timeout.unref()

  void closeAllPortListeners()

  let remaining = servers.length
  for (const server of servers) {
    server.close(() => {
      remaining--
      if (remaining === 0) {
        console.log('[zero] all connections closed, exiting')
        process.exit(0)
      }
    })
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
