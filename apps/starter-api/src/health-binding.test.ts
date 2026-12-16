import { fileURLToPath, URL } from 'node:url'
import { expect, it } from 'vitest'
import { createTestHarness } from 'wrangler'
import { name } from '../package.json'

it('binds only to the receiving API’s private liveness handler', async () => {
  const runtime = createTestHarness({
    root: fileURLToPath(new URL('.', import.meta.url)),
    workers: [
      {
        config: {
          name: 'caller',
          main: fileURLToPath(new URL('./test/health-caller.ts', import.meta.url)),
          compatibility_date: '2026-07-01',
          services: [{ binding: 'HEALTH', service: 'receiver', entrypoint: 'Health' }],
          vars: { ENVIRONMENT: 'production' },
        },
      },
      {
        config: {
          name: 'receiver',
          main: fileURLToPath(new URL('./index.ts', import.meta.url)),
          compatibility_date: '2026-07-01',
          compatibility_flags: ['nodejs_compat'],
          d1_databases: [{ binding: 'DB', database_name: 'local', database_id: 'local' }],
          vars: {
            ENVIRONMENT: 'staging',
            CORS_ORIGINS: 'https://app.example.test',
            BETTER_AUTH_URL: 'https://api.example.test',
            BETTER_AUTH_SECRET: crypto.randomUUID() + crypto.randomUUID(),
          },
        },
      },
    ],
  })
  try {
    await runtime.listen()
    const health = await runtime.fetch('/health')
    expect(health.status).toBe(200)
    expect(health.headers.get('cache-control')).toBe('no-store')
    expect(await health.json()).toStrictEqual({
      ok: true,
      service: name.split('/').pop(),
      environment: 'staging',
    })
    for (const path of ['/api/me', '/health/ready', '/health?extra=1']) {
      const denied = await runtime.fetch(path)
      expect(denied.status).toBe(404)
      expect(denied.headers.get('cache-control')).toBe('no-store')
      expect(denied.headers.get('x-request-id')).toBeNull()
    }
    expect((await runtime.fetch('/health', { method: 'POST' })).status).toBe(404)
    const publicHealth = await runtime.getWorker('receiver').fetch('/health')
    expect(publicHealth.status).toBe(200)
    expect(publicHealth.headers.get('cache-control')).toBe('no-store')
    expect(await publicHealth.json()).toMatchObject({ ok: true, versionTag: null })
  } finally {
    await runtime.close()
  }
}, 30_000)
