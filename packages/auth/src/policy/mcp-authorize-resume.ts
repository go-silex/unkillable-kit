/**
 * Loopback http(s) MCP `/authorize` resume.
 * WHATWG hostname of `http://[::1]` is `[::1]`, never `::1`.
 */
export function parseMcpAuthorizeResumeUrl(raw: string): URL | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.username || url.password) return null
  const host = url.hostname.toLowerCase()
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '[::1]') return null
  if (url.pathname !== '/authorize') return null
  return url
}
