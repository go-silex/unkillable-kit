import { describe, expect, it } from 'vitest'
import { parseMcpAuthorizeResumeUrl } from './mcp-authorize-resume'

describe('parseMcpAuthorizeResumeUrl', () => {
  it('parses a valid resume and refuses an invalid one without static URL.parse', () => {
    const parse = URL.parse
    Reflect.deleteProperty(URL, 'parse')
    try {
      expect(typeof URL.parse).toBe('undefined')
      const resume = parseMcpAuthorizeResumeUrl('http://[::1]:8788/authorize?client_id=c1&state=s1')
      expect(resume?.href).toBe('http://[::1]:8788/authorize?client_id=c1&state=s1')
      expect(parseMcpAuthorizeResumeUrl('http://::1/authorize')).toBeNull()
    } finally {
      URL.parse = parse
    }
    expect(typeof URL.parse).toBe('function')
  })

  it('accepts bracketed IPv6 loopback and keeps protocol, origin, port and query', () => {
    const resume = parseMcpAuthorizeResumeUrl('http://[::1]:8788/authorize?client_id=c1&state=s1')
    expect(resume?.protocol).toBe('http:')
    expect(resume?.origin).toBe('http://[::1]:8788')
    expect(resume?.hostname).toBe('[::1]')
    expect(resume?.port).toBe('8788')
    expect(resume?.pathname).toBe('/authorize')
    expect(resume?.href).toBe('http://[::1]:8788/authorize?client_id=c1&state=s1')

    const https = parseMcpAuthorizeResumeUrl('https://[::1]/authorize')
    expect(https?.protocol).toBe('https:')
    expect(https?.origin).toBe('https://[::1]')
    expect(https?.port).toBe('')
    expect(https?.href).toBe('https://[::1]/authorize')
  })

  it('accepts the other strict loopback hosts', () => {
    expect(parseMcpAuthorizeResumeUrl('http://127.0.0.1:8788/authorize')?.pathname).toBe(
      '/authorize',
    )
    expect(parseMcpAuthorizeResumeUrl('http://localhost:8788/authorize')?.hostname).toBe(
      'localhost',
    )
  })

  it('refuses credentials, other paths, remote hosts, and wider loopback ranges', () => {
    for (const raw of [
      'http://user:pass@[::1]:8788/authorize',
      'http://[::1]:8788/mcp',
      'http://[::1]:8788/authorize/',
      'file://[::1]/authorize',
      'https://evil.example/authorize',
      'http://127.0.0.1:8788/mcp',
      'http://127.0.0.2:8788/authorize',
      'http://web.localhost/authorize',
      'http://localhost./authorize',
      'http://0.0.0.0:8788/authorize',
      'http://[::]:8788/authorize',
      'http://[::ffff:127.0.0.1]:8788/authorize',
    ]) {
      expect(parseMcpAuthorizeResumeUrl(raw), raw).toBeNull()
    }
  })
})
