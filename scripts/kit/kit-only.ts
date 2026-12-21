#!/usr/bin/env bun
/**
 * Runs a command unless the tree is a Product (ADR-0034 D3). `doc:check` and `adr:index` route
 * their Kit-only rules through it: ADR frontmatter and the generated ADR index, bare issue
 * references and the Kit CHANGELOG grammar. Without the Product inheritance marker the tree is the
 * Kit, a fork included, and the command runs. With it, resolve-tree-identity.ts must classify a
 * Product, and the command does not start; a marker on a Kit origin fails.
 *
 * Usage: kit-only.ts <command> [args...]
 */
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { hasProductMarker, resolveTreeIdentity } from './resolve-tree-identity.ts'

const root = join(import.meta.dirname, '../..')
const command = process.argv.slice(2)
if (command.length === 0) {
  console.error('Usage: kit-only.ts <command> [args...]')
  process.exit(2)
}

let product: boolean
try {
  product = hasProductMarker(root) && resolveTreeIdentity({ root }).mode === 'product'
} catch (error) {
  console.error(`kit-only: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
if (product) {
  console.log(`kit-only: Product tree; not run: ${command.join(' ')}`)
  process.exit(0)
}
const result = spawnSync(command[0], command.slice(1), { cwd: root, stdio: 'inherit' })
if (result.error) {
  console.error(`kit-only: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
