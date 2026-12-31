#!/usr/bin/env bun
import { type ChildProcess, spawn } from 'node:child_process'
import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { constants } from 'node:os'
import { join, resolve } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { KitAppsError } from './lib/kit-apps.ts'
import {
  checkIgnoredCollisions,
  resolveOmittedLockConflict,
  updateRetiredOmissions,
} from './lib/kit-upgrade-omissions.ts'
import {
  applyKitOnly,
  planUpgradeProjection,
  reportUpgradeProjection,
  type UpgradeProjection,
} from './lib/kit-upgrade-projection.ts'
import { parseUpgradeArgs, resolveLocally, resolveTip } from './lib/kit-upgrade-target.ts'

const bunFlags = ['--no-env-file', '--config=config/kit/bunfig.gates.toml', '--no-install']
const inheritance = 'config/product/inheritance.json'
const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
delete env.GIT_LITERAL_PATHSPECS
delete env.GIT_GLOB_PATHSPECS
delete env.GIT_NOGLOB_PATHSPECS
delete env.GIT_ICASE_PATHSPECS
let cwd: string | undefined
let child: ChildProcess | undefined
let interrupted: 'SIGINT' | 'SIGTERM' | undefined
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    interrupted ??= signal
    child?.kill(signal)
  })
}

class Stop extends Error {
  constructor(readonly code: number) {
    super()
  }
}

function stop(message: string, code = 1): never {
  console.error(message)
  throw new Stop(code)
}

function checkSignal() {
  if (interrupted) throw new Stop(128 + constants.signals[interrupted])
}

async function run(
  command: string,
  args: string[],
  stdout: 'pipe' | 'inherit' | 'ignore' = 'inherit',
  stderr: 'inherit' | 'ignore' = 'inherit',
  output: 'lines' | 'path' | 'verbatim' = 'lines',
) {
  checkSignal()
  const chunks: Buffer[] = []
  let error: NodeJS.ErrnoException | undefined
  const running = spawn(command, args, { cwd, env, stdio: ['inherit', stdout, stderr] })
  child = running
  running.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
  running.on('error', (failure: NodeJS.ErrnoException) => {
    error = failure
  })
  const { promise, resolve: closed } = Promise.withResolvers<{
    code: number | null
    signal: NodeJS.Signals | null
  }>()
  running.once('close', (code, signal) => closed({ code, signal }))
  const result = await promise
  child = undefined
  checkSignal()
  if (result.signal) throw new Stop(128 + constants.signals[result.signal])
  if (error) {
    if (stderr !== 'ignore')
      console.error(error.code === 'ENOENT' ? `${command}: command not found` : error.message)
    return { code: error.code === 'ENOENT' ? 127 : 126, out: '' }
  }
  // Latin-1 is a reversible byte view for ASCII Git tokens and verbatim merge subjects.
  let out = Buffer.concat(chunks).toString('latin1')
  if (output === 'path' && out.endsWith('\n')) out = out.slice(0, -1)
  if (output === 'lines') out = out.replace(/\n+$/, '')
  return { code: result.code ?? 1, out }
}

const git = (...args: string[]) => run('git', args)
const readGit = (...args: string[]) => run('git', args, 'pipe')
const quietGit = (...args: string[]) => run('git', args, 'pipe', 'ignore')
const gitCommands = {
  read: readGit,
  quiet: quietGit,
  write: git,
  blob: (id: string) => run('git', ['cat-file', 'blob', id], 'pipe', 'inherit', 'verbatim'),
}

function gitPath(bytes: string) {
  // Bash command substitution discarded every trailing LF, so it could visit
  // another checkout (or miss MERGE_HEAD). Do not act on that ambiguous path.
  if (bytes.endsWith('\n')) stop('stop: Git reported a path ending in a newline')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      Buffer.from(bytes, 'latin1'),
    )
  } catch {
    stop('stop: Git reported a path that is not valid UTF-8')
  }
}

async function preflightDiff(tip: string, name: string, path: string) {
  const diff = await readGit(
    'diff',
    '--no-textconv',
    '--no-ext-diff',
    '-U0',
    'HEAD',
    tip,
    '--',
    path,
  )
  if (diff.code !== 0)
    stop(
      `stop: cannot compare ${path} with the cached ${name} (git diff failed; see the error above)`,
    )
  return diff.out
}

// Whole-tree pin sets: a moved step that keeps its pin is not a new pin (go-silex/unkillable-kit#613).
async function tokenPins(ref: string, label: string) {
  const pattern = `[[:alnum:]_.-]+/create-github-app-token@[^[:space:]"']+`
  const flags = ['--no-color', '--no-line-number', '--no-column', '-h', '-o', '-I', '-E']
  const grep = await readGit('grep', ...flags, pattern, ref, '--', '.github/workflows')
  if (grep.code > 1)
    stop(`stop: cannot read .github/workflows at ${label} (git grep failed; see the error above)`)
  return new Set(grep.out.split('\n').filter(Boolean))
}

function releaseComponent(stack: string) {
  let release = false
  let count = 0
  let component: string | undefined
  const bare = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/
  for (const line of stack.split('\n')) {
    if (/^[ \t\v\f\r]*(?:#|$)/.test(line)) continue
    if (/^[^ \t\v\f\r]/.test(line)) {
      release = /^release:[ \t\v\f\r]*(?:#.*)?$/.test(line)
      continue
    }
    if (release && line.startsWith('  component:')) {
      count++
      const value = line
        .slice('  component:'.length)
        .replace(/^[ \t\v\f\r]+|[ \t\v\f\r]+#.*|[ \t\v\f\r]+$/g, '')
      const unquoted = /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value
      if (bare.test(unquoted)) component = unquoted
    }
  }
  return count === 1 ? component : undefined
}

async function reportMergeSubjects(tip: string) {
  const count = await readGit('rev-list', '--count', `HEAD..${tip}`)
  const subjects =
    count.code === 0
      ? await readGit(
          'log',
          '--first-parent',
          '--merges',
          '--reverse',
          '--format=%s',
          `HEAD..${tip}`,
        )
      : count
  if (count.code !== 0 || subjects.code !== 0) {
    console.log('pending range not readable from local history')
    return
  }
  console.log(`Pending commits: ${count.out}`)
  console.log('First-parent merge subjects (oldest first):')
  if (subjects.out) {
    const lines = subjects.out.split('\n')
    process.stdout.write(Buffer.from(`${lines.slice(0, 50).join('\n')}\n`, 'latin1'))
    if (lines.length > 50) console.log(`… ${lines.length - 50} more`)
  }
}

async function reportReleaseTags(tip: string) {
  const stack = await quietGit('show', '--no-textconv', `${tip}:.dev/stack.yml`)
  const component = stack.code === 0 ? releaseComponent(stack.out) : undefined
  if (!component) {
    console.log('Kit release tags not reported: cannot read release.component at the cached tip')
    return
  }
  const releases = await quietGit(
    'for-each-ref',
    `--merged=${tip}`,
    '--no-merged=HEAD',
    '--sort=refname',
    '--sort=creatordate',
    '--format=%(refname:lstrip=2)',
    `refs/tags/${component}/v*`,
  )
  if (releases.code !== 0) {
    console.log('Kit release tags not readable from local history')
    return
  }
  process.stdout.write(
    Buffer.from(
      `Kit releases in range (oldest first): ${releases.out.replaceAll('\n', ', ') || '(none)'}\n`,
      'latin1',
    ),
  )
}

async function reportPending(tip: string, name: string) {
  if ((await readGit('rev-parse', '--is-shallow-repository')).out === 'true') {
    console.log('shallow clone: pending range not reported; fetch full history to see it')
  } else {
    await reportMergeSubjects(tip)
    await reportReleaseTags(tip)
  }
  const changelog = await quietGit('ls-tree', tip, '--', 'CHANGELOG.md')
  if (/^100(?:644|755) blob [0-9a-f]+\tCHANGELOG\.md$/.test(changelog.out)) {
    console.log(`Kit CHANGELOG at the cached tip: git show ${tip}:CHANGELOG.md`)
  }
  console.log(`upgrade pending against the locally cached ${name} (fetch separately to refresh)`)
}

const resume =
  'stop: inspect the error and resume manually as documented in Pulling kit upgrades; do not restart an open merge'

function required(result: { code: number }) {
  if (result.code !== 0) stop(resume, result.code)
}

async function initialize(args: string[]) {
  const root = await run('git', ['rev-parse', '--show-toplevel'], 'pipe', 'inherit', 'path')
  if (root.out) {
    cwd = gitPath(root.out)
    env.OLDPWD = env.PWD ?? process.cwd()
    env.PWD = cwd
  }
  delete env.LOCK_RANGES_ROOT
  delete env.LOCK_PROVENANCE_ROOT
  const options = parseUpgradeArgs(args)
  if (!options)
    stop(
      'usage: bun run kit-upgrade [--check] [--ref <tag|commit>] | --app-mode-verified-for <full-commit>',
      2,
    )
  const bun = env.KIT_UPGRADE_BUN || 'bun'
  if (
    env.KIT_UPGRADE_BUN &&
    !(
      env.KIT_UPGRADE_HARNESS_SENTINEL &&
      statSync(resolve(cwd ?? '.', env.KIT_UPGRADE_HARNESS_SENTINEL), {
        throwIfNoEntry: false,
      })?.isFile()
    )
  ) {
    stop('stop: KIT_UPGRADE_BUN requires a test harness sentinel')
  }
  const identity = await run('bun', [...bunFlags, 'scripts/kit/resolve-tree-identity.ts'], 'pipe')
  if (!identity.out.startsWith('mode=product ')) stop('stop: kit-upgrade requires a product clone')
  if (!cwd || root.code !== 0) stop(resume)
  return { root: cwd, ...options, bun }
}

async function ensureClean(root: string) {
  const status = await readGit('status', '--porcelain')
  if (status.code !== 0) stop('stop: cannot read the working tree state (git status failed)')
  const mergeHead = status.out
    ? ''
    : (await run('git', ['rev-parse', '--git-path', 'MERGE_HEAD'], 'pipe', 'inherit', 'path')).out
  if (
    status.out ||
    (mergeHead && statSync(resolve(root, gitPath(mergeHead)), { throwIfNoEntry: false })?.isFile())
  ) {
    stop('stop: clean the working tree and finish any in-progress merge first')
  }
}

async function checkNotices(tip: string, name: string, verifiedFor?: string) {
  if (/(?:^|\n)\+[^\n]*"packageManager"/.test(await preflightDiff(tip, name, 'package.json'))) {
    console.error(
      "packageManager moves: Workers Builds reads the pin; for Pages only, set BUN_VERSION just before the bump reaches each project's deploy/<branch> source branch (row 'Kit bumps packageManager')",
    )
  }
  const current = await tokenPins('HEAD', 'HEAD')
  const incoming = await tokenPins(tip, `the cached ${name}`)
  const added = [...incoming].filter((pin) => !current.has(pin))
  if (added.length && verifiedFor !== tip) {
    stop(
      `stop: this range sets a new actions/create-github-app-token pin (${added.join(', ')}); establish the effective CI_APP_ID mode first (row 'Kit bumps actions/create-github-app-token') for ${tip}`,
    )
  }
}

async function openMerge(root: string, tip: string, bun: string, projection: UpgradeProjection) {
  const { omissions } = projection
  const result = await git(
    '-c',
    'rerere.enabled=false',
    'merge',
    '--no-ff',
    '--no-commit',
    '--no-overwrite-ignore',
    ...(projection.noRenames ? ['-X', 'no-renames'] : []),
    tip,
  )
  const path = await run(
    'git',
    ['rev-parse', '--git-path', 'MERGE_HEAD'],
    'pipe',
    'inherit',
    'path',
  )
  required(path)
  const mergeHead = resolve(root, gitPath(path.out))
  if (
    !statSync(mergeHead, { throwIfNoEntry: false })?.isFile() ||
    readFileSync(mergeHead, 'utf8') !== `${tip}\n`
  ) {
    stop(
      'stop: Git did not open a merge for the incoming Kit tip; nothing was pruned',
      result.code || 1,
    )
  }
  if (omissions) {
    required(
      await git(
        'rm',
        '-q',
        '-r',
        '-f',
        '--ignore-unmatch',
        '--',
        ...omissions.omitted.map((name) => `:(literal)apps/${name}`),
      ),
    )
    await updateRetiredOmissions(root, omissions, gitCommands)
  }
  await applyKitOnly(root, projection, gitCommands)
  let conflicts = await readGit('diff', '--name-only', '--diff-filter=U', '-z')
  required(conflicts)
  if (omissions && conflicts.out === 'bun.lock\0') {
    await resolveOmittedLockConflict(root, tip, omissions, gitCommands, () =>
      run(bun, ['--no-env-file', 'install', '--offline', '--ignore-scripts']),
    )
    conflicts = await readGit('diff', '--name-only', '--diff-filter=U', '-z')
    required(conflicts)
  }
  if (conflicts.out || (result.code !== 0 && !projection.noRenames)) {
    stop(
      'stop: resolve the merge conflict, refresh the inheritance marker to the merged tip, then continue manually as documented in Pulling kit upgrades',
    )
  }
}

async function commitMerge(root: string, tip: string, bun: string, projection: UpgradeProjection) {
  const { omissions } = projection
  await openMerge(root, tip, bun, projection)
  if ((await quietGit('cat-file', '-e', 'HEAD:LICENSE')).code === 0) {
    required(await git('restore', '--source=HEAD', '--staged', '--worktree', '--', 'LICENSE'))
  } else {
    required(await git('rm', '-q', '-f', '--ignore-unmatch', '--', 'LICENSE'))
  }
  required(await git('diff', '--no-textconv', '--no-ext-diff', '--quiet', 'HEAD', '--', 'LICENSE'))
  checkSignal()
  try {
    writeFileSync(join(root, inheritance), `{\n  "version": 1,\n  "upstreamCommit": "${tip}"\n}\n`)
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    stop(resume)
  }
  required(await git('add', 'bun.lock', inheritance))
  if ((await run(bun, ['install', '--frozen-lockfile', '--minimum-release-age', '0'])).code !== 0) {
    stop(
      'stop: merge remains open; frozen install of the merged lock failed (see the error above); repair the lock and resume as documented in Pulling kit upgrades',
    )
  }
  if ((await run(bun, ['run', 'lock-ranges:check'])).code !== 0) {
    stop(
      'stop: merge remains open; resolve lock-ranges findings by owner and resume as documented in Pulling kit upgrades',
    )
  }
  if (omissions && (await run(bun, ['run', 'lock-provenance:check'])).code !== 0) {
    stop(
      'stop: merge remains open; resolve lock-provenance findings and resume as documented in Pulling kit upgrades',
    )
  }
  required(await git('commit', '-m', `chore(kit): merge Kit ${tip.slice(0, 12)}`))
}

async function refreshDependabot(tip: string) {
  if (
    (
      await git(
        'diff',
        '--no-textconv',
        '--no-ext-diff',
        '--quiet',
        tip,
        '--',
        '.github/dependabot.yml',
      )
    ).code !== 0
  ) {
    required(await run('bun', [...bunFlags, 'scripts/kit/configure-product-dependabot.ts']))
    required(await git('add', '.github/dependabot.yml'))
    if ((await git('diff', '--cached', '--quiet', '--', '.github/dependabot.yml')).code !== 0) {
      required(await git('commit', '-m', 'chore(deps): refresh Product Dependabot scan'))
    }
  }
}

async function finalize(bun: string, tip: string) {
  // Refresh only against the recorded tip; an older one is a superseded parent.
  if ((await quietGit('grep', '-qF', `"${tip}"`, 'HEAD', '--', inheritance)).code === 0) {
    await refreshDependabot(tip)
    if ((await run(bun, ['run', 'zero-edit'])).code === 0) return
  }
  stop(
    'stop: merge is committed; resolve zero-edit findings or intentionally refresh exceptions as documented',
  )
}

async function main(args: string[]) {
  const { root, check, ref, verifiedFor, bun } = await initialize(args)
  const name = ref ?? 'upstream/main'
  let tip: string | undefined
  if (check || ref !== undefined) tip = await resolveLocally(check, ref, env, gitCommands)
  await ensureClean(root)
  if (!tip) {
    required(await git('fetch', 'upstream'))
    tip = await resolveTip(gitCommands)
  }
  await checkNotices(tip, name, verifiedFor)
  if ((await git('merge-base', '--is-ancestor', tip, 'HEAD')).code === 0) {
    // Ancestry is not proof. A tree that passes needs no refresh, nor the identity a refresh requires.
    if (!check && (await run(bun, ['run', 'zero-edit'])).code !== 0) await finalize(bun, tip)
    console.log(`already up to date with ${name}`)
    return 0
  }
  const projection = await planUpgradeProjection(root, tip, env, gitCommands)
  if (check) {
    await reportPending(tip, name)
    await reportUpgradeProjection(projection, tip, gitCommands)
    return 0
  }
  await checkIgnoredCollisions(root, tip, projection.noRenames, gitCommands)
  await commitMerge(root, tip, bun, projection)
  await finalize(bun, tip)
  return 0
}

try {
  process.exitCode = await main(process.argv.slice(2))
  checkSignal()
} catch (error) {
  if (error instanceof KitAppsError) {
    // The omission loader uses synchronous Git: allow a queued signal handler to run.
    await setImmediate()
    if (interrupted) process.exitCode = 128 + constants.signals[interrupted]
    else {
      console.error(`stop: ${error.message}`)
      process.exitCode = 1
    }
  } else if (error instanceof Stop) process.exitCode = error.code
  else throw error
}
