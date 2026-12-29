import { common } from '@kit.AbilityKit'
import { window } from '@kit.ArkUI'
import { webview } from '@kit.ArkWeb'
import { BusinessError, pasteboard } from '@kit.BasicServicesKit'
import { vibrator } from '@kit.SensorServiceKit'
import { scanBarcode, scanCore } from '@kit.ScanKit'
import { LocalResources, PAGE_ORIGIN, SHELL_ORIGIN } from '../LocalResources'
import { DirectSocket } from '../DirectSocket'
import { forgetPairing, readPairing, savePairing } from '../Pairing'

interface Request {
  id: number
  method: string
  value: string
  socket: number
}

interface Insets {
  top: number
  right: number
  bottom: number
  left: number
}

@Entry
@Component
struct Index {
  private controller: webview.WebviewController = new webview.WebviewController()
  private context: common.UIAbilityContext = this.getUIContext().getHostContext() as common.UIAbilityContext
  private resources: LocalResources = new LocalResources(this.context.resourceManager)
  private port?: webview.WebMessagePort
  private socket: DirectSocket = new DirectSocket()
  private canGoBack: boolean = false
  private display?: window.Window
  @StorageProp('appForeground') @Watch('onAppForegroundChange') appForeground: boolean = true

  private onAppForegroundChange(): void {
    if (this.port) {
      this.port.postMessageEvent(JSON.stringify({ app: this.appForeground ? 'foreground' : 'background' }))
    }
  }

  aboutToAppear(): void {
    void window.getLastWindow(this.context).then((main) => {
      this.display = main
      main.on('avoidAreaChange', () => this.publishInsets())
    }).catch(() => {})
  }

  private readInsets(): Insets {
    const main = this.display
    if (!main) {
      return { top: 0, right: 0, bottom: 0, left: 0 }
    }
    const height = main.getWindowProperties().windowRect.height
    const area = (type: window.AvoidAreaType): window.AvoidArea => main.getWindowAvoidArea(type)
    const toVp = (px: number): number => Math.max(0, Math.ceil(this.getUIContext().px2vp(px)))
    const system = area(window.AvoidAreaType.TYPE_SYSTEM)
    const indicator = area(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR)
    const cutout = area(window.AvoidAreaType.TYPE_CUTOUT)
    const topEdge = (avoidArea: window.AvoidArea): number => {
      const rect = avoidArea.topRect
      return rect.top + rect.height
    }
    return {
      top: toVp(Math.max(topEdge(system), topEdge(cutout))),
      bottom: toVp(indicator.bottomRect.height > 0 ? height - indicator.bottomRect.top : 0),
      left: toVp(Math.max(system.leftRect.width, cutout.leftRect.width)),
      right: toVp(Math.max(system.rightRect.width, cutout.rightRect.width))
    }
  }

  private publishInsets(): void {
    if (this.port) {
      this.port.postMessageEvent(JSON.stringify({ insets: this.readInsets() }))
    }
  }

  private async invoke(request: Request, port: webview.WebMessagePort): Promise<string> {
    switch (request.method) {
      case 'connect':
        await this.socket.connect(request.socket, request.value, port)
        break
      case 'text':
      case 'binary':
        await this.socket.send(request.socket, request.value, request.method === 'binary')
        break
      case 'close':
        this.socket.close(request.socket)
        break
      case 'read':
        return readPairing()
      case 'save':
        await savePairing(request.value)
        break
      case 'forget':
        await forgetPairing()
        break
      case 'scan':
        try {
          const result = await scanBarcode.startScanForResult(this.context, {
            scanTypes: [scanCore.ScanType.QR_CODE], enableAlbum: true
          })
          return result.originalValue
        } catch (error) {
          if ((error as BusinessError).code === 1000500002) {
            return ''
          }
          throw new Error('Scanning failed')
        }
      case 'copy':
        await pasteboard.getSystemPasteboard().setData(pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, request.value))
        break
      case 'open':
        if (!/^https?:\/\//i.test(request.value)) {
          throw new Error('Invalid link')
        }
        await this.context.openLink(request.value)
        break
      case 'haptic':
        await vibrator.startVibration({ type: 'time', duration: 15 }, { usage: 'touch' })
        break
      case 'back':
        this.canGoBack = request.value === 'enabled'
        break
      case 'insets':
        return JSON.stringify(this.readInsets())
      default:
        throw new Error('Unsupported request')
    }
    return ''
  }

  private attachShell(): void {
    this.socket.close()
    this.port?.close()
    this.canGoBack = false
    const ports = this.controller.createWebMessagePorts()
    const local = ports[0]
    this.port = local
    local.onMessageEvent(async (data) => {
      if (typeof data !== 'string' || this.port !== local) {
        return
      }
      const request = JSON.parse(data) as Request
      let ok = true
      const value = await this.invoke(request, local).catch(() => {
        ok = false
        return ''
      })
      if (local === this.port) {
        local.postMessageEvent(JSON.stringify({ id: request.id, ok, value }))
      }
    })
    this.controller.postMessage('orca.native', [ports[1]], SHELL_ORIGIN)
  }

  onBackPress(): boolean {
    if (!this.port || !this.canGoBack) {
      return false
    }
    this.port.postMessageEvent('back')
    return true
  }

  aboutToDisappear(): void {
    this.display?.off('avoidAreaChange')
    this.display = undefined
    this.socket.close()
    this.port?.close()
    this.port = undefined
  }

  build() {
    Column() {
      Web({ src: SHELL_ORIGIN + '/', controller: this.controller })
        .width('100%')
        .height('100%')
        .javaScriptAccess(true)
        .domStorageAccess(true)
        .darkMode(WebDarkMode.Auto)
        .fileAccess(false)
        .multiWindowAccess(false)
        .keyboardAvoidMode(WebKeyboardAvoidMode.RESIZE_CONTENT)
        .onLoadIntercept((event) => {
          const origin = event.data.isMainFrame() ? SHELL_ORIGIN : PAGE_ORIGIN
          return event.data.getRequestUrl() !== origin + '/'
        })
        .onInterceptRequest((event) => this.resources.serve(event.request.getRequestUrl()))
        .onPageEnd((event) => {
          if (event.url === SHELL_ORIGIN + '/') {
            this.attachShell()
          }
        })
    }
  }
}
