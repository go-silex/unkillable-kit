#!/usr/bin/env bun
// Validate the local Cloudflare profile without a network request or printing secrets.
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { decodeConfig, fail, isFile } from './check_lib'

const ROOT = resolve(import.meta.dirname, '../..')
const example = 'config/kit/deploy.cf.example.toml'
const local = 'config/kit/deploy.cf.local.toml'
const args = process.argv.slice(2)

if (args.includes('-h') || args.includes('--help')) {
  console.log(
    'Usage: bun --no-env-file --config=config/kit/bunfig.gates.toml run scripts/kit/check-deploy-cf-config.ts [--print]',
  )
  console.log('  Requires config/kit/deploy.cf.local.toml (copy from deploy.cf.example.toml).')
  process.exit(0)
}
if (!isFile(resolve(ROOT, example))) fail(`error: missing tracked template: ${example}`)
const profile = resolve(ROOT, local)
if (!isFile(profile)) {
  console.error(`error: missing local deploy profile: ${local}`)
  console.error(`  cp ${example} ${local}`)
  console.error('  # then fill cf_account_id, zone, hostnames, D1/R2 names')
  fail('  See docs/kit/deploy-cloudflare.md')
}

const keys = [
  'cf_account_id',
  'cf_account_label',
  'environment',
  'zone_name',
  'api_hostname',
  'web_hostname',
  'worker_name_api',
  'd1_database_name',
  'd1_database_id',
  'r2_bucket_name',
  'cors_origins',
  'better_auth_url',
]
// The profile's validator intentionally accepts flat assignments, using the last one for each key.
const values = new Map<string, string>()
const data = readFileSync(profile)
if (data.includes(0)) fail(`error: NUL in local deploy profile: ${local}`)
const echoOption = /^-[neE]+$/
for (const line of decodeConfig(data, local).split('\n')) {
  const assignment = /^[ \t\v\f\r]*(\w+)[ \t\v\f\r]*=([^\n]*)$/.exec(line)
  if (!assignment) continue
  const [, key, raw] = assignment
  const value = raw
    .split('#', 1)[0]
    .replace(/^[ \t\v\f\r]+|[ \t\v\f\r]+$/g, '')
    .replace(/^"|"$/g, '')
    .replace(/^'|'$/g, '')
  values.set(key, echoOption.test(raw) || echoOption.test(value) ? '' : value)
}

let invalid = false
for (const key of keys) {
  const value = values.get(key)
  if (value && !value.includes('REPLACE') && (key !== 'cf_account_id' || /[A-Za-z0-9]/.test(value)))
    continue
  console.error(`error: set non-placeholder value for: ${key}`)
  invalid = true
}
const environment = values.get('environment')
if (environment && environment !== 'staging' && environment !== 'production') {
  console.error(`error: environment must be staging|production (got: ${environment})`)
  invalid = true
}
if (invalid) fail(`check-deploy-cf-config: FAIL — fix ${local}`)

if (args.includes('--print')) {
  console.log('deploy.cf.local.toml (non-secret summary)')
  for (const key of keys) {
    if (key !== 'd1_database_id') console.log(`  ${key.padEnd(17)} = ${values.get(key)}`)
  }
}
console.log('check-deploy-cf-config: OK')
console.log('Next: wrangler whoami  # must match cf_account_id — docs/kit/deploy-cloudflare.md §2')
