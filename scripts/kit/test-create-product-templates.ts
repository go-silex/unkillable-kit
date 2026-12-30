// Exercise the generated Product-owned shell through its CLI, without a Product clone or deployment.
import assert from 'node:assert/strict'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { materializeProductTemplates } from './create-product-templates'
import { readUtf8 } from './lib/create-product-process'
import { proveProjectionSafety } from './lib/create-product-projection'
import { createGateLaunch } from './lib/gate-launch'
import { lifecycleFixtures } from './lib/lifecycle-self-test'
import { run } from './lib/self-test'

const root = resolve(import.meta.dir, '../..')

await lifecycleFixtures(
  import.meta.path,
  root,
  'test-create-product-templates',
  (tmp, suite, fixtureEnv) => {
    const fixture = join(tmp, 'product-root')
    const trace = join(tmp, 'trace')
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'bun'),
      `#!/usr/bin/env bash
set -euo pipefail
if [[ "$1 $2" == '--no-env-file -e' ]]; then
  exec "$REAL_BUN" "$@"
fi
if [[ "\${4:-}" == scripts/kit/kit-schema-sync.ts ]]; then
  if [[ -v KIT_SCHEMA_CATALOG ]]; then exit 1; fi
  printf '%s schema %s\n' "\${PWD##*/}" "$*" >> "$TRACE"
  exit
fi
if [[ "$*" == *' wrangler deploy '* ]]; then
  outdir="\${@: -1}"
  # The validate script builds physical, fresh directories, even through a symlink.
  if [[ "$outdir" == "$(pwd -P)"/.wrangler-dry-run-*/* &&
    -d "\${outdir%/*}" && ! -e "$outdir" ]]; then
    printf '%s %s .fresh/%s\n' "\${PWD##*/}" "\${*:1:$(($# - 1))}" "\${outdir##*/}" >> "$TRACE"
    exit
  fi
fi
printf '%s %s\n' "\${PWD##*/}" "$*" >> "$TRACE"
`,
      { mode: 0o755 },
    )
    const env = {
      ...fixtureEnv,
      REAL_BUN: process.execPath,
      TRACE: trace,
      PATH: `${bin}:${process.env.PATH}`,
    }
    const generator = [
      ...createGateLaunch(root, import.meta.path).flags,
      join(root, 'scripts/kit/create-product-templates.ts'),
    ]
    function git(...args: string[]) {
      const { code, stdout, stderr } = run('git', args, { cwd: root, env: fixtureEnv })
      assert.equal(code, 0, stderr)
      return stdout
    }
    // Use the same Kit snapshot as the create-product preflight checkout.
    const marker = join(root, 'config/product/inheritance.json')
    const source = existsSync(marker)
      ? JSON.parse(readUtf8(marker)).upstreamCommit
      : git('rev-parse', 'HEAD').trim()
    const sources = [
      'apps/mcp-example/src/catalogue.ts',
      'apps/mcp-example/src/index.ts',
      'apps/mcp-example/src/index.test.ts',
      'apps/mcp-example/scripts/stdio-smoke.ts',
      'apps/mcp-example/tsconfig.json',
    ].map((path) => ({ path, contents: git('show', `${source}:${path}`) }))
    function copy(relative: string) {
      const target = join(fixture, relative)
      mkdirSync(dirname(target), { recursive: true })
      copyFileSync(join(root, relative), target)
    }
    function seed(web: number) {
      rmSync(fixture, { recursive: true, force: true })
      mkdirSync(join(fixture, 'apps/fixture-api'), { recursive: true })
      mkdirSync(join(fixture, 'scripts/kit'), { recursive: true })
      for (const { path, contents } of sources) {
        const target = join(fixture, path)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, contents)
      }
      for (const path of [
        'docs/kit/templates/product-ci.example.yml',
        'docs/kit/templates/product-validate.example.sh',
      ])
        copy(path)
      writeFileSync(join(fixture, 'package.json'), '{}\n')
      writeFileSync(
        join(fixture, 'scripts/kit/kit-schema-sync.ts'),
        'throw new Error("fixture must intercept the schema command")\n',
      )
      let wrangler = 'name = "fixture-api"\n'
      if (web) {
        mkdirSync(join(fixture, 'apps/fixture-web'))
        wrangler +=
          '[env."preview/edge".vars]\nNAME = "unused"\n[env.production]\nname = "fixture-prod"\n'
      }
      writeFileSync(join(fixture, 'apps/fixture-api/wrangler.toml'), wrangler)
      writeFileSync(trace, '')
    }

    function materialize(web: boolean, mcp: boolean) {
      const previous = process.cwd()
      try {
        process.chdir(fixture)
        materializeProductTemplates('fixture', web, mcp)
      } finally {
        process.chdir(previous)
      }
    }

    suite.test('generated CI brings stale action pins in line with live workflows', () => {
      seed(0)
      const workflows = join(fixture, '.github/workflows')
      mkdirSync(workflows, { recursive: true })
      const checkout = `actions/checkout@${'1'.repeat(40)}`
      const node = `actions/setup-node@${'2'.repeat(40)}`
      const templateOnly = `example/template-only@${'3'.repeat(40)} # v1`
      const staleCheckout = `actions/checkout@${'4'.repeat(40)} # v1`
      const staleNode = `"actions/setup-node@${'5'.repeat(40)}" # v1`
      const workflow = (...steps: string[]) =>
        `jobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n${steps.map((step) => `      - ${step}`).join('\n')}\n`
      const path = join(fixture, 'docs/kit/templates/product-ci.example.yml')
      writeFileSync(
        path,
        workflow(`uses: ${staleCheckout}`, `uses: ${staleNode}`, `uses: ${templateOnly}`),
      )
      writeFileSync(join(workflows, 'ci.yml'), workflow(`uses: ${checkout} # v2.1`))
      writeFileSync(
        join(workflows, 'other.yaml'),
        workflow(`uses: '${node}' # v2.2`, `run: |\n          uses: ${staleCheckout}`),
      )

      materialize(false, false)
      assert.equal(
        readUtf8(join(workflows, 'product-ci.yml')),
        workflow(`uses: ${checkout} # v2.1`, `uses: "${node}" # v2.2`, `uses: ${templateOnly}`),
      )
    })

    suite.test('generated files respect a restrictive umask', () => {
      seed(0)
      const previous = process.umask(0o077)
      try {
        const generated = run(process.execPath, [...generator, 'fixture', '0', '1'], {
          cwd: fixture,
          env,
        })
        assert.equal(generated.code, 0, generated.stderr)
      } finally {
        process.umask(previous)
      }
      for (const path of ['.github/workflows/product-ci.yml', 'apps/fixture-mcp/tsconfig.json'])
        assert.equal(statSync(join(fixture, path)).mode & 0o777, 0o600)
      assert.equal(statSync(join(fixture, 'scripts/product/validate.sh')).mode & 0o777, 0o700)
    })

    for (const [web, mcp] of [
      [0, 0],
      [0, 1],
      [1, 0],
      [1, 1],
    ]) {
      suite.test(`generated validation (web=${web}, mcp=${mcp})`, () => {
        seed(web)
        materialize(Boolean(web), Boolean(mcp))
        let script = 'scripts/product/validate.sh'
        if (mcp && !web) {
          const appLocal = 'apps/fixture-api/scripts/kit/product-validate.sh'
          mkdirSync(dirname(join(fixture, appLocal)), { recursive: true })
          writeFileSync(join(fixture, 'apps/fixture-api/package.json'), '{}\n')
          renameSync(join(fixture, script), join(fixture, appLocal))
          script = appLocal
        }
        const validated = run('bash', [script], {
          cwd: fixture,
          env: { ...env, KIT_SCHEMA_CATALOG: 'not-allowed' },
        })
        assert.equal(validated.code, 0, validated.stderr)
        const expected = [
          'product-root --no-env-file scripts/kit/release-prepare.ts --check-changelog --product',
          'product-root schema --no-env-file --config=config/kit/bunfig.gates.toml --no-install scripts/kit/kit-schema-sync.ts --app apps/fixture-api --check',
          ...(web
            ? [
                'fixture-web x --no-install vite build',
                'fixture-api x --no-install wrangler deploy --dry-run --config wrangler.toml --env=preview/edge --outdir .fresh/env-1',
                'fixture-api x --no-install wrangler deploy --dry-run --config wrangler.toml --env=production --outdir .fresh/env-2',
              ]
            : [
                'fixture-api x --no-install wrangler deploy --dry-run --config wrangler.toml --outdir .fresh/default',
              ]),
        ]
        assert.equal(readUtf8(trace), `${expected.join('\n')}\n`)
        assert.ok(
          !readdirSync(join(fixture, 'apps/fixture-api')).some((name) =>
            name.startsWith('.wrangler-dry-run-'),
          ),
        )
        assert.ok(
          readUtf8(join(fixture, '.github/workflows/product-ci.yml'))
            .split('\n')
            .includes('        run: bash scripts/product/validate.sh'),
        )
        if (mcp) {
          assert.ok(
            readUtf8(join(fixture, 'config/product/coverage-order.txt'))
              .split('\n')
              .includes('lower apps/fixture-mcp'),
          )
          assert.ok(existsSync(join(fixture, 'apps/fixture-mcp/vitest.config.ts')))
        } else assert.ok(!existsSync(join(fixture, 'apps/fixture-mcp')))
      })
    }

    const app = join(fixture, 'apps/fixture-mcp')
    const coverage = () =>
      run('bunx', ['--no-install', 'vitest', 'run', '--coverage'], {
        cwd: app,
        env: fixtureEnv,
        mergeOutput: true,
      })
    suite.test('Root coverage includes the real generated MCP stdio CLI', () => {
      for (const path of ['vitest-coverage.mts', 'vitest-workers.mts', 'tsconfig.base.json'])
        copy(`packages/config/${path}`)
      // Link declared providers individually so Vitest writes its caches only in the fixture.
      for (const [name, provider] of [
        ['@kit/mcp', 'packages/mcp'],
        ['@vitest/coverage-v8', 'node_modules/@vitest/coverage-v8'],
        ['fastmcp', 'packages/mcp/node_modules/fastmcp'],
        ['vitest', 'packages/mcp/node_modules/vitest'],
        ['zod', 'packages/mcp/node_modules/zod'],
        ['.bin/vitest', 'packages/mcp/node_modules/.bin/vitest'],
      ]) {
        const target = join(app, 'node_modules', name)
        mkdirSync(dirname(target), { recursive: true })
        symlinkSync(join(root, provider), target)
      }
      const result = coverage()
      assert.equal(result.code, 0, result.stdout)
    })
    suite.test('masked or historical parent is not projected', () => {
      proveProjectionSafety(tmp, fixtureEnv)
    })
    suite.test('Root coverage fails when only the generated MCP CLI launch breaks', () => {
      const entry = join(app, 'src/index.ts')
      const text = readUtf8(entry)
      writeFileSync(
        entry,
        `if (import.meta.main) process.exit(99)\n${text.slice(text.indexOf('\n') + 1)}`,
      )
      const result = coverage()
      assert.notEqual(result.code, 0, 'broken generated MCP CLI still passed')
      assert.ok(result.stdout.includes('MCP stdio smoke failed'), result.stdout)
    })
  },
)
