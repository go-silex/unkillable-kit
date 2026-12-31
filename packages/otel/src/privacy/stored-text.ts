/** Replaces credentials, and error text while content capture is off. */
export const REDACTED = '[redacted]'

/** A credential assignment inside free text or a JSON fragment (`"api_key": …`, `x-auth-token=…`). */
const EMBEDDED_CREDENTIAL_RE =
  /["']?(?:authorization|password|passwd|secret|api[_-]?key|token|private[_-]?key|cookie|credentials?)["']?\s*[:=]/i

/**
 * Known credential shapes. Generic prefixes (`Bearer`, `sk-`, `sk_`) need a word boundary so
 * identifiers such as `risk-assessment-checklist` survive; distinctive formats match anywhere,
 * even glued to a preceding word.
 */
const SECRET_TOKEN_RE =
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}|\b(?:sk-[A-Za-z0-9_-]{16,}|sk_[A-Za-z0-9_]{16,})|otlp_[0-9a-f]{48}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}/g

/** Remove NUL bytes (rejected by SQLite CHECKs) and bound length cleanly. */
export function cleanBoundedString(value: string, maxChars: number): string {
  const withoutNul = value.includes('\0') ? value.replaceAll('\0', '') : value
  return withoutNul.slice(0, maxChars)
}

/** Replace a whole string carrying a credential assignment, and known token shapes inside it. */
export function redactSensitiveText(value: string): string {
  if (EMBEDDED_CREDENTIAL_RE.test(value)) return REDACTED
  return value.replace(SECRET_TOKEN_RE, REDACTED)
}

/**
 * The stored form of a telemetry string: NULs removed, then credentials redacted, then bounded.
 * Matching the NUL-free text keeps a NUL from splitting a credential past the matcher, and
 * redacting before the cap keeps a cut from shortening a credential below its matcher's length.
 */
export function boundStoredText(value: string, maxChars: number): string {
  const withoutNul = value.includes('\0') ? value.replaceAll('\0', '') : value
  const redacted = redactSensitiveText(withoutNul)
  return redacted.length <= maxChars ? redacted : redacted.slice(0, maxChars)
}
