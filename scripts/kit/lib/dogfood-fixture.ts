import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { command, ExitStatus, pathText } from './extract-process'
import { hermeticGitEnv } from './hermetic-git'
import { chomp } from './self-test'

export const root = resolve(import.meta.dir, '../../..')
export const productIdentity = 'example/acme-product'
export const mirrorIdentity = 'go-silex/silex-boilerplate'
export const kitIdentity = 'Roxabi/roxabi-boilerplate-cf'
export const zonesFile = 'config/kit/zero-edit-zones.json'
const zeroScript = 'scripts/kit/check-zero-edit-zones.sh'
const banScript = 'scripts/kit/check-banned-strings.sh'
const bunFlags = ['--no-env-file', `--config=${root}/config/kit/bunfig.gates.toml`, '--no-install']
const author = ['-c', 'user.email=dogfood@example.com', '-c', 'user.name=dogfood']
export const fixtureEnv = () => hermeticGitEnv()

export function write(tree: string, file: string, content: string | Buffer) {
  const path = join(tree, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

export function copy(tree: string, file: string) {
  const dest = join(tree, file)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(join(root, file), dest)
}

export function file(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false
}

export function requireCase(condition: unknown, label: string, output?: string): asserts condition {
  try {
    assert.ok(condition, label)
  } catch {
    console.error(`FAIL: ${label}`)
    if (output !== undefined) console.error(output)
    throw new ExitStatus(1)
  }
}

export class Fixture {
  constructor(
    readonly env: NodeJS.ProcessEnv,
    readonly cwd?: string,
  ) {}

  gitResult(tree: string, args: string[], quiet = false, overrides: NodeJS.ProcessEnv = {}) {
    const result = spawnSync('git', ['-C', tree, ...author, ...args], {
      cwd: this.cwd,
      env: { ...this.env, ...overrides },
      stdio: ['inherit', 'pipe', quiet ? 'ignore' : 'inherit'],
    })
    if (result.error) throw result.error
    if (result.signal) throw new ExitStatus(128 + constants.signals[result.signal])
    if (result.status === 130 || result.status === 143) throw new ExitStatus(result.status)
    return { code: result.status ?? 1, bytes: result.stdout }
  }

  gitBytes(tree: string, ...args: string[]) {
    const { code, bytes } = this.gitResult(tree, args)
    if (code !== 0) throw new ExitStatus(code)
    return bytes
  }

  git(tree: string, ...args: string[]) {
    return chomp(this.gitBytes(tree, ...args).toString())
  }

  paths(tree: string, ...args: string[]) {
    const bytes = this.gitBytes(tree, ...args)
    return pathText(bytes).split('\0').slice(0, -1)
  }

  commit(tree: string, message: string, authorDate?: string) {
    this.git(tree, 'add', '-A')
    const { code } = this.gitResult(
      tree,
      ['commit', '-q', '-m', message],
      false,
      authorDate ? { GIT_AUTHOR_DATE: authorDate } : {},
    )
    if (code !== 0) throw new ExitStatus(code)
  }

  async zero(tree: string, identity?: string, capture = true, fromKit = false) {
    const local = join(tree, zeroScript)
    const target = !fromKit && file(local) ? local : join(root, zeroScript)
    const result = await command('bash', [target], {
      cwd: this.cwd,
      env: {
        ...this.env,
        ZERO_EDIT_ROOT: tree,
        ...(identity ? { GITHUB_REPOSITORY: identity } : {}),
      },
      output: capture ? 'merge' : 'inherit',
    })
    return { code: result.code, out: chomp(result.bytes.toString()) }
  }

  async gates(tree: string, identity?: string) {
    const local = join(tree, banScript)
    const target = file(local) ? local : join(root, banScript)
    if (!file(join(tree, zeroScript)))
      console.log(`NOTE: using kit zero-edit script with ZERO_EDIT_ROOT=${tree}`)
    if (target !== local) console.log(`NOTE: using kit banlist script with ZERO_EDIT_ROOT=${tree}`)
    const zero = await this.zero(tree, identity, false)
    if (zero.code !== 0) throw new ExitStatus(zero.code)
    const ban = await command('bash', [target], {
      cwd: this.cwd,
      env: { ...this.env, ZERO_EDIT_ROOT: tree },
    })
    if (ban.code !== 0) throw new ExitStatus(ban.code)
  }

  async bun(script: string, overrides: NodeJS.ProcessEnv, output: 'merge' | 'capture' = 'merge') {
    const result = await command('bun', [...bunFlags, join(root, 'scripts/kit', script)], {
      cwd: this.cwd,
      env: { ...this.env, ...overrides },
      output,
    })
    return { code: result.code, out: chomp(result.bytes.toString()) }
  }

  async assertZero(label: string, tree: string, want: number, needle: string) {
    const { code, out } = await this.zero(tree, productIdentity)
    requireCase(
      (code === 0) === (want === 0) && out.includes(needle),
      `${label} (want rc=${want} with '${needle}', got rc=${code})`,
      out,
    )
    console.log(`dogfood lineage/expiry: ${label}`)
  }

  assertNoPush(tree: string) {
    const { bytes } = this.gitResult(tree, ['remote', 'get-url', '--push', 'upstream'], true)
    const url = chomp(bytes.toString())
    requireCase(url === 'no_push', `upstream push URL must be 'no_push' (got: ${url || 'empty'})`)
  }

  seedPolicy(tree: string) {
    copy(tree, zonesFile)
    copy(tree, zeroScript)
  }

  seedKit(tree: string) {
    mkdirSync(tree, { recursive: true })
    this.git(tree, 'init', '-q', '-b', 'main')
    this.seedPolicy(tree)
    write(tree, 'package.json', '{ "name": "kit" }\n')
    write(tree, 'README.md', '# kit\n')
    this.commit(tree, 'chore: kit tip')
  }
}

export function writeInheritance(tree: string, sha: string) {
  write(
    tree,
    'config/product/inheritance.json',
    `${JSON.stringify({ version: 1, upstreamCommit: sha })}\n`,
  )
}

export function dayIn(days: number) {
  const date = new Date()
  date.setDate(date.getDate() + days)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function writeExceptions(tree: string, ...entries: [path: string, expires: string][]) {
  write(
    tree,
    'config/product/zero-edit-exceptions.json',
    `${JSON.stringify({
      version: 1,
      exceptions: entries.map(([path, expires]) => ({
        path,
        reason: 'dogfood fixture reason',
        owner: 'dogfood',
        expires,
        ticket: 'https://example.com/ticket/1',
        alternatives_considered: ['design override'],
        why_not_alternative: 'design override cannot express this',
      })),
    })}\n`,
  )
}

export const stack = `schema_version: "1.0"
name: cf-chemin-a
landing:
  mode: merge-on-green
commands:
  validate: bun run validate
  validate_full: bun run validate:full
  lint: bun run lint
  test: bun run test
  typecheck: bun run typecheck
  zero_edit: bun run zero-edit
  quality_gates_check: bun run quality-gates:check
  worktree_setup: scripts/kit/worktree-setup.sh
release:
  model: trunk
  component: unkillable-kit
`
export const worktree = `worktree:
  copy: []
  seed: []
  setup: bash scripts/kit/worktree-setup.sh
`

export function mutateZones(
  tree: string,
  update: (policy: { protected_prefixes: string[]; protected_files: string[] }) => void,
) {
  const data = JSON.parse(readFileSync(join(tree, zonesFile), 'utf8'))
  update(data)
  write(tree, zonesFile, JSON.stringify(data, null, 2))
}
