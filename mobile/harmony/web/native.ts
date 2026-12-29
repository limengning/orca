type Method =
  | 'read'
  | 'save'
  | 'forget'
  | 'scan'
  | 'open'
  | 'copy'
  | 'haptic'
  | 'back'
  | 'connect'
  | 'text'
  | 'binary'
  | 'close'

export type SocketEvent = {
  socket: number
  type: 'open' | 'close' | 'text' | 'binary'
  value: string
}
export const sockets = new Map<number, (event: SocketEvent) => void>()

const port = new Promise<MessagePort>((resolve, reject) => {
  const timeout = setTimeout(() => reject(new Error('ArkWeb did not attach')), 15000)
  function attach(event: MessageEvent): void {
    if (event.data !== 'orca.native' || event.ports.length !== 1) {
      return
    }
    window.removeEventListener('message', attach)
    clearTimeout(timeout)
    const channel = event.ports[0]!
    channel.onmessage = ({ data }) => {
      if (data === 'back') {
        window.dispatchEvent(new Event('orca-back'))
        return
      }
      const message = JSON.parse(data)
      if (message.socket !== undefined) {
        sockets.get(message.socket)?.(message)
        return
      }
      const { id, ok, value } = message
      pending.get(id)?.(ok, value)
      pending.delete(id)
    }
    resolve(channel)
  }
  window.addEventListener('message', attach)
})

let nextId = 0
const pending = new Map<number, (ok: boolean, value: string) => void>()

export async function native(method: Method, value = '', socket = 0): Promise<string> {
  const channel = await port
  const id = ++nextId
  return new Promise((resolve, reject) => {
    pending.set(id, (ok, result) => {
      if (ok) {
        resolve(result)
      } else {
        reject(new Error(method))
      }
    })
    channel.postMessage(JSON.stringify({ id, method, value, socket }))
  })
}
