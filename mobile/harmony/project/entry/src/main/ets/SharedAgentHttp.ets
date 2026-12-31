import { util } from '@kit.ArkTS'
import { rcp } from '@kit.RemoteCommunicationKit'

const MAX_REPLY_BYTES = 2 * 1024 * 1024

interface MessageRequest {
  url: string
  authorization: string
  body?: string
}

export async function requestSharedAgentMessages(json: string): Promise<string> {
  const input = JSON.parse(json) as MessageRequest
  if (!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?\/v1\/shares\/[a-z0-9_-]+\/messages$/i.test(input.url) ||
      !/^Bearer [A-Za-z0-9._~+\/-]+=*$/.test(input.authorization) || (input.body?.length ?? 0) > MAX_REPLY_BYTES) {
    throw new Error('Invalid shared agent request')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  let exceeded = false
  const client = rcp.createSession({ requestConfiguration: {
    transfer: { autoRedirect: false, timeout: { connectMs: 5000, transferMs: 13000 } },
    tracing: { httpEventsHandler: { onDataReceive: (incoming: ArrayBuffer) => {
      size += incoming.byteLength
      if (size > MAX_REPLY_BYTES) {
        exceeded = true
        return 0
      }
      chunks.push(new Uint8Array(incoming))
      return incoming.byteLength
    } } }
  } })
  try {
    const headers: Record<string, string> = { 'Authorization': input.authorization }
    if (input.body !== undefined) {
      headers['Content-Type'] = 'application/json'
    }
    const request = new rcp.Request(input.url, input.body === undefined ? 'GET' : 'POST', headers, input.body)
    const result = await client.fetch(request)
    if (exceeded) {
      throw new Error('Shared agent response too large')
    }
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return JSON.stringify({ status: result.statusCode, body: util.TextDecoder.create().decodeToString(bytes) })
  } finally {
    client.close()
  }
}
