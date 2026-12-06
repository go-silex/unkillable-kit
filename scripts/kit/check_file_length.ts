#!/usr/bin/env bun
// Count raw lines. Staged Product exemption targets are validated against the index.
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import {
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
  registerText,
  requireCommand,
  scanRoots,
  utf8,
} from './check_lib'
import { selfTest } from './lib/quality-gate-self-test'
import { validateProduct } from './product_exempt'

const OVERRIDES = [
  'QG_FILE_MAX',
  'QG_FILE_EXEMPTIONS',
  'QG_FILE_ROOTS',
  'QG_FILE_PRODUCT_EXEMPTIONS',
]
const TEST = /\.(?:test|spec)\.tsx?$|\/(?:__tests__|e2e)\//

function indexedProduct(path: string): string {
  const result = spawnSync('git', ['show', `:${path}`], {
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: Infinity,
  })
  if (result.signal || result.error) requireCommand('git show (exemption register)', result)
  return result.status === 0 ? registerText(result.stdout, `index:${path}`) : ''
}

function* nulPaths(output: Buffer): Generator<string> {
  for (
    let start = 0, end = output.indexOf(0);
    end >= 0;
    start = end + 1, end = output.indexOf(0, start)
  ) {
    yield utf8(output.subarray(start, end), 'scan path')
  }
}

function indexedFiles(): Set<string> {
  const result = spawnSync('git', ['ls-files', '--stage', '-z', '--', 'apps'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: Infinity,
  })
  requireCommand('git ls-files (exemption targets)', result)
  const files = new Set<string>()
  for (
    let start = 0, end = result.stdout.indexOf(0);
    end !== -1;
    start = end + 1, end = result.stdout.indexOf(0, start)
  ) {
    const entry = result.stdout.subarray(start, end)
    const separator = entry.indexOf(9)
    if (
      separator !== -1 &&
      /^(?:100[0-7]{3}|120000) [0-9a-f]+ 0$/.test(entry.subarray(0, separator).toString('ascii'))
    ) {
      files.add(entry.subarray(separator + 1).toString('hex'))
    }
  }
  return files
}

function* treeFiles(root: string): Generator<string> {
  const result = spawnSync(
    'find',
    [
      root,
      '-type',
      'f',
      '(',
      '-name',
      '*.ts',
      '-o',
      '-name',
      '*.tsx',
      ')',
      ...['node_modules', 'dist', 'coverage', '.next', 'generated'].flatMap((name) => [
        '!',
        '-path',
        `*/${name}/*`,
      ]),
      '-print0',
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: Infinity },
  )
  requireCommand('find', result)
  yield* nulPaths(result.stdout)
}

function* stagedFiles(roots: string[]): Generator<string> {
  // Git can return arbitrary filenames; only NUL is a separator.
  const diff = spawnSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: Infinity,
  })
  requireCommand('git diff', diff)
  for (const path of nulPaths(diff.stdout)) {
    if (isTypeScript(path) && roots.some((root) => path.startsWith(`${root}/`))) yield path
  }
}

function fileViolation(
  file: string,
  max: string,
  register: Register,
  registerPath: string,
): string | undefined {
  if (TEST.test(file)) return
  try {
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOTDIR') return
    throw error
  }
  const exempt = register.has(file)
  const cap = exempt ? register.get(file) : max
  if (cap === undefined) return
  let count = 0
  for (const byte of readFileSync(file)) if (byte === 10) count++
  if (!exceeds(count, cap, 'check_file_length')) return
  const limit = exempt
    ? `exceeds exemption cap ${cap} — refactor or update ${registerPath}`
    : `max ${max}`
  return ` - ${count} lines (${limit})`
}

function* scannedFiles(mode: string, roots: string[]): Generator<string> {
  if (mode === 'tree') {
    for (const root of roots) yield* treeFiles(root)
  } else if (mode === 'staged') yield* stagedFiles(roots)
  else fail(`ERROR: unknown QG_FILE_MODE='${mode}' (staged | tree)`, 2)
}

function scanSettings() {
  const overridden = OVERRIDES.some((name) => process.env[name] !== undefined)
  const settings = qualitySettings(
    [
      'QG_FILE_EXEMPTIONS',
      'QG_FILE_ROOTS',
      'QG_FILE_PRODUCT_EXEMPTIONS',
      'QG_FILE_HARNESS_SENTINEL',
    ],
    ['QG_FILE_MAX', 'QG_FILE_MODE', 'QG_FILE_LENGTH_DISABLE'],
  )
  if (overridden && !isFile(settings.QG_FILE_HARNESS_SENTINEL ?? '')) {
    fail('ERROR: QG_FILE_* override requires QG_FILE_HARNESS_SENTINEL (harness only)')
  }

  const max = settings.QG_FILE_MAX || '300'
  const kit = settings.QG_FILE_EXEMPTIONS || 'config/kit/file_exemptions.txt'
  const product = settings.QG_FILE_PRODUCT_EXEMPTIONS || 'config/product/file_exemptions.txt'
  const mode = settings.QG_FILE_MODE || 'tree'
  const roots = scanRoots(settings, 'QG_FILE_ROOTS', 'QG_FILE_LENGTH_DISABLE', 'check_file_length')
  return { max, kit, product, mode, roots }
}

function main(): number {
  enterGitRoot()
  const { max, kit, product, mode, roots } = scanSettings()
  exceeds(0, max, 'check_file_length')
  const kitText = readRegister(kit)
  if (hasSpacedPath(kitText)) {
    fail(`ERROR: ${kit}: exemption path contains spaces — paths with spaces are not supported`)
  }
  const productText = readRegister(product)
  const applied = mode === 'staged' ? indexedProduct(product) : productText
  if (mode === 'staged') {
    // Keep validating worktree registry syntax, but only the index determines staged targets.
    const worktreeValid = validateProduct(productText, kitText, product, 'lines', () => true)
    const files = applied ? indexedFiles() : new Set<string>()
    const indexValid = validateProduct(applied, kitText, product, 'lines', (path) =>
      files.has(Buffer.from(path).toString('hex')),
    )
    if (!(worktreeValid && indexValid)) return 1
  } else if (!validateProduct(productText, kitText, product, 'lines')) return 1

  const register = exemptions(kitText + applied, 'lines')
  const productEntries = exemptions(applied, 'lines')
  let status = 0
  for (const file of scannedFiles(mode, roots)) {
    const registerPath = productEntries.has(file) ? product : kit
    const violation = fileViolation(file, max, register, registerPath)
    if (violation) {
      console.error(`${file}${violation}`)
      status = 1
    }
  }
  return status
}

try {
  process.exitCode = process.argv.slice(2).includes('--self-test')
    ? selfTest('file_length', import.meta.path)
    : main()
} catch (error) {
  fail(`check_file_length: ${errorMessage(error)}`)
}
