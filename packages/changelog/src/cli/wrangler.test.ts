import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runChangelogMedia } from './changelog-media'
import { resolveWrangler } from './wrangler'

let tree: string
let workspace: string
let app: string
let config: string

beforeEach(async () => {
  tree = await mkdtemp(join(tmpdir(), 'kit-wrangler-'))
  workspace = join(tree, 'workspace')
  app = join(workspace, 'apps', 'api')
  config = join(app, 'wrangler.toml')
  await mkdir(app, { recursive: true })
  await writeLock(workspace, ['', 'apps/api'])
  await writeFile(join(app, 'package.json'), JSON.stringify({ devDependencies: { wrangler: '*' } }))
  await writeFile(config, '')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(tree, { force: true, recursive: true })
})

async function install(modules: string, bin: string | Record<string, string>) {
  const root = join(modules, 'wrangler')
  await mkdir(join(root, 'bin'), { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'wrangler', bin }))
  const script = join(root, 'bin', 'cli.js')
  await writeFile(script, '')
  return script
}

function fixture() {
  const stderr = vi.fn()
  const run = vi.fn().mockResolvedValue({ status: 0, output: '' })
  return {
    stderr,
    run,
    invoke: () =>
      runChangelogMedia(['--bucket', 'demo', '--remote', '--config', config, 'demo.gif'], {
        read: async () => Uint8Array.of(71, 73, 70, 56, 57, 97),
        resolveWrangler: (configPath) => resolveWrangler(configPath, JSON.parse),
        run,
        stdout: vi.fn(),
        stderr,
      }),
  }
}

describe('workspace Wrangler', () => {
  it('ignores a Wrangler installation available only through NODE_PATH', async () => {
    const global = join(tree, 'global')
    const bin = await install(global, 'bin/cli.js')
    vi.stubEnv('NODE_PATH', global)
    // A fresh Node process sees NODE_PATH; the workspace-only resolver must still reject it.
    const resolver = new URL('./wrangler.ts', import.meta.url).href
    expect(
      execFileSync(
        process.execPath,
        [
          '--disable-warning=ExperimentalWarning',
          '--experimental-strip-types',
          '--input-type=module',
          '-e',
          `import { createRequire } from 'node:module';
           import { resolveWrangler } from ${JSON.stringify(resolver)};
           const dir = ${JSON.stringify(app)};
           console.log(createRequire(dir + '/noop.js').resolve('wrangler/package.json'));
           try {
             await resolveWrangler(${JSON.stringify(config)}, JSON.parse);
             process.exitCode = 2;
           } catch (error) {
             if (!error.message.includes('Wrangler is not installed in')) throw error;
           }`,
        ],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe(join(bin, '..', '..', 'package.json'))
    await expectMissing()
  })

  it('rejects a PATH-only Wrangler without running it', async () => {
    const global = join(tree, 'global')
    await mkdir(global)
    const command = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
    await writeFile(join(global, command), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    vi.stubEnv('PATH', [global, process.env.PATH].join(delimiter))
    await expectMissing()
  })

  it('ignores installations above the proven workspace', async () => {
    await install(join(tree, 'node_modules'), 'bin/cli.js')
    await expectMissing()
  })

  it('ignores an intermediate install, then prefers an App install over a hoisted one', async () => {
    await install(join(dirname(app), 'node_modules'), 'bin/cli.js')
    await expectMissing()
    const hoisted = await install(join(workspace, 'node_modules'), 'bin/cli.js')
    await expectBin(await realpath(hoisted))
    const local = await install(join(app, 'node_modules'), 'bin/cli.js')
    await expectBin(await realpath(local))
  })

  it.each([[], ['apps/other']].map((members) => [members] as const))(
    'does not borrow Wrangler when installed member paths are %j',
    async (members) => {
      await writeLock(workspace, ['', ...members])
      await install(join(workspace, 'node_modules'), 'bin/cli.js')
      await expectRefusal(/Bun did not install this App as a workspace member: apps\/api/)
      const local = await install(join(app, 'node_modules'), 'bin/cli.js')
      await expectBin(await realpath(local))
    },
  )

  it('stops at the nearest regular lock even when it does not list the App', async () => {
    await writeLock(dirname(app), ['', 'other'])
    await install(join(workspace, 'node_modules'), 'bin/cli.js')
    await expectRefusal(/Bun did not install this App as a workspace member: api is not listed in/)
  })

  it('ignores a directory named bun.lock and continues to the nearest regular lock', async () => {
    await mkdir(join(dirname(app), 'bun.lock'))
    const bin = await install(join(workspace, 'node_modules'), 'bin/cli.js')
    await expectBin(await realpath(bin))
  })

  it.each(['bun.lockb', 'missing'])(
    'does not borrow Wrangler without a text lock (%s)',
    async (name) => {
      await rm(join(workspace, 'bun.lock'))
      if (name === 'bun.lockb') await writeFile(join(workspace, name), 'binary')
      await writeLock(app, [''])
      await writeFile(join(workspace, 'package.json'), '{"workspaces":["apps/api"]}')
      await install(join(workspace, 'node_modules'), 'bin/cli.js')
      await expectRefusal(/no ancestor has a regular bun\.lock; run bun install/)
    },
  )

  it.each(['{', '{"workspaces":[]}', '{}'])(
    'fails closed on malformed bun.lock (%s)',
    async (text) => {
      await writeFile(join(workspace, 'bun.lock'), text)
      await install(join(workspace, 'node_modules'), 'bin/cli.js')
      await expectRefusal(/Invalid workspace lockfile .*bun\.lock/)
    },
  )

  it('reads Bun JSONC trailing commas and preserves punctuation in workspace keys', async () => {
    const specialApp = join(dirname(app), 'api,}')
    await mkdir(specialApp)
    const specialConfig = join(specialApp, 'wrangler.toml')
    await writeFile(specialConfig, '')
    await writeFile(join(specialApp, 'package.json'), '{"devDependencies":{"wrangler":"*"}}')
    await writeFile(
      join(workspace, 'bun.lock'),
      '{"workspaces":{"apps/api,}":{"name":"has,] punctuation",},},}',
    )
    const bin = await install(join(workspace, 'node_modules'), 'bin/cli.js')
    const resolver = new URL('./wrangler.ts', import.meta.url).href
    const script = `import { resolveWrangler } from ${JSON.stringify(resolver)};
      console.log((await resolveWrangler(${JSON.stringify(specialConfig)}, Bun.JSONC.parse)).bin);`
    const actual = execFileSync('bun', ['-e', script], { encoding: 'utf8' }).trim()
    expect(actual).toBe(await realpath(bin))
  })

  it('resolves the same workspace when the config is reached via an App alias', async () => {
    const alias = join(tree, 'alias')
    await symlink(app, alias, 'junction')
    config = join(alias, 'wrangler.toml')
    const bin = await install(join(workspace, 'node_modules'), 'bin/cli.js')
    await expectBin(await realpath(bin))
  })

  it.skipIf(process.platform === 'win32')(
    'uses the Wrangler, config and cwd of a config-file symlink target',
    async () => {
      const other = join(dirname(app), 'other')
      const target = join(other, 'wrangler.toml')
      await install(join(app, 'node_modules'), 'bin/cli.js')
      const rightBin = await install(join(other, 'node_modules'), 'bin/cli.js')
      await writeFile(join(other, 'package.json'), '{"devDependencies":{"wrangler":"*"}}')
      await writeFile(target, '')
      await rm(config)
      await symlink(target, config)
      await expectBin(await realpath(rightBin), await realpath(target))
    },
  )

  it('refuses Wrangler when only the workspace manifest declares it', async () => {
    const manifest = join(app, 'package.json')
    await writeFile(manifest, '{}')
    await writeFile(join(workspace, 'package.json'), '{"devDependencies":{"wrangler":"*"}}')
    await install(join(workspace, 'node_modules'), 'bin/cli.js')
    await expectRefusal(`${manifest} does not declare wrangler`)
  })

  it('reports invalid manifest and bin diagnostics instead of asking for installation', async () => {
    const bin = await install(join(app, 'node_modules'), 'bin/cli.js')
    const manifest = join(dirname(dirname(bin)), 'package.json')
    await writeFile(manifest, '[')
    await expectRefusal(/Invalid manifest.*package\.json/)
    await writeFile(manifest, '{"bin":{}}')
    await expectRefusal(/Invalid Wrangler bin.*package\.json/)
  })

  it('refuses an installation symlink that resolves outside the workspace', async () => {
    const bin = await install(join(tree, 'global'), 'bin/cli.js')
    await linkIntoApp(dirname(dirname(bin)))
    await expectRefusal(/resolves outside the workspace/)
  })

  it.skipIf(process.platform === 'win32')(
    'refuses a bin symlink escaping its package',
    async () => {
      const bin = await install(join(app, 'node_modules'), 'bin/cli.js')
      const outside = join(workspace, 'untrusted.js')
      await writeFile(outside, '')
      await rm(bin)
      await symlink(outside, bin)
      await expectRefusal(/Wrangler bin bin\/cli\.js resolves outside/)
    },
  )

  it('executes the canonical bin from a Bun store link for both calls', async () => {
    const store = join(workspace, 'node_modules', '.bun', 'wrangler@4', 'node_modules')
    const bin = await install(store, { wrangler: './bin/cli.js' })
    await linkIntoApp(dirname(dirname(bin)))
    await expectBin(await realpath(bin))
  })

  it.each(['dependencies', 'devDependencies', 'optionalDependencies'])(
    'finds the App manifest above a nested config and accepts %s',
    async (field) => {
      await writeFile(join(app, 'package.json'), JSON.stringify({ [field]: { wrangler: '*' } }))
      const nested = join(app, 'config')
      await mkdir(nested)
      config = join(nested, 'wrangler.toml')
      await writeFile(config, '')
      const bin = await install(join(workspace, 'node_modules'), 'bin/cli.js')
      await expectBin(await realpath(bin))
    },
  )

  it.each(['bin/cli.js', { wrangler: './bin/cli.js' }])(
    'uses the resolved workspace bin for both the preflight and upload (%j)',
    async (manifestBin) => {
      const bin = await install(join(workspace, 'node_modules'), manifestBin)
      await expectBin(await realpath(bin))
    },
  )
})

async function writeLock(dir: string, members: string[]) {
  const workspaces = Object.fromEntries(members.map((member) => [member, {}]))
  await writeFile(join(dir, 'bun.lock'), JSON.stringify({ workspaces }))
}

async function linkIntoApp(packageRoot: string) {
  const modules = join(app, 'node_modules')
  await mkdir(modules)
  await symlink(packageRoot, join(modules, 'wrangler'), 'junction')
}

async function expectMissing() {
  await expectRefusal(/Wrangler is not installed in .*; run bun install/)
}

async function expectRefusal(reason: string | RegExp) {
  const { invoke, run, stderr } = fixture()
  expect(await invoke()).toBe(1)
  expect(run).not.toHaveBeenCalled()
  expect(String(stderr.mock.calls[0]?.[0])).toMatch(reason)
  expect(stderr).toHaveBeenCalledTimes(1)
}

async function expectBin(bin: string, canonicalConfig?: string) {
  const { invoke, run } = fixture()
  run.mockResolvedValueOnce({ status: 0, output: "Basin Catalog is not enabled for bucket 'demo'" })
  expect(await invoke()).toBe(0)
  const target = canonicalConfig ?? (await realpath(config))
  for (const [request] of run.mock.calls) {
    expect(request.cwd).toBe(dirname(target))
    expect(request.args[request.args.indexOf('--config') + 1]).toBe(target)
  }
  expect(run.mock.calls.map(([request]) => [request.command, ...request.args.slice(0, 5)])).toEqual(
    [
      ['node', bin, 'r2', 'bucket', 'catalog', 'get'],
      ['node', bin, 'r2', 'object', 'put', expect.stringMatching(/^demo\/changelog\//)],
    ],
  )
}
