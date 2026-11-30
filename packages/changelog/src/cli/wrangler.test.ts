import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runChangelogMedia } from './changelog-media'
import { resolveWrangler } from './wrangler'

let tree: string
let workspace: string
let app: string
let config: string

beforeEach(async () => {
  tree = await realpath(await mkdtemp(join(tmpdir(), 'kit-wrangler-')))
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
  it('ignores installations available only through PATH or NODE_PATH', async () => {
    const global = join(tree, 'global')
    const modules = join(tree, 'global-modules')
    await mkdir(global)
    await install(modules, 'bin/cli.js')
    const command = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
    await writeFile(join(global, command), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    vi.stubEnv('PATH', [global, process.env.PATH].join(delimiter))
    vi.stubEnv('NODE_PATH', modules)
    await expectMissing()
  })

  it('refuses a sibling Wrangler at the root after a filtered install, even when the lock lists the App', async () => {
    await writeLock(workspace, ['', 'apps/api', 'apps/sibling'])
    const siblingBin = await installStoreAndLink(join(workspace, 'apps', 'sibling'))
    await symlink(
      dirname(dirname(siblingBin)),
      join(workspace, 'node_modules', 'wrangler'),
      'junction',
    )
    await expectMissing()
  })

  it('refuses a hoisted-only Wrangler', async () => {
    await install(join(workspace, 'node_modules'), 'bin/cli.js')
    await expectMissing()
  })

  it('ignores intermediate and ancestor installs, then accepts an App-local directory without a lock', async () => {
    await rm(join(workspace, 'bun.lock'))
    await install(join(dirname(app), 'node_modules'), 'bin/cli.js')
    await install(join(tree, 'node_modules'), 'bin/cli.js')
    await expectMissing()
    const local = await install(join(app, 'node_modules'), 'bin/cli.js')
    await expectBin(await realpath(local))
  })

  it('rejects a store link when the installed workspace paths do not list the App', async () => {
    await writeLock(workspace, ['', 'apps/other'])
    const bin = await installStoreAndLink()
    await expectOutside(bin)
  })

  it('stops at the nearest regular lock even when it does not list the App', async () => {
    await writeLock(dirname(app), ['', 'other'])
    const bin = await installStoreAndLink()
    await expectOutside(bin)
  })

  it('ignores a directory named bun.lock and continues to the nearest regular lock', async () => {
    await mkdir(join(dirname(app), 'bun.lock'))
    const bin = await installStoreAndLink()
    await expectBin(await realpath(bin))
  })

  it.each(['bun.lockb', 'missing'])(
    'rejects store links without a text lock (%s)',
    async (name) => {
      await rm(join(workspace, 'bun.lock'))
      if (name === 'bun.lockb') await writeFile(join(workspace, name), 'binary')
      await writeLock(app, [''])
      const bin = await installStoreAndLink()
      await expectOutside(bin)
    },
  )

  it.each(['{', '{"workspaces":[]}', '{}'])(
    'fails closed on malformed bun.lock (%s)',
    async (text) => {
      await writeFile(join(workspace, 'bun.lock'), text)
      await installStoreAndLink()
      await expectRefusal(/Invalid workspace lockfile .*bun\.lock/)
    },
  )

  it('accepts a lexically listed App symlink with a trailing-comma lock through the shipped CLI', async () => {
    const alias = join(dirname(app), 'api,}')
    const target = join(workspace, 'actual', 'api')
    await mkdir(target, { recursive: true })
    await symlink(target, alias, 'junction')
    config = join(alias, 'wrangler.toml')
    await writeFile(config, '')
    await writeFile(join(target, 'package.json'), '{"devDependencies":{"wrangler":"*"}}')
    await writeFile(
      join(workspace, 'bun.lock'),
      '{"workspaces":{"apps/missing":{},"apps/api,}":{"name":"has,] punctuation",},},}',
    )
    const bin = await installStoreAndLink(target)
    // Like `r2 object put --pipe`, read the upload to EOF: exiting first races the writer (EPIPE).
    await writeFile(
      bin,
      "process.stdin.on('end', () => { process.exitCode = process.argv[2] === 'r2' ? 0 : 1 }).resume()",
    )
    const gif = join(tree, 'test.gif')
    await writeFile(
      gif,
      Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
    )
    const shim = fileURLToPath(
      new URL('../../../../scripts/kit/changelog-media.ts', import.meta.url),
    )
    const stdout = execFileSync(
      'bun',
      [shim, '--bucket', 'demo', '--local', '--config', config, '--json', gif],
      { encoding: 'utf8' },
    )
    expect(JSON.parse(stdout)).toEqual([
      expect.objectContaining({ source: gif, type: 'image/gif' }),
    ])
  })

  it('resolves the same workspace when the config is reached via an App alias', async () => {
    const alias = join(tree, 'alias')
    await symlink(app, alias, 'junction')
    config = join(alias, 'wrangler.toml')
    const bin = await installStoreAndLink()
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
    await expectOutside(bin)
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

  it.each(['dependencies', 'devDependencies', 'optionalDependencies'])(
    'finds the App manifest above a nested config and accepts %s',
    async (field) => {
      await writeFile(join(app, 'package.json'), JSON.stringify({ [field]: { wrangler: '*' } }))
      const nested = join(app, 'config')
      await mkdir(nested)
      config = join(nested, 'wrangler.toml')
      await writeFile(config, '')
      const bin = await installStoreAndLink()
      await expectBin(await realpath(bin))
    },
  )
})

async function writeLock(dir: string, members: string[]) {
  const workspaces = Object.fromEntries(members.map((member) => [member, {}]))
  await writeFile(join(dir, 'bun.lock'), JSON.stringify({ workspaces }))
}

async function installStoreAndLink(member = app) {
  const store = join(workspace, 'node_modules', '.bun', 'wrangler@4', 'node_modules')
  const bin = await install(store, { wrangler: './bin/cli.js' })
  await linkIntoApp(dirname(dirname(bin)), member)
  return bin
}

async function linkIntoApp(packageRoot: string, member = app) {
  const modules = join(member, 'node_modules')
  await mkdir(modules, { recursive: true })
  await symlink(packageRoot, join(modules, 'wrangler'), 'junction')
}

async function expectMissing() {
  await expectRefusal(
    `Wrangler is not installed in ${join(app, 'node_modules')}; run bun install (Bun's isolated linker links each App's dependencies there)`,
  )
}

async function expectOutside(bin: string) {
  const link = join(app, 'node_modules', 'wrangler')
  const root = await realpath(dirname(dirname(bin)))
  const message = await expectRefusal(
    `${link} resolves to ${root}, outside ${app} and its workspace`,
  )
  expect(message).not.toContain('run bun install')
}

async function expectRefusal(reason: string | RegExp) {
  const { invoke, run, stderr } = fixture()
  expect(await invoke()).toBe(1)
  expect(run).not.toHaveBeenCalled()
  const message = String(stderr.mock.calls[0]?.[0])
  expect(message).toMatch(reason)
  expect(stderr).toHaveBeenCalledTimes(1)
  return message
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
