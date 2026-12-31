const JSON_CONTAINER_RE = /^\s*[[{]/
/**
 * Every JSON string in turn, the last one possibly cut, and for a member key the first character
 * of its value.
 */
const JSON_STRING_RE = /"((?:[^"\\]|\\.)*)(?:"(?:\s*:(?=\s*(\S?)))?|\\?$)/gs

/** Decode escapes without failing on a string cut inside one. */
function decodeEscapes(raw: string): string {
  return raw.replace(/\\(?:u([0-9a-f]{4})|(.))/gis, (_, hex?: string, char = '') => {
    if (hex) return String.fromCharCode(Number.parseInt(hex, 16))
    return /[nrt]/.test(char) ? ' ' : char
  })
}

/**
 * Whether a member of JSON text, or of JSON text nested in its strings, matches. The raw text is
 * read instead of a parsed value, so repeated keys and text cut by a length cap are covered.
 * `isText` tells values that can hold text from booleans, numbers and null.
 */
export function someJsonMember(
  text: string,
  matches: (key: string, isText: boolean) => boolean,
): boolean {
  if (!JSON_CONTAINER_RE.test(text)) return false
  for (const [, raw = '', valueStart] of text.matchAll(JSON_STRING_RE)) {
    const value = decodeEscapes(raw)
    if (valueStart === undefined) {
      if (someJsonMember(value, matches)) return true
    } else if (matches(value, /["[{]/.test(valueStart))) {
      return true
    }
  }
  return false
}
