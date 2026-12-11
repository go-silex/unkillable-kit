const noticeKey = 'kit.impersonation.notice'
const channel =
  typeof BroadcastChannel === 'undefined' ? undefined : new BroadcastChannel('kit.impersonation')

export function listenForPrincipalNotice(receive: () => void): void {
  if (channel) {
    channel.onmessage = receive
    return
  }
  window.addEventListener('storage', ({ key }) => {
    if (key === noticeKey) receive()
  })
}

export function notifyPrincipalChange(): void {
  channel?.postMessage('changed')
  try {
    localStorage.setItem(noticeKey, `${Date.now()}-${Math.random()}`)
  } catch {
    // BroadcastChannel and focus refresh remain available when storage is disabled.
  }
}
