// Only the shell holds the ArkWeb message port and the authenticated socket.
const shellOrigin = 'https://shell.orca.invalid'
window.orcaBridge = {
  postMessage(json) {
    window.parent.postMessage(json, shellOrigin)
  },
  onmessage: null
}
window.addEventListener('message', (event) => {
  if (
    event.source === window.parent &&
    event.origin === shellOrigin &&
    typeof event.data === 'string'
  ) {
    window.orcaBridge.onmessage?.({ data: event.data })
  }
})
