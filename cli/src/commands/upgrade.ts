import { execFileSync, execSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createClient, type MessageResponse, unwrap } from '../client.ts'
import { logError, logInfo, logSuccess, spinner } from '../ui.ts'
import { VERSION } from '../version.ts'

const REPO = 'shipzero/zero'

function baseVersion(version: string): string {
  return version.split('+')[0]
}

export async function upgrade(flags: Record<string, string | true>): Promise<void> {
  const shouldUpgradeServer = flags['server'] === true || flags['all'] === true
  const shouldUpgradeCli = flags['server'] !== true || flags['all'] === true
  const isForce = flags['force'] === true
  const isCanary = flags['canary'] === true

  if (shouldUpgradeCli) {
    upgradeCli(isForce, isCanary)
  }

  if (shouldUpgradeServer) {
    await upgradeServer(isCanary)
  }
}

function fetchLatestRelease(isCanary: boolean): { tag: string } {
  if (isCanary) {
    const json = execSync(`curl -fsSL https://api.github.com/repos/${REPO}/releases`, { encoding: 'utf8' })
    const releases = JSON.parse(json) as Array<{ tag_name: string; prerelease: boolean; created_at: string }>
    const preview = releases.filter((r) => r.prerelease).sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
    if (!preview) {
      logError('No canary release found')
      process.exit(1)
    }
    return { tag: preview.tag_name }
  }

  const json = execSync(`curl -fsSL https://api.github.com/repos/${REPO}/releases/latest`, { encoding: 'utf8' })
  const latest = JSON.parse(json) as { tag_name: string }
  return { tag: latest.tag_name }
}

function upgradeCli(isForce: boolean, isCanary: boolean): void {
  const platform = process.platform === 'darwin' ? 'zero-macos' : 'zero-linux'

  const { tag } = fetchLatestRelease(isCanary)
  // The tag comes from a network response and is used in a URL.
  if (!/^[A-Za-z0-9._+-]+$/.test(tag)) {
    logError(`Unexpected release tag "${tag}"`)
    process.exit(1)
  }

  if (tag === baseVersion(VERSION) && !isForce && !isCanary) {
    logInfo(`CLI already up to date (${VERSION})`)
    return
  }

  logInfo(
    tag === baseVersion(VERSION)
      ? `Reinstalling CLI ${baseVersion(VERSION)}...`
      : `Upgrading CLI ${baseVersion(VERSION)} → ${tag}...`
  )

  const downloadUrl = `https://github.com/${REPO}/releases/download/${tag}/${platform}`
  const installDir = path.join(os.homedir(), '.zero', 'bin')
  const target = path.join(installDir, 'zero')
  fs.mkdirSync(installDir, { recursive: true })

  // Download next to the target instead of a fixed name in the shared /tmp, where another local user could
  // swap the file before it is installed. No shell is involved, so nothing is interpolated into a command.
  const stagingDir = fs.mkdtempSync(path.join(installDir, '.upgrade-'))
  const staged = path.join(stagingDir, 'zero')
  try {
    execFileSync('curl', ['-fsSL', '--proto', '=https', '--tlsv1.2', downloadUrl, '-o', staged], { stdio: 'inherit' })
    fs.chmodSync(staged, 0o755)
    fs.renameSync(staged, target)
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }

  logSuccess(`CLI upgraded to ${tag}`)
}

async function upgradeServer(isCanary: boolean): Promise<void> {
  const { tag } = fetchLatestRelease(isCanary)
  const client = createClient()

  const { data: versionData } = await client.get<{ version: string }>('/version')
  const currentVersion = 'version' in versionData ? versionData.version : 'unknown'

  logInfo(`Upgrading server ${currentVersion} → ${tag}...`)
  const res = await client.post<MessageResponse>('/upgrade', { tag })
  unwrap(res, logError)

  logSuccess(`Server upgraded to ${tag} — zero will restart`)
}
