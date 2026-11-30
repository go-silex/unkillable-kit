// Hermetic self-test for check-stack-contract.ts. Fixtures only; no network.
import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { createGateLaunch } from './lib/gate-launch'
import { hermeticGitEnv } from './lib/hermetic-git'
import { chomp, createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dir, '../..')
const scanner = join(kitRoot, 'scripts/kit/check-stack-contract.ts')
assert.ok(statSync(scanner).isFile(), `missing ${scanner}`)
const gate = createGateLaunch(kitRoot, scanner)
const env = hermeticGitEnv()
const suite = createSuite('stack contract self-test')
const tmp = tempDir('stack-contract.')
const stack = '.dev/stack.yml'
const doc = 'docs/kit/standards/stack.md'
const inheritance = 'config/product/inheritance.json'
const kitOk = 'check-stack-contract: OK (kit)'
const productOk = 'check-stack-contract: OK (product)'
const landingMode = 'landing.mode must be merge-on-green or native'
const worktreeSetup = 'worktree.setup must equal "bash scripts/kit/worktree-setup.sh"'
const worktreeCommand = '  worktree_setup: scripts/kit/worktree-setup.sh'
const frontendBlock = 'frontend:\n  path: apps/acme-web\n'

const upstream = `schema_version: "1.0"
name: cf-chemin-a
runtime: bun
backend:
  path: apps/example-api
frontend:
  path: apps/example-web
landing:
  mode: merge-on-green
commands:
  validate: bun run validate
  validate_full: bun run validate:full
  lint: bun run lint
  test: bun run test
  typecheck: bun run typecheck
  zero_edit: bun run zero-edit
  worktree_setup: scripts/kit/worktree-setup.sh
  dev: bun run dev
review:
  roster:
    max_agents: 3
    agents:
      R-security-auditor: never
release:
  model: trunk
  component: unkillable-kit
worktree:
  copy: []
  seed: []
  setup: bash scripts/kit/worktree-setup.sh

`

const filled = `schema_version: "1.0"
name: acme
runtime: bun
backend:
  path: apps/acme-api
frontend:
  path: apps/acme-web
landing:
  mode: merge-on-green
commands:
  validate: bun run validate
  validate_full: bun run validate:full
  lint: bun run lint
  test: bun run test
  typecheck: bun run typecheck
  zero_edit: bun run zero-edit
  worktree_setup: scripts/kit/worktree-setup.sh
  dev: bun run product-dev
review:
  roster:
    max_agents: 4
    agents:
      R-security-auditor: never
release:
  model: trunk
  component: acme
worktree:
  copy:
    - apps/acme-api/.dev.vars
  seed: []
  setup: bash scripts/kit/worktree-setup.sh
notes: product-only

`

function git(tree: string, ...args: string[]) {
  const result = run('git', ['-C', tree, ...args], { env, mergeOutput: true })
  assert.equal(result.code, 0, result.stdout)
  return chomp(result.stdout)
}

function commit(tree: string, message: string) {
  git(tree, 'add', '-A')
  git(
    tree,
    '-c',
    'user.email=stack-contract@example.com',
    '-c',
    'user.name=stack-contract',
    'commit',
    '-q',
    '-m',
    message,
  )
}

function writeStack(tree: string, body: string) {
  mkdirSync(join(tree, '.dev'), { recursive: true })
  writeFileSync(join(tree, stack), body)
}

function assertScan(expected: number, tree: string, marker: string, script = scanner) {
  const { code, stdout } = run('bun', [...gate.flags, script], {
    env: { ...env, STACK_CONTRACT_ROOT: tree },
    mergeOutput: true,
  })
  assert.equal(code, expected, stdout)
  assert.ok(stdout.includes(marker), `expected ${marker} in:\n${stdout}`)
}

function assertCase(name: string, expected: number, tree: string, marker: string) {
  suite.test(name, () => assertScan(expected, tree, marker))
}

function initRepo(name: string) {
  const tree = join(tmp, name)
  git(tmp, 'init', '-q', '-b', 'main', tree)
  return tree
}

function writePin(tree: string, tip: string) {
  mkdirSync(join(tree, 'config/product'), { recursive: true })
  writeFileSync(join(tree, inheritance), `${JSON.stringify({ version: 1, upstreamCommit: tip })}\n`)
}

function initProduct(name: string) {
  const tree = initRepo(name)
  writeStack(tree, upstream)
  commit(tree, 'chore: kit tip')
  writePin(tree, git(tree, 'rev-parse', 'HEAD'))
  commit(tree, 'chore: pin inheritance')
  return tree
}

function copy(source: string, name: string) {
  const tree = join(tmp, name)
  cpSync(source, tree, { recursive: true })
  return tree
}

type Transform = (text: string) => string
const replace =
  (...pairs: [string, string][]): Transform =>
  (text) => {
    for (const [from, to] of pairs) text = text.replace(from, () => to)
    return text
  }
const replaceAll =
  (from: string, to: string): Transform =>
  (text) =>
    text.replaceAll(from, () => to)
const surround =
  (head: string, tail: string): Transform =>
  (text) =>
    head + text + tail
function rewrite(tree: string, path: string, transform?: Transform) {
  const file = join(tree, path)
  if (transform) writeFileSync(file, transform(readFileSync(file, 'utf8')))
  else unlinkSync(file)
}

function fixtures() {
  const kit = initRepo('kit')
  writeStack(kit, upstream)
  mkdirSync(join(kit, 'docs/kit/standards'), { recursive: true })
  // Kit mode checks docs/kit/standards/stack.md row status against bun.lock.
  writeFileSync(
    join(kit, doc),
    `| Couche | Choix | Statut | Paquets |
|---|---|---|---|
| API | **Hono** | livré | \`hono\` |
| Auth | Better Auth | livré | \`@kit/auth\` |
| Jobs | helpers | cible | \`@kit/jobs\` |
| Errors | Sentry | option produit | \`@sentry/cloudflare\` |
| Edge | Workers | livré | |
`,
  )
  writeFileSync(
    join(kit, 'bun.lock'),
    `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "fixture" } },
  "packages": {
    "hono": ["hono@4.13.9", "", {}, "sha512-x"],
    "@kit/auth": ["@kit/auth@workspace:packages/auth"],
  },
}
`,
  )
  assertCase('kit shape', 0, kit, kitOk)

  // Formatter-aligned cells must preserve both passing and failing status checks.
  const kitPadded = copy(kit, 'kit-padded')
  writeFileSync(
    join(kitPadded, doc),
    `| Couche | Choix       | Statut         | Paquets               |
| ------ | ----------- | -------------- | --------------------- |
| API    | **Hono**    | livré          | \`hono\`                |
| Auth   | Better Auth | livré          | \`@kit/auth\`           |
| Jobs   | helpers     | cible          | \`@kit/jobs\`           |
| Errors | Sentry      | option produit | \`@sentry/cloudflare\`  |
`,
  )
  assertCase('padded status table', 0, kitPadded, kitOk)
  appendFileSync(
    join(kitPadded, doc),
    '| API    | **Hono**    | cible          | `hono`                |\n',
  )
  assertCase(
    'padded table still detects stale status',
    1,
    kitPadded,
    'cible package hono is in bun.lock (stale status)',
  )

  const kitChecks = copy(kit, 'kit-checks')
  appendFileSync(join(kitChecks, stack), '  required_checks: []\n')
  rewrite(
    kitChecks,
    stack,
    replace([
      'landing:\n  mode: merge-on-green\n',
      'landing:\n  mode: merge-on-green\n  required_checks: []\n',
    ]),
  )
  assertCase('kit forbids required_checks', 1, kitChecks, 'landing.required_checks is forbidden')

  const kitMode = copy(kit, 'kit-mode')
  rewrite(kitMode, stack, replace(['mode: merge-on-green', 'mode: squash']))
  assertCase('kit rejects landing.mode outside the set', 1, kitMode, landingMode)

  const kitBun = copy(kit, 'kit-bun')
  appendFileSync(join(kitBun, stack), '\nruntime_pin:\n  bun-version: "1.3.14"\n')
  assertCase(
    'kit forbids nested bun.*version',
    1,
    kitBun,
    'bun version key is forbidden: bun-version',
  )

  const kitCmd = copy(kit, 'kit-cmd')
  rewrite(kitCmd, stack, replace(['validate: bun run validate', 'validate: bun run nope']))
  assertCase('kit mode does not compare commands', 0, kitCmd, kitOk)

  function docMutant(name: string, marker: string, path: string, transform?: Transform) {
    const tree = copy(kit, name)
    rewrite(tree, path, transform)
    assertCase(name, 1, tree, marker)
  }
  docMutant(
    'livre-package-missing',
    'livré package hono is not in bun.lock',
    'bun.lock',
    replace(['    "hono": ["hono@4.13.9", "", {}, "sha512-x"],\n', '']),
  )
  docMutant(
    'cible-package-present',
    'cible package @kit/jobs is in bun.lock (stale status)',
    'bun.lock',
    replace(['  },\n}', '    "@kit/jobs": ["@kit/jobs@workspace:packages/jobs"],\n  },\n}']),
  )
  docMutant(
    'option-package-present',
    'option produit package @sentry/cloudflare is in bun.lock (stale status)',
    'bun.lock',
    replace([
      '  },\n}',
      '    "@sentry/cloudflare": ["@sentry/cloudflare@10.0.0", "", {}],\n  },\n}',
    ]),
  )
  docMutant(
    'status-unknown',
    'status "prévu" must be one of',
    doc,
    replace(['| cible | `@kit/jobs` |', '| prévu | `@kit/jobs` |']),
  )
  docMutant(
    'package-not-npm-name',
    '"wrangler types" is not an npm package name',
    doc,
    replace(['| livré | `hono` |', '| livré | `wrangler types` |']),
  )
  docMutant(
    'no-status-table',
    'no table with a Statut column',
    doc,
    replace(['| Statut |', '| Etat |']),
  )
  docMutant(
    'no-livre-checked',
    'no livré package was checked against bun.lock',
    doc,
    replace(['`hono`', ''], ['`@kit/auth`', '']),
  )
  docMutant('doc-missing', 'missing docs/kit/standards/stack.md', doc)
  docMutant('lock-missing', 'missing bun.lock', 'bun.lock')

  const product = initProduct('product')
  writeStack(product, filled)
  assertCase('product fill passes', 0, product, productOk)

  function prodMutant(name: string, marker: string, transform: Transform) {
    const tree = copy(product, name)
    rewrite(tree, stack, transform)
    assertCase(name, 1, tree, marker)
    return tree
  }
  prodMutant(
    'never-override',
    'review.roster never override not in upstream: R-tester',
    replace(['R-security-auditor: never', 'R-security-auditor: never\n      R-tester: never']),
  )
  prodMutant(
    'max-agents-below',
    'review.roster max_agents 1 is below upstream 3',
    replace(['max_agents: 4', 'max_agents: 1']),
  )
  prodMutant(
    'required-checks',
    'landing.required_checks is forbidden',
    replace(['mode: merge-on-green', 'mode: merge-on-green\n  required_checks:\n    - ci']),
  )
  prodMutant('landing-mode', landingMode, replace(['mode: merge-on-green', 'mode: squash']))
  prodMutant(
    'command-changed',
    'commands.validate changed',
    replace(['validate: bun run validate', 'validate: bun run nope']),
  )
  prodMutant(
    'command-removed',
    'commands.validate_full removed',
    replace(['  validate_full: bun run validate:full\n', '']),
  )
  prodMutant(
    'bun-version',
    'bun version key is forbidden: bun_version',
    surround('', '\nbun_version: "1.3.14"\n'),
  )
  prodMutant(
    'name-equal',
    'name must differ from upstream',
    replace(['name: acme', 'name: cf-chemin-a']),
  )
  prodMutant(
    'component-equal',
    'release.component must differ from upstream',
    replace(['component: acme', 'component: unkillable-kit']),
  )
  const legacy = prodMutant(
    'component-legacy',
    'release.component must not reuse the legacy Kit component',
    replace(['component: acme', 'component: roxabi-boilerplate-cf']),
  )

  // Only the guard refuses component-legacy: without it, the scanner accepts the fixture.
  suite.test('mutant killed: allow-legacy-component', () => {
    const mutant = join(tmp, 'allow-legacy-component-scanner')
    for (const directory of ['packages/flows', 'scripts/kit']) {
      mkdirSync(join(mutant, directory), { recursive: true })
    }
    // The scanner resolves yaml from the flows package: link that base and its install only.
    for (const [source, dest] of [
      [join(kitRoot, 'packages/flows/package.json'), 'packages/flows/package.json'],
      [join(kitRoot, 'packages/flows/node_modules'), 'packages/flows/node_modules'],
      [join(kitRoot, 'scripts/kit/lib'), 'scripts/kit/lib'],
    ]) {
      symlinkSync(source, join(mutant, dest))
    }
    const mutantScanner = join(mutant, 'scripts/kit/check-stack-contract.ts')
    const source = readFileSync(scanner, 'utf8')
    const guard = /^.*if \(scalar\(head, .*=== .roxabi-boilerplate-cf.\) \{$/gm
    assert.equal(
      [...source.matchAll(guard)].length,
      1,
      'expected exactly one legacy-component guard',
    )
    writeFileSync(mutantScanner, source.replace(guard, '  if (false) {'))
    assertScan(0, legacy, productOk, mutantScanner)
  })

  prodMutant('name-missing', 'name must differ from upstream', replace(['name: acme\n', '']))
  prodMutant(
    'path-equal',
    'backend.path must differ from upstream',
    replace(['path: apps/acme-api', 'path: apps/example-api']),
  )
  prodMutant(
    'hash-glued',
    'glued # under review or landing',
    surround('', '\nreview:\n  roster:\n    max_agents: 1#\n    agents:\n      R-tester: never#\n'),
  )
  prodMutant(
    'dup-review',
    'Map keys must be unique',
    surround(
      'review:\n  roster:\n    max_agents: 1\n    agents:\n      R-tester: never\n',
      'review:\n  roster:\n    max_agents: 3\n',
    ),
  )
  prodMutant(
    'block-scalar',
    'block scalar under review or landing',
    surround(
      '',
      '\nreview:\n  roster:\n    agents:\n      R-adversarial: default\n      note: |\n        R-tester: never\n',
    ),
  )
  prodMutant(
    'dup-roster',
    'Map keys must be unique',
    replace([
      'review:\n  roster:\n    max_agents: 4\n    agents:\n      R-security-auditor: never\n',
      'review:\n  roster:\n    max_agents: 1\n    agents:\n      R-tester: never\n  roster:\n    max_agents: 3\n',
    ]),
  )
  prodMutant(
    'nested-agent',
    'review.roster.agents.R-devops must be a scalar',
    replace([
      'R-security-auditor: never\n',
      'R-security-auditor: never\n      R-devops:\n        R-tester: never\n',
    ]),
  )
  prodMutant(
    'dup-landing',
    'Map keys must be unique',
    replace(
      ['landing:\n  mode: merge-on-green\n', 'landing:\n  mode: native\n  required_checks: [ci]\n'],
      ['notes: product-only\n', 'notes: product-only\nlanding:\n  mode: merge-on-green\n'],
    ),
  )

  // API-only: replace the whole frontend block. A no-op replace would still pass the filled product.
  const apiOnly = copy(product, 'api-only')
  rewrite(apiOnly, stack, replace([frontendBlock, 'frontend: null\n']))
  suite.test('api-only fixture replacement occurred', () => {
    const text = readFileSync(join(apiOnly, stack), 'utf8')
    assert.match(text, /^frontend: null$/m)
    assert.ok(!text.includes('apps/acme-web'), text)
  })
  assertCase('api-only explicit null passes', 0, apiOnly, productOk)

  const apiAnchor = copy(apiOnly, 'api-only-anchor')
  rewrite(apiAnchor, stack, replace(['frontend: null\n', 'frontend: &noFrontend null\n']))
  suite.test('api-only anchored null passes', () => {
    assert.match(readFileSync(join(apiAnchor, stack), 'utf8'), /^frontend: &noFrontend null$/m)
    assertScan(0, apiAnchor, productOk)
  })

  const apiBackend = copy(apiOnly, 'api-only-backend-equal')
  rewrite(apiBackend, stack, replace(['path: apps/acme-api', 'path: apps/example-api']))
  suite.test('api-only null with equal backend fails', () => {
    const text = readFileSync(join(apiBackend, stack), 'utf8')
    assert.match(text, /^frontend: null$/m)
    assert.match(text, /^ {2}path: apps\/example-api$/m)
    assertScan(1, apiBackend, 'backend.path must differ from upstream')
  })

  const frontendPath = 'frontend.path must differ from upstream'
  prodMutant(
    'frontend-path-equal',
    frontendPath,
    replace(['path: apps/acme-web', 'path: apps/example-web']),
  )
  prodMutant('frontend-absent', frontendPath, replace([frontendBlock, '']))
  prodMutant(
    'frontend-path-missing',
    frontendPath,
    replace([frontendBlock, 'frontend:\n  framework: vite\n']),
  )
  prodMutant('frontend-path-null', frontendPath, replace(['path: apps/acme-web', 'path: null']))
  prodMutant('frontend-path-blank', frontendPath, replace(['path: apps/acme-web', 'path: "   "']))
  prodMutant('frontend-quoted-null', frontendPath, replace([frontendBlock, 'frontend: "null"\n']))
  prodMutant('frontend-implicit-empty', frontendPath, replace([frontendBlock, 'frontend:\n']))
  prodMutant('frontend-tilde', frontendPath, replace([frontendBlock, 'frontend: ~\n']))
  prodMutant('frontend-Null', frontendPath, replace([frontendBlock, 'frontend: Null\n']))

  const launder = initProduct('launder')
  const launderPin = git(launder, 'rev-parse', 'HEAD')
  writeStack(launder, filled)
  writePin(launder, launderPin)
  assertCase(
    'upstream is the commit that introduced the marker',
    1,
    launder,
    `upstreamCommit descends from ${launderPin}`,
  )

  // C1 drops the marker and fills the stack. Its tree has no marker, but it descends
  // from the commit that introduced it. Re-adding the marker pinned to C1 must fail.
  const readd = initProduct('launder-readd')
  unlinkSync(join(readd, inheritance))
  writeStack(readd, filled)
  commit(readd, 'chore: drop marker, fill stack')
  writePin(readd, git(readd, 'rev-parse', 'HEAD'))
  assertCase(
    'marker deleted and re-added pinned to the deleting commit',
    1,
    readd,
    'upstreamCommit descends from',
  )

  // worktree.setup must equal "bash <commands.worktree_setup>" (both modes).
  const emptySetup = copy(kit, 'kit-setup-empty')
  rewrite(emptySetup, stack, replaceAll('setup: bash scripts/kit/worktree-setup.sh', 'setup: ""'))
  assertCase('kit rejects empty worktree.setup', 1, emptySetup, worktreeSetup)
  prodMutant(
    'worktree-setup-mismatch',
    worktreeSetup,
    replaceAll('setup: bash scripts/kit/worktree-setup.sh', 'setup: bash scripts/other.sh'),
  )

  // An absent or empty command must not disable the pin.
  const missingCommand = copy(kit, 'kit-setup-no-cmd')
  rewrite(missingCommand, stack, replaceAll(`${worktreeCommand}\n`, ''))
  assertCase(
    'kit rejects missing worktree_setup command',
    1,
    missingCommand,
    'commands.worktree_setup must be a non-empty string',
  )
  const emptyCommand = copy(kit, 'kit-setup-empty-cmd')
  rewrite(emptyCommand, stack, replaceAll(worktreeCommand, '  worktree_setup: ""'))
  assertCase(
    'kit rejects empty worktree_setup command',
    1,
    emptyCommand,
    'commands.worktree_setup must be a non-empty string',
  )
  const missingBlock = copy(kit, 'kit-setup-no-block')
  rewrite(missingBlock, stack, (text) => {
    const start = text.indexOf('worktree:\n')
    assert.ok(start >= 0, 'missing fixture delimiter: worktree:')
    return `${text.slice(0, start).trimEnd()}\n`
  })
  assertCase('kit rejects missing worktree block', 1, missingBlock, worktreeSetup)
  prodMutant(
    'worktree-setup-cmd-removed',
    'commands.worktree_setup removed',
    replaceAll(`${worktreeCommand}\n`, ''),
  )

  gate.assertLaunch(suite, tmp, 'STACK_CONTRACT_ROOT', kitMode, landingMode)
  gate.assertYamlDependency(
    suite,
    'stack-contract:check',
    'check-stack-contract: yaml is not installed; run bun install',
  )
  suite.finish()
}

try {
  fixtures()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
