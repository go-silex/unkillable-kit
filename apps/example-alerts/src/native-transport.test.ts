/// <reference types="node" />
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, vi } from 'vitest'
import { unstable_startWorker } from 'wrangler'

const analytics = 'https://api.cloudflare.com/client/v4/analytics/sql'
const slack = 'https://slack.com/api/chat.postMessage'
const heartbeat = 'https://monitor.example.invalid/synthetic-inbox'
const redirectTarget = 'https://redirect-target.example.invalid/never'
const workerName = 'example-api'
const fixture = {
  PRODUCTION_ALERTS_CONFIG: JSON.stringify({
    targets: {
      workers: [{ name: workerName, label: 'Example API' }],
      databases: [{ id: '00000000-0000-0000-0000-000000000001', label: 'Example DB' }],
    },
  }),
  PRODUCTION_ALERTS_CF_ACCOUNT_ID: 'a'.repeat(32),
  PRODUCTION_ALERTS_CF_TOKEN: ['fixture', 'cf'].join(':'),
  SLACK_FLINT_BOT_TOKEN: ['fixture', 'slack'].join(':'),
  SLACK_CHANNEL_BUGS_ALERT: 'C123456789',
  PRODUCTION_ALERTS_HEARTBEAT_URL: heartbeat,
}

test('native Cron delivers to all three services, but stops at a redirect from any of them', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'kit-alerts-transport-'))
  const emptyEnv = join(scratch, '.env')
  writeFileSync(emptyEnv, '')
  vi.stubEnv('CLOUDFLARE_INCLUDE_PROCESS_ENV', 'false')
  let requests: string[] = []
  let redirectAt: string | undefined
  try {
    const worker = await unstable_startWorker({
      config: fileURLToPath(new URL('../wrangler.toml', import.meta.url)),
      envFiles: [emptyEnv],
      bindings: Object.fromEntries(
        Object.entries(fixture).map(([name, value]) => [name, { type: 'plain_text', value }]),
      ),
      dev: {
        server: { hostname: '127.0.0.1', port: 0 },
        remote: false,
        watch: false,
        persist: false,
        inspector: false,
        inferOriginFromRoutes: false,
        logLevel: 'none',
        async outboundService(request) {
          requests.push(request.url)
          if (request.url === redirectAt) return Response.redirect(redirectTarget, 307)
          if (request.url === analytics) {
            const { query } = (await request.json()) as { query: string }
            const data = query.includes('invocationType')
              ? [{ scriptName: workerName, count: '5' }]
              : []
            return Response.json({ data, rows: data.length })
          }
          if (request.url === slack) return Response.json({ ok: true })
          if (request.url === heartbeat) return new Response(null, { status: 204 })
          return new Response(null, { status: 502 })
        },
      },
    })
    try {
      await worker.ready
      // The Wrangler proxy does not register the App by name; dispatch to its local runtime.
      const local = worker.raw.runtimes[0].mf
      if (!local) throw new Error('Wrangler did not start a local Worker')
      const cronWorker = await local.getWorker(worker.config.name)
      const reads = [analytics, analytics, analytics, analytics]
      for (const [redirect, expected] of [
        [undefined, [...reads, slack, heartbeat]],
        [analytics, reads],
        [slack, [...reads, slack]],
        [heartbeat, [...reads, slack, heartbeat]],
      ] as const) {
        redirectAt = redirect
        requests = []
        const result = await cronWorker.scheduled({
          cron: '*/15 * * * *',
          scheduledTime: new Date(),
        })
        expect(requests, `outbound requests for redirect at ${redirect ?? 'none'}`).toEqual(
          expected,
        )
        expect(result.outcome).toBe(redirect ? 'exception' : 'ok')
      }
    } finally {
      await worker.dispose()
    }
  } finally {
    vi.unstubAllEnvs()
    rmSync(scratch, { recursive: true, force: true })
  }
}, 15_000)
