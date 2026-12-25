import { validProductName } from '../create-product-templates'
import { gateFlags } from './create-product-process'

export class Refusal extends Error {}

export function die(message: string): never {
  throw new Refusal(message)
}

export type WebStarter = 'web' | 'web-shell'
function chooseWebStarter(current: WebStarter | undefined, option: string): WebStarter {
  if (current) die('choose one of --web and --web-shell')
  return option === '--web' ? 'web' : 'web-shell'
}

const valueOptions = ['--origin', '--design', '--skin', '--skin-adapter'] as const
type ValueOption = (typeof valueOptions)[number]
function isValueOption(arg: string): arg is ValueOption {
  return (valueOptions as readonly string[]).includes(arg)
}

export type IdentityOptions = {
  design?: string
  /** A local Skin release directory and the caller's module that reads it. */
  skin?: { source: string; adapter: string }
}

type LaunchArgs = {
  name: string
  productOrigin: string
  accept: boolean
  commit: boolean
  webStarter?: WebStarter
  mcp: boolean
  skipGh: boolean
  identity: IdentityOptions
}

function takeName(current: string, arg: string): string {
  if (arg.startsWith('-')) die(`unknown option: ${arg}`)
  if (current) die('only one name is allowed')
  return arg
}

function takeValue(
  values: Partial<Record<ValueOption, string>>,
  option: ValueOption,
  value?: string,
) {
  if (value === undefined) die(`missing ${option} value`)
  if (values[option]) die(`duplicate ${option}`)
  values[option] = value
}

function identityOptions(values: Partial<Record<ValueOption, string>>): IdentityOptions {
  const { '--design': design, '--skin': source, '--skin-adapter': adapter } = values
  if (source === undefined && adapter === undefined) return { design }
  if (!(source && adapter)) die('--skin and --skin-adapter must be used together')
  return { design, skin: { source, adapter } }
}

const flagOptions = ['--accept-parent-origin', '--commit', '--mcp', '--skip-gh-default']
const usage = `usage: bun ${gateFlags.join(' ')} scripts/kit/create-product.ts <name> --origin <owner>/<repo> --accept-parent-origin --commit [--web | --web-shell] [--mcp] [--design <DESIGN.md>] [--skin <directory> --skin-adapter <module.ts>] [--skip-gh-default]`

export function parseArgs(args: string[]): LaunchArgs | undefined {
  let name = ''
  let webStarter: WebStarter | undefined
  const values: Partial<Record<ValueOption, string>> = {}
  const flags = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '-h' || arg === '--help') {
      console.log(usage)
      return
    }
    if (isValueOption(arg)) takeValue(values, arg, args[++i])
    else if (arg === '--web' || arg === '--web-shell')
      webStarter = chooseWebStarter(webStarter, arg)
    else if (flagOptions.includes(arg)) flags.add(arg)
    else name = takeName(name, arg)
  }
  return {
    name,
    productOrigin: values['--origin'] ?? '',
    accept: flags.has('--accept-parent-origin'),
    commit: flags.has('--commit'),
    webStarter,
    mcp: flags.has('--mcp'),
    skipGh: flags.has('--skip-gh-default'),
    identity: identityOptions(values),
  }
}

export function requireInvocation({ name, productOrigin, accept, commit, skipGh }: LaunchArgs) {
  if (!validProductName(name))
    die('name must be a lowercase slug without edge hyphens (maximum 39 characters)')
  if (
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(productOrigin) ||
    productOrigin.endsWith('/.') ||
    productOrigin.endsWith('/..') ||
    productOrigin.startsWith('.')
  )
    die('--origin must be owner/repo')
  if (!accept) die('--accept-parent-origin is required for a dedicated clone')
  if (!commit) die('--commit is required for the two local commits')
  for (const command of ['git', 'node', 'bun', 'tar', 'realpath'])
    if (!Bun.which(command)) die(`${command} is required`)
  if (!(skipGh || Bun.which('gh'))) die('gh is required unless --skip-gh-default is specified')
}
