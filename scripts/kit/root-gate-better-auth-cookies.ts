import assert from 'node:assert/strict'

function cookiePair(field: string) {
  const trimOWS = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, '')
  const index = field.indexOf('=')
  return [
    trimOWS(index < 0 ? field : field.slice(0, index)),
    index < 0 ? null : trimOWS(field.slice(index + 1)),
  ] as const
}

export function parseSetCookie(field: string) {
  const [pair, ...attributes] = field.split(';')
  const [name, value] = cookiePair(pair)
  assert.ok(
    value !== null && name.length > 0,
    'mounted Better Auth sent an invalid Set-Cookie field',
  )
  // Distinct attributes can be reordered. Preserve the order of repeated attributes (last wins).
  const attrs = new Map<string, (string | null)[]>()
  for (const part of attributes) {
    const [key, value] = cookiePair(part)
    if (!key) continue
    const attribute = key.toLowerCase()
    const values = attrs.get(attribute)
    if (values) values.push(value)
    else attrs.set(attribute, [value])
  }
  return { name, value, attrs }
}

function lookupName(name: string) {
  return name.replace(/^(?:__Secure-|__Host-)+/, '')
}

function chunkParent(name: string) {
  const dot = name.lastIndexOf('.')
  if (dot < 0) return name
  const suffix = name.slice(dot + 1)
  const index = Number(suffix)
  return Number.isSafeInteger(index) && index >= 0 && String(index) === suffix
    ? name.slice(0, dot)
    : name
}

export function checkedMountedCookies(issuerFields: string[], mountedFields: string[]) {
  const issuer = new Map(
    issuerFields.map((field) => {
      const cookie = parseSetCookie(field)
      return [cookie.name, cookie] as const
    }),
  )
  assert.ok(issuer.size === issuerFields.length, 'enrolled Better Auth issued duplicate cookies')
  const families = new Set(
    [...issuer.keys()].flatMap((name) => {
      const logical = lookupName(name)
      return [logical, chunkParent(logical)]
    }),
  )
  const seen = new Set<string>()
  const mounted = mountedFields.map((field) => {
    const { name, value, attrs } = parseSetCookie(field)
    const expected = issuer.get(name)
    if (expected) {
      assert.ok(!seen.has(name), 'mounted Better Auth duplicated an issuer cookie')
      seen.add(name)
      assert.ok(
        value === expected.value &&
          attrs.size === expected.attrs.size &&
          [...attrs].every(([key, values]) => {
            const original = expected.attrs.get(key)
            return (
              original?.length === values.length &&
              values.every((value, i) => value === original[i])
            )
          }),
        'mounted Better Auth rewrote an issuer cookie',
      )
    } else {
      const logical = lookupName(name)
      assert.ok(
        !(families.has(logical) || families.has(chunkParent(logical))),
        'mounted Better Auth added a cookie in an issuer cookie family',
      )
    }
    return `${name}=${value}`
  })
  assert.ok(seen.size === issuer.size, 'mounted Better Auth omitted an issuer cookie')
  return mounted.join('; ')
}
