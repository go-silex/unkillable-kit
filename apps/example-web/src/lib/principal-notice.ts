const noticeKey = 'kit.impersonation.notice'
// Echo of a channel post, so a receiver without a channel still refreshes. Not an identity.
const channelShadow = 'channel:'
const channel =
  typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('kit.impersonation')

let onStorage: ((event: StorageEvent) => void) | undefined

export function listenForPrincipalNotice(receive: () => void): void {
  if (channel) channel.onmessage = () => receive()
  if (onStorage) window.removeEventListener('storage', onStorage)
  onStorage = (event) => {
    if (event.key !== noticeKey || (channel && event.newValue?.startsWith(channelShadow))) return
    receive()
  }
  window.addEventListener('storage', onStorage)
}

export function notifyPrincipalChange(): void {
  channel?.postMessage('changed')
  try {
    localStorage.setItem(noticeKey, `${channel ? channelShadow : ''}${Date.now()}-${Math.random()}`)
  } catch {
    // BroadcastChannel and focus refresh remain available when storage is disabled.
  }
}
