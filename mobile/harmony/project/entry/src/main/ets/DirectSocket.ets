import { webSocket } from '@kit.NetworkKit'
import { webview } from '@kit.ArkWeb'
import { util } from '@kit.ArkTS'

const base64 = new util.Base64Helper()

// A dial that never settles would park the page's reconnect ladder forever.
const CONNECT_TIMEOUT_MS = 15000

// The phone holds one direct connection. A late close or write belongs to its original dial.
export class DirectSocket {
  private active?: webSocket.WebSocket
  private id: number = 0

  async connect(id: number, endpoint: string, port: webview.WebMessagePort): Promise<void> {
    if (!/^wss?:\/\//i.test(endpoint)) {
      throw new Error('Invalid WebSocket endpoint')
    }
    this.close()
    const socket = webSocket.createWebSocket()
    this.active = socket
    this.id = id
    const post = (type: string, value: string): void => {
      if (this.active === socket) {
        port.postMessageEvent(JSON.stringify({ socket: id, type, value }))
      }
    }
    let opened = false
    let timedOut = false
    const timer = setTimeout(() => {
      if (!opened) {
        timedOut = true
        post('close', '1006')
        this.close(id)
      }
    }, CONNECT_TIMEOUT_MS)
    socket.on('open', () => {
      if (timedOut) {
        return
      }
      opened = true
      clearTimeout(timer)
      post('open', '')
    })
    socket.on('message', (_, data) => {
      if (typeof data === 'string') {
        post('text', data)
      } else {
        post('binary', base64.encodeToStringSync(new Uint8Array(data)))
      }
    })
    socket.on('close', (_, result) => {
      post('close', String(result.code))
      if (this.active === socket) {
        this.active = undefined
      }
    })
    socket.on('error', () => {
      post('close', '1006')
      this.close(id)
    })
    if (!await socket.connect(endpoint)) {
      throw new Error('Could not start WebSocket')
    }
    if (timedOut) {
      throw new Error('WebSocket connect timed out')
    }
  }

  async send(id: number, value: string, binary: boolean): Promise<void> {
    const socket = this.active
    if (!socket || this.id !== id) {
      throw new Error('Connection closed')
    }
    const data = binary ? base64.decodeSync(value).buffer as ArrayBuffer : value
    if (!await socket.send(data)) {
      throw new Error('WebSocket write failed')
    }
  }

  close(id: number = this.id): void {
    if (id === this.id && this.active) {
      const socket = this.active
      this.active = undefined
      socket.close().catch(() => false)
    }
  }
}
