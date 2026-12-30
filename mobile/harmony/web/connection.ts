import { createStableLogicalRpcClient } from '../../src/transport/connection/stable-logical-rpc-client'
import { createUndialableDirectClient } from '../../src/transport/connection/undialable-direct-endpoint'
import { directPathForEndpoint } from '../../src/transport/relay/mobile-direct-endpoint-probe'
import { connectMobileRelayRpcSession } from '../../src/transport/relay/mobile-relay-rpc-session'
import { isRelayHostOffline } from '../../src/transport/relay/relay-credential-eligibility'
import { RelayHostReachabilityLatch } from '../../src/transport/relay/relay-host-reachability-latch'
import { isHostAttachTimeout } from '../../../src/shared/remote-runtime/relay/client/relay-host-offline-streak'
import { waitForResumeConfirmationWithAbort } from '../../src/transport/relay/mobile-relay-resume-confirmation'
import { RelayRetryDelays } from '../../src/transport/relay/mobile-relay-retry-delays'
import { waitForRelaySessionWithOpeningHedge } from '../../src/transport/relay/relay-opening-hedge'
import { randomSecureBytes } from '../../src/platform/random-secure-bytes'
import { classifyRemotePairingHostname } from '../../../src/shared/remote-runtime/pairing/remote-pairing-address'
import { encodeBase64Url } from '../../../src/shared/text/base64-url'
import { connect } from '../../src/transport/rpc/direct-rpc-connect'
import { currentNetwork, onNetworkChange } from './native'
import { saveComputer, type Computer } from './pairing'
import { provisionRelayState } from './relay-host'

const RELAY_FALLBACK_GRACE_MS = 2000
const CELLULAR_ATTACH_HEDGE_MS = 6_000

export type ConnectionProgress = 'direct' | 'relay' | 'waiting' | 'handshaking' | 'retrying'

export function openConnection(
  computer: Computer,
  isVisible: () => boolean,
  progress: (stage: ConnectionProgress) => void
) {
  const { id, endpoint, publicKeyB64, deviceToken } = computer
  const privateLan = classifyRemotePairingHostname(new URL(endpoint).hostname) === 'lan'
  const deferDirect = !!computer.relayState && preferRelay()
  const client = createStableLogicalRpcClient(
    deferDirect
      ? createUndialableDirectClient()
      : connect(endpoint, deviceToken, publicKeyB64, { hostId: id }),
    directPathForEndpoint(endpoint)
  )
  let disposed = false
  let migrating = false
  let recoveryEpoch = 0
  let handoff = false
  let relayState = computer.relayState
  let provisioning = false
  const migrationChecks = new Set<() => void>()
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined
  let failures = 0
  let retryDelay = 0
  const retryDelays = new RelayRetryDelays(randomSecureBytes)
  const reachability = new RelayHostReachabilityLatch()
  reachability.reportTo(client.setRelayHostReachability)

  function cancelRecovery(): void {
    recoveryEpoch += 1
    clearTimeout(recoveryTimer)
    recoveryTimer = undefined
    migrationChecks.forEach((check) => check())
  }

  function watchMigration(check: () => void): () => void {
    migrationChecks.add(check)
    return () => {
      migrationChecks.delete(check)
    }
  }

  async function resumePendingRelay(): Promise<void> {
    if (relayState || !computer.pendingRelay || provisioning || disposed) {
      return
    }
    provisioning = true
    try {
      const ready = await provisionRelayState(client, computer.pendingRelay)
      if (!disposed) {
        await saveComputer({ ...computer, relayState: ready, pendingRelay: undefined })
        relayState = ready
        scheduleRecovery()
      }
    } catch {
      return
    } finally {
      provisioning = false
    }
  }

  function preferRelay(): boolean {
    return privateLan && currentNetwork() === 'cellular'
  }

  function needsDirectDial(): boolean {
    return client.getActivePath() === 'relay' || (deferDirect && client.getGeneration() === 1)
  }

  function needsRecovery(): boolean {
    if (
      disposed ||
      !isVisible() ||
      !relayState ||
      currentNetwork() === 'offline' ||
      client.getState() === 'auth-failed'
    ) {
      return false
    }
    if (client.getState() !== 'connected') {
      return true
    }
    const onRelay = client.getActivePath() === 'relay'
    return handoff && (onRelay ? currentNetwork() === 'wifi' : preferRelay())
  }

  function scheduleRecovery(): void {
    if (!needsRecovery() || recoveryTimer !== undefined || migrating) {
      return
    }
    const immediate = handoff || (failures === 0 && preferRelay())
    const delay = immediate ? 0 : failures === 0 ? RELAY_FALLBACK_GRACE_MS : retryDelay
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined
      void recoverConnection()
    }, delay)
  }

  async function recoverConnection(): Promise<void> {
    const relay = relayState
    if (!relay || !needsRecovery() || migrating) {
      return
    }
    const epoch = recoveryEpoch
    const aborted = () => epoch !== recoveryEpoch
    const tryDirect = needsDirectDial() && !preferRelay() && (handoff || failures % 2 === 0)
    handoff = false
    migrating = true
    try {
      if (tryDirect) {
        progress('direct')
        const direct = connect(endpoint, deviceToken, publicKeyB64, { hostId: id })
        await client.migrateTo(
          direct,
          directPathForEndpoint(endpoint),
          RELAY_FALLBACK_GRACE_MS,
          aborted,
          watchMigration
        )
      } else {
        progress('relay')
        let handshaking = false
        const openRelay = () => {
          const candidate = connectMobileRelayRpcSession({
            relay: relay.endpoint,
            prefetchHostStatus: true,
            resumeToken: relay.resume.token,
            resumeCredentialVersion: relay.resume.version,
            resumeConfirmReqId: encodeBase64Url(randomSecureBytes(12)),
            deviceToken,
            desktopPublicKeyB64: publicKeyB64,
            hostId: id
          })
          candidate.onDialStageChange((stage) => {
            if (!aborted() && !handshaking) {
              handshaking = stage === 'handshaking'
              progress(handshaking ? 'handshaking' : 'waiting')
            }
          })
          return candidate
        }
        client.setRecoveryPath('relay', failures + 1)
        const next = await waitForRelaySessionWithOpeningHedge({
          primary: openRelay(),
          openBackup: openRelay,
          attachHedgeMs: preferRelay() && failures === 0 ? CELLULAR_ATTACH_HEDGE_MS : undefined,
          timeoutMs: 12_000,
          aborted,
          subscribeAbort: watchMigration
        })
        if (client.getState() === 'connected' && next.whenResumeConfirmed) {
          const stop = client.onStateChange(() => migrationChecks.forEach((check) => check()))
          try {
            const confirmation = await waitForResumeConfirmationWithAbort(
              next.whenResumeConfirmed(),
              aborted,
              watchMigration,
              () => client.getState() !== 'connected'
            )
            if (confirmation.status === 'failed') {
              throw next.getFailure() ?? new Error('Relay confirmation failed')
            }
          } catch (error) {
            next.close()
            throw error
          } finally {
            stop()
          }
        }
        await client.migrateTo(next, 'relay', undefined, aborted, watchMigration)
      }
    } catch (error) {
      if (!aborted() && client.getState() !== 'connected') {
        progress('retrying')
        failures += 1
        const offline = isRelayHostOffline(error)
        const quick = failures === 1 && error instanceof Error && isHostAttachTimeout(error)
        retryDelay = retryDelays.failureDelayMs(offline, failures, quick, 0)
        if (!tryDirect) {
          reachability.record(error instanceof Error ? error : null)
        }
      }
    } finally {
      migrating = false
      client.setRecoveryPath(null)
      scheduleRecovery()
    }
  }

  const stopNetwork = onNetworkChange(() => {
    cancelRecovery()
    handoff = preferRelay() || (needsDirectDial() && currentNetwork() === 'wifi')
    failures = 0
    if (isVisible() && currentNetwork() !== 'offline') {
      client.notifyForeground('network-change')
      scheduleRecovery()
    }
  })

  const unsubscribe = client.onStateChange((state) => {
    if (state === 'connected' || state === 'auth-failed') {
      if (state === 'connected') {
        reachability.clear()
      }
      handoff = false
      failures = 0
      cancelRecovery()
    } else {
      scheduleRecovery()
    }
  })
  scheduleRecovery()
  return {
    client,
    resumePendingRelay,
    scheduleRecovery,
    cancelRecovery,
    close() {
      disposed = true
      cancelRecovery()
      stopNetwork()
      unsubscribe()
      client.close()
    }
  }
}
