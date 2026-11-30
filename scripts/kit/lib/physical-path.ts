import { realpathSync } from 'node:fs'

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function decodePath(bytes: Buffer, context: string): string {
  try {
    return decoder.decode(bytes)
  } catch {
    throw new Error(`non-UTF-8 path in ${context}`)
  }
}

export function physicalPath(file: string): string {
  // The byte result distinguishes a literal U+FFFD name from malformed UTF-8.
  return decodePath(realpathSync(file, { encoding: 'buffer' }), file)
}
