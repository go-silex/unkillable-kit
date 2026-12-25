// Finite preflight and launch-boundary tests. No generated Product runs the root gate here.
import assert from 'node:assert/strict'
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { findProtectedOverlap, productDestinations } from './lib/create-product-destinations'
import { snapshotProductFixture } from './lib/create-product-preflight-snapshot'
import { readUtf8 } from './lib/create-product-process'
import { createGateLaunch } from './lib/gate-launch'
import { lifecycleFixtures } from './lib/lifecycle-self-test'
import { chomp, run } from './lib/self-test'

const root = resolve(import.meta.dir, '../..')
const parent = 'https://github.com/go-silex/unkillable-kit.git'
const args = [
  'sample',
  '--origin',
  'example/sample',
  '--accept-parent-origin',
  '--commit',
  '--skip-gh-default',
]
const zonesFile = 'config/kit/zero-edit-zones.json'

await lifecycleFixtures(
  import.meta.path,
  root,
  'test-create-product-preflight',
  (tmp, suite, fixtureEnv) => {
    const env: NodeJS.ProcessEnv = {
      ...fixtureEnv,
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    }
    function checked(command: string, args: string[], cwd?: string) {
      const result = run(command, args, { cwd, env })
      assert.equal(result.code, 0, result.stderr)
      return result.stdout
    }
    const git = (tree: string, ...args: string[]) => chomp(checked('git', ['-C', tree, ...args]))
    const marker = join(root, 'config/product/inheritance.json')
    const source = existsSync(marker)
      ? JSON.parse(readUtf8(marker)).upstreamCommit
      : git(root, 'rev-parse', 'HEAD')
    const launcher = [
      ...createGateLaunch(root, import.meta.path).flags,
      join(root, 'scripts/kit/create-product.ts'),
    ]
    const pin = (tree: string) =>
      git(tree, 'update-ref', 'refs/remotes/origin/main', git(tree, 'rev-parse', 'HEAD'))
    function clone(label: string) {
      const tree = join(tmp, label)
      checked('git', ['clone', '-q', '--shared', root, tree])
      git(tree, 'remote', 'set-url', 'origin', parent)
      git(tree, 'checkout', '-q', '--detach', source)
      pin(tree)
      // A Product can pin a historical tree that predates the port. Supply the current
      // launcher dependency without changing the inherited HEAD or index in the fixture.
      for (const helper of [
        'scripts/kit/create-product-templates.ts',
        'scripts/kit/product-identity.ts',
      ]) {
        if (existsSync(join(tree, helper))) continue
        copyFileSync(join(root, helper), join(tree, helper))
        appendFileSync(join(tree, '.git/info/exclude'), `\n/${helper}\n`)
      }
      return tree
    }
    const snapshot = (tree: string) => snapshotProductFixture(tree, git)
    function refuse(
      label: string,
      expected: string,
      tree: string,
      opts = args,
      cwd = tree,
      rule?: string,
    ) {
      suite.test(label, () => {
        const before = snapshot(tree)
        const result = run(process.execPath, [...launcher, ...opts], {
          cwd,
          env,
          mergeOutput: true,
        })
        assert.notEqual(result.code, 0, `accepted ${label}`)
        assert.ok(
          result.stdout.includes(expected),
          `refused for the wrong reason:\n${result.stdout}`,
        )
        if (rule)
          assert.ok(result.stdout.includes(`overlaps protected path ${rule}`), result.stdout)
        assert.deepEqual(snapshot(tree), before, `${label} modified the checkout`)
      })
    }
    const base = clone('base')
    refuse('missing-origin', '--origin must be owner/repo', base, [args[0], ...args.slice(3)])
    refuse(
      'missing-opt-in',
      '--accept-parent-origin is required',
      base,
      args.filter((arg) => arg !== '--accept-parent-origin'),
    )
    refuse(
      'missing-commit',
      '--commit is required',
      base,
      args.filter((arg) => arg !== '--commit'),
    )
    refuse('invalid-name', 'name must be', base, ['Invalid!', ...args.slice(1)])
    refuse('invalid-origin', '--origin must be owner/repo', base, [
      ...args.slice(0, 2),
      'invalid',
      ...args.slice(3),
    ])
    refuse('parent-origin', 'Product origin must not be allowlisted', base, [
      ...args.slice(0, 2),
      'go-silex/unkillable-kit',
      ...args.slice(3),
    ])
    refuse('nested-cwd', 'run at the root', base, args, join(base, 'apps'))
    writeFileSync(join(base, 'dirty-fixture'), 'dirty\n')
    refuse('dirty', 'working tree must be clean', base)
    rmSync(join(base, 'dirty-fixture'))
    git(base, 'remote', 'add', 'upstream', 'https://github.com/example/other.git')
    refuse('extra-remote', 'expected exactly one remote', base)
    suite.test('large-environment LEFTHOOK guard (32 attempts)', () => {
      const before = snapshot(base)
      // Keep the extra remote as a write-free stop if the guard is missed.
      const minimalEnv = Object.fromEntries(
        Object.entries(env).filter(
          ([key]) => key === 'PATH' || key === 'HOME' || key.startsWith('GIT_'),
        ),
      )
      const paddedEnv = {
        ...minimalEnv,
        GIT_OPTIONAL_LOCKS: '0',
        LEFTHOOK_OVERRIDE: '',
        PAD: ' '.repeat(100_000),
      }
      let affinity: string | undefined
      if (Bun.which('taskset')) {
        const current = run('taskset', ['-pc', String(process.pid)], { env }).stdout.trimEnd()
        const cpu = current.split(' ').at(-1)?.split(/[,-]/)[0]
        if (cpu && run('taskset', ['-c', cpu, 'true'], { env }).code === 0) affinity = cpu
      }
      for (let attempt = 1; attempt <= 32; attempt++) {
        const result = run(
          affinity ? 'taskset' : process.execPath,
          [...(affinity ? ['-c', affinity, process.execPath] : []), ...launcher, ...args],
          { cwd: base, env: paddedEnv, mergeOutput: true },
        )
        assert.notEqual(result.code, 0, `accepted on attempt ${attempt}`)
        assert.ok(
          result.stdout
            .split('\n')
            .includes(
              'create-product: unset LEFTHOOK environment overrides so normal Kit hooks can run',
            ),
          `attempt ${attempt}: ${result.stdout}`,
        )
      }
      assert.deepEqual(snapshot(base), before)
    })
    git(base, 'remote', 'remove', 'upstream')
    mkdirSync(join(base, 'apps/sample-api'))
    writeFileSync(join(base, 'apps/sample-api/fixture'), 'occupied\n')
    git(base, 'add', 'apps/sample-api/fixture')
    git(base, 'commit', '-qm', 'fixture: occupied destination')
    pin(base)
    const existing = clone('marker')
    mkdirSync(join(existing, 'config/product'), { recursive: true })
    writeFileSync(join(existing, 'config/product/inheritance.json'), '{}\n')
    git(existing, 'add', 'config/product/inheritance.json')
    git(existing, 'commit', '-qm', 'fixture: existing marker')
    pin(existing)
    refuse('existing-marker', 'destination already exists', existing)
    const noStarter = clone('missing-starter')
    git(noStarter, 'rm', '-qr', 'apps/starter-api')
    git(noStarter, 'commit', '-qm', 'fixture: missing starter')
    pin(noStarter)
    refuse('missing-starter', 'API starter missing', noStarter)
    for (const kind of ['web', 'web-shell']) {
      const tree = clone(`missing-${kind}-starter`)
      git(tree, 'rm', '-qr', `apps/starter-${kind}`)
      git(tree, 'commit', '-qm', `fixture: missing ${kind} starter`)
      pin(tree)
      const message = `${kind.replace('-', ' ')} starter missing`
      refuse(`missing-${kind}-starter`, message, tree, [...args, `--${kind}`])
    }
    const bothWeb = [...args, '--web', '--web-shell']
    refuse('both-web-starters', 'choose one of --web and --web-shell', noStarter, bothWeb)
    const merge = clone('merge')
    writeFileSync(join(merge, '.git/MERGE_HEAD'), `${git(merge, 'rev-parse', 'HEAD')}\n`)
    refuse('merge-head', 'finish the merge first', merge)
    refuse('occupied-destination', 'destination already exists', base)
    const linked = clone('linked')
    const child = join(tmp, 'linked-child')
    git(linked, 'worktree', 'add', '-q', '-b', 'fixture-linked', child)
    refuse('linked-worktree', 'linked/shared worktrees', child)
    refuse('multiple-worktrees', 'multiple worktrees', linked)

    // Derive protected App destinations from the authoritative zones.
    const zones = JSON.parse(readUtf8(join(base, zonesFile)))
    const protectedApps = (zones.protected_prefixes as string[]).flatMap((path) => {
      const hit = /^apps\/([a-z][a-z0-9-]*)-(api|web|mcp)\/$/.exec(path)
      return hit && !hit[1].endsWith('-') && hit[1].length <= 39 ? [[hit[1], hit[2]]] : []
    })
    assert.ok(protectedApps.length > 0, 'no protected App destinations discovered')
    const protectedTree = clone('protected')
    for (const [slug, kind] of protectedApps) {
      refuse(
        ['protected-destination', slug, kind].join(' '),
        'overlaps protected path',
        protectedTree,
        [slug, ...args.slice(1), ...(kind === 'api' ? [] : [`--${kind}`])],
      )
    }
    // A failing gh is a boundary probe; it must stop before install, files and commits.
    const probeBin = join(tmp, 'probe-bin')
    mkdirSync(probeBin)
    writeFileSync(
      join(probeBin, 'gh'),
      '#!/usr/bin/env bash\necho fixture-gh-boundary >&2\nexit 1\n',
      { mode: 0o755 },
    )
    const probeEnv = { ...env, PATH: `${probeBin}:${process.env.PATH}` }
    suite.test('unreadable Git status refuses before remote rewrite', () => {
      const tree = clone('status-refusal')
      const before = snapshot(tree)
      writeFileSync(
        join(probeBin, 'git'),
        '#!/usr/bin/env bash\n[[ "$1" != status ]] || { echo "fixture: status unavailable" >&2; exit 41; }\nexec "$REAL_GIT" "$@"\n',
        { mode: 0o755 },
      )
      try {
        const result = run(process.execPath, [...launcher, ...args.slice(0, -1)], {
          cwd: tree,
          env: { ...probeEnv, REAL_GIT: Bun.which('git') ?? '' },
        })
        assert.equal(result.code, 41, result.stdout + result.stderr)
        assert.equal(result.stdout, '')
        assert.equal(result.stderr, 'fixture: status unavailable\n')
        assert.deepEqual(snapshot(tree), before)
      } finally {
        rmSync(join(probeBin, 'git'))
      }
    })
    if (process.platform === 'linux')
      suite.test('a non-UTF-8 clone path is refused without writes', () => {
        const tree = clone('bytes-path')
        // A second remote is a write-free stop for the Bash implementation.
        git(tree, 'remote', 'add', 'upstream', parent)
        const before = snapshot(tree)
        const renamed = Buffer.concat([Buffer.from(`${tmp}/`), Buffer.from([0xff])])
        renameSync(tree, renamed)
        try {
          const result = run(
            'bash',
            [
              '-c',
              `cd -- "$1/"$'\\xff' && shift && exec "$@"`,
              'preflight-bytes-path',
              tmp,
              process.execPath,
              ...launcher,
              ...args,
            ],
            { env },
          )
          assert.equal(result.code, 1, result.stdout + result.stderr)
          assert.equal(result.stdout, '')
          assert.equal(result.stderr, 'create-product: git: non-UTF-8 data refused\n')
        } finally {
          renameSync(renamed, tree)
        }
        assert.deepEqual(snapshot(tree), before)
      })
    else suite.skip('a non-UTF-8 clone path is refused without writes')
    for (const [signal, code] of [
      ['INT', 130],
      ['TERM', 143],
    ] as const) {
      suite.test(`gh child signal SIG${signal}`, () => {
        const tree = clone(`signal-${signal}`)
        const bin = join(tmp, `signal-bin-${signal}`)
        mkdirSync(bin)
        writeFileSync(join(bin, 'gh'), '#!/usr/bin/env bash\nkill -s "$SIGNAL_NAME" "$$"\n', {
          mode: 0o755,
        })
        const before = git(tree, 'rev-parse', 'HEAD')
        const result = run(process.execPath, [...launcher, ...args.slice(0, -1)], {
          cwd: tree,
          env: { ...env, PATH: `${bin}:${process.env.PATH}`, SIGNAL_NAME: signal },
        })
        assert.equal(result.code, code, result.stdout + result.stderr)
        assert.ok(
          result.stderr.includes('stopped; existing remotes, files and commits were preserved.'),
        )
        assert.equal(git(tree, 'rev-parse', 'HEAD'), before)
        assert.equal(git(tree, 'remote', 'get-url', '--push', 'upstream'), 'no_push')
        assert.ok(!existsSync(join(tree, 'config/product/inheritance.json')))
      })
    }
    suite.test('Dependabot generator receives isolated, no-install Bun flags', () => {
      const tree = clone('dependabot-launch')
      const bin = join(tmp, 'dependabot-bin')
      const trace = join(tmp, 'dependabot-argv')
      mkdirSync(bin)
      writeFileSync(
        join(bin, 'bun'),
        `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == 'install --frozen-lockfile' ]]; then
  for hook in pre-commit commit-msg; do
    path=$(git rev-parse --git-path "hooks/$hook")
    printf '#!/usr/bin/env bash\\nexit 0\\n' > "$path"
    chmod +x "$path"
  done
elif [[ "$*" == install || " $* " == *' scripts/kit/kit-schema-sync.ts '* ]]; then
  exit 0
elif [[ "\${@: -1}" == scripts/kit/configure-product-dependabot.ts ]]; then
  printf '%s\\n' "$@" > "$DEPENDABOT_ARGV"
  exit 73
else
  printf 'unexpected Bun invocation: %s\\n' "$*" >&2
  exit 99
fi
`,
        { mode: 0o755 },
      )
      const result = run(process.execPath, [...launcher, ...args], {
        cwd: tree,
        env: { ...env, PATH: `${bin}:${env.PATH}`, DEPENDABOT_ARGV: trace },
      })
      assert.equal(result.code, 73, result.stdout + result.stderr)
      assert.deepEqual(chomp(readUtf8(trace)).split('\n'), [
        '--no-env-file',
        '--config=config/kit/bunfig.gates.toml',
        '--no-install',
        'scripts/kit/configure-product-dependabot.ts',
      ])
    })
    function accept(label: string, tree: string, slug: string) {
      suite.test(label, () => {
        const before = git(tree, 'rev-parse', 'HEAD')
        const result = run(process.execPath, [...launcher, slug, ...args.slice(1, -1)], {
          cwd: tree,
          env: probeEnv,
          mergeOutput: true,
        })
        assert.notEqual(result.code, 0, 'ignored gh failure')
        assert.ok(
          result.stdout.includes('fixture-gh-boundary'),
          `did not reach gh boundary:\n${result.stdout}`,
        )
        assert.equal(git(tree, 'rev-parse', 'HEAD'), before)
        assert.ok(!existsSync(join(tree, 'config/product/inheritance.json')))
        assert.equal(git(tree, 'remote', 'get-url', '--push', 'upstream'), 'no_push')
      })
    }
    const [protectedSlug, protectedKind] = protectedApps[0]
    const falseSlug = `${protectedSlug}-${protectedKind}x`
    assert.ok(falseSlug.length <= 39, 'cannot construct false-prefix slug')
    accept('false-prefix', clone('false-prefix'), falseSlug)
    accept('mcp-example', clone('mcp-example'), 'mcp-example')
    for (const kind of ['web', 'mcp']) {
      const tree = clone(`optional-${kind}`)
      mkdirSync(join(tree, `apps/sample-${kind}`))
      refuse(`selected-optional ${kind}`, 'destination already exists', tree, [
        ...args,
        `--${kind}`,
      ])
      accept(`unselected-${kind}`, tree, 'sample')
    }
    function writeZone(tree: string, key: string, path: string, message: string) {
      const rules = structuredClone(zones)
      rules[key].push(path)
      writeFileSync(join(tree, zonesFile), `${JSON.stringify(rules, null, 2)}\n`)
      git(tree, 'add', zonesFile)
      git(tree, 'commit', '-qm', message)
      pin(tree)
    }
    const optional = clone('protected-optional')
    writeZone(optional, 'protected_prefixes', 'apps/sample-web/', 'fixture: protect optional App')
    refuse('protected-optional', 'overlaps protected path', optional, [...args, '--web'])
    const shell = [...args, '--web-shell']
    refuse('protected-shell-optional', 'overlaps protected path', optional, shell)
    accept('unselected-protected', optional, 'sample')
    function futureZoneCases() {
      // A future zone must protect every output class before remote rewrites.
      const destinations = [
        ['api', 'apps/sample-api'],
        ['web', 'apps/sample-web'],
        ['mcp', 'apps/sample-mcp'],
        ['fixed', 'config/product/inheritance.json'],
        ['fixed', 'scripts/product/validate.sh'],
        ['fixed', '.github/workflows/product-ci.yml'],
        ['fixed', 'config/product/deploy-gate.json'],
        ['fixed', 'config/product/identity'],
        ['fixed', 'docs/product/AGENTS.md'],
        ['fixed', 'config/product/coverage-order.txt'],
        ['fixed', '.dev/stack.yml'],
        ['fixed', 'bun.lock'],
      ]
      const variants = { api: [], web: ['--web'], mcp: ['--mcp'], all: ['--web', '--mcp'] }
      const future = clone('future-zones')
      function protectionPath(kind: string, destination: string, rule: string) {
        if (rule === 'file' && kind !== 'fixed') return `${destination}/package.json`
        if (rule === 'prefix' && kind === 'fixed' && destination.includes('/'))
          return destination.slice(0, destination.lastIndexOf('/'))
        return destination
      }
      function checkRule(
        kind: string,
        destination: string,
        rule: string,
        candidateVariants: readonly (readonly [string, string[]])[],
      ) {
        const path = protectionPath(kind, destination, rule)
        writeZone(
          future,
          rule === 'file' ? 'protected_files' : 'protected_prefixes',
          rule === 'file' ? path : `${path}/`,
          'fixture: protect generated destination',
        )
        const currentZones = JSON.parse(readUtf8(join(future, zonesFile)))
        for (const [variant, flags] of candidateVariants) {
          suite.test(`future ${rule} ${destination} (${variant})`, () => {
            const paths = productDestinations(
              'sample',
              flags.includes('--web'),
              flags.includes('--mcp'),
            ).protectedPaths
            assert.equal(findProtectedOverlap(currentZones, paths)?.overlap, path)
          })
        }
        const [variant, flags] = candidateVariants[0]
        refuse(
          `future ${rule} ${destination} (${variant}) CLI`,
          'overlaps protected path',
          future,
          [...args, ...flags],
          future,
          path,
        )
      }

      for (const [kind, destination] of destinations) {
        const candidateVariants =
          kind === 'web' || kind === 'mcp'
            ? ([
                [kind, variants[kind]],
                ['all', variants.all],
              ] as const)
            : Object.entries(variants)
        for (const rule of ['file', 'prefix']) checkRule(kind, destination, rule, candidateVariants)
      }
    }
    futureZoneCases()
  },
)

if (process.argv[2] !== '--fixture-worker' && !process.exitCode) {
  console.log('create-product preflight refusals passed')
}
