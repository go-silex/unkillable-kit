const BUN_VERSION_KEY = /bun.*version/i

function formatPath(path: readonly (string | number)[]): string {
  let out = ''
  for (const segment of path) {
    out += typeof segment === 'number' ? `[${segment}]` : out === '' ? segment : `.${segment}`
  }
  return out
}

/** bun*version keys in a parsed document, including keys inside lists. Strings are not keys. */
export function bunVersionKeyPaths(value: unknown, path: (string | number)[] = []): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => bunVersionKeyPaths(item, path.concat(index)))
  }
  if (!value || typeof value !== 'object') return []
  const found: string[] = []
  for (const [key, child] of Object.entries(value)) {
    const next = path.concat(key)
    if (BUN_VERSION_KEY.test(key)) found.push(formatPath(next))
    found.push(...bunVersionKeyPaths(child, next))
  }
  return found
}
