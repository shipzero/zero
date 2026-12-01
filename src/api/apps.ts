import { inferNameFromImage, parseImageRef } from '../../shared/image.ts'
import {
  composeDir,
  composeDown,
  composeLogs,
  composeStart,
  composeStop,
  extractImageTag,
  hasComposeService,
  removeComposeDir
} from '../compose.ts'
import {
  deploy,
  deployComposePreview,
  deployEvents,
  deployPreview,
  removeImageIfUnreferenced,
  rollback
} from '../deploy.ts'
import { removeContainer, startContainer, stopContainer, streamLogs, streamStats, waitForHealthy } from '../docker.ts'
import { isWildcardDomain, validateDomain } from '../domains.ts'
import { parseDuration } from '../duration.ts'
import { DOMAIN, PREVIEW_TTL_MS } from '../env.ts'
import { destroyPreview } from '../preview.ts'
import { removePortRoute, routeApp, unrouteApp } from '../proxy.ts'
import type { AppConfig } from '../state.ts'
import {
  addApp,
  buildPreviewDomain,
  clearHostPort,
  findRollbackTarget,
  getApp,
  getApps,
  getCurrentDeployment,
  getPreviewsForApp,
  isComposeApp,
  removeApp,
  removeEnv,
  resetWebhookSecret,
  updateAppConfig,
  updateEnv
} from '../state.ts'
import type { AppDetail, AppSummary, MessageResponse, PreviewSummary, StartResponse, StopResponse } from '../types.ts'
import { buildDomainUrl, buildWebhookUrl, hasDomain } from '../url.ts'
import { isValidAppName } from '../validate.ts'
import {
  findComposeContainer,
  getErrorMessage,
  json,
  maskValues,
  parseJSON,
  parseTail,
  pipeSSE,
  previewExpiresAt,
  readBody,
  requireApp,
  resolveContainerStatus,
  resolveImageWithTag,
  route,
  sendSSE,
  startSSE
} from './router.ts'

interface DeployPayload {
  image?: string
  name?: string
  domain?: string
  port?: number
  hostPort?: number
  command?: string[]
  volumes?: string[]
  healthPath?: string
  healthTimeout?: string
  tag?: string
  env?: Record<string, string>
  composeFile?: string
  entryService?: string
  imagePrefix?: string
  preview?: string
  ttl?: string
}

interface DeployRequest {
  tag?: string
}

interface UpdateEnvRequest {
  [key: string]: string
}

route('GET', '/apps', async (_req, res) => {
  const apps: AppSummary[] = await Promise.all(
    getApps().map(async (app) => {
      const deployment = getCurrentDeployment(app)
      let status: AppSummary['status'] = 'no deployment'
      if (deployment) {
        status = await resolveContainerStatus(deployment.containerId, isComposeApp(app), app.entryService, app.name)
      }

      const previews: PreviewSummary[] = await Promise.all(
        getPreviewsForApp(app.name).map(async (preview) => {
          const previewStatus = await resolveContainerStatus(
            preview.containerId,
            !!preview.isCompose,
            app.entryService,
            preview.containerId
          )
          return {
            name: app.name,
            label: preview.label,
            domain: preview.domain,
            status: previewStatus,
            image: preview.image,
            digest: preview.digest,
            deployedAt: preview.deployedAt,
            expiresAt: preview.expiresAt
          }
        })
      )

      return {
        name: app.name,
        image: app.image,
        domains: app.domains,
        hostPort: app.hostPort,
        trackTag: app.trackTag,
        currentImage: deployment?.image,
        port: deployment?.port,
        deployedAt: deployment?.deployedAt,
        status,
        webhookUrl: buildWebhookUrl(app.name),
        previews
      }
    })
  )
  json(res, 200, apps)
})

route('POST', '/deploy', async (req, res) => {
  const body = parseJSON<DeployPayload>((await readBody(req)).toString())
  if (!body) {
    json(res, 400, { error: 'Invalid JSON' })
    return
  }

  if (!body.image && !body.name) {
    json(res, 400, { error: 'Image or name required' })
    return
  }

  if (body.healthTimeout) {
    try {
      parseDuration(body.healthTimeout)
    } catch {
      json(res, 400, { error: `Invalid --health-timeout "${body.healthTimeout}" — use e.g. 30s, 3m` })
      return
    }
  }

  const appName = body.name ?? inferNameFromImage(body.image!)
  let app = getApp(appName)
  let isNew = false
  let updatedFields: string[] = []

  if (!app) {
    if (!body.image && !body.composeFile) {
      json(res, 404, { error: `App "${appName}" not found` })
      return
    }

    // The name becomes a directory, a container name and a hostname label.
    if (!isValidAppName(appName)) {
      json(res, 400, {
        error: `Invalid app name "${appName}": use letters, digits, ".", "_" and "-" (max 63 characters) or pass --name`
      })
      return
    }

    const isCompose = !!body.composeFile
    if (isCompose && !body.entryService) {
      json(res, 400, { error: '--service required for Compose apps' })
      return
    }

    const { image, tag } = isCompose
      ? { image: '', tag: body.imagePrefix ? (extractImageTag(body.composeFile!, body.imagePrefix) ?? '') : '' }
      : parseImageRef(body.image!)

    const domain = body.domain ?? (!body.hostPort && hasDomain() ? `${appName}.${DOMAIN}` : undefined)
    if (domain) {
      try {
        validateDomain(domain)
      } catch (err) {
        json(res, 400, { error: getErrorMessage(err) })
        return
      }
    }
    if (domain && isWildcardDomain(domain)) {
      json(res, 400, {
        error:
          'A wildcard domain cannot be the primary domain: deploy with a regular domain, then use `zero domain add`'
      })
      return
    }
    const domains = domain ? [domain] : []

    app = addApp({
      name: appName,
      image,
      domains,
      internalPort: isCompose ? (body.port ?? 80) : body.port,
      hostPort: body.hostPort,
      command: body.command,
      volumes: body.volumes,
      healthPath: body.healthPath,
      healthTimeout: body.healthTimeout,
      trackTag: body.tag ?? tag,
      env: body.env ?? {},
      ...(isCompose
        ? { composeFile: body.composeFile, entryService: body.entryService, imagePrefix: body.imagePrefix }
        : {})
    })
    isNew = true
  } else {
    if ((body.composeFile || body.entryService || body.imagePrefix) && !isComposeApp(app)) {
      json(res, 400, {
        error: `App "${appName}" is a single-container app — remove it first to redeploy it as a Compose app`
      })
      return
    }

    // Previews deploy the stored config without modifying it
    if (!body.preview) {
      if (body.composeFile) {
        const entryService = body.entryService ?? app.entryService!
        if (!hasComposeService(body.composeFile, entryService)) {
          json(res, 400, { error: `Entry service "${entryService}" not found in the compose file` })
          return
        }
      }

      updatedFields = updateAppConfig(appName, {
        composeFile: body.composeFile,
        entryService: body.entryService,
        imagePrefix: body.imagePrefix,
        internalPort: body.port,
        command: body.command,
        volumes: body.volumes,
        healthPath: body.healthPath,
        healthTimeout: body.healthTimeout
      })
    }

    if (body.env) {
      updateEnv(appName, body.env)
    }
  }

  startSSE(res)
  sendSSE(
    res,
    JSON.stringify({
      event: 'accepted',
      appName,
      isNew,
      ...(updatedFields.length > 0 ? { updatedFields } : {}),
      ...(isNew ? { webhookUrl: buildWebhookUrl(app.name), webhookSecret: app.webhookSecret } : {})
    })
  )

  const onDeployLog = (line: string) => sendSSE(res, JSON.stringify({ event: 'log', message: line }))
  deployEvents.on(`log:${appName}`, onDeployLog)

  try {
    if (body.preview) {
      if (app.domains.length === 0) {
        sendSSE(
          res,
          JSON.stringify({ event: 'complete', success: false, error: 'App must have a domain for previews' })
        )
        res.end()
        return
      }

      if (isComposeApp(app) && !app.imagePrefix) {
        sendSSE(
          res,
          JSON.stringify({
            event: 'complete',
            success: false,
            error:
              'Compose previews require --image-prefix to substitute image tags. Redeploy with: zero deploy --compose <file> --service <svc> --name <app> --image-prefix <prefix>'
          })
        )
        res.end()
        return
      }

      const label = body.preview
      const tag = body.tag ?? label
      let ttlMs: number
      try {
        ttlMs = body.ttl ? parseDuration(body.ttl) : PREVIEW_TTL_MS
      } catch {
        sendSSE(res, JSON.stringify({ event: 'complete', success: false, error: `Invalid --ttl "${body.ttl}"` }))
        res.end()
        return
      }

      const previewDomain = buildPreviewDomain(app.domains[0], label)
      const expiresAt = previewExpiresAt(ttlMs)

      try {
        if (isComposeApp(app)) {
          await deployComposePreview(appName, label, previewDomain, expiresAt, tag)
        } else {
          await deployPreview(appName, label, tag, previewDomain, expiresAt)
        }
        sendSSE(
          res,
          JSON.stringify({
            event: 'complete',
            success: true,
            appName,
            label,
            url: buildDomainUrl(previewDomain)
          })
        )
      } catch (err) {
        sendSSE(
          res,
          JSON.stringify({
            event: 'complete',
            success: false,
            error: getErrorMessage(err)
          })
        )
      }
      res.end()
      return
    }

    const result = await deploy(appName, resolveImageWithTag(app, body.tag))

    if (isNew && !result.success) {
      removeApp(appName)
    }

    sendSSE(res, JSON.stringify({ event: 'complete', ...result, appName, isNew }))
    res.end()
  } finally {
    deployEvents.removeListener(`log:${appName}`, onDeployLog)
  }
})

route('GET', '/apps/:name', (_req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return

  const deployment = getCurrentDeployment(app)
  json<AppDetail>(res, 200, {
    name: app.name,
    image: app.image,
    domains: app.domains,
    internalPort: app.internalPort,
    trackTag: app.trackTag,
    imagePrefix: app.imagePrefix,
    env: maskValues(app.env),
    currentImage: deployment?.image,
    port: deployment?.port,
    deployedAt: deployment?.deployedAt,
    deployments: app.deployments.length,
    webhookUrl: buildWebhookUrl(app.name),
    webhookSecret: app.webhookSecret
  })
})

route('POST', '/apps/:name/deploy', async (req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return

  const raw = (await readBody(req)).toString()
  const body = raw ? parseJSON<DeployRequest>(raw) : null

  const result = await deploy(name, resolveImageWithTag(app, body?.tag))
  json(res, result.success ? 200 : 500, result)
})

route('GET', '/apps/:name/rollback-target', (_req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return
  try {
    const target = findRollbackTarget(name)
    json(res, 200, { image: target.image, deployedAt: target.deployedAt })
  } catch (err) {
    json(res, 400, { error: getErrorMessage(err) })
  }
})

route('POST', '/apps/:name/rollback', async (_req, res, { name }) => {
  if (!requireApp(name, res)) return
  try {
    const result = await rollback(name)
    json(res, 200, result)
  } catch (err) {
    json(res, 400, { error: getErrorMessage(err) })
  }
})

route('GET', '/apps/:name/deployments', (_req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return
  json(
    res,
    200,
    app.deployments.map((deployment, index) => ({
      ...deployment,
      isCurrent: index === 0
    }))
  )
})

route('POST', '/apps/:name/stop', async (_req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return

  const deployment = getCurrentDeployment(app)
  if (!deployment) {
    json(res, 400, { error: 'No active deployment' })
    return
  }

  unrouteApp(app)
  if (isComposeApp(app)) {
    await composeStop(composeDir(app.name))
  } else {
    await stopContainer(deployment.containerId)
  }
  json<StopResponse>(res, 200, { message: `Stopped ${name}`, containerId: deployment.containerId })
})

route('POST', '/apps/:name/start', async (_req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return

  const deployment = getCurrentDeployment(app)
  if (!deployment) {
    json(res, 400, { error: 'No deployment to start' })
    return
  }

  try {
    if (isComposeApp(app)) {
      await composeStart(composeDir(app.name))
    } else {
      await startContainer(deployment.containerId)
    }
    await waitForHealthy(
      deployment.port,
      app.healthPath,
      app.healthTimeout ? parseDuration(app.healthTimeout) : undefined
    )
    routeApp(app, deployment.port)
    json<StartResponse>(res, 200, { message: `Started ${name}`, port: deployment.port })
  } catch (err) {
    json(res, 500, { error: getErrorMessage(err) })
  }
})

route('PATCH', '/apps/:name/env', async (req, res, { name }) => {
  if (!requireApp(name, res)) return
  const env = parseJSON<UpdateEnvRequest>((await readBody(req)).toString())
  if (!env || typeof env !== 'object') {
    json(res, 400, { error: 'Invalid JSON' })
    return
  }
  updateEnv(name, env)
  json<MessageResponse>(res, 200, { message: 'Env updated — redeploy to apply' })
})

route('DELETE', '/apps/:name/env', (req, res, { name }) => {
  if (!requireApp(name, res)) return
  const keys = new URLSearchParams(req.url?.split('?')[1] ?? '').getAll('key')
  if (keys.length === 0) {
    json(res, 400, { error: 'Key parameter required' })
    return
  }
  removeEnv(name, keys)
  json<MessageResponse>(res, 200, { message: 'Env removed — redeploy to apply' })
})

route('POST', '/apps/:name/webhook', (_req, res, { name }) => {
  if (!requireApp(name, res)) return
  const secret = resetWebhookSecret(name)
  json(res, 200, { webhookSecret: secret, webhookUrl: buildWebhookUrl(name) })
})

route('GET', '/apps/:name/logs', async (req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return

  const tail = parseTail(req.url)

  startSSE(res)

  const onDeployLog = (line: string) => sendSSE(res, line)
  deployEvents.on(`log:${name}`, onDeployLog)
  res.on('close', () => deployEvents.removeListener(`log:${name}`, onDeployLog))

  if (isComposeApp(app)) {
    await pipeSSE(res, composeLogs(composeDir(name), tail))
  } else {
    const deployment = getCurrentDeployment(app)
    if (deployment) {
      await pipeSSE(res, streamLogs(deployment.containerId, tail))
    }
  }
})

route('GET', '/apps/:name/metrics', async (_req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return

  const deployment = getCurrentDeployment(app)
  if (!deployment) {
    json(res, 400, { error: 'No active deployment' })
    return
  }

  const containerId = isComposeApp(app) ? await findComposeContainer(app.entryService!, name) : deployment.containerId

  if (!containerId) {
    json(res, 400, { error: 'Container not found' })
    return
  }

  startSSE(res)
  await pipeSSE(res, streamStats(containerId))
})

async function removeAppWithContainers(app: AppConfig): Promise<void> {
  for (const preview of Object.values(app.previews)) {
    await destroyPreview(app.name, preview)
  }

  unrouteApp(app)

  if (isComposeApp(app)) {
    try {
      await composeDown(composeDir(app.name), { removeImages: true })
    } catch (err) {
      console.error(`[api] Compose down failed for ${app.name}:`, err)
    }
    removeComposeDir(app.name)
  } else {
    const containerIds = app.deployments.map((deployment) => deployment.containerId)
    await Promise.all(containerIds.map((containerId) => removeContainer(containerId)))
  }

  removeApp(app.name)

  // Compose images are already removed by `composeDown --rmi all`, and compose deployments
  // store bare tags, not image refs. Delete only after removeApp so the app's own
  // deployments no longer count as references.
  if (!isComposeApp(app)) {
    for (const deployment of app.deployments) {
      await removeImageIfUnreferenced(deployment)
    }
  }
}

route('DELETE', '/apps/:name/host-port', (_req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return

  if (!app.hostPort) {
    json(res, 400, { error: 'No host port configured' })
    return
  }

  removePortRoute(app.hostPort)
  clearHostPort(name)

  json<MessageResponse>(res, 200, { message: 'Host port removed' })
})

route('DELETE', '/apps/:name', async (_req, res, { name }) => {
  const app = requireApp(name, res)
  if (!app) return

  await removeAppWithContainers(app)
  json<MessageResponse>(res, 200, { message: 'Removed' })
})
