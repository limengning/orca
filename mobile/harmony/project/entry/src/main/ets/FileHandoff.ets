import { common } from '@kit.AbilityKit'
import { uniformTypeDescriptor } from '@kit.ArkData'
import { util } from '@kit.ArkTS'
import { pasteboard } from '@kit.BasicServicesKit'
import { fileIo, fileUri } from '@kit.CoreFileKit'
import { image } from '@kit.ImageKit'
import { photoAccessHelper } from '@kit.MediaLibraryKit'
import { http } from '@kit.NetworkKit'
import { filePreview } from '@kit.PreviewKit'
import { systemShare } from '@kit.ShareKit'

const MAX_BYTES = 256 * 1024 * 1024
const MAX_CHUNK = 384 * 1024
const MAX_IMAGE_BYTES = 18 * 1024 * 1024
const MAX_IMAGE_PIXELS = 32 * 1024 * 1024
const MAX_OPEN = 4
const CACHE_AGE_MS = 30 * 60 * 1000

interface Stage {
  folder: string
  path: string
  file?: fileIo.File
  size: number
  presenting: boolean
  handedOff: boolean
}

interface Chunk {
  handle: string
  base64: string
  offset: number
}

interface Presentation {
  handle: string
  kind: string
  byteLength?: number
  mime: string
}

interface ImageName {
  handle: string
  extension: string
}

const IMAGE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/bmp': 'bmp', 'image/avif': 'avif',
  'image/heic': 'heic', 'image/heif': 'heif', 'image/tiff': 'tiff'
}

export class FileHandoff {
  private readonly stages: Map<string, Stage> = new Map()
  private readonly root: string
  private readonly context: common.UIAbilityContext
  private readonly isForeground: () => boolean
  private swept: number = 0

  constructor(context: common.UIAbilityContext, isForeground: () => boolean) {
    this.context = context
    this.isForeground = isForeground
    this.root = context.cacheDir + '/orca-handoff'
  }

  private sweep(): void {
    const now = Date.now()
    if (now - this.swept < CACHE_AGE_MS) {
      return
    }
    this.swept = now
    const live = new Set(this.stages.keys())
    for (const name of fileIo.listFileSync(this.root)) {
      if (!live.has(name) && /^[a-f0-9-]{36}$/.test(name)) {
        const folder = this.root + '/' + name
        try {
          if (fileIo.statSync(folder).mtime * 1000 < now - CACHE_AGE_MS) {
            fileIo.rmdirSync(folder)
          }
        } catch {}
      }
    }
  }

  begin(name: string): string {
    if (!name || name === '.' || name === '..' || /[\/\\\u0000-\u001f]/.test(name) ||
        new util.TextEncoder().encodeInto(name).length > 255) {
      throw new Error('Invalid file name')
    }
    if (this.stages.size >= MAX_OPEN) {
      throw new Error('Too many open files')
    }
    if (!fileIo.accessSync(this.root)) {
      fileIo.mkdirSync(this.root, true)
    }
    this.sweep()
    const handle = util.generateRandomUUID()
    const folder = this.root + '/' + handle
    const path = folder + '/' + name
    fileIo.mkdirSync(folder)
    try {
      const file = fileIo.openSync(path, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE)
      this.stages.set(handle, { folder: folder, path: path, file: file, size: 0, presenting: false, handedOff: false })
      return handle
    } catch {
      fileIo.rmdirSync(folder)
      throw new Error('Could not stage file')
    }
  }

  append(json: string): string {
    const chunk = JSON.parse(json) as Chunk
    const stage = this.stages.get(chunk.handle)
    if (!stage?.file || stage.size !== chunk.offset || !chunk.base64 || chunk.base64.length > MAX_CHUNK * 4 / 3) {
      return JSON.stringify({ error: 'native_media_range' })
    }
    const bytes = new util.Base64Helper().decodeSync(chunk.base64)
    if (bytes.length > MAX_CHUNK || stage.size + bytes.length > MAX_BYTES) {
      return JSON.stringify({ error: 'native_media_too_large' })
    }
    this.write(stage, bytes)
    return '{}'
  }

  private write(stage: Stage, bytes: Uint8Array): void {
    const file = stage.file
    if (!file) {
      throw new Error('File has already been closed')
    }
    const count = fileIo.writeSync(file.fd, bytes.buffer as ArrayBuffer, { length: bytes.length })
    if (count !== bytes.length) {
      throw new Error('Incomplete file write')
    }
    stage.size += count
  }

  async fetchImage(url: string): Promise<string> {
    if (!this.isForeground() || !/^https:\/\/[^\s/@]+(?:\/|\?|$)/i.test(url)) {
      throw new Error('Invalid image address')
    }
    const request = http.createHttp()
    try {
      const response = await request.request(url, {
        expectDataType: http.HttpDataType.ARRAY_BUFFER, maxLimit: MAX_IMAGE_BYTES,
        connectTimeout: 10000, readTimeout: 15000, usingCache: false
      })
      const data = response.result
      const headers = response.header as Record<string, string>
      const mime = (headers['content-type'] ?? headers['Content-Type'] ?? '').split(';')[0].trim().toLowerCase()
      const extension = IMAGE_EXTENSIONS[mime]
      if (data instanceof ArrayBuffer && data.byteLength > MAX_IMAGE_BYTES) {
        return JSON.stringify({ error: 'native_media_too_large' })
      }
      if (response.responseCode !== 200 || !extension || !(data instanceof ArrayBuffer) || !data.byteLength || !this.isForeground()) {
        throw new Error('Could not download image')
      }
      const handle = this.begin('image.' + extension)
      try {
        this.write(this.stages.get(handle)!, new Uint8Array(data))
        return JSON.stringify({ handle: handle, mime: mime })
      } catch {
        this.release(handle)
        throw new Error('Could not stage image')
      }
    } finally {
      request.destroy()
    }
  }

  nameImage(json: string): void {
    const request = JSON.parse(json) as ImageName
    const stage = this.stages.get(request.handle)
    if (!stage?.file || !/^[a-z0-9]{1,8}$/.test(request.extension)) {
      throw new Error('Invalid image name')
    }
    const path = stage.folder + '/image.' + request.extension
    if (path !== stage.path) {
      fileIo.renameSync(stage.path, path)
      stage.path = path
    }
  }

  async present(json: string): Promise<string> {
    const request = JSON.parse(json) as Presentation
    const stage = this.stages.get(request.handle)
    if (!stage?.file || !this.isForeground() || (request.byteLength !== undefined && request.byteLength !== stage.size)) {
      return JSON.stringify({ error: 'native_media_range' })
    }
    fileIo.closeSync(stage.file)
    stage.file = undefined
    stage.presenting = true
    try {
      if (request.kind === 'copy-image') {
        await this.copyImage(stage.path, stage.size)
        return '{}'
      }
      const uri = fileUri.getUriFromPath(stage.path)
      const extension = stage.path.slice(stage.path.lastIndexOf('.') + 1).toLowerCase()
      if (request.kind === 'save-video' || request.kind === 'save-image') {
        await this.saveToGallery(uri, stage.path, extension, request.kind === 'save-video')
      } else if (request.kind === 'share') {
        const type = uniformTypeDescriptor.getUniformDataTypeByFilenameExtension('.' + extension)
        const data = new systemShare.SharedData({ utd: type || 'general.file', uri: uri })
        await new systemShare.ShareController(data).show(this.context, {})
        stage.handedOff = true
      } else if (request.kind === 'pdf' || request.kind === 'document') {
        if (!await filePreview.canPreview(this.context, uri)) {
          return JSON.stringify({ error: request.kind === 'pdf' ? 'native_pdf_no_viewer' : 'native_document_no_viewer' })
        }
        if (!this.isForeground() || this.stages.get(request.handle) !== stage) {
          throw new Error('Preview cancelled')
        }
        await filePreview.openPreview(this.context, { uri: uri, mimeType: request.mime })
        stage.handedOff = true
      } else {
        throw new Error('Invalid file presentation')
      }
      return '{}'
    } finally {
      stage.presenting = false
      this.release(request.handle)
    }
  }

  private async saveToGallery(uri: string, path: string, extension: string, video: boolean): Promise<void> {
    const helper = photoAccessHelper.getPhotoAccessHelper(this.context)
    const targets = await helper.showAssetsCreationDialog([uri], [{
      fileNameExtension: extension,
      photoType: video ? photoAccessHelper.PhotoType.VIDEO : photoAccessHelper.PhotoType.IMAGE
    }])
    if (!targets[0]?.startsWith('file://media/')) {
      throw new Error('Gallery save cancelled')
    }
    const target = await fileIo.open(targets[0], fileIo.OpenMode.WRITE_ONLY)
    try {
      await fileIo.copyFile(path, target.fd)
    } finally {
      await fileIo.close(target)
    }
  }

  private async copyImage(path: string, size: number): Promise<void> {
    if (size > MAX_IMAGE_BYTES) {
      throw new Error('Image is too large')
    }
    const file = await fileIo.open(path, fileIo.OpenMode.READ_ONLY)
    try {
      const source = image.createImageSource(file.fd)
      try {
        const info = await source.getImageInfo()
        if (info.size.width * info.size.height > MAX_IMAGE_PIXELS || !this.isForeground()) {
          throw new Error('Could not copy image')
        }
        const map = await source.createPixelMap()
        try {
          if (!this.isForeground()) {
            throw new Error('Copy cancelled')
          }
          await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_PIXELMAP, map))
        } finally {
          await map.release()
        }
      } finally {
        await source.release()
      }
    } finally {
      await fileIo.close(file)
    }
  }

  release(handle: string): void {
    const stage = this.stages.get(handle)
    if (!stage || stage.presenting) {
      return
    }
    this.stages.delete(handle)
    try {
      if (stage.file) {
        fileIo.closeSync(stage.file)
      }
    } finally {
      if (!stage.handedOff) {
        try {
          fileIo.rmdirSync(stage.folder)
        } catch {}
      }
    }
  }

  reset(): void {
    this.stages.forEach((_stage: Stage, handle: string) => this.release(handle))
  }
}
