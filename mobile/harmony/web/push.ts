import { botAccessRequestIdOfNotice } from '../../../src/shared/bots/access/bot-access-request'
import { BRIDGE_MAX_ROUTE_PARAM_CHARS } from '../../src/mobile-web-shell/bridge/protocol/bridge-caps'
import { getNotificationNavigationTarget } from '../../src/notifications/navigation/notification-routing'
import { resolveHostIdForFingerprint } from '../../src/notifications/payload-identity/push-host-fingerprint'
import { readOrcaPushPayload } from '../../src/notifications/payload-identity/push-payload'
import {
  DEFAULT_NOTIFICATION_DELIVERY,
  notificationPreferencesFilter
} from '../../src/notifications/delivery-policy/notification-delivery-preferences'
import {
  sendRegister,
  sendUnregister
} from '../../src/notifications/push-registration/mobile-push-registration-operations'
import type { RpcClient } from '../../src/transport/rpc/rpc-client-contract'
import { waitForRpcClientReconnected } from '../../src/transport/rpc/rpc-client-reconnect-wait'
import type { Computer } from './pairing'
import { openConnection } from './connection'
import { native } from './native'

declare const ORCA_HARMONY_PUSH: boolean
export const harmonyPushEnabled = ORCA_HARMONY_PUSH

const REQUEST_TIMEOUT_MS = 5_000
const DIAL_TIMEOUT_MS = 8_000
const chains = new Map<string, Promise<boolean>>()

const preferenceKey = (id: string) => `orca:harmony-push:${id}`
const preference = (id: string) => localStorage.getItem(preferenceKey(id))

export function pushOptedIn(id: string): boolean {
  return preference(id) === 'on'
}

function enqueue(id: string, operation: () => Promise<boolean>): Promise<boolean> {
  const pending = (chains.get(id) ?? Promise.resolve()).then(operation).catch(() => false)
  chains.set(id, pending)
  void pending.then(() => {
    if (chains.get(id) === pending) {
      chains.delete(id)
    }
  })
  return pending
}

function readToken(ask = false): Promise<string> {
  let timer: ReturnType<typeof setTimeout>
  return Promise.race([
    native('push.token', ask ? 'enable' : ''),
    new Promise<string>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Push token unavailable')),
        ask ? 30_000 : DIAL_TIMEOUT_MS
      )
    })
  ]).finally(() => clearTimeout(timer))
}

async function reconcile(
  id: string,
  client: RpcClient,
  isCurrent: () => boolean,
  token?: string
): Promise<boolean> {
  const intent = preference(id)
  if (!intent || !isCurrent()) {
    return false
  }
  const currentToken = intent === 'on' ? (token ?? (await readToken())) : ''
  if (!isCurrent() || preference(id) !== intent) {
    return false
  }
  if (!currentToken) {
    const removed = await sendUnregister(client, REQUEST_TIMEOUT_MS)
    if (removed && intent === 'off' && preference(id) === intent) {
      localStorage.removeItem(preferenceKey(id))
    }
    return removed
  }
  return sendRegister(
    client,
    { platform: 'harmony', token: currentToken },
    notificationPreferencesFilter(DEFAULT_NOTIFICATION_DELIVERY)
  )
}

export function renewPush(
  computer: Computer,
  client: RpcClient,
  isCurrent: () => boolean
): Promise<boolean> {
  const { id } = computer
  if (!harmonyPushEnabled || !preference(id) || chains.has(id)) {
    return Promise.resolve(false)
  }
  return enqueue(id, () => reconcile(id, client, isCurrent))
}

export async function changePush(
  computer: Computer,
  enabled: boolean
): Promise<'done' | 'pending' | 'unavailable'> {
  const token = enabled && harmonyPushEnabled ? await readToken(true).catch(() => '') : ''
  if (enabled && !token) {
    return 'unavailable'
  }
  const { id } = computer
  localStorage.setItem(preferenceKey(id), enabled ? 'on' : 'off')
  const updated = await enqueue(id, async () => {
    const connection = openConnection(
      computer,
      () => !document.hidden,
      () => {}
    )
    try {
      return (
        (await waitForRpcClientReconnected(connection.client, DIAL_TIMEOUT_MS)) &&
        (await reconcile(id, connection.client, () => !document.hidden, token))
      )
    } finally {
      connection.close()
    }
  })
  return updated ? 'done' : 'pending'
}

export async function forgetPush(computer: Computer): Promise<void> {
  if (preference(computer.id)) {
    await changePush(computer, false)
    localStorage.removeItem(preferenceKey(computer.id))
  }
}

export function readPushTarget(
  raw: string,
  computers: readonly Computer[]
): { computer: Computer; href?: string } | null {
  if (!raw) {
    return null
  }
  const payload = readOrcaPushPayload(JSON.parse(raw))
  if (!payload || payload.kind === 'dismiss') {
    return null
  }
  const hostId = resolveHostIdForFingerprint(payload.hostFingerprint, computers)
  const computer = computers.find((entry) => entry.id === hostId)
  if (!computer || !pushOptedIn(computer.id)) {
    return null
  }
  const target = getNotificationNavigationTarget({
    ...payload,
    hostId,
    accessRequestId: botAccessRequestIdOfNotice(payload.notificationId)
  })?.sessionTarget
  if (!target) {
    return { computer }
  }
  const params = new URLSearchParams(target.params)
  const path = target.name.replace(/\[([a-zA-Z]+)\]/g, (_, key: string) => {
    const value = params.get(key) ?? ''
    params.delete(key)
    return encodeURIComponent(value)
  })
  const query = params.toString()
  const href = `/h/${path}${query ? `?${query}` : ''}`
  return href.length <= BRIDGE_MAX_ROUTE_PARAM_CHARS ? { computer, href } : { computer }
}
