import { parsePairingCode } from '../../src/pairing/pairing'
import { assertMobilePairingOffer } from '../../src/pairing/mobile-pairing-offer-scope'
import {
  PairingCodeRejectedError,
  racePairingCandidates
} from '../../src/pairing/pairing-candidate-race'
import { exchangePairingTicket } from '../../src/pairing/pairing-ticket-exchange'
import { createPairingStageDeadline } from '../../src/pairing/pairing-stage-deadline'
import { pairedPeerFingerprint } from '../../src/transport/encryption/paired-peer-fingerprint'
import { connect } from '../../src/transport/rpc/direct-rpc-connect'
import { evaluateCompat } from '../../src/transport/connection/protocol-compat'
import type { HostStatusReply } from '../../src/transport/hosts/host-status-reply-schema'
import {
  PAIRING_OFFER_VERSION,
  PairingOfferSchema,
  type PairingOffer
} from '../../../src/shared/remote-runtime/pairing/mobile-relay-pairing-offer'
import { native } from './native'

export type Computer = Pick<PairingOffer, 'endpoint' | 'deviceToken' | 'publicKeyB64'> & {
  id: string
}

export async function readSavedComputer(): Promise<Computer | undefined> {
  const saved = await native('read')
  if (!saved) {
    return undefined
  }
  const computer = directComputer(PairingOfferSchema.parse(JSON.parse(saved)))
  if (!computer) {
    throw new Error('Invalid saved pairing')
  }
  return computer
}

export function parseCode(value: string): Computer | null {
  return directComputer(parsePairingCode(value))
}

function directComputer(offer: PairingOffer | null): Computer | null {
  if (!offer) {
    return null
  }
  try {
    assertMobilePairingOffer(offer)
    const { endpoint, deviceToken, publicKeyB64 } = offer
    const id = pairedPeerFingerprint(publicKeyB64)
    const url = new URL(endpoint)
    if (
      !id ||
      !['ws:', 'wss:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    ) {
      return null
    }
    return { id, endpoint: url.href, deviceToken, publicKeyB64 }
  } catch {
    return null
  }
}

export function compatible(status: HostStatusReply | null): status is HostStatusReply {
  return (
    status !== null &&
    evaluateCompat({
      desktopProtocolVersion: status.protocolVersion,
      desktopMinCompatibleMobileVersion: status.minCompatibleMobileVersion
    }).kind === 'ok'
  )
}

export type ConnectionFailure = 'incompatible' | 'unreachable' | 'refused' | 'storage' | 'page'

export async function pair(computer: Computer): Promise<Computer | ConnectionFailure> {
  const client = connect(computer.endpoint, computer.deviceToken, computer.publicKeyB64)
  const deadline = createPairingStageDeadline(20000, () => client.close())
  try {
    deadline.arm()
    const { status } = await racePairingCandidates([{ client, path: 'direct' }])
    deadline.stop()
    if (!compatible(status)) {
      return 'incompatible'
    }
    const deviceToken = await exchangePairingTicket({
      client,
      status,
      ticket: computer.deviceToken,
      log: () => {}
    })
    const saved = { ...computer, deviceToken }
    try {
      await native(
        'save',
        JSON.stringify({
          v: PAIRING_OFFER_VERSION,
          scope: 'mobile',
          endpoint: saved.endpoint,
          publicKeyB64: saved.publicKeyB64,
          deviceToken
        })
      )
      return saved
    } catch {
      return 'storage'
    }
  } catch (error) {
    return error instanceof PairingCodeRejectedError ? 'refused' : 'unreachable'
  } finally {
    deadline.stop()
    client.close()
  }
}
