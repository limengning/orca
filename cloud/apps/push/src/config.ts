import { PUSH_DEFAULTS } from '@orca-cloud/push-contract/push-limits'
import { z } from 'zod'
import type { HarmonyPushCredentials } from './providers/harmony/harmony-push-client.js'

export const PUSH_DATABASE_POOL_MAX = 10

const OptionalTextSchema = z.preprocess(
  (value) => (value === '' ? undefined : value),
  z.string().min(1).optional()
)

const EnvSchema = z.object({
  ORCA_PUSH_MODE: z.enum(['active', 'validation']).default('active'),
  PORT: z.coerce.number().int().positive().default(8080),
  ORCA_PUSH_PUBLIC_URL: z.string().url(),
  ORCA_PUSH_DATABASE_URL: OptionalTextSchema,
  ORCA_PUSH_DATA_DIR: z.string().min(1).default('./data/push'),
  // One connection stays free for session checks and one more for requests; background work needs a third.
  ORCA_PUSH_DATABASE_POOL_MAX: z.coerce.number().int().min(3).max(100).optional(),
  ORCA_PUSH_APNS_KEY: OptionalTextSchema,
  ORCA_PUSH_APNS_KEY_ID: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional()
  ),
  ORCA_PUSH_APPLE_TEAM_ID: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z
      .string()
      .regex(/^[A-Z0-9]{10}$/)
      .optional()
  ),
  ORCA_PUSH_APNS_TOPIC: z.string().min(1).max(255).default(PUSH_DEFAULTS.apnsTopic),
  ORCA_PUSH_FCM_PROJECT_ID: z.string().regex(/^[a-z0-9-]{4,64}$/),
  ORCA_PUSH_HARMONY_CLIENT_ID: z
    .string()
    .regex(/^\d{1,32}$/)
    .optional(),
  ORCA_PUSH_HARMONY_SERVICE_ACCOUNT: OptionalTextSchema,
  // How many proxies append to x-forwarded-for after the client. 0 is Cloud Run
  // alone; raise it to 1 when a load balancer fronts the service.
  ORCA_PUSH_TRUSTED_PROXY_HOPS: z.coerce.number().int().nonnegative().max(8).default(0),
  // Both or neither: the push edge (cloud/apps/push-edge) and the secret shared with it.
  ORCA_PUSH_EDGE_URL: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().url().optional()
  ),
  ORCA_PUSH_EDGE_SECRET: z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.string().min(32).optional()
  )
})

export type ApnsCredentials = { keyPem: string; keyId: string; teamId: string }

export type PushEdgeConfig = { origin: string; secret: string }

export type PushConfig = {
  mode: 'active' | 'validation'
  port: number
  publicUrl: string
  databaseUrl?: string
  dataDir: string
  databasePoolMax: number
  apns?: ApnsCredentials
  harmony?: HarmonyPushCredentials
  apnsTopic: string
  fcmProjectId: string
  trustedProxyHops: number
  edge?: PushEdgeConfig
}

function canonicalOrigin(value: string, name: string): string {
  const url = new URL(value)
  if (url.origin !== value || url.pathname !== '/') {
    throw new Error(`${name} must be an origin`)
  }
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error(`${name} must use HTTPS outside loopback development`)
  }
  return value
}

// The APNs key, key id, and team id are one credential; a partial set would
// pass startup and then fail every iOS send at runtime.
function readApnsCredentials(parsed: z.infer<typeof EnvSchema>): ApnsCredentials | undefined {
  const parts = [
    parsed.ORCA_PUSH_APNS_KEY,
    parsed.ORCA_PUSH_APNS_KEY_ID,
    parsed.ORCA_PUSH_APPLE_TEAM_ID
  ]
  const present = parts.filter((value) => value !== undefined).length
  if (present === 0) {
    return undefined
  }
  if (present !== parts.length) {
    throw new Error('APNs key, key id, and team id must be configured together')
  }
  const keyPem = parsed.ORCA_PUSH_APNS_KEY!
  if (!keyPem.includes('-----BEGIN')) {
    throw new Error('ORCA_PUSH_APNS_KEY must be PEM text')
  }
  return {
    keyPem,
    keyId: parsed.ORCA_PUSH_APNS_KEY_ID!,
    teamId: parsed.ORCA_PUSH_APPLE_TEAM_ID!
  }
}

function readEdgeConfig(parsed: z.infer<typeof EnvSchema>): PushEdgeConfig | undefined {
  const { ORCA_PUSH_EDGE_URL: origin, ORCA_PUSH_EDGE_SECRET: secret } = parsed
  if (!origin && !secret) {
    return undefined
  }
  if (!origin || !secret) {
    throw new Error('ORCA_PUSH_EDGE_URL and ORCA_PUSH_EDGE_SECRET must be configured together')
  }
  return { origin: canonicalOrigin(origin, 'ORCA_PUSH_EDGE_URL'), secret }
}

const HarmonyServiceAccountSchema = z.object({
  project_id: z.string().regex(/^\d{1,32}$/),
  key_id: z.string().min(1),
  sub_account: z.string().min(1),
  private_key: z.string().startsWith('-----BEGIN PRIVATE KEY-----')
})

function readHarmonyCredentials(
  parsed: z.infer<typeof EnvSchema>
): HarmonyPushCredentials | undefined {
  const { ORCA_PUSH_HARMONY_CLIENT_ID: clientId, ORCA_PUSH_HARMONY_SERVICE_ACCOUNT: account } =
    parsed
  if (!clientId && !account) {
    return undefined
  }
  if (!clientId || !account) {
    throw new Error('HarmonyOS Push Kit client id and service account must be configured together')
  }
  try {
    const value = HarmonyServiceAccountSchema.parse(JSON.parse(account))
    return {
      projectId: value.project_id,
      clientId,
      keyId: value.key_id,
      issuer: value.sub_account,
      keyPem: value.private_key
    }
  } catch {
    throw new Error(
      'ORCA_PUSH_HARMONY_SERVICE_ACCOUNT must be an AppGallery Connect service account JSON'
    )
  }
}

export function loadPushConfig(env: NodeJS.ProcessEnv = process.env): PushConfig {
  const parsed = EnvSchema.parse(
    Object.fromEntries(
      Object.entries(env).map(([key, value]) => [
        key,
        key !== 'ORCA_PUSH_MODE' && value?.trim() === '' ? undefined : value
      ])
    )
  )
  const harmony = readHarmonyCredentials(parsed)
  return {
    mode: parsed.ORCA_PUSH_MODE,
    port: parsed.PORT,
    publicUrl: canonicalOrigin(parsed.ORCA_PUSH_PUBLIC_URL, 'ORCA_PUSH_PUBLIC_URL'),
    databaseUrl: parsed.ORCA_PUSH_DATABASE_URL,
    dataDir: parsed.ORCA_PUSH_DATA_DIR,
    databasePoolMax: parsed.ORCA_PUSH_DATABASE_POOL_MAX ?? PUSH_DATABASE_POOL_MAX,
    apns: readApnsCredentials(parsed),
    ...(harmony && { harmony }),
    apnsTopic: parsed.ORCA_PUSH_APNS_TOPIC,
    fcmProjectId: parsed.ORCA_PUSH_FCM_PROJECT_ID,
    trustedProxyHops: parsed.ORCA_PUSH_TRUSTED_PROXY_HOPS,
    edge: readEdgeConfig(parsed)
  }
}
