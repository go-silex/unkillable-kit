/** Connect-src extras from the API base used by `apiFetch` (`VITE_API_URL`). Empty = same-origin proxy. */
export function spaConnectSrc(apiBase: string | undefined): string[] {
  const connect = ["'self'"]
  const raw = apiBase?.trim()
  if (!raw) return connect
  try {
    connect.push(new URL(raw).origin)
  } catch {
    /* invalid VITE_API_URL — leave same-origin only */
  }
  return connect
}

/** CSP for both delivery mechanisms. Keep blanket ws: and wss: out of the production policy. */
export function buildSpaCsp(apiBase: string | undefined) {
  const sources = spaConnectSrc(apiBase).join(' ')
  const meta = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `img-src ${sources} data:`,
    `media-src ${sources}`,
    "font-src 'self'",
    `connect-src ${sources}`,
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
  ].join('; ')
  // Browsers reject frame-ancestors in a meta element; enforce it in the HTTP response.
  return { meta, header: `${meta}; frame-ancestors 'none'` }
}
