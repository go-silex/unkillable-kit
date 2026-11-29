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
  for (const char of text) {
    end += char.length
    if (--count === 0) return text.slice(0, end)
  }
  return text
}

async function readJson(response: Response): Promise<unknown> {
  // These HTTP bodies were decoded as bytes, where a UTF-8 BOM is accepted.
  const decoder = new TextDecoder('utf-8', { fatal: true })
  return JSON.parse(decoder.decode(await response.arrayBuffer()))
}

function pyTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  if (value !== null && typeof value === 'object') return Object.keys(value).length > 0
  return Boolean(value)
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
          '(+ re-approve install), see docs/kit/ci-app-setup.md. ' +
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
  const pkg = dependency?.package
  const advisory = alert.security_advisory
  const vulnerability = alert.security_vulnerability
  const number = alert.number ?? 'None'
  return {
    number,
    name: pkg?.name || '?',
    ecosystem: pkg?.ecosystem || '?',
    manifest: dependency?.manifest_path || '?',
    severity: (
      alert.severity ||
      advisory?.severity ||
      vulnerability?.severity ||
      'unknown'
    ).toLowerCase(),
    ghsa: advisory?.ghsa_id || '?',
    cve: advisory?.cve_id || '',
    summary: prefix(advisory?.summary || '', 200),
    patched: vulnerability?.first_patched_version?.identifier || '—',
    vulnerable: vulnerability?.vulnerable_version_range || '—',
    url: alert.html_url || `https://github.com/${repo}/security/dependabot/${number}`,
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
  const millis = Date.parse(created)
  if (!Number.isFinite(millis)) throw new Error(`Invalid alert timestamp: ${created}`)
  // Date.parse discards fractional digits after milliseconds.
  const fraction = created.match(/:\d{2}\.(\d+)/)?.[1] ?? ''
  return millis * 1000 + Number(fraction.padEnd(6, '0').slice(3, 6))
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
    const created = alert.created_at || alert.updated_at
    if (!created) continue
    if (timestampMicros(created) < cutoff) continue
    const info = describe(alert, repo)
    const cveBit = info.cve ? ` · \`${info.cve}\`` : ''
    const icon = Object.hasOwn(emoji, info.severity) ? emoji[info.severity] : ':shield:'
    await slackPost(
      channel,
      token,
      `${icon} *Dependabot alert* \`${info.severity}\` — *open*\n` +
        `*Repo:* \`${repo}\` · *#${info.number}*\n` +
        `*Package:* \`${info.name}\` (\`${info.ecosystem}\`)\n` +
        `*Manifest:* \`${info.manifest}\`\n` +
        `*Advisory:* \`${info.ghsa}\`${cveBit}\n` +
        `*Range:* \`${info.vulnerable}\` → patched \`${info.patched}\`\n` +
        `${info.summary}\n` +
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
