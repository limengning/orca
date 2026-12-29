import { createBridgeHost } from '../../src/mobile-web-shell/host-bridge/bridge-host'
import { mintShellSessionId } from '../../src/mobile-web-shell/session/shell-session-id'
import type { BridgeHost } from '../../src/mobile-web-shell/host-bridge/bridge-host-contract'
import {
  clipboardWriteParamsSchema,
  linkOpenParamsSchema,
  storageReadParamsSchema
} from '../../src/mobile-web-shell/bridge/native-capabilities/bridge-native-verbs'
import {
  BRIDGE_FAULT_GRANT,
  BRIDGE_LONG_EXTERNAL_LINK_GRANT,
  BRIDGE_RELAYED_GROUP_ROUTE_GRANT,
  BRIDGE_RPC_ENVELOPE_GRANT
} from '../../src/mobile-web-shell/bridge/protocol/bridge-frame-fields'
import { BRIDGE_WORKSPACE_PEER_ROUTES_GRANT } from '../../src/mobile-web-shell/bridge/page-lifecycle/workspace-peer-route-support'
import {
  routeViewOf,
  type MobileWebPageRoute
} from '../../src/mobile-web-shell/routing/page-route-policy'
import {
  isPageStorageKeyForRoute,
  pageStorageEntriesForInit,
  pageStorageKeysForRoute
} from '../../src/mobile-web-shell/page-storage/page-storage-keys'
import { notePageVersion } from '../../src/transport/connection/mobile-page-client-capabilities'
import {
  BridgeSafeAreaInsetsSchema,
  ZERO_SAFE_AREA_INSETS,
  type BridgeSafeAreaInsets
} from '../../src/mobile-web-shell/bridge/page-geometry/bridge-safe-area-insets'
import { startRuntimeStatusProbe } from '../../src/transport/connection/runtime-status-probe'
import { markCompleteShellHostStatus } from '../../src/transport/connection/proven-host-status'
import { createStableLogicalRpcClient } from '../../src/transport/connection/stable-logical-rpc-client'
import { directPathForEndpoint } from '../../src/transport/relay/mobile-direct-endpoint-probe'
import { connect } from '../../src/transport/rpc/direct-rpc-connect'
import type { HostStatusReply } from '../../src/transport/hosts/host-status-reply-schema'
import { native, onAppState, onInsets } from './native'
import { compatible, type Computer, type ConnectionFailure } from './pairing'

declare const ORCA_MOBILE_PAGE: {
  buildId: string
  pageVersion: number
  routes: MobileWebPageRoute[]
}
const pageOrigin = 'https://page.orca.invalid'
const grants = new Set([
  'navigate',
  'storage',
  'externalLink',
  'haptics',
  'screencastBinary',
  'native.clipboard.write',
  'native.link.open'
])

// These controls have fallbacks in the bundled session and group pages.
const optionalControls = new Set([
  'native.clipboard.read',
  'native.media.pick',
  'native.media.read',
  'native.media.release',
  'native.audio.start',
  'native.audio.read',
  'native.audio.stop'
])
const routes = ORCA_MOBILE_PAGE.routes
  .filter((route) =>
    route.grants.every((grant) => grants.has(grant) || optionalControls.has(grant))
  )
  .map((route) => ({
    ...route,
    grants: route.grants.filter((grant) => grants.has(grant)),
    optionalGrants: route.optionalGrants?.filter((grant) => grants.has(grant))
  }))

export function openComputer(
  computer: Computer,
  events: {
    painted: () => void
    leave: (failure?: ConnectionFailure) => void
    unsupported: () => void
  }
) {
  const { id, endpoint, publicKeyB64, deviceToken } = computer
  notePageVersion(id, ORCA_MOBILE_PAGE.pageVersion)
  const client = createStableLogicalRpcClient(
    connect(endpoint, deviceToken, publicKeyB64, { hostId: id }),
    directPathForEndpoint(endpoint)
  )
  const pathname = '/h/' + id
  const frame = document.createElement('iframe')
  frame.title = 'Orca'
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')
  const scheme = matchMedia('(prefers-color-scheme: dark)')
  const colorScheme = () => (scheme.matches ? 'dark' : 'light')
  let bridge: BridgeHost | undefined
  let backClaimed = false
  let status: HostStatusReply | null = null
  let stopProbe: (() => void) | undefined
  let safeArea: BridgeSafeAreaInsets = ZERO_SAFE_AREA_INSETS
  const publishInsets = (next: BridgeSafeAreaInsets): void => {
    safeArea = next
    bridge?.publishSafeAreaInsets(next)
  }
  const stopInsets = onInsets(publishInsets)
  void native('insets')
    .then((value) => {
      const parsed = BridgeSafeAreaInsetsSchema.safeParse(JSON.parse(value))
      if (parsed.success) {
        publishInsets(parsed.data)
      }
    })
    .catch(() => {})
  let round = 0
  const timeout = setTimeout(() => events.leave(bridge ? 'page' : 'unreachable'), 30000)

  function receive(event: MessageEvent): void {
    if (
      event.origin === pageOrigin &&
      event.source === frame.contentWindow &&
      typeof event.data === 'string'
    ) {
      bridge?.receive(event.data)
    }
  }

  function mount(host: HostStatusReply): void {
    bridge = createBridgeHost({
      client,
      ...routeViewOf(routes, pathname),
      supportedShellGrants: [
        BRIDGE_FAULT_GRANT,
        BRIDGE_RPC_ENVELOPE_GRANT,
        BRIDGE_LONG_EXTERNAL_LINK_GRANT,
        BRIDGE_RELAYED_GROUP_ROUTE_GRANT,
        BRIDGE_WORKSPACE_PEER_ROUTES_GRANT
      ],
      buildId: ORCA_MOBILE_PAGE.buildId,
      sessionId: mintShellSessionId(),
      sessionEstablished: false,
      route: { pathname },
      safeAreaInsets: safeArea,
      host: {
        id,
        endpoint,
        pairedPeerFingerprint: id,
        lastConnected: Date.now(),
        name: host.machineName?.trim() || new URL(endpoint).host,
        lastKnownHostPlatform: host.hostPlatform
      },
      colorScheme: colorScheme(),
      readHostStatus: () => status,
      readClientIdentity: () => deviceToken,
      post: async (json) => frame.contentWindow?.postMessage(json, pageOrigin),
      readStorage: () => {
        const values: Record<string, string> = {}
        for (const key of pageStorageKeysForRoute(id, pathname)) {
          const value = localStorage.getItem(key)
          if (value !== null) {
            values[key] = value
          }
        }
        const { entries, oversize } = pageStorageEntriesForInit(values)
        return { storage: entries, storageOversize: oversize }
      },
      onStorageWrite: (key, value) => {
        if (value === null) {
          localStorage.removeItem(key)
        } else {
          localStorage.setItem(key, value)
        }
      },
      serveNativeVerb: async (verb, params) => {
        if (verb === 'native.storage.read') {
          const { key } = storageReadParamsSchema.parse(params)
          return {
            value: isPageStorageKeyForRoute(key, id, pathname, true)
              ? localStorage.getItem(key)
              : null
          }
        }
        if (verb === 'native.clipboard.write') {
          await native('copy', clipboardWriteParamsSchema.parse(params).value)
          return { written: true }
        }
        if (verb === 'native.link.open') {
          await native('open', linkOpenParamsSchema.parse(params).url)
          return { opened: true }
        }
        throw new Error('Unsupported verb')
      },
      onExternalLink: (url) => void native('open', url).catch(events.unsupported),
      onHaptic: () => void native('haptic').catch(() => {}),
      onNavigate: (href) => {
        if (href === '/') {
          events.leave()
        } else {
          events.unsupported()
        }
      },
      onNavigateBack: () => {
        events.leave()
        return 'popped'
      },
      onPageFault: () => events.leave('page'),
      onRouteRefused: () => events.leave('page'),
      onPagePainted: () => {
        clearTimeout(timeout)
        frame.style.visibility = 'visible'
        events.painted()
      },
      onPageReady: () => {},
      onPageBackClaim: (claimed) => {
        backClaimed = claimed
      },
      onPageLocation: () => {},
      onRouteParamClear: () => {}
    })
    frame.style.visibility = 'hidden'
    frame.src = pageOrigin + '/'
    document.body.append(frame)
  }

  function connectionChanged(): void {
    stopProbe?.()
    status = null
    if (client.getState() === 'auth-failed') {
      events.leave('refused')
    } else if (client.getState() === 'connected') {
      stopProbe = startRuntimeStatusProbe(client, (result) => {
        if (!compatible(result)) {
          events.leave('incompatible')
          return
        }
        status = markCompleteShellHostStatus(result)
        if (bridge) {
          bridge.publishHostStatus()
        } else {
          mount(result)
        }
      })
    }
  }

  let visible = !document.hidden
  const setVisibility = (next: boolean): void => {
    if (next === visible) {
      return
    }
    visible = next
    if (!next) {
      bridge?.sendAppFrame({ type: 'appInactive' })
      return
    }
    // ArkWeb may skip visibilitychange across suspend/resume; the native event redials a parked socket.
    client.notifyForeground('app-resume')
    bridge?.sendAppFrame({ type: 'appResumed', round: ++round })
  }
  const visibilityChanged = (): void => setVisibility(!document.hidden)
  const stopAppState = onAppState((state) => setVisibility(state === 'foreground'))

  const updateScheme = () => bridge?.publishColorScheme(colorScheme())
  scheme.addEventListener('change', updateScheme)
  document.addEventListener('visibilitychange', visibilityChanged)
  window.addEventListener('message', receive)
  const unsubscribe = client.onStateChange(connectionChanged)
  connectionChanged()
  return {
    back: () => backClaimed && (bridge?.sendBack() ?? false),
    close: () => {
      stopInsets()
      stopAppState()
      clearTimeout(timeout)
      unsubscribe()
      stopProbe?.()
      scheme.removeEventListener('change', updateScheme)
      document.removeEventListener('visibilitychange', visibilityChanged)
      window.removeEventListener('message', receive)
      bridge?.dispose()
      frame.remove()
      client.close()
    }
  }
}
