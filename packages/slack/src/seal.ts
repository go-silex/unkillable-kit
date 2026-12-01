import { normalizeEmail } from '@kit/auth'

const BROADCAST = /@(here|channel|everyone)\b/gi
const OPENER = /<!(?:channel|here|everyone|subteam\^)|<@[UW]/g
const SPAN =
  /<!date\^[^>\n]*>|<[Hh][Tt][Tt][Pp][Ss]?:\/\/[^>\n]*>|[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s<>]+/g

function sealMentions(text: string): string {
  return text
    .replace(OPENER, (token) => `&lt;${token.slice(1)}`)
    .replace(BROADCAST, (_match, word: string) => `＠${word}`)
}

function httpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
  } catch {
    return false
  }
}

function keptLink(token: string): string | null {
  const bar = token.indexOf('|')
  const href = token.slice(1, bar < 0 ? -1 : bar)
  if (href.includes('<') || href.includes('>') || !httpUrl(href)) return null
  if (bar < 0) return token
  return `<${href}|${sealSlackText(token.slice(bar + 1, -1))}>`
}

/** `<!date` is not an opener. Seal any mention token nested in the span. */
function keepDate(token: string): string {
  return sealMentions(token)
}

function keepSpan(token: string): string {
  if (token.startsWith('<!date')) return keepDate(token)
  if (/^https?:\/\//i.test(token)) return httpUrl(token) ? token : sealMentions(token)
  return keptLink(token) ?? sealMentions(token)
}

export function sealSlackText(text: string): string {
  const parts: string[] = []
  let last = 0
  for (const match of text.matchAll(SPAN)) {
    const start = match.index ?? 0
    parts.push(sealMentions(text.slice(last, start)))
    parts.push(keepSpan(match[0]))
    last = start + match[0].length
  }
  parts.push(sealMentions(text.slice(last)))
  return parts.join('')
}

function decodeRun(run: string): string {
  try {
    return decodeURIComponent(run)
  } catch {
    return run.replace(/%([0-9a-f]{2})/gi, (_match, hex: string) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
  }
}

function unfold(value: string): string {
  const decoded = value.replace(/(?:%[0-9a-f]{2})+/gi, decodeRun)
  const entity: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>' }
  return decoded.replace(/&amp;|&lt;|&gt;/g, (hit) => entity[hit] ?? hit).toLowerCase()
}

function leaks(raw: string, needle: string, decoded: string, field: string): boolean {
  const at = needle.lastIndexOf('@')
  const quoted = at < 1 ? needle : `"${needle.slice(0, at)}"@${needle.slice(at + 1)}`
  const folded = unfold(field)
  return (
    field.toLowerCase().includes(raw) ||
    folded.includes(needle) ||
    folded.includes(decoded) ||
    folded.includes(quoted)
  )
}

function walk(raw: string, needle: string, decoded: string, value: unknown): boolean {
  if (typeof value === 'string') return leaks(raw, needle, decoded, value)
  if (!value || typeof value !== 'object') return false
  return Object.values(value).some((item) => walk(raw, needle, decoded, item))
}

/** Compares the strings Slack will parse, not their JSON serialization. */
export function payloadLeaksEmail(email: string | null, value: unknown): boolean {
  const raw = (email ?? '').trim().toLowerCase()
  if (raw === '') return false
  return walk(raw, normalizeEmail(raw), unfold(raw), value)
}
