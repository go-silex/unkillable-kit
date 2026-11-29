#!/usr/bin/env bun
// Count raw lines. Product exemptions are validated in the worktree and, in staged mode, applied from the index.
import { isUtf8 } from 'node:buffer'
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
  scanRoots,
} from './check_lib'
import { selfTest } from './lib/quality-gate-self-test'
import { validateProduct } from './product_exempt'

const OVERRIDES = [
  'QG_FILE_MAX',
  'QG_FILE_EXEMPTIONS',
  'QG_FILE_ROOTS',
  'QG_FILE_PRODUCT_EXEMPTIONS',
]
type FilePath = string | Buffer
const TEST = /\.(?:test|spec)\.tsx?$|\/(?:__tests__|e2e)\//

function indexedProduct(path: string): string {
  const result = spawnSync('git', ['show', `:${path}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: Infinity,
  })
  return result.status === 0 ? result.stdout : ''
}

function* nulPaths(output: Buffer): Generator<FilePath> {
  for (
    let start = 0, end = output.indexOf(0);
    end >= 0;
    start = end + 1, end = output.indexOf(0, start)
  ) {
    const path = output.subarray(start, end)
    yield isUtf8(path) ? path.toString('utf8') : path
  }
}

function* treeFiles(root: string): Generator<FilePath> {
  // Keep find's raw path bytes; Dirent names on Bun 1.4.5 are decoded even with encoding: 'buffer'.
  const result = Bun.spawnSync(
    [
      'find',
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
    { stderr: 'inherit' },
  )
  if (result.exitCode !== 0) process.exit(result.exitCode)
  yield* nulPaths(result.stdout)
}

function* stagedFiles(roots: string[]): Generator<FilePath> {
  // Git can return arbitrary filenames; only NUL is a separator. Fail on a failed diff.
  const diff = Bun.spawnSync(
    ['git', 'diff', '--cached', '--name-only', '--diff-filter=ACM', '-z'],
    { stderr: 'inherit' },
  )
  if (diff.exitCode !== 0) process.exit(diff.exitCode)
  for (const path of nulPaths(diff.stdout)) {
    const display = path.toString()
    if (isTypeScript(display) && roots.some((root) => display.startsWith(`${root}/`))) yield path
  }
}

function fileViolation(
  file: FilePath,
  max: string,
  register: Register,
  registerPath: string,
): string | undefined {
  if (TEST.test(file.toString()) || !statSync(file, { throwIfNoEntry: false })?.isFile()) return
  // Non-UTF-8 filenames still count. Never apply a register entry by matching a lossy decode.
  const exempt = typeof file === 'string' && register.has(file)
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

function* scannedFiles(mode: string, roots: string[]): Generator<FilePath> {
  if (mode === 'tree') {
    for (const root of roots) yield* treeFiles(root)
  } else if (mode === 'staged') yield* stagedFiles(roots)
  else fail(`ERROR: unknown QG_FILE_MODE='${mode}' (staged | tree)`, 2)
}

function scanSettings() {
  const overridden = OVERRIDES.some((name) => process.env[name] !== undefined)
  const settings = qualitySettings([
    ...OVERRIDES,
    'QG_FILE_HARNESS_SENTINEL',
    'QG_FILE_MODE',
    'QG_FILE_LENGTH_DISABLE',
  ])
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
  const kitText = readRegister(kit)
  if (hasSpacedPath(kitText)) {
    fail(`ERROR: ${kit}: exemption path contains spaces — paths with spaces are not supported`)
  }
  const productText = readRegister(product)
  const worktreeValid = validateProduct(productText, kitText, product, 'lines')
  const applied = mode === 'staged' ? indexedProduct(product) : productText
  const indexValid = mode !== 'staged' || validateProduct(applied, kitText, product, 'lines')
  if (!(worktreeValid && indexValid)) return 1

  const register = exemptions(kitText + applied, 'lines')
  const productEntries = exemptions(applied, 'lines')
  let status = 0
  for (const file of scannedFiles(mode, roots)) {
    const registerPath = typeof file === 'string' && productEntries.has(file) ? product : kit
    const violation = fileViolation(file, max, register, registerPath)
    if (violation) {
      if (typeof file === 'string') console.error(`${file}${violation}`)
      else process.stderr.write(Buffer.concat([file, Buffer.from(`${violation}\n`)]))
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
