import { constants, createPrivateKey, sign, type KeyObject } from 'node:crypto'
import type { PushDelivery } from '../../delivery/push-delivery-message.js'
import type { PushProviderOutcome } from '../push-provider-outcome.js'
import { providerRetryAfter } from '../provider-retry-delay.js'

const TOKEN_AUDIENCE = 'https://oauth-login.cloud.huawei.com/oauth2/v3/token'
const PUSH_ORIGIN = 'https://push-api.cloud.huawei.com'
const TIMEOUT_MS = 10_000
const TOKEN_TTL_SECONDS = 3600
const TOKEN_MARGIN_SECONDS = 60
const SUCCESS = '80000000'

export type HarmonyPushCredentials = {
  projectId: string
  clientId: string
  keyId: string
  issuer: string
  keyPem: string
}

function pushBody(delivery: PushDelivery, token: string, now: number): string {
  const notifyId = Number.parseInt(delivery.collapseId.slice(0, 8), 16) & 0x7fffffff
  if (delivery.orca.kind === 'dismiss') {
    return JSON.stringify({ notifyId, token: [token] })
  }
  const clickData = { orcaPush: JSON.stringify(delivery.orca) }
  const body = {
    payload: {
      notification: {
        category: 'WORK',
        title: delivery.title,
        body: delivery.body || delivery.title,
        notifyId,
        clickAction: { actionType: 0, data: clickData },
        ...(delivery.sound === false && {
          flags: { isSoundEnabled: false, isVibrationEnabled: false }
        })
      }
    },
    target: { token: [''] },
    pushOptions: { ttl: Math.max(1, Math.ceil((delivery.expiresAt - now) / 1000)) }
  }
  if (Buffer.byteLength(JSON.stringify(body)) > 4096) {
    clickData.orcaPush = JSON.stringify({ hostFingerprint: delivery.hostFingerprint })
  }
  body.target.token = [token]
  return JSON.stringify(body)
}

function encode(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url')
}

function isMalformedDeviceToken(message: unknown): boolean {
  if (typeof message !== 'string') {
    return false
  }
  try {
    // Docs vary: tokens grouped by error object, or an array of {token, status} entries.
    const detail = JSON.parse(message) as {
      illegalTokens?: { tokenFormatError?: unknown } | { status?: unknown }[]
    }
    const illegal = detail?.illegalTokens
    if (Array.isArray(illegal)) {
      return illegal.some(
        (entry) =>
          typeof entry?.status === 'string' && entry.status.toLowerCase().includes('format')
      )
    }
    return (
      !!illegal &&
      typeof illegal === 'object' &&
      Array.isArray(illegal.tokenFormatError) &&
      illegal.tokenFormatError.length > 0
    )
  } catch {
    return false
  }
}

export class HarmonyPushClient {
  private readonly key: KeyObject
  private cached?: { token: string; expiresAt: number }

  constructor(
    private readonly credentials: HarmonyPushCredentials,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now
  ) {
    this.key = createPrivateKey(credentials.keyPem)
    if (this.key.asymmetricKeyType !== 'rsa') {
      throw new Error('HarmonyOS Push Kit requires an RSA service account key')
    }
  }

  private token(now: number): string {
    const issuedAt = Math.floor(now / 1000)
    if (this.cached && this.cached.expiresAt - issuedAt > TOKEN_MARGIN_SECONDS) {
      return this.cached.token
    }
    const expiresAt = issuedAt + TOKEN_TTL_SECONDS
    const header = encode({ alg: 'PS256', typ: 'JWT', kid: this.credentials.keyId })
    const claims = encode({
      aud: TOKEN_AUDIENCE,
      iss: this.credentials.issuer,
      iat: issuedAt,
      exp: expiresAt
    })
    const input = `${header}.${claims}`
    const signature = sign('sha256', Buffer.from(input), {
      key: this.key,
      padding: constants.RSA_PKCS1_PSS_PADDING,
      saltLength: constants.RSA_PSS_SALTLEN_DIGEST
    })
    const token = `${input}.${signature.toString('base64url')}`
    this.cached = { token, expiresAt }
    return token
  }

  async send(delivery: PushDelivery, device: { token: string }): Promise<PushProviderOutcome> {
    const now = this.now()
    if (delivery.expiresAt <= now) {
      return { status: 'error', reason: 'expired' }
    }
    const path =
      delivery.orca.kind === 'dismiss'
        ? `/v1/${encodeURIComponent(this.credentials.clientId)}/messages:revoke`
        : `/v3/${encodeURIComponent(this.credentials.projectId)}/messages:send`
    try {
      const response = await this.fetchImpl(PUSH_ORIGIN + path, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.token(now)}`,
          'content-type': 'application/json',
          'push-type': '0'
        },
        body: pushBody(delivery, device.token, now),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS)
      })
      const payload = (await response.json().catch(() => null)) as {
        code?: unknown
        msg?: unknown
      } | null
      const code = typeof payload?.code === 'string' ? payload.code : ''
      if (response.ok && code === SUCCESS) {
        return { status: 'sent' }
      }
      if (code === '80300007' && isMalformedDeviceToken(payload?.msg)) {
        return { status: 'dead', reason: 'harmony_invalid_token_format' }
      }
      const retryAfterMs = providerRetryAfter(response.headers.get('retry-after') ?? undefined)
      return {
        status: 'error',
        reason: /^\d{8}$/.test(code) ? code : `harmony_http_${response.status}`,
        retryable: response.status === 429 || response.status >= 500,
        ...(retryAfterMs === undefined ? {} : { retryAfterMs })
      }
    } catch {
      return { status: 'error', reason: 'harmony_transport_failed', retryable: true }
    }
  }
}
