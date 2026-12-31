import { asset } from '@kit.AssetStoreKit'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'

const LEGACY_ALIAS = 'orca.mobile.pairing'
const PREFIX = LEGACY_ALIAS + '.'
const encoder = new util.TextEncoder()
const LABEL = encoder.encodeInto('orca.mobile.computer')
const PAGE_SIZE = 32

interface SavedPairing {
  id: string
  value: string
}

function alias(id: string): string {
  if (!/^[A-Za-z0-9_-]{43}$/.test(id)) {
    throw new Error('Invalid computer id')
  }
  return PREFIX + id
}

export async function savePairing(json: string): Promise<void> {
  const pairing = JSON.parse(json) as SavedPairing
  const record: asset.AssetMap = new Map()
  record.set(asset.Tag.ALIAS, encoder.encodeInto(alias(pairing.id)))
  record.set(asset.Tag.SECRET, encoder.encodeInto(pairing.value))
  record.set(asset.Tag.DATA_LABEL_NORMAL_1, LABEL)
  record.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_UNLOCKED)
  record.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE)
  await asset.add(record)
}

async function read(name: string): Promise<string> {
  const query: asset.AssetMap = new Map()
  query.set(asset.Tag.ALIAS, encoder.encodeInto(name))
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

export function readLegacyPairing(): Promise<string> {
  return read(LEGACY_ALIAS)
}

export function readPairing(id: string): Promise<string> {
  return read(alias(id))
}

export async function listPairings(): Promise<string> {
  const query: asset.AssetMap = new Map()
  query.set(asset.Tag.DATA_LABEL_NORMAL_1, LABEL)
  query.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ATTRIBUTES)
  query.set(asset.Tag.RETURN_LIMIT, PAGE_SIZE)
  const ids: string[] = []
  let offset = 0
  while (true) {
    query.set(asset.Tag.RETURN_OFFSET, offset)
    let page: asset.AssetMap[]
    try {
      page = await asset.query(query)
    } catch (error) {
      if ((error as BusinessError).code === asset.ErrorCode.NOT_FOUND) {
        break
      }
      throw new Error('Listing the saved pairings failed')
    }
    for (const result of page) {
      const bytes = result.get(asset.Tag.ALIAS) as Uint8Array
      const name = util.TextDecoder.create().decodeToString(bytes)
      if (name.startsWith(PREFIX)) {
        ids.push(name.slice(PREFIX.length))
      }
    }
    if (page.length < PAGE_SIZE) {
      break
    }
    offset += page.length
  }
  return JSON.stringify(ids)
}

async function remove(name: string): Promise<void> {
  const query: asset.AssetMap = new Map()
  query.set(asset.Tag.ALIAS, encoder.encodeInto(name))
  try {
    await asset.remove(query)
  } catch (error) {
    if ((error as BusinessError).code !== asset.ErrorCode.NOT_FOUND) {
      throw new Error('Removing the saved pairing failed')
    }
  }
}

export function forgetLegacyPairing(): Promise<void> {
  return remove(LEGACY_ALIAS)
}

export function forgetPairing(id: string): Promise<void> {
  return remove(alias(id))
}
