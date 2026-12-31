export function fetchSharedAgentMessage(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, redirect: 'error' })
}
