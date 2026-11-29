#!/usr/bin/env bun
// Count direct (non-hidden, non-declaration) TypeScript files per directory.
import type { Dirent } from 'node:fs'
import { basename } from 'node:path'
import {
  childPath,
  children,
  enterGitRoot,
  errorMessage,
  exceeds,
  exemptions,
  fail,
  hasSpacedPath,
  isFile,
  isTypeScript,
  qualitySettings,
  type Register,
  readRegister,
  scanRoots,
  treeRoot,
} from './check_lib'
import { selfTest } from './lib/quality-gate-self-test'
import { validateProduct } from './product_exempt'

const SKIP = new Set([
  'node_modules',
  'dist',
  'coverage',
  '.wrangler',
  '.git',
  '.turbo',
  'build',
  'generated',
])
const SKIP_SUBTREE = /\/(?:node_modules|dist|coverage|\.wrangler|\.turbo)\//

function countTypeScript(dir: string, entries: Dirent[]): number {
  let count = 0
  for (const entry of entries) {
    const name = entry.name
    if (name.startsWith('.') || name.endsWith('.d.ts') || !isTypeScript(name)) continue
    if (entry.isFile() || (entry.isSymbolicLink() && isFile(childPath(dir, name)))) count++
  }
  return count
}

function* folders(dir: string): Generator<[string, number]> {
  if (SKIP_SUBTREE.test(dir)) return
  const entries = children(dir)
  if (!SKIP.has(basename(dir))) yield [dir, countTypeScript(dir, entries)]
  for (const entry of entries) if (entry.isDirectory()) yield* folders(childPath(dir, entry.name))
}

function folderViolation(
  dir: string,
  count: number,
  max: string,
  register: Register,
  registerPath: string,
): string | undefined {
  const exempt = register.has(dir)
  const cap = exempt ? register.get(dir) : max
  if (cap === undefined || !exceeds(count, cap, 'check_folder_size')) return
  const limit = exempt
    ? `exceeds declared exemption cap of ${cap} — refactor or update ${registerPath}`
    : `max ${max}`
  return `${dir} - ${count} files (${limit})`
}

function main(): number {
  enterGitRoot()
  const settings = qualitySettings([
    'QG_FOLDER_MAX',
    'QG_FOLDER_ROOTS',
    'QG_FOLDER_EXEMPTIONS',
    'QG_FOLDER_PRODUCT_EXEMPTIONS',
    'QG_FOLDER_SIZE_DISABLE',
  ])
  const max = settings.QG_FOLDER_MAX || '40'
  const kit = settings.QG_FOLDER_EXEMPTIONS || 'config/kit/folder_exemptions.txt'
  const product = settings.QG_FOLDER_PRODUCT_EXEMPTIONS || 'config/product/folder_exemptions.txt'
  const roots = scanRoots(
    settings,
    'QG_FOLDER_ROOTS',
    'QG_FOLDER_SIZE_DISABLE',
    'check_folder_size',
  )
  const kitText = readRegister(kit)
  const productText = readRegister(product)
  if (!validateProduct(productText, kitText, product, 'files')) return 1
  if (hasSpacedPath(kitText + productText)) {
    fail(`ERROR: ${kit}: exemption path contains spaces — paths with spaces are not supported`)
  }
  const register = exemptions(kitText + productText, 'files')
  const productEntries = exemptions(productText, 'files')
  let status = 0
  for (const root of roots.filter(treeRoot)) {
    for (const [dir, count] of folders(root)) {
      const violation = folderViolation(
        dir,
        count,
        max,
        register,
        productEntries.has(dir) ? product : kit,
      )
      if (violation) {
        console.error(violation)
        status = 1
      }
    }
  }
  if (status === 0)
    console.log(`check_folder_size: all folders ≤ ${max} .ts/.tsx files (or exempt) — OK`)
  return status
}

try {
  process.exitCode = process.argv.slice(2).includes('--self-test')
    ? selfTest('folder_size', import.meta.path)
    : main()
} catch (error) {
  fail(`check_folder_size: ${errorMessage(error)}`)
}
