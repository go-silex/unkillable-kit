import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { snapshotProductFixture } from './create-product-preflight-snapshot'
import { readUtf8 } from './create-product-process'
import { createGateLaunch } from './gate-launch'
import { chomp, run, type SelfTestSuite } from './self-test'

const skin = resolve(import.meta.dir, '../skin')

export const suppliedDesign = `---
version: alpha
name: Northstar
colors:
  primary: '#0b3d5c'
  primary-foreground: '#ffffff'
---

# Northstar
`

/** The synthetic adapter, written for the directory where a Product keeps it. */
export const suppliedAdapter = readUtf8(join(skin, 'synthetic-adapter.ts'))
  .replaceAll("'./local-skin.ts'", "'../../../scripts/kit/skin/local-skin'")
  .replaceAll('syntheticAdapter', 'adapter')
const suppliedCatalog = `
export const catalog = {
  components: { button: { neutral: 'neutral-button', skins: ['outline-button'] } },
  templates: { panel: { neutral: 'neutral-panel', skins: ['framed-panel'] } },
}
`

/** Write what an operator would supply, outside any checkout. */
export function supplyIdentity(directory: string) {
  mkdirSync(directory, { recursive: true })
  const design = join(directory, 'DESIGN.md')
  const adapter = join(directory, 'adapter.ts')
  writeFileSync(design, suppliedDesign)
  writeFileSync(adapter, suppliedAdapter + suppliedCatalog)
  return { design, adapter, skin: join(skin, 'fixture/materialized') }
}

/**
 * A dependency-free clone of the Kit running its real generator and commit hook, stopped at the
 * remote rewrite. `entry` is the self-test whose package.json flags launch the generator.
 */
export function identityGeneratorFixture(
  tmp: string,
  suite: SelfTestSuite,
  fixtureEnv: NodeJS.ProcessEnv,
  entry: string,
) {
  const root = resolve(import.meta.dir, '../../..')
  const supplied = join(tmp, 'supplied')
  const identity = supplyIdentity(supplied)
  const { adapter, skin: skinSource } = identity
  function supply(name: string, contents: string) {
    const path = join(supplied, name)
    writeFileSync(path, contents)
    return path
  }
  function kit(label: string, change: (directory: string) => void) {
    const directory = join(supplied, label)
    cpSync(skinSource, directory, { recursive: true })
    change(directory)
    return ['--skin', directory, '--skin-adapter', adapter]
  }
  const adaptedBy = (name: string, text: string) => [
    ...['--skin', skinSource],
    ...['--skin-adapter', supply(name, text)],
  ]

  // The parent installs its own locked dependencies: a Product checkout lacks those of omitted Apps.
  // Later copies reuse this worker's Bun cache and pinned scanner. A failing gh is the next boundary.
  const bin = join(tmp, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'bun'),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == 'install --frozen-lockfile --ignore-scripts' ]]; then
  "$REAL_BUN" "$@"
  # Seed once from cached binaries, never link a writable cache back into the source checkout.
  if [[ ! -d $HOME/trufflehog ]]; then
    mkdir -p "$HOME/trufflehog"
    for binary in "$KIT_ROOT"/.cache/trufflehog/*/*/trufflehog; do
      [[ -f $binary ]] || continue
      dest=$HOME/trufflehog/\${binary#"$KIT_ROOT"/.cache/trufflehog/}
      mkdir -p "\${dest%/*}"
      cp "$binary" "$dest"
    done
  fi
  mkdir -p .cache
  ln -s "$HOME/trufflehog" .cache/trufflehog
  exit
fi
exec "$REAL_BUN" "$@"
`,
    { mode: 0o755 },
  )
  writeFileSync(join(bin, 'gh'), '#!/usr/bin/env bash\necho fixture-gh-boundary >&2\nexit 1\n', {
    mode: 0o755,
  })
  const scratch = join(tmp, 'scratch')
  mkdirSync(scratch)
  const env: NodeJS.ProcessEnv = {
    ...fixtureEnv,
    KIT_ROOT: root,
    REAL_BUN: process.execPath,
    TMPDIR: scratch,
    PATH: `${bin}:${process.env.PATH}`,
  }
  function checked(args: string[]) {
    const result = run('git', args, { env })
    assert.equal(result.code, 0, result.stderr)
    return result.stdout
  }
  const git = (tree: string, ...args: string[]) => chomp(checked(['-C', tree, ...args]))
  const marker = join(root, 'config/product/inheritance.json')
  const source = existsSync(marker)
    ? JSON.parse(readUtf8(marker)).upstreamCommit
    : git(root, 'rev-parse', 'HEAD')
  const tree = join(tmp, 'clone')
  checked(['clone', '-q', '--shared', root, tree])
  git(tree, 'remote', 'set-url', 'origin', 'https://github.com/go-silex/unkillable-kit.git')
  git(tree, 'checkout', '-q', '--detach', source)
  git(tree, 'update-ref', 'refs/remotes/origin/main', source)
  const generator = [
    ...createGateLaunch(root, entry).flags,
    // Its own copy: like a fresh clone, this one has no dependencies.
    join(tree, 'scripts/kit/create-product.ts'),
    ...['sample', '--origin', 'example/sample', '--accept-parent-origin', '--commit'],
  ]
  const generate = (options: string[]) =>
    run(process.execPath, [...generator, ...options], { cwd: tree, env, mergeOutput: true })

  const copies = () =>
    readdirSync(scratch).filter((name) => name.startsWith('create-product-identity-'))
  // Every refusal must return the clone to this one state. Tests may edit `.git/info` in between,
  // which the snapshot does not scan.
  const pristine = snapshotProductFixture(tree, git)
  function refuse(label: string, expected: string, options: string[]) {
    suite.test(`refused without a write: ${label}`, () => {
      const result = generate(options)
      assert.notEqual(result.code, 0, `accepted ${label}`)
      assert.ok(result.stdout.includes(expected), result.stdout)
      assert.ok(!result.stdout.includes('0'.repeat(48)), 'printed the rejected value')
      assert.ok(!result.stdout.includes('fixture-gh-boundary'), 'reached the remote rewrite')
      assert.deepEqual(snapshotProductFixture(tree, git), pristine)
      assert.deepEqual(copies(), [])
    })
  }
  return { ...identity, supplied, supply, kit, adaptedBy, tree, git, generate, copies, refuse }
}
