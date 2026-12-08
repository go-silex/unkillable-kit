import { describe, expect, it } from 'vitest'
import { encodeApiKeyScopes, parseApiKeyScopes, parseApiKeySurfaces } from './require-auth'

describe('API key scopes and surfaces', () => {
  it.each([
    ['', [], ['rest']],
    ['read', ['read'], ['rest']],
    ['read,write,admin', ['read', 'write', 'admin'], ['rest']],
    ['read,bogus', [], ['rest']],
    ['read,surface:mcp', ['read'], ['mcp']],
    ['read,surface:rest,surface:mcp', ['read'], ['rest', 'mcp']],
    ['read,surface:x', [], []],
  ])('parses %s', (value, scopes, surfaces) => {
    expect(parseApiKeyScopes(value)).toEqual(scopes)
    expect(parseApiKeySurfaces(value)).toEqual(surfaces)
  })

  it('encodes unique scopes and surfaces and refuses empty or unknown entries', () => {
    expect(encodeApiKeyScopes(['read', 'read', 'write'], ['mcp', 'rest', 'mcp'])).toBe(
      'read,write,surface:mcp,surface:rest',
    )
    expect(() => encodeApiKeyScopes([], ['rest'])).toThrow(TypeError)
    expect(() => encodeApiKeyScopes(['read'], [])).toThrow(TypeError)
    expect(() => encodeApiKeyScopes(['bogus' as 'read'], ['rest'])).toThrow(TypeError)
    expect(() => encodeApiKeyScopes(['read'], ['bogus' as 'rest'])).toThrow(TypeError)
  })
})
