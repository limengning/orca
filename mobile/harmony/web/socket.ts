import { encodeBase64Bytes } from '../../src/transport/encryption/base64-byte-codec'
import { native, sockets, type SocketEvent } from './native'

let nextSocket = 0

// Injected only into the local shell. The mobile RPC client owns framing, timeouts and retries.
export class WebSocket {
  static readonly OPEN = 1
  static readonly orcaSupportsRequestHeaders = true
  readonly OPEN = WebSocket.OPEN
  readyState = 0
  bufferedAmount = 0
  onopen?: () => void
  onmessage?: (event: { data: string | { base64: string } }) => void
  onclose?: (event: { code: number; reason: string; wasClean: boolean }) => void
  private readonly id = ++nextSocket
  private writes = Promise.resolve()

  constructor(
    endpoint: string,
    _protocols?: string | string[],
    options?: { headers?: Record<string, string> }
  ) {
    sockets.set(this.id, (event) => this.receive(event))
    void native('connect', endpoint, this.id, options?.headers).catch(() => this.close(1006))
  }

  private receive(event: SocketEvent): void {
    switch (event.type) {
      case 'open':
        this.readyState = this.OPEN
        this.onopen?.()
        break
      case 'text':
        this.onmessage?.({ data: event.value })
        break
      case 'binary':
        this.onmessage?.({ data: { base64: event.value } })
        break
      case 'close':
        this.finish(Number(event.value), event.reason)
    }
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (this.readyState !== this.OPEN) {
      throw new Error('Connection closed')
    }
    const bytes = typeof data === 'string' ? data.length : data.byteLength
    this.bufferedAmount += bytes
    this.writes = this.writes
      .then(async () => {
        if (this.readyState !== this.OPEN) {
          return
        }
        if (typeof data === 'string') {
          await native('text', data, this.id)
        } else {
          const frame = data instanceof Uint8Array ? data : new Uint8Array(data)
          await native('binary', encodeBase64Bytes(frame), this.id)
        }
        this.bufferedAmount -= bytes
      })
      .catch(() => this.close(1006))
  }

  close(code = 1000): void {
    if (sockets.has(this.id)) {
      void native('close', '', this.id).catch(() => {})
      this.finish(code)
    }
  }

  private finish(code: number, reason = ''): void {
    sockets.delete(this.id)
    this.readyState = 3
    queueMicrotask(() => this.onclose?.({ code, reason, wasClean: code === 1000 }))
  }
}
