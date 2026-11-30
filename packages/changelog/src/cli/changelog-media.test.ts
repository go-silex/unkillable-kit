import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { runChangelogMedia } from './changelog-media'

const gif = Uint8Array.of(71, 73, 70, 56, 57, 97)
const gifKey = '610f5ae4d76e332636a17bd357fd6ce99029316a99d320280d4d77a746bf29e8.gif'
const config = 'apps/fixture-api/wrangler.toml'
const configDir = resolve('apps/fixture-api')
const configPath = resolve(config)
const wranglerBin = resolve('node_modules/wrangler/bin/wrangler.js')
const local = ['--bucket', 'kit-demo', '--local', '--config', config]
const remote = ['--bucket', 'kit-demo', '--remote', '--config', config]
const catalogDisabled = "Basin Catalog is not enabled for bucket 'kit-demo'"

type Dependencies = Parameters<typeof runChangelogMedia>[1]
const success = { status: 0, output: '' }
type Fixture = Uint8Array<ArrayBuffer> | Error

function fixture(files: Record<string, Fixture> = { 'demo.gif': gif }) {
  const output: string[] = []
  const errors: string[] = []
  const run = vi.fn<Dependencies['run']>().mockResolvedValue(success)
  const resolveWrangler = vi
    .fn<Dependencies['resolveWrangler']>()
    .mockResolvedValue({ bin: wranglerBin, config: configPath })
  const read = vi.fn(async (path: string) => {
    const file = files[path]
    if (!file) throw new Error('file does not exist')
    if (file instanceof Error) throw file
    return file.slice()
  })
  return {
    output,
    errors,
    run,
    read,
    resolveWrangler,
    invoke: (args: string[]) =>
      runChangelogMedia(args, {
        nodeCommand: '/bin/node',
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
    const { invoke, output, errors, run } = fixture({
      'demo.gif': gif,
      'folder.gif': new Error('not a regular file'),
      'huge.gif': new Error('file exceeds 50 MiB'),
      'bad-magic.gif': Uint8Array.of(0),
      'mislabeled.png': gif,
      'unreadable.gif': new Error('cannot read file'),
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
    expect(run).not.toHaveBeenCalled()
    expect(output).toEqual([])
  })

  it('refuses a valid GIF whose bytes change between validation and upload', async () => {
    const { invoke, read, output, errors, run } = fixture()
    const before = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
    const after = new Uint8Array(before)
    after[13] = 1 // Change one palette byte without changing type or size.
    read.mockResolvedValueOnce(before).mockResolvedValueOnce(after)
    expect(await invoke([...local, '--json', 'demo.gif'])).toBe(1)
    expect(errors).toEqual(['demo.gif changed after validation\n'])
    expect(run).not.toHaveBeenCalled()
    expect(output).toEqual([])
  })

  it('reports an upload re-read failure without claiming the digest changed', async () => {
    const { invoke, read, output, errors, run } = fixture()
    read.mockResolvedValueOnce(gif).mockRejectedValueOnce(new Error('permission denied'))
    expect(await invoke([...local, '--json', 'demo.gif'])).toBe(1)
    expect(errors).toEqual(['demo.gif: permission denied\n'])
    expect(run).not.toHaveBeenCalled()
    expect(output).toEqual([])
  })

  it('prints only JSON and streams the revalidated bytes to the configured local state', async () => {
    const source = 'Kit demo.GIF'
    const { invoke, read, resolveWrangler, run, output, errors } = fixture({ [source]: gif })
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
    expect(read.mock.calls).toEqual([[source], [source]])
    expect(resolveWrangler.mock.calls).toEqual([[configPath]])
    expect(run.mock.calls).toEqual([
      [
        {
          command: '/bin/node',
          args: [
            wranglerBin,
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
            resolve('local state'),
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
    expect(read.mock.calls).toEqual([['demo.gif'], ['copy.gif'], ['demo.gif']])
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
      command: '/bin/node',
      args: [
        wranglerBin,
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
    expect(upload?.args[0]).toBe(wranglerBin)
    expect(upload?.args).toContain(`kit-demo/changelog/${gifKey}`)
    expect(upload?.args).toContain(configPath)
    expect(upload?.args.slice(-2)).toEqual(['production', '--remote'])
    expect(upload?.cwd).toBe(configDir)
    expect(errors).toEqual([])
    expect(JSON.parse(output.join(''))[0].key).toBe(gifKey)
  })

  it.each([
    {
      status: 0,
      output: 'Catalog URI:  https://example.test/name\nWarehouse:    name\nStatus:       active',
      enabled: true,
    },
    { status: 0, output: 'Unexpected response' },
    { status: 0, output: "Basin Catalog is not enabled for bucket 'another-bucket'" },
    { status: 1, output: catalogDisabled },
  ])('refuses to upload on catalog status $status: $output', async (result) => {
    const { invoke, run, output, errors } = fixture()
    run.mockResolvedValueOnce(result)
    expect(await invoke([...remote, '--json', 'demo.gif'])).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ capture: true }))
    if ('enabled' in result) {
      expect(errors.join('')).toBe('kit-demo: refusing to upload while Basin Catalog is enabled\n')
    } else {
      expect(errors.join('')).toBe(
        `${result.output}\nkit-demo: Basin Catalog status check failed; refusing to upload\n`,
      )
    }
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

  it('explains that Node.js is required when Wrangler cannot start', async () => {
    const { invoke, run, output, errors } = fixture()
    run.mockRejectedValueOnce(Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' }))
    expect(await invoke([...local, '--json', 'demo.gif'])).toBe(1)
    expect(errors.join('')).toContain('Node.js is required to run Wrangler; install Node.js')
    expect(output).toEqual([])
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
