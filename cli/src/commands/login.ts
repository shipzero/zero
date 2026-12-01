import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { saveConfig } from '../config.ts'
import { logError, logInfo, logSuccess, logWarn, spinner } from '../ui.ts'

export async function login(positionals: string[], _flags: Record<string, string | true>): Promise<void> {
  const ssh = positionals[0]

  if (!ssh || !isValidSshTarget(ssh)) {
    logError('Usage: zero login <user@server>')
    console.error('Example: zero login root@example.com')
    process.exit(1)
  }

  const server = ssh.split('@').pop()!

  logInfo(`Connecting to ${ssh}...`)
  const session = await sshMintSession(ssh)
  if (!session) {
    logError(`Connection failed — check that you can ssh to ${ssh}`)
    process.exit(1)
  }
  const jwt = session.token

  const spin = spinner(`Resolving zero API on ${server}...`)
  const resolved = await resolveApiUrl(server, jwt, session.isTlsConfigured)
  spin.stop()
  if (resolved.kind === 'https-required') {
    logError(`The server has HTTPS configured, but https://${server} did not answer with a valid certificate`)
    console.error('Not falling back to plain HTTP: that would send your credentials unencrypted.')
    process.exit(1)
  }
  if (resolved.kind === 'unreachable') {
    logError('Server unreachable — is zero running?')
    process.exit(1)
  }
  const host = resolved.url
  if (host.startsWith('http://')) {
    logWarn('Connected over plain HTTP — the API token and everything you deploy are sent unencrypted')
    logWarn('Set a domain and EMAIL in /opt/zero/.env on the server to enable HTTPS')
  }

  saveConfig({ host, token: jwt, ssh })
  ensureGitignore()
  logSuccess(`Linked to ${host}`)
  logInfo('Use with Claude: run "zero mcp add"')
}

// Besides minting a token, report over the trusted SSH channel whether the server has TLS configured, so the
// CLI knows when a failing HTTPS connection must not be answered with a downgrade to HTTP.
const TLS_MARKER = 'zero-tls='
const DOMAIN_MARKER = 'zero-domain='
const SSH_COMMAND =
  'source /opt/zero/.env && curl -sf -H "Authorization: Bearer ${TOKEN}" -X POST http://127.0.0.1:2020/auth/token' +
  ` && echo && echo "${TLS_MARKER}\${EMAIL:+on}" && echo "${DOMAIN_MARKER}\${DOMAIN:-}"`

const IPV4_PATTERN = /^\d+\.\d+\.\d+\.\d+$/
const SSH_TARGET_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*@[A-Za-z0-9_[][A-Za-z0-9_.:[\]-]*$/

/**
 * `user@host`, nothing else. The target is passed to `ssh` as an argument and is re-read from
 * `.zero/config.json` on every token refresh, so a value such as `-oProxyCommand=…@x` (for example from a
 * config file committed to a cloned repository) would otherwise run arbitrary commands.
 */
export function isValidSshTarget(ssh: unknown): ssh is string {
  return typeof ssh === 'string' && ssh.length <= 320 && SSH_TARGET_PATTERN.test(ssh)
}

function sshExec(ssh: string, command: string): Promise<{ stdout: string; ok: boolean }> {
  return new Promise((resolve) => {
    if (!isValidSshTarget(ssh)) {
      logError(`Refusing to run ssh with an invalid target "${ssh}" — expected user@server`)
      resolve({ stdout: '', ok: false })
      return
    }
    // "--" ends option parsing, so the target can never be read as an ssh option.
    const child = spawn('ssh', ['--', ssh, command], { stdio: ['inherit', 'pipe', 'inherit'] })
    let stdout = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString()
    })
    child.on('error', () => resolve({ stdout: '', ok: false }))
    child.on('close', (code) => {
      if (code !== 0) {
        resolve({ stdout: '', ok: false })
        return
      }
      resolve({ stdout: stdout.trim(), ok: true })
    })
  })
}

interface SshSession {
  token: string
  isTlsConfigured: boolean
}

export function parseSshOutput(stdout: string): SshSession | null {
  const lines = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const jsonLine = lines.find((line) => line.startsWith('{'))
  if (!jsonLine) return null
  try {
    const parsed = JSON.parse(jsonLine) as { token?: unknown }
    if (typeof parsed.token !== 'string' || !parsed.token) return null
    // Mirrors the server: TLS is on when EMAIL is set and DOMAIN is a real domain, not an IP address.
    const domain = lines.find((line) => line.startsWith(DOMAIN_MARKER))?.slice(DOMAIN_MARKER.length) ?? ''
    const isTlsConfigured = lines.includes(`${TLS_MARKER}on`) && domain !== '' && !IPV4_PATTERN.test(domain)
    return { token: parsed.token, isTlsConfigured }
  } catch {
    return null
  }
}

async function sshMintSession(ssh: string): Promise<SshSession | null> {
  const { stdout, ok } = await sshExec(ssh, SSH_COMMAND)
  if (!ok) return null

  if (!stdout) {
    logError('Failed to obtain token — is zero running on the server?')
    return null
  }

  const session = parseSshOutput(stdout)
  if (!session) logError('Unexpected response from server')
  return session
}

export async function sshMintJwt(ssh: string): Promise<string | null> {
  return (await sshMintSession(ssh))?.token ?? null
}

function tryUrl(url: string, token: string): Promise<boolean> {
  return new Promise((resolve) => {
    const parsed = new URL(url)
    const transport = parsed.protocol === 'https:' ? https : http
    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: '/version',
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        timeout: 10_000
      },
      (res) => {
        res.resume()
        resolve(res.statusCode === 200)
      }
    )
    req.on('timeout', () => {
      req.destroy()
      resolve(false)
    })
    req.on('error', () => resolve(false))
    req.end()
  })
}

type ResolvedApi = { kind: 'ok'; url: string } | { kind: 'https-required' } | { kind: 'unreachable' }

async function resolveApiUrl(server: string, token: string, isTlsConfigured: boolean): Promise<ResolvedApi> {
  const httpsUrl = `https://${server}`
  if (await tryUrl(httpsUrl, token)) return { kind: 'ok', url: httpsUrl }

  // The server serves HTTPS for a domain once EMAIL is set. If HTTPS then fails, someone may be interfering
  // with the connection: never hand the token to whoever answers on port 80 instead.
  if (isTlsConfigured && !IPV4_PATTERN.test(server)) return { kind: 'https-required' }

  const httpUrl = `http://${server}`
  if (await tryUrl(httpUrl, token)) return { kind: 'ok', url: httpUrl }

  return { kind: 'unreachable' }
}

function ensureGitignore(): void {
  const gitignorePath = path.join(process.cwd(), '.gitignore')
  if (!fs.existsSync(gitignorePath)) return

  const content = fs.readFileSync(gitignorePath, 'utf-8')
  if (content.includes('.zero')) return

  fs.appendFileSync(gitignorePath, '\n# zero\n.zero/\n')
  logInfo('Added .zero/ to .gitignore')
}
