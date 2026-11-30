import { readFileSync } from 'node:fs'

export function kitAppNames(zonesFile: string): string[] {
  const bytes = readFileSync(zonesFile)
  let json: string
  try {
    json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw new Error('invalid UTF-8 in zero-edit zones')
  }
  const zones = JSON.parse(json) as { protected_prefixes?: string[] }
  const names = (zones.protected_prefixes ?? []).flatMap((prefix) => {
    const name = /^apps\/([^/]+)\/$/.exec(prefix)?.[1]
    return name ? [name] : []
  })
  if (names.length === 0) throw new Error('protected_prefixes names no apps/<name>/')
  if (names.some((name) => /[\n\0\uD800-\uDFFF]/u.test(name))) {
    throw new Error('invalid path in protected_prefixes')
  }
  return names
}

if (import.meta.main) {
  const path = process.argv[2] ?? ''
  if (path.includes('\uFFFD')) throw new Error('non-UTF-8 zones path')
  console.log(kitAppNames(path).join('\n'))
}
