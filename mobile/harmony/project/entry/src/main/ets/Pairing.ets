import { asset } from '@kit.AssetStoreKit'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'

const ALIAS = new util.TextEncoder().encodeInto('orca.mobile.pairing')

export async function savePairing(value: string): Promise<void> {
  const record: asset.AssetMap = new Map()
  record.set(asset.Tag.ALIAS, ALIAS)
  record.set(asset.Tag.SECRET, new util.TextEncoder().encodeInto(value))
  record.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_UNLOCKED)
  record.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE)
  await asset.add(record)
}

export async function readPairing(): Promise<string> {
  const query: asset.AssetMap = new Map()
  query.set(asset.Tag.ALIAS, ALIAS)
  query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL)
  try {
    const results = await asset.query(query)
    const secret = results[0]?.get(asset.Tag.SECRET) as Uint8Array
    return secret ? util.TextDecoder.create().decodeToString(secret) : ''
  } catch (error) {
    if ((error as BusinessError).code === asset.ErrorCode.NOT_FOUND) {
      return ''
    }
    throw new Error('Reading the saved pairing failed')
  }
}

export async function forgetPairing(): Promise<void> {
  const query: asset.AssetMap = new Map()
  query.set(asset.Tag.ALIAS, ALIAS)
  await asset.remove(query)
}
