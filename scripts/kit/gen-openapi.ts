#!/usr/bin/env bun
/**
 * Emit the example-api OpenAPI document from the real Hono app.
 *
 * The app is the SSoT: route schemas are the validators, so the document is a
 * projection, never a parallel hand-written contract.
 *
 *   bun run openapi         # write the snapshot
 *   bun run openapi:check   # fail on drift (CI)
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { KIT_PARTITIONED_APP, loadKitApps } from './lib/kit-apps.ts'

const ROOT = join(import.meta.dirname, '../..')
const OUT = join(ROOT, 'docs/kit/openapi/example-api.json')
const check = process.argv.includes('--check')

// ADR-0027 D6: load the App only when this tree carries it.
if (!loadKitApps(ROOT).carried.includes(KIT_PARTITIONED_APP)) {
  if (check) {
    console.log('openapi:check: skipped snapshot check for omitted Kit App example-api')
    process.exit(0)
  }
  console.error('openapi: cannot write snapshot for omitted Kit App example-api')
  process.exit(1)
}

const appModule: unknown = await import(
  pathToFileURL(join(ROOT, 'apps/example-api/src/app.ts')).href
)
const apiModule: unknown = await import(
  pathToFileURL(join(ROOT, 'apps/example-api/src/lib/openapi.ts')).href
)
if (
  !appModule ||
  typeof appModule !== 'object' ||
  !('createApp' in appModule) ||
  typeof appModule.createApp !== 'function'
) {
  throw new Error('gen-openapi: example-api did not export createApp')
}
if (
  !apiModule ||
  typeof apiModule !== 'object' ||
  !('openApiInfo' in apiModule) ||
  !apiModule.openApiInfo ||
  typeof apiModule.openApiInfo !== 'object'
) {
  throw new Error('gen-openapi: example-api did not export openApiInfo')
}
const app: unknown = appModule.createApp()
if (
  !app ||
  typeof app !== 'object' ||
  !('getOpenAPI31Document' in app) ||
  typeof app.getOpenAPI31Document !== 'function'
) {
  throw new Error('gen-openapi: example-api did not create an OpenAPI app')
}
const doc: unknown = app.getOpenAPI31Document(apiModule.openApiInfo)
const next = `${JSON.stringify(doc, null, 2)}\n`

if (check) {
  let current: string
  try {
    current = readFileSync(OUT, 'utf8')
  } catch {
    console.error(`gen-openapi: missing snapshot ${OUT} — run \`bun run openapi\``)
    process.exit(1)
  }
  if (current !== next) {
    console.error('gen-openapi: OpenAPI snapshot is stale — run `bun run openapi` and commit')
    process.exit(1)
  }
  console.log('gen-openapi: OK (snapshot matches the app)')
} else {
  writeFileSync(OUT, next)
  console.log(`gen-openapi: wrote ${OUT}`)
}
