#!/usr/bin/env bun
/**
 * env:check — document completeness for **kit example-api only** (Workers + Vite).
 *
 * Proves (kit gate only):
 *   - apps/example-api schema string keys ⊆ apps/example-api/.dev.vars.example
 *     (and reverse drift),
 *   - root .env.example holds known VITE_* placeholders,
 *   - no real-looking secrets in those example files.
 *
 * Does NOT:
 *   - load real .dev.vars / validate production or CF dashboard secrets,
 *   - scan apps/<product>-* env schemas (product owns that inventory),
 *   - claim monorepo-wide env completeness.
 *
 * SSoT: apps/example-api/src/env.schema.ts
 * See docs/kit/testing/critical-path.md — CP-ENV (DX, example-api scoped).
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { KIT_PARTITIONED_APP, loadKitApps } from './lib/kit-apps.ts'

const ROOT = join(import.meta.dirname, '../..')
const DEV_VARS_EXAMPLE = join(ROOT, 'apps/example-api/.dev.vars.example')
const ROOT_ENV_EXAMPLE = join(ROOT, '.env.example')

/** Root tooling / Vite placeholders (not Worker secrets). */
const ROOT_DOCUMENTED_KEYS = ['VITE_API_URL'] as const

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === 'string')
}

/**
 * Heuristic: fail if example files look like they contain real secrets.
 * Placeholders and known demo/dev values are allowlisted by shape.
 */
const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'AWS access key', re: /(?:^|[^A-Z0-9])AKIA[0-9A-Z]{16}(?:[^A-Z0-9]|$)/ },
  { name: 'GitHub PAT', re: /ghp_[A-Za-z0-9]{36,}/ },
  { name: 'Stripe live', re: /sk_live_[A-Za-z0-9]{20,}/ },
  { name: 'OpenAI-ish key', re: /sk-[A-Za-z0-9]{32,}/ },
]

async function parseEnvFileKeys(path: string): Promise<Set<string>> {
  const content = await readFile(path, 'utf-8')
  const keys = new Set<string>()
  for (const raw of content.split('\n')) {
    let line = raw.trim()
    if (line === '' || line.startsWith('# =')) continue
    if (line.startsWith('# ')) line = line.slice(2)
    else if (line.startsWith('#')) continue
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=/)
    if (match) keys.add(match[1])
  }
  return keys
}

async function fileLooksLikeRealSecrets(path: string): Promise<string[]> {
  const content = await readFile(path, 'utf-8')
  const hits: string[] = []
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(content)) hits.push(`${name} in ${path}`)
  }
  return hits
}
function collectDevKeyErrors(
  devKeys: Set<string>,
  workerStringKeys: readonly string[],
  bindings: Set<string>,
): string[] {
  const errors: string[] = []
  for (const key of workerStringKeys) {
    if (!devKeys.has(key)) {
      errors.push(`${key} is in env.schema but missing from apps/example-api/.dev.vars.example`)
    }
  }
  for (const key of devKeys) {
    if (bindings.has(key)) {
      errors.push(`${key} is a binding — must not appear in .dev.vars.example`)
      continue
    }
    if (!workerStringKeys.includes(key)) {
      errors.push(`${key} is in .dev.vars.example but not in env.schema (WORKER_STRING_ENV_KEYS)`)
    }
  }
  return errors
}

function collectRootKeyFindings(rootKeys: Set<string>, workerStringKeys: readonly string[]) {
  const errors: string[] = []
  const warns: string[] = []
  for (const key of ROOT_DOCUMENTED_KEYS) {
    if (!rootKeys.has(key)) errors.push(`${key} missing from root .env.example`)
  }
  for (const key of rootKeys) {
    if (workerStringKeys.includes(key)) {
      warns.push(
        `${key} is a Worker secret/var — prefer apps/example-api/.dev.vars.example over root .env.example`,
      )
    }
  }
  return { errors, warns }
}

async function collectSecretErrors(paths: string[]): Promise<string[]> {
  const errors: string[] = []
  for (const path of paths) {
    for (const hit of await fileLooksLikeRealSecrets(path)) {
      errors.push(`possible real secret pattern: ${hit}`)
    }
  }
  return errors
}

async function main() {
  const carried = loadKitApps(ROOT).carried.includes(KIT_PARTITIONED_APP)
  const errors: string[] = []
  let workerStringKeys: readonly string[] = []
  if (carried) {
    // ADR-0027 D6: only the carried Worker supplies the App environment contract.
    const schema: unknown = await import(
      pathToFileURL(join(ROOT, 'apps/example-api/src/env.schema.ts')).href
    )
    if (
      !schema ||
      typeof schema !== 'object' ||
      !('WORKER_STRING_ENV_KEYS' in schema) ||
      !isStringArray(schema.WORKER_STRING_ENV_KEYS) ||
      !('WORKER_BINDINGS' in schema) ||
      !isStringArray(schema.WORKER_BINDINGS)
    ) {
      throw new Error('env:check: example-api did not export Worker string keys and bindings')
    }
    workerStringKeys = schema.WORKER_STRING_ENV_KEYS
    const bindings = new Set(schema.WORKER_BINDINGS)
    console.log('env:check — schema ↔ .dev.vars.example ↔ root .env.example\n')
    console.log(`Worker string keys (SSoT): ${workerStringKeys.join(', ')}`)
    console.log(`Bindings (not in .dev.vars): ${[...bindings].join(', ')}\n`)
    for (const error of collectDevKeyErrors(
      await parseEnvFileKeys(DEV_VARS_EXAMPLE),
      workerStringKeys,
      bindings,
    ))
      errors.push(error)
  } else {
    console.log(
      'env:check: skipped Worker schema and .dev.vars.example checks for omitted Kit App example-api',
    )
  }
  const rootKeys = await parseEnvFileKeys(ROOT_ENV_EXAMPLE)
  const { errors: rootErrors, warns } = collectRootKeyFindings(rootKeys, workerStringKeys)
  errors.push(...rootErrors)
  errors.push(
    ...(await collectSecretErrors(
      carried ? [DEV_VARS_EXAMPLE, ROOT_ENV_EXAMPLE] : [ROOT_ENV_EXAMPLE],
    )),
  )

  for (const w of warns) console.warn(`WARN:  ${w}`)
  for (const e of errors) console.error(`ERROR: ${e}`)

  console.log()
  if (errors.length > 0) {
    console.error(
      carried
        ? 'env:check failed. Fix schema / .dev.vars.example drift (see docs/kit/testing/critical-path.md CP-ENV).'
        : 'env:check failed. Fix root .env.example.',
    )
    process.exit(1)
  }
  console.log(
    carried
      ? 'env:check OK — example files match schema inventory (DX only).'
      : 'env:check OK — root .env.example checks passed (DX only).',
  )
  process.exit(0)
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
