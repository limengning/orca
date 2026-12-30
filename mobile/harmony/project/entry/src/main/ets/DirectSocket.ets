import { webSocket } from '@kit.NetworkKit'
import { webview } from '@kit.ArkWeb'
import { util } from '@kit.ArkTS'

const base64 = new util.Base64Helper()

// A dial that never settles would park the page's reconnect ladder forever.
const CONNECT_TIMEOUT_MS = 15000

interface SocketSlot {
  socket: webSocket.WebSocket
  timer: number
}

// The page runs several sockets at once (direct reconnect ladder races the relay fallback),
// so every dial keeps its own slot and events route strictly by id.
export class DirectSocket {
  private readonly sockets: Map<number, SocketSlot> = new Map()

  async connect(id: number, endpoint: string, port: webview.WebMessagePort,
    headers?: Record<string, string>): Promise<void> {
    if (!/^wss?:\/\//i.test(endpoint) || (headers && !/^wss:\/\/[^/]+\/v1\/connect\//i.test(endpoint))) {
      throw new Error('Invalid WebSocket endpoint')
    }
    this.close(id)
    const socket = webSocket.createWebSocket()
    const owned = (): boolean => this.sockets.get(id)?.socket === socket
    const post = (type: string, value: string, reason?: string): void => {
      if (owned()) {
        port.postMessageEvent(JSON.stringify({ socket: id, type, value, reason }))
      }
    }
    const fail = (): void => {
      if (owned()) {
        post('close', '1006')
        this.close(id)
      }
    }
    const timer = setTimeout(fail, CONNECT_TIMEOUT_MS)
    this.sockets.set(id, { socket, timer })
    socket.on('open', () => {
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
      clearTimeout(timer)
      post('close', String(result.code), result.reason)
      if (owned()) {
        this.sockets.delete(id)
      }
    })
    socket.on('error', fail)
    try {
      const options: webSocket.WebSocketRequestOptions = { header: headers }
      if (!await socket.connect(endpoint, options)) {
        fail()
      }
    } catch {
      fail()
    }
  }

  async send(id: number, value: string, binary: boolean): Promise<void> {
    const socket = this.sockets.get(id)?.socket
    if (!socket) {
      throw new Error('Connection closed')
    }
    const data = binary ? base64.decodeSync(value).buffer as ArrayBuffer : value
    if (!await socket.send(data)) {
      throw new Error('WebSocket write failed')
    }
  }

  close(id?: number): void {
    if (id === undefined) {
      for (const slot of this.sockets.values()) {
        clearTimeout(slot.timer)
        slot.socket.close().catch(() => false)
      }
      this.sockets.clear()
      return
    }
    const slot = this.sockets.get(id)
    if (slot) {
      this.sockets.delete(id)
      clearTimeout(slot.timer)
      slot.socket.close().catch(() => false)
    }
  }
}
