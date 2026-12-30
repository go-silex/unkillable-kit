import { lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { KitAppsError, ZONES_FILE } from './kit-apps.ts'
import {
  checkProjectionInputs,
  type KitOnly,
  kitOnly,
  kitOnlyPaths,
  productManifest,
} from './kit-only.ts'
import {
  type Git,
  mergeBases,
  type Omissions,
  planUpgradeOmissions,
  refuseCrossingRenames,
  reportOmissionChanges,
} from './kit-upgrade-omissions.ts'

type Tooling = { policy: KitOnly; manifest: string }
export type UpgradeProjection = {
  omissions: Omissions | undefined
  noRenames: boolean
  kitOnly?: Tooling
}

const marker = 'config/product/inheritance.json'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

async function blob(git: Git, spec: string) {
  const result = await git.blob(spec)
  if (result.code !== 0) throw new KitAppsError(`cannot read ${spec}`)
  return decoder.decode(Buffer.from(result.out, 'latin1'))
}

async function policyAt(git: Git, rev: string) {
  const listed = await git.read('ls-tree', '--name-only', rev, '--', ZONES_FILE)
  if (listed.code !== 0) throw new KitAppsError(`cannot inspect ${rev}:${ZONES_FILE}`)
  return listed.out ? kitOnly(await blob(git, `${rev}:${ZONES_FILE}`)) : undefined
}

async function entries(git: Git, rev: string, paths: string[]) {
  const tree = await git.read('ls-tree', '-z', rev, '--', 'package.json', ...paths)
  if (tree.code !== 0) throw new KitAppsError(`cannot list Kit-only paths at ${rev}`)
  const files = new Map<string, string>()
  for (const record of tree.out.split('\0')) {
    if (!record) continue
    const [mode, file] = record.split('\t')
    if (!/^100(644|755) blob /.test(mode)) throw new KitAppsError(`not a regular Kit file: ${file}`)
    files.set(file, mode)
  }
  return files
}

async function inheritedFiles(
  root: string,
  tip: string,
  pin: string,
  git: Git,
  policy: KitOnly,
  previous?: KitOnly,
) {
  const paths = kitOnlyPaths(policy)
  const incoming = await entries(git, tip, paths)
  const inherited = await entries(git, pin, paths)
  const current = await entries(git, 'HEAD', paths)
  const present: string[] = []
  for (const file of policy.files) {
    if (!incoming.has(file))
      throw new KitAppsError(`missing Kit-only file at incoming tip: ${file}`)
    if (current.has(file)) {
      if (previous?.files.includes(file) || current.get(file) !== inherited.get(file))
        throw new KitAppsError(`Kit-only path has checked-in Product edits: ${file}`)
      present.push(file)
    } else if (lstatSync(join(root, file), { throwIfNoEntry: false })) {
      throw new KitAppsError(`local or ignored file would be overwritten: ${file}`)
    }
  }
  return present
}

/** A Product never owns the lines we replace. Refuse deviations before opening a merge. */
async function planTooling(root: string, tip: string, env: NodeJS.ProcessEnv, git: Git) {
  const policy = await policyAt(git, tip)
  if (!policy) {
    if (await policyAt(git, 'HEAD')) throw new KitAppsError('incoming Kit lost its kit_only policy')
    return
  }
  const pin = JSON.parse(await blob(git, `HEAD:${marker}`))?.upstreamCommit
  if (typeof pin !== 'string' || !/^[0-9a-f]{40}$/i.test(pin))
    throw new KitAppsError(`${marker}: upstreamCommit must be a full commit SHA`)
  if ((await git.quiet('merge-base', '--is-ancestor', pin, 'HEAD')).code !== 0)
    throw new KitAppsError(`${marker}: inherited commit must be an ancestor of HEAD`)
  const previous = await policyAt(git, pin)
  const present = await inheritedFiles(root, tip, pin, git, policy, previous)
  const source = await blob(git, `${pin}:package.json`)
  const expected = previous ? productManifest(source, previous) : source
  if ((await blob(git, 'HEAD:package.json')) !== expected)
    throw new KitAppsError('Kit-only path has checked-in Product edits: package.json')
  checkProjectionInputs(root, present, env)
  return { policy, manifest: productManifest(await blob(git, `${tip}:package.json`), policy) }
}

export async function planUpgradeProjection(
  root: string,
  tip: string,
  env: NodeJS.ProcessEnv,
  git: Git,
): Promise<UpgradeProjection> {
  const omissions = await planUpgradeOmissions(root, tip, env, git)
  let tooling: Tooling | undefined
  try {
    tooling = await planTooling(root, tip, env, git)
  } catch (error) {
    throw new KitAppsError(error instanceof Error ? error.message : String(error))
  }
  const files = tooling && new Set(tooling.policy.files)
  const noRenames = !!(omissions || files)
  if (noRenames) {
    // Scan both omission kinds once per base. Disabling merge renames prevents Kit edits
    // from following a copy of an omitted file into a Product-owned destination.
    for (const base of omissions?.bases ?? (await mergeBases(tip, git))) {
      const diff = await git.read(
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--find-renames',
        '-l0',
        '--diff-filter=R',
        '--name-status',
        '-z',
        base,
        tip,
      )
      if (diff.code !== 0) throw new KitAppsError('cannot check renames across omitted paths')
      refuseCrossingRenames(omissions?.omitted ?? [], diff.out, files)
    }
  }
  return { omissions, noRenames, kitOnly: tooling }
}

export async function reportUpgradeProjection(
  projection: UpgradeProjection,
  tip: string,
  git: Git,
) {
  if (projection.omissions) await reportOmissionChanges(projection.omissions, tip, git)
  const policy = projection.kitOnly?.policy
  if (!policy) return
  console.log(
    `Product omits ${policy.files.length} Kit-only files and ${policy.scripts.length} root commands`,
  )
}

export async function applyKitOnly(root: string, projection: UpgradeProjection, git: Git) {
  const work = projection.kitOnly
  if (!work) return
  const removed = await git.write(
    'rm',
    '-q',
    '-f',
    '--ignore-unmatch',
    '--',
    ...kitOnlyPaths(work.policy),
  )
  if (removed.code !== 0)
    throw new KitAppsError('could not prune Kit-only paths; merge remains open')
  writeFileSync(join(root, 'package.json'), work.manifest)
  if ((await git.write('add', '--', 'package.json')).code !== 0)
    throw new KitAppsError('could not stage the projected package.json; merge remains open')
}
