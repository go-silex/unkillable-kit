import { describe, expect, it, vi } from 'vitest'
import { runChangelogMedia } from './changelog-media'

const gif = Uint8Array.of(71, 73, 70, 56, 57, 97)
const gifKey = '610f5ae4d76e332636a17bd357fd6ce99029316a99d320280d4d77a746bf29e8.gif'
const local = ['--bucket', 'kit-demo', '--local']

type Fixture = Uint8Array<ArrayBuffer> | { size: number; regular: boolean } | 'unreadable'

function fixture(files: Record<string, Fixture> = { 'demo.gif': gif }) {
  const output: string[] = []
  const errors: string[] = []
  const run = vi.fn(async (_argv: string[]) => 0)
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
    invoke: (args: string[]) =>
      runChangelogMedia(args, {
        stat: async (path) => {
          const file = files[path]
          if (!file) throw new Error('file does not exist')
          if (file === 'unreadable') return { size: 6, regular: true }
          if (file instanceof Uint8Array) return { size: file.byteLength, regular: true }
          return file
        },
        read,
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
    { args: [...local, '--config'], reason: /--config/ },
    ...['', '/kit', 'kit/', 'a//b', 'a/./b', 'a/../b'].map((prefix) => ({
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
      stat: async () => ({ size: 6, regular: true }),
      read: async () => new Uint8Array(50 * 1024 * 1024 + 1),
      run: vi.fn(),
      stdout: vi.fn(),
      stderr: vi.fn(),
    }
    expect(await runChangelogMedia([...local, 'growing.gif'], deps)).toBe(1)
    expect(deps.stderr).toHaveBeenCalledWith(expect.stringMatching(/growing\.gif.*50 MiB/))
    expect(deps.run).not.toHaveBeenCalled()
  })

  it('prints exactly one JSON array and uses the exact local Wrangler args', async () => {
    const source = 'Kit demo.GIF'
    const { invoke, run, output, errors } = fixture({ [source]: gif })
    expect(
      await invoke([
        ...local,
        '--config',
        'apps/example-api/wrangler.toml',
        '--env',
        'preview',
        '--prefix',
        'kit/changelog',
        '--json',
        source,
      ]),
    ).toBe(0)
    expect(JSON.parse(output.join(''))).toEqual([
      { source, key: gifKey, type: 'image/gif', bytes: 6 },
    ])
    expect(errors).toEqual([])
    expect(run.mock.calls).toEqual([
      [
        [
          'bunx',
          'wrangler',
          'r2',
          'object',
          'put',
          `kit-demo/kit/changelog/${gifKey}`,
          '--file',
          source,
          '--content-type',
          'image/gif',
          '--local',
          '--config',
          'apps/example-api/wrangler.toml',
          '--env',
          'preview',
        ],
      ],
    ])
  })

  it('uploads duplicate content once but prints a snippet for each input', async () => {
    const { invoke, run, output } = fixture({ 'demo.gif': gif, 'copy.gif': gif })
    expect(await invoke(['--bucket', 'kit-demo', '--remote', 'demo.gif', 'copy.gif'])).toBe(0)
    expect(run.mock.calls).toEqual([
      [
        [
          'bunx',
          'wrangler',
          'r2',
          'object',
          'put',
          `kit-demo/changelog/${gifKey}`,
          '--file',
          'demo.gif',
          '--content-type',
          'image/gif',
          '--remote',
        ],
      ],
    ])
    expect(output.join('')).toBe(
      `// demo.gif\n{ key: '${gifKey}', alt: { en: '' } },\n// copy.gif\n{ key: '${gifKey}', alt: { en: '' } },\n`,
    )
  })

  it('prints validated media on dry run without invoking Wrangler', async () => {
    const { invoke, run, output } = fixture()
    expect(await invoke([...local, '--dry-run', 'demo.gif'])).toBe(0)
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
    else run.mockResolvedValueOnce(5)
    expect(await invoke([...local, 'demo.gif', 'next.gif'])).toBe(1)
    expect(run).toHaveBeenCalledTimes(1)
    expect(errors.join('')).toMatch(/demo\.gif.*Wrangler upload failed/)
    expect(output).toEqual([])
  })
})
