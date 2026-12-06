#!/usr/bin/env bun
/**
 * Bare issue/PR references (`#N`) are ambiguous across the two repositories that number their
 * issues independently. Tracked Markdown and the comments and messages of code and config must write
 * `owner/repo#N` or a full URL. `bun run doc:check` runs this next to check-doc-hygiene.ts; the
 * detector (scripts/kit/lib/bare-issue-ref.ts) is the one commitlint.config.ts uses for commits.
 *
 * Scope: tracked + untracked-not-ignored files. Out of scope: applied D1 migrations (any .sql
 * under a migrations directory) and the catalogued Kit SQL source files (ADR-0027 D9): their bytes
 * are sha256-pinned by the kit-schema catalog, so a comment edit would break every product that
 * synced them. An uncatalogued file under the source stays scanned.
 * A line carrying `qualified-refs:ignore` is data (a fixture), not a reference.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { extname, join, relative, resolve } from 'node:path'
import { findBareRefs } from './lib/bare-issue-ref.ts'
import { checkoutLsFilesArgs, inWorkingTree } from './lib/checkout-ls-files.ts'
import { KIT_SCHEMA_SOURCE, readCatalog } from './lib/kit-schema-input.ts'

const ROOT = realpathSync(
  resolve(process.env.QUALIFIED_REFS_ROOT ?? join(import.meta.dirname, '../..')),
)
const SCANNED: Record<string, true> = {
  '.md': true,
  '.ts': true,
  '.tsx': true,
  '.mts': true,
  '.cts': true,
  '.js': true,
  '.mjs': true,
  '.cjs': true,
  '.sh': true,
  '.yml': true,
  '.yaml': true,
  '.toml': true,
  '.json': true,
  '.jsonc': true,
  '.sql': true,
  '.sem': true,
  '.txt': true,
}
const APPLIED_MIGRATION = /(?:^|\/)migrations\/[^/]+\.sql$/
const IGNORE_MARKER = 'qualified-refs:ignore'
const CATALOG = 'config/kit/kit-schema-modules.json'

/** The catalogued files of the Kit SQL source (ADR-0027 D9); none without a catalog. */
function cataloguedSource(): Set<string> {
  const path = join(ROOT, CATALOG)
  if (!existsSync(path)) return new Set()
  try {
    const { sourceRoot, modules } = readCatalog(path)
    // Any other source_root is scanned like other SQL; migrations-contract refuses it.
    if (relative(ROOT, join(ROOT, sourceRoot)) !== KIT_SCHEMA_SOURCE) return new Set()
    return new Set(modules.map((m) => join(KIT_SCHEMA_SOURCE, m.file)))
  } catch (error) {
    console.error(`check-qualified-refs: ${CATALOG}: ${(error as Error).message.split('\n')[0]}`)
    process.exit(2)
  }
}

function listFiles(): string[] {
  // `--with-tree=HEAD` keeps a tracked file listed while its removal is only staged
  // (go-silex/unkillable-kit#394); the push still sends HEAD.
  const result = spawnSync('git', checkoutLsFilesArgs(ROOT, { untracked: true }), {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.status !== 0) {
    console.error(`check-qualified-refs: git ls-files failed in ${ROOT}: ${result.stderr.trim()}`)
    process.exit(2)
  }
  const pinned = cataloguedSource()
  const listed = result.stdout
    .split('\0')
    .filter((file) => file !== '' && SCANNED[extname(file)] === true)
    .filter((file) => !(APPLIED_MIGRATION.test(file) || pinned.has(file)))
  // Drop off-disk HEAD paths and directory replacements before readFileSync
  // (go-silex/unkillable-kit#394 review: EISDIR when a file becomes a directory).
  return inWorkingTree(ROOT, listed).sort()
}

function main(): void {
  const violations: string[] = []
  let scanned = 0
  for (const file of listFiles()) {
    const path = join(ROOT, file)
    scanned += 1
    const markdown = file.endsWith('.md')
    const lines = readFileSync(path, 'utf8').split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index].includes(IGNORE_MARKER)) continue
      for (const hit of findBareRefs(lines[index], { markdown })) {
        violations.push(
          `${file}:${index + 1}: bare issue reference ${hit.ref} — write owner/repo${hit.ref} or a full URL`,
        )
      }
    }
  }
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation)
    console.error(`check-qualified-refs: FAIL (${violations.length} bare reference(s))`)
    process.exitCode = 1
    return
  }
  console.log(`check-qualified-refs: OK (${scanned} files, 0 bare references)`)
}

main()
