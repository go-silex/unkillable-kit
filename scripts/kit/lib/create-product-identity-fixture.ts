import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { snapshotProductFixture } from './create-product-preflight-snapshot'
import { readUtf8 } from './create-product-process'
import { createGateLaunch } from './gate-launch'
import { chomp, run } from './self-test'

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

export interface IdentityLane {
  tree: string
  scratch: string
  pristine: ReturnType<typeof snapshotProductFixture>
  cases: (() => Promise<void>)[]
  generate(options: string[]): Promise<{ code: number; stdout: string }>
}

/**
 * The real generator, run from clones of `root` with the launch flags of `suiteFile`. Each lane owns
 * its clone, exclusions and scratch: calls in two lanes share only the Bun and scanner caches.
 */
export function identityGenerator(
  root: string,
  tmp: string,
  fixtureEnv: NodeJS.ProcessEnv,
  suiteFile: string,
) {
  // Only seed this host's pinned binary. The hook still verifies it and owns cold installs.
  const pin = readUtf8(join(root, 'config/kit/trufflehog.version'))
  const version = /^version=(\d+\.\d+\.\d+)$/m.exec(pin)?.[1]
  if (version) {
    const platform = `${process.platform}_${process.arch === 'x64' ? 'amd64' : process.arch}`
    const file = join('.cache/trufflehog', version, platform, 'trufflehog')
    if (existsSync(join(root, file))) {
      assert.ok(fixtureEnv.HOME)
      const target = join(fixtureEnv.HOME, file)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(root, file), target)
    }
  }
  const bin = join(tmp, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'bun'),
    `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == 'install --frozen-lockfile --ignore-scripts' ]]; then
  "$REAL_BUN" "$@"
  mkdir -p .cache "$HOME/.cache/trufflehog"
  ln -s "$HOME/.cache/trufflehog" .cache/trufflehog
  exit
fi
exec "$REAL_BUN" "$@"
`,
    { mode: 0o755 },
  )
  writeFileSync(join(bin, 'gh'), '#!/usr/bin/env bash\necho fixture-gh-boundary >&2\nexit 1\n', {
    mode: 0o755,
  })
  const env: NodeJS.ProcessEnv = {
    ...fixtureEnv,
    REAL_BUN: process.execPath,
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
  const flags = createGateLaunch(root, suiteFile).flags
  function lane(label: string): IdentityLane {
    const tree = join(tmp, `clone-${label}`)
    checked(['clone', '-q', '--shared', root, tree])
    git(tree, 'remote', 'set-url', 'origin', 'https://github.com/go-silex/unkillable-kit.git')
    git(tree, 'checkout', '-q', '--detach', source)
    git(tree, 'update-ref', 'refs/remotes/origin/main', source)
    mkdirSync(join(tree, '.git/info'), { recursive: true })
    const scratch = join(tmp, `scratch-${label}`)
    mkdirSync(scratch)
    async function generate(options: string[]) {
      const command = [
        process.execPath,
        ...flags,
        // Its own copy: like a fresh clone, this one has no dependencies.
        join(tree, 'scripts/kit/create-product.ts'),
        ...['sample', '--origin', 'example/sample', '--accept-parent-origin', '--commit'],
        ...options,
      ]
      const child = Bun.spawn(['sh', '-c', 'exec "$@" 2>&1', 'self-test', ...command], {
        cwd: tree,
        env: { ...env, TMPDIR: scratch },
        stdout: 'pipe',
      })
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      assert.equal(child.signalCode, null, stdout)
      return { code, stdout }
    }
    // Exclusions live in .git/info, outside the snapshot. No refusal may change the baseline.
    const pristine = snapshotProductFixture(tree, git)
    return { tree, scratch, pristine, cases: [], generate }
  }
  return { git, lane }
}
