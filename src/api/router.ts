import crypto from 'node:crypto'
import http from 'node:http'
import { docker, getContainerState } from '../docker.ts'
import { API_MAX_BODY_BYTES, API_PORT, IS_DEV, JWT_SECRET, TOKEN } from '../env.ts'
import { getErrorMessage } from '../errors.ts'
import { verifyJwt } from '../jwt.ts'
import type { AppConfig, Preview } from '../state.ts'
import { getApp, getPreview, isComposeApp } from '../state.ts'
import { isTLSEnabled } from '../url.ts'

const BEARER_PREFIX = 'Bearer '
const AUTH_WINDOW_MS = 60_000
const MAX_AUTH_FAILURES = 10
const DEFAULT_TAIL = 100

export type Handler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: Record<string, string>
) => Promise<void> | void

interface Route {
  method: string
  pattern: RegExp
  keys: string[]
  handler: Handler
}

const routes: Route[] = []

export function route(method: string, path: string, handler: Handler) {
  const keys: string[] = []
  const pattern = new RegExp(
    '^' +
      path.replace(/:([^/]+)/g, (_, k) => {
        keys.push(k)
        return '([^/]+)'
      }) +
      '$'
  )
  routes.push({ method, pattern, keys, handler })
}

/** Thrown for requests that are malformed in a way the client can fix; answered with the given status. */
export class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function matchRoute(method: string, url: string) {
  for (const candidate of routes) {
    if (candidate.method !== method) continue
    const match = url.match(candidate.pattern)
    if (match) {
      const params: Record<string, string> = {}
      candidate.keys.forEach((key, i) => {
        try {
          params[key] = decodeURIComponent(match[i + 1])
        } catch {
          // A lone "%" makes decodeURIComponent throw; this path is reachable without authentication.
          throw new HttpError(400, 'Malformed URL')
        }
      })
      return { handler: candidate.handler, params }
    }
  }
  return null
}

export function json<T>(res: http.ServerResponse, status: number, body: T) {
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(payload)
}

export function startSSE(res: http.ServerResponse): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive'
  })
}

export function sendSSE(res: http.ServerResponse, data: string): boolean {
  if (res.destroyed) return false
  res.write(`data: ${data}\n\n`)
  return true
}

export async function pipeSSE(res: http.ServerResponse, source: AsyncIterable<string | object>): Promise<void> {
  try {
    for await (const item of source) {
      const data = typeof item === 'string' ? item : JSON.stringify(item)
      if (!sendSSE(res, data)) break
    }
  } catch {
    /* stream ended */
  }
}

/**
 * Buffers a request body. API bodies are small JSON documents, so the limit is far below the proxy's
 * MAX_BODY_SIZE: the body is held in memory, and webhooks are buffered before they are authenticated.
 */
export function readBody(req: http.IncomingMessage, maxBytes = API_MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length'])
    if (declared > maxBytes) {
      reject(new HttpError(413, 'Request body too large'))
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > maxBytes) {
        chunks.length = 0
        req.destroy()
        reject(new HttpError(413, 'Request body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export function parseJSON<T = unknown>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

export function requireApp(name: string, res: http.ServerResponse): AppConfig | null {
  const app = getApp(name)
  if (!app) {
    json(res, 404, { error: 'App not found' })
    return null
  }
  return app
}

export function requirePreview(appName: string, label: string, res: http.ServerResponse): Preview | null {
  if (!requireApp(appName, res)) return null
  const preview = getPreview(appName, label)
  if (!preview) {
    json(res, 404, { error: 'Preview not found' })
    return null
  }
  return preview
}

export function maskValues(env: Record<string, string>): Record<string, string> {
  const masked: Record<string, string> = {}
  for (const [key, value] of Object.entries(env)) {
    masked[key] = value.length <= 4 ? '****' : value.slice(0, 4) + '****'
  }
  return masked
}

export function parseTail(url?: string): number {
  const raw = new URLSearchParams(url?.split('?')[1] ?? '').get('tail')
  if (!raw) return DEFAULT_TAIL
  const n = Number.parseInt(raw, 10)
  return n > 0 ? n : DEFAULT_TAIL
}

export function previewExpiresAt(ttlMs: number): string {
  return new Date(Date.now() + ttlMs).toISOString()
}

export function resolveImageWithTag(app: AppConfig, tag?: string): string | undefined {
  if (isComposeApp(app)) {
    return tag || app.trackTag || undefined
  }
  return `${app.image}:${tag ?? app.trackTag}`
}

export const ZERO_CONTAINER = 'zero'

export async function isZeroContainerRunning(): Promise<boolean> {
  try {
    const info = await docker.getContainer(ZERO_CONTAINER).inspect()
    return info.State.Running
  } catch {
    return false
  }
}

export async function findComposeContainer(entryService: string, project?: string): Promise<string | null> {
  const labels = [`com.docker.compose.service=${entryService}`]
  if (project) labels.push(`com.docker.compose.project=${project}`)
  const containers = await docker.listContainers({ filters: { label: labels } })
  return containers[0]?.Id ?? null
}

export async function resolveContainerStatus(
  containerId: string,
  isCompose: boolean,
  entryService?: string,
  project?: string
): Promise<'running' | 'stopped'> {
  if (isCompose) {
    const id = await findComposeContainer(entryService!, project)
    return id ? 'running' : 'stopped'
  }
  const state = await getContainerState(containerId)
  return state.running ? 'running' : 'stopped'
}

/** Only a dev server started without any secret is open; production refuses to start in that state. */
function isUnprotectedDevMode(): boolean {
  return IS_DEV && !TOKEN && !JWT_SECRET
}

function authenticateStaticToken(req: http.IncomingMessage): boolean {
  if (isUnprotectedDevMode()) return true
  // An empty TOKEN must never match "Bearer ", and without a JWT secret no token may be minted.
  if (!TOKEN || !JWT_SECRET) return false
  const header = Buffer.from(req.headers['authorization'] ?? '')
  const expected = Buffer.from(`Bearer ${TOKEN}`)
  if (header.length !== expected.length) return false
  return crypto.timingSafeEqual(header, expected)
}

function authenticate(req: http.IncomingMessage): boolean {
  if (isUnprotectedDevMode()) return true
  // Fail closed: a JWT "signed" with an empty secret can be forged by anyone.
  if (!JWT_SECRET) return false
  const header = req.headers['authorization'] ?? ''
  if (!header.startsWith(BEARER_PREFIX)) return false
  const token = header.slice(BEARER_PREFIX.length)
  return verifyJwt(JWT_SECRET, token) !== null
}

const authFailures = new Map<string, number[]>()

function cleanupAuthFailures() {
  const now = Date.now()
  for (const [ip, attempts] of authFailures) {
    const recent = attempts.filter((t) => now - t < AUTH_WINDOW_MS)
    if (recent.length === 0) {
      authFailures.delete(ip)
    } else {
      authFailures.set(ip, recent)
    }
  }
}

const authCleanupTimer = setInterval(cleanupAuthFailures, AUTH_WINDOW_MS)
authCleanupTimer.unref()

function isRateLimited(ip: string): boolean {
  const now = Date.now()
  const attempts = authFailures.get(ip) ?? []
  const recent = attempts.filter((t) => now - t < AUTH_WINDOW_MS)
  authFailures.set(ip, recent)
  return recent.length >= MAX_AUTH_FAILURES
}

function recordAuthFailure(ip: string) {
  const attempts = authFailures.get(ip) ?? []
  attempts.push(Date.now())
  authFailures.set(ip, attempts)
}

export { getErrorMessage } from '../errors.ts'

const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

/**
 * The API only listens on loopback and is reached through zero's own proxy, which overwrites X-Real-IP with
 * the peer address. Without this every caller would share the "127.0.0.1" rate-limit bucket, and anyone could
 * exhaust it for everybody else.
 */
function clientAddress(req: http.IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? ''
  const realIp = req.headers['x-real-ip']
  if (LOOPBACK_ADDRESSES.has(remote) && typeof realIp === 'string' && realIp !== '') return realIp
  return remote
}

/** Answers with an error unless the response has already started (SSE), in which case the stream is closed. */
function sendError(res: http.ServerResponse, status: number, message: string): void {
  if (res.destroyed) return
  if (res.headersSent) {
    res.end()
    return
  }
  // The rest of a refused body is never read, so the connection cannot be reused for another request.
  if (status === 413) res.setHeader('Connection', 'close')
  json(res, status, { error: message })
}

function respondToFailure(res: http.ServerResponse, err: unknown, isPublicRoute: boolean): void {
  if (err instanceof HttpError) {
    sendError(res, err.status, err.message)
    return
  }
  console.error('[api]', err)
  // Unauthenticated callers get no internals.
  sendError(res, 500, isPublicRoute ? 'Internal error' : getErrorMessage(err))
}

function handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
  const isWebhookRequest = (req.url ?? '').startsWith('/webhooks/')
  try {
    dispatch(req, res)
  } catch (err) {
    // A synchronous throw here would otherwise take the whole process (and every proxied app) down.
    respondToFailure(res, err, isWebhookRequest)
  }
}

function dispatch(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = (req.url ?? '/').split('?')[0]
  const method = req.method ?? 'GET'
  const clientIp = clientAddress(req)

  const isWebhook = url.startsWith('/webhooks/')
  const isAuthToken = url === '/auth/token' && method === 'POST'

  const isAuthorized = isWebhook || (isAuthToken ? authenticateStaticToken(req) : authenticate(req))
  if (!isAuthorized) {
    if (isRateLimited(clientIp)) {
      res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '60' })
      res.end(JSON.stringify({ error: 'Too many requests' }))
      return
    }
    recordAuthFailure(clientIp)
    console.warn(`[api] Auth failure from ${clientIp}: ${method} ${url}`)
    json(res, 401, { error: 'Unauthorized' })
    return
  }

  const match = matchRoute(method, url)
  if (!match) {
    json(res, 404, { error: 'Not found' })
    return
  }

  // The executor runs the handler right away and turns a synchronous throw
  // into a rejection, so sync and async handlers fail the same way.
  new Promise<void>((resolve) => resolve(match.handler(req, res, match.params))).catch((err) => {
    try {
      respondToFailure(res, err, isWebhook)
    } catch (responseErr) {
      console.error('[api] Failed to send error response:', responseErr)
    }
  })
}

function listenOn(server: http.Server, port: number, host?: string): Promise<void> {
  return new Promise((resolve) => server.listen(port, host, resolve))
}

export async function startApi() {
  const server = http.createServer(handleRequest)
  await listenOn(server, API_PORT, '127.0.0.1')
  console.log(`[api] Listening on 127.0.0.1:${API_PORT} (proxied via :${isTLSEnabled() ? 443 : 80})`)
  return server
}
