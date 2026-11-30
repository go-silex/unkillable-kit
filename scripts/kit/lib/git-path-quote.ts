// Git's core.quotepath=on byte escapes; callers use this only on unrepresentable paths.
const escapes: Readonly<Record<number, string>> = {
  7: '\\a',
  8: '\\b',
  9: '\\t',
  10: '\\n',
  11: '\\v',
  12: '\\f',
  13: '\\r',
  34: '\\"',
  92: '\\\\',
}

export function quoteGitPath(path: Uint8Array): string {
  let quoted = '"'
  for (const byte of path) {
    quoted +=
      escapes[byte] ??
      (byte < 32 || byte >= 127
        ? `\\${byte.toString(8).padStart(3, '0')}`
        : String.fromCharCode(byte))
  }
  return `${quoted}"`
}
