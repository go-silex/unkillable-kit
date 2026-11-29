import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runChangelogMedia } from './changelog-media'
import { resolveWrangler } from './wrangler'

let tree: string
let app: string
let config: string

beforeEach(async () => {
  tree = await mkdtemp(join(tmpdir(), 'kit-wrangler-'))
  app = join(tree, 'workspace', 'apps', 'api')
  config = join(app, 'wrangler.toml')
  await mkdir(app, { recursive: true })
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
           await resolveWrangler(dir).then(() => process.exit(2), () => {});`,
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

  it.each(['bin/cli.js', { wrangler: './bin/cli.js' }])(
    'uses the resolved workspace bin for both the preflight and upload (%j)',
    async (manifestBin) => {
      const bin = await install(join(tree, 'workspace', 'node_modules'), manifestBin)
      const { invoke, run } = fixture()
      run.mockResolvedValueOnce({
        status: 0,
        output: "Basin Catalog is not enabled for bucket 'demo'",
      })
      expect(await invoke()).toBe(0)
      expect(
        run.mock.calls.map(([request]) => [request.command, ...request.args.slice(0, 5)]),
      ).toEqual([
        ['node', bin, 'r2', 'bucket', 'catalog', 'get'],
        ['node', bin, 'r2', 'object', 'put', expect.stringMatching(/^demo\/changelog\//)],
      ])
    },
  )
})
