import { describe, expect, it, vi } from 'vitest'
import { runChangelogMedia } from './changelog-media'

const gif = Uint8Array.of(71, 73, 70, 56, 57, 97)
const gifKey = '610f5ae4d76e332636a17bd357fd6ce99029316a99d320280d4d77a746bf29e8.gif'
const config = 'apps/example-api/wrangler.toml'
const configDir = '/repo/apps/example-api'
const configPath = `${configDir}/wrangler.toml`
const local = ['--bucket', 'kit-demo', '--local', '--config', config]
const remote = ['--bucket', 'kit-demo', '--remote', '--config', config]
const catalogDisabled = "Basin Catalog is not enabled for bucket 'kit-demo'"

type Dependencies = Parameters<typeof runChangelogMedia>[1]
const success = { status: 0, output: '' }
const path = { resolve: (path: string) => `/repo/${path}`, dirname: () => configDir }
const system = { execPath: 'bun', path }

type Fixture = Uint8Array<ArrayBuffer> | { size: number; regular: boolean } | 'unreadable'

function fixture(files: Record<string, Fixture> = { 'demo.gif': gif }) {
  const output: string[] = []
  const errors: string[] = []
  const run = vi.fn<Dependencies['run']>().mockResolvedValue(success)
  const resolveWrangler = vi.fn<Dependencies['resolveWrangler']>().mockReturnValue('wrangler')
  const read = vi.fn(async (path: string) => {
    const file = files[path]
    if (!(file instanceof Uint8Array)) throw new Error('cannot read file')
    return file
  })
  return {
    output,
    errors,
    run,
    read,
    resolveWrangler,
    invoke: (args: string[]) =>
      runChangelogMedia(args, {
        ...system,
        stat: async (path) => {
          const file = files[path]
          if (!file) throw new Error('file does not exist')
          if (file === 'unreadable') return { size: 6, regular: true }
          if (file instanceof Uint8Array) return { size: file.byteLength, regular: true }
          return file
        },
        read,
        resolveWrangler,
        run,
        stdout: (text) => output.push(text),
        stderr: (text) => errors.push(text),
      }),
  }
}

describe('changelog:media', () => {
  it('shows usage for --help without inspecting media or running Wrangler', async () => {
    const { invoke, read, run, output, errors } = fixture()
    expect(await invoke(['--help'])).toBe(0)
    expect(output.join('')).toContain('bun run changelog:media -- --bucket')
    expect(errors).toEqual([])
    expect(read).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
  })

  it.each([
    { args: ['--local', 'demo.gif'], reason: /--bucket/ },
    { args: ['--bucket', '--local', 'demo.gif'], reason: /--bucket/ },
    { args: ['--bucket', '', '--local', 'demo.gif'], reason: /--bucket/ },
    { args: ['--bucket', 'kit-demo', 'demo.gif'], reason: /--remote.*--local/ },
    { args: [...local, '--remote', 'demo.gif'], reason: /--remote.*--local/ },
    { args: [...local], reason: /file/i },
    { args: [...local, '--typo', 'demo.gif'], reason: /--typo/ },
    { args: ['--bucket', 'kit-demo', '--local', 'demo.gif'], reason: /--config.*required/ },
    { args: [...local, '--config'], reason: /--config/ },
    { args: [...remote, '--persist-to', 'state', 'demo.gif'], reason: /--persist-to.*--local/ },
    ...[
      '',
      '/kit',
      'kit/',
      'a//b',
      'a/./b',
      'a/../b',
      'Uppercase',
      'a b',
      'a#b',
      'a?b',
      'a%20b',
      'a'.repeat(101),
    ].map((prefix) => ({
      args: [...local, '--prefix', prefix, 'demo.gif'],
      reason: /--prefix/,
    })),
  ])('rejects invalid usage: $args', async ({ args, reason }) => {
    const { invoke, output, errors, run } = fixture()
    expect(await invoke(args)).toBe(2)
    expect(errors.join('')).toMatch(reason)
    expect(output).toEqual([])
    expect(run).not.toHaveBeenCalled()
  })

  it('reports every bad file before it can upload even the first valid file', async () => {
    const { invoke, output, errors, run, read } = fixture({
      'demo.gif': gif,
      'folder.gif': { size: 6, regular: false },
      'huge.gif': { size: 50 * 1024 * 1024 + 1, regular: true },
      'bad-magic.gif': Uint8Array.of(0),
      'mislabeled.png': gif,
      'unreadable.gif': 'unreadable',
    })
    expect(
      await invoke([
        ...local,
        'demo.gif',
        'missing.gif',
        'folder.gif',
        'huge.gif',
        'bad-magic.gif',
        'mislabeled.png',
        'unreadable.gif',
      ]),
    ).toBe(1)
    expect(errors.join('').trimEnd().split('\n')).toEqual([
      expect.stringMatching(/missing\.gif.*does not exist/),
      expect.stringMatching(/folder\.gif.*regular file/),
      expect.stringMatching(/huge\.gif.*50 MiB/),
      expect.stringMatching(/bad-magic\.gif.*unrecognized/),
      expect.stringMatching(/mislabeled\.png.*does not match.*gif/),
      expect.stringMatching(/unreadable\.gif.*cannot read/),
    ])
    expect(read).not.toHaveBeenCalledWith('huge.gif')
    expect(read).not.toHaveBeenCalledWith('folder.gif')
    expect(run).not.toHaveBeenCalled()
    expect(output).toEqual([])
  })

  it('rejects bytes above the cap even when stat reported an acceptable size', async () => {
    const deps = {
      ...system,
      stat: async () => ({ size: 6, regular: true }),
      read: async () => new Uint8Array(50 * 1024 * 1024 + 1),
      resolveWrangler: vi.fn(),
      run: vi.fn(),
      stdout: vi.fn(),
      stderr: vi.fn(),
    }
    expect(await runChangelogMedia([...local, 'growing.gif'], deps)).toBe(1)
    expect(deps.stderr).toHaveBeenCalledWith(expect.stringMatching(/growing\.gif.*50 MiB/))
    expect(deps.run).not.toHaveBeenCalled()
  })

  it('prints only JSON and uploads the first read of each file in the configured local state', async () => {
    const source = 'Kit demo.GIF'
    const { invoke, read, resolveWrangler, run, output, errors } = fixture({ [source]: gif })
    read.mockResolvedValueOnce(gif).mockResolvedValue(Uint8Array.of(...gif, 1))
    expect(
      await invoke([
        ...local,
        '--persist-to',
        'local state',
        '--env',
        'preview',
        '--prefix',
        'kit/changelog-v1.0_new',
        '--json',
        source,
      ]),
    ).toBe(0)
    expect(JSON.parse(output.join(''))).toEqual([
      { source, key: gifKey, type: 'image/gif', bytes: 6 },
    ])
    expect(errors).toEqual([])
    expect(read.mock.calls).toEqual([[source]])
    expect(resolveWrangler.mock.calls).toEqual([[configDir]])
    expect(run.mock.calls).toEqual([
      [
        {
          command: 'bun',
          args: [
            'x',
            '--no-install',
            'wrangler',
            'r2',
            'object',
            'put',
            `kit-demo/kit/changelog-v1.0_new/${gifKey}`,
            '--pipe',
            '--content-type',
            'image/gif',
            '--config',
            configPath,
            '--env',
            'preview',
            '--local',
            '--persist-to',
            '/repo/local state',
          ],
          cwd: configDir,
          input: gif,
        },
      ],
    ])
  })

  it('uploads duplicate content once but prints a snippet for each input', async () => {
    const { invoke, read, run, output } = fixture({ 'demo.gif': gif, 'copy.gif': gif })
    expect(await invoke([...local, 'demo.gif', 'copy.gif', 'demo.gif'])).toBe(0)
    expect(read).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenCalledTimes(1)
    expect(output.join('')).toBe(
      `// demo.gif\n{ key: '${gifKey}', alt: {} },\n// copy.gif\n{ key: '${gifKey}', alt: {} },\n// demo.gif\n{ key: '${gifKey}', alt: {} },\n`,
    )
  })

  it('preflights the same remote bucket, config and env before uploading', async () => {
    const { invoke, run, output, errors } = fixture()
    run.mockResolvedValueOnce({
      status: 0,
      output: `${catalogDisabled}. Please use 'wrangler basin catalog enable kit-demo' to first enable Basin Catalog on this bucket.\n`,
    })
    expect(await invoke([...remote, '--env', 'production', '--json', 'demo.gif'])).toBe(0)
    expect(run).toHaveBeenCalledTimes(2)
    expect(run).toHaveBeenNthCalledWith(1, {
      command: 'bun',
      args: [
        'x',
        '--no-install',
        'wrangler',
        'r2',
        'bucket',
        'catalog',
        'get',
        'kit-demo',
        '--config',
        configPath,
        '--env',
        'production',
      ],
      cwd: configDir,
      capture: true,
    })
    const upload = run.mock.calls[1]?.[0]
    expect(upload?.args).toContain(`kit-demo/changelog/${gifKey}`)
    expect(upload?.args).toContain(configPath)
    expect(upload?.args.slice(-2)).toEqual(['production', '--remote'])
    expect(upload?.cwd).toBe(configDir)
    expect(errors).toEqual([])
    expect(JSON.parse(output.join(''))[0].key).toBe(gifKey)
  })

  it.each([
    { status: 0, output: 'Status: active' },
    { status: 0, output: 'Unexpected response' },
    { status: 0, output: "Basin Catalog is not enabled for bucket 'another-bucket'" },
    { status: 1, output: catalogDisabled },
  ])('refuses to upload on catalog status $status: $output', async (result) => {
    const { invoke, run, output, errors } = fixture()
    run.mockResolvedValueOnce(result)
    expect(await invoke([...remote, '--json', 'demo.gif'])).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ capture: true }))
    expect(errors.join('')).toBe(
      'kit-demo: refusing to upload while Basin Catalog is enabled or its status is unknown\n',
    )
    expect(output).toEqual([])
  })

  it('does not invoke Wrangler when it is not installed for the config', async () => {
    const { invoke, resolveWrangler, run, output, errors } = fixture()
    resolveWrangler.mockImplementationOnce(() => {
      throw new Error('Cannot find module wrangler/package.json')
    })
    expect(await invoke([...remote, '--json', 'demo.gif'])).toBe(1)
    expect(run).not.toHaveBeenCalled()
    expect(errors.join('')).toBe(`Wrangler is not installed for ${configPath}; run bun install\n`)
    expect(output).toEqual([])
  })

  it('prints validated media on dry run without invoking Wrangler', async () => {
    const { invoke, resolveWrangler, run, output } = fixture()
    expect(await invoke([...remote, '--dry-run', 'demo.gif'])).toBe(0)
    expect(resolveWrangler).not.toHaveBeenCalled()
    expect(output.join('')).toContain(gifKey)
    expect(run).not.toHaveBeenCalled()
    expect(await invoke([...local, '--dry-run', 'missing.gif'])).toBe(1)
  })

  it.each(['exit status', 'spawn error'])('stops on the first Wrangler %s', async (failure) => {
    const { invoke, run, output, errors } = fixture({
      'demo.gif': gif,
      'next.gif': Uint8Array.of(...gif, 1),
    })
    if (failure === 'spawn error') run.mockRejectedValueOnce(new Error('could not start'))
    else run.mockResolvedValueOnce({ status: 5, output: '' })
    expect(await invoke([...local, 'demo.gif', 'next.gif'])).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(errors.join('')).toMatch(/demo\.gif.*Wrangler upload failed/)
    expect(output).toEqual([])
  })
})
