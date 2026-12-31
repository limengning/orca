import { z } from 'zod'
import { isTailscaleEndpoint } from '../../../src/shared/remote-runtime/remote-runtime-tailscale-hint'
import {
  forgetHostInstallation,
  recordHostInstallation,
  setHostReachesOffLan
} from '../../src/host-descriptors/direct-pairing-installations'
import { parsePairingCode } from '../../src/pairing/pairing'
import { assertMobilePairingOffer } from '../../src/pairing/mobile-pairing-offer-scope'
import {
  PairingCodeRejectedError,
  racePairingCandidates
} from '../../src/pairing/pairing-candidate-race'
import type { PairingCandidate } from '../../src/pairing/pairing-candidate-race'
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
import { connectMobileRelayForPairing } from '../../src/pairing/mobile-relay-physical-client'
import {
  createPendingRelay,
  PendingRelaySchema,
  provisionRelayState,
  SavedRelayStateSchema,
  type PendingRelay,
  type SavedRelayState
} from './relay-host'
import { native } from './native'

export type Computer = Pick<PairingOffer, 'endpoint' | 'deviceToken' | 'publicKeyB64'> & {
  id: string
  relay?: PairingOffer['relay']
  relayState?: SavedRelayState
  pendingRelay?: PendingRelay
}

let pairingWrite = Promise.resolve()

const installationKey = (id: string) => `orca:harmony-installation:${id}`

export function rememberInstallation(computer: Computer, status: HostStatusReply): void {
  const installation = status.hostDescriptor?.installationId
  if (installation && installation.length <= 256) {
    localStorage.setItem(installationKey(computer.id), installation)
  } else {
    localStorage.removeItem(installationKey(computer.id))
  }
  recordHostInstallation(
    computer.id,
    installation && installation.length <= 256 ? installation : null
  )
}

export function clearInstallation(id: string): void {
  localStorage.removeItem(installationKey(id))
  forgetHostInstallation(id)
}

function writePairing(mutate: () => Promise<string>): Promise<void> {
  const write = pairingWrite.then(mutate).then(() => {})
  pairingWrite = write.catch(() => {})
  return write
}

function parseSavedComputer(saved: string): Computer {
  const raw = JSON.parse(saved)
  const computer = directComputer(PairingOfferSchema.parse(raw))
  if (!computer) {
    throw new Error('Invalid saved pairing')
  }
  const relayState = SavedRelayStateSchema.safeParse(raw.relayState)
  if (relayState.success) {
    return { ...computer, relayState: relayState.data }
  }
  const pending = PendingRelaySchema.safeParse(raw.pendingRelay)
  return pending.success ? { ...computer, pendingRelay: pending.data } : computer
}

export async function readSavedComputer(id: string): Promise<Computer | undefined> {
  await pairingWrite
  const saved = await native('pairing.read', id)
  if (!saved) {
    return undefined
  }
  const computer = parseSavedComputer(saved)
  if (computer.id !== id) {
    throw new Error('Saved pairing identity mismatch')
  }
  return computer
}

export async function readSavedComputers(): Promise<Computer[]> {
  const ids = z
    .array(z.string().regex(/^[A-Za-z0-9_-]{43}$/))
    .parse(JSON.parse(await native('pairing.list')))
  const computers: Computer[] = []
  for (const id of ids) {
    const computer = await readSavedComputer(id)
    if (computer) {
      computers.push(computer)
    }
  }
  const legacy = await native('pairing.legacy')
  if (legacy) {
    const computer = parseSavedComputer(legacy)
    if (!computers.some(({ id }) => id === computer.id)) {
      await saveComputer(computer)
      computers.push(computer)
    }
    await native('pairing.legacy.remove')
  }
  for (const computer of computers) {
    setHostReachesOffLan(
      computer.id,
      !!computer.relayState || isTailscaleEndpoint(computer.endpoint)
    )
    recordHostInstallation(computer.id, localStorage.getItem(installationKey(computer.id)))
  }
  return computers
}

export async function forgetComputer(id: string): Promise<void> {
  await writePairing(() => native('pairing.forget', id))
  clearInstallation(id)
}

export async function saveComputer(computer: Computer): Promise<void> {
  const { id, endpoint, publicKeyB64, deviceToken, relayState, pendingRelay } = computer
  await writePairing(() =>
    native(
      'pairing.save',
      JSON.stringify({
        id,
        value: JSON.stringify({
          v: PAIRING_OFFER_VERSION,
          scope: 'mobile',
          endpoint,
          publicKeyB64,
          deviceToken,
          relayState,
          pendingRelay
        })
      })
    )
  )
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
    const { endpoint, deviceToken, publicKeyB64, relay } = offer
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
    return { id, endpoint: url.href, deviceToken, publicKeyB64, relay }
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
  let attempt = 0
  while (attempt < 2) {
    attempt += 1
    const result = await pairOnce(computer)
    if (result !== 'unreachable' || attempt === 2) {
      return result
    }
  }
  return 'unreachable'
}

async function pairOnce(computer: Computer): Promise<Computer | ConnectionFailure> {
  const candidates: PairingCandidate[] = [
    {
      path: 'direct',
      client: connect(computer.endpoint, computer.deviceToken, computer.publicKeyB64)
    }
  ]
  if (computer.relay) {
    candidates.push({
      path: 'relay',
      client: connectMobileRelayForPairing({
        relay: computer.relay,
        deviceToken: computer.deviceToken,
        desktopPublicKeyB64: computer.publicKeyB64
      })
    })
  }
  const closeAll = () => {
    for (const candidate of candidates) {
      candidate.client.close()
    }
  }
  const deadline = createPairingStageDeadline(30000, closeAll)
  try {
    deadline.arm()
    const { client, status } = await racePairingCandidates(candidates)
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
    const { id, endpoint, publicKeyB64, relay } = computer
    const pendingRelay = relay ? createPendingRelay(relay.relayHostId) : undefined
    const saved = { id, endpoint, publicKeyB64, deviceToken, pendingRelay }
    try {
      await saveComputer(saved)
    } catch {
      return 'storage'
    }
    if (!pendingRelay) {
      return saved
    }
    try {
      const relayState = await provisionRelayState(client, pendingRelay)
      const ready = { id, endpoint, publicKeyB64, deviceToken, relayState }
      await saveComputer(ready)
      return ready
    } catch {
      return saved
    }
  } catch (error) {
    return error instanceof PairingCodeRejectedError ? 'refused' : 'unreachable'
  } finally {
    deadline.stop()
    closeAll()
  }
}
