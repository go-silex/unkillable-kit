import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { ensureShowcaseInstall } from './install-monorepo'
import { requireDeployBranch } from './require-deploy-branch'
import { requireDeploySha } from './require-deploy-sha'
import { commandOutput, ROOT, refuse, run, useShowcasePath } from './runtime'

// Kit showcase only: bun run cf:showcase:deploy-api → boilerplate-api (production).
useShowcasePath()
if (process.env.KIT_SHOWCASE_DEPLOY !== '1') {
  refuse(`error: refusing deploy — set KIT_SHOWCASE_DEPLOY=1 (kit showcase only).
  Products: use apps/<product>-* wrangler + your own CF Builds / product-deploy.yml.
  See docs/kit/deploy-cloudflare.md § Product consumer — deploy your product.`)
}
requireDeployBranch(ROOT, 'deploy')
const sha = requireDeploySha(ROOT)
ensureShowcaseInstall(ROOT)

const cwd = join(ROOT, 'apps/example-api')
const db = 'boilerplate-api'

function readWrangler(args: string[], failure: string): string {
  // Only stdout belongs to the parser; Wrangler's warnings go straight to the build log.
  const result = spawnSync('bunx', ['wrangler', ...args], {
    cwd,
    env: { ...process.env, PWD: cwd },
    encoding: 'utf8',
    // Shell command substitution had no capture limit. Never parse an incomplete inventory.
    maxBuffer: Infinity,
    stdio: ['inherit', 'pipe', 'inherit'],
  })
  if (result.error || result.signal || result.status !== 0) refuse(failure)
  return commandOutput(result.stdout)
}

// Migrate then deploy is not a transaction. Record the pending files and Time Travel bookmark
// before applying anything (Roxabi/roxabi-boilerplate-cf#258, deploy runbook §5b).
const listing = readWrangler(
  ['d1', 'migrations', 'list', db, '--remote', '--env', 'production'],
  'error: cannot list pending D1 migrations — not migrating without a recovery point.',
)
const sgr = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g')
const pending: string[] = []
let rows = false
for (const line of listing.split('\n')) {
  const plain = line.replace(sgr, '')
  if (plain.includes('Migrations to be applied:')) {
    rows = true
  } else if (rows && plain.includes('│')) {
    // Trim layout whitespace, not Unicode characters that can be part of a filename.
    const cell = plain.replaceAll('│', '').replace(/^[ \t\r\f\v]+|[ \t\r\f\v]+$/g, '')
    if (cell && cell.toLowerCase() !== 'name') pending.push(cell)
  }
}
if (pending.length) {
  const info = readWrangler(
    ['d1', 'time-travel', 'info', db, '--env', 'production', '--json'],
    'error: cannot read the D1 Time Travel bookmark — not migrating without a recovery point.',
  )
  // Match the first physical line with a bookmark; do not bridge lines or trim Unicode whitespace.
  const bookmark = /(?:^|\n)[^\n]*"bookmark"[ \t\r\f\v]*:[ \t\r\f\v]*"([^"\n]*)"/.exec(info)?.[1]
  if (!bookmark) {
    console.error(info)
    refuse('error: no bookmark in the Time Travel answer — not migrating without a recovery point.')
  }
  console.log(`== D1 recovery point (Roxabi/roxabi-boilerplate-cf#258) — before migrating ${db} (production) ==
bookmark: ${bookmark}
pending:  ${pending.join(' ')}
runbook:  docs/kit/deploy-cloudflare.md § 5b "Recover a migration"
restore:  (steps 1–3 first; fresh auth export per window if needed; human in a TTY) cd apps/example-api && bunx wrangler d1 time-travel restore ${db} --env production --bookmark=${bookmark}`)
} else if (!listing.includes('No migrations to apply')) {
  console.error(listing)
  refuse("error: unrecognised 'wrangler d1 migrations list' output — not migrating blind.")
}

run('bunx', ['wrangler', 'd1', 'migrations', 'apply', db, '--remote', '--env', 'production'], cwd)
run('bunx', ['wrangler', 'deploy', '--env', 'production', '--tag', sha], cwd)
