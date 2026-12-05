import { INGESTION_DELAY_MINUTES, readConfig, requiredEnv } from './config'
import { readD1Metric } from './d1'
import { AnalyticsError } from './sql'
import { record } from './types'
import { readWorker5xx, readWorkerD1Errors } from './workers'

const MINUTE_MS = 60_000
const API_TOKEN = /^[\x21-\x7e]+$/

type RunOptions = { now: Date; fetch: typeof fetch; dryRun: boolean }
type RunResult = { checked: number; signalCount: number; posted: boolean; errors: string[] }

async function postAlert(
  fetch: typeof globalThis.fetch,
  token: string,
  channel: string,
  text: string,
) {
  const response = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: JSON.stringify({ channel, text, unfurl_links: false, unfurl_media: false }),
    redirect: 'manual',
    signal: AbortSignal.timeout(8_000),
  })
  if (!response.ok || record(await response.json())?.ok !== true)
    throw new Error('Slack refused the alert')
}

export async function runProductionAlerts(
  text: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  options: RunOptions,
): Promise<RunResult> {
  const { workers, databases, thresholds } = readConfig(text)
  const cloudflare = {
    accountId: requiredEnv(env, 'PRODUCTION_ALERTS_CF_ACCOUNT_ID', /^[a-f0-9]{32}$/),
    token: requiredEnv(env, 'PRODUCTION_ALERTS_CF_TOKEN', API_TOKEN),
    fetch: options.fetch,
  }
  const slack = options.dryRun
    ? undefined
    : {
        token: requiredEnv(env, 'SLACK_FLINT_BOT_TOKEN', API_TOKEN),
        channel: requiredEnv(env, 'SLACK_CHANNEL_BUGS_ALERT', /^[CG][A-Z0-9]{8,}$/),
      }
  const endTime = options.now.getTime() - INGESTION_DELAY_MINUTES * MINUTE_MS
  const window = {
    start: new Date(endTime - thresholds.windowMinutes * MINUTE_MS).toISOString(),
    end: new Date(endTime).toISOString(),
  }
  const errors: string[] = []
  const alerts: string[] = []
  async function check(name: string, run: () => Promise<void>): Promise<void> {
    try {
      await run()
    } catch (error) {
      const cause = error instanceof AnalyticsError ? error.message : 'invalid answer'
      errors.push(`${name}: ${cause}`)
    }
  }
  const checks = [
    check('Worker HTTP status', async () => {
      const counts = await readWorker5xx(cloudflare, window, workers)
      for (const [index, count] of counts.entries()) {
        if (count >= thresholds.http5xx)
          alerts.push(`• ${workers[index].label}: ${count} HTTP 5xx responses`)
      }
    }),
    check('Worker D1 errors', async () => {
      const counts = await readWorkerD1Errors(cloudflare, window, workers)
      for (const [index, count] of counts.entries()) {
        if (count > 0) alerts.push(`• ${workers[index].label}: ${count} D1 overload or reset logs`)
      }
    }),
    ...databases.flatMap((database, index) => [
      check(`D1 query rows target ${index + 1}`, async () => {
        const rowsRead = await readD1Metric(cloudflare, window, database, 'rows')
        if (rowsRead >= thresholds.d1RowsRead)
          alerts.push(
            `• ${database.label}: up to ${formatMetric(rowsRead)} rows read on average per statement`,
          )
      }),
      check(`D1 query duration target ${index + 1}`, async () => {
        const durationMs = await readD1Metric(cloudflare, window, database, 'duration')
        if (durationMs >= thresholds.d1DurationMs)
          alerts.push(
            `• ${database.label}: up to ${formatMetric(durationMs)} ms on average per statement`,
          )
      }),
    ]),
  ]
  await Promise.all(checks)
  let posted = false
  if (alerts.length && slack) {
    const message = [
      '*Production alerts*',
      `${window.start} → ${window.end} (UTC)`,
      ...alerts,
    ].join('\n')
    try {
      await postAlert(options.fetch, slack.token, slack.channel, message)
      posted = true
    } catch {
      errors.push('Slack did not confirm delivery; check the bot credentials and channel')
    }
  }
  return { checked: workers.length + databases.length, signalCount: alerts.length, posted, errors }
}

function formatMetric(value: number): string {
  return value.toLocaleString('en-US', { maximumFractionDigits: 2 })
}
