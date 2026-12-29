/** @vitest-environment node */
/** The passkey composition bundled into a Worker, on its own D1 database. */
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kitSchemaFiles, readKitSchemaSql } from '@kit/db/kit-schema'
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { expect, it, onTestFinished } from 'vitest'
import { unstable_splitSqlQuery } from 'wrangler'
import { createAuthenticator } from '../test/passkey-authenticator'
import { passkeyBrowser } from '../test/passkey-browser'

const ORIGIN = 'https://app.example.test'
const name = 'passkeys-fixture'

it('enrolls, signs in and stops at removal in workerd', async () => {
  const entry = fileURLToPath(new URL('./passkeys-worker.fixture.ts', import.meta.url))
  const bundle = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'worker', 'browser'],
    external: ['node:*'],
  })
  const runtime = new Miniflare({
    workers: [
      {
        config: {
          name,
          compatibilityDate: '2026-07-01',
          compatibilityFlags: ['nodejs_compat'],
          triggers: [{ type: 'fetch', pattern: 'app.example.test/*' }],
          env: { DB: { type: 'd1', name, id: '00000000-0000-0000-0000-000000001106' } },
          manifest: {
            mainModule: 'worker.mjs',
            modulesRoot: dirname(entry),
            modules: { 'worker.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } },
          },
        },
      },
    ],
  })
  onTestFinished(() => runtime.dispose())
  const db = await runtime.getD1Database('DB', name)
  await db.batch(
    kitSchemaFiles()
      .flatMap((file) => unstable_splitSqlQuery(readKitSchemaSql(file)))
      .map((statement) => db.prepare(statement)),
  )

  const worker = await runtime.getWorker(name)
  const open = () =>
    passkeyBrowser(ORIGIN, async (url, { method, headers, body }) => {
      const response = await worker.fetch(url, { method, headers: [...headers], body })
      const replied = new Headers([...response.headers])
      return { status: response.status, headers: replied, body: await response.json() }
    })
  const browser = open()
  const id = await browser.signUp('ada@example.test', 'p'.repeat(16))
  await db.prepare('UPDATE "user" SET email_verified = 1').run()
  const authenticator = createAuthenticator()
  expect((await browser.enroll(authenticator)).status).toBe(200)

  const other = open()
  expect((await other.signIn(authenticator)).status).toBe(200)
  expect(await other.userId()).toBe(id)

  await db.prepare('DELETE FROM passkey').run()
  expect((await open().signIn(authenticator)).status).toBe(401)
}, 60_000)
