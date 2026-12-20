import { env } from 'node:process'

type Advisory = { severity?: string; ghsa_id?: string; cve_id?: string; summary?: string }
type Vulnerability = {
  severity?: string
  first_patched_version?: { identifier?: string } | null
  vulnerable_version_range?: string
}
type Alert = {
  severity?: string
  number?: number | null
  html_url?: string
  created_at?: string
  updated_at?: string
  dependency?: {
    package?: { name?: string; ecosystem?: string } | null
    manifest_path?: string
  } | null
  security_advisory?: Advisory | null
  security_vulnerability?: Vulnerability | null
}

const emoji: Partial<Record<string, string>> = {
  critical: ':rotating_light:',
  high: ':warning:',
  medium: ':large_orange_diamond:',
  moderate: ':large_orange_diamond:',
  low: ':large_yellow_circle:',
}

function requiredEnv(name: string): string {
  const value = env[name]
  if (value === undefined) throw new Error(`Missing environment variable ${name}`)
  return value
}

function prefix(text: string, count: number): string {
  let end = 0
  let remaining = count
  for (const char of text) {
    end += char.length
    if (--remaining === 0) return text.slice(0, end)
  }
  return text
}

function jsonEncoding(view: DataView): [width: number, littleEndian: boolean, bom: boolean] {
  const length = view.byteLength
  const word = length >= 4 ? view.getUint32(0) : 0
  // Read as big-endian here to compare the literal byte order of each BOM.
  switch (word) {
    case 0x0000feff:
      return [4, false, true]
    case 0xfffe0000:
      return [4, true, true]
  }
  const utf8: [number, boolean, boolean] = [1, false, false]
  if (length < 2) return utf8
  const pair = view.getUint16(0)
  switch (pair) {
    case 0xfeff:
      return [2, false, true]
    case 0xfffe:
      return [2, true, true]
  }
  if (length === 3) return utf8
  // Without a BOM, Python infers the width and byte order from leading NULs.
  if (pair < 0x100) return [length >= 4 && pair === 0 ? 4 : 2, false, false]
  if ((pair & 0xff) === 0) return [length >= 4 && (word & 0xffffff) === 0 ? 4 : 2, true, false]
  return utf8
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    // Python's byte JSON decoder uses surrogatepass. Only accept the UTF-8
    // encodings of surrogate code units here; all other invalid bytes still fail.
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const source = Buffer.from(bytes.buffer).toString('latin1')
    let offset = source.startsWith('\xef\xbb\xbf') ? 3 : 0
    let text = ''
    for (const { index } of source.matchAll(/\xed[\xa0-\xbf][\x80-\xbf]/g)) {
      text += decoder.decode(bytes.subarray(offset, index))
      const code = 0xd000 | ((bytes[index + 1] & 0x3f) << 6) | (bytes[index + 2] & 0x3f)
      text += String.fromCharCode(code)
      offset = index + 3
    }
    return text + decoder.decode(bytes.subarray(offset))
  }
}

async function readJson(response: Response): Promise<unknown> {
  const bytes = new Uint8Array(await response.arrayBuffer())
  const view = new DataView(bytes.buffer)
  const [width, littleEndian, bom] = jsonEncoding(view)
  if (width === 1) return JSON.parse(decodeUtf8(bytes))
  if (bytes.length % width !== 0) throw new Error(`Invalid UTF-${width * 8} JSON byte length`)
  let text = ''
  for (let i = bom ? width : 0; i < bytes.length; i += width) {
    const code = width === 4 ? view.getUint32(i, littleEndian) : view.getUint16(i, littleEndian)
    text += String.fromCodePoint(code)
  }
  return JSON.parse(text)
}

function pyTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (value !== null && typeof value === 'object') return Object.keys(value).length > 0
  return Boolean(value)
}

function firstTruthy<T>(value: T, fallback?: T): T | undefined {
  if (pyTruthy(value)) return value
  return pyTruthy(fallback) ? fallback : undefined
}

function field<T extends object, K extends keyof T>(record: T | null | undefined, key: K) {
  if (!record || (Array.isArray(record) && record.length === 0)) return
  if (typeof record !== 'object' || Array.isArray(record)) {
    throw new Error(`Expected object containing ${String(key)}`)
  }
  return Object.hasOwn(record, key) ? record[key] : undefined
}

async function getAlerts(repo: string, token: string): Promise<Alert[] | undefined> {
  const url = `https://api.github.com/repos/${repo}/dependabot/alerts?state=open&per_page=100`
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'kit-dependabot-slack',
    },
  })
  if (!response.ok) {
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer())
    const body = prefix(text, 800)
    if (response.status === 403 && body.includes('not accessible by integration')) {
      console.log(
        '::warning::Dependabot Alerts API 403 (Resource not accessible by integration). ' +
          'Add GitHub App permission **Dependabot alerts: Read** on kit-ci ' +
          '(+ re-approve install), see docs/kit/testing.md#reviewed-head-authorization. ' +
          'Security Dependabot *PR* notifications still work without this.',
      )
      return
    }
    throw new Error(`GitHub API ${response.status} for ${url}: ${body}`)
  }
  const alerts = await readJson(response)
  if (!Array.isArray(alerts)) throw new Error('unexpected alerts payload: expected an array')
  return alerts
}

async function slackPost(channel: string, token: string, text: string) {
  const response = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false }),
  })
  if (!response.ok) throw new Error(`Slack API HTTP ${response.status}`)
  const data = (await readJson(response)) as { ok?: unknown } | null
  if (!pyTruthy(data?.ok)) throw new Error(`slack error: ${JSON.stringify(data)}`)
}

function describe(alert: Alert, repo: string) {
  const dependency = alert.dependency
  const pkg = field(dependency, 'package')
  const advisory = alert.security_advisory
  const vulnerability = alert.security_vulnerability
  const number = alert.number ?? 'None'
  return {
    number,
    name: firstTruthy(field(pkg, 'name')) ?? '?',
    severity: (
      firstTruthy(alert.severity) ??
      firstTruthy(field(advisory, 'severity')) ??
      firstTruthy(field(vulnerability, 'severity')) ??
      'unknown'
    ).toLowerCase(),
    ghsa: firstTruthy(field(advisory, 'ghsa_id')) ?? '?',
    patched: firstTruthy(field(field(vulnerability, 'first_patched_version'), 'identifier')) ?? '—',
    url: firstTruthy(alert.html_url) ?? `https://github.com/${repo}/security/dependabot/${number}`,
  }
}

async function postManual(alerts: Alert[], repo: string, channel: string, token: string) {
  if (alerts.length === 0) {
    await slackPost(
      channel,
      token,
      `:shield: *Dependabot → Slack smoke* (\`${repo}\`) — 0 open alerts · channel <#${channel}>`,
    )
    console.log('smoke: 0 open')
    return
  }
  const lines = [
    `:shield: *${alerts.length} Dependabot alert(s) open* on \`${repo}\` (manual dispatch):`,
  ]
  for (const alert of alerts) {
    const { number, severity, name, ghsa, patched, url } = describe(alert, repo)
    lines.push(
      `• \`#${number}\` *${severity}* \`${name}\` · \`${ghsa}\` · fix \`${patched}\` · <${url}|open>`,
    )
  }
  await slackPost(channel, token, lines.join('\n'))
  console.log(`smoke posted ${alerts.length}`)
}

function timestampMicros(created: string): number {
  const match =
    /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2})(?::?(\d{2}))?)$/.exec(
      created,
    )
  if (!match || match[0] !== created || match[1].startsWith('0000-')) {
    throw new Error(`Invalid alert timestamp: ${created}`)
  }
  const [, date, time, fraction = '', sign, hours = '0', minutes = '0'] = match
  const wallTime = `${date}T${time}.000Z`
  const millis = Date.parse(wallTime)
  const offset = Number(hours) * 60 + Number(minutes)
  // Reject calendar and clock fields that Date.parse silently rolls forward.
  if (!Number.isFinite(millis) || new Date(millis).toISOString() !== wallTime || offset >= 1440) {
    throw new Error(`Invalid alert timestamp: ${created}`)
  }
  const utcMillis = millis - (sign === '-' ? -offset : offset) * 60_000
  return utcMillis * 1000 + Number(fraction.slice(0, 6).padEnd(6, '0'))
}

async function postRecent(
  alerts: Alert[],
  repo: string,
  channel: string,
  token: string,
  lookback: number,
) {
  const cutoff =
    Math.round((performance.timeOrigin + performance.now()) * 1000) - lookback * 60_000_000
  let posted = 0
  for (const alert of alerts) {
    const created = firstTruthy(alert.created_at, alert.updated_at)
    if (created === undefined) continue
    if (timestampMicros(created) < cutoff) continue
    const info = describe(alert, repo)
    const dependency = alert.dependency
    const ecosystem = firstTruthy(field(field(dependency, 'package'), 'ecosystem')) ?? '?'
    const manifest = firstTruthy(field(dependency, 'manifest_path')) ?? '?'
    const advisory = alert.security_advisory
    const cve = firstTruthy(field(advisory, 'cve_id'))
    const cveBit = cve === undefined ? '' : ` · \`${cve}\``
    const summary = prefix(firstTruthy(field(advisory, 'summary')) ?? '', 200)
    const vulnerable =
      firstTruthy(field(alert.security_vulnerability, 'vulnerable_version_range')) ?? '—'
    const icon = Object.hasOwn(emoji, info.severity) ? emoji[info.severity] : ':shield:'
    await slackPost(
      channel,
      token,
      `${icon} *Dependabot alert* \`${info.severity}\` — *open*\n` +
        `*Repo:* \`${repo}\` · *#${info.number}*\n` +
        `*Package:* \`${info.name}\` (\`${ecosystem}\`)\n` +
        `*Manifest:* \`${manifest}\`\n` +
        `*Advisory:* \`${info.ghsa}\`${cveBit}\n` +
        `*Range:* \`${vulnerable}\` → patched \`${info.patched}\`\n` +
        `${summary}\n` +
        `<${info.url}|Open alert>`,
    )
    posted++
    console.log('posted', info.number, info.severity, info.name)
  }
  console.log(`done posted=${posted} open=${alerts.length}`)
}

async function main() {
  const token = env.SLACK_BOT_TOKEN
  if (!token) throw new Error('::error::Missing secret SLACK_FLINT_BOT_TOKEN')
  const repo = requiredEnv('REPO')
  const channel = requiredEnv('CHANNEL')
  const gh = requiredEnv('GH_TOKEN')
  const lookback = (env.LOOKBACK_MIN ?? '20').trim()
  if (!/^[+-]?\d+$/.test(lookback)) throw new Error(`Invalid LOOKBACK_MIN: ${lookback}`)
  const alerts = await getAlerts(repo, gh)
  if (!alerts) return
  if (env.EVENT_NAME === 'workflow_dispatch') {
    await postManual(alerts, repo, channel, token)
  } else {
    await postRecent(alerts, repo, channel, token, Number(lookback))
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
