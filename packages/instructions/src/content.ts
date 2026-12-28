/** Upper bound of instructions and Product default content, in UTF-8 bytes (ADR-0032 D2). */
export const INSTRUCTION_CONTENT_MAX_BYTES = 16_384

/** Non-empty, well-formed UTF-16 (so valid UTF-8) and at most the bound in UTF-8 bytes. */
export function isInstructionContent(value: unknown): value is string {
  // Every UTF-16 unit encodes to at least one byte.
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.length > INSTRUCTION_CONTENT_MAX_BYTES) return false
  // TextEncoder replaces a lone surrogate with U+FFFD, so the property check stays.
  return (
    !/\p{Surrogate}/u.test(value) &&
    new TextEncoder().encode(value).byteLength <= INSTRUCTION_CONTENT_MAX_BYTES
  )
}
