// Deliberately separate from validate:full: the generator itself runs that gate.
// Optional: --real-origin owner/repo proves gh against an existing accessible repo.
import assert from 'node:assert/strict'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { supplyIdentity } from './lib/create-product-identity-fixture'
import { CommandFailure, gateFlags, productCommands, readUtf8 } from './lib/create-product-process'
import { hermeticGitEnv } from './lib/hermetic-git'
import { checkProductMigrations } from './lib/product-migrations'
import { tempDir } from './lib/self-test'

const root = resolve(import.meta.dir, '../..')
const parent = 'https://github.com/go-silex/unkillable-kit.git'
const skipDisclosure = /gh.*(not configured|not set)/i
const poisonPaths = ['.dev.vars', '.env', '.turbo/create-product-poison']
const poison = 'KIT_COPY_POISON=starter-'
const scanPaths = [
  'apps/sample-api',
  'apps/sample-web',
  'scripts/product',
  'config/product',
  'docs/product',
]
const realGhNotRun =
  'Real gh default proof not run: supply --real-origin owner/repo for an accessible existing repository.'

async function smoke(realOrigin?: string) {
  const tmp = resolve(tempDir('create-product-smoke-'))
  const commands = productCommands(true)
  try {
    const env: NodeJS.ProcessEnv = {
      ...hermeticGitEnv({ ...process.env, XDG_RUNTIME_DIR: tmp }),
      GIT_AUTHOR_NAME: 'Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'Fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    }
    delete env.GITHUB_REPOSITORY
    if (!realOrigin) env.GIT_ALLOW_PROTOCOL = 'file'
    const git = (cwd: string, ...args: string[]) => commands.text('git', args, { cwd, env })
    const noOutput = { env, quiet: true }
    const source = await git(root, 'rev-parse', '--verify', 'HEAD^{commit}')
    console.log(`create-product smoke source: ${source}`)
    async function clone(label: string) {
      const tree = join(tmp, label)
      await commands.checked(
        'git',
        ['clone', '-q', '--no-checkout', '--no-hardlinks', root, tree],
        { env },
      )
      const object = await commands.run('git', ['cat-file', '-e', `${source}^{commit}`], {
        cwd: tree,
        env,
      })
      assert.equal(object.code, 0, 'source commit no longer available in clone')
      await git(tree, 'checkout', '-q', '--detach', source)
      await git(tree, 'remote', 'set-url', 'origin', parent)
      await git(tree, 'update-ref', 'refs/remotes/origin/main', source)
      return tree
    }
    const createArgs = (origin: string, options: string[]) => [
      ...gateFlags,
      'scripts/kit/create-product.ts',
      'sample',
      '--origin',
      origin,
      '--accept-parent-origin',
      '--commit',
      ...options,
    ]
    async function runCase(label: string, origin: string, real: boolean, flags: string[] = []) {
      const tree = await clone(label)
      const base = await git(tree, 'rev-parse', 'HEAD')
      async function plantPoison() {
        // Ignored local files must never be copied, even if the Product path is ignored too.
        for (const kind of ['api', 'web', 'web-shell']) {
          mkdirSync(join(tree, `apps/starter-${kind}/.turbo`), { recursive: true })
          for (const path of poisonPaths) {
            writeFileSync(join(tree, `apps/starter-${kind}`, path), `${poison}${kind}\n`)
            const ignored = await commands.run(
              'git',
              ['check-ignore', '-q', `apps/starter-${kind}/${path}`],
              { cwd: tree, env },
            )
            assert.equal(ignored.code, 0, `${label} fixture is not ignored: ${kind}/${path}`)
          }
        }
        assert.equal(
          await git(tree, 'status', '--porcelain', '--untracked-files=all'),
          '',
          `${label} poison fixture dirtied the checkout`,
        )
      }
      await plantPoison()
      const log = join(tmp, `${label}.log`)
      const tee = createWriteStream(log)
      try {
        await Promise.all([
          commands.checked(
            'bun',
            createArgs(origin, [...(real ? [] : ['--skip-gh-default']), ...flags]),
            { cwd: tree, env, tee },
          ),
          finished(tee),
        ])
      } finally {
        tee.destroy()
      }
      assert.equal(
        await git(tree, 'remote', 'get-url', 'upstream'),
        parent,
        `${label} upstream fetch`,
      )
      assert.equal(
        await git(tree, 'remote', 'get-url', '--push', 'upstream'),
        'no_push',
        `${label} upstream push`,
      )
      assert.equal(
        await git(tree, 'remote', 'get-url', 'origin'),
        `https://github.com/${origin}.git`,
        `${label} origin`,
      )
      if (real) {
        assert.equal(
          await commands.text('gh', ['repo', 'set-default', '--view'], { cwd: tree, env }),
          origin,
          'real gh default view',
        )
        assert.equal(
          await git(tree, 'config', '--local', '--get', 'remote.origin.gh-resolved'),
          'base',
          'real gh config',
        )
      } else {
        const ghDefault = await commands.run(
          'git',
          ['config', '--local', '--get', 'remote.origin.gh-resolved'],
          { cwd: tree, ...noOutput },
        )
        assert.equal(ghDefault.code, 1, `${label} fake gh default`)
        assert.match(
          readFileSync(log).toString('latin1'),
          skipDisclosure,
          `${label} missing skip disclosure`,
        )
      }
      assert.equal(
        await git(tree, 'rev-list', '--count', `${base}..HEAD`),
        '2',
        `${label} must make exactly two commits`,
      )
      const first = await git(tree, 'rev-parse', 'HEAD^1')
      assert.equal(await git(tree, 'rev-parse', `${first}^1`), base, `${label} parent lineage`)
      assert.equal(
        await git(tree, 'log', '-1', '--format=%s', first),
        'chore(product): pin kit inheritance',
        `${label} inheritance commit`,
      )
      assert.equal(
        await git(tree, 'log', '-1', '--format=%s', 'HEAD'),
        'chore(product): bootstrap sample apps',
        `${label} bootstrap commit`,
      )
      assert.equal(
        JSON.parse(readUtf8(join(tree, 'config/product/inheritance.json'))).upstreamCommit,
        base,
        `${label} inheritance pin`,
      )
      const marker = await commands.run(
        'git',
        ['cat-file', '-e', `${first}:config/product/inheritance.json`],
        { cwd: tree, env },
      )
      assert.equal(marker.code, 0, `${label} uncommitted inheritance`)
      assert.ok(
        (await git(tree, 'show', `${first}:.dev/stack.yml`))
          .split('\n')
          .includes('  component: sample'),
        `${label} inheritance commit did not set the Product release component`,
      )
      function checkApps() {
        assert.ok(
          statSync(join(tree, 'apps/sample-api/package.json'), { throwIfNoEntry: false })?.isFile(),
          `${label} missing API`,
        )
        assert.ok(
          !existsSync(join(tree, 'apps/sample-api/src/test/d1-budgets')),
          `${label} copied Kit-only D1 route budgets`,
        )
        for (const kind of ['web', 'mcp']) {
          const app = join(tree, `apps/sample-${kind}`)
          if (flags.some((flag) => flag.startsWith(`--${kind}`)))
            assert.ok(
              statSync(join(app, 'package.json'), { throwIfNoEntry: false })?.isFile(),
              `${label} missing ${kind === 'mcp' ? 'MCP' : kind}`,
            )
          else assert.ok(!existsSync(app), `${label} unexpected ${kind === 'mcp' ? 'MCP' : kind}`)
        }
        const shell = existsSync(join(tree, 'apps/sample-web/src/identity/identity.ts'))
        assert.equal(shell, flags.includes('--web-shell'), `${label} web starter`)
      }
      checkApps()
      // The generator already ran the identity check; prove the choice reached the Product and its App.
      const name = flags.includes('--design') ? 'Northstar' : 'sample'
      assert.match(
        readUtf8(join(tree, 'config/product/identity/DESIGN.md')),
        new RegExp(`^name: "?${name}"?$`, 'm'),
        `${label} identity source`,
      )
      if (flags.includes('--web-shell')) {
        const app = join(tree, 'apps/sample-web')
        const module = readUtf8(join(app, 'src/identity/visual-identity.generated.ts'))
        assert.ok(module.includes(`displayName: '${name}'`), `${label} identity output`)
        assert.ok(
          readUtf8(join(app, 'src/identity/identity.ts')).includes("theme: 'sample-web.theme'"),
          `${label} storage keys`,
        )
        assert.equal(
          existsSync(join(app, 'public/visual-identity/logo.svg')),
          flags.includes('--skin'),
          `${label} Skin assets`,
        )
      }
      async function checkPoison() {
        for (const kind of ['api', 'web']) {
          const app = join(tree, `apps/sample-${kind}`)
          if (!statSync(app, { throwIfNoEntry: false })?.isDirectory()) continue
          for (const path of poisonPaths)
            assert.ok(
              !existsSync(join(app, path)),
              `${label} copied ignored starter file: ${kind}/${path}`,
            )
          const result = await commands.run('grep', ['-rFl', '--', poison, app], {
            cwd: tree,
            env,
            capture: true,
          })
          assert.notEqual(result.code, 0, `${label} copied starter poison into Product files`)
          assert.equal(result.code, 1, `${label} could not scan Product files for poison`)
        }
        for (const revision of [
          ['-e', poison, 'HEAD'],
          ['--cached', '-e', poison],
        ]) {
          const result = await commands.run(
            'git',
            ['grep', '-Fq', ...revision, '--', ...scanPaths],
            { cwd: tree, env },
          )
          assert.notEqual(result.code, 0, `${label} committed or staged starter poison`)
          assert.equal(result.code, 1, `${label} could not scan commit or index for poison`)
        }
      }
      await checkPoison()
      await checkProductMigrations(tree, 'apps/sample-api', join(tmp, `${label}-schema`), (args) =>
        commands.checked('bun', args, { cwd: tree, env }),
      )
      // Path-mode dogfood exercises the actual generated Product, not a hand-planted fixture.
      await commands.checked(
        'bun',
        [...gateFlags, 'scripts/kit/dogfood-zero-edit.ts', '--generated-product', tree],
        { cwd: tree, env },
      )
    }
    await runCase('api', 'example/sample-api', false)
    const supplied = supplyIdentity(join(tmp, 'supplied'))
    const design = ['--design', supplied.design]
    const skin = ['--skin', supplied.skin, '--skin-adapter', supplied.adapter]
    await runCase('api-skin', 'example/sample-api-skin', false, skin)
    await runCase('web', 'example/sample-web', false, ['--web', ...design])
    await runCase('web-shell', 'example/sample-web-shell', false, ['--web-shell'])
    await runCase('web-shell-skin', 'example/sample-web-shell-skin', false, [
      '--web-shell',
      ...design,
      ...skin,
    ])
    await runCase('mcp', 'example/sample-mcp', false, ['--mcp'])
    const failure = await clone('gh-failure')
    const bin = join(tmp, 'bin')
    mkdirSync(bin)
    writeFileSync(
      join(bin, 'gh'),
      '#!/usr/bin/env bash\necho "fixture: repository cannot be resolved" >&2\nexit 1\n',
      { mode: 0o755 },
    )
    const base = await git(failure, 'rev-parse', 'HEAD')
    const refused = await commands.run('bun', createArgs('example/unresolvable', []), {
      cwd: failure,
      quiet: true,
      env: { ...env, PATH: `${bin}:${env.PATH}` },
    })
    if (refused.code >= 128) throw new CommandFailure(refused.code)
    assert.notEqual(refused.code, 0, 'gh failure was accepted')
    assert.equal(
      await git(failure, 'remote', 'get-url', '--push', 'upstream'),
      'no_push',
      'gh failure lost upstream protection',
    )
    assert.equal(
      await git(failure, 'remote', 'get-url', 'origin'),
      'https://github.com/example/unresolvable.git',
      'gh failure lost Product origin',
    )
    assert.ok(
      (await git(failure, 'rev-parse', 'HEAD')) === base &&
        !existsSync(join(failure, 'config/product/inheritance.json')),
      'gh failure wrote Product files',
    )
    const ghDefault = await commands.run(
      'git',
      ['config', '--local', '--get', 'remote.origin.gh-resolved'],
      { cwd: failure, ...noOutput },
    )
    assert.equal(ghDefault.code, 1, 'gh failure faked default')
    await runCase('all', 'example/sample-all', false, ['--web', '--mcp'])
    if (realOrigin) await runCase('real-gh', realOrigin, true)
    else console.log(realGhNotRun)
    console.log('create-product generator output smoke passed')
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true })
    } finally {
      commands.close()
    }
  }
}

const args = process.argv.slice(2)
if (
  args.length &&
  (args.length !== 2 ||
    args[0] !== '--real-origin' ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(args[1]))
) {
  console.error(
    `Usage: bun ${gateFlags.join(' ')} scripts/kit/smoke-create-product.ts [--real-origin owner/repo]`,
  )
  process.exitCode = 2
} else {
  try {
    await smoke(args[1])
  } catch (error) {
    if (!(error instanceof CommandFailure))
      console.error(`FAIL: ${error instanceof Error ? error.message : error}`)
    process.exitCode = error instanceof CommandFailure ? error.code : 1
  }
}
