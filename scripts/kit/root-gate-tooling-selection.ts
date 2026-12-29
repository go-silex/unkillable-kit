import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { committedPaths, pullRequestCheckout } from './root-gate-ci-context'
import {
  git,
  kitReason,
  productPullRequestReason,
  productPushReason,
  quoteReasonValue,
  root,
} from './root-gate-tooling-inputs'

function parseArgs(args: string[]) {
  let base = ''
  let head = ''
  let mainPush = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--kit-main-push' && !mainPush) mainPush = true
    else if (args[i] === '--base' && !base && args[i + 1]) base = args[++i]
    else if (args[i] === '--head' && !head && args[i + 1]) head = args[++i]
    else throw new Error('invalid arguments')
  }
  return { base, head, mainPush }
}

// GitHub checks a pull request on its merge checkout; an advanced base keeps the lane.
function pullRequestOf(base: string, head: string) {
  const pr = pullRequestCheckout(root)
  if (pr && (base !== pr.base || head !== pr.checkout))
    throw new Error('tooling revisions do not match pull-request checkout')
  return pr
}

// Explicit revisions are full commit SHAs; without them a branch checkout is compared with the
// default remote branch.
function mergeRange(base: string, head: string) {
  if (Boolean(base) !== Boolean(head)) throw new Error('base and head must be supplied together')
  if (base && !(/^[0-9a-f]{40}$/.test(base) && /^[0-9a-f]{40}$/.test(head)))
    throw new Error('explicit revisions must be full commit SHAs')
  if (git(['rev-parse', '--is-shallow-repository']).trim() !== 'false')
    throw new Error('shallow repository')
  if (!base) git(['symbolic-ref', '--quiet', 'HEAD'])
  const baseRef = base || git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).trim()
  const headRef = head || 'HEAD'
  const baseSha = git(['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]).trim()
  const headSha = git(['rev-parse', '--verify', '--end-of-options', `${headRef}^{commit}`]).trim()
  if (headSha !== git(['rev-parse', '--verify', 'HEAD^{commit}']).trim())
    throw new Error('head does not match checkout')
  const mergeBase = git(['merge-base', baseSha, headSha]).trim()
  if (!mergeBase) throw new Error('missing merge base')
  return { mergeBase, headSha }
}

export type RunSelection = { run: true; reason: string }
export type Selection =
  RunSelection | { run: false; pathsChecked: number; push?: { updates: number; bases: number } }

// A pre-push selection covers the branch of an open pull request (root-gate-push-selection.ts).
export function select(args: string[], prePush = false): Selection {
  const { base, head, mainPush } = parseArgs(args)
  const pr = pullRequestOf(base, head)
  if (pr?.baseAdvanced)
    return { run: true, reason: `pull-request base advanced past event base ${pr.base}` }
  git(['rev-parse', '--git-dir'])
  const identity = execFileSync(
    process.execPath,
    [
      '--no-env-file',
      `--config=${join(root, 'config/kit/bunfig.gates.toml')}`,
      join(root, 'scripts/kit/resolve-tree-identity.ts'),
    ],
    {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ROOT: root, EXTRACT_MODE: '', EXTRACT_HARNESS_SENTINEL: '' },
    },
  ).trim()
  const product = /^mode=product identity=/.test(identity)
  if (!/^mode=(?:product|kit) identity=/.test(identity)) throw new Error('unknown tree identity')
  if (mainPush && !product)
    return { run: true, reason: `Kit push to ${quoteReasonValue('refs/heads/main')}` }
  const { mergeBase, headSha } = mergeRange(base, head)
  const paths = [
    ...committedPaths(root, mergeBase, headSha),
    ...git(['diff', '--no-renames', '--name-only', '-z', 'HEAD', '--']).split('\0'),
    ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0'),
  ].filter(Boolean)
  const reason = !product
    ? kitReason(paths)
    : pr || prePush
      ? productPullRequestReason(paths, mergeBase, headSha)
      : productPushReason(paths)
  return reason !== undefined ? { run: true, reason } : { run: false, pathsChecked: paths.length }
}

export class NonHeadPush extends Error {}

/** An exit status: 0 runs the lane, 3 skips it, 2 refuses the push. */
export type Decision = 0 | 2 | 3

/** Prints the decision of `choose`, with its reason through `note`. Uncertainty runs the lane. */
export function decide(choose: () => Selection, note: (line: string) => void): Decision {
  try {
    const selection = choose()
    const decision = `tooling lane: ${selection.run ? 'run' : 'skip'}`
    const reason = selection.run
      ? selection.reason
      : `no matching changed paths; checked ${selection.pathsChecked} path(s)${selection.push ? ` across ${selection.push.updates} update(s) and ${selection.push.bases} base comparison(s)` : ''}`
    note(`${decision} (${reason})`)
    // CI skips the lane only on this line, alone on stdout, with status 3: Bun ends a script that
    // cannot load with 1.
    console.log(decision)
    return selection.run ? 0 : 3
  } catch (error) {
    if (error instanceof NonHeadPush) {
      note(`tooling lane: refusing push (${error.message})`)
      return 2
    }
    note(
      `tooling lane: run (selection failed: ${error instanceof Error ? error.message : String(error)})`,
    )
    return 0
  }
}

if (import.meta.main) process.exitCode = decide(() => select(process.argv.slice(2)), console.error)
