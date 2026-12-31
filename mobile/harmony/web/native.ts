export type Method =
  | 'pairing.list'
  | 'pairing.read'
  | 'pairing.save'
  | 'pairing.forget'
  | 'pairing.legacy'
  | 'pairing.legacy.remove'
  | 'store.rows'
  | 'store.wipe'
  | 'store.private'
  | 'shared.http'
  | 'push.tap'
  | 'push.token'
  | 'file.begin'
  | 'file.append'
  | 'file.release'
  | 'file.present'
  | 'file.fetchImage'
  | 'file.nameImage'
  | 'scan'
  | 'open'
  | 'copy'
  | 'haptic'
  | 'back'
  | 'connect'
  | 'text'
  | 'binary'
  | 'close'
  | 'insets'
  | 'media.pick'
  | 'media.read'
  | 'media.release'
  | 'media.name'
  | 'media.skipped'
  | 'audio.start'
  | 'audio.read'
  | 'audio.stop'
  | 'clipboard.read'
  | 'session.reset'

export type Insets = { top: number; right: number; bottom: number; left: number }

const insetListeners = new Set<(insets: Insets) => void>()

export function onInsets(listener: (insets: Insets) => void): () => void {
  insetListeners.add(listener)
  return () => {
    insetListeners.delete(listener)
  }
}

export type AppState = 'foreground' | 'background'

type Network = 'wifi' | 'cellular' | 'other' | 'offline'

let network: Network | undefined
const networkListeners = new Set<() => void>()

export function currentNetwork(): Network | undefined {
  return network
}

export function onNetworkChange(listener: () => void): () => void {
  networkListeners.add(listener)
  return () => {
    networkListeners.delete(listener)
  }
}

const appStateListeners = new Set<(state: AppState) => void>()
const pushTapListeners = new Set<() => void>()

export function onPushTap(listener: () => void): () => void {
  pushTapListeners.add(listener)
  return () => {
    pushTapListeners.delete(listener)
  }
}

export function onAppState(listener: (state: AppState) => void): () => void {
  appStateListeners.add(listener)
  return () => {
    appStateListeners.delete(listener)
  }
}

export type SocketEvent = {
  socket: number
  type: 'open' | 'close' | 'text' | 'binary'
  value: string
  reason?: string
}
export const sockets = new Map<number, (event: SocketEvent) => void>()

const port = new Promise<MessagePort>((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('ArkWeb did not attach')), 15000)
  function attach(event: MessageEvent): void {
    if (event.data !== 'orca.native' || event.ports.length !== 1) {
      return
    }
    window.removeEventListener('message', attach)
    clearTimeout(timeout)
    const channel = event.ports[0]!
    channel.onmessage = ({ data }) => {
      if (data === 'back') {
        window.dispatchEvent(new Event('orca-back'))
        return
      }
      if (data === 'push-tap') {
        pushTapListeners.forEach((listener) => listener())
        return
      }
      const message = JSON.parse(data)
      if (message.network !== undefined) {
        network = message.network
        networkListeners.forEach((listener) => listener())
        return
      }
      if (message.insets !== undefined) {
        insetListeners.forEach((listener) => listener(message.insets))
        return
      }
      if (message.app !== undefined) {
        appStateListeners.forEach((listener) => listener(message.app))
        return
      }
      if (message.socket !== undefined) {
        sockets.get(message.socket)?.(message)
        return
      }
      const { id, ok, value } = message
      pending.get(id)?.(ok, value)
      pending.delete(id)
    }
    resolve(channel)
  }
  window.addEventListener('message', attach)
})

let nextId = 0
const pending = new Map<number, (ok: boolean, value: string) => void>()

export async function native(
  method: Method,
  value = '',
  socket = 0,
  headers?: Record<string, string>
): Promise<string> {
  const channel = await port
  const id = ++nextId
  return new Promise((resolve, reject) => {
    pending.set(id, (ok, result) => {
      if (ok) {
        resolve(result)
      } else {
        reject(new Error(method))
      }
    })
    channel.postMessage(JSON.stringify({ id, method, value, socket, headers }))
  })
}
import {
  BridgeNativeVerbRefusedError,
  readShellRefusalCode
} from '../../src/mobile-web-shell/host-bridge/bridge-host-errors'

export async function shellVerb(method: Method, params: unknown): Promise<unknown> {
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
