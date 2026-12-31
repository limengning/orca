import {
  storeParamsSchema,
  storeReadResultSchema,
  storeWriteResultSchema
} from '../../src/mobile-web-shell/bridge/native-capabilities/bridge-store-verb'
import { native, shellVerb } from './native'

export async function serveDeviceRows(host: string, raw: unknown): Promise<unknown> {
  const params = storeParamsSchema.parse(raw)
  try {
    const result = await shellVerb('store.rows', { host, ...params })
    return params.action === 'read'
      ? storeReadResultSchema.parse(result)
      : storeWriteResultSchema.parse(result)
  } catch {
    return params.action === 'read'
      ? { refusal: 'unavailable' }
      : { written: false, refusal: 'unavailable' }
  }
}

export async function wipeDeviceRows(host: string, cacheOnly = false): Promise<void> {
  await native('store.wipe', host, cacheOnly ? 1 : 0)
}
