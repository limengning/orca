import { z } from 'zod'
import { attachmentBase64Ranges } from '../../../src/shared/agent-session/agent-session-attachment-paged-read'
import { getRuntimePathBasename } from '../../../src/shared/file-access/cross-platform-path'
import { CLIPBOARD_IMAGE_MAX_SOURCE_BYTES } from '../../../src/shared/clipboard/clipboard-image'
import {
  createMobileChatAttachmentReader,
  TEXT_ATTACHMENT_HOST_UPDATE_ERROR
} from '../../src/files/attachments/mobile-chat-attachment-read'
import { mobileFileMediaMime } from '../../src/files/media/mobile-file-media'
import {
  downloadMobileFileMedia,
  MOBILE_MEDIA_MAX_BYTES,
  MobileMediaHostOutdatedError,
  MobileMediaTooLargeError
} from '../../src/files/media/mobile-file-media-download'
import {
  type BridgeHostFileVerb,
  documentViewParamsSchema,
  fileShareParamsSchema,
  pdfViewParamsSchema
} from '../../src/mobile-web-shell/bridge/native-capabilities/bridge-native-verbs'
import { imageParamsSchema } from '../../src/mobile-web-shell/bridge/native-capabilities/bridge-image-verbs'
import { videoSaveParamsSchema } from '../../src/mobile-web-shell/bridge/native-capabilities/bridge-video-save-verb'
import { BridgeNativeVerbRefusedError } from '../../src/mobile-web-shell/host-bridge/bridge-host-errors'
import { mobileFileExtensionForMime } from '../../src/platform/media-picking/mobile-picked-file-name'
import {
  decodeCanonicalBase64Bytes,
  encodeBase64Bytes
} from '../../src/transport/encryption/base64-byte-codec'
import type { RpcClient } from '../../src/transport/rpc/rpc-client-contract'
import { scopeRpcClientToExecutionHost } from '../../src/worktree/execution-hosts/execution-host-scoped-rpc-client'
import { native, shellVerb } from './native'

const FILE_VERBS = {
  'native.pdf.view': { schema: pdfViewParamsSchema, kind: 'pdf' },
  'native.document.view': { schema: documentViewParamsSchema, kind: 'document' },
  'native.file.share': { schema: fileShareParamsSchema, kind: 'share' },
  'native.video.save': { schema: videoSaveParamsSchema, kind: 'save-video' }
} as const

const release = (handle: string) => native('file.release', handle).catch(() => '')

export function createFileHandoff(client: RpcClient, isVisible: () => boolean) {
  let active: { verb: BridgeHostFileVerb; abort: AbortController } | undefined
  let imageStage: { handle: string; size: number } | undefined
  let imageBusy = false
  let generation = 0

  function assertVisible(epoch: number): void {
    if (epoch !== generation || !isVisible()) {
      throw new Error('The file page is no longer shown')
    }
  }

  async function serve(verb: BridgeHostFileVerb, raw: unknown): Promise<unknown> {
    const { schema, kind } = FILE_VERBS[verb]
    const params = schema.parse(raw)
    if (params.action === 'cancel') {
      if (active?.verb === verb) {
        active.abort.abort()
      }
      return {}
    }
    const epoch = generation
    assertVisible(epoch)
    const path = 'attachmentPath' in params ? params.attachmentPath : params.relativePath
    const name = getRuntimePathBasename(path)
    const mime = mobileFileMediaMime(name) ?? 'application/octet-stream'
    active?.abort.abort()
    const abort = new AbortController()
    active = { verb, abort }
    let handle = ''
    try {
      handle = await native('file.begin', name)
      const scoped = params.executionHost
        ? scopeRpcClientToExecutionHost(client, params.executionHost)
        : client
      let offset = 0
      async function append(base64: string, length: number): Promise<void> {
        if (abort.signal.aborted) {
          throw new Error('File handoff cancelled')
        }
        await shellVerb('file.append', { handle, offset, base64 })
        offset += length
      }
      if ('attachmentPath' in params) {
        const read = createMobileChatAttachmentReader(scoped)
        for await (const range of attachmentBase64Ranges(
          (request) => read(request, abort.signal),
          params.attachmentPath,
          MOBILE_MEDIA_MAX_BYTES
        )) {
          const bytes = decodeCanonicalBase64Bytes(range.base64)
          if (!bytes) {
            throw new Error('Invalid attachment chunk')
          }
          await append(range.base64, bytes.length)
        }
      } else {
        await downloadMobileFileMedia(
          scoped,
          { worktreeId: params.worktreeId, relativePath: params.relativePath },
          {
            append: (bytes) => append(encodeBase64Bytes(bytes), bytes.length),
            finish: () => handle,
            dispose: () => {}
          },
          abort.signal,
          () => {},
          { allowEmpty: kind === 'share' }
        )
      }
      assertVisible(epoch)
      if (abort.signal.aborted) {
        throw new Error('File handoff cancelled')
      }
      return await shellVerb('file.present', { handle, kind, mime, byteLength: offset })
    } catch (error) {
      if (error instanceof MobileMediaTooLargeError) {
        throw new BridgeNativeVerbRefusedError('native_media_too_large', error.message)
      }
      if (
        error instanceof MobileMediaHostOutdatedError ||
        (error instanceof Error && error.message === TEXT_ATTACHMENT_HOST_UPDATE_ERROR)
      ) {
        throw new BridgeNativeVerbRefusedError(
          kind === 'pdf' ? 'native_pdf_host_outdated' : 'native_file_host_outdated',
          error.message
        )
      }
      throw error
    } finally {
      if (active?.abort === abort) {
        active = undefined
      }
      if (handle) {
        await release(handle)
      }
    }
  }

  async function serveImage(raw: unknown): Promise<unknown> {
    const params = imageParamsSchema.parse(raw)
    if (imageBusy) {
      throw new Error('An image action is in progress')
    }
    const epoch = generation
    assertVisible(epoch)
    imageBusy = true
    let handle = ''
    try {
      if (params.action === 'stage') {
        const bytes = decodeCanonicalBase64Bytes(params.base64)
        if (!bytes || params.offset + bytes.length > CLIPBOARD_IMAGE_MAX_SOURCE_BYTES) {
          throw new BridgeNativeVerbRefusedError('native_media_too_large', 'Invalid image size')
        }
        if (params.offset === 0) {
          if (imageStage) {
            await release(imageStage.handle)
          }
          imageStage = undefined
          handle = await native('file.begin', 'image.bin')
          assertVisible(epoch)
          imageStage = { handle, size: 0 }
        }
        const stage = imageStage
        if (!stage || stage.size !== params.offset) {
          throw new BridgeNativeVerbRefusedError('native_media_range', 'Invalid image offset')
        }
        await shellVerb('file.append', {
          handle: stage.handle,
          offset: params.offset,
          base64: params.base64
        })
        assertVisible(epoch)
        stage.size += bytes.length
        handle = ''
        return {}
      }
      let mime: string
      if (params.source.kind === 'staged') {
        const stage = imageStage
        imageStage = undefined
        handle = stage?.handle ?? ''
        if (!stage || stage.size !== params.source.byteLength) {
          throw new BridgeNativeVerbRefusedError(
            'native_media_range',
            'Image staging was incomplete'
          )
        }
        mime = params.source.mime
        const extension = mobileFileExtensionForMime(mime)
        await native('file.nameImage', JSON.stringify({ handle, extension }))
      } else {
        const result = z
          .object({ handle: z.string().min(1), mime: z.string().min(1) })
          .parse(await shellVerb('file.fetchImage', params.source.url))
        handle = result.handle
        mime = result.mime
      }
      assertVisible(epoch)
      const kind = params.operation === 'share' ? 'share' : `${params.operation}-image`
      return await shellVerb('file.present', { handle, kind, mime })
    } finally {
      if (handle) {
        await release(handle)
      }
      imageBusy = false
    }
  }

  return {
    serve,
    serveImage,
    dispose() {
      generation += 1
      active?.abort.abort()
      if (imageStage) {
        void release(imageStage.handle)
        imageStage = undefined
      }
    }
  }
}
