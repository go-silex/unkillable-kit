import { dirname, resolve } from 'node:path'
import { joinObjectKey } from '@kit/storage'
import {
  CHANGELOG_MEDIA_MAX_BYTES,
  CHANGELOG_MEDIA_TYPES,
  type ChangelogMediaType,
  detectMediaExtension,
  extensionForFileName,
  mediaKeyFor,
} from '../media'
import type { CommandRequest, CommandResult } from './node-runner'
import { catalogStatus, wranglerRunner } from './wrangler'

const USAGE = `Usage: bun run changelog:media -- --bucket <name> (--remote | --local) --config <wrangler.toml> [--env <env>] [--persist-to <dir> (local only)] [--prefix changelog] [--json] [--dry-run] <file>…
With snippets, fill in the default-locale alt text before adding them to the catalog.
`
const PREFIX_PATTERN = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/

interface Dependencies {
  nodeCommand?: string
  resolveWrangler(configDir: string): Promise<string | undefined>
  read(path: string): Promise<Uint8Array<ArrayBuffer>>
  run(request: CommandRequest): Promise<CommandResult>
  stdout(text: string): void
  stderr(text: string): void
}

interface Options {
  bucket: string
  mode: '--local' | '--remote'
  prefix: string
  config: string
  env?: string
  persistTo?: string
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
      case '--persist-to':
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

  const config = values.get('--config')
  if (!config) throw new Error('--config <wrangler.toml> is required')
  const persistTo = values.get('--persist-to')
  if (persistTo && !local) throw new Error('--persist-to is only valid with --local')

  const prefix = values.get('--prefix') ?? 'changelog'
  if (prefix.length > 100 || !PREFIX_PATTERN.test(prefix))
    throw new Error(
      'invalid --prefix: use 1–100 lowercase URL-safe characters in slash-separated segments',
    )
  return {
    bucket,
    mode: local ? '--local' : '--remote',
    prefix,
    config: resolve(config),
    env: values.get('--env'),
    persistTo: persistTo && resolve(persistTo),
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

function wranglerFlags(options: Options): string[] {
  const flags = ['--config', options.config]
  if (options.env) flags.push('--env', options.env)
  return flags
}

async function checkCatalog(options: Options, wrangler: Wrangler, stderr: Dependencies['stderr']) {
  const bucket = singleLine(options.bucket)
  try {
    const { status, output } = await wrangler.run(
      ['r2', 'bucket', 'catalog', 'get', options.bucket, ...wranglerFlags(options)],
      { capture: true },
    )
    const catalog = catalogStatus(options.bucket, status, output)
    if (catalog === 'disabled') return true
    if (catalog === 'enabled') {
      stderr(`${bucket}: refusing to upload while Basin Catalog is enabled\n`)
      return false
    }
    if (output) stderr(output.endsWith('\n') ? output : `${output}\n`)
  } catch (error) {
    stderr(`${singleLine(errorMessage(error))}\n`)
  }
  stderr(`${bucket}: Basin Catalog status check failed; refusing to upload\n`)
  return false
}

interface Wrangler {
  run(args: string[], io?: Pick<CommandRequest, 'input' | 'capture'>): Promise<CommandResult>
}

async function prepareWrangler(options: Options, deps: Dependencies) {
  const cwd = dirname(options.config)
  const bin = await deps.resolveWrangler(cwd).catch((error: unknown) => {
    deps.stderr(`${singleLine(errorMessage(error))}\n`)
    return null
  })
  if (bin === undefined)
    deps.stderr(`Wrangler is not installed for ${singleLine(options.config)}; run bun install\n`)
  if (bin) return { run: wranglerRunner(deps.nodeCommand ?? 'node', bin, cwd, deps.run) }
}

function uploadArgs(options: Options, file: ValidatedMedia): string[] {
  const objectKey = joinObjectKey(options.prefix, file.key)
  const args = [
    'r2',
    'object',
    'put',
    `${options.bucket}/${objectKey}`,
    '--pipe',
    '--content-type',
    file.type,
    ...wranglerFlags(options),
    options.mode,
  ]
  if (options.persistTo) args.push('--persist-to', options.persistTo)
  return args
}

async function uploadFiles(options: Options, files: ValidatedMedia[], deps: Dependencies) {
  const wrangler = await prepareWrangler(options, deps)
  if (!wrangler) return false
  // This preflight cannot prevent Basin Catalog from being enabled before the upload.
  if (options.mode === '--remote' && !(await checkCatalog(options, wrangler, deps.stderr)))
    return false

  const uploaded = new Set<string>()
  for (const media of files) {
    if (uploaded.has(media.key)) continue
    const input = await readForUpload(media, deps)
    if (!input) return false
    try {
      const { status } = await wrangler.run(uploadArgs(options, media), { input })
      if (status !== 0) throw new Error(`exit status ${status}`)
      uploaded.add(media.key)
    } catch (error) {
      deps.stderr(
        `${singleLine(media.source)}: Wrangler upload failed (${singleLine(errorMessage(error))})\n`,
      )
      return false
    }
  }
  return true
}

async function readForUpload(media: ValidatedMedia, deps: Dependencies) {
  try {
    const bytes = await deps.read(media.source)
    checkSize(bytes.byteLength)
    const extension = extensionForFileName(media.source)
    if (extension && (await mediaKeyFor(bytes, extension)) === media.key) return bytes
  } catch (error) {
    deps.stderr(`${singleLine(media.source)}: ${singleLine(errorMessage(error))}\n`)
    return
  }
  deps.stderr(`${singleLine(media.source)} changed after validation\n`)
}

async function validateFiles(options: Options, deps: Dependencies) {
  const files: ValidatedMedia[] = []
  const validatedSources = new Map<string, ValidatedMedia | null>()
  for (const source of options.files) {
    const previous = validatedSources.get(source)
    if (previous !== undefined) {
      if (previous) files.push(previous)
      continue
    }
    try {
      const file = await validateFile(source, deps)
      files.push(file)
      validatedSources.set(source, file)
    } catch (error) {
      validatedSources.set(source, null)
      deps.stderr(`${singleLine(source)}: ${singleLine(errorMessage(error))}\n`)
    }
  }
  return files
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

  const files = await validateFiles(options, deps)
  if (files.length !== options.files.length) return 1

  if (!(options.dryRun || (await uploadFiles(options, files, deps)))) return 1

  if (options.json) deps.stdout(`${JSON.stringify(files)}\n`)
  else {
    for (const file of files) {
      deps.stdout(`// ${singleLine(file.source)}\n{ key: '${file.key}', alt: {} },\n`)
    }
  }
  return 0
}
