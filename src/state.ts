import crypto from 'node:crypto'
import fs from 'node:fs'
import { isWildcardDomain, validateDomain } from './domains.ts'
import { STATE_PATH } from './env.ts'
import { ensureParentDir, restrictPermissions, writeFileAtomic } from './fs.ts'
import { assertValidAppName } from './validate.ts'

const MAX_DEPLOYMENTS = 10

export interface Deployment {
  image: string
  digest?: string
  containerId: string
  port: number
  deployedAt: string
}

export interface RegistryAuth {
  username: string
  password: string
}

export interface Preview {
  label: string
  domain: string
  image: string
  digest?: string
  containerId: string
  port: number
  deployedAt: string
  expiresAt: string
  isCompose?: boolean
}

export interface AppConfig {
  name: string
  image: string
  trackTag: string
  domains: string[]
  internalPort?: number
  hostPort?: number
  isAutoHostPort?: boolean
  webhookSecret: string
  command?: string[]
  volumes?: string[]
  healthPath?: string
  healthTimeout?: string
  env: Record<string, string>
  deployments: Deployment[]
  composeFile?: string
  entryService?: string
  imagePrefix?: string
  previews: Record<string, Preview>
}

export interface State {
  apps: Record<string, AppConfig>
  registryAuths: Record<string, RegistryAuth>
}

let _state: State = { apps: {}, registryAuths: {} }

export function loadState(): void {
  ensureParentDir(STATE_PATH)

  if (fs.existsSync(STATE_PATH)) {
    // The state holds env vars, registry passwords and webhook secrets; older versions wrote it world-readable.
    restrictPermissions(STATE_PATH)
    const raw = fs.readFileSync(STATE_PATH, 'utf8')
    _state = JSON.parse(raw) as State
    _state.registryAuths ??= {}
    for (const app of Object.values(_state.apps)) {
      app.previews ??= {}
      app.domains ??= []
    }
    console.log(`[state] loaded ${Object.keys(_state.apps).length} app(s)`)
  } else {
    saveState()
    console.log('[state] initialized fresh state')
  }
}

export function saveState(): void {
  ensureParentDir(STATE_PATH)
  writeFileAtomic(STATE_PATH, JSON.stringify(_state, null, 2))
}

export function getApp(name: string): AppConfig | undefined {
  // Own properties only: names like "__proto__" or "constructor" must not resolve to Object.prototype members.
  return Object.hasOwn(_state.apps, name) ? _state.apps[name] : undefined
}

export function getApps(): AppConfig[] {
  return Object.values(_state.apps)
}

export function addApp(
  config: Omit<AppConfig, 'webhookSecret' | 'deployments' | 'previews' | 'domains'> & { domains?: string[] }
): AppConfig {
  assertValidAppName(config.name)
  const app: AppConfig = {
    ...config,
    domains: config.domains ?? [],
    webhookSecret: crypto.randomBytes(24).toString('hex'),
    deployments: [],
    previews: {}
  }
  _state.apps[config.name] = app
  saveState()
  return app
}

export function removeApp(appName: string): void {
  delete _state.apps[appName]
  saveState()
}

export function isComposeApp(app: AppConfig): boolean {
  return !!app.composeFile
}

export function resetWebhookSecret(appName: string): string {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)
  app.webhookSecret = crypto.randomBytes(24).toString('hex')
  saveState()
  return app.webhookSecret
}

export function updateHostPort(appName: string, port: number, isAuto = false): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)
  app.hostPort = port
  app.isAutoHostPort = isAuto || undefined
  saveState()
}

export function clearHostPort(appName: string): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)
  delete app.hostPort
  delete app.isAutoHostPort
  saveState()
}

export function updateInternalPort(appName: string, port: number): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)
  app.internalPort = port
  saveState()
}

export interface AppConfigUpdate {
  composeFile?: string
  entryService?: string
  imagePrefix?: string
  internalPort?: number
  command?: string[]
  volumes?: string[]
  healthPath?: string
  healthTimeout?: string
}

/** Overwrites the provided config fields on an app and returns the names of the updated fields. */
export function updateAppConfig(appName: string, updates: AppConfigUpdate): string[] {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)

  const updatedFields: string[] = []
  for (const [field, value] of Object.entries(updates)) {
    if (value === undefined) continue
    ;(app as unknown as Record<string, unknown>)[field] = value
    updatedFields.push(field)
  }

  if (updatedFields.length > 0) saveState()
  return updatedFields
}

export function updateEnv(appName: string, env: Record<string, string>): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)
  app.env = { ...app.env, ...env }
  saveState()
}

export function removeEnv(appName: string, keys: string[]): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)
  for (const key of keys) {
    delete app.env[key]
  }
  saveState()
}

export function getCurrentDeployment(app: AppConfig): Deployment | undefined {
  return app.deployments[0]
}

export function addDeployment(appName: string, deployment: Deployment): Deployment[] {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)

  app.deployments.unshift(deployment)

  let evicted: Deployment[] = []
  if (app.deployments.length > MAX_DEPLOYMENTS) {
    evicted = app.deployments.splice(MAX_DEPLOYMENTS)
  }

  saveState()
  return evicted
}

/** The image identity shared by deployments and previews — a tag ref plus an optional digest. */
export interface DeployedImage {
  image: string
  digest?: string
}

export function getDeploymentImageKey(deployment: DeployedImage): string {
  return deployment.digest ? `digest:${deployment.digest}` : `tag:${deployment.image}`
}

export function getReferencedImageKeys(): Set<string> {
  const keys = new Set<string>()
  for (const app of getApps()) {
    for (const deployment of app.deployments) keys.add(getDeploymentImageKey(deployment))
    for (const preview of Object.values(app.previews)) keys.add(getDeploymentImageKey(preview))
  }
  return keys
}

export function findRollbackTarget(appName: string): Deployment {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)

  const current = app.deployments[0]
  const currentId = current?.digest ?? current?.image
  const target = app.deployments.find((d) => (d.digest ?? d.image) !== currentId)
  if (!target) {
    throw new Error('No previous deployment with a different image to roll back to')
  }

  return target
}

export function addDomain(appName: string, domain: string): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)

  validateDomain(domain)
  // The first domain is the primary one (app URL, preview subdomains), which a wildcard cannot be.
  if (isWildcardDomain(domain) && app.domains.length === 0) {
    throw new Error(`A wildcard domain cannot be the primary domain of "${appName}": add a regular domain first`)
  }

  const conflict = getApps().find((a) => a.domains.includes(domain))
  if (conflict) {
    throw new Error(`Domain "${domain}" is already used by app "${conflict.name}"`)
  }

  app.domains.push(domain)
  saveState()
}

export function removeDomain(appName: string, domain: string): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)

  const idx = app.domains.indexOf(domain)
  if (idx === -1) {
    throw new Error(`Domain "${domain}" not found on app "${appName}"`)
  }
  const nextPrimary = idx === 0 ? app.domains[1] : undefined
  if (nextPrimary && isWildcardDomain(nextPrimary)) {
    throw new Error(
      `Cannot remove the primary domain "${domain}": the wildcard "${nextPrimary}" would become primary. Remove the wildcard first and add it again afterwards`
    )
  }

  app.domains.splice(idx, 1)
  saveState()
}

export function buildPreviewDomain(parentDomain: string, label: string): string {
  return `preview-${label}.${parentDomain}`
}

export function getPreview(appName: string, label: string): Preview | undefined {
  const app = getApp(appName)
  if (!app || !Object.hasOwn(app.previews, label)) return undefined
  return app.previews[label]
}

export function setPreview(appName: string, label: string, preview: Preview): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)
  app.previews[label] = preview
  saveState()
}

export function removePreview(appName: string, label: string): void {
  const app = getApp(appName)
  if (!app) throw new Error(`App "${appName}" not found`)
  delete app.previews[label]
  saveState()
}

export function getPreviewsForApp(appName: string): Preview[] {
  const app = getApp(appName)
  if (!app) return []
  return Object.values(app.previews)
}

export function getAllExpiredPreviews(): Array<{ appName: string; label: string; preview: Preview }> {
  const now = new Date().toISOString()
  const expired: Array<{ appName: string; label: string; preview: Preview }> = []
  for (const app of Object.values(_state.apps)) {
    for (const [label, preview] of Object.entries(app.previews)) {
      if (preview.expiresAt < now) {
        expired.push({ appName: app.name, label, preview })
      }
    }
  }
  return expired
}

export function getRegistryAuths(): Record<string, RegistryAuth> {
  return _state.registryAuths
}

export function getRegistryAuth(server: string): RegistryAuth | undefined {
  return Object.hasOwn(_state.registryAuths, server) ? _state.registryAuths[server] : undefined
}

export function setRegistryAuth(server: string, auth: RegistryAuth): void {
  _state.registryAuths[server] = auth
  saveState()
}

export function removeRegistryAuth(server: string): boolean {
  if (!Object.hasOwn(_state.registryAuths, server)) return false
  delete _state.registryAuths[server]
  saveState()
  return true
}
