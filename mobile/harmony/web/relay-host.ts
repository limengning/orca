import * as z from 'zod'
import { MobileRelayEndpointSchema } from '../../../src/shared/remote-runtime/relay/mobile-relay-credential-contract'
import {
  installRelayResumeCredential,
  type RelayRequestPort
} from '../../../src/shared/remote-runtime/relay/client/relay-resume-credential'
import { hashRelayCredential } from '../../../src/shared/remote-runtime/relay/relay-credential-hash'
import { encodeBase64Url } from '../../../src/shared/text/base64-url'
import { randomSecureBytes } from '../../src/platform/random-secure-bytes'

const tokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

export const PendingRelaySchema = z.object({
  token: tokenSchema,
  reqId: z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  relayHostId: z.string().regex(/^[A-Za-z0-9_-]{16}$/)
})

export const SavedRelayStateSchema = z.object({
  endpoint: MobileRelayEndpointSchema,
  resume: z.object({
    token: tokenSchema,
    version: z.number().int().positive(),
    expiresAt: z.number().int().nonnegative()
  })
})

export type PendingRelay = z.output<typeof PendingRelaySchema>
export type SavedRelayState = z.output<typeof SavedRelayStateSchema>

export function createPendingRelay(relayHostId: string): PendingRelay {
  return {
    token: encodeBase64Url(randomSecureBytes(32)),
    reqId: encodeBase64Url(randomSecureBytes(12)),
    relayHostId
  }
}

export async function provisionRelayState(
  client: RelayRequestPort,
  pending: PendingRelay
): Promise<SavedRelayState> {
  const { token, reqId, relayHostId } = pending
  const { installed, relay } = await installRelayResumeCredential(client, {
    token,
    reqId,
    hash: hashRelayCredential(token)
  })
  if (installed.reqId !== reqId || relay.relayHostId !== relayHostId) {
    throw new Error('Relay installation does not match the pairing')
  }
  return {
    endpoint: relay,
    resume: { token, version: installed.currentVersion, expiresAt: installed.resumeExpiresAt }
  }
}
