import assert from 'node:assert/strict'
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { supplyIdentity } from './create-product-identity-fixture'
import { snapshotProductFixture } from './create-product-preflight-snapshot'
import { readUtf8 } from './create-product-process'
import { createGateLaunch } from './gate-launch'
import { chomp, run, type SelfTestSuite } from './self-test'

export function identityInputs(tmp: string) {
  const supplied = join(tmp, 'supplied')
  const { design: document, adapter, skin: skinSource } = supplyIdentity(supplied)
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
    '--skin',
    skinSource,
    '--skin-adapter',
    supply(name, text),
  ]
  return { supplied, document, adapter, skinSource, kit, supply, adaptedBy }
}

/** Each lifecycle worker owns its checkout, install cache and pristine baseline. */
export function identityClone(
  entry: string,
  tmp: string,
  suite: SelfTestSuite,
  fixtureEnv: NodeJS.ProcessEnv,
) {
  const root = resolve(dirname(entry), '../..')
  // Seed warm local runs without letting concurrent hooks write through to the Kit checkout.
  // The real hook checks the digest and populates a cold cache in the worker's private HOME.
  const scanner = join(root, '.cache/trufflehog')
  if (existsSync(scanner)) {
    cpSync(scanner, join(tmp, 'home/trufflehog'), {
      recursive: true,
      filter(path) {
        const stat = lstatSync(path)
        return stat.isDirectory() || (stat.isFile() && basename(path) === 'trufflehog')
      },
    })
  }
  // The parent installs its own locked dependencies: a Product checkout lacks those of omitted Apps.
  const bin = join(tmp, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'bun'),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == 'install --frozen-lockfile --ignore-scripts' ]]; then
  "$REAL_BUN" "$@"
  mkdir -p .cache "$HOME/trufflehog"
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
    join(tree, 'scripts/kit/create-product.ts'),
    'sample',
    '--origin',
    'example/sample',
    '--accept-parent-origin',
    '--commit',
  ]
  // Refusals reuse this worker's disposable package store, not another clone's node_modules.
  const refusalEnv = { ...env, BUN_INSTALL_GLOBAL_STORE: '1' }
  const generate = (options: string[], childEnv = env) =>
    run(process.execPath, [...generator, ...options], {
      cwd: tree,
      env: childEnv,
      mergeOutput: true,
    })
  const copies = () =>
    readdirSync(scratch).filter((name) => name.startsWith('create-product-identity-'))
  const pristine = snapshotProductFixture(tree, git)
  function refuse(label: string, expected: string, options: string[]) {
    suite.test(`refused without a write: ${label}`, () => {
      const result = generate(options, refusalEnv)
      assert.notEqual(result.code, 0, `accepted ${label}`)
      assert.ok(result.stdout.includes(expected), result.stdout)
      assert.ok(!result.stdout.includes('0'.repeat(48)), 'printed the rejected value')
      assert.ok(!result.stdout.includes('fixture-gh-boundary'), 'reached the remote rewrite')
      assert.deepEqual(snapshotProductFixture(tree, git), pristine)
      assert.deepEqual(copies(), [])
    })
  }
  return { tree, git, generate, copies, refuse }
}
