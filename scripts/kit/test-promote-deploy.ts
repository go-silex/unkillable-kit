#!/usr/bin/env bun
import './lib/hermetic-git-preload'

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  accessSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { constants as osConstants } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { promotionWorkflowCases } from './lib/satellite-workflow-test'
import { chomp, createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dirname, '../..')
const SCRIPT = join(kitRoot, 'scripts/kit/promote-deploy.ts')
const INSTALLER = join(kitRoot, 'scripts/kit/actionlint-check.ts')
const SUPERVISOR = join(kitRoot, 'scripts/kit/actionlint-check.sh')
const GATE_CONFIG = join(kitRoot, 'config/kit/bunfig.gates.toml')
const BUN = process.execPath
const suite = createSuite('promote-deploy self-test')
const env = hermeticGitEnv()
const tmp = tempDir('promote-deploy.')
const bin = join(tmp, 'bin')
const fixtures = join(tmp, 'runs')
const origin = join(tmp, 'origin.git')
const work = join(tmp, 'work')
const checkBin = join(tmp, 'check-bin')
const workflowPaths = [
  '.github/workflows/ci.yml',
  '.github/workflows/secret-scan.yml',
  '.github/workflows/product-ci.yml',
]
const DEFAULT_DECLARATION = '{"workflows":[".github/workflows/product-ci.yml"]}'
const CHECK_OK_NONE = 'check OK (0 product workflow(s), source branch main)'
const CHECK_OK_ONE = 'check OK (1 product workflow(s), source branch main)'
const commandLine = /(?:^|\n)(?:::|##\[)/

function mkdir(...paths: string[]) {
  for (const path of paths) mkdirSync(path, { recursive: true })
}

function lines(path: string, ...contents: string[]) {
  writeFileSync(path, `${contents.join('\n')}\n`)
}

function remove(...paths: string[]) {
  for (const path of paths) rmSync(path, { recursive: true, force: true })
}

function shim(path: string, body: string) {
  writeFileSync(path, `#!${BUN}\n${body}\n`, { mode: 0o755 })
}

function checked(
  command: string,
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
) {
  const result = run(command, args, options)
  assert.equal(result.code, 0, `${command} ${args.join(' ')}\n${result.stdout}${result.stderr}`)
  return chomp(result.stdout)
}

function git(...args: string[]) {
  return checked('git', args, { env })
}

function gitWork(...args: string[]) {
  return git('-C', work, ...args)
}

// Both descriptors must refer to the same open file to preserve the CLI's output order.
function invoke(
  command: string,
  args: string[],
  cwd: string,
  commandEnv: NodeJS.ProcessEnv,
  split = false,
) {
  const { code, stdout, stderr } = run(command, args, { cwd, env: commandEnv, mergeOutput: !split })
  return { code, out: chomp(stdout + stderr), stdout, stderr }
}

let rc = 0
let out = ''
let promoted = ''

function expect(name: string, passed: boolean) {
  suite.test(name, () =>
    assert.ok(passed, `exit ${rc}${promoted ? `, promoted ${promoted}` : ''}\n${out}`),
  )
}

interface WorkflowRun {
  id: number
  name: string
  path: string
  status: string
  conclusion: string | null
}

let nextId = 100
function makeRun(path: string, state: string, name = ''): WorkflowRun {
  const pending = state === 'queued' || state === 'in_progress'
  return {
    id: ++nextId,
    name:
      name ||
      (path.endsWith('/ci.yml')
        ? 'CI'
        : path.endsWith('/secret-scan.yml')
          ? 'Secret scan'
          : 'Product CI'),
    path,
    status: pending ? state : 'completed',
    conclusion: pending ? null : state,
  }
}

function fixturePath(branch: string, sha: string) {
  return join(fixtures, branch, `${sha}.json`)
}

function readRuns(
  branch: string,
  sha: string,
): { total_count: number; workflow_runs: WorkflowRun[] } {
  return JSON.parse(readFileSync(fixturePath(branch, sha), 'utf8'))
}

function writeRuns(
  branch: string,
  sha: string,
  workflow_runs: WorkflowRun[],
  count = workflow_runs.length,
) {
  mkdir(join(fixtures, branch))
  lines(fixturePath(branch, sha), JSON.stringify({ total_count: count, workflow_runs }))
}

function runs(branch: string, sha: string, ci: string, scan: string, product = 'absent') {
  writeRuns(
    branch,
    sha,
    [ci, scan, product].flatMap((state, index) =>
      state === 'absent' ? [] : [makeRun(workflowPaths[index]!, state)],
    ),
  )
}

function addRun(branch: string, sha: string, path: string, state: string, name?: string) {
  const fixture = readRuns(branch, sha)
  fixture.workflow_runs.push(makeRun(path, state, name))
  writeRuns(branch, sha, fixture.workflow_runs)
}

function reverseRuns(branch: string, sha: string) {
  const fixture = readRuns(branch, sha)
  writeRuns(branch, sha, fixture.workflow_runs.reverse(), fixture.total_count)
}

function commit(message: string) {
  lines(join(work, 'f.txt'), message)
  gitWork('add', 'f.txt')
  gitWork('commit', '-q', '-m', message)
  return gitWork('rev-parse', 'HEAD')
}

function pinOrigin(sha: string, source = 'main') {
  gitWork(
    'push',
    '-q',
    '-f',
    'origin',
    `${sha}:refs/heads/${source}`,
    `${sha}:refs/heads/deploy/${source}`,
  )
}

function commitProduct(message: string, json: string) {
  const product = join(work, 'config/product')
  mkdir(product)
  lines(join(product, 'inheritance.json'), '{"version":1}')
  if (json === '-') remove(join(product, 'deploy-gate.json'))
  else lines(join(product, 'deploy-gate.json'), json)
  gitWork('add', '-A', '--', 'config/product')
  gitWork('commit', '-q', '-m', message)
  return gitWork('rev-parse', 'HEAD')
}

function remoteRef(branch: string) {
  const result = run(
    'git',
    ['-C', origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`],
    { env },
  )
  return result.code === 0 ? chomp(result.stdout) : 'none'
}

function gate(source = 'main', split = false, extra: NodeJS.ProcessEnv = {}) {
  const output = join(tmp, 'gh-output')
  writeFileSync(output, '')
  const result = invoke(
    BUN,
    ['--no-install', '--no-env-file', `--config=${GATE_CONFIG}`, SCRIPT],
    work,
    {
      ...env,
      PATH: `${bin}:${env.PATH}`,
      PROMOTE_TEST_RUNS: fixtures,
      GITHUB_REPOSITORY: 'example/kit',
      SOURCE_BRANCH: source,
      GITHUB_OUTPUT: output,
      ...extra,
    },
    split,
  )
  rc = result.code
  out = result.out
  const outputs = readFileSync(output, 'utf8').split('\n')
  function value(key: string) {
    return chomp(
      outputs
        .filter((line) => line.startsWith(`${key}=`))
        .map((line) => line.slice(key.length + 1))
        .join('\n'),
    )
  }
  promoted = value('promote')
  // Same non-forced push as the workflow, even if the decision exit is nonzero.
  if (promoted) gitWork('push', '-q', 'origin', `${promoted}:refs/heads/${value('target')}`)
  return result
}

function checkBlocked(label: string, ci: string, scan: string, baseline: string) {
  const sha = commit(label)
  gitWork('push', '-q', 'origin', 'main')
  runs('main', sha, ci, scan)
  gate('main')
  expect(
    `${label} keeps deploy/main`,
    rc === 0 && remoteRef('deploy/main') === baseline && !promoted,
  )
  gitWork('reset', '-q', '--hard', baseline)
  gitWork('push', '-q', '-f', 'origin', 'main')
}

function restoreKit(sha: string) {
  gitWork('checkout', '-q', 'main')
  gitWork('reset', '-q', '--hard', sha)
  gitWork('clean', '-q', '-fd')
  pinOrigin(sha)
}

function gitIdentity(dir: string) {
  git('-C', dir, 'init', '-q', '-b', 'main')
  git('-C', dir, 'config', 'user.email', 'kit@example.com')
  git('-C', dir, 'config', 'user.name', 'kit')
  git('-C', dir, 'config', 'commit.gpgsign', 'false')
}

function promoteKitBaselineCases(): string {
  console.log('== promote-deploy self-test ==')
  mkdir(bin, fixtures, work)
  shim(
    join(bin, 'gh'),
    String.raw`
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
if (/^repos\/example\/kit\/activity\?ref=refs\/heads\/deploy\/(main|staging)&per_page=1$/.test(args[1] ?? '')) {
  process.stdout.write(process.env.PROMOTE_TEST_ACTIVITY ?? '[]')
  process.exit(0)
}
const match = args[1]?.match(/^repos\/example\/kit\/actions\/runs\?head_sha=([0-9a-f]{40})&event=push&branch=(main|staging)&per_page=100$/)
if (args.length !== 2 || args[0] !== 'api' || !match) {
  console.error('gh stub: unexpected call: ' + args.join(' '))
  process.exit(1)
}
const file = join(process.env.PROMOTE_TEST_RUNS!, match[2]!, match[1] + '.json')
process.stdout.write(existsSync(file) ? readFileSync(file) : '{"total_count":0,"workflow_runs":[]}\n')
`,
  )
  git('init', '-q', '--bare', origin)
  gitIdentity(work)
  gitWork('remote', 'add', 'origin', origin)
  const A = commit('a')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', A, 'success', 'success')

  // 1 — no deploy branch: bootstrap is an operator step, never an implicit trust.
  gate('main')
  expect(
    'missing deploy/main is refused (bootstrap)',
    rc !== 0 && remoteRef('deploy/main') === 'none' && out.includes('bootstrap'),
  )
  // Off the shared bin: only these two calls see a git that fails ls-remote.
  const lsBin = join(tmp, 'ls-remote-bin')
  mkdir(lsBin)
  shim(
    join(lsBin, 'git'),
    `
if (process.argv[2] === 'ls-remote') {
  console.error('fatal: Authentication failed for ghs_fixtureLeak9')
  process.exit(Number(process.env.PROMOTE_LS_REMOTE_CODE))
}
const git = Bun.spawnSync([process.env.REAL_GIT_BIN, ...process.argv.slice(2)], {
  stdout: 'inherit',
  stderr: 'inherit',
})
process.exit(git.exitCode ?? 1)
`,
  )
  for (const code of [128, 1]) {
    gate('main', false, {
      PATH: `${lsBin}:${bin}:${env.PATH}`,
      REAL_GIT_BIN: which('git'),
      PROMOTE_LS_REMOTE_CODE: String(code),
    })
    expect(
      `ls-remote exit ${code} is a read failure, not a missing branch`,
      rc !== 0 &&
        !promoted &&
        remoteRef('deploy/main') === 'none' &&
        out
          .split('\n')
          .some((line) => line.endsWith(`cannot read refs/heads/deploy/main: exit ${code}`)) &&
        !out.includes('bootstrap') &&
        !out.includes('ghs_fixtureLeak9') &&
        !out.includes('Authentication failed'),
    )
  }
  gitWork('push', '-q', 'origin', `${A}:refs/heads/deploy/main`)

  // 2 — green: promoted to exactly that SHA.
  const B = commit('b')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', B, 'success', 'success')
  gate('main')
  expect('green push runs promote that SHA', rc === 0 && remoteRef('deploy/main') === B)

  // 3..7 — anything short of success on either kit workflow keeps deploy/main where it is.
  checkBlocked('red ci', 'failure', 'success', B)
  checkBlocked('cancelled secret scan', 'success', 'cancelled', B)
  checkBlocked('skipped ci', 'skipped', 'success', B)
  checkBlocked('queued secret scan', 'success', 'queued', B)
  checkBlocked('missing secret scan run', 'success', 'absent', B)

  // 8 — each workflow path is decided by its highest run ID, regardless of API result order.
  const C = commit('c')
  gitWork('push', '-q', 'origin', 'main')

  // An older green CI run must not outvote a newer red CI run in either API order.
  runs('main', C, 'success', 'success')
  addRun('main', C, '.github/workflows/ci.yml', 'failure')
  gate('main')
  expect(
    'latest run of a workflow decides (newer failure beats older success)',
    rc === 0 && remoteRef('deploy/main') === B && !promoted,
  )
  reverseRuns('main', C)
  gate('main')
  expect(
    'newer failure beats older success when the API returns newest first',
    rc === 0 && remoteRef('deploy/main') === B && !promoted,
  )

  // The inverse remains promotable in either order: an older red CI run yields to a newer green rerun.
  runs('main', C, 'failure', 'success')
  addRun('main', C, '.github/workflows/ci.yml', 'success')
  gate('main')
  expect(
    'newer success beats older failure',
    rc === 0 && remoteRef('deploy/main') === C && promoted === C,
  )
  gitWork('push', '-q', 'origin', `+${B}:refs/heads/deploy/main`)
  reverseRuns('main', C)
  gate('main')
  expect(
    'newer success beats older failure when the API returns newest first',
    rc === 0 && remoteRef('deploy/main') === C && promoted === C,
  )
  gitWork('push', '-q', 'origin', `+${B}:refs/heads/deploy/main`)

  // 9 — newest not green yet, an older one is: promote the older, never the untested newer.
  const D = commit('d')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', D, 'in_progress', 'success')
  runs('main', C, 'success', 'success')
  gate('main')
  expect(
    'promotes the newest green commit, never a newer untested one',
    rc === 0 && remoteRef('deploy/main') === C,
  )

  // 10 — deploy/main already at the tip's newest green: nothing to do, never backwards.
  runs('main', D, 'success', 'success')
  gate('main')
  gate('main')
  expect(
    'up to date: no push, no rewind',
    rc === 0 && remoteRef('deploy/main') === D && !promoted && out.includes('nothing to promote'),
  )

  // 11 — deploy/main diverged (hand push off main): refused, never forced.
  gitWork('switch', '-q', '-c', 'side', C)
  const S = commit('side')
  gitWork('switch', '-q', 'main')
  gitWork('push', '-q', 'origin', `+${S}:refs/heads/deploy/main`)
  const E = commit('e')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', E, 'success', 'success')
  gate('main')
  expect(
    'diverged deploy/main is refused, not forced',
    rc !== 0 && remoteRef('deploy/main') === S && out.includes('not an ancestor'),
  )
  gitWork('push', '-q', 'origin', `+${D}:refs/heads/deploy/main`)
  return D
}

function promoteProductBaselineCases(D: string) {
  // 12.. — product mode is the declaration at the resolved deployed SHA, not the worktree.
  const MISS = commitProduct('inheritance only', '-')
  pinOrigin(MISS)
  const CAND = commit('candidate-missing-config')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', CAND, 'success', 'success')
  gate('main')
  expect(
    'product mode without config/product/deploy-gate.json is refused',
    rc !== 0 && out.includes('deploy-gate.json') && remoteRef('deploy/main') === MISS,
  )
  gitWork('reset', '-q', '--hard', MISS)
  const BASE = commitProduct('valid product ci', DEFAULT_DECLARATION)
  pinOrigin(BASE)
  const RED = commit('red-product')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', RED, 'success', 'success', 'failure')
  gate('main')
  expect(
    'product mode: a red product workflow blocks although kit CI is green',
    rc === 0 && remoteRef('deploy/main') === BASE && !promoted,
  )
  gitWork('reset', '-q', '--hard', BASE)
  const BAD = commitProduct('bad path', '{"workflows":[".github/workflows/ci.yml"]}')
  pinOrigin(BAD)
  const AHEAD = commit('ahead-of-bad-config')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', AHEAD, 'success', 'success', 'success')
  gate('main')
  expect(
    'product config naming a non-product workflow is refused',
    rc !== 0 && out.includes('product-*.yml') && remoteRef('deploy/main') === BAD,
  )
  gitWork('reset', '-q', '--hard', BASE)
  pinOrigin(BASE)
  const NAME = commit('wrong-name')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', NAME, 'success', 'success', 'absent')
  addRun('main', NAME, '.github/workflows/product-ci.yml', 'success', 'Product E2E')
  gate('main')
  expect(
    "a declared product workflow not running as 'Product CI' is refused",
    rc !== 0 && out.includes('Product CI') && remoteRef('deploy/main') === BASE,
  )
  runs('main', NAME, 'success', 'success', 'success')
  gate('main')
  expect('product mode: all three green promotes', rc === 0 && remoteRef('deploy/main') === NAME)
  gitWork('reset', '-q', '--hard', BASE)
  remove(join(work, 'config/product/deploy-gate.json'))
  mkdir(join(work, 'config/product/deploy-gate.json'))
  lines(join(work, 'config/product/deploy-gate.json/nested'), 'x')
  gitWork('add', '-A', '--', 'config/product')
  gitWork('commit', '-q', '-m', 'gate path is a tree')
  const UNREAD = gitWork('rev-parse', 'HEAD')
  pinOrigin(UNREAD)
  gate('main')
  expect(
    'an unreadable deploy-gate.json is refused, not a crash',
    rc !== 0 &&
      /REFUSED.*deploy-gate\.json is not readable/s.test(out) &&
      remoteRef('deploy/main') === UNREAD,
  )
  gitWork('reset', '-q', '--hard', BASE)
  const FORGED = commitProduct('forged entry', '{"workflows":["x\\r\\n::error::forged"]}')
  pinOrigin(FORGED)
  gate('main')
  expect(
    'a line break in a refused declaration entry is escaped',
    rc !== 0 &&
      out.includes('REFUSED') &&
      !out.includes('\r') &&
      remoteRef('deploy/main') === FORGED &&
      !commandLine.test(out),
  )
  restoreKit(D)
  mkdir(join(work, 'config/product'))
  lines(join(work, 'config/product/inheritance.json'), '{"version":1}')
  lines(
    join(work, 'config/product/deploy-gate.json'),
    '{"workflows":[".github/workflows/product-e2e.yml"]}',
  )
  const CLEAN = commit('clean-kit')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', CLEAN, 'success', 'success')
  gate('main')
  expect(
    'uncommitted worktree declaration is not the deployed baseline',
    rc === 0 && remoteRef('deploy/main') === CLEAN,
  )
  restoreKit(D)
}

function promoteProductLifecycleCases(D: string) {
  let BASE = commitProduct('deployed product ci', DEFAULT_DECLARATION)
  pinOrigin(BASE)
  const OLD = commit('older-green')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', OLD, 'success', 'success', 'success')
  lines(
    join(work, 'config/product/deploy-gate.json'),
    '{"workflows":[".github/workflows/product-ci.yml",".github/workflows/product-e2e.yml"]}',
  )
  mkdir(join(work, '.github/workflows'))
  lines(
    join(work, '.github/workflows/product-e2e.yml'),
    'name: Product CI',
    'on: [push]',
    'jobs:',
    '  v:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo ok',
  )
  gitWork('add', 'config/product/deploy-gate.json', '.github/workflows/product-e2e.yml')
  gitWork('commit', '-q', '-m', 'declare product-e2e')
  const NEW = gitWork('rev-parse', 'HEAD')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', NEW, 'success', 'success', 'success')
  gate('main')
  expect(
    'a newly declared workflow with no run excludes that candidate',
    rc === 0 && remoteRef('deploy/main') === OLD && out.includes('product-e2e.yml=missing'),
  )
  addRun('main', NEW, '.github/workflows/product-e2e.yml', 'failure')
  gate('main')
  expect(
    'a newly declared red workflow excludes that candidate',
    rc === 0 && remoteRef('deploy/main') === OLD && out.includes('product-e2e.yml=failure'),
  )
  runs('main', NEW, 'success', 'success', 'success')
  addRun('main', NEW, '.github/workflows/product-e2e.yml', 'success')
  gate('main')
  expect(
    'a newly declared green workflow promotes that candidate',
    rc === 0 && remoteRef('deploy/main') === NEW,
  )
  lines(join(work, 'config/product/deploy-gate.json'), DEFAULT_DECLARATION)
  gitWork('add', 'config/product/deploy-gate.json')
  gitWork('commit', '-q', '-m', 'undeclare product-e2e')
  const DROP = gitWork('rev-parse', 'HEAD')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', DROP, 'success', 'success', 'success')
  addRun('main', DROP, '.github/workflows/product-e2e.yml', 'failure')
  gate('main')
  expect(
    'undeclaring a workflow does not erase the deployed obligation',
    rc === 0 && remoteRef('deploy/main') === NEW && !promoted,
  )
  runs('main', DROP, 'success', 'success', 'success')
  addRun('main', DROP, '.github/workflows/product-e2e.yml', 'success')
  gate('main')
  expect(
    'undeclaring while the old push run is green can move the baseline',
    rc === 0 && remoteRef('deploy/main') === DROP,
  )
  gitWork('rm', '-q', '.github/workflows/product-e2e.yml')
  gitWork('commit', '-q', '-m', 'delete retired workflow')
  const GONE = gitWork('rev-parse', 'HEAD')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', GONE, 'success', 'success', 'success')
  gate('main')
  expect(
    'after retirement is promoted the old workflow can be deleted',
    rc === 0 && remoteRef('deploy/main') === GONE,
  )
  restoreKit(D)
  BASE = commitProduct('baseline for bad tip', DEFAULT_DECLARATION)
  pinOrigin(BASE)
  const OLDER = commit('older-than-bad-tip')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', OLDER, 'success', 'success', 'success')
  lines(join(work, 'config/product/deploy-gate.json'), '{')
  gitWork('add', 'config/product/deploy-gate.json')
  gitWork('commit', '-q', '-m', 'invalid tip')
  const TIP = gitWork('rev-parse', 'HEAD')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', TIP, 'success', 'success', 'success')
  gate('main')
  expect(
    'an invalid tip declaration does not stall an older green candidate',
    rc === 0 &&
      remoteRef('deploy/main') === OLDER &&
      out.includes(`deploy-gate.json@${TIP.slice(0, 12)}`) &&
      !out.includes('REFUSED'),
  )
  gitWork('reset', '-q', '--hard', BASE)
  pinOrigin(BASE)
  const OLDER2 = commit('older-than-bad-name')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', OLDER2, 'success', 'success', 'success')
  lines(
    join(work, 'config/product/deploy-gate.json'),
    '{"workflows":[".github/workflows/product-ci.yml",".github/workflows/product-e2e.yml"]}',
  )
  gitWork('add', 'config/product/deploy-gate.json')
  gitWork('commit', '-q', '-m', 'candidate-only wrong name')
  const BADN = gitWork('rev-parse', 'HEAD')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', BADN, 'success', 'success', 'success')
  addRun('main', BADN, '.github/workflows/product-e2e.yml', 'success', 'Product E2E')
  gate('main')
  expect(
    'a candidate-only wrong workflow name excludes that candidate and does not refuse',
    rc === 0 &&
      remoteRef('deploy/main') === OLDER2 &&
      out.includes("runs as 'Product E2E'") &&
      !out.includes('REFUSED'),
  )
  restoreKit(D)
  mkdir(join(work, 'config/product/deploy-gate.json'))
  lines(join(work, 'config/product/deploy-gate.json/nested'), 'x')
  gitWork('add', '-A', '--', 'config/product')
  gitWork('commit', '-q', '-m', 'candidate gate path is a tree')
  const TREE = gitWork('rev-parse', 'HEAD')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', TREE, 'success', 'success')
  gate('main')
  expect(
    'a git read error on a candidate is not treated as an absent declaration',
    rc === 0 &&
      remoteRef('deploy/main') === D &&
      out.includes(`git show ${TREE}:config/product/deploy-gate.json`) &&
      out.includes('not green'),
  )
}

function promoteWorkflowCommandCases() {
  // Append to the current tip. A reset behind origin/main is not a fast-forward.
  remove(join(work, 'config/product'))
  const CMD_OLDER = commitProduct('green before command payload', DEFAULT_DECLARATION)
  gitWork('push', '-q', 'origin', 'main')
  runs('main', CMD_OLDER, 'success', 'success', 'success')
  const declarationEntry = [
    'x',
    '\r\n::set-output name=promote::aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '\n::set-output name=target::deploy/main',
    '\n##[set-output name=promote]bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    '\n::error::forged',
    '\n::add-mask::secret-value',
    '\n::warning::warned',
    '\n::group::grouped',
  ].join('')
  const CMD_JSON = JSON.stringify({ workflows: [declarationEntry] })
  const CMD_TIP = commitProduct('declaration embeds workflow commands', CMD_JSON)
  gitWork('push', '-q', 'origin', 'main')
  runs('main', CMD_TIP, 'success', 'success', 'success')
  const declarationResult = gate('main', true)
  const declarationLog = [declarationResult.stdout, declarationResult.stderr]
  expect(
    'embedded workflow commands stay inert and the older green candidate is selected',
    rc === 0 &&
      promoted === CMD_OLDER &&
      remoteRef('deploy/main') === CMD_OLDER &&
      out.includes('product-*.yml') &&
      out.includes('not green') &&
      !out.includes('REFUSED') &&
      !out.includes('\r') &&
      declarationLog.every(
        (stream) =>
          !(
            commandLine.test(stream) ||
            [
              '::set-output',
              '::error',
              '::add-mask',
              '::warning',
              '::group',
              '##[set-output',
              '##[error',
            ].some((marker) => stream.includes(marker))
          ),
      ),
  )
  const NAME_OLDER = commitProduct('green before command name', DEFAULT_DECLARATION)
  gitWork('push', '-q', 'origin', 'main')
  runs('main', NAME_OLDER, 'success', 'success', 'success')
  const NAME_TIP = commitProduct(
    'run name embeds workflow commands',
    '{"workflows":[".github/workflows/product-ci.yml",".github/workflows/product-e2e.yml"]}',
  )
  gitWork('push', '-q', 'origin', 'main')
  runs('main', NAME_TIP, 'success', 'success', 'success')
  const runName = [
    'Product E2E',
    '\n::set-output name=promote::cccccccccccccccccccccccccccccccccccccccc',
    '\n::add-mask::secret-value',
    '\n##[error]named',
  ].join('')
  addRun('main', NAME_TIP, '.github/workflows/product-e2e.yml', 'success', runName)
  const nameResult = gate('main', true)
  const nameLog = [nameResult.stdout, nameResult.stderr]
  expect(
    'a run name with workflow commands excludes that candidate and stays inert',
    rc === 0 &&
      promoted === NAME_OLDER &&
      remoteRef('deploy/main') === NAME_OLDER &&
      out.includes('runs as') &&
      !out.includes('REFUSED') &&
      nameLog.every(
        (stream) =>
          !(
            commandLine.test(stream) ||
            ['::set-output', '::add-mask', '##[error'].some((marker) => stream.includes(marker))
          ),
      ),
  )
}

function promoteBranchAndHotfixCases(F: string) {
  // 16 — an incomplete API answer (more runs than returned) fails closed.
  const G = commit('g')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', G, 'success', 'success')
  writeRuns('main', G, readRuns('main', G).workflow_runs, 250)
  gate('main')
  expect('paginated run list fails closed', rc !== 0 && remoteRef('deploy/main') === F)

  // 17 — staging promotes to deploy/staging from staging's own push runs.
  gitWork('push', '-q', 'origin', `${F}:refs/heads/staging`, `${F}:refs/heads/deploy/staging`)
  gitWork('switch', '-q', '-c', 'staging', F)
  const H = commit('h')
  gitWork('push', '-q', 'origin', 'staging')
  runs('main', H, 'success', 'success')
  gate('staging')
  expect('staging ignores main-branch runs', remoteRef('deploy/staging') === F && !promoted)
  runs('staging', H, 'success', 'success')
  gate('staging')
  expect(
    'staging promotes to deploy/staging only',
    rc === 0 && remoteRef('deploy/staging') === H && remoteRef('deploy/main') === F,
  )

  // 19 — a red secret scan anywhere in the range blocks, even when a later push is all green.
  gitWork('switch', '-q', 'main')
  runs('main', G, 'success', 'success')
  const P1 = commit('p1-with-key')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', P1, 'success', 'failure')
  const P2 = commit('p2')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', P2, 'success', 'success')
  gate('main')
  // The key-free commit before it (G) may still ship; P1 and anything after it may not.
  expect(
    'a red secret scan earlier in the range blocks every later commit',
    remoteRef('deploy/main') === G && out.includes('range has'),
  )

  // 20 — break-glass: deploy/main = hand-pushed hotfix off main. Once main merges it (merge commit),
  // only commits that descend from the hotfix are candidates, never an older green one without it.
  gitWork('switch', '-q', '-c', 'hotfix', P2)
  lines(join(work, 'hotfix.txt'), 'hotfix')
  gitWork('add', 'hotfix.txt')
  gitWork('commit', '-q', '-m', 'hotfix')
  const HF = gitWork('rev-parse', 'HEAD')
  gitWork('push', '-q', 'origin', `+${HF}:refs/heads/deploy/main`)
  gitWork('switch', '-q', 'main')
  const P3 = commit('p3')
  runs('main', P3, 'success', 'success')
  gitWork('merge', '-q', '--no-ff', '-m', 'merge-hotfix', 'hotfix')
  const MH = gitWork('rev-parse', 'HEAD')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', MH, 'failure', 'success')
  gate('main')
  expect(
    'after a break-glass merge, a green commit without the hotfix is not a candidate',
    rc === 0 && remoteRef('deploy/main') === HF && !promoted,
  )
  runs('main', MH, 'success', 'success')
  gate('main')
  expect('the green merge of the hotfix promotes', rc === 0 && remoteRef('deploy/main') === MH)
}

const API = 'https://api.example.com/health'
const WEB = 'https://www.example.com/health'
type Health = { status?: number; body?: unknown; exit?: number }

function commitHealth(message: string, json: string | null) {
  const file = join(work, 'config/product/deploy-verify.json')
  mkdir(dirname(file))
  if (json === null) remove(file)
  else lines(file, json)
  gitWork('add', '-A', '--', 'config/product')
  return commit(message)
}

// The gate against health targets: `answers` lists what each URL answers, the last one repeating.
function heldPromotionCases(D: string) {
  const answersFile = join(tmp, 'health.json')
  const curlLog = join(tmp, 'curl.log')
  shim(
    join(bin, 'curl'),
    String.raw`
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const url = process.argv.at(-1)!
appendFileSync(process.env.PROMOTE_TEST_CURL_LOG!, url + '\n')
if (process.env.PROMOTE_TEST_HOOK) Bun.spawnSync(['bash', '-c', process.env.PROMOTE_TEST_HOOK])
const file = process.env.PROMOTE_TEST_HEALTH!
const answers = JSON.parse(readFileSync(file, 'utf8'))
const answer = answers[url].length > 1 ? answers[url].shift() : answers[url][0]
if (process.env.PROMOTE_TEST_SEQUENCE) writeFileSync(file, JSON.stringify(answers))
if (answer.exit) process.exit(answer.exit)
const body = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body)
process.stdout.write(body + '\n' + (answer.status ?? 200))
`,
  )
  const serves = (tag: string | null): Health => ({ body: { versionTag: tag } })
  const config = (targets: object) => JSON.stringify({ timeoutMinutes: 1, targets })
  function activity(after: string, secondsAgo: number) {
    const timestamp = new Date(Date.now() - secondsAgo * 1000).toISOString()
    return JSON.stringify([{ after, timestamp: timestamp.replace(/\.\d+Z$/, 'Z') }])
  }
  // Promoted an hour ago unless told otherwise: one round decides.
  function held(answers: Record<string, Health[]>, extra: NodeJS.ProcessEnv = {}, source = 'main') {
    writeFileSync(answersFile, JSON.stringify(answers))
    writeFileSync(curlLog, '')
    gate(source, false, {
      PROMOTE_TEST_HEALTH: answersFile,
      PROMOTE_TEST_CURL_LOG: curlLog,
      PROMOTE_TEST_ACTIVITY: activity(remoteRef(`deploy/${source}`), 3600),
      ...extra,
    })
    return readFileSync(curlLog, 'utf8').split('\n').filter(Boolean)
  }
  // A deployed with `json`, then B green and ahead of it.
  function deployed(json: string | null, next: string | null = json) {
    restoreKit(D)
    const A = commitHealth('served-a', json)
    pinOrigin(A)
    const B = commitHealth('green-b', next)
    gitWork('push', '-q', 'origin', 'main')
    runs('main', B, 'success', 'success')
    return { A, B }
  }
  const stays = (sha: string) => rc === 1 && !promoted && remoteRef('deploy/main') === sha
  const both = config({ main: [API, WEB] })

  let { A, B } = deployed(null, both)
  let asked = held({})
  expect(
    'no health config at the deployed SHA: promoted without a request, even if the candidate adds one',
    rc === 0 && promoted === B && asked.length === 0,
  )
  ;({ A, B } = deployed(config({ staging: [API] })))
  asked = held({})
  expect('no target for this branch: no request', rc === 0 && promoted === B && asked.length === 0)

  ;({ A, B } = deployed(both, null))
  asked = held({ [API]: [serves(A)], [WEB]: [serves(D)] })
  expect(
    'one target on an older commit holds, even if the candidate drops the config',
    stays(A) && asked.length === 2 && out.includes(`stays on ${A}`),
  )
  for (const [label, answer] of [
    ['a null tag', serves(null)],
    ['a 503 with the right tag', { ...serves(A), status: 503 }],
    ['a body that is not JSON', { body: 'ok' }],
    ['no answer', { exit: 7 }],
    ['the tag of the candidate', serves(B)],
  ] as const) {
    held({ [API]: [serves(A)], [WEB]: [answer] })
    expect(`${label} holds the promotion`, stays(A))
  }
  held({ [API]: [serves(A)], [WEB]: [serves(A)] })
  expect('every target on the deployed SHA promotes', rc === 0 && promoted === B)

  // Held on the first round, then served: the newest green commit of that moment goes out.
  ;({ A, B } = deployed(config({ main: [API] })))
  const C = commit('green-c-later')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', C, 'in_progress', 'success')
  const pending = readFileSync(fixturePath('main', C), 'utf8')
  runs('main', C, 'success', 'success')
  const green = join(tmp, 'green.json')
  copyFileSync(fixturePath('main', C), green)
  writeFileSync(fixturePath('main', C), pending)
  asked = held(
    { [API]: [serves(D), serves(A)] },
    {
      PROMOTE_TEST_SEQUENCE: '1',
      PROMOTE_TEST_ACTIVITY: activity(A, 50),
      PROMOTE_TEST_HOOK: `cp '${green}' '${fixturePath('main', C)}'`,
    },
  )
  expect(
    'a late activation releases the hold, to the commit that turned green meanwhile',
    rc === 0 && promoted === C && asked.length === 2,
  )

  ;({ A, B } = deployed(config({ main: [API] })))
  const red = join(tmp, 'red.json')
  runs('main', B, 'failure', 'success')
  copyFileSync(fixturePath('main', B), red)
  runs('main', B, 'success', 'success')
  held({ [API]: [serves(A)] }, { PROMOTE_TEST_HOOK: `cp '${red}' '${fixturePath('main', B)}'` })
  expect(
    'a candidate that turned red during the wait is not promoted',
    rc === 0 && !promoted && remoteRef('deploy/main') === A,
  )
  ;({ A, B } = deployed(config({ main: [API] })))
  const M = commit('moved-by-hand')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', M, 'success', 'success')
  held(
    { [API]: [serves(A)] },
    { PROMOTE_TEST_HOOK: `git -C '${origin}' update-ref refs/heads/deploy/main ${B}` },
  )
  expect('a deploy branch moved during the wait is refused', stays(B) && out.includes('moved from'))

  // Recovery: the deployed SHA, named in a dispatch; every other value or trigger is refused.
  const dispatch = { GITHUB_EVENT_NAME: 'workflow_dispatch' }
  ;({ A, B } = deployed('{"targets":{}}', both))
  asked = held({})
  expect('an invalid config holds', stays(A) && out.includes('targets names no branch'))
  // Valid JSON and a served SHA do not help: what Deploy verify refuses to read is not an opt-out.
  const padded = both.padEnd(64 * 1024 + 1)
  for (const [label, path, content] of [
    ['larger than 64 KiB', 'config/product/deploy-verify.json', padded],
    ['that is not UTF-8', 'config/product/deploy-verify.json', Buffer.from([0x7b, 0xff, 0x7d])],
    ['under a file named config/product', 'config/product', 'not a directory'],
  ] as const) {
    restoreKit(D)
    remove(join(work, 'config'))
    mkdir(dirname(join(work, path)))
    writeFileSync(join(work, path), content)
    gitWork('add', '-A', '--', 'config')
    const X = commit(`unreadable-${label}`)
    pinOrigin(X)
    const Y = commit('green-after-unreadable')
    gitWork('push', '-q', 'origin', 'main')
    runs('main', Y, 'success', 'success')
    // Every target serves X, so only the config can hold.
    held({ [API]: [serves(X)], [WEB]: [serves(X)] })
    expect(`a config ${label} holds`, stays(X))
  }
  ;({ A, B } = deployed('{"targets":{}}', both))
  held({}, { ...dispatch, PAST_UNSERVED_SHA: '' })
  expect('a dispatch without the recovery input still holds', stays(A))
  for (const [label, extra] of [
    ['outside a dispatch', { GITHUB_EVENT_NAME: 'workflow_run', PAST_UNSERVED_SHA: A }],
    ['naming another commit', { ...dispatch, PAST_UNSERVED_SHA: D }],
    ['abbreviated', { ...dispatch, PAST_UNSERVED_SHA: A.slice(0, 12) }],
    ['blank', { ...dispatch, PAST_UNSERVED_SHA: ' ' }],
  ] as const) {
    held({}, extra)
    expect(`recovery ${label} is refused`, stays(A) && out.includes('REFUSED'))
  }
  runs('main', B, 'failure', 'success')
  held({}, { ...dispatch, PAST_UNSERVED_SHA: A })
  expect(
    'recovery does not promote a red commit',
    rc === 0 && !promoted && remoteRef('deploy/main') === A,
  )
  runs('main', B, 'success', 'success')
  held({}, { ...dispatch, PAST_UNSERVED_SHA: A })
  expect(
    'recovery promotes one green commit and names the unserved one',
    rc === 0 && promoted === B && out.includes(`::${`deploy/main moves past ${A} to ${B}`}`),
  )
  const N = commit('after-recovery')
  gitWork('push', '-q', 'origin', 'main')
  runs('main', N, 'success', 'success')
  held({}, { ...dispatch, PAST_UNSERVED_SHA: A })
  expect('the same recovery input does not work twice', stays(B) && out.includes('REFUSED'))
  restoreKit(D)
}

function promoteCases() {
  const D = promoteKitBaselineCases()
  promoteProductBaselineCases(D)
  promoteProductLifecycleCases(D)
  promoteWorkflowCommandCases()
  restoreKit(D)
  heldPromotionCases(D)
  promoteBranchAndHotfixCases(D)
}

// --check reads the working tree and must not use GitHub, even when the fixture has a deploy ref.
function checkTree(dir: string, overrides: NodeJS.ProcessEnv = {}, script = SCRIPT) {
  const commandEnv: NodeJS.ProcessEnv = { ...env, PATH: `${checkBin}:${env.PATH}`, ...overrides }
  delete commandEnv.GITHUB_REPOSITORY
  delete commandEnv.GH_TOKEN
  delete commandEnv.GITHUB_OUTPUT
  const result = invoke(
    BUN,
    [
      '--no-install',
      '--no-env-file',
      `--config=${join(dirname(script), '../../config/kit/bunfig.gates.toml')}`,
      script,
      '--check',
    ],
    dir,
    commandEnv,
  )
  rc = result.code
  out = result.out
  promoted = ''
}

function expectCheckOk(name: string, needle: string) {
  expect(name, rc === 0 && out.includes(needle) && !out.includes('gh stub'))
}

function expectCheckFail(name: string, needle: string) {
  expect(
    name,
    rc !== 0 && out.includes(needle) && out.includes('check FAILED') && !out.includes('gh stub'),
  )
}

function expectRefused(name: string, needle: string) {
  expect(
    name,
    rc !== 0 &&
      out.includes('REFUSED') &&
      out.includes(needle) &&
      !out.includes('check OK') &&
      !out.includes('gh stub'),
  )
}

// Semantic check stayed clean (no CHECK FAILED summary). actionlint rejected the file.
function expectSyntaxFail(name: string, needle: string) {
  expect(
    name,
    rc !== 0 && out.includes(needle) && !out.includes('check FAILED') && !out.includes('gh stub'),
  )
}

function copyKitWorkflows(dir: string) {
  const source = join(kitRoot, '.github/workflows')
  const dest = join(dir, '.github/workflows')
  for (const name of ['ci.yml', 'coverage-app.yml', 'secret-scan.yml']) {
    copyFileSync(join(source, name), join(dest, name))
  }
  const templates = 'docs/kit/templates'
  mkdir(join(dir, templates))
  copyFileSync(
    join(kitRoot, 'docs/kit/templates/product-ci.example.yml'),
    join(dir, templates, 'product-ci.example.yml'),
  )
}

// Actionlint resolves a local callee only inside a git project.
function seedKit(dir: string) {
  mkdir(join(dir, '.github/workflows'))
  copyKitWorkflows(dir)
  if (!existsSync(join(dir, '.git'))) git('init', '-q', dir)
}

function plantGate(dir: string, json = DEFAULT_DECLARATION) {
  mkdir(join(dir, 'config/product'))
  lines(join(dir, 'config/product/inheritance.json'), '{"version":1}')
  lines(join(dir, 'config/product/deploy-gate.json'), json)
  seedKit(dir)
}

// Every fixture also gets the local callee its `uses: ./.github/workflows/other.yml` jobs call.
function writeWorkflow(dir: string, yaml: string) {
  mkdir(join(dir, '.github/workflows'))
  lines(
    join(dir, '.github/workflows/other.yml'),
    'on: workflow_call',
    'jobs:',
    '  run:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo callee',
  )
  writeFileSync(join(dir, '.github/workflows/product-ci.yml'), yaml)
}

const VALID_JOBS = `jobs:
  product-validate:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
      - if: always()
        run: echo step-if-ignored
`

function workflowWith(dir: string, ...trigger: string[]) {
  writeWorkflow(dir, `${trigger.join('\n')}\n${VALID_JOBS}`)
}

function branchCase(dir: string, ...patterns: string[]) {
  plantGate(dir)
  workflowWith(
    dir,
    'name: Product CI',
    'on:',
    '  push:',
    '    branches:',
    ...patterns.map((pattern) => `      - '${pattern}'`),
  )
}

function calleeCase(dir: string, yaml: string) {
  plantGate(dir)
  writeWorkflow(
    dir,
    `name: Product CI
on: push
jobs:
  call:
    uses: ./.github/workflows/other.yml
`,
  )
  writeFileSync(join(dir, '.github/workflows/other.yml'), yaml)
}

function plantIf(dir: string, expression: string) {
  plantGate(dir)
  writeWorkflow(
    dir,
    `name: Product CI
on: push
jobs:
  call:
    if: "${expression}"
    uses: ./.github/workflows/other.yml
`,
  )
}

function checkCases() {
  mkdir(checkBin)
  shim(
    join(checkBin, 'gh'),
    `
console.error('gh stub: --check must not call gh: ' + process.argv.slice(2).join(' '))
process.exit(1)
`,
  )
  console.log('== promote-deploy --check ==')

  const KIT_DIR = join(tmp, 'check-kit')
  mkdir(KIT_DIR)
  checkTree(KIT_DIR)
  expect(
    'kit mode without ci.yml and secret-scan.yml is refused',
    rc !== 0 &&
      out.includes('.github/workflows/ci.yml: file missing') &&
      out.includes('.github/workflows/secret-scan.yml: file missing') &&
      !out.includes('gh stub'),
  )

  checkTree(KIT_DIR, { SOURCE_BRANCH: 'prod' })
  expect(
    '--check refuses a SOURCE_BRANCH promotion would refuse',
    rc !== 0 &&
      out.includes("SOURCE_BRANCH must be main or staging, got 'prod'") &&
      !out.includes('gh stub'),
  )

  const KIT_OK = join(tmp, 'check-kit-ok')
  mkdir(KIT_OK)
  seedKit(KIT_OK)
  checkTree(KIT_OK)
  // Kit workflows named CI are not subject to the Product CI name rule.
  expectCheckOk('kit workflows pass without a product config', CHECK_OK_NONE)

  const kitCi = readFileSync(join(kitRoot, '.github/workflows/ci.yml'), 'utf8')
  for (const [label, changed] of [
    ['missing join', kitCi.replace(/\n {2}ci:\n[\s\S]*?\n {2}# Showcase/, '\n  # Showcase')],
    [
      'join without always',
      kitCi.replace('if: always() && (github.event_name', 'if: (github.event_name'),
    ],
    [
      'missing receipt step',
      kitCi.replace(/\n {6}- name: Join Root receipts\n[\s\S]*?\n {2}# Showcase/, '\n  # Showcase'),
    ],
    [
      'overwriting duplicate receipts',
      kitCi.replace(/\/shard-receipts$/m, '/shard-receipts\n          merge-multiple: true'),
    ],
    ['workflow name', kitCi.replace('name: CI\n', 'name: Other\n')],
    ['plan check name', kitCi.replace('name: Coverage plan', 'name: Other')],
    ['core check name', kitCi.replace('name: Root core', 'name: Other')],
    [
      'reusable target',
      kitCi.replace(
        'uses: ./.github/workflows/coverage-app.yml',
        'uses: ./.github/workflows/other.yml',
      ),
    ],
    [
      'product contract join dropped',
      kitCi.replace(
        `bun run "\${recipe[@]}" --ci-tooling-join`,
        'bun run validate:tooling -- --ci-tooling-join',
      ),
    ],
  ]) {
    const dir = join(tmp, `check-graph-${label.replaceAll(' ', '-')}`)
    seedKit(dir)
    if (changed === kitCi) throw new Error(`fixture did not change ${label}`)
    writeFileSync(join(dir, '.github/workflows/ci.yml'), changed)
    checkTree(dir)
    expect(
      `light-push graph refuses ${label}`,
      rc !== 0 && out.includes('.github/workflows/ci.yml'),
    )
  }

  const launcher = join(tmp, 'actionlint-launch')
  const launcherScripts = join(launcher, 'scripts/kit')
  const marker = join(launcher, 'ran')
  mkdir(launcherScripts, join(launcher, 'config/kit'))
  copyFileSync(SCRIPT, join(launcherScripts, 'promote-deploy.ts'))
  copyFileSync(GATE_CONFIG, join(launcher, 'config/kit/bunfig.gates.toml'))
  copyFileSync(SUPERVISOR, join(launcherScripts, 'actionlint-check.sh'))
  symlinkSync(join(kitRoot, 'scripts/kit/lib'), join(launcherScripts, 'lib'))
  lines(
    join(launcherScripts, 'actionlint-check.ts'),
    `if (!process.execArgv.includes('--no-install')) {
  console.error('actionlint launch did not disable automatic package installation')
  process.exit(79)
}
await Bun.write(process.env.AL_LAUNCH_MARKER!, 'actionlint executed\\n')`,
  )
  checkTree(KIT_OK, { AL_LAUNCH_MARKER: marker }, join(launcherScripts, 'promote-deploy.ts'))
  expect('promote-deploy launches actionlint with --no-install', rc === 0 && existsSync(marker))
  lines(join(launcherScripts, 'actionlint-check.sh'), 'kill -TERM "$$"')
  checkTree(KIT_OK, {}, join(launcherScripts, 'promote-deploy.ts'))
  expect(
    'promote-deploy propagates TERM before the actionlint supervisor installs traps',
    rc === 143,
  )

  const KIT_PATHS = join(tmp, 'check-kit-paths')
  mkdir(KIT_PATHS)
  seedKit(KIT_PATHS)
  writeFileSync(
    join(KIT_PATHS, '.github/workflows/ci.yml'),
    `name: CI
on:
  push:
    branches: [main, staging]
    paths-ignore: ['docs/**']
jobs:
  quality:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
  )
  checkTree(KIT_PATHS)
  expectCheckFail(
    'ci.yml push paths-ignore is refused',
    '.github/workflows/ci.yml: push has paths-ignore',
  )

  const KIT_BRANCH = join(tmp, 'check-kit-branches')
  mkdir(KIT_BRANCH)
  seedKit(KIT_BRANCH)
  writeFileSync(
    join(KIT_BRANCH, '.github/workflows/secret-scan.yml'),
    `name: Secret scan
on:
  push:
    branches: ['release/**']
jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
  )
  checkTree(KIT_BRANCH)
  expectCheckFail(
    'secret-scan.yml branches that exclude main are refused',
    ".github/workflows/secret-scan.yml: push.branches does not admit 'main'",
  )

  const EMPTY = join(tmp, 'check-empty')
  plantGate(EMPTY, '{"workflows":[]}')
  checkTree(EMPTY)
  expectCheckOk('product mode with an empty workflow list', CHECK_OK_NONE)

  const RETIRE = join(tmp, 'check-retire-undeclared')
  plantGate(RETIRE, '{"workflows":[]}')
  writeFileSync(
    join(RETIRE, '.github/workflows/product-ci.yml'),
    `name: Product CI
on:
  push:
    paths-ignore: ['**']
jobs:
  product-validate:
    continue-on-error: true
    runs-on: ubuntu-latest
    steps:
      - run: echo old
`,
  )
  checkTree(RETIRE)
  expectCheckOk('an undeclared product workflow stays admissible', CHECK_OK_NONE)

  const MISS_CFG = join(tmp, 'check-miss-cfg')
  mkdir(join(MISS_CFG, 'config/product'))
  lines(join(MISS_CFG, 'config/product/inheritance.json'), '{"version":1}')
  seedKit(MISS_CFG)
  checkTree(MISS_CFG)
  expectCheckFail(
    '--check product mode without deploy-gate.json',
    'product mode needs config/product/deploy-gate.json',
  )

  const BAD_JSON = join(tmp, 'check-bad-json')
  plantGate(BAD_JSON, '{')
  checkTree(BAD_JSON)
  expectCheckFail('--check invalid deploy-gate.json', 'is not valid JSON')
  const UNREADABLE = join(tmp, 'check-unreadable')
  plantGate(UNREADABLE)
  remove(join(UNREADABLE, 'config/product/deploy-gate.json'))
  mkdir(join(UNREADABLE, 'config/product/deploy-gate.json'))
  checkTree(UNREADABLE)
  expectCheckFail(
    '--check unreadable deploy-gate.json (a directory)',
    'deploy-gate.json is not readable',
  )

  const FORGED = join(tmp, 'check-forged')
  plantGate(FORGED, '{"workflows":["x\\r\\n::error::forged"]}')
  checkTree(FORGED)
  expectCheckFail('--check line break in an entry', 'x\\r\\n:\\:error:\\:forged')
  expect(
    '--check escapes a line break in a finding',
    !(out.includes('\r') || commandLine.test(out)),
  )

  const BAD_SHAPE = join(tmp, 'check-bad-shape')
  plantGate(BAD_SHAPE, '{}')
  checkTree(BAD_SHAPE)
  expectCheckFail('--check deploy-gate.json without workflows array', 'needs "workflows"')

  const BAD_PATHS = join(tmp, 'check-bad-paths')
  plantGate(BAD_PATHS, '{"workflows":["nope",".github/workflows/ci.yml"]}')
  checkTree(BAD_PATHS)
  expectCheckFail('--check collects every illegal workflow path', 'nope')
  expect(
    '--check names each illegal workflow path',
    out.includes('.github/workflows/ci.yml') && out.includes('product-*.yml'),
  )

  const OK_DIR = join(tmp, 'check-ok')
  plantGate(OK_DIR)
  workflowWith(
    OK_DIR,
    'name: Product CI',
    'on:',
    '  push:',
    '    branches: [main, staging]',
    '  pull_request:',
  )
  checkTree(OK_DIR)
  expectCheckOk('valid product workflow (step-level if ignored)', CHECK_OK_ONE)

  checkTree(OK_DIR, { SOURCE_BRANCH: 'staging' })
  expectCheckOk(
    'SOURCE_BRANCH=staging admits staging',
    'check OK (1 product workflow(s), source branch staging)',
  )

  const ON_PUSH = join(tmp, 'check-on-push')
  plantGate(ON_PUSH)
  workflowWith(ON_PUSH, 'name: Product CI', 'on: push')
  checkTree(ON_PUSH)
  expectCheckOk('on: push string admits every branch', CHECK_OK_ONE)

  const ON_LIST = join(tmp, 'check-on-list')
  plantGate(ON_LIST)
  workflowWith(ON_LIST, 'name: Product CI', 'on: [push]')
  checkTree(ON_LIST)
  expectCheckOk('on: [push] list admits every branch', CHECK_OK_ONE)

  const ON_NULL = join(tmp, 'check-on-null')
  plantGate(ON_NULL)
  workflowWith(ON_NULL, 'name: Product CI', 'on:', '  push:')
  checkTree(ON_NULL)
  expectCheckOk('push with no filters admits every branch', CHECK_OK_ONE)

  const ON_TRUE = join(tmp, 'check-on-true')
  plantGate(ON_TRUE)
  workflowWith(ON_TRUE, 'name: Product CI', 'true:', '  push:', '    branches: [main]')
  checkTree(ON_TRUE)
  // The clean semantic pass also proves a push is seen under the YAML 1.1 true key.
  expectSyntaxFail(
    'a literal true: key is not a workflow actionlint accepts',
    '"on" section is missing',
  )

  const USES_OK = join(tmp, 'check-uses-ok')
  plantGate(USES_OK)
  writeWorkflow(
    USES_OK,
    `name: Product CI
on: push
jobs:
  call:
    uses: ./.github/workflows/other.yml
`,
  )
  checkTree(USES_OK)
  expectCheckOk('reusable workflow job without if is allowed', CHECK_OK_ONE)

  branchCase(join(tmp, 'check-q'), 'ma?in')
  checkTree(join(tmp, 'check-q'))
  expectCheckOk('ma?in admits main (? quantifies the preceding char)', CHECK_OK_ONE)

  branchCase(join(tmp, 'check-plus'), 'mai+n')
  checkTree(join(tmp, 'check-plus'))
  expectCheckOk('mai+n admits main (+ quantifies the preceding char)', CHECK_OK_ONE)

  branchCase(join(tmp, 'check-starstar'), '**')
  checkTree(join(tmp, 'check-starstar'))
  expectCheckOk('** admits main', CHECK_OK_ONE)

  branchCase(join(tmp, 'check-class'), 'mai[a-z]')
  checkTree(join(tmp, 'check-class'))
  expectCheckOk('[a-z] admits main', CHECK_OK_ONE)

  branchCase(join(tmp, 'check-reinclude'), '!main', 'main')
  checkTree(join(tmp, 'check-reinclude'))
  expectCheckOk('a later positive pattern re-includes main', CHECK_OK_ONE)

  const MISSING = join(tmp, 'check-missing')
  plantGate(MISSING)
  checkTree(MISSING)
  expectCheckFail('missing workflow file', 'file missing')

  const PARSE = join(tmp, 'check-parse')
  plantGate(PARSE)
  lines(join(PARSE, '.github/workflows/product-ci.yml'), 'name: Product CI\non: [push')
  checkTree(PARSE)
  expectCheckFail('unparseable workflow YAML', 'not parseable YAML')

  const NAME = join(tmp, 'check-name')
  plantGate(NAME)
  workflowWith(NAME, 'name: Product E2E', 'on: push')
  checkTree(NAME)
  expectCheckFail('workflow name is not Product CI', "name is 'Product E2E', not 'Product CI'")

  const NOPUSH = join(tmp, 'check-nopush')
  plantGate(NOPUSH)
  workflowWith(NOPUSH, 'name: Product CI', 'on: workflow_dispatch')
  checkTree(NOPUSH)
  expectCheckFail('no push trigger', 'no push trigger')

  const PATHS = join(tmp, 'check-paths')
  plantGate(PATHS)
  workflowWith(
    PATHS,
    'name: Product CI',
    'on:',
    '  push:',
    '    branches: [main]',
    "    paths: ['apps/**']",
  )
  checkTree(PATHS)
  expectCheckFail('push paths filter', 'push has paths')

  const PIGNORE = join(tmp, 'check-pignore')
  plantGate(PIGNORE)
  workflowWith(
    PIGNORE,
    'name: Product CI',
    'on:',
    '  push:',
    '    branches: [main]',
    "    paths-ignore: ['docs/**']",
  )
  checkTree(PIGNORE)
  expectCheckFail('push paths-ignore filter', 'push has paths-ignore')

  const BIGNORE = join(tmp, 'check-bignore')
  plantGate(BIGNORE)
  workflowWith(
    BIGNORE,
    'name: Product CI',
    'on:',
    '  push:',
    '    branches: [main]',
    "    branches-ignore: ['wip']",
  )
  checkTree(BIGNORE)
  expectCheckFail('push branches-ignore filter', 'push has branches-ignore')

  const NOADMIT = join(tmp, 'check-noadmit')
  branchCase(NOADMIT, 'release/**')
  checkTree(NOADMIT)
  expectCheckFail(
    'push.branches does not admit the source branch',
    "push.branches does not admit 'main'",
  )

  const ONLY_NEG = join(tmp, 'check-only-neg')
  branchCase(ONLY_NEG, '!release/**')
  checkTree(ONLY_NEG)
  expectCheckFail('only-negative branch list admits nothing', "push.branches does not admit 'main'")

  const EXCLUDE = join(tmp, 'check-exclude')
  branchCase(EXCLUDE, '**', '!main')
  checkTree(EXCLUDE)
  expectCheckFail('a later !main excludes the source branch', "push.branches does not admit 'main'")

  const STAGING = join(tmp, 'check-staging')
  branchCase(STAGING, 'main')
  checkTree(STAGING, { SOURCE_BRANCH: 'staging' })
  expectCheckFail(
    'SOURCE_BRANCH=staging is not admitted by branches: [main]',
    "push.branches does not admit 'staging'",
  )

  const TAGS = join(tmp, 'check-tags')
  plantGate(TAGS)
  workflowWith(TAGS, 'name: Product CI', 'on:', '  push:', "    tags: ['v*']")
  checkTree(TAGS)
  expectCheckFail('tags-only push never runs on a branch', 'push has tags but no branches')

  const TIGNORE = join(tmp, 'check-tignore')
  plantGate(TIGNORE)
  workflowWith(TIGNORE, 'name: Product CI', 'on:', '  push:', "    tags-ignore: ['v*']")
  checkTree(TIGNORE)
  expectCheckFail(
    'tags-ignore without branches never runs on a branch',
    'push has tags-ignore but no branches',
  )

  const ZERO = join(tmp, 'check-zero')
  plantGate(ZERO)
  writeWorkflow(
    ZERO,
    `name: Product CI
on: push
jobs: {}
`,
  )
  checkTree(ZERO)
  expectCheckFail('zero jobs', 'zero jobs')

  const JOBNULL = join(tmp, 'check-job-null')
  plantGate(JOBNULL)
  writeWorkflow(
    JOBNULL,
    `name: Product CI
on: push
jobs:
  a:
`,
  )
  checkTree(JOBNULL)
  expectCheckFail('a job that is not a mapping', "job 'a' is not a mapping")

  const PUSHLIST = join(tmp, 'check-push-list')
  plantGate(PUSHLIST)
  workflowWith(PUSHLIST, 'name: Product CI', 'on:', '  push: [main]')
  checkTree(PUSHLIST)
  expectCheckFail(
    'a push value that is not a mapping',
    'push is ["main"], not a mapping of filters',
  )

  const BANGNULL = join(tmp, 'check-bang-null')
  plantGate(BANGNULL)
  workflowWith(
    BANGNULL,
    'name: Product CI',
    'on:',
    '  push:',
    '    branches:',
    "      - '**'",
    '      - !main',
  )
  checkTree(BANGNULL)
  expectCheckFail(
    'an unquoted !main entry (YAML null) is refused, not dropped',
    'push.branches is not a string or a list of strings',
  )

  const NEEDS = join(tmp, 'check-needs')
  plantGate(NEEDS)
  writeWorkflow(
    NEEDS,
    `name: Product CI
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    needs: [lint]
    steps:
      - run: echo ok
`,
  )
  checkTree(NEEDS)
  expectCheckFail(
    'needs naming no job',
    "job 'build' needs 'lint', which is not a job in this workflow",
  )

  const CALLEE = join(tmp, 'check-callee-missing')
  plantGate(CALLEE)
  writeWorkflow(
    CALLEE,
    `name: Product CI
on: push
jobs:
  call:
    uses: ./.github/workflows/missing.yml
`,
  )
  checkTree(CALLEE)
  expectCheckFail(
    'a local callee that does not exist',
    "job 'call' calls ./.github/workflows/missing.yml, which is not a workflow file under .github/workflows/",
  )

  // A local callee runs its jobs in the caller's push: the same job rules judge them (Roxabi/roxabi-boilerplate-cf#317).
  const CALLEE_IF = join(tmp, 'check-callee-if')
  calleeCase(
    CALLEE_IF,
    `on: workflow_call
jobs:
  test:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - run: echo skipped-on-push
`,
  )
  checkTree(CALLEE_IF)
  expectCheckFail(
    "a callee job-level if is judged like the caller's",
    "job 'call' calls ./.github/workflows/other.yml: job 'test' has a job-level if the check cannot prove true on push",
  )
  const CALLEE_PUSH_IF = join(tmp, 'check-callee-push-if')
  calleeCase(
    CALLEE_PUSH_IF,
    `on: workflow_call
jobs:
  test:
    if: github.event_name == 'push'
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
  )
  checkTree(CALLEE_PUSH_IF)
  expectCheckOk('a callee job if proven true on push passes', CHECK_OK_ONE)
  const CALLEE_NEEDS = join(tmp, 'check-callee-needs')
  calleeCase(
    CALLEE_NEEDS,
    `on: workflow_call
jobs:
  test:
    needs: [lint]
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
  )
  checkTree(CALLEE_NEEDS)
  expectCheckFail(
    "a callee needs is checked against the callee's jobs",
    "job 'call' calls ./.github/workflows/other.yml: job 'test' needs 'lint', which is not a job in this workflow",
  )
  const CALLEE_NESTED = join(tmp, 'check-callee-nested')
  calleeCase(
    CALLEE_NESTED,
    `on: workflow_call
jobs:
  inner:
    uses: ./.github/workflows/deeper.yml
`,
  )
  lines(
    join(CALLEE_NESTED, '.github/workflows/deeper.yml'),
    'on: workflow_call',
    'jobs:',
    '  deep:',
    "    if: github.ref == 'refs/heads/main'",
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: echo deep',
  )
  checkTree(CALLEE_NESTED)
  expectCheckFail(
    'a nested local callee is judged too',
    "job 'call' calls ./.github/workflows/other.yml: job 'inner' calls ./.github/workflows/deeper.yml: job 'deep' has a job-level if the check cannot prove true on push",
  )
  const CALLEE_CYCLE = join(tmp, 'check-callee-cycle')
  calleeCase(
    CALLEE_CYCLE,
    `on: workflow_call
jobs:
  back:
    uses: ./.github/workflows/product-ci.yml
`,
  )
  checkTree(CALLEE_CYCLE)
  expectCheckFail(
    'a callee calling back into its chain is a finding, not a loop',
    "job 'call' calls ./.github/workflows/other.yml: job 'back' calls ./.github/workflows/product-ci.yml, which is already in its call chain",
  )
  const CALLEE_REMOTE = join(tmp, 'check-callee-remote')
  plantGate(CALLEE_REMOTE)
  writeWorkflow(
    CALLEE_REMOTE,
    `name: Product CI
on: push
jobs:
  call:
    uses: acme/shared/.github/workflows/ci.yml@v1
`,
  )
  checkTree(CALLEE_REMOTE)
  expectCheckFail(
    'a remote reusable workflow is a shape the check cannot model',
    "job 'call' calls acme/shared/.github/workflows/ci.yml@v1, a remote workflow the check cannot open",
  )

  const BOTH = join(tmp, 'check-both')
  plantGate(BOTH)
  writeWorkflow(
    BOTH,
    `name: Product CI
on:
  push:
    paths: ['apps/**']
jobs:
  call:
    if: false
    uses: ./.github/workflows/other.yml
`,
  )
  checkTree(BOTH)
  expectCheckFail('collects every workflow finding', 'push has paths')
  expect(
    '--check prints the job-level if next to paths',
    out.includes("job 'call' has a job-level if the check cannot prove true on push"),
  )

  const IF_REFUSED = "job 'call' has a job-level if the check cannot prove true on push"

  plantIf(
    join(tmp, 'check-if-always-push'),
    "always() && (github.event_name != 'pull_request' || !github.event.pull_request.draft)",
  )
  checkTree(join(tmp, 'check-if-always-push'))
  expect('always with push-safe draft guard cannot skip a push', rc === 0)

  plantIf(join(tmp, 'check-if-always-unknown'), 'always() && success()')
  checkTree(join(tmp, 'check-if-always-unknown'))
  expectCheckFail('always cannot prove another status function true', IF_REFUSED)

  const TEMPLATE_IF =
    "github.event_name != 'pull_request' || github.event.pull_request.draft == false"
  plantIf(join(tmp, 'check-if-template'), TEMPLATE_IF)
  checkTree(join(tmp, 'check-if-template'))
  expectCheckOk('template job if cannot skip a push', CHECK_OK_ONE)

  plantIf(join(tmp, 'check-if-wrap'), `\${{ ${TEMPLATE_IF} }}`)
  checkTree(join(tmp, 'check-if-wrap'))
  expectCheckOk(`template job if inside \${{ }} cannot skip a push`, CHECK_OK_ONE)

  plantIf(
    join(tmp, 'check-if-paren-ok'),
    "(github.event_name != 'pull_request') || github.ref == 'refs/heads/main'",
  )
  checkTree(join(tmp, 'check-if-paren-ok'))
  expectCheckOk('a valid || operand beside a push-safe operand passes', CHECK_OK_ONE)

  plantIf(
    join(tmp, 'check-if-both-paren-ok'),
    "(github.event_name != 'pull_request') || (github.ref == 'refs/heads/main')",
  )
  checkTree(join(tmp, 'check-if-both-paren-ok'))
  expect('separately grouped OR operands retain the push-safe condition', rc === 0)

  plantIf(join(tmp, 'check-if-swap'), "'push' == github.event_name || x")
  checkTree(join(tmp, 'check-if-swap'))
  expectSyntaxFail(
    'a swapped push operand does not excuse an invalid || operand',
    'undefined variable "x"',
  )

  plantIf(
    join(tmp, 'check-if-swap-ok'),
    "'push' == github.event_name || github.event_name == 'push'",
  )
  checkTree(join(tmp, 'check-if-swap-ok'))
  expectCheckOk('a swapped push operand with a valid twin passes', CHECK_OK_ONE)

  plantIf(join(tmp, 'check-if-and'), "github.event_name != 'pull_request' && x")
  checkTree(join(tmp, 'check-if-and'))
  expectCheckFail('an unproved && operand is refused', IF_REFUSED)

  const copiedGraph = join(tmp, 'check-product-light-push')
  plantGate(copiedGraph)
  writeFileSync(
    join(copiedGraph, '.github/workflows/product-ci.yml'),
    kitCi.replace('name: CI\n', 'name: Product CI\n'),
  )
  checkTree(copiedGraph)
  for (const id of ['coverage', 'coverage-partitions', 'tooling']) {
    expect(
      `copied Product graph refuses ${id} light-push condition`,
      rc !== 0 && out.includes(`job '${id}' has a job-level if`),
    )
  }

  plantIf(join(tmp, 'check-if-eq-pr'), "github.event_name == 'pull_request' || x")
  checkTree(join(tmp, 'check-if-eq-pr'))
  expectCheckFail('!= pull_request is not the same as ==', IF_REFUSED)

  plantIf(join(tmp, 'check-if-bang'), '!cancelled()')
  checkTree(join(tmp, 'check-if-bang'))
  expectCheckFail('an unmodeled status function is refused', IF_REFUSED)

  plantIf(join(tmp, 'check-if-in-string'), "github.event_name != 'pull_request || x'")
  checkTree(join(tmp, 'check-if-in-string'))
  expectCheckFail('|| inside a string is not a split', IF_REFUSED)

  plantIf(join(tmp, 'check-if-unbalanced'), "(github.event_name != 'pull_request' || x")
  checkTree(join(tmp, 'check-if-unbalanced'))
  expectCheckFail('unbalanced parentheses are not proved', IF_REFUSED)

  const TPL = join(tmp, 'check-template')
  seedKit(TPL)
  const template = join(TPL, 'docs/kit/templates/product-ci.example.yml')
  const originalTemplate = readFileSync(template, 'utf8')
  checkTree(TPL)
  expectCheckOk('Root deploy gate checks the Product CI template in place', CHECK_OK_NONE)
  writeFileSync(
    template,
    originalTemplate.replace(
      '  product-validate:\n',
      '  product-validate:\n    needs: missing-job\n',
    ),
  )
  checkTree(TPL)
  expectCheckFail(
    'Root deploy gate rejects invalid needs in the Product CI template',
    "docs/kit/templates/product-ci.example.yml: job 'product-validate' needs 'missing-job'",
  )
  rmSync(template)
  checkTree(TPL)
  expectCheckFail(
    'Root deploy gate requires the Product CI template',
    'docs/kit/templates/product-ci.example.yml: file missing',
  )

  const NO_CALL = join(tmp, 'check-callee-no-workflow-call')
  mkdir(join(NO_CALL, 'config/product'), join(NO_CALL, '.github/workflows'))
  lines(join(NO_CALL, 'config/product/inheritance.json'), '{"version":1}')
  lines(join(NO_CALL, 'config/product/deploy-gate.json'), DEFAULT_DECLARATION)
  copyKitWorkflows(NO_CALL)
  writeFileSync(
    join(NO_CALL, '.github/workflows/product-ci.yml'),
    `name: Product CI
on: push
jobs:
  call:
    uses: ./.github/workflows/other.yml
`,
  )
  writeFileSync(
    join(NO_CALL, '.github/workflows/other.yml'),
    `on: push
jobs:
  run:
    runs-on: ubuntu-latest
    steps:
      - run: echo callee
`,
  )
  checkTree(NO_CALL)
  expectCheckFail(
    'a callee without workflow_call is refused without a git project',
    'whose on has no workflow_call',
  )
  expect('that refusal did not depend on a git project', !existsSync(join(NO_CALL, '.git')))

  const BYPASS = join(tmp, 'check-actionlint-ignore')
  plantIf(BYPASS, "(github.event_name != 'pull_request') || x")
  writeFileSync(
    join(BYPASS, '.github/actionlint.yaml'),
    `paths:
  "**/*.yml":
    ignore:
      - 'undefined variable'
`,
  )
  checkTree(BYPASS)
  expectSyntaxFail(
    'a product actionlint.yaml cannot ignore an invalid expression',
    'undefined variable "x"',
  )

  const INERT = join(tmp, 'check-actionlint-inert')
  plantGate(INERT)
  writeWorkflow(
    INERT,
    `name: Product CI
on: push
"##[warning] forged": true
"##[stop-commands] forged": true
jobs:
  product-validate:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
  )
  checkTree(INERT)
  expect(
    'actionlint output renders workflow-command payloads inert',
    rc !== 0 &&
      out.includes('unexpected key') &&
      !out.includes('##[warning]') &&
      !out.includes('##[stop-commands]') &&
      !out.includes('check FAILED') &&
      !out.includes('gh stub'),
  )

  const COE_JOB = join(tmp, 'check-coe-job')
  plantGate(COE_JOB)
  writeWorkflow(
    COE_JOB,
    `name: Product CI
on: push
jobs:
  product-validate:
    continue-on-error: true
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
  )
  checkTree(COE_JOB)
  expectCheckFail(
    'job continue-on-error true is refused',
    "job 'product-validate' continue-on-error is not false",
  )

  const COE_STEP = join(tmp, 'check-coe-step')
  plantGate(COE_STEP)
  writeWorkflow(
    COE_STEP,
    `name: Product CI
on: push
jobs:
  product-validate:
    runs-on: ubuntu-latest
    steps:
      - continue-on-error: true
        run: echo ok
`,
  )
  checkTree(COE_STEP)
  expectCheckFail(
    'step continue-on-error true is refused',
    "job 'product-validate' step 1 continue-on-error is not false",
  )

  const COE_EXPR = join(tmp, 'check-coe-expr')
  plantGate(COE_EXPR)
  writeWorkflow(
    COE_EXPR,
    `name: Product CI
on: push
jobs:
  product-validate:
    continue-on-error: \${{ matrix.x }}
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
  )
  checkTree(COE_EXPR)
  expectCheckFail(
    'job continue-on-error expression is refused',
    "job 'product-validate' continue-on-error is not false",
  )

  const COE_CALLEE = join(tmp, 'check-coe-callee')
  plantGate(COE_CALLEE)
  writeWorkflow(
    COE_CALLEE,
    `name: Product CI
on: push
jobs:
  call:
    uses: ./.github/workflows/other.yml
`,
  )
  writeFileSync(
    join(COE_CALLEE, '.github/workflows/other.yml'),
    `on: workflow_call
jobs:
  run:
    continue-on-error: true
    runs-on: ubuntu-latest
    steps:
      - continue-on-error: \${{ github.ref }}
        run: echo callee
`,
  )
  checkTree(COE_CALLEE)
  expect(
    'callee job and step continue-on-error are refused',
    rc !== 0 &&
      out.includes(
        "job 'call' calls ./.github/workflows/other.yml: job 'run' continue-on-error is not false",
      ) &&
      out.includes('step 1 continue-on-error is not false') &&
      !out.includes('gh stub'),
  )

  const COE_FALSE = join(tmp, 'check-coe-false')
  plantGate(COE_FALSE)
  writeWorkflow(
    COE_FALSE,
    `name: Product CI
on: push
jobs:
  product-validate:
    continue-on-error: false
    runs-on: ubuntu-latest
    steps:
      - continue-on-error: false
        run: echo ok
      - if: always()
        run: echo step-if-ignored
`,
  )
  checkTree(COE_FALSE)
  expectCheckOk('continue-on-error false and a step if pass', CHECK_OK_ONE)
}

// The local deploy ref's declaration is judged in the candidate working tree: no fetch, no gh.
function commitTree(dir: string, message: string) {
  git('-C', dir, 'add', '-A')
  git('-C', dir, 'commit', '-q', '-m', message)
}

function pinLocal(dir: string, source = 'main') {
  gitIdentity(dir)
  commitTree(dir, 'baseline')
  git('-C', dir, 'update-ref', `refs/remotes/origin/deploy/${source}`, 'HEAD')
}

function plantValid(dir: string) {
  plantGate(dir)
  workflowWith(dir, 'name: Product CI', 'on: push')
}

function undeclare(dir: string) {
  lines(join(dir, 'config/product/deploy-gate.json'), '{"workflows":[]}')
}

function writeProduct(dir: string, file: string) {
  mkdir(join(dir, '.github/workflows'))
  writeFileSync(join(dir, '.github/workflows', file), `name: Product CI\non: push\n${VALID_JOBS}`)
}

function retentionCases() {
  const KEEP = join(tmp, 'check-retain-keep')
  plantValid(KEEP)
  pinLocal(KEEP)
  checkTree(KEEP)
  expectCheckOk('a deploy ref that still declares the working-tree workflow passes', CHECK_OK_ONE)

  const ONCE = join(tmp, 'check-retain-once')
  plantValid(ONCE)
  pinLocal(ONCE)
  remove(join(ONCE, '.github/workflows/product-ci.yml'))
  checkTree(ONCE)
  expectCheckFail('a path declared and still required is not reported twice', 'file missing')
  const onceHits = out.split('\n').filter((line) => line.includes('file missing')).length
  expect('file missing is printed once', onceHits === 1)

  const NOREF = join(tmp, 'check-retain-noref')
  plantValid(NOREF)
  gitIdentity(NOREF)
  commitTree(NOREF, 'baseline')
  undeclare(NOREF)
  remove(join(NOREF, '.github/workflows/product-ci.yml'))
  checkTree(NOREF)
  expectCheckOk('a git repo with no deploy ref stays bootstrap', CHECK_OK_NONE)

  const KEPT = join(tmp, 'check-retain-undeclared')
  plantValid(KEPT)
  pinLocal(KEPT)
  undeclare(KEPT)
  checkTree(KEPT)
  expectCheckOk('undeclaring a still-runnable deployed workflow passes', CHECK_OK_NONE)

  const GONE = join(tmp, 'check-retain-deleted')
  plantValid(GONE)
  pinLocal(GONE)
  undeclare(GONE)
  remove(join(GONE, '.github/workflows/product-ci.yml'))
  checkTree(GONE)
  expectCheckFail('deleting a deployed workflow before promotion fails', 'file missing')

  const BROKEN = join(tmp, 'check-retain-trigger')
  plantValid(BROKEN)
  pinLocal(BROKEN)
  undeclare(BROKEN)
  workflowWith(BROKEN, 'name: Product CI', 'on: workflow_dispatch')
  checkTree(BROKEN)
  expectCheckFail('a retained file with no push trigger fails', 'no push trigger')

  const PATHS_RET = join(tmp, 'check-retain-paths')
  plantValid(PATHS_RET)
  pinLocal(PATHS_RET)
  undeclare(PATHS_RET)
  workflowWith(
    PATHS_RET,
    'name: Product CI',
    'on:',
    '  push:',
    '    branches: [main]',
    "    paths: ['apps/**']",
  )
  checkTree(PATHS_RET)
  expectCheckFail('a retained file with a paths filter fails', 'push has paths')

  const RENAME = join(tmp, 'check-retain-rename')
  plantValid(RENAME)
  pinLocal(RENAME)
  writeProduct(RENAME, 'product-ci-next.yml')
  lines(
    join(RENAME, 'config/product/deploy-gate.json'),
    '{"workflows":[".github/workflows/product-ci-next.yml"]}',
  )
  checkTree(RENAME)
  expectCheckOk('rename keeps the old file runnable and declares the new one', CHECK_OK_ONE)

  const RENAME_GONE = join(tmp, 'check-retain-rename-gone')
  plantValid(RENAME_GONE)
  pinLocal(RENAME_GONE)
  writeProduct(RENAME_GONE, 'product-ci-next.yml')
  lines(
    join(RENAME_GONE, 'config/product/deploy-gate.json'),
    '{"workflows":[".github/workflows/product-ci-next.yml"]}',
  )
  remove(join(RENAME_GONE, '.github/workflows/product-ci.yml'))
  checkTree(RENAME_GONE)
  expectCheckFail(
    'rename that drops the deployed file still refuses the old path',
    '.github/workflows/product-ci.yml',
  )

  const RETIRED = join(tmp, 'check-retain-retired')
  plantValid(RETIRED)
  pinLocal(RETIRED)
  undeclare(RETIRED)
  remove(join(RETIRED, '.github/workflows/product-ci.yml'))
  commitTree(RETIRED, 'retire')
  git('-C', RETIRED, 'update-ref', 'refs/remotes/origin/deploy/main', 'HEAD')
  checkTree(RETIRED)
  expectCheckOk('after the deploy ref retires the workflow the file can be deleted', CHECK_OK_NONE)

  const BAD_DEPLOY = join(tmp, 'check-retain-bad-json')
  plantGate(BAD_DEPLOY, '{')
  pinLocal(BAD_DEPLOY)
  lines(join(BAD_DEPLOY, 'config/product/deploy-gate.json'), '{"workflows":[]}')
  checkTree(BAD_DEPLOY)
  expectCheckFail('a malformed deployed declaration fails closed', 'is not valid JSON')

  const MISS_DECL = join(tmp, 'check-retain-missing-decl')
  mkdir(join(MISS_DECL, 'config/product'))
  lines(join(MISS_DECL, 'config/product/inheritance.json'), '{"version":1}')
  pinLocal(MISS_DECL)
  lines(join(MISS_DECL, 'config/product/deploy-gate.json'), '{"workflows":[]}')
  checkTree(MISS_DECL)
  expectCheckFail(
    'a missing deployed declaration in product mode fails closed',
    'product mode needs config/product/deploy-gate.json',
  )

  const STALE_OBJ = join(tmp, 'check-retain-bad-object')
  plantValid(STALE_OBJ)
  pinLocal(STALE_OBJ)
  const staleSha = git('-C', STALE_OBJ, 'rev-parse', 'HEAD')
  remove(`${STALE_OBJ}/.git/objects/${staleSha.slice(0, 2)}/${staleSha.slice(2)}`)
  checkTree(STALE_OBJ)
  expectRefused('a deploy ref whose object is missing is refused', 'not a tree object')

  const STAGE_ONLY = join(tmp, 'check-retain-staging-ref')
  plantValid(STAGE_ONLY)
  pinLocal(STAGE_ONLY, 'main')
  undeclare(STAGE_ONLY)
  remove(join(STAGE_ONLY, '.github/workflows/product-ci.yml'))
  checkTree(STAGE_ONLY, { SOURCE_BRANCH: 'staging' })
  expectCheckOk(
    'staging with no deploy/staging ref stays bootstrap',
    'check OK (0 product workflow(s), source branch staging)',
  )

  const DROP_MODE = join(tmp, 'check-retain-drop-mode')
  plantValid(DROP_MODE)
  pinLocal(DROP_MODE)
  remove(
    join(DROP_MODE, 'config/product/inheritance.json'),
    join(DROP_MODE, 'config/product/deploy-gate.json'),
  )
  checkTree(DROP_MODE)
  expectCheckOk(
    'dropping product mode keeps a deployed workflow that is still runnable',
    CHECK_OK_NONE,
  )

  const DROP_GONE = join(tmp, 'check-retain-drop-gone')
  plantValid(DROP_GONE)
  pinLocal(DROP_GONE)
  remove(
    join(DROP_GONE, 'config/product/inheritance.json'),
    join(DROP_GONE, 'config/product/deploy-gate.json'),
    join(DROP_GONE, '.github/workflows/product-ci.yml'),
  )
  checkTree(DROP_GONE)
  expectCheckFail(
    'dropping product mode does not allow deleting a deployed workflow',
    'file missing',
  )

  const KIT_GIT = join(tmp, 'check-retain-kit-git')
  mkdir(KIT_GIT)
  seedKit(KIT_GIT)
  pinLocal(KIT_GIT)
  checkTree(KIT_GIT)
  expectCheckOk('a kit repo with a deploy ref and no product marker passes', CHECK_OK_NONE)

  const CORRUPT = join(tmp, 'check-retain-corrupt-git')
  mkdir(join(CORRUPT, '.git'))
  plantValid(CORRUPT)
  checkTree(CORRUPT)
  expectRefused(
    'a present .git that is not a repository is refused',
    'cannot read refs/remotes/origin/deploy/main:',
  )

  // A valid product tree whose deploy-ref probe is SIGTERM'd must refuse. If the adapter treats a
  // null status as a missing ref, this same tree is bootstrap and prints check OK — so the case fails.
  // The shim is on PATH for this invocation only. No signal name or error text is pinned.
  const SIG_BIN = join(tmp, 'sig-git-bin')
  mkdir(SIG_BIN)
  shim(
    join(SIG_BIN, 'git'),
    `
const args = process.argv.slice(2)
const joined = ' ' + args.join(' ') + ' '
if (joined.includes(' rev-parse ') && joined.includes(' --verify ') && joined.includes(' --quiet ') && args.at(-1) === 'refs/remotes/origin/deploy/main') {
  process.kill(process.pid, 'SIGTERM')
  process.exit(143)
}
const git = Bun.spawnSync([process.env.REAL_GIT_BIN!, ...args], { stdout: 'inherit', stderr: 'inherit' })
process.exit(git.exitCode)
`,
  )
  const SIG_TREE = join(tmp, 'check-retain-signal')
  plantValid(SIG_TREE)
  pinLocal(SIG_TREE)
  checkTree(SIG_TREE, { PATH: `${SIG_BIN}:${checkBin}:${env.PATH}`, REAL_GIT_BIN: which('git') })
  expect(
    'a signalled deploy-ref probe refuses a still-valid product tree',
    rc !== 0 && !out.includes('check OK') && !out.includes('gh stub'),
  )
}

function entries(dir: string) {
  return existsSync(dir) ? readdirSync(dir).sort().join('\n') : ''
}

function executable(path: string) {
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

async function installerCases() {
  // A fixture archive and pin exercise the actual installer without a network request.
  const tree = join(tmp, 'actionlint-fetch')
  const caller = join(tmp, 'actionlint-caller')
  const stubs = join(tmp, 'actionlint-fetch-bin')
  const archiveDir = join(tmp, 'actionlint-fetch-archive')
  const archive = join(archiveDir, 'actionlint.tar.gz')
  const config = join(tree, 'config/kit')
  const script = join(tree, 'scripts/kit/actionlint-check.ts')
  const supervisor = join(tree, 'scripts/kit/actionlint-check.sh')
  const bunfig = join(config, 'bunfig.gates.toml')
  const cache = join(tree, '.cache')
  const versionDir = join(cache, 'actionlint/0.0.0-fixture')
  const binary = join(archiveDir, 'actionlint')
  mkdir(join(tree, 'scripts/kit'), config, stubs, archiveDir, caller)
  copyFileSync(INSTALLER, script)
  copyFileSync(SUPERVISOR, supervisor)
  copyFileSync(GATE_CONFIG, bunfig)
  writeFileSync(join(config, 'actionlint.yaml'), '')
  shim(
    binary,
    `
console.log(process.argv[2] === '-version' ? '0.0.0-fixture' : 'fixture actionlint ran: ' + process.argv.at(-1))
`,
  )
  checked('tar', ['-czf', archive, '-C', archiveDir, 'actionlint'])
  const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')
  const archiveHash = sha256(archive)
  const binaryHash = sha256(binary)
  lines(
    join(config, 'actionlint.version'),
    'version=0.0.0-fixture',
    ...['linux_amd64', 'linux_arm64', 'darwin_amd64', 'darwin_arm64'].flatMap((target) => [
      `sha256_${target}=${archiveHash}`,
      `sha256_bin_${target}=${binaryHash}`,
    ]),
  )
  writeFileSync(
    join(stubs, 'curl'),
    `#!/bin/sh
while [ "$#" -gt 0 ] && [ "$1" != -o ]; do shift; done
[ "$#" -gt 1 ] || exit 1
"$AL_REAL_CP" "$AL_FIXTURE_ARCHIVE" "$2" || exit $?
if [ "$AL_INTERRUPT_SCOPE" = download ]; then
  printf '%s\\n%s\\n' "$$" "$2" >"$AL_PAUSE/staged.tmp"
  "$AL_REAL_MV" "$AL_PAUSE/staged.tmp" "$AL_PAUSE/staged" || exit $?
  exec sleep 30
fi
`,
    { mode: 0o755 },
  )
  const cmdEnv = {
    ...env,
    PATH: `${stubs}:${env.PATH}`,
    TMPDIR: tmp,
    AL_FIXTURE_ARCHIVE: archive,
    AL_REAL_CP: which('cp'),
    AL_REAL_MV: which('mv'),
  }
  const bash = which('bash')
  const args = [supervisor, BUN, 'workflow.yml']
  const first = invoke(bash, args, caller, cmdEnv)
  rc = first.code
  out = first.out
  // The shell glob selected the non-hidden platform directory and fails if several match.
  const cacheDirs = existsSync(versionDir)
    ? readdirSync(versionDir).filter((name) => !name.startsWith('.'))
    : []
  const dir = join(versionDir, cacheDirs.join('\n') || '*')
  expect(
    'the pinned actionlint runs from its executable cache entry',
    rc === 0 &&
      out.includes('fixture actionlint ran: workflow.yml') &&
      entries(dir) === 'actionlint' &&
      executable(join(dir, 'actionlint')),
  )
  const destination = join(dir, 'actionlint')
  remove(destination)
  mkdir(destination)
  const collision = invoke(bash, args, caller, cmdEnv)
  suite.test('a directory at the actionlint cache path refuses the install without a stage', () => {
    assert.equal(collision.code, 1)
    assert.match(collision.out, /ERROR: cannot install actionlint at /)
    assert.deepEqual(readdirSync(destination), [])
    assert.deepEqual(readdirSync(dir), ['actionlint'])
  })

  const parentCopy = join(stubs, 'parent-copy')
  shim(
    parentCopy,
    String.raw`
import { copyFileSync, existsSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const [source, dest] = process.argv.slice(2)
const pause = process.env.AL_PAUSE!
const release = join(pause, 'release')
const pending = join(pause, 'staged.tmp')
process.on('SIGTERM', () => writeFileSync(join(pause, 'parent-term'), ''))
writeFileSync(pending, process.pid + '\n' + dest + '\n')
renameSync(pending, join(pause, 'staged'))
for (let remaining = 3000; !existsSync(release); remaining--) {
  if (!remaining) process.exit(2)
  await Bun.sleep(10)
}
if (!existsSync(dest!)) process.exit(1)
copyFileSync(source!, dest!)
writeFileSync(join(pause, 'copied'), '')
`,
  )

  // Exec sleep for group/child signals so the marked PID is the actual foreground command.
  writeFileSync(
    join(stubs, 'cp'),
    `#!/bin/sh
for dest do :; done
case "$dest" in
  */.actionlint.*) ;;
  *) exec "$AL_REAL_CP" "$@" ;;
esac
[ "$AL_INTERRUPT_SCOPE" != cleanup ] || exec "$AL_REAL_CP" "$@"
[ "$AL_INTERRUPT_SCOPE" != parent ] || exec "$AL_PARENT_COPY" "$@"
printf '%s\\n%s\\n' "$$" "$dest" >"$AL_PAUSE/staged.tmp"
"$AL_REAL_MV" "$AL_PAUSE/staged.tmp" "$AL_PAUSE/staged" || exit $?
ulimit -c 0
exec sleep 30
`,
    { mode: 0o755 },
  )
  // A regression to an external mktemp must also survive TERM before the creator exits.
  writeFileSync(
    join(stubs, 'mktemp'),
    `#!/bin/sh
for dest do :; done
case "$AL_INTERRUPT_SCOPE:$dest" in
  create:*/.actionlint.XXXXXX) ;;
  *) exec "$AL_REAL_MKTEMP" "$@" ;;
esac
staged=$("$AL_REAL_MKTEMP" "$@") || exit $?
printf '%s\\n' "$staged"
printf '%s\\n%s\\n' "$$" "$staged" >"$AL_PAUSE/staged.tmp"
"$AL_REAL_MV" "$AL_PAUSE/staged.tmp" "$AL_PAUSE/staged" || exit $?
exec sleep 30
`,
    { mode: 0o755 },
  )
  // The fake worker exits normally with 1 before the stopped supervisor can handle TERM.
  const earlyWorker = join(stubs, 'early-worker')
  writeFileSync(
    earlyWorker,
    `#!/bin/sh
: >"$5/partial"
printf '%s\\n%s\\n' "$$" "$5/partial" >"$AL_PAUSE/staged.tmp"
"$AL_REAL_MV" "$AL_PAUSE/staged.tmp" "$AL_PAUSE/staged" || exit $?
for _ in $(seq 1 300); do
  if [ -e "$AL_PAUSE/release" ]; then exit 1; fi
  sleep 0.1
done
exit 2
`,
    { mode: 0o755 },
  )
  writeFileSync(
    join(stubs, 'rm'),
    `#!/bin/sh
for dest do :; done
case "$AL_INTERRUPT_SCOPE:$dest" in
  cleanup:*/actionlint-pin.*) ;;
  *) exec "$AL_REAL_RM" "$@" ;;
esac
if [ -e "$AL_PAUSE/cleanup-attempted" ]; then exec "$AL_REAL_RM" "$@"; fi
for archive in "$dest"/actionlint_*.tar.gz; do break; done
[ -f "$archive" ] || exit 1
printf '%s\\n%s\\n' "$$" "$archive" >"$AL_PAUSE/staged.tmp"
"$AL_REAL_MV" "$AL_PAUSE/staged.tmp" "$AL_PAUSE/staged" || exit $?
for _ in $(seq 1 300); do
  if [ -e "$AL_PAUSE/release" ]; then
    # Model termination before the cleanup process could ignore TERM.
    : >"$AL_PAUSE/cleanup-attempted"
    exit 143
  fi
  sleep 0.1
done
exit 2
`,
    { mode: 0o755 },
  )
  const pause = join(tmp, 'actionlint-fetch-pause')
  const marker = join(pause, 'staged')
  const release = join(pause, 'release')
  const relayed = join(pause, 'parent-term')
  const copied = join(pause, 'copied')
  const installerLog = join(pause, 'out')
  const interruptEnv = {
    ...cmdEnv,
    AL_PARENT_COPY: parentCopy,
    AL_REAL_MKTEMP: which('mktemp'),
    AL_REAL_RM: which('rm'),
    AL_PAUSE: pause,
  }
  mkdir(pause)

  function ps(pid: number, field: 'comm' | 'pgid' | 'stat' | 'ppid') {
    return Bun.spawnSync(['ps', '-p', String(pid), '-o', `${field}=`])
      .stdout.toString()
      .trim()
  }

  type InterruptScope = 'parent' | 'group' | 'child' | 'create' | 'download' | 'launch' | 'cleanup'
  type WaitFor = (done: () => boolean, message: string) => Promise<void>

  function assertStagedPath(scope: InterruptScope, staged: string) {
    const inTemp = scope === 'download' || scope === 'launch' || scope === 'cleanup'
    assert.equal(inTemp ? dirname(dirname(staged)) : dirname(staged), inTemp ? tmp : dir)
    assert.ok(
      basename(inTemp ? dirname(staged) : staged).startsWith(
        inTemp ? 'actionlint-pin.' : '.actionlint.',
      ),
    )
    assert.ok(existsSync(staged), 'staged copy must exist before interruption')
  }

  function processGroups(scope: InterruptScope, foreground: number) {
    const workerGroup = Number(ps(foreground, 'pgid')) === foreground ? foreground : undefined
    if (scope === 'launch' || scope === 'cleanup') return [workerGroup]
    const parent = Number(ps(foreground, 'ppid'))
    const bunGroup = parent > 1 && Number(ps(parent, 'pgid')) === parent ? parent : undefined
    return [workerGroup, bunGroup]
  }

  async function waitForStaged(
    scope: InterruptScope,
    installer: ReturnType<typeof Bun.spawn>,
    waitFor: WaitFor,
    groups: (number | undefined)[],
  ) {
    await waitFor(
      () => existsSync(marker) || installer.exitCode !== null || installer.signalCode !== null,
      'foreground command did not start',
    )
    assert.ok(existsSync(marker), 'installer exited before the staging marker was ready')
    const [pid, staged] = chomp(readFileSync(marker, 'utf8')).split('\n')
    const foreground = Number(pid)
    assert.ok(Number.isInteger(foreground) && foreground > 0 && staged, 'invalid staging marker')
    // Record the groups before any check can fail, so the caller can still kill them.
    groups.push(...processGroups(scope, foreground))
    if (scope !== 'parent' && scope !== 'launch' && scope !== 'cleanup') {
      await waitFor(() => basename(ps(foreground, 'comm')) === 'sleep', 'shim did not exec sleep')
    }
    assertStagedPath(scope, staged)
    return { foreground, staged }
  }

  async function deliverInterrupt(
    scope: InterruptScope,
    signal: NodeJS.Signals,
    installerPid: number,
    foreground: number,
    staged: string,
    waitFor: WaitFor,
  ) {
    const target =
      scope === 'parent' ? installerPid : scope === 'child' ? foreground : -installerPid
    if (scope === 'group' || scope === 'create' || scope === 'download' || scope === 'launch') {
      // Queue the group signal while the installer is stopped, then let it relay
      // the signal to the blocked command after it resumes.
      process.kill(installerPid, 'SIGSTOP')
      await waitFor(() => ps(installerPid, 'stat').startsWith('T'), 'installer did not stop')
      if (scope === 'launch') {
        writeFileSync(release, '')
        await waitFor(() => ps(foreground, 'stat').startsWith('Z'), 'worker did not exit')
      }
      process.kill(target, signal)
      process.kill(installerPid, 'SIGCONT')
    } else {
      process.kill(target, signal)
    }
    if (scope === 'parent') {
      await waitFor(() => existsSync(relayed), 'copy did not receive the relayed TERM')
      assert.ok(existsSync(staged), 'installer removed the staged file before the copy finished')
      writeFileSync(release, '')
    }
    if (scope === 'cleanup') writeFileSync(release, '')
  }

  async function assertInterrupted(
    scope: InterruptScope,
    signal: NodeJS.Signals,
    installer: ReturnType<typeof Bun.spawn>,
    deadline: Promise<number>,
  ) {
    // The installer ignores QUIT; a signal to cp alone is an ordinary install error.
    const status = scope === 'child' || signal === 'SIGQUIT' ? 1 : 128 + osConstants.signals[signal]
    assert.equal(await Promise.race([installer.exited, deadline]), status)
    if (scope === 'parent') assert.ok(existsSync(copied), 'copy did not finish successfully')
    if (scope === 'cleanup') {
      assert.match(readFileSync(installerLog, 'utf8'), /fixture actionlint ran: workflow\.yml/)
      assert.deepEqual(readdirSync(dir), ['actionlint'])
    } else if (scope !== 'launch' && (scope !== 'download' || existsSync(dir))) {
      assert.deepEqual(readdirSync(dir), [])
    }
    assert.deepEqual(
      readdirSync(tmp).filter((entry) => entry.startsWith('actionlint-pin.')),
      [],
    )
    if (scope === 'child') {
      assert.match(readFileSync(installerLog, 'utf8'), /ERROR: cannot install actionlint at /)
    }
  }

  function killProcessGroups(groups: (number | undefined)[]) {
    for (const group of groups) {
      if (group === undefined) continue
      try {
        process.kill(-group, 'SIGKILL')
      } catch (killError) {
        if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') throw killError
      }
    }
  }

  async function interrupt(scope: InterruptScope, signal: NodeJS.Signals, shellOptions = '') {
    remove(
      cache,
      marker,
      join(pause, 'staged.tmp'),
      join(pause, 'cleanup-attempted'),
      release,
      copied,
      relayed,
    )
    const fd = openSync(installerLog, 'w')
    try {
      const installer = Bun.spawn(
        [bash, supervisor, scope === 'launch' ? earlyWorker : BUN, 'workflow.yml'],
        {
          cwd: caller,
          env: { ...interruptEnv, AL_INTERRUPT_SCOPE: scope, SHELLOPTS: shellOptions },
          // Bun isolates the process group without depending on the caller's job control.
          detached: true,
          stdout: fd,
          stderr: fd,
        },
      )
      const { promise: deadline, resolve: expire } = Promise.withResolvers<number>()
      const timer = setTimeout(expire, 3000, -1)
      const waitFor: WaitFor = async (done, message) => {
        while (!done()) assert.notEqual(await Promise.race([Bun.sleep(10), deadline]), -1, message)
      }
      const groups: (number | undefined)[] = []
      try {
        const { foreground, staged } = await waitForStaged(scope, installer, waitFor, groups)
        await deliverInterrupt(scope, signal, installer.pid, foreground, staged, waitFor)
        await assertInterrupted(scope, signal, installer, deadline)
      } catch (error) {
        killProcessGroups([...groups, installer.pid])
        throw new Error(readFileSync(installerLog, 'utf8'), { cause: error })
      } finally {
        clearTimeout(timer)
        await installer.exited
      }
    } finally {
      closeSync(fd)
    }
  }

  await suite.test(
    'parent-only TERM waits for the interrupted actionlint copy before cleanup',
    () => interrupt('parent', 'SIGTERM'),
  )
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGPIPE'] as const) {
    await suite.test(
      `an actionlint install interrupted by group ${signal} leaves no staged copy`,
      () => interrupt('group', signal),
    )
  }
  await suite.test('an actionlint copy interrupted alone follows the ordinary failure path', () =>
    interrupt('child', 'SIGTERM'),
  )
  await suite.test(
    'group SIGTERM immediately after actionlint staging creation leaves no file',
    () => interrupt('create', 'SIGTERM'),
  )
  await suite.test('group SIGTERM during actionlint download removes the download directory', () =>
    interrupt('download', 'SIGTERM'),
  )
  for (const options of ['', 'errexit']) {
    const suffix = options ? ' with inherited errexit' : ''
    await suite.test(
      `pending group TERM wins over an already-exited actionlint worker${suffix}`,
      () => interrupt('launch', 'SIGTERM', options),
    )
    await suite.test(
      `group TERM is retained across an interrupted workspace cleanup${suffix}`,
      () => interrupt('cleanup', 'SIGTERM', options),
    )
  }
}

function which(command: string) {
  const path = Bun.which(command)
  assert.ok(path, `missing ${command}`)
  return path
}

try {
  promotionWorkflowCases(kitRoot, suite)
  promoteCases()
  checkCases()
  retentionCases()
  await installerCases()
  await suite.finish()
} finally {
  remove(tmp)
}
