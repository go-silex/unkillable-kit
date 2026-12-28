import { fileURLToPath } from 'node:url'
import { readKitSchemaSql } from '@kit/db/kit-schema'
import { Miniflare } from 'miniflare'
import { onTestFinished } from 'vitest'
import { unstable_splitSqlQuery } from 'wrangler'

/**
 * A local D1 migrated through `files`; `apply` runs each file as one batch, all or nothing.
 * The batches run inside workerd from one request: through the binding proxy, each statement and
 * each file is its own round trip, and those round trips made most of a test's time.
 */
export async function migrateD1(files: string[]) {
  const name = 'auth-d1-fixture'
  const worker = new Miniflare({
    workers: [
      {
        config: {
          name,
          compatibilityDate: '2026-07-01',
          env: { DB: { type: 'd1', name, id: '00000000-0000-0000-0000-000000000723' } },
          manifest: {
            mainModule: 'worker.mjs',
            modulesRoot: fileURLToPath(new URL('.', import.meta.url)),
            modules: {
              'worker.mjs': {
                type: 'esm',
                contents: `export default {
  async fetch(request, env) {
    try {
      for (const statements of await request.json()) {
        await env.DB.batch(statements.map((statement) => env.DB.prepare(statement)))
      }
      return new Response(null, { status: 204 })
    } catch (error) {
      return new Response(String(error), { status: 500 })
    }
  },
}`,
              },
            },
          },
        },
      },
    ],
  })
  onTestFinished(() => worker.dispose())
  const apply = async (names: string[]) => {
    const response = await worker.dispatchFetch('http://localhost/', {
      method: 'POST',
      body: JSON.stringify(names.map((file) => unstable_splitSqlQuery(readKitSchemaSql(file)))),
    })
    if (!response.ok) throw new Error(await response.text())
  }
  await apply(files)
  return { worker, apply }
}
