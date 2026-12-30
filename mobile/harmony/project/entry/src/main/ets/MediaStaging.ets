import { common } from '@kit.AbilityKit'
import { uniformTypeDescriptor } from '@kit.ArkData'
import { util } from '@kit.ArkTS'
import { pasteboard } from '@kit.BasicServicesKit'
import { fileIo, picker } from '@kit.CoreFileKit'
import { image } from '@kit.ImageKit'
import { photoAccessHelper } from '@kit.MediaLibraryKit'

const MAX_HANDLES = 8
const MAX_ITEM_BYTES = 18 * 1024 * 1024
const MAX_READ_BYTES = 384 * 1024
const HANDLE_TTL_MS = 5 * 60 * 1000

interface MediaPickParams {
  source: string
  multiple: boolean
}

interface MediaReadParams {
  handle: string
  offset: number
  length: number
}

interface StagedItem {
  bytes: Uint8Array
  name: string
  touchedAt: number
}

interface MediaItemJson {
  handle: string
  mime: string
  byteLength: number
}

export class MediaStaging {
  private readonly staged: Map<string, StagedItem> = new Map()
  private nextHandle: number = 0
  private picking: boolean = false
  private skippedCount: number = 0
  private skippedReason: string = ''

  async pick(context: common.UIAbilityContext, paramsJson: string,
    readClipboard: () => Promise<pasteboard.PasteData>): Promise<string> {
    const params = JSON.parse(paramsJson) as MediaPickParams
    this.sweep()
    const room = MAX_HANDLES - this.staged.size
    if (this.picking || room <= 0) {
      return JSON.stringify({ error: 'native_media_handle_cap' })
    }
    this.picking = true
    try {
      if (params.source === 'clipboard') {
        return await this.pickClipboard(await readClipboard())
      }
      if (params.multiple) {
        this.skippedCount = 0
        this.skippedReason = ''
      }
      const limit = params.multiple ? room : 1
      const uris = await this.select(context, params.source, limit)
      if (uris.length > limit) {
        return JSON.stringify({ error: 'native_media_handle_cap' })
      }
      const items: MediaItemJson[] = []
      let skipped = 0
      let reason = ''
      for (const uri of uris) {
        try {
          const bytes = await this.readFile(uri)
          if (bytes === null) {
            skipped += 1
            reason = 'native_media_too_large'
          } else {
            const name = this.nameOf(uri)
            items.push(this.stage(bytes, name, this.mimeOf(name)))
          }
        } catch {
          skipped += 1
          if (!reason) {
            reason = 'unreadable'
          }
        }
      }
      if (items.length === 0 && skipped > 0) {
        return JSON.stringify({ error: reason === 'unreadable' ? 'native_verb_failed' : reason })
      }
      if (params.multiple) {
        this.skippedCount = skipped
        this.skippedReason = reason
      }
      return JSON.stringify({ items: items })
    } finally {
      this.picking = false
    }
  }

  private async select(context: common.UIAbilityContext, source: string, limit: number): Promise<string[]> {
    if (source === 'files') {
      const options = new picker.DocumentSelectOptions()
      options.maxSelectNumber = limit
      return new picker.DocumentViewPicker(context).select(options)
    }
    const options = new photoAccessHelper.PhotoSelectOptions()
    options.MIMEType = photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE
    options.maxSelectNumber = limit
    const result = await new photoAccessHelper.PhotoViewPicker().select(options)
    return result.photoUris
  }

  private async pickClipboard(data: pasteboard.PasteData): Promise<string> {
    if (!data.hasType(pasteboard.MIMETYPE_PIXELMAP)) {
      return JSON.stringify({ items: [] })
    }
    const pixelMap = data.getPrimaryPixelMap()
    const packer = image.createImagePacker()
    try {
      const options: image.PackingOption = { format: 'image/png', quality: 100 }
      const buffer = typeof packer.packToData === 'function'
        ? await packer.packToData(pixelMap, options)
        : await packer.packing(pixelMap, options)
      if (buffer.byteLength > MAX_ITEM_BYTES) {
        return JSON.stringify({ error: 'native_media_too_large' })
      }
      const item = this.stage(new Uint8Array(buffer), 'clipboard.png', 'image/png')
      return JSON.stringify({ items: [item] })
    } finally {
      await packer.release().catch(() => {})
      await pixelMap.release().catch(() => {})
    }
  }

  private async readFile(uri: string): Promise<Uint8Array | null> {
    const file = await fileIo.open(uri, fileIo.OpenMode.READ_ONLY)
    try {
      const size = (await fileIo.stat(file.fd)).size
      if (size > MAX_ITEM_BYTES) {
        return null
      }
      const bytes = new Uint8Array(size)
      let offset = 0
      while (offset < size) {
        const buffer = new ArrayBuffer(Math.min(MAX_READ_BYTES, size - offset))
        const count = await fileIo.read(file.fd, buffer)
        if (count === 0) {
          throw new Error('Unexpected end of file')
        }
        bytes.set(new Uint8Array(buffer, 0, count), offset)
        offset += count
      }
      return bytes
    } finally {
      await fileIo.close(file)
    }
  }

  private stage(bytes: Uint8Array, name: string, mime: string): MediaItemJson {
    const handle = 'm' + (++this.nextHandle).toString() + 't' + Date.now().toString()
    this.staged.set(handle, { bytes: bytes, name: name, touchedAt: Date.now() })
    return { handle: handle, mime: mime, byteLength: bytes.length }
  }

  private sweep(): void {
    const cutoff = Date.now() - HANDLE_TTL_MS
    this.staged.forEach((item: StagedItem, handle: string) => {
      if (item.touchedAt <= cutoff) {
        this.staged.delete(handle)
      }
    })
  }

  async read(paramsJson: string): Promise<string> {
    const params = JSON.parse(paramsJson) as MediaReadParams
    this.sweep()
    const item = this.staged.get(params.handle)
    if (!item) {
      return JSON.stringify({ error: 'native_media_handle_unknown' })
    }
    if (params.offset > item.bytes.length || (item.bytes.length > 0 && params.offset === item.bytes.length)) {
      return JSON.stringify({ error: 'native_media_range' })
    }
    item.touchedAt = Date.now()
    const end = Math.min(params.offset + Math.min(params.length, MAX_READ_BYTES), item.bytes.length)
    const chunk = item.bytes.slice(params.offset, end)
    const base64 = chunk.length === 0 ? '' : new util.Base64Helper().encodeToStringSync(chunk)
    return JSON.stringify({ base64: base64, eof: end === item.bytes.length })
  }

  async release(paramsJson: string): Promise<string> {
    const params = JSON.parse(paramsJson) as MediaReadParams
    this.sweep()
    return JSON.stringify({ released: this.staged.delete(params.handle) })
  }

  async name(paramsJson: string): Promise<string> {
    const params = JSON.parse(paramsJson) as MediaReadParams
    this.sweep()
    const item = this.staged.get(params.handle)
    if (!item) {
      return JSON.stringify({ error: 'native_media_handle_unknown' })
    }
    item.touchedAt = Date.now()
    return JSON.stringify({ name: item.name })
  }

  async skipped(): Promise<string> {
    const reason = this.skippedReason === '' ? null : this.skippedReason
    const count = this.skippedCount
    this.skippedCount = 0
    this.skippedReason = ''
    return JSON.stringify({ count: count, reason: reason })
  }

  private nameOf(uri: string): string {
    const path = uri.split('?')[0].split('#')[0]
    const name = path.substring(path.lastIndexOf('/') + 1)
    try {
      return decodeURIComponent(name) || 'file'
    } catch {
      return name || 'file'
    }
  }

  private mimeOf(name: string): string {
    const dot = name.lastIndexOf('.')
    const extension = dot < 0 ? '' : name.substring(dot).toLowerCase()
    if (extension === '.m4a') {
      return 'audio/mp4'
    }
    if (extension) {
      try {
        const type = uniformTypeDescriptor.getUniformDataTypeByFilenameExtension(extension)
        const descriptor = uniformTypeDescriptor.getTypeDescriptor(type)
        if (descriptor) {
          for (const mime of descriptor.mimeTypes) {
            if (/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(mime)) {
              return mime
            }
          }
        }
      } catch {
        return 'application/octet-stream'
      }
    }
    return 'application/octet-stream'
  }
}
