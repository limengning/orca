import { createBridgeHost } from '../../src/mobile-web-shell/host-bridge/bridge-host'
import { mintShellSessionId } from '../../src/mobile-web-shell/session/shell-session-id'
import type { BridgeHost } from '../../src/mobile-web-shell/host-bridge/bridge-host-contract'
import {
  BridgeNativeVerbRefusedError,
  readShellRefusalCode
} from '../../src/mobile-web-shell/host-bridge/bridge-host-errors'
import {
  audioReadParamsSchema,
  audioReadResultSchema,
  audioStartParamsSchema,
  audioStartResultSchema,
  audioStopParamsSchema,
  audioStopResultSchema
} from '../../src/mobile-web-shell/bridge/native-capabilities/bridge-audio-verbs'
import {
  mediaNameParamsSchema,
  mediaNameResultSchema,
  mediaPickParamsSchema,
  mediaPickResultSchema,
  mediaReadParamsSchema,
  mediaReadResultSchema,
  mediaReleaseParamsSchema,
  mediaReleaseResultSchema,
  mediaSkippedParamsSchema,
  mediaSkippedResultSchema
} from '../../src/mobile-web-shell/bridge/native-capabilities/bridge-media-verbs'
import {
  clipboardReadParamsSchema,
  clipboardReadResultSchema,
  clipboardWriteParamsSchema,
  linkOpenParamsSchema,
  storageReadParamsSchema
} from '../../src/mobile-web-shell/bridge/native-capabilities/bridge-native-verbs'
import {
  BRIDGE_FAULT_GRANT,
  BRIDGE_LONG_EXTERNAL_LINK_GRANT,
  BRIDGE_PROTOCOL_VERSION,
  BRIDGE_RELAYED_GROUP_ROUTE_GRANT,
  BRIDGE_RPC_ENVELOPE_GRANT
} from '../../src/mobile-web-shell/bridge/protocol/bridge-frame-fields'
import { readBridgeClientMessage } from '../../src/mobile-web-shell/bridge/protocol/bridge-envelope'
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
import type { HostStatusReply } from '../../src/transport/hosts/host-status-reply-schema'
import { native, onAppState, onInsets, type Method } from './native'
import { compatible, type Computer, type ConnectionFailure } from './pairing'
import { openConnection, type ConnectionProgress } from './connection'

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
  'native.clipboard.read',
  'native.link.open',
  'native.media.pick',
  'native.media.read',
  'native.media.release',
  'native.media.name',
  'native.media.skipped',
  'native.audio.start',
  'native.audio.read',
  'native.audio.stop'
])

async function shellVerb(method: Method, params: unknown): Promise<unknown> {
  let raw: string
  try {
    raw = await native(method, JSON.stringify(params))
  } catch {
    throw new BridgeNativeVerbRefusedError('native_verb_failed', `${method} failed in the shell`)
  }
  const parsed: unknown = JSON.parse(raw)
  if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
    throw new BridgeNativeVerbRefusedError(
      readShellRefusalCode({ code: parsed.error }) ?? 'native_verb_failed',
      `${method} was refused by the shell`
    )
  }
  return parsed
}
const routes = ORCA_MOBILE_PAGE.routes
  .filter((route) => route.grants.every((grant) => grants.has(grant)))
  .map((route) => ({
    ...route,
    optionalGrants: route.optionalGrants?.filter((grant) => grants.has(grant))
  }))

export type StartupStage = ConnectionProgress | 'checking' | 'loading'

export function openComputer(
  computer: Computer,
  events: {
    progress: (stage: StartupStage) => void
    painted: () => void
    leave: (failure?: ConnectionFailure) => void
    unsupported: () => void
  }
) {
  const { id, endpoint, deviceToken } = computer
  notePageVersion(id, ORCA_MOBILE_PAGE.pageVersion)
  let visible = !document.hidden
  let bridge: BridgeHost | undefined
  const progress = (stage: StartupStage) => {
    if (!bridge) {
      events.progress(stage)
    }
  }
  const connection = openConnection(computer, () => visible, progress)
  const { client } = connection
  const pathname = '/h/' + id
  const frame = document.createElement('iframe')
  frame.title = 'Orca'
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin')
  const scheme = matchMedia('(prefers-color-scheme: dark)')
  const colorScheme = () => (scheme.matches ? 'dark' : 'light')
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
  let pendingReady: string | undefined
  let timeout = setTimeout(() => events.leave('unreachable'), 45_000)

  function receive(event: MessageEvent): void {
    if (
      event.origin === pageOrigin &&
      event.source === frame.contentWindow &&
      typeof event.data === 'string'
    ) {
      if (bridge) {
        bridge.receive(event.data)
      } else {
        const read = readBridgeClientMessage(event.data)
        if (read.ok && read.message.type === 'ready') {
          pendingReady = event.data
          frame.contentWindow?.postMessage(
            JSON.stringify({ v: BRIDGE_PROTOCOL_VERSION, type: 'parked' }),
            pageOrigin
          )
        }
      }
    }
  }

  function mount(host: HostStatusReply): void {
    progress('loading')
    clearTimeout(timeout)
    timeout = setTimeout(() => events.leave('page'), 20_000)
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
        if (verb === 'native.clipboard.read') {
          const { mime } = clipboardReadParamsSchema.parse(params)
          return clipboardReadResultSchema.parse(await shellVerb('clipboard.read', { mime }))
        }
        if (verb === 'native.link.open') {
          await native('open', linkOpenParamsSchema.parse(params).url)
          return { opened: true }
        }
        if (verb === 'native.media.pick') {
          const picked = mediaPickParamsSchema.parse(params)
          return mediaPickResultSchema.parse(
            await shellVerb('media.pick', { source: picked.source, multiple: picked.multiple })
          )
        }
        if (verb === 'native.media.read') {
          return mediaReadResultSchema.parse(
            await shellVerb('media.read', mediaReadParamsSchema.parse(params))
          )
        }
        if (verb === 'native.media.release') {
          return mediaReleaseResultSchema.parse(
            await shellVerb('media.release', mediaReleaseParamsSchema.parse(params))
          )
        }
        if (verb === 'native.media.name') {
          return mediaNameResultSchema.parse(
            await shellVerb('media.name', mediaNameParamsSchema.parse(params))
          )
        }
        if (verb === 'native.media.skipped') {
          return mediaSkippedResultSchema.parse(
            await shellVerb('media.skipped', mediaSkippedParamsSchema.parse(params))
          )
        }
        if (verb === 'native.audio.start') {
          return audioStartResultSchema.parse(
            await shellVerb('audio.start', audioStartParamsSchema.parse(params))
          )
        }
        if (verb === 'native.audio.read') {
          return audioReadResultSchema.parse(
            await shellVerb('audio.read', audioReadParamsSchema.parse(params))
          )
        }
        if (verb === 'native.audio.stop') {
          return audioStopResultSchema.parse(
            await shellVerb('audio.stop', audioStopParamsSchema.parse(params))
          )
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
    if (pendingReady) {
      bridge.receive(pendingReady)
      pendingReady = undefined
    }
  }

  function connectionChanged(): void {
    stopProbe?.()
    if (status !== null) {
      status = null
      bridge?.publishHostStatus()
    }
    const state = client.getState()
    if (state === 'auth-failed') {
      events.leave('refused')
    } else if (state === 'connected') {
      progress('checking')
      stopProbe = startRuntimeStatusProbe(client, (result) => {
        if (!compatible(result)) {
          events.leave('incompatible')
          return
        }
        status = markCompleteShellHostStatus(result)
        void connection.resumePendingRelay()
        if (bridge) {
          bridge.publishHostStatus()
        } else {
          mount(result)
        }
      })
    }
  }

  const setVisibility = (next: boolean): void => {
    if (next === visible) {
      return
    }
    visible = next
    if (!next) {
      connection.cancelRecovery()
      bridge?.sendAppFrame({ type: 'appInactive' })
      return
    }
    // ArkWeb may skip visibilitychange across suspend/resume; the native event redials a parked socket.
    client.notifyForeground('app-resume')
    connection.scheduleRecovery()
    bridge?.sendAppFrame({ type: 'appResumed', round: ++round })
  }
  const visibilityChanged = (): void => setVisibility(!document.hidden)
  const stopAppState = onAppState((state) => setVisibility(state === 'foreground'))

  const updateScheme = () => bridge?.publishColorScheme(colorScheme())
  scheme.addEventListener('change', updateScheme)
  document.addEventListener('visibilitychange', visibilityChanged)
  window.addEventListener('message', receive)
  frame.style.visibility = 'hidden'
  frame.src = pageOrigin + '/'
  document.body.append(frame)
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
      void native('session.reset').catch(() => {})
      frame.remove()
      connection.close()
    }
  }
}
