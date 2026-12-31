import { z } from 'zod'
import { shellVerb } from './native'

const ResponseSchema = z.object({ status: z.number().int().min(200).max(599), body: z.string() })

export async function fetchSharedAgentMessage(url: string, init: RequestInit): Promise<Response> {
  init.signal?.throwIfAborted()
  const headers = new Headers(init.headers)
  const response = ResponseSchema.parse(
    await shellVerb('shared.http', {
      url,
      authorization: headers.get('authorization'),
      body: typeof init.body === 'string' ? init.body : undefined
    })
  )
  init.signal?.throwIfAborted()
  return new Response([204, 205, 304].includes(response.status) ? null : response.body, {
    status: response.status
  })
}
