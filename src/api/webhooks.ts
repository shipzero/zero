import crypto from 'node:crypto'
import { deploy, deployComposePreview, deployPreview } from '../deploy.ts'
import { PREVIEW_TTL_MS, WEBHOOK_MAX_BODY_BYTES } from '../env.ts'
import { buildPreviewDomain, getApp, isComposeApp } from '../state.ts'
import { isValidImageTag, isValidPreviewLabel } from '../validate.ts'
import { json, parseJSON, previewExpiresAt, readBody, recordRequestAuthFailure, route } from './router.ts'

// Unknown apps are verified against this secret so that a missing app and a bad
// signature are indistinguishable (same status, same body shape, same timing).
const DUMMY_WEBHOOK_SECRET = crypto.randomBytes(24).toString('hex')

function isValidWebhookSignature(
  secret: string,
  signatureHeader: string | string[] | undefined,
  rawBody: Buffer
): boolean {
  if (typeof signatureHeader !== 'string' || signatureHeader === '') return false
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(rawBody).digest('hex')}`
  const signatureBuffer = Buffer.from(signatureHeader)
  const expectedBuffer = Buffer.from(expected)
  return signatureBuffer.length === expectedBuffer.length && crypto.timingSafeEqual(signatureBuffer, expectedBuffer)
}

function extractTag(payload: Record<string, unknown>): string | null {
  const pushData = payload['push_data'] as Record<string, unknown> | undefined
  if (typeof pushData?.tag === 'string') return pushData.tag

  const packageData = payload['package'] as Record<string, unknown> | undefined
  const packageVersion = packageData?.['package_version'] as Record<string, unknown> | undefined
  const containerMetadata = packageVersion?.['container_metadata'] as Record<string, unknown> | undefined
  const tagData = containerMetadata?.['tag'] as Record<string, unknown> | undefined
  if (typeof tagData?.name === 'string') return tagData.name

  return null
}

route('POST', '/webhooks/:name', async (req, res, { name }) => {
  const app = getApp(name)
  const rawBody = await readBody(req, WEBHOOK_MAX_BODY_BYTES)

  const signature = req.headers['x-hub-signature-256']
  if (!isValidWebhookSignature(app?.webhookSecret ?? DUMMY_WEBHOOK_SECRET, signature, rawBody) || !app) {
    // A valid signature requires the app's real secret, so !app can only combine with
    // an invalid signature: same 401 either way, and it counts against the rate limit.
    recordRequestAuthFailure(req)
    res.setHeader('Connection', 'close')
    json(res, 401, { error: 'Unauthorized' })
    return
  }

  const payload = parseJSON<Record<string, unknown>>(rawBody.toString())
  if (!payload) {
    json(res, 400, { error: 'Invalid JSON' })
    return
  }

  const tag = extractTag(payload)
  if (!tag) {
    json(res, 200, { message: 'Ignored: no tag' })
    return
  }

  if (!isValidImageTag(tag)) {
    json(res, 400, { error: 'Invalid tag' })
    return
  }

  const isCompose = isComposeApp(app)
  const isTrackedTag = app.trackTag === 'any' || tag === app.trackTag
  const hasImagePrefix = isCompose && !!app.imagePrefix
  const isPreviewCandidate = !isTrackedTag && app.domains.length > 0

  if (!isTrackedTag && !isPreviewCandidate) {
    json(res, 200, { message: `Ignored: tag "${tag}" != tracked "${app.trackTag}"` })
    return
  }

  if (isPreviewCandidate) {
    if (!isValidPreviewLabel(tag)) {
      json(res, 200, { message: `Ignored: tag "${tag}" cannot be used as a preview label` })
      return
    }
    if (isCompose && !hasImagePrefix) {
      json(res, 200, { message: `Ignored: compose app without --image-prefix cannot create previews for tag "${tag}"` })
      return
    }
    const previewDomain = buildPreviewDomain(app.domains[0], tag)
    const expiresAt = previewExpiresAt(PREVIEW_TTL_MS)
    json(res, 202, { message: 'Preview deploy triggered', tag })
    if (isCompose) {
      deployComposePreview(app.name, tag, previewDomain, expiresAt, tag).catch((err) =>
        console.error(`[webhook] Preview ${app.name}/${tag}: ${err}`)
      )
    } else {
      deployPreview(app.name, tag, tag, previewDomain, expiresAt).catch((err) =>
        console.error(`[webhook] Preview ${app.name}/${tag}: ${err}`)
      )
    }
    return
  }

  if (isCompose) {
    json(res, 202, { message: 'Deploy triggered', tag })
    deploy(app.name, hasImagePrefix ? tag : undefined).catch((err) => console.error(`[webhook] ${app.name}: ${err}`))
  } else {
    const image = `${app.image}:${tag}`
    json(res, 202, { message: 'Deploy triggered', image })
    deploy(app.name, image).catch((err) => console.error(`[webhook] ${app.name}: ${err}`))
  }
})
