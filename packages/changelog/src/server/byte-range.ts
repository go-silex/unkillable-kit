type ByteRange = { start: number; end: number }

/** null means ignore an absent, malformed or unsupported header. */
export function parseByteRange(
  header: string | null,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header)
  if (!match) return null
  const [, first, last] = match
  if (!(first || last)) return null

  // HTTP places no numeric limit on the digits. Compare before narrowing so a
  // large start cannot round down and a reversed range remains invalid.
  const total = BigInt(size)
  if (!first) {
    const suffix = BigInt(last)
    if (suffix === 0n || size === 0) return 'unsatisfiable'
    return { start: suffix >= total ? 0 : size - Number(suffix), end: size - 1 }
  }

  const start = BigInt(first)
  const end = last ? BigInt(last) : total - 1n
  if (last && end < start) return null
  if (start >= total) return 'unsatisfiable'
  return { start: Number(start), end: end >= total ? size - 1 : Number(end) }
}
