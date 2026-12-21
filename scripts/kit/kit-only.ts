#!/usr/bin/env bun
/**
 * Runs a command only in the Kit repository (ADR-0034 D3). `doc:check` and `adr:index` route
 * their Kit-only rules through it: ADR frontmatter and the generated ADR index, bare issue
 * references and the Kit CHANGELOG grammar. A Product tree, classified by resolve-tree-identity.ts
 * from its inheritance marker, does not start the command; a tree it cannot classify fails.
 *
 * Usage: kit-only.ts <command> [args...]
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { resolveTreeIdentity } from './resolve-tree-identity.ts'

const root = join(import.meta.dirname, '../..')
const command = process.argv.slice(2)
if (command.length === 0) {
  console.error('Usage: kit-only.ts <command> [args...]')
  process.exit(2)
}

let mode: string
try {
  mode = resolveTreeIdentity({ root }).mode
} catch (error) {
  console.error(`kit-only: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
if (mode === 'product') {
  console.log(`kit-only: Product tree; not run: ${command.join(' ')}`)
  process.exit(0)
}
const result = spawnSync(command[0], command.slice(1), { cwd: root, stdio: 'inherit' })
if (result.error) {
  console.error(`kit-only: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
