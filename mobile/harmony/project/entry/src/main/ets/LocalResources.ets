import { resourceManager } from '@kit.LocalizationKit'
import { util } from '@kit.ArkTS'

export const SHELL_ORIGIN = 'https://shell.orca.invalid'
export const PAGE_ORIGIN = 'https://page.orca.invalid'

const COMMON = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; form-action 'none'; "
const SHELL_POLICY = COMMON + "img-src 'self'; frame-ancestors 'none'; base-uri 'none'; " +
  "frame-src " + PAGE_ORIGIN
const PAGE_POLICY = COMMON + "connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; " +
  "base-uri about:; media-src blob:; frame-ancestors " + SHELL_ORIGIN

export class LocalResources {
  private manager: resourceManager.ResourceManager
  private types: Record<string, string>

  constructor(manager: resourceManager.ResourceManager) {
    this.manager = manager
    const bytes = manager.getRawFileContentSync('resources.json')
    this.types = JSON.parse(util.TextDecoder.create().decodeToString(bytes)) as Record<string, string>
  }

  serve(url: string): WebResourceResponse {
    const response = new WebResourceResponse()
    const shell = url.startsWith(SHELL_ORIGIN + '/')
    const origin = shell ? SHELL_ORIGIN : PAGE_ORIGIN
    const relative = url.slice(origin.length + 1) || 'index.html'
    const path = (shell ? 'shell/' : 'page/') + relative
    const mime = this.types[path]
    if (!url.startsWith(origin + '/') || !mime) {
      response.setResponseCode(403)
      response.setReasonMessage('Forbidden')
      response.setResponseData('')
      return response
    }
    response.setResponseCode(200)
    response.setReasonMessage('OK')
    response.setResponseMimeType(mime)
    response.setResponseEncoding('utf-8')
    response.setResponseHeader([
      { headerKey: 'Content-Security-Policy', headerValue: shell ? SHELL_POLICY : PAGE_POLICY },
      { headerKey: 'Cache-Control', headerValue: 'no-store' },
      { headerKey: 'X-Content-Type-Options', headerValue: 'nosniff' }
    ])
    response.setResponseData(this.manager.getRawFileContentSync(path).buffer as ArrayBuffer)
    return response
  }
}
