#!/usr/bin/env bun
// A Worker that bundles Zod ships only its default `en` locale. A module that takes the Zod
// namespace object as a value (`import { z } from 'zod'`, `import z from 'zod'`, `z` from
// '@hono/zod-openapi', a `require('zod')`, or a dependency doing the same) makes esbuild emit
// every locale (go-silex/unkillable-kit#224). The proof is the graph Wrangler emits for each
// deploy profile, not the source spelling.
//
//   bun run zod-locales:check                    # the Kit Worker Apps this tree carries
//   bun run zod-locales:check apps/<app> ...     # any bundled Worker App, a Product's included
//
// Scope: the Worker entry bundle. Modules Wrangler uploads beside it unbundled are not read.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { fail } from './check_lib'
import { loadKitApps } from './lib/kit-apps'

const ROOT = resolve(import.meta.dirname, '../..')
const CONFIG = join(ROOT, 'config/kit/bunfig.gates.toml')
// mcp-example is left out: fastmcp takes `{ z }` from Zod (go-silex/unkillable-kit#225).
const KIT_WORKERS = ['example-api', 'starter-api']
const WRANGLER_CONFIGS = ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json']
// ESM (`.js`) and CommonJS (`.cjs`) builds of Zod's locales; `index` is the barrel itself.
const LOCALE = /(?:^|\/)node_modules\/zod\/v4\/locales\/(([^/]+)\.c?js)$/
const DEFAULT_LOCALES = ['en', 'index']
// esbuild names a namespace object after its file: the Zod one is `external_exports<N>`.
const NAMESPACE = /\bexternal_exports\d*\b/g
const MODULE = /^\/\/ (\S+\.[cm]?[jt]sx?)$/
const ZOD_MODULE = /(?:^|\/)node_modules\/zod\//
// The profile comes from `--env` alone, and no credential reaches a dry-run.
const SCRUBBED_ENV = [
  'CLOUDFLARE_ENV',
  'CLOUDFLARE_API_TOKEN',
  'CLOUDFLARE_API_KEY',
  'CLOUDFLARE_ACCOUNT_ID',
]

type Input = { bytesInOutput: number }
type Output = { bytes: number; entryPoint?: string; inputs: Record<string, Input> }

function targets(args: string[]): string[] {
  if (args.length) return args.map((arg) => relative(ROOT, resolve(arg)))
  const { carried } = loadKitApps(ROOT)
  for (const name of KIT_WORKERS.filter((app) => !carried.includes(app)))
    console.log(`check-zod-locales: apps/${name} omitted, not checked`)
  return KIT_WORKERS.filter((app) => carried.includes(app)).map((app) => `apps/${app}`)
}

/** The unnamed configuration and every named Wrangler environment: each one can deploy. */
function profiles(app: string): (string | undefined)[] {
  const file = WRANGLER_CONFIGS.map((name) => join(ROOT, app, name)).find((path) =>
    existsSync(path),
  )
  if (!file) throw new Error(`no ${WRANGLER_CONFIGS.join(' / ')} at the App root`)
  const text = readFileSync(file, 'utf8')
  const config = (file.endsWith('.toml') ? Bun.TOML.parse(text) : Bun.JSONC.parse(text)) as {
    env?: Record<string, unknown>
  }
  return [undefined, ...Object.keys(config.env ?? {}).sort()]
}

function bundle(app: string, profile: string | undefined, tmp: string) {
  const wrangler = join(ROOT, app, 'node_modules/.bin/wrangler')
  if (!existsSync(wrangler)) throw new Error(`locked wrangler missing at ${wrangler}`)
  const metafile = join(tmp, 'meta.json')
  const emptyEnv = join(tmp, 'empty.env')
  writeFileSync(emptyEnv, '')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
  }
  for (const key of SCRUBBED_ENV) delete env[key]
  const args = ['--no-env-file', '--no-install', `--config=${CONFIG}`, 'run', wrangler]
  args.push('deploy', '--dry-run', '--outdir', join(tmp, 'out'), '--metafile', metafile)
  args.push('--env-file', emptyEnv, ...(profile ? ['--env', profile] : []))
  const built = spawnSync(process.execPath, args, { cwd: join(ROOT, app), env, encoding: 'utf8' })
  if (built.status !== 0 || !existsSync(metafile))
    throw new Error(`wrangler deploy --dry-run failed\n${built.stdout}${built.stderr}`)
  const meta = JSON.parse(readFileSync(metafile, 'utf8')) as { outputs: Record<string, Output> }
  const entries = Object.entries(meta.outputs).filter(([, output]) => output.entryPoint)
  if (entries.length !== 1) throw new Error('expected one Worker entry output')
  const [path, output] = entries[0]
  return { output, text: readFileSync(resolve(join(ROOT, app), path), 'utf8') }
}

/** Modules outside Zod that reference its namespace object, when the output is not minified. */
function holders(text: string): string[] {
  const counts = new Map<string, number>()
  let current = '(prelude)'
  for (const line of text.split('\n')) {
    current = MODULE.exec(line)?.[1] ?? current
    const found = line.match(NAMESPACE)?.length ?? 0
    if (found && !ZOD_MODULE.test(current)) counts.set(current, (counts.get(current) ?? 0) + found)
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([path, n]) => `${n}\t${path}`)
}

/** Returns the failure lines for one deploy profile, none when it ships the default locale only. */
function check(app: string, profile: string | undefined, label: string): string[] {
  const tmp = mkdtempSync(join(tmpdir(), 'zod-locales.'))
  try {
    const { output, text } = bundle(app, profile, tmp)
    const locales = new Map<string, number>()
    const extra: string[] = []
    for (const [path, input] of Object.entries(output.inputs)) {
      const match = LOCALE.exec(path.replaceAll('\\', '/'))
      if (!match || input.bytesInOutput === 0) continue
      locales.set(match[1], input.bytesInOutput)
      if (!DEFAULT_LOCALES.includes(match[2])) extra.push(match[1])
    }
    const localeBytes = [...locales.values()].reduce((sum, n) => sum + n, 0)
    const summary = `${output.bytes} bytes, Zod locales ${localeBytes} bytes`
    if (!extra.length) {
      console.log(`check-zod-locales: ${label}: OK (${summary}, ${[...locales.keys()].join(', ')})`)
      return []
    }
    return [
      `check-zod-locales: ${label}: ${extra.length} non-default Zod locales (${summary})`,
      `  Import Zod as \`import * as z from 'zod'\`. Modules holding the namespace:`,
      ...holders(text).map((line) => `  ${line}`),
    ]
  } catch (error) {
    return [`check-zod-locales: ${label}: ${error instanceof Error ? error.message : error}`]
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

let failed = false
for (const app of targets(process.argv.slice(2))) {
  let list: (string | undefined)[]
  try {
    list = profiles(app)
  } catch (error) {
    console.error(`check-zod-locales: ${app}: ${error instanceof Error ? error.message : error}`)
    failed = true
    continue
  }
  for (const profile of list) {
    const lines = check(app, profile, profile ? `${app} --env ${profile}` : app)
    for (const line of lines) console.error(line)
    failed ||= lines.length > 0
  }
}
if (failed) fail('check-zod-locales: FAILED')
