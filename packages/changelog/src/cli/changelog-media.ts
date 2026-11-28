import { assertObjectKey, joinObjectKey } from '@kit/storage'
import {
  CHANGELOG_MEDIA_MAX_BYTES,
  CHANGELOG_MEDIA_TYPES,
  type ChangelogMediaType,
  detectMediaExtension,
  extensionForFileName,
  mediaKeyFor,
} from '../media'

const USAGE =
  'Usage: bun run changelog:media -- --bucket <name> (--remote | --local) [--config <wrangler.toml>] [--env <env>] [--prefix changelog] [--json] [--dry-run] <file>…\n'

interface Dependencies {
  stat(path: string): Promise<{ size: number; regular: boolean }>
  read(path: string): Promise<Uint8Array<ArrayBuffer>>
  run(argv: string[]): Promise<number>
  stdout(text: string): void
  stderr(text: string): void
}

interface Options {
  bucket: string
  mode: '--local' | '--remote'
  prefix: string
  config?: string
  env?: string
  json: boolean
  dryRun: boolean
  files: string[]
}

interface ValidatedMedia {
  source: string
  key: string
  type: ChangelogMediaType
  bytes: number
}

function parseArgs(args: readonly string[]): Options | 'help' {
  const files: string[] = []
  const values = new Map<string, string>()
  const switches = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    switch (arg) {
      case '--':
        files.push(...args.slice(i + 1))
        i = args.length
        break
      case '--bucket':
      case '--config':
      case '--env':
      case '--prefix': {
        const value = args[++i]
        if (!value || value.startsWith('-')) throw new Error(`${arg} requires a value`)
        values.set(arg, value)
        break
      }
      case '--local':
      case '--remote':
      case '--json':
      case '--dry-run':
      case '--help':
        switches.add(arg)
        break
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`)
        files.push(arg)
    }
  }
  return resolveOptions(values, switches, files)
}

function resolveOptions(
  values: ReadonlyMap<string, string>,
  switches: ReadonlySet<string>,
  files: string[],
): Options | 'help' {
  if (switches.has('--help')) return 'help'
  const bucket = values.get('--bucket')
  if (!bucket?.trim() || bucket.includes('/')) throw new Error('--bucket requires a bucket name')
  const local = switches.has('--local')
  if (local === switches.has('--remote'))
    throw new Error('choose exactly one of --remote or --local')
  if (files.length === 0) throw new Error('provide at least one media file')

  const prefix = values.get('--prefix') ?? 'changelog'
  try {
    assertObjectKey(prefix)
  } catch (error) {
    throw new Error(`invalid --prefix: ${errorMessage(error)}`)
  }
  return {
    bucket,
    mode: local ? '--local' : '--remote',
    prefix,
    config: values.get('--config'),
    env: values.get('--env'),
    json: switches.has('--json'),
    dryRun: switches.has('--dry-run'),
    files,
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function singleLine(text: string): string {
  return text.replace(/[\r\n\u2028\u2029]/g, ' ')
}

function checkSize(size: number): void {
  if (size > CHANGELOG_MEDIA_MAX_BYTES) throw new Error('file exceeds 50 MiB')
}

async function validateFile(source: string, deps: Dependencies): Promise<ValidatedMedia> {
  const stat = await deps.stat(source)
  if (!stat.regular) throw new Error('not a regular file')
  checkSize(stat.size)
  const bytes = await deps.read(source)
  checkSize(bytes.byteLength)
  const extension = detectMediaExtension(bytes)
  if (!extension) throw new Error('unrecognized media type')
  if (extensionForFileName(source) !== extension) {
    throw new Error(`file extension does not match detected ${extension} media`)
  }
  return {
    source,
    key: await mediaKeyFor(bytes, extension),
    type: CHANGELOG_MEDIA_TYPES[extension],
    bytes: bytes.byteLength,
  }
}

function uploadArgs(options: Options, file: ValidatedMedia): string[] {
  const objectKey = joinObjectKey(options.prefix, file.key)
  const args = [
    'bunx',
    'wrangler',
    'r2',
    'object',
    'put',
    `${options.bucket}/${objectKey}`,
    '--file',
    file.source.startsWith('-') ? `./${file.source}` : file.source,
    '--content-type',
    file.type,
    options.mode,
  ]
  if (options.config) args.push('--config', options.config)
  if (options.env) args.push('--env', options.env)
  return args
}

async function uploadFiles(
  options: Options,
  files: ValidatedMedia[],
  deps: Dependencies,
): Promise<boolean> {
  const uploaded = new Set<string>()
  for (const file of files) {
    if (uploaded.has(file.key)) continue
    try {
      const status = await deps.run(uploadArgs(options, file))
      if (status !== 0) throw new Error(`exit status ${status}`)
    } catch (error) {
      deps.stderr(
        `${singleLine(file.source)}: Wrangler upload failed (${singleLine(errorMessage(error))})\n`,
      )
      return false
    }
    uploaded.add(file.key)
  }
  return true
}

export async function runChangelogMedia(
  args: readonly string[],
  deps: Dependencies,
): Promise<number> {
  let options: Options | 'help'
  try {
    options = parseArgs(args)
  } catch (error) {
    deps.stderr(`${singleLine(errorMessage(error))}\n${USAGE}`)
    return 2
  }
  if (options === 'help') {
    deps.stdout(USAGE)
    return 0
  }

  const files: ValidatedMedia[] = []
  for (const source of options.files) {
    try {
      files.push(await validateFile(source, deps))
    } catch (error) {
      deps.stderr(`${singleLine(source)}: ${singleLine(errorMessage(error))}\n`)
    }
  }
  if (files.length !== options.files.length) return 1

  if (!(options.dryRun || (await uploadFiles(options, files, deps)))) return 1

  if (options.json) deps.stdout(`${JSON.stringify(files)}\n`)
  else {
    for (const file of files) {
      deps.stdout(`// ${singleLine(file.source)}\n{ key: '${file.key}', alt: { en: '' } },\n`)
    }
  }
  return 0
}
