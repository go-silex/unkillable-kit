import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { OMISSION_FILE } from './kit-apps.ts'

/** The Kit App loader and its imports: a fixture that runs a loader consumer copies these. */
export const LOADER_FILES = [
  'scripts/kit/lib/kit-apps.ts',
  'scripts/kit/lib/checkout-ls-files.ts',
  'scripts/kit/lib/checkout-integrity.ts',
  'scripts/kit/lib/jsonc-strict.ts',
  'scripts/kit/resolve-tree-identity.ts',
]

/** Copies LOADER_FILES from the checkout `source` into `tree`. */
export function copyLoader(source: string, tree: string): void {
  copyTooling(source, tree, LOADER_FILES)
}

/**
 * Copies `files` from the checkout `source` into `tree`. Each must sit under `scripts/kit/` or
 * `config/kit/`, Tooling input classes, so the Tooling selector loses no checkout input.
 */
export function copyTooling(source: string, tree: string, files: readonly string[]): void {
  for (const file of files) {
    if (!/^(?:scripts|config)\/kit\//.test(file)) throw new Error(`not a Tooling input: ${file}`)
    mkdirSync(dirname(join(tree, file)), { recursive: true })
    cpSync(join(source, file), join(tree, file))
  }
}

/**
 * Turns a committed Kit fixture tree into a Product omitting `apps` (ADR-0027 D1): deletes
 * their directories, writes the declaration and the inheritance marker naming `kitCommit`.
 * The Kit commit's zones file must list each App as omittable; the caller commits.
 */
export function declareOmission(tree: string, kitCommit: string, apps: string[]): void {
  for (const name of apps) rmSync(join(tree, 'apps', name), { recursive: true, force: true })
  mkdirSync(join(tree, 'config/product'), { recursive: true })
  const inline = `  "apps": [${apps.map((app) => JSON.stringify(app)).join(', ')}]`
  // Biome's layout: lint in the outer proof reads the file as committed.
  const declaration =
    inline.length <= 100
      ? `{\n  "version": 1,\n${inline}\n}`
      : JSON.stringify({ version: 1, apps }, null, 2)
  writeFileSync(join(tree, OMISSION_FILE), `${declaration}\n`)
  writeFileSync(
    join(tree, 'config/product/inheritance.json'),
    `{ "upstreamCommit": ${JSON.stringify(kitCommit)} }\n`,
  )
}
