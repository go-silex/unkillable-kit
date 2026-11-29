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
  await writeWorkspace(workspace, ['apps/api'])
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
        resolveWrangler,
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
           if (await resolveWrangler(dir) !== undefined) process.exit(2);`,
        ],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe(join(bin, '..', '..', 'package.json'))
    const { invoke, run, stderr } = fixture()
    expect(await invoke()).toBe(1)
    expect(run).not.toHaveBeenCalled()
    expect(stderr).toHaveBeenCalledWith(
      `Wrangler is not installed for ${config}; run bun install\n`,
    )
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

  it.each([{ workspaces: ['apps/other'] }, { workspaces: ['apps/*', '!apps/api'] }, {}])(
    'does not borrow Wrangler from an unrelated workspace (%j)',
    async (manifest) => {
      await writeFile(join(workspace, 'package.json'), JSON.stringify(manifest))
      await mkdir(join(workspace, 'bun.lock'))
      await install(join(workspace, 'node_modules'), 'bin/cli.js')
      await expectMissing()
      const local = await install(join(app, 'node_modules'), 'bin/cli.js')
      await expectBin(await realpath(local))
    },
  )

  it('stops at the nearest workspace even when it does not list the App', async () => {
    await writeWorkspace(dirname(app), ['other'])
    await install(join(workspace, 'node_modules'), 'bin/cli.js')
    await expectMissing()
  })

  it.each(['apps/*', 'apps/ap?', './apps/api/', 'apps/**'])(
    'borrows only from a workspace whose glob matches (%s)',
    async (pattern) => {
      await writeWorkspace(workspace, [pattern])
      const bin = await install(join(workspace, 'node_modules'), 'bin/cli.js')
      await expectBin(await realpath(bin))
    },
  )

  it('matches a globstar across segments in the packages array', async () => {
    await writeWorkspace(tree, { packages: ['workspace/**'] })
    await rm(join(workspace, 'package.json'))
    const bin = await install(join(tree, 'node_modules'), 'bin/cli.js')
    await expectBin(await realpath(bin))
  })

  it('resolves the same workspace when the config is reached via an App alias', async () => {
    const alias = join(tree, 'alias')
    await symlink(app, alias, 'junction')
    config = join(alias, 'wrangler.toml')
    const bin = await install(join(workspace, 'node_modules'), 'bin/cli.js')
    await expectBin(await realpath(bin))
  })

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
    await expectRefusal(/node_modules[/\\]wrangler resolves outside the workspace/)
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

async function writeWorkspace(dir: string, workspaces: string[] | { packages: string[] }) {
  await writeFile(join(dir, 'package.json'), JSON.stringify({ workspaces }))
}

async function linkIntoApp(packageRoot: string) {
  const modules = join(app, 'node_modules')
  await mkdir(modules)
  await symlink(packageRoot, join(modules, 'wrangler'), 'junction')
}

async function expectMissing() {
  await expectRefusal(`Wrangler is not installed for ${config}; run bun install`)
}

async function expectRefusal(reason: string | RegExp) {
  const { invoke, run, stderr } = fixture()
  expect(await invoke()).toBe(1)
  expect(run).not.toHaveBeenCalled()
  expect(String(stderr.mock.calls[0]?.[0])).toMatch(reason)
  expect(stderr).toHaveBeenCalledTimes(1)
}

async function expectBin(bin: string) {
  const { invoke, run } = fixture()
  run.mockResolvedValueOnce({ status: 0, output: "Basin Catalog is not enabled for bucket 'demo'" })
  expect(await invoke()).toBe(0)
  expect(run.mock.calls.map(([request]) => [request.command, ...request.args.slice(0, 5)])).toEqual(
    [
      ['node', bin, 'r2', 'bucket', 'catalog', 'get'],
      ['node', bin, 'r2', 'object', 'put', expect.stringMatching(/^demo\/changelog\//)],
    ],
  )
}
