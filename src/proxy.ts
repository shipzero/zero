import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { getCachedCert, handleAcmeChallenge, loadCachedCert, obtainCert, obtainOnDemandCert } from './certs.ts'
import { isWildcardDomain, wildcardFor } from './domains.ts'
import {
  API_PORT,
  DEV_PORT,
  MAX_BODY_BYTES,
  PROXY_HEADERS_TIMEOUT_MS,
  PROXY_REQUEST_TIMEOUT_MS,
  PROXY_WS_IDLE_TIMEOUT_MS
} from './env.ts'
import { getErrorMessage } from './errors.ts'
import { isTLSEnabled } from './url.ts'
import { isValidHostname } from './validate.ts'

const MAX_CONNECTIONS = 1024
const MAX_CONNECTIONS_PER_IP = 128

const HOP_BY_HOP_HEADERS = new Set(['keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer'])

const SECURITY_HEADERS: Record<string, string> = {
  'strict-transport-security': 'max-age=63072000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN'
}

const connectionsPerIp = new Map<string, number>()

function trackConnectionsPerIp(server: net.Server | tls.Server): void {
  server.on('connection', (socket: net.Socket) => {
    const ip = socket.remoteAddress ?? ''
    const current = connectionsPerIp.get(ip) ?? 0

    if (current >= MAX_CONNECTIONS_PER_IP) {
      console.warn(`[proxy] Per-IP limit exceeded for ${ip} (${current} connections)`)
      socket.destroy()
      return
    }

    connectionsPerIp.set(ip, current + 1)

    socket.once('close', () => {
      const count = connectionsPerIp.get(ip) ?? 1
      if (count <= 1) {
        connectionsPerIp.delete(ip)
      } else {
        connectionsPerIp.set(ip, count - 1)
      }
    })
  })
}

const routes = new Map<string, number>()

/** Port for a host: an exact domain wins over a wildcard (`*.example.com`) covering it. */
export function resolveRoute(host: string): number | undefined {
  const exact = routes.get(host)
  if (exact !== undefined) return exact
  const wildcard = wildcardFor(host)
  return wildcard ? routes.get(wildcard) : undefined
}

export function hasProxyRoute(domain: string): boolean {
  return resolveRoute(domain) !== undefined
}

/** True when the host is only routed through a wildcard, so its certificate is issued on demand. */
export function isOnDemandHost(host: string): boolean {
  if (routes.has(host)) return false
  const wildcard = wildcardFor(host)
  return wildcard !== null && routes.has(wildcard)
}

export function updateProxyRoute(domain: string, port: number) {
  routes.set(domain, port)
  console.log(`[proxy] route updated: ${domain} → :${port}`)
}

export function removeProxyRoute(domain: string) {
  routes.delete(domain)
}

export function routeApp(app: { domains: string[]; hostPort?: number }, containerPort: number) {
  if (app.domains.length > 0) {
    for (const domain of app.domains) {
      updateProxyRoute(domain, containerPort)
    }
  } else if (app.hostPort) {
    updatePortRoute(app.hostPort, containerPort)
  }
}

export function unrouteApp(app: { domains: string[]; hostPort?: number }) {
  for (const domain of app.domains) {
    removeProxyRoute(domain)
  }
  if (app.hostPort) {
    removePortRoute(app.hostPort)
  }
}

/** Request headers for the upstream: hop-by-hop headers dropped, forwarding headers set by the proxy itself. */
function buildForwardHeaders(req: http.IncomingMessage): Record<string, string | string[] | undefined> {
  const clientIp = req.socket.remoteAddress ?? ''
  const forwardedFor = req.headers['x-forwarded-for']
  const isEncrypted = 'encrypted' in req.socket

  const headers: Record<string, string | string[] | undefined> = {}
  for (const [key, value] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP_HEADERS.has(key)) headers[key] = value
  }
  // Apps rely on these (IP allowlists, rate limits, secure cookies), so a client must never be able to set them.
  headers['x-forwarded-for'] = forwardedFor ? `${forwardedFor}, ${clientIp}` : clientIp
  headers['x-real-ip'] = clientIp
  headers['x-forwarded-proto'] = isEncrypted ? 'https' : 'http'
  return headers
}

/** Runs a request listener so that a synchronous throw answers with 500 instead of crashing the process. */
function guarded(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): (req: http.IncomingMessage, res: http.ServerResponse) => void {
  return (req, res) => {
    try {
      handler(req, res)
    } catch (err) {
      console.error(`[proxy] Request failed: ${getErrorMessage(err)}`)
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end('Internal error')
      } else {
        res.destroy()
      }
    }
  }
}

function forwardTo(req: http.IncomingMessage, res: http.ServerResponse, targetPort: number) {
  const clientIp = req.socket.remoteAddress ?? ''

  const contentLength = Number.parseInt(req.headers['content-length'] ?? '', 10)
  if (contentLength > MAX_BODY_BYTES) {
    res.writeHead(413, { 'Content-Type': 'text/plain' })
    res.end('Request entity too large')
    return
  }

  const headers = buildForwardHeaders(req)

  let receivedBytes = 0
  req.on('data', (chunk: Buffer) => {
    receivedBytes += chunk.length
    if (receivedBytes > MAX_BODY_BYTES) {
      req.destroy()
      upstream.destroy()
      if (!res.headersSent) {
        res.writeHead(413, { 'Content-Type': 'text/plain' })
        res.end('Request entity too large')
      }
    }
  })

  const isApiRequest = targetPort === API_PORT
  const upstream = http.request(
    {
      hostname: '127.0.0.1',
      port: targetPort,
      path: req.url,
      method: req.method,
      headers,
      timeout: isApiRequest ? 0 : PROXY_REQUEST_TIMEOUT_MS
    },
    (proxyRes) => {
      const status = proxyRes.statusCode ?? 502
      console.log(`[proxy] ${clientIp} ${req.method} ${req.headers.host}${req.url} → ${status}`)
      const responseHeaders = { ...proxyRes.headers, ...SECURITY_HEADERS }
      res.writeHead(status, responseHeaders)
      proxyRes.pipe(res)
    }
  )

  upstream.on('timeout', () => {
    upstream.destroy()
    if (!res.headersSent) {
      res.writeHead(504, { 'Content-Type': 'text/plain' })
      res.end('Gateway timeout')
    }
  })

  upstream.on('error', (err) => {
    console.error(`[proxy] Upstream error: ${err.message}`)
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' })
      res.end('Upstream unreachable')
    }
  })

  req.pipe(upstream)
}

function proxyRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const host = (req.headers.host ?? '').split(':')[0]
  const port = resolveRoute(host)

  if (!port) {
    const clientIp = req.socket.remoteAddress ?? ''
    console.warn(`[proxy] ${clientIp} ${req.method} ${req.headers.host}${req.url} → 502 (no route for "${host}")`)
    res.writeHead(502, { 'Content-Type': 'text/plain' })
    res.end('Bad gateway')
    return
  }

  forwardTo(req, res, port)
}

const RESPONSE_HEADERS_REPLACED_ON_CLOSE = new Set(['connection', 'keep-alive', 'transfer-encoding'])

function writeRawResponse(
  socket: net.Socket,
  statusCode: number,
  statusMessage: string,
  headers: Array<[string, string]>
): void {
  const lines = headers.map(([key, value]) => `${key}: ${value}`).join('\r\n')
  socket.write(`HTTP/1.1 ${statusCode} ${statusMessage}\r\n${lines}${lines ? '\r\n' : ''}\r\n`)
}

function rejectUpgrade(socket: net.Socket, statusCode: number, statusMessage: string): void {
  if (socket.destroyed) return
  if (socket.writable) {
    writeRawResponse(socket, statusCode, statusMessage, [
      ['Connection', 'close'],
      ['Content-Length', '0']
    ])
  }
  socket.destroy()
}

function rawHeaderPairs(rawHeaders: string[]): Array<[string, string]> {
  const pairs: Array<[string, string]> = []
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) pairs.push([rawHeaders[i]!, rawHeaders[i + 1]!])
  return pairs
}

/**
 * Proxies a request carrying an `Upgrade` header (WebSockets). The request goes through a real HTTP client, so
 * the upstream sees the same proxy-controlled forwarding headers as any other request, and the raw byte tunnel
 * only opens once the upstream answered `101 Switching Protocols`. If it answers anything else, that single
 * response is relayed and the connection closed: a client can never keep a raw connection to the upstream and
 * send further requests around the proxy.
 */
function proxyUpgrade(req: http.IncomingMessage, clientSocket: net.Socket, head: Buffer, targetPort?: number) {
  const host = (req.headers.host ?? '').split(':')[0]
  const port = targetPort ?? resolveRoute(host)

  if (!port) {
    clientSocket.destroy()
    return
  }

  const clientIp = req.socket.remoteAddress ?? ''
  console.log(`[proxy] ${clientIp} UPGRADE ${req.headers.host}${req.url}`)

  if (req.headers['transfer-encoding'] !== undefined) {
    rejectUpgrade(clientSocket, 400, 'Bad Request')
    return
  }
  const declaredLength = req.headers['content-length']
  const bodyLength = declaredLength === undefined ? 0 : Number(declaredLength)
  if (!Number.isSafeInteger(bodyLength) || bodyLength < 0) {
    rejectUpgrade(clientSocket, 400, 'Bad Request')
    return
  }
  if (bodyLength > MAX_BODY_BYTES) {
    rejectUpgrade(clientSocket, 413, 'Payload Too Large')
    return
  }

  const upstreamReq = http.request({
    hostname: '127.0.0.1',
    port,
    path: req.url,
    method: req.method,
    headers: buildForwardHeaders(req),
    agent: false,
    timeout: PROXY_REQUEST_TIMEOUT_MS
  })

  // A request body (rare: an upgrade offered on a POST) is forwarded up to its declared length and no further.
  let remainingBody = bodyLength
  const feedBody = (chunk: Buffer) => {
    if (remainingBody <= 0) return
    const part = chunk.subarray(0, remainingBody)
    remainingBody -= part.length
    upstreamReq.write(part)
    if (remainingBody === 0) upstreamReq.end()
  }

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy()
    rejectUpgrade(clientSocket, 504, 'Gateway Timeout')
  })
  upstreamReq.on('error', (err) => {
    console.error(`[proxy] Upstream error: ${err.message}`)
    rejectUpgrade(clientSocket, 502, 'Bad Gateway')
  })
  clientSocket.on('error', () => upstreamReq.destroy())
  clientSocket.on('close', () => upstreamReq.destroy())

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
    clientSocket.removeListener('data', feedBody)
    upstreamSocket.setTimeout(0)

    writeRawResponse(
      clientSocket,
      upstreamRes.statusCode ?? 101,
      upstreamRes.statusMessage ?? 'Switching Protocols',
      rawHeaderPairs(upstreamRes.rawHeaders)
    )
    if (upstreamHead.length > 0) clientSocket.write(upstreamHead)
    if (bodyLength === 0 && head.length > 0) upstreamSocket.write(head)

    const closeBoth = () => {
      clientSocket.destroy()
      upstreamSocket.destroy()
    }
    const resetIdleTimeout = () => clientSocket.setTimeout(PROXY_WS_IDLE_TIMEOUT_MS, closeBoth)
    resetIdleTimeout()
    clientSocket.on('data', resetIdleTimeout)
    upstreamSocket.on('data', resetIdleTimeout)

    upstreamSocket.on('error', closeBoth)
    upstreamSocket.on('close', () => clientSocket.destroy())
    clientSocket.on('error', closeBoth)
    clientSocket.on('close', () => upstreamSocket.destroy())

    upstreamSocket.pipe(clientSocket)
    clientSocket.pipe(upstreamSocket)
  })

  upstreamReq.on('response', (upstreamRes) => {
    // The upstream did not switch protocols: relay this one response and close.
    clientSocket.removeListener('data', feedBody)
    const headers = rawHeaderPairs(upstreamRes.rawHeaders).filter(
      ([key]) => !RESPONSE_HEADERS_REPLACED_ON_CLOSE.has(key.toLowerCase()) && !(key.toLowerCase() in SECURITY_HEADERS)
    )
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) headers.push([key, value])
    headers.push(['Connection', 'close'])
    writeRawResponse(clientSocket, upstreamRes.statusCode ?? 502, upstreamRes.statusMessage ?? '', headers)
    upstreamRes.on('error', () => clientSocket.destroy())
    upstreamRes.pipe(clientSocket)
  })

  if (bodyLength === 0) {
    upstreamReq.end()
  } else {
    if (head.length > 0) feedBody(head)
    clientSocket.on('data', feedBody)
  }
}

/** Upgrade listener that destroys the socket instead of crashing the process when proxying throws. */
function guardedUpgrade(targetPort?: () => number) {
  return (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    try {
      proxyUpgrade(req, socket, head, targetPort?.())
    } catch (err) {
      console.error(`[proxy] Upgrade failed: ${getErrorMessage(err)}`)
      socket.destroy()
    }
  }
}

const portListeners = new Map<number, { server: http.Server; targetPort: number }>()

function updatePortRoute(hostPort: number, targetPort: number) {
  const existing = portListeners.get(hostPort)
  if (existing) {
    existing.targetPort = targetPort
    console.log(`[proxy] port route updated: :${hostPort} → :${targetPort}`)
    return
  }

  const entry = { server: null as unknown as http.Server, targetPort }
  const server = http.createServer(
    guarded((req, res) => {
      forwardTo(req, res, entry.targetPort)
    })
  )
  // A host-port listener always goes to its own app, whatever the Host header says.
  server.on(
    'upgrade',
    guardedUpgrade(() => entry.targetPort)
  )
  applyServerLimits(server)
  trackConnectionsPerIp(server)
  entry.server = server

  server.on('error', (err) => {
    console.error(`[proxy] Failed to listen on :${hostPort}: ${err.message}`)
    portListeners.delete(hostPort)
  })

  server.listen(hostPort, () => {
    console.log(`[proxy] port listener started: :${hostPort} → :${targetPort}`)
  })

  portListeners.set(hostPort, entry)
}

export function removePortRoute(hostPort: number) {
  const entry = portListeners.get(hostPort)
  if (!entry) return
  entry.server.close()
  portListeners.delete(hostPort)
  console.log(`[proxy] port listener closed: :${hostPort}`)
}

export async function closeAllPortListeners(): Promise<void> {
  const closes = [...portListeners.values()].map(
    (entry) => new Promise<void>((resolve) => entry.server.close(() => resolve()))
  )
  portListeners.clear()
  await Promise.all(closes)
}

function applyServerLimits(server: http.Server) {
  server.requestTimeout = PROXY_REQUEST_TIMEOUT_MS
  server.headersTimeout = PROXY_HEADERS_TIMEOUT_MS
  server.maxConnections = MAX_CONNECTIONS
}

export function startTLSProxy() {
  const server = tls.createServer({
    minVersion: 'TLSv1.2',
    SNICallback: (servername, callback) => {
      try {
        // The server name is attacker-controlled and ends up as a file name and in an ACME order.
        const domain = servername.toLowerCase()
        if (!isValidHostname(domain) || !hasProxyRoute(domain)) {
          callback(new Error('Unknown domain'))
          return
        }

        const cached = getCachedCert(domain)
        if (cached) return callback(null, cached)

        const fromDisk = loadCachedCert(domain)
        if (fromDisk) return callback(null, fromDisk)

        if (!isTLSEnabled()) {
          callback(new Error(`No EMAIL set, cannot obtain cert for ${domain}`))
          return
        }
        const issue = isOnDemandHost(domain) ? obtainOnDemandCert : obtainCert
        issue(domain)
          .then((ctx) => callback(null, ctx))
          .catch((err) => callback(err))
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)))
      }
    }
  })

  // Non-listening HTTP server to parse decrypted TLS sockets as HTTP requests
  const httpHandler = http.createServer(guarded(proxyRequest))
  httpHandler.on('upgrade', guardedUpgrade())
  applyServerLimits(httpHandler)

  server.on('secureConnection', (socket) => {
    httpHandler.emit('connection', socket)
  })

  trackConnectionsPerIp(server)
  server.listen(443, () => console.log('[proxy] TLS listening on :443'))
  return server
}

export function startHTTPProxy() {
  const server = http.createServer(
    guarded((req, res) => {
      const url = req.url ?? '/'

      if (handleAcmeChallenge(url, res)) return

      if (isTLSEnabled()) {
        const host = req.headers.host ?? ''
        res.writeHead(301, { Location: `https://${host}${url}` })
        res.end()
        return
      }

      proxyRequest(req, res)
    })
  )

  server.on('upgrade', guardedUpgrade())
  applyServerLimits(server)
  trackConnectionsPerIp(server)
  server.listen(80, () => console.log('[proxy] HTTP listening on :80'))
  return server
}

export function startDevProxy() {
  const server = http.createServer(guarded(proxyRequest))
  server.on('upgrade', guardedUpgrade())
  applyServerLimits(server)
  trackConnectionsPerIp(server)

  server.listen(DEV_PORT, () => console.log(`[proxy] dev mode — HTTP listening on :${DEV_PORT}`))
  return server
}

export function restoreRoutes(
  apps: Array<{
    domains: string[]
    hostPort?: number
    deployments: Array<{ port: number }>
    previews: Record<string, { domain: string; port: number }>
  }>
) {
  for (const app of apps) {
    const deployment = app.deployments[0]
    if (!deployment) continue

    if (app.domains.length > 0) {
      for (const domain of app.domains) {
        updateProxyRoute(domain, deployment.port)
        // A wildcard has no certificate of its own; its hosts get theirs on demand.
        if (!isWildcardDomain(domain)) loadCachedCert(domain)
      }
    } else if (app.hostPort) {
      updatePortRoute(app.hostPort, deployment.port)
    }

    for (const preview of Object.values(app.previews ?? {})) {
      updateProxyRoute(preview.domain, preview.port)
      loadCachedCert(preview.domain)
    }
  }
}
