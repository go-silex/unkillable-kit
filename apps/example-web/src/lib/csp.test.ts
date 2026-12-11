import { describe, expect, it } from 'vitest'
import { buildSpaCsp, spaConnectSrc } from './csp'

describe('buildSpaCsp', () => {
  it('same-origin only when API base is empty (dev proxy)', () => {
    const { header: csp } = buildSpaCsp(undefined)
    expect(spaConnectSrc(undefined)).toEqual(["'self'"])
    expect(csp.split('; ')).toEqual(
      expect.arrayContaining(["connect-src 'self'", "img-src 'self' data:", "media-src 'self'"]),
    )
    expect(csp).not.toContain('ws:')
    expect(csp).toContain("frame-ancestors 'none'")
  })

  it('adds VITE_API_URL origin for split-origin showcase', () => {
    const { header: csp } = buildSpaCsp('https://api.example.com/gateway')
    expect(csp.split('; ')).toEqual(
      expect.arrayContaining([
        "connect-src 'self' https://api.example.com",
        "img-src 'self' https://api.example.com data:",
        "media-src 'self' https://api.example.com",
      ]),
    )
    expect(csp).not.toContain('ws:')
    expect(csp).not.toContain('wss:')
  })

  it('only serves frame-ancestors through HTTP and keeps the remaining policy in HTML', () => {
    const { header, meta } = buildSpaCsp('https://api.example.com')
    expect(meta).not.toContain('frame-ancestors')
    expect(header.split('; ')).toEqual([...meta.split('; '), "frame-ancestors 'none'"])
  })
})
