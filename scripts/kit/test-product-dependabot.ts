#!/usr/bin/env bun
import assert from 'node:assert/strict'
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { OMISSION_FILE, parseKitRoster } from './lib/kit-apps'
import { lifecycleFixtures } from './lib/lifecycle-self-test'
import {
  indexedKitRegistryDependencyNames,
  kitRegistryDependencyNames,
  productManifestDirectories,
  renderProductDependabot,
} from './lib/product-dependabot'
import { chomp, run } from './lib/self-test'

const root = resolve(import.meta.dirname, '../..')
const zones = 'config/kit/zero-edit-zones.json'
const marker = 'config/product/inheritance.json'
const exceptions = 'config/product/zero-edit-exceptions.json'
const config = '.github/dependabot.yml'
const alternateConfig = '.github/dependabot.yaml'
const gateConfig = 'config/kit/bunfig.gates.toml'
const checker = 'scripts/kit/check-zero-edit-zones.ts'
const generator = 'scripts/kit/configure-product-dependabot.ts'
const shim = 'scripts/kit/configure-product-dependabot.cjs'
const renderer = 'scripts/kit/lib/product-dependabot.ts'
const appPolicy = [
  'scripts/kit/lib/kit-apps.ts',
  'scripts/kit/lib/checkout-ls-files.ts',
  'scripts/kit/lib/checkout-integrity.ts',
  'scripts/kit/lib/jsonc-strict.ts',
  'scripts/kit/resolve-tree-identity.ts',
]
const flags = ['--no-env-file', `--config=${gateConfig}`, '--no-install']
const kit = 'go-silex/unkillable-kit'
const product = 'example/product'
const disabled = 'version: 2\nupdates: []\n'
const fixtureManifest = 'packages/core/test/fixtures/dependencies/package.json'
await lifecycleFixtures(
  import.meta.path,
  root,
  'product Dependabot fixtures',
  (tmp, suite, env) => {
    const main = join(tmp, 'repo')
    let repo = main
    const expiry = new Date()
    expiry.setUTCDate(expiry.getUTCDate() + 30)
    function write(path: string, data: string | Uint8Array) {
      mkdirSync(dirname(join(repo, path)), { recursive: true })
      writeFileSync(join(repo, path), data)
    }
    function copyTree(cwd: string, paths: string[]) {
      for (const path of paths) {
        mkdirSync(dirname(join(cwd, path)), { recursive: true })
        cpSync(join(root, path), join(cwd, path), { recursive: true })
      }
    }
    function git(...args: string[]) {
      const result = run('git', args, { cwd: repo, env })
      assert.equal(result.code, 0, result.stderr)
      return chomp(result.stdout)
    }
    function commit(message: string) {
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-qm',
        message,
      )
    }
    const identity = (repository?: string) => ({ ...env, GITHUB_REPOSITORY: repository })
    function check(githubRepository: string | null = product, ...args: string[]) {
      return run('bun', [...flags, checker, ...args], {
        cwd: repo,
        env: identity(githubRepository ?? undefined),
        mergeOutput: true,
      })
    }
    function generate(githubRepository: string | null = product) {
      return run('bun', [...flags, generator], {
        cwd: repo,
        env: identity(githubRepository ?? undefined),
        mergeOutput: true,
      })
    }
    function pass(result: { code: number; stdout: string; stderr: string }) {
      assert.equal(result.code, 0, result.stdout + result.stderr)
    }
    function fail(result: { code: number; stdout: string }) {
      assert.notEqual(result.code, 0, result.stdout)
    }
    function branch(name: string, test: () => void) {
      const next = join(tmp, name)
      git('clone', '-q', '--no-hardlinks', main, next)
      repo = next
      try {
        test()
      } finally {
        repo = main
      }
    }
    function mergeKitManifest(path: string, content: string) {
      git('checkout', '-q', '--detach', base)
      write(path, content)
      git('add', path)
      commit('update inherited manifest')
      const upgradedBase = git('rev-parse', 'HEAD')
      git('checkout', '-q', '-')
      git(
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'merge',
        '--no-commit',
        '--no-ff',
        upgradedBase,
      )
      write(marker, `{"upstreamCommit":"${upgradedBase}"}\n`)
      git('add', marker)
      commit('merge Kit upgrade')
    }
    function exception(path: string) {
      write(
        exceptions,
        `${JSON.stringify({
          version: 1,
          exceptions: [
            {
              path,
              reason: 'fixture exception reason',
              owner: 'fixture',
              expires: expiry.toISOString().slice(0, 10),
              ticket: 'TEST-1',
              alternatives_considered: ['fixture'],
              why_not_alternative: 'fixture justification',
            },
          ],
        })}\n`,
      )
    }
    suite.test(
      'tracked Kit workspaces use only supported workspace patterns and dependency specs',
      () => {
        const indexedPolicy = run('git', ['show', `:${zones}`], { cwd: root, env })
        pass(indexedPolicy)
        assert.ok(indexedKitRegistryDependencyNames(root, JSON.parse(indexedPolicy.stdout)).length)
      },
    )
    copyTree(repo, [
      checker,
      shim,
      generator,
      renderer,
      zones,
      gateConfig,
      config,
      'scripts/kit/lib/physical-path.ts',
      ...appPolicy,
    ])
    const policy = JSON.parse(readFileSync(join(repo, zones), 'utf8'))
    policy.protected_files.push('apps/exact-listed/package.json')
    policy.omittable_apps = ['starter-web']
    write(zones, `${JSON.stringify(policy, null, 2)}\n`)
    for (const app of parseKitRoster(JSON.stringify(policy)).apps)
      write(`apps/${app}/package.json`, `${JSON.stringify({ name: `@kit/${app}` })}\n`)
    const omittedManifest = 'apps/starter-web/package.json'
    write(omittedManifest, '{"name":"@kit/starter-web","dependencies":{"omitted-only":"1.0.0"}}\n')
    write(
      'package.json',
      `${JSON.stringify({
        dependencies: { shared: '1.0.0' },
        devDependencies: { '@kit-dev/lint': '~2.0.0' },
        workspaces: { packages: ['apps/*', 'packages/*', 'tooling/explicit'] },
      })}\n`,
    )
    write(
      'apps/example-api/package.json',
      `${JSON.stringify({
        name: '@kit/example-api',
        dependencies: {
          shared: '1.0.0',
          '@kit/local': 'workspace:*',
          hono: '^4.13.21',
          JSONStream: '=1.0.0',
          '@_000407/singlish.js': '>=1.0.0',
        },
      })}\n`,
    )
    write(
      'packages/core/package.json',
      `${JSON.stringify({
        name: '@kit/core',
        optionalDependencies: {
          optional: ' 1.2.3-beta.1+build.2 ',
          less: '<2.0.0',
          'at-most': '<=2.0.0',
          more: '>1.0.0',
        },
        peerDependencies: { peer: '^1.0.0' },
      })}\n`,
    )
    write(
      fixtureManifest,
      '{"dependencies":{"fixture-only":"^1","fixture-catalog":"catalog:fixtures"}}\n',
    )
    write('packages/.hidden/package.json', '{"dependencies":{"hidden-only":"1.0.0"}}\n')
    write('apps/example-api/nested/package.json', '{"dependencies":{"nested-only":"1.0.0"}}\n')
    write(
      'tooling/explicit/package.json',
      '{"name":"@kit/explicit","dependencies":{"literal-only":"1.0.0"}}\n',
    )
    write('bun.lock', 'lock baseline\n')
    git('init', '-q')
    git('add', '.')
    commit('baseline')
    const base = git('rev-parse', 'HEAD')
    suite.test(
      'Kit identity allowed; Product identity without marker refused by checker and generator',
      () => {
        pass(check(kit))
        fail(check())
        fail(generate())
      },
    )
    write(marker, `{"upstreamCommit":"${base}"}\n`)
    write(
      'apps/product-api/package.json',
      '{"dependencies":{"shared":"1.0.0","product-only":"^3"}}\n',
    )
    write('apps/exact-listed/package.json', '{"dependencies":{"exact-listed-original":"^3"}}\n')
    git('add', '.')
    commit('product')
    suite.test(
      'checker permits legacy inherited scan; unknown identity and unstaged marker edits cannot generate',
      () => {
        pass(check())
        fail(generate(null))
        write(marker, `{"upstreamCommit": "${base}"}\n`)
        fail(generate())
        git('checkout', '--', marker)
      },
    )
    suite.test(
      'legacy Node entry yields the exact canonical Bun generator bytes accepted by the checker',
      () => {
        pass(generate())
        const generated = readFileSync(join(repo, config))
        write(config, `${git('show', `${base}:${config}`)}\n`)
        pass(run('node', [shim], { cwd: repo, env: identity(product) }))
        assert.deepEqual(readFileSync(join(repo, config)), generated)
        pass(check())
      },
    )
    suite.test('omitted manifests stay in inherited ignores', () => {
      branch('omitted-kit-app', () => {
        mergeKitManifest(
          'package.json',
          `${git('show', `${base}:package.json`).replace('"tooling/explicit"', '"tooling/*"')}\n`,
        )
        write(OMISSION_FILE, '{"version":1,"apps":["starter-web"]}\n')
        git('rm', '-q', '--', omittedManifest)
        git('add', OMISSION_FILE)
        commit('declare starter-web omitted')
        pass(check())
        const preflight = () => check(product, '--product-dependabot-preflight')
        pass(preflight())
        pass(generate())
        const generated = readFileSync(join(repo, config), 'utf8')
        assert.match(generated, /dependency-name: "omitted-only"/)
        assert.doesNotMatch(generated, /"\/apps\/starter-web"/)
        pass(check())
        write(
          omittedManifest,
          '{"name":"@kit/starter-web","dependencies":{"omitted-only":"2.0.0"}}\n',
        )
        git('add', omittedManifest)
        for (const result of [preflight(), generate(), check()]) {
          fail(result)
          assert.match(result.stdout, /starter-web: declared omitted but present/)
        }
        git('rm', '-qf', '--', omittedManifest)
        write(omittedManifest, '{"name":"@product/replacement"}\n')
        for (const result of [preflight(), generate(), check()]) {
          fail(result)
          assert.match(result.stdout, /starter-web: declared omitted but present/)
        }
        rmSync(join(repo, omittedManifest))
        git('rm', '-q', '--', 'apps/example-web/package.json')
        for (const result of [preflight(), generate(), check()]) {
          fail(result)
          assert.match(result.stdout, /example-web: undeclared omission/)
        }
      })
    })
    suite.test('an excepted carried manifest deletion still refuses Dependabot', () => {
      branch('deleted-carried-manifest', () => {
        pass(generate())
        const path = 'apps/example-api/nested/package.json'
        git('rm', '-q', '--', path)
        exception(path)
        for (const result of [
          check(product, '--product-dependabot-preflight'),
          generate(),
          check(),
        ]) {
          fail(result)
          assert.match(result.stdout, /protected Kit manifests must match the inherited baseline/)
        }
      })
    })
    const names = [
      '@_000407/singlish.js',
      '@kit-dev/lint',
      'JSONStream',
      'at-most',
      'hono',
      'less',
      'literal-only',
      'more',
      'omitted-only',
      'optional',
      'peer',
      'shared',
    ]
    const ignoreRules = names.map((name) => ({
      'dependency-name': name,
      'update-types': ['major', 'minor', 'patch'].map((type) => `version-update:semver-${type}`),
    }))
    suite.test('ignores cover registry names from Kit workspaces only', () => {
      const untracked = 'apps/example-web/untracked/package.json'
      write(untracked, '{"dependencies":{"untracked-only":"4.0.0"}}\n')
      assert.deepEqual(kitRegistryDependencyNames(repo, policy, base), names)
      rmSync(join(repo, untracked))
    })
    suite.test('Kit fixture manifests are still protected from Product changes', () => {
      branch('protected-fixture-manifest', () => {
        pass(generate())
        write(fixtureManifest, '{}\n')
        assert.throws(
          () => kitRegistryDependencyNames(repo, policy, base),
          /protected Kit manifests must match the inherited baseline/,
        )
      })
    })
    suite.test('Kit upgrade requires committing the regenerated scan', () => {
      branch('kit-ignore-refresh', () => {
        pass(generate())
        git('add', config)
        commit('canonical configuration')
        pass(check())
        mergeKitManifest(
          'apps/example-api/package.json',
          `${JSON.stringify({
            name: '@kit/example-api',
            dependencies: {
              shared: '1.0.0',
              '@kit/local': 'workspace:*',
              hono: '^4.13.21',
              JSONStream: '=1.0.0',
              '@_000407/singlish.js': '>=1.0.0',
              'new-shared': '^1.0.0',
            },
          })}\n`,
        )
        const stale = check()
        fail(stale)
        assert.match(stale.stdout, /content differs from canonical Product configuration/)
        pass(generate())
        assert.match(readFileSync(join(repo, config), 'utf8'), /dependency-name: "new-shared"/)
        git('add', config)
        commit('refresh inherited ignores')
        pass(check())
      })
    })
    for (const [caseName, data, diagnostic] of [
      ['json', '{', /cannot read Kit manifest packages\/core\/package.json/],
      ['workspace-name', '{}', /Kit workspace manifest packages\/core\/package.json has no name/],
      ['section', '{"name":"core","dependencies":[]}', /dependencies must be an object/],
      [
        'name',
        '{"name":"core","dependencies":{"bad name":"^1"}}',
        /invalid package name "bad name"/,
      ],
      ['wildcard', '{"name":"core","dependencies":{"*":"^1"}}', /invalid package name "\*"/],
      ['spec', '{"name":"core","peerDependencies":{"valid":1}}', /must have a string spec/],
    ] as const) {
      suite.test(`an inherited malformed manifest fails closed (${caseName})`, () => {
        branch(`malformed-kit-manifest-${caseName}`, () => {
          pass(generate())
          git('add', config)
          commit('canonical configuration')
          mergeKitManifest('packages/core/package.json', data)
          for (const result of [generate(), check()]) {
            fail(result)
            assert.match(result.stdout, diagnostic)
          }
        })
      })
    }
    suite.test('renderer rejects wildcard names even without manifest validation', () => {
      assert.throws(
        () => renderProductDependabot(['/apps/product-api'], ['*']),
        /expected sorted unique Kit dependency names/,
      )
    })
    const refusedSpecs = [
      'catalog:',
      'npm:x@^1.0.0',
      'github:o/r',
      'o/r',
      'file:./x',
      'https://x/y.tgz',
      'latest',
      '1.x',
      '>=1 <2',
      '1.2.3-beta.tar',
      'v2-tool.tgz',
      '2026-release.TAR.GZ',
    ]
    branch('indexed-invalid-matrix', () => {
      for (const spec of refusedSpecs) {
        suite.test(`unsupported dependency spec fails closed (${spec})`, () => {
          const path = 'packages/core/package.json'
          try {
            write(path, `${JSON.stringify({ name: '@kit/core', dependencies: { hono: spec } })}\n`)
            git('add', path)
            const diagnostic = `unsupported dependency spec in Kit workspace manifest ${path} dependencies: hono@${spec}; extend scripts/kit/lib/product-dependabot.ts`
            assert.throws(() => indexedKitRegistryDependencyNames(repo, policy), {
              message: diagnostic,
            })
          } finally {
            git('restore', '--staged', '--worktree', '--', path)
          }
        })
      }
      for (const pattern of ['./apps/*', '!packages/mcp', 'packages/**']) {
        suite.test(`unsupported workspace pattern fails closed (${pattern})`, () => {
          const path = 'package.json'
          try {
            write(path, `${JSON.stringify({ workspaces: [pattern] })}\n`)
            git('add', path)
            assert.throws(() => indexedKitRegistryDependencyNames(repo, policy), {
              message: `unsupported workspace pattern in package.json: ${JSON.stringify(pattern)}; extend scripts/kit/lib/product-dependabot.ts`,
            })
          } finally {
            git('restore', '--staged', '--worktree', '--', path)
          }
        })
      }
    })
    suite.test('staging a canonical repair cannot hide invalid committed configuration', () => {
      branch('committed-dependabot', () => {
        write(config, disabled)
        git('add', config)
        commit('invalid configuration')
        pass(generate())
        git('add', config)
        fail(check())
        commit('canonical configuration')
        pass(check())
      })
    })
    suite.test('changed inventory holds until its generated refresh is committed', () => {
      branch('inventory-refresh', () => {
        pass(generate())
        git('add', config)
        commit('canonical baseline')
        pass(check())
        write('apps/product-web/package.json', '{}\n')
        git('add', 'apps/product-web/package.json')
        pass(generate())
        git('add', config)
        fail(check())
        commit('refresh inventory')
        pass(check())
      })
    })
    suite.test(
      'local origin may satisfy checker but cannot supply GitHub identity to generator',
      () => {
        git('remote', 'add', 'origin', join(tmp, 'local-origin'))
        pass(check(null))
        fail(generate(null))
        git('remote', 'remove', 'origin')
      },
    )
    suite.test('real dependency guard self-test accepts generated Product config', () => {
      const guard = join(tmp, 'guard')
      copyTree(guard, [
        'scripts/kit/deps-guard',
        'scripts/kit/test-deps-guard.ts',
        'scripts/kit/resolve-tree-identity.ts',
        'scripts/kit/lib/product-declaration.ts',
        zones,
        gateConfig,
        'bunfig.toml',
        'package.json',
      ])
      for (const path of [marker, config]) {
        mkdirSync(dirname(join(guard, path)), { recursive: true })
        cpSync(join(repo, path), join(guard, path))
      }
      const result = run('git', ['init', '-q'], { cwd: guard, env })
      pass(result)
      const nested = run('bun', [...flags, 'scripts/kit/test-deps-guard.ts'], {
        cwd: guard,
        env: identity(product),
      })
      pass(nested)
      process.stdout.write(nested.stdout)
    })
    for (const location of ['worktree', 'index', 'committed']) {
      suite.test(`excepted zones policy cannot remove or exclude the trigger (${location})`, () => {
        branch(`policy-bypass-${location}`, () => {
          const policy = JSON.parse(readFileSync(join(repo, zones), 'utf8'))
          policy.protected_files = policy.protected_files.filter((path: string) => path !== config)
          policy.protected_files.push(`:(exclude)${config}`)
          write(zones, `${JSON.stringify(policy, null, 2)}\n`)
          exception(zones)
          if (location === 'committed') {
            write(config, 'version: 2\nupdates:\n  - package-ecosystem: bun\n    directory: /\n')
            git('add', zones, exceptions, config)
            commit('attempt policy bypass')
          } else {
            write(config, disabled)
            if (location === 'index') {
              git('add', config)
              write(config, `${git('show', `${base}:${config}`)}\n`)
            }
          }
          const result = check()
          fail(result)
          assert.ok(
            result.stdout.includes(`untrusted Product Dependabot policy ${zones}`),
            result.stdout,
          )
        })
      })
    }
    suite.test('alternate Dependabot filename forbidden even with an active exception', () => {
      write(alternateConfig, disabled)
      git('add', alternateConfig)
      exception(alternateConfig)
      fail(check())
      fail(generate())
      git('rm', '--cached', '-q', '--', alternateConfig)
      rmSync(join(repo, alternateConfig))
      rmSync(join(repo, exceptions))
    })
    for (const path of [renderer, ...appPolicy, zones]) {
      suite.test(`excepted policy is still untrusted, before loading it: ${path}`, () => {
        exception(path)
        appendFileSync(
          join(repo, path),
          path === zones ? '\n ' : '\nthrow new Error("modified renderer ran before preflight")\n',
        )
        const checked = check()
        fail(checked)
        assert.match(checked.stdout, /untrusted Product Dependabot policy/)
        assert.doesNotMatch(checked.stdout, /modified renderer ran before preflight/)
        const result = generate()
        fail(result)
        assert.ok(
          result.stdout.includes(`untrusted Product Dependabot policy ${path}:`),
          result.stdout,
        )
        assert.doesNotMatch(result.stdout, /modified renderer ran before preflight/)
        git('checkout', '--', path)
        rmSync(join(repo, exceptions))
      })
    }
    suite.test('an ignored sibling with another extension never replaces a policy module', () => {
      const decoys = ['scripts/kit/resolve-tree-identity.jsx', 'scripts/kit/lib/jsonc-strict.jsx']
      appendFileSync(join(repo, '.git/info/exclude'), `${decoys.map((d) => `/${d}`).join('\n')}\n`)
      for (const decoy of decoys)
        write(decoy, 'throw new Error("decoy policy module loaded")\nexport {}\n')
      const preflight = check(product, '--product-dependabot-preflight')
      const result = generate()
      for (const decoy of decoys) rmSync(join(repo, decoy))
      for (const run of [preflight, result]) {
        pass(run)
        assert.doesNotMatch(run.stdout + run.stderr, /decoy policy module loaded/)
      }
    })
    suite.test('renaming a protected manifest cannot hide ownership drift', () => {
      mkdirSync(join(repo, 'apps/product-rename'))
      git('mv', 'packages/core/package.json', 'apps/product-rename/package.json')
      exception('packages/core/package.json')
      fail(generate())
      git('mv', 'apps/product-rename/package.json', 'packages/core/package.json')
      rmSync(join(repo, exceptions))
    })
    suite.test('documented example equals the renderer output', () => {
      assert.equal(
        readFileSync(join(root, 'docs/kit/templates/product-dependabot.example.yml'), 'utf8'),
        renderProductDependabot(
          ['/apps/product-api', '/apps/product-web'],
          ['@types/node', 'hono'],
        ),
      )
    })
    write('apps/product-api/package.json', '{"dependencies":{"shared":"1.1.0"}}\n')
    write('bun.lock', 'lock shared update\n')
    suite.test('incomplete history refused by checker and generator', () => {
      const shallow = join(tmp, 'shallow')
      git('clone', '-q', '--depth=1', `file://${repo}`, shallow)
      repo = shallow
      try {
        fail(check())
        fail(generate())
      } finally {
        repo = main
      }
    })
    suite.test(
      'Product bump and shared lock change allowed; protected manifest changes refused',
      () => {
        pass(check())
        write('packages/core/package.json', '{"dependencies":{"shared":"1.1.0"}}\n')
        fail(check())
        fail(generate())
        git('checkout', '--', 'packages/core/package.json')
      },
    )
    const valid = readFileSync(join(repo, config))
    suite.test('canonical working scan cannot hide a disabled staged configuration', () => {
      write(config, disabled)
      git('add', config)
      write(config, valid)
      fail(check())
      git('restore', '--staged', config)
      pass(check())
    })
    suite.test(
      'disabled and broadened working scans refused; generator repairs disabled scan',
      () => {
        write(config, disabled)
        fail(check())
        pass(generate())
        appendFileSync(
          join(repo, config),
          '\n  - package-ecosystem: github-actions\n    directory: /\n',
        )
        fail(check())
        write(config, valid)
      },
    )
    suite.test('new staged Product app invalidates old scan until canonical regeneration', () => {
      write('apps/product-web/package.json', '{"dependencies":{"product-only":"2","shared":"1"}}\n')
      git('add', 'apps/product-web/package.json')
      fail(check())
      pass(generate())
      pass(check())
      const { updates } = Bun.YAML.parse(readFileSync(join(repo, config), 'utf8')) as {
        updates: { groups: object; [key: string]: unknown }[]
      }
      assert.equal(updates.length, 1)
      const [update] = updates
      assert.equal(update['package-ecosystem'], 'bun')
      // A singular directory or "/" would expose the root manifest (ADR-0009 D3).
      assert.equal('directory' in update, false)
      assert.deepEqual(update.directories, ['/apps/product-api', '/apps/product-web'])
      assert.deepEqual(Object.keys(update.groups), ['bun-dependencies', 'better-auth', 'vitest'])
      assert.deepEqual(update.ignore, ignoreRules)
    })
    suite.test('exact protected_files entry stays unscanned but allows Product edits', () => {
      const path = 'apps/exact-listed/package.json'
      write(path, '{"dependencies":{"exact-listed-product":"^3"}}\n')
      git('add', path)
      const dirs = productManifestDirectories(repo, policy)
      assert.deepEqual(dirs, ['/apps/product-api', '/apps/product-web'])
      pass(generate())
      const generated = readFileSync(join(repo, config), 'utf8')
      assert.doesNotMatch(generated, /"\/apps\/exact-listed"/)
      assert.doesNotMatch(generated, /dependency-name: "exact-listed-product"/)
      pass(check())
    })
    suite.test('symlink Dependabot config refused by checker and generator', () => {
      const target = join(tmp, 'target')
      renameSync(join(repo, config), target)
      symlinkSync(target, join(repo, config))
      fail(check())
      fail(generate())
      rmSync(join(repo, config))
      cpSync(target, join(repo, config))
    })
    suite.test('bad and missing inheritance refs refused by checker and generator', () => {
      write(marker, `{"upstreamCommit":"${'0'.repeat(40)}"}\n`)
      fail(check())
      fail(generate())
      rmSync(join(repo, marker))
      fail(check())
      fail(generate())
    })
    suite.test('Kit may change its own manifests with its own identity and no marker', () => {
      write('packages/core/package.json', '{}')
      pass(check(kit))
    })
  },
)
