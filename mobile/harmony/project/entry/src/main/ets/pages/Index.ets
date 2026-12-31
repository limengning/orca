import { common } from '@kit.AbilityKit'
import { window } from '@kit.ArkUI'
import { webview } from '@kit.ArkWeb'
import { BusinessError, pasteboard } from '@kit.BasicServicesKit'
import { connection } from '@kit.NetworkKit'
import { notificationManager } from '@kit.NotificationKit'
import { pushService } from '@kit.PushKit'
import { vibrator } from '@kit.SensorServiceKit'
import { scanBarcode, scanCore } from '@kit.ScanKit'
import { LocalResources, PAGE_ORIGIN, SHELL_ORIGIN } from '../LocalResources'
import { DirectSocket } from '../DirectSocket'
import { forgetLegacyPairing, forgetPairing, listPairings, readLegacyPairing, readPairing, savePairing } from '../Pairing'
import { MediaStaging } from '../MediaStaging'
import { AudioCapture } from '../AudioCapture'
import { DeviceState } from '../DeviceState'
import { FileHandoff } from '../FileHandoff'
import { requestSharedAgentMessages } from '../SharedAgentHttp'

interface Request {
  id: number
  method: string
  value: string
  socket: number
  headers?: Record<string, string>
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
  private media: MediaStaging = new MediaStaging()
  private audioCapture: AudioCapture = new AudioCapture()
  private deviceState: DeviceState = new DeviceState(this.context)
  private files: FileHandoff = new FileHandoff(this.context, () => this.appForeground)
  @State private pasteVisible: boolean = false
  private finishPaste?: (granted: boolean) => void
  private canGoBack: boolean = false
  private display?: window.Window
  private networkMonitor?: connection.NetConnection
  private networkRegistered: boolean = false
  private publishedNetwork: string = ''
  @StorageProp('appForeground') @Watch('onAppForegroundChange') appForeground: boolean = true
  @StorageProp('orcaPushTap') @Watch('onPushTapChanged') pushTap: string = ''

  private onPushTapChanged(): void {
    if (this.pushTap && this.port) {
      this.port.postMessageEvent('push-tap')
    }
  }

  private onAppForegroundChange(): void {
    if (this.appForeground) {
      this.publishNetwork()
    }
    if (this.port) {
      this.port.postMessageEvent(JSON.stringify({ app: this.appForeground ? 'foreground' : 'background' }))
    }
  }

  aboutToAppear(): void {
    this.watchNetwork()
    void window.getLastWindow(this.context).then((main) => {
      this.display = main
      main.on('avoidAreaChange', () => this.publishInsets())
    }).catch(() => {})
  }

  private watchNetwork(): void {
    try {
      const monitor = connection.createNetConnection()
      this.networkMonitor = monitor
      monitor.on('netAvailable', () => this.publishNetwork())
      monitor.on('netLost', () => this.publishNetwork())
      monitor.on('netCapabilitiesChange', () => this.publishNetwork())
      monitor.register((error) => {
        if (this.networkMonitor !== monitor) {
          if (!error) {
            monitor.unregister(() => {})
          }
        } else if (error) {
          this.networkMonitor = undefined
        } else {
          this.networkRegistered = true
          this.publishNetwork()
        }
      })
    } catch {
      this.networkMonitor = undefined
    }
  }

  private publishNetwork(): void {
    if (!this.port || !this.networkRegistered) {
      return
    }
    try {
      const current = connection.getDefaultNetSync()
      let network = 'offline'
      if (current.netId > 0) {
        const bearers = connection.getNetCapabilitiesSync(current).bearerTypes
        network = bearers.includes(connection.NetBearType.BEARER_WIFI) ? 'wifi' :
          bearers.length === 1 && bearers.includes(connection.NetBearType.BEARER_CELLULAR) ? 'cellular' : 'other'
      }
      const key = current.netId + ':' + network
      if (key !== this.publishedNetwork) {
        this.port.postMessageEvent(JSON.stringify({ network }))
        this.publishedNetwork = key
      }
    } catch {}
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
        await this.socket.connect(request.socket, request.value, port, request.headers)
        break
      case 'text':
      case 'binary':
        await this.socket.send(request.socket, request.value, request.method === 'binary')
        break
      case 'close':
        this.socket.close(request.socket)
        break
      case 'pairing.list':
        return listPairings()
      case 'pairing.read':
        return readPairing(request.value)
      case 'pairing.save':
        await savePairing(request.value)
        break
      case 'pairing.forget':
        await forgetPairing(request.value)
        break
      case 'pairing.legacy':
        return readLegacyPairing()
      case 'pairing.legacy.remove':
        await forgetLegacyPairing()
        break
      case 'store.rows':
        return this.deviceState.rows(request.value)
      case 'store.wipe':
        return this.deviceState.wipe(request.value, request.socket === 1 ? 'cache' : '')
      case 'store.private':
        return this.deviceState.privateItem(request.value)
      case 'shared.http':
        return requestSharedAgentMessages(request.value)
      case 'push.tap': {
        const tap = this.pushTap
        AppStorage.setOrCreate('orcaPushTap', '')
        return tap
      }
      case 'push.token':
        if (!this.appForeground) {
          throw new Error('Push token requires the foreground')
        }
        if (request.value === 'enable' && !await notificationManager.isNotificationEnabled()) {
          await notificationManager.requestEnableNotification(this.context)
        }
        return await notificationManager.isNotificationEnabled() ? pushService.getToken() : ''
      case 'file.begin':
        return this.files.begin(request.value)
      case 'file.append':
        return this.files.append(request.value)
      case 'file.release':
        this.files.release(request.value)
        break
      case 'file.present':
        return this.files.present(request.value)
      case 'file.fetchImage':
        return this.files.fetchImage(JSON.parse(request.value) as string)
      case 'file.nameImage':
        this.files.nameImage(request.value)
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
      case 'media.pick':
        return this.media.pick(this.context, request.value, () => this.readClipboard())
      case 'media.read':
        return this.media.read(request.value)
      case 'media.release':
        return this.media.release(request.value)
      case 'media.name':
        return this.media.name(request.value)
      case 'media.skipped':
        return this.media.skipped()
      case 'audio.start':
        return this.audioCapture.start(this.context, this.display, request.value)
      case 'audio.read':
        return this.audioCapture.read(request.value)
      case 'audio.stop':
        return this.audioCapture.stop()
      case 'clipboard.read':
        const data = await this.readClipboard()
        return JSON.stringify({ value: data.getPrimaryText() ?? '' })
      case 'session.reset':
        this.resetSession()
        break
      default:
        throw new Error('Unsupported request')
    }
    return ''
  }

  private async readClipboard(): Promise<pasteboard.PasteData> {
    const board = pasteboard.getSystemPasteboard()
    try {
      return await board.getData()
    } catch (error) {
      if ((error as BusinessError).code !== 201 || this.finishPaste || !this.appForeground) {
        throw new Error('Clipboard unavailable')
      }
    }
    const granted = await new Promise<boolean>((resolve) => {
      this.finishPaste = resolve
      this.pasteVisible = true
    })
    if (!granted) {
      throw new Error('Paste cancelled')
    }
    return board.getData()
  }

  private dismissPaste(granted: boolean): void {
    this.pasteVisible = false
    this.finishPaste?.(granted)
    this.finishPaste = undefined
  }

  @Builder
  pasteControl() {
    Column() {
      PasteButton().onClick((_event: ClickEvent, result: PasteButtonOnClickResult) => {
        this.dismissPaste(result === PasteButtonOnClickResult.SUCCESS)
      })
    }.width('100%')
  }

  private resetSession(): void {
    this.dismissPaste(false)
    this.files.reset()
    this.audioCapture.dispose()
    this.media = new MediaStaging()
  }

  private attachShell(): void {
    this.resetSession()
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
    this.publishedNetwork = ''
    this.publishNetwork()
  }

  onBackPress(): boolean {
    if (this.pasteVisible) {
      this.dismissPaste(false)
      return true
    }
    if (!this.port || !this.canGoBack) {
      return false
    }
    this.port.postMessageEvent('back')
    return true
  }

  aboutToDisappear(): void {
    if (this.networkRegistered) {
      this.networkMonitor?.unregister(() => {})
      this.networkRegistered = false
    }
    this.networkMonitor = undefined
    this.display?.off('avoidAreaChange')
    this.display = undefined
    this.resetSession()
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
        .bindSheet(this.pasteVisible, this.pasteControl, {
          height: SheetSize.FIT_CONTENT,
          onDisappear: () => this.dismissPaste(false)
        })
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
