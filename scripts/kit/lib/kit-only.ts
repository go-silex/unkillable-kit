import { execFileSync } from 'node:child_process'
import { lstatSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parsePackageManifest } from './jsonc-strict.ts'

/** ADR-0034 D4. The parent owns this projection; unlike Apps, it is not a Product choice. */
export type KitOnly = { files: string[]; scripts: string[] }

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function entries(value: unknown, key: keyof KitOnly, pattern: RegExp): string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((item) => typeof item === 'string' && pattern.test(item)) ||
    new Set(value).size !== value.length
  ) {
    throw new Error(`invalid or duplicate kit_only.${key} entries in zero-edit zones`)
  }
  return value
}

// A pin from before the cutover still has the complete Kit manifest and files.
export function kitOnly(zonesSource: string): KitOnly | undefined {
  const zones = parsePackageManifest(zonesSource)
  if (!object(zones)) throw new Error('expected a zero-edit zones object')
  if (!Object.hasOwn(zones, 'kit_only')) return undefined
  const policy = zones.kit_only
  if (!object(policy) || Object.keys(policy).length !== 2)
    throw new Error('invalid kit_only policy')
  return {
    files: entries(
      policy.files,
      'files',
      /^(?:scripts\/kit\/(?:[\w-]+\/)*[\w-][\w.-]*\.ts|\.github\/workflows\/(?!product-)[\w-]+\.ya?ml|apps\/example-web\/scripts\/e2e-[\w-]+\.ts)$/,
    ),
    scripts: entries(policy.scripts, 'scripts', /^[\w-]+(?::[\w-]+)*$/),
  }
}

export function kitOnlyPaths(policy: KitOnly): string[] {
  return policy.files.map((file) => `:(literal)${file}`)
}

/** Derive the only permitted manifest from the Kit blob, never from a Product copy. */
export function productManifest(kitManifest: string, policy: KitOnly): string {
  const manifest = parsePackageManifest(kitManifest)
  if (!(object(manifest) && object(manifest.scripts)))
    throw new Error('missing package.json scripts')
  const { scripts } = manifest
  for (const name of policy.scripts) {
    if (!Object.hasOwn(scripts, name) || typeof scripts[name] !== 'string' || !scripts[name])
      throw new Error(`missing Kit-only script in package.json: ${name}`)
    delete scripts[name]
  }
  return `${JSON.stringify(manifest, null, 2)}\n`
}

/** Git status misses assume-unchanged entries, filters and symlinked ancestors. */
export function checkProjectionInputs(root: string, files: string[], env?: NodeJS.ProcessEnv) {
  const cwd = realpathSync(root)
  const git = (...args: string[]) => execFileSync('git', args, { cwd, env, encoding: 'utf8' })
  const paths = ['package.json', ...files]
  git('diff', '--cached', '--quiet', 'HEAD', '--', ...paths)
  const entries = git('ls-files', '-v', '--stage', '--', ...paths)
    .trimEnd()
    .split('\n')
  const tracked = new Map<string, string>()
  for (const entry of entries) {
    const [mode, path] = entry.split('\t')
    if (!/^H 100(644|755) /.test(mode))
      throw new Error(`expected regular, tracked Kit files; dirty Product projection path: ${path}`)
    tracked.set(path, mode.split(' ')[2])
  }
  for (const path of paths) {
    const file = join(cwd, path)
    const stat = lstatSync(file)
    if (
      !stat.isFile() ||
      realpathSync(file) !== file ||
      (path === 'package.json' && stat.nlink > 1)
    )
      throw new Error(`unsafe Product projection path: ${path}`)
  }
  const hashes = git('hash-object', '--no-filters', '--', ...paths)
    .trimEnd()
    .split('\n')
  for (const [i, path] of paths.entries()) {
    if (!hashes[i] || hashes[i] !== tracked.get(path))
      throw new Error(`dirty Product projection path: ${path}`)
  }
}

export function parentProjection(pin: string, git: (...args: string[]) => string) {
  const policy = kitOnly(git('show', `${pin}:config/kit/zero-edit-zones.json`))
  if (!policy) return
  return { policy, manifest: productManifest(git('show', `${pin}:package.json`), policy) }
}

/** Only for a fresh clone at its parent tip. Upgrades reconcile both parent trees first. */
export function stageProductProjection(root: string, pin: string, env?: NodeJS.ProcessEnv): void {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' })
  if (git('rev-parse', 'HEAD').trim() !== pin) throw new Error('inherited parent must be HEAD')
  const projection = parentProjection(pin, git)
  if (!projection) return
  checkProjectionInputs(root, projection.policy.files, env)
  git('rm', '--quiet', '--', ...kitOnlyPaths(projection.policy))
  writeFileSync(join(root, 'package.json'), projection.manifest)
  git('add', '--', 'package.json')
}
