import assert from 'node:assert/strict'
import { execFileSync, type SpawnSyncReturns, spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hermeticGitEnv } from './lib/hermetic-git'
import { OMISSION_FILE } from './lib/kit-apps'
import { run as runFixture } from './lib/self-test'

const source = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const root = mkdtempSync(join(tmpdir(), 'tooling-selector-'))
const bin = mkdtempSync(join(tmpdir(), 'tooling-selector-bin-'))
const callerRoot = mkdtempSync(join(tmpdir(), 'tooling-selector-callers-'))
// Only this status skips the tooling lane. Bun ends a selector that cannot load with 1.
const SKIP = 3
const env: NodeJS.ProcessEnv = {
  ...hermeticGitEnv(
    Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GITHUB_'))),
  ),
  GITHUB_REPOSITORY: 'kit',
}
// What the pre-push selection loads; `select-tooling.ts` is only the hosted entry.
const pushSelectorFiles = [
  'root-gate-push-selection.ts',
  'root-gate-tooling-inputs.ts',
  'root-gate-tooling-selection.ts',
  'resolve-tree-identity.ts',
  'root-gate-ci-context.ts',
  'root-gate-enrollment.ts',
  'lib/kit-apps.ts',
  'lib/checkout-ls-files.ts',
  'lib/checkout-integrity.ts',
  'lib/jsonc-strict.ts',
]
function git(...args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}
function put(path: string, content: string) {
  const target = join(root, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
}
function commit(message: string): string {
  git('add', '-A')
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    message,
  )
  return git('rev-parse', 'HEAD')
}
function assertDecision(child: SpawnSyncReturns<string>, decision: 'run' | 'skip', reason: string) {
  const line = `tooling lane: ${decision}`
  assert.equal(child.status, decision === 'run' ? 0 : SKIP, child.stderr)
  assert.equal(child.stdout, `${line}\n`)
  assert.equal(child.stderr, `${line} (${reason})\n`)
}
function select(...args: string[]): number | null {
  return selectResult(...args).status
}
function selectResult(...args: string[]): SpawnSyncReturns<string> {
  const child = spawnSync(
    process.execPath,
    [join(root, 'scripts/kit/select-tooling.ts'), ...args],
    {
      cwd: root,
      env,
      encoding: 'utf8',
    },
  )
  assert.equal(child.signal, null, child.stderr)
  return child
}
function push(input: string, options?: Parameters<typeof pushResult>[1]): number | null {
  return pushResult(input, options).status
}
function pushResult(
  input: string,
  options: { fork?: boolean; unknown?: boolean; remoteError?: boolean; ghError?: boolean } = {},
): SpawnSyncReturns<string> {
  const lines = input.trim().split('\n').filter(Boolean)
  const heads = new Map<string, string>()
  for (const name of ['main', 'staging']) {
    try {
      heads.set(`refs/heads/${name}`, git('rev-parse', '--verify', `refs/remotes/origin/${name}`))
    } catch {}
  }
  for (const line of lines) {
    const [, , destination, remote] = line.split(' ')
    if (destination && remote && !/^0{40}$/.test(remote) && !heads.has(destination))
      heads.set(destination, remote)
  }
  const [, , destination, remote] = (lines[0] || '').split(' ')
  const branch = destination?.replace(/^refs\/heads\//, '')
  const repository = 'fixture/kit'
  const prs = options.unknown
    ? []
    : [
        {
          head: { sha: remote, ref: branch, repo: { full_name: repository } },
          base: {
            ref: 'main',
            sha: heads.get('refs/heads/main'),
            repo: { full_name: options.fork ? 'other/kit' : repository },
          },
        },
      ]
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      "import { decidePush } from './scripts/kit/root-gate-push-selection.ts'; process.exitCode = decidePush(await Bun.stdin.text(), 'origin', console.error)",
    ],
    {
      cwd: root,
      env: {
        ...env,
        PATH: `${bin}:${process.env.PATH}`,
        TOOLING_TEST_HEADS: [...heads].map(([ref, sha]) => `${sha}\t${ref}\n`).join(''),
        TOOLING_TEST_PRS: JSON.stringify(prs),
        TOOLING_TEST_REMOTE_ERROR: options.remoteError ? '1' : '',
        TOOLING_TEST_GH_ERROR: options.ghError ? '1' : '',
      },
      encoding: 'utf8',
      input,
    },
  )
  assert.equal(child.signal, null, child.stderr)
  return child
}
// CI runs its entry; the hook loads its module and calls `decidePush`. One stand-in serves both.
const selectorEntries = ['select-tooling.ts', 'root-gate-push-selection.ts']
// Drive the selection lines of both callers as written, with a stand-in selector: only a
// selector that decided may skip the lane, and the hook refuses a push the lanes cannot check.
function callers() {
  const shell = { ...env }
  // Bash reads these at startup; the callers must start as on a clean runner.
  for (const name of ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS']) delete shell[name]
  const inCallers = (...args: string[]) =>
    execFileSync('git', ['-C', callerRoot, ...args], { env: shell, encoding: 'utf8' }).trim()
  const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']
  const commitAll = (message: string) => {
    inCallers('add', '-A')
    inCallers(...identity, 'commit', '-qm', message)
    return inCallers('rev-parse', 'HEAD')
  }
  inCallers('init', '-q')
  writeFileSync(
    join(callerRoot, 'package.json'),
    JSON.stringify({
      scripts: {
        'validate:full': `sh -c 'echo ran validate:full; exit \${FIXTURE_FULL_STATUS:-0}' --`,
        'validate:tooling': `echo ran validate:tooling; exit \${FIXTURE_TOOLING_STATUS:-0}`,
      },
    }),
  )
  const older = commitAll('older')
  writeFileSync(join(callerRoot, 'notes.txt'), 'checkout\n')
  const checkout = commitAll('checkout')
  inCallers(...identity, 'tag', '-am', 'release', 'release')
  const tag = inCallers('rev-parse', 'refs/tags/release')
  mkdirSync(join(callerRoot, 'scripts/kit'), { recursive: true })
  for (const path of [
    '.lefthook/pre-push/validate.sh',
    'config/kit/bunfig.gates.toml',
    'scripts/kit/pre-push-validate.ts',
    'scripts/kit/lib/physical-path.ts',
    'scripts/kit/resolve-tree-identity.ts',
  ]) {
    const target = join(callerRoot, path)
    mkdirSync(dirname(target), { recursive: true })
    cpSync(join(source, path), target)
  }
  writeFileSync(join(callerRoot, 'config/kit/zero-edit-zones.json'), '{"version":1}')
  // The wrapper must remove the hook's repository context before any lane or fixture starts.
  const probeBin = join(callerRoot, 'probe-bin')
  const probeEnv = join(callerRoot, 'probe-env')
  mkdirSync(probeBin)
  writeFileSync(join(probeBin, 'bun'), '#!/bin/sh\nenv > "$FIXTURE_ENV"\n', { mode: 0o755 })
  const probe = runFixture('bash', ['.lefthook/pre-push/validate.sh', 'origin'], {
    cwd: callerRoot,
    env: {
      ...shell,
      PATH: `${probeBin}:${shell.PATH}`,
      FIXTURE_ENV: probeEnv,
      GIT_DIR: join(callerRoot, '.git'),
      GIT_INDEX_FILE: join(callerRoot, '.git/index'),
      GIT_COMMON_DIR: join(callerRoot, '.git'),
      GIT_WORK_TREE: callerRoot,
    },
  })
  assert.equal(probe.code, 0, probe.stderr)
  assert.doesNotMatch(
    readFileSync(probeEnv, 'utf8'),
    /^GIT_(DIR|INDEX_FILE|COMMON_DIR|WORK_TREE)=/m,
  )
  const workflow = Bun.YAML.parse(
    readFileSync(join(source, '.github/workflows/ci.yml'), 'utf8'),
  ) as { jobs: Record<string, { steps?: { id?: string; run?: string }[] }> }
  const step = workflow.jobs['coverage-plan']?.steps?.find(
    (candidate) => candidate.id === 'tooling',
  )
  assert.ok(step?.run, 'ci.yml selects the tooling lane in coverage-plan')
  const output = join(callerRoot, 'github-output')
  const both = ['validate:full', 'validate:tooling']
  const loadFailure = "throw new Error('cannot load')\n"
  const run = "console.log('tooling lane: run')\nexport const decidePush = () => 0\n"
  const update = (object: string, source = 'refs/heads/topic') =>
    `${source} ${object} refs/heads/topic ${'0'.repeat(40)}\n`
  // Git names the source of a deletion `(delete)` and sends the null object for it.
  const deletion = (ref = 'refs/heads/topic', remote = older, local = '0'.repeat(40)) =>
    `(delete) ${local} ${ref} ${remote}\n`
  for (const [name, selector, updates, hook, ci] of [
    ['selector that throws while it loads', loadFailure, update(checkout), both, 'true'],
    [
      'selector whose import does not resolve',
      "import './not-there'\n",
      update(checkout),
      both,
      'true',
    ],
    [
      'skip status without the decision',
      `process.exitCode = ${SKIP}\n`,
      update(checkout),
      both,
      'true',
    ],
    ['annotated tag of the checkout', loadFailure, update(tag), both, null],
    ['deletion', loadFailure, deletion(), [], null],
    [
      'deletions of a branch and a tag',
      loadFailure,
      deletion() + deletion('refs/tags/release', tag),
      [],
      null,
    ],
    [
      'deletion beside an update of the checkout',
      loadFailure,
      deletion() + update(checkout),
      both,
      null,
    ],
    ['deletion beside another commit', loadFailure, deletion() + update(older), null, null],
    ['no update', loadFailure, '', both, null],
    [
      'deletion with a SHA-256 null object',
      loadFailure,
      deletion(undefined, older, '0'.repeat(64)),
      null,
      null,
    ],
    [
      'deletion of a ref the remote lacks',
      loadFailure,
      deletion(undefined, '0'.repeat(40)),
      [],
      null,
    ],
    [
      'deletion of a ref with a non-breaking space',
      loadFailure,
      deletion('refs/heads/a\u00a0b'),
      [],
      null,
    ],
    ['deletion of an invalid ref', loadFailure, deletion('refs/heads/a//b'), both, null],
    ['deletion followed by a blank record', loadFailure, `${deletion()}\n`, both, null],
    ['deletion without its newline', loadFailure, deletion().slice(0, -1), both, null],
    ['null object from a named source', loadFailure, update('0'.repeat(40)), both, null],
    ['deletion with tab separators', loadFailure, deletion().replaceAll(' ', '\t'), both, null],
    ['deletion with a carriage return', loadFailure, `${deletion().slice(0, -1)}\r\n`, both, null],
    ['source with spaces', loadFailure, update(checkout, ':/fixture checkout'), both, null],
    ['another commit, no decision', loadFailure, update(older), null, null],
    ['another commit, decision to run', run, update(older), null, null],
    ['another commit beside the checkout', run, update(checkout) + update(older), null, null],
    ['deliberate run', run, update(checkout), both, 'true'],
    [
      'deliberate skip',
      `console.log('tooling lane: skip')\nprocess.exitCode = ${SKIP}\nexport const decidePush = () => ${SKIP}\n`,
      update(checkout),
      ['validate:full'],
      'false',
    ],
    ['refused push', 'export const decidePush = () => 2\n', update(checkout), null, null],
  ] as const) {
    for (const entry of selectorEntries)
      writeFileSync(join(callerRoot, 'scripts/kit', entry), selector)
    const pushed = runFixture('bash', ['.lefthook/pre-push/validate.sh', 'origin'], {
      cwd: callerRoot,
      env: shell,
      stdin: updates,
    })
    assert.equal(pushed.code, hook ? 0 : 2, `hook, ${name}:\n${pushed.stdout}`)
    assert.deepEqual(
      both.filter((lane) => new RegExp(`^ran ${lane}$`, 'm').test(pushed.stdout)),
      hook ?? [],
      `hook lanes, ${name}:\n${pushed.stdout}`,
    )
    if (!ci) continue
    writeFileSync(output, '')
    const selected: SpawnSyncReturns<string> = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run],
      {
        cwd: callerRoot,
        env: {
          ...shell,
          BASE_SHA: 'a'.repeat(40),
          HEAD_SHA: 'b'.repeat(40),
          KIT_MAIN_PUSH: 'false',
          GITHUB_OUTPUT: output,
        },
        encoding: 'utf8',
      },
    )
    assert.equal(selected.status, 0, `CI step, ${name}:\n${selected.stdout}${selected.stderr}`)
    assert.equal(readFileSync(output, 'utf8'), `run=${ci}\n`, `CI step, ${name}`)
  }
  writeFileSync(join(callerRoot, 'scripts/kit/root-gate-push-selection.ts'), run)
  const failedLanes = runFixture('bash', ['.lefthook/pre-push/validate.sh', 'origin'], {
    cwd: callerRoot,
    env: { ...shell, FIXTURE_FULL_STATUS: '7', FIXTURE_TOOLING_STATUS: '9' },
    stdin: update(checkout),
  })
  assert.match(failedLanes.stdout, /pre-push: validate:full exit 7, validate:tooling exit 9/)
  assert.equal(failedLanes.code, 7, 'full failure takes precedence over tooling failure')
  const keepsLanes = (name: string, remote: string[]) => {
    const pushed = runFixture('bash', ['.lefthook/pre-push/validate.sh', ...remote], {
      cwd: callerRoot,
      env: shell,
      stdin: deletion(),
    })
    assert.equal(pushed.code, 0, `${name}:\n${pushed.stdout}`)
    assert.deepEqual(
      both.filter((lane) => new RegExp(`^ran ${lane}$`, 'm').test(pushed.stdout)),
      both,
      `${name} keeps both lanes:\n${pushed.stdout}`,
    )
  }
  keepsLanes('a deletion without a remote name', [])
  keepsLanes('a deletion with an empty remote name', [''])
  // Scope: the lanes check this checkout only. A recursive push sends submodule commits through
  // a nested push under the submodule repository's hooks; the lanes never validated them, so a
  // deletion beside a submodule or another repository runs no lane either.
  const skipsLanes = (name: string) => {
    const pushed = runFixture('bash', ['.lefthook/pre-push/validate.sh', 'origin'], {
      cwd: callerRoot,
      env: shell,
      stdin: deletion(),
    })
    assert.equal(pushed.code, 0, `${name}:\n${pushed.stdout}`)
    assert.match(pushed.stdout, /every update deletes a remote ref: no lane runs/, name)
    assert.doesNotMatch(pushed.stdout, /^ran validate:/m, `${name} runs no lane`)
  }
  inCallers('update-index', '--add', '--cacheinfo', `160000,${older},vendored`)
  skipsLanes('a deletion beside a gitlink in the index')
  inCallers('update-index', '--force-remove', 'vendored')
  inCallers('init', '-q', 'vendored')
  skipsLanes('a deletion beside another repository in the worktree')
  rmSync(join(callerRoot, 'vendored'), { recursive: true })

  const marker = join(callerRoot, 'fixture-git-started')
  const gitPath = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\n: > "$FIXTURE_GIT_MARKER"\nexec "${gitPath}" "$@"\n`,
    {
      mode: 0o755,
    },
  )
  const hookEnv = {
    ...shell,
    FIXTURE_GIT_MARKER: marker,
    FIXTURE_BIN: bin,
    PATH: `${bin}:${shell.PATH}`,
  }
  const direct = [process.execPath, join(callerRoot, 'scripts/kit/pre-push-validate.ts')]
  const hookBoundary = (
    args: string[],
    input: string | Buffer = update(checkout),
    command = process.execPath,
  ) => spawnSync(command, args, { cwd: callerRoot, env: hookEnv, input, encoding: 'utf8' })
  const rejects = (pushed: SpawnSyncReturns<string>, diagnostic: RegExp) => {
    assert.equal(pushed.status, 1, pushed.stdout + pushed.stderr)
    assert.match(pushed.stdout, diagnostic)
    assert.ok(!existsSync(marker), 'Git ran before the hook rejected the ingress')
  }
  const malformed = (prefix: string) =>
    hookBoundary(['-ec', `${prefix}; exec "$@"`, 'fixture', ...direct], update(checkout), 'bash')
  try {
    rejects(
      hookBoundary(
        [...direct.slice(1), 'origin'],
        Buffer.concat([Buffer.from([0xff]), Buffer.from(update(checkout))]),
      ),
      /non-UTF-8 path in pre-push updates/,
    )
    rejects(malformed(`set -- "$@" $'remote-\\xff'`), /non-UTF-8 path in remote name/)
    rejects(malformed(`export GIT_INDEX_FILE=$'index-\\xff'`), /non-UTF-8 path in GIT_INDEX_FILE/)
    if (process.platform === 'linux') {
      rejects(malformed(`mkdir $'checkout-\\xff'; cd $'checkout-\\xff'`), /non-UTF-8 path in \./)
      rejects(
        malformed(
          `bad=$'git-bin-\\xff'; mkdir "$bad"; cp "$FIXTURE_BIN/git" "$bad/git"; export PATH="$bad:$PATH"`,
        ),
        /cannot launch git from a non-UTF-8 PATH element/,
      )
      rejects(
        malformed(
          `raw=$'descendant-bin-\\xff'; alias='descendant-bin-�'; mkdir "$raw" "$alias"; cp "$FIXTURE_BIN/git" "$alias/git"; export PATH="$raw:$PATH"`,
        ),
        /non-UTF-8 path in PATH/,
      )
      rejects(
        malformed(
          `raw=$'scripts/kit/pre-push-\\xff.ts'; cp "$2" "$raw"; cp "$2" 'scripts/kit/pre-push-�.ts'; set -- "$1" "$raw"`,
        ),
        /non-UTF-8 path in script path/,
      )
    }
    const valid = malformed(
      process.platform === 'linux'
        ? `set -- "$@" 'remote-�' $'ignored-url-\\xff'`
        : `set -- "$@" 'remote-valid' $'ignored-url-\\xff'`,
    )
    assert.equal(valid.status, 0, valid.stdout + valid.stderr)
    assert.ok(existsSync(marker), 'valid remote name and unused URL must reach Git')
  } finally {
    rmSync(join(bin, 'git'), { force: true })
  }
}
/**
 * The hook of a Product that omits every Kit App and holds neither `validate:tooling` nor
 * `select-tooling.ts`: the real validator and the real selection, with stand-in lanes.
 */
function productHook() {
  const product = join(callerRoot, 'product')
  const productBin = join(callerRoot, 'product-bin')
  mkdirSync(productBin)
  const shell: NodeJS.ProcessEnv = { ...env, GITHUB_REPOSITORY: 'fixture/product' }
  for (const name of ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS']) delete shell[name]
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(product, path)), { recursive: true })
    writeFileSync(join(product, path), content)
  }
  const inProduct = (...args: string[]) =>
    execFileSync('git', ['-C', product, ...args], { env: shell, encoding: 'utf8' }).trim()
  const commitAll = (message: string) => {
    inProduct('add', '-A')
    const identity = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid']
    inProduct(...identity, 'commit', '-qm', message)
    return inProduct('rev-parse', 'HEAD')
  }
  const lanes = ['validate:full', 'Product tooling']
  const app = join('apps', 'widget-web')
  const marker = join('config', 'product', 'inheritance.json')
  for (const path of [
    '.lefthook/pre-push/validate.sh',
    'config/kit/bunfig.gates.toml',
    'scripts/kit/pre-push-validate.ts',
    'scripts/kit/lib/physical-path.ts',
    ...pushSelectorFiles.map((name) => `scripts/kit/${name}`),
  ])
    write(path, readFileSync(join(source, path), 'utf8'))
  write(
    'config/kit/zero-edit-zones.json',
    JSON.stringify({
      version: 1,
      kit_origin_allowlist: ['fixture/kit'],
      protected_prefixes: ['packages/', 'apps/example-web/', 'scripts/kit/', 'config/kit/'],
      omittable_apps: ['example-web'],
    }),
  )
  write(
    'package.json',
    JSON.stringify({
      scripts: {
        'validate:full': `sh -c 'case " $* " in *" --product-tooling "*) echo ran Product tooling; exit \${FIXTURE_TOOLING_STATUS:-0};; esac; echo ran validate:full; exit \${FIXTURE_FULL_STATUS:-0}' --`,
      },
    }),
  )
  write('bun.lock', '{}\n')
  write(join(app, 'package.json'), '{"name":"@product/widget-web"}\n')
  write(join(app, 'src/page.ts'), 'initial\n')
  inProduct('init', '-q')
  inProduct('remote', 'add', 'origin', 'https://github.com/fixture/product.git')
  const inherited = commitAll('inherited Kit')
  write(marker, JSON.stringify({ upstreamCommit: inherited }))
  write(OMISSION_FILE, JSON.stringify({ version: 1, apps: ['example-web'] }))
  const base = commitAll('product')
  const realGit = Bun.which('git')
  writeFileSync(
    join(productBin, 'git'),
    `#!/bin/sh\nif [ "$1" = ls-remote ]; then printf '%s' "$TOOLING_TEST_HEADS"; else exec "${realGit}" "$@"; fi\n`,
    { mode: 0o755 },
  )
  writeFileSync(join(productBin, 'gh'), `#!/bin/sh\nprintf '%s' "$TOOLING_TEST_PRS"\n`, {
    mode: 0o755,
  })
  const topic = 'refs/heads/topic'
  const zero = '0'.repeat(40)
  const pull = {
    head: { sha: base, ref: 'topic', repo: { full_name: 'fixture/product' } },
    base: { ref: 'main', sha: base, repo: { full_name: 'fixture/product' } },
  }
  const pushed = (
    stdin: string,
    options: {
      prs?: unknown[]
      topicHead?: string
      env?: NodeJS.ProcessEnv
      prefix?: string[]
    } = {},
  ) => {
    const [command, ...args] = [
      ...(options.prefix ?? []),
      'bash',
      '.lefthook/pre-push/validate.sh',
      'origin',
    ]
    return runFixture(command, args, {
      cwd: product,
      env: {
        ...shell,
        PATH: `${productBin}:${shell.PATH}`,
        TOOLING_TEST_HEADS: `${base}\trefs/heads/main\n${options.topicHead ?? base}\t${topic}\n`,
        TOOLING_TEST_PRS: JSON.stringify(options.prs ?? [pull]),
        ...options.env,
      },
      stdin,
    })
  }
  const expectLanes = (
    name: string,
    result: ReturnType<typeof pushed>,
    expected: string[],
    code = 0,
  ) => {
    const log = `Product hook, ${name}:\n${result.stdout}${result.stderr}`
    assert.equal(result.code, code, log)
    assert.deepEqual(
      lanes.filter((lane) => new RegExp(`^ran ${lane}$`, 'm').test(result.stdout)),
      expected,
      log,
    )
  }
  const update = (local: string, remote = base, ref = topic) =>
    `refs/heads/topic ${local} ${ref} ${remote}\n`
  const deletion = `(delete) ${zero} refs/heads/old ${base}\n`

  write(join(app, 'src/page.ts'), 'changed\n')
  const head = commitAll('app source')
  expectLanes('incremental App change', pushed(update(head)), ['validate:full'])
  expectLanes('new branch', pushed(update(head, zero)), lanes)
  expectLanes('deletion only', pushed(deletion), [])
  expectLanes('deletion beside an update', pushed(deletion + update(head)), lanes)
  expectLanes(
    'two updates, one of a new branch',
    pushed(update(head) + update(head, zero, 'refs/heads/other')),
    lanes,
  )
  expectLanes(
    'two existing branches, one without its pull request',
    pushed(update(head) + update(head, base, 'refs/heads/main')),
    lanes,
  )
  expectLanes('no pull request', pushed(update(head), { prs: [] }), lanes)
  expectLanes('two pull requests', pushed(update(head), { prs: [pull, pull] }), lanes)
  expectLanes('destination that moved', pushed(update(head), { topicHead: inherited }), lanes)
  expectLanes(
    'unreadable remote',
    pushed(update(head), { env: { TOOLING_TEST_HEADS: 'x\n' } }),
    lanes,
  )
  expectLanes('another commit than the checkout', pushed(update(base)), [], 2)

  const failing = (full: string, tooling: string) => ({
    env: { FIXTURE_FULL_STATUS: full, FIXTURE_TOOLING_STATUS: tooling },
  })
  expectLanes('failing Product tooling', pushed(update(head, zero), failing('0', '9')), lanes, 9)
  expectLanes('failing full lane', pushed(update(head, zero), failing('7', '0')), lanes, 7)
  const bothFail = pushed(update(head, zero), failing('7', '9'))
  expectLanes('two failing lanes', bothFail, lanes, 7)
  assert.match(bothFail.stdout, /pre-push: validate:full exit 7, Product tooling exit 9/)
  const taskset = Bun.which('taskset')
  const affinity = taskset
    ? execFileSync(taskset, ['-pc', String(process.pid)], { encoding: 'utf8' })
    : ''
  // The first CPU this process may use: a container may not hold CPU 0.
  const cpu = /:\s*(\d+)[\d,-]*\s*$/.exec(affinity)?.[1]
  if (taskset && cpu) {
    const serial = pushed(update(head, zero), {
      ...failing('0', '9'),
      prefix: [taskset, '-c', cpu],
    })
    expectLanes('one processor', serial, lanes, 9)
    assert.match(serial.stdout, /one lane after the other/)
  }

  write('bun.lock', '{"changed":true}\n')
  const lockHead = commitAll('lock change')
  expectLanes('lock change', pushed(update(lockHead)), lanes)
  write('bun.lock', '{}\n')
  write(OMISSION_FILE, JSON.stringify({ version: 1, apps: [] }))
  const omissionHead = commitAll('omission change')
  expectLanes('Product configuration change', pushed(update(omissionHead)), lanes)

  const entry = join(product, 'scripts/kit/root-gate-push-selection.ts')
  const selector = readFileSync(entry, 'utf8')
  writeFileSync(entry, "import './not-there'\n")
  expectLanes('selection that cannot load', pushed(update(omissionHead)), lanes)
  writeFileSync(entry, selector)
  write(marker, '{')
  expectLanes('unreadable inheritance marker', pushed(update(omissionHead)), [], 1)
}
try {
  callers()
  productHook()
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\nif [ "$1" = ls-remote ]; then [ -z "$TOOLING_TEST_REMOTE_ERROR" ] || exit 1; printf '%s' "$TOOLING_TEST_HEADS"; else exec "${realGit}" "$@"; fi\n`,
  )
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\n[ -z "$TOOLING_TEST_GH_ERROR" ] || exit 1\nprintf '%s' "$TOOLING_TEST_PRS"\n`,
  )
  chmodSync(join(bin, 'git'), 0o755)
  chmodSync(join(bin, 'gh'), 0o755)
  mkdirSync(join(root, 'scripts/kit'), { recursive: true })
  for (const name of ['select-tooling.ts', ...pushSelectorFiles]) {
    mkdirSync(dirname(join(root, 'scripts/kit', name)), { recursive: true })
    cpSync(join(source, 'scripts/kit', name), join(root, 'scripts/kit', name))
  }
  put('config/kit/bunfig.gates.toml', '')
  put(
    'config/kit/zero-edit-zones.json',
    JSON.stringify({
      version: 1,
      kit_origin_allowlist: ['kit'],
      protected_prefixes: ['packages/', 'apps/example-web/', 'scripts/kit/', 'config/kit/'],
      omittable_apps: ['example-web'],
      exceptions_file: 'config/product/zero-edit-exceptions.json',
    }),
  )
  git('init', '-q')
  git('remote', 'add', 'origin', 'https://github.com/fixture/kit.git')
  put('packages/core/src/value.ts', 'initial')
  const base = commit('base')
  put('packages/core/src/value.ts', 'changed')
  let head = commit('source')
  assertDecision(
    selectResult('--base', base, '--head', head),
    'skip',
    'no matching changed paths; checked 1 path(s)',
  )
  const originalBranch = git('symbolic-ref', '--short', 'HEAD')
  git('checkout', '-qb', 'real-selector-references')
  const kitScripts = join(source, 'scripts/kit')
  for (const entry of readdirSync(kitScripts, { withFileTypes: true })) {
    if (entry.isFile() && /^test-.*\.(sh|ts|mjs|cjs)$|\.test\.(ts|mjs|cjs)$/.test(entry.name)) {
      cpSync(join(kitScripts, entry.name), join(root, 'scripts/kit', entry.name))
    }
  }
  let liveSuites = commit('copy live checkout self-tests')
  for (const path of [
    'event.json',
    'CHANGELOG.md',
    join('apps/example-web/src', 'main.tsx'),
    'docs/kit/README.md',
    'docs/kit/templates/product-ci.example.yml',
    'README.md',
  ]) {
    put(path, 'unrelated')
    const unrelated = commit(`only an unrelated change to ${path}`)
    assert.equal(
      select('--base', liveSuites, '--head', unrelated),
      SKIP,
      `real suites: ${path} skips`,
    )
    liveSuites = unrelated
  }
  git('checkout', '-q', originalBranch)
  git('checkout', '-qb', 'selector-reference-fixtures')
  put('scripts/kit/product-root-gate.test.ts', "const root = tempDir(); join(root, 'event.json')\n")
  put(
    'scripts/kit/test-debt.ts',
    "function seed(root: string) { return join(root, 'packages/core/src') }\n",
  )
  const fixtureReferences = commit('fixture-only paths')
  put('event.json', '{}')
  const fixtureEvent = commit('fixture event path')
  assert.equal(
    select('--base', fixtureReferences, '--head', fixtureEvent),
    SKIP,
    'fixture event.json skips',
  )
  put('packages/core/src/value.ts', 'changed again')
  const fixtureSource = commit('fixture source path')
  assert.equal(
    select('--base', fixtureEvent, '--head', fixtureSource),
    SKIP,
    'fixture source prefix skips',
  )
  put(
    'scripts/kit/test-falsify.ts',
    readFileSync(join(source, 'scripts/kit/test-falsify.ts'), 'utf8'),
  )
  const falsifyBase = commit('falsify live inputs')
  put(join('packages/config', 'vitest-workers.mts'), 'changed Vitest configuration')
  const falsifyHead = commit('falsify dependency changed')
  assert.equal(
    select('--base', falsifyBase, '--head', falsifyHead),
    0,
    'changing only the Vitest config used by falsify selects tooling',
  )
  put('packages/db/kit-schema/0001_init.sql', 'changed Kit SQL source')
  const sourceHead = commit('Kit SQL source changed')
  assertDecision(
    selectResult('--base', falsifyHead, '--head', sourceHead),
    'run',
    'tooling input: "packages/db/kit-schema/0001_init.sql"',
  )
  const markerName = '##[fixture]::notes.md'
  const markerPath = join('packages', 'auth', markerName)
  put(markerPath, 'log quoting fixture')
  assertDecision(
    selectResult('--base', sourceHead, '--head', sourceHead),
    'run',
    `tooling input: "${join('packages', 'auth', '\\u0023\\u0023[fixture]::notes.md')}"`,
  )
  rmSync(join(root, markerPath))
  git('checkout', '-q', originalBranch)
  assert.equal(select('--base', head, '--head', base), 0, 'head mismatch runs')
  put('apps/example-web/src/page.ts', 'app change')
  head = commit('app only')
  assert.equal(select('--base', base, '--head', head), SKIP, 'app-only change skips')
  git('update-ref', 'refs/remotes/origin/main', base)
  const update = (local: string, destination: string, remote: string) =>
    `refs/heads/topic ${local} ${destination} ${remote}\n`
  assertDecision(
    pushResult(update(head, 'refs/heads/topic', base)),
    'skip',
    'no matching changed paths; checked 4 path(s) across 1 update(s) and 2 base comparison(s)',
  )
  git('update-ref', 'refs/remotes/origin/staging', base)
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  assert.equal(push(update(head, 'refs/heads/topic', base)), SKIP, 'local app-only push skips')
  assert.equal(
    push(update(head, 'refs/heads/topic', base), { unknown: true }),
    0,
    'unknown PR runs',
  )
  assert.equal(push(update(head, 'refs/heads/topic', base), { fork: true }), 0, 'fork target runs')
  assert.equal(
    push(update(head, 'refs/heads/topic', base), { remoteError: true }),
    0,
    'remote error runs',
  )
  assert.equal(push(update(head, 'refs/heads/topic', base), { ghError: true }), 0, 'gh error runs')
  const newBranch = update(head, 'refs/heads/topic', '0'.repeat(40))
  assertDecision(pushResult(newBranch), 'run', 'new branch: "refs/heads/topic"')
  assertDecision(
    pushResult(newBranch + update(head, join('refs', 'heads', 'another-new'), '0'.repeat(40))),
    'run',
    'new branch: "refs/heads/topic"',
  )
  const laterFailure = pushResult(newBranch + update(head, 'refs/heads/main', base), {
    unknown: true,
  })
  assert.equal(laterFailure.status, 0)
  assert.equal(laterFailure.stdout, '')
  assert.equal(
    laterFailure.stderr,
    'tooling lane: run (selection failed: PR target is ambiguous)\n',
  )
  assert.equal(push(update(head, 'refs/heads/main', base)), 0, 'local main push runs')
  assert.equal(push(update(base, 'refs/heads/main', head)), 2, 'non-HEAD push is refused')
  for (const [name, target, expected] of [
    ['release-head', head, 0],
    ['release-older', base, 2],
  ] as const) {
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'tag',
      '-am',
      name,
      name,
      target,
    )
    const ref = `refs/tags/${name}`
    const object = git('rev-parse', ref)
    assert.notEqual(object, target, 'annotated tags have their own object IDs')
    assert.equal(push(`${ref} ${object} ${ref} ${'0'.repeat(40)}\n`), expected, name)
  }
  assert.equal(
    push(
      `(delete) ${'0'.repeat(40)} refs/tags/release-older ${git('rev-parse', 'refs/tags/release-older')}\n`,
    ),
    0,
    'tag deletion runs without peeling the zero ID',
  )
  assert.equal(
    push(update(head, 'refs/heads/topic', base) + update(head, 'refs/heads/main', base)),
    0,
    'multiple updates include main',
  )
  assert.equal(
    push(update(head, 'refs/heads/topic', base) + update(head, 'refs/heads/new', '0'.repeat(40))),
    0,
    'mixed updates include initial branch',
  )
  assert.equal(push(''), 0, 'missing push context runs')
  git('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD')
  const tree = git('rev-parse', `${head}^{tree}`)
  const unrelated = execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit-tree',
      tree,
      '-m',
      'unrelated',
    ],
    { cwd: root, env, encoding: 'utf8' },
  ).trim()
  assert.equal(select('--base', unrelated, '--head', head), 0, 'no merge base runs')
  writeFileSync(join(root, '.git/shallow'), `${base}\n`)
  assert.equal(select('--base', base, '--head', head), 0, 'shallow clone runs')
  rmSync(join(root, '.git/shallow'))
  const branch = git('symbolic-ref', '--short', 'HEAD')
  git('checkout', '-q', '--detach')
  assert.equal(select(), 0, 'detached local checkout runs')
  assert.equal(select('--base', base, '--head', head), SKIP, 'explicit detached checkout selects')
  git('checkout', '-q', branch)
  assert.equal(select('--kit-main-push'), 0, 'kit main runs')
  assert.equal(select('--base', 'missing', '--head', head), 0, 'invalid git ref runs')
  assert.equal(select(), 0, 'missing default remote branch runs')
  put('untracked', 'dirty')
  assert.equal(select('--base', base, '--head', head), SKIP, 'unrelated untracked file skips')
  rmSync(join(root, 'untracked'))
  put('scripts/kit/untracked.sh', 'dirty')
  assert.equal(select('--base', base, '--head', head), 0, 'untracked tooling input runs')
  rmSync(join(root, 'scripts/kit/untracked.sh'))
  for (const path of [
    'scripts/kit/helper.sh',
    'scripts/kit/merge-gate-omp-build.fixture.json',
    'scripts/kit/merge-gate-transport.fixture.json',
    'scripts/kit/merge-gate-test-harness.ts',
    'scripts/kit/record-merge-gate-transport.ts',
    'scripts/kit/dependabot-alert-slack.ts',
    'scripts/kit/dependabot-alert-slack.test.ts',
    'scripts/kit/lib/build-hoist-fixture.ts',
    'config/kit/settings.json',
    '.github/workflows/example.yml',
    '.github/workflows/dependabot-alert-slack.yml',
    'lefthook.yml',
    '.lefthook/pre-push/validate.sh',
    'scripts/kit/pre-push-validate.ts',
    'package.json',
    'bun.lock',
    'tooling/a',
    'biome.json',
  ]) {
    const previous = head
    put(path, path === 'package.json' ? '{}' : 'changed')
    head = commit(path)
    assert.equal(select('--base', previous, '--head', head), 0, path)
  }
  // The predecessor selects tooling before the independently checked staging base fails.
  git('update-ref', 'refs/remotes/origin/staging', unrelated)
  const laterBaseFailure = pushResult(update(head, 'refs/heads/topic', base))
  assert.equal(laterBaseFailure.status, 0)
  assert.equal(laterBaseFailure.stdout, '', laterBaseFailure.stderr)
  assert.ok(
    laterBaseFailure.stderr.startsWith(
      `tooling lane: run (selection failed: Command failed: git merge-base --is-ancestor ${unrelated} ${head}`,
    ),
    laterBaseFailure.stderr,
  )
  git('update-ref', 'refs/remotes/origin/staging', base)
  git('update-ref', 'refs/remotes/origin/main', head)
  assert.equal(
    push(update(head, 'refs/heads/staging', base)),
    0,
    'staging destination detects changes already on main',
  )
  assert.equal(
    push(update(head, 'refs/heads/topic', head)),
    0,
    'non-default PR base detects tooling changes',
  )
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  assert.equal(
    push(update(head, 'refs/heads/topic', head)),
    0,
    'feature push compares against default, not destination',
  )
  git('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD')
  const selectorPath = join(root, 'scripts/kit/root-gate-tooling-inputs.ts')
  const selector = readFileSync(selectorPath, 'utf8')
  writeFileSync(selectorPath, `${selector}\n// selector mutation\n`)
  let previous = head
  head = commit('selector change')
  assert.equal(select('--base', previous, '--head', head), 0, 'selector change runs')
  writeFileSync(selectorPath, selector.replace("'tooling/',", "'tooling/', 'extra-input/',"))
  previous = head
  head = commit('input list change')
  assert.equal(select('--base', previous, '--head', head), 0, 'input list change runs')
  previous = head
  put('extra-input/new-file', 'new input')
  head = commit('new input')
  assert.equal(select('--base', previous, '--head', head), 0, 'new input class runs')
  put('scripts/kit/test-custom.sh', `cat "\${ROOT}/packages/core/src/value.ts"\n`)
  const beforeInput = commit('test input declaration')
  put('packages/core/src/value.ts', 'changed again')
  head = commit('test input')
  assert.equal(select('--base', beforeInput, '--head', head), 0, 'uncovered test input runs')
  put(
    'scripts/kit/test-release.sh',
    'printf "notes" >"$repo/CHANGELOG.md"\ngit -C "$repo" show HEAD:CHANGELOG.md\n',
  )
  let beforeChange = commit('fixture root-level name')
  put('CHANGELOG.md', 'release notes')
  head = commit('changelog only')
  assert.equal(
    select('--base', beforeChange, '--head', head),
    SKIP,
    'fixture root-level name skips',
  )
  // This file is a self-test too: its live references must name paths absent from the Kit.
  put('scripts/kit/test-live-root.sh', 'grep -q notes "$ROOT/LIVE-NOTES.md"\n')
  put('LIVE-NOTES.md', 'notes')
  beforeChange = commit('live root-level reference')
  put('LIVE-NOTES.md', 'notes, amended')
  head = commit('root-level file read live')
  assert.equal(select('--base', beforeChange, '--head', head), 0, 'live root-level file runs')
  put('scripts/kit/test-live-ts-root.ts', "readFileSync(join(kitRoot, 'TYPED-NOTES.md'))\n")
  put('TYPED-NOTES.md', 'notes')
  beforeChange = commit('typed root-level reference')
  put('TYPED-NOTES.md', 'notes, amended')
  head = commit('typed root-level file read live')
  assert.equal(select('--base', beforeChange, '--head', head), 0, 'typed live root-level file runs')
  put('scripts/kit/test-live-path.ts', "readFileSync(join(kitRoot, 'docs/live/notes.md'))\n")
  beforeChange = commit('literal path with a directory')
  put('docs/live/notes.md', 'changed')
  head = commit('literal path change')
  assert.equal(select('--base', beforeChange, '--head', head), 0, 'literal path change runs')
  put('scripts/kit/test-live-dir.ts', "readdirSync(resolve(kitRoot, 'apps/demo/migrations'))\n")
  beforeChange = commit('directory reference')
  put('apps/demo/src/index.ts', 'changed')
  head = commit('sibling of the referenced directory')
  assert.equal(select('--base', beforeChange, '--head', head), SKIP, 'directory sibling skips')
  beforeChange = head
  put('apps/demo/migrations/0001_init.sql', 'changed')
  head = commit('file under the referenced directory')
  assert.equal(select('--base', beforeChange, '--head', head), 0, 'file under directory runs')
  // Split the identifier so that this file's own source is not a checkout reference: the
  // real-suite scan above reads it too.
  const checkoutVar = 'kitRoot'
  // A template literal without interpolation names its path, like a quoted string.
  put(
    'scripts/kit/test-live-template.ts',
    `readdirSync(join(${checkoutVar}, \`docs/live/templates\`))\n`,
  )
  beforeChange = commit('template literal reference')
  put('docs/live/templates/notes.md', 'changed')
  head = commit('file under the template literal directory')
  assert.equal(select('--base', beforeChange, '--head', head), 0, 'template literal path runs')
  beforeChange = head
  put('docs/live/unrelated.md', 'changed')
  head = commit('beside the template literal directory')
  assert.equal(select('--base', beforeChange, '--head', head), SKIP, 'template sibling skips')
  env.GITHUB_REPOSITORY = 'product'
  put('config/product/inheritance.json', JSON.stringify({ upstreamCommit: base }))
  const productBase = head
  head = commit('product')
  assert.equal(
    select('--base', productBase, '--head', head, '--kit-main-push'),
    SKIP,
    'product main skips',
  )
  assert.equal(push(update(productBase, 'refs/heads/topic', head)), 2, 'product non-HEAD refused')
  assert.equal(select('--base', 'invalid', '--head', head), 0, 'product invalid base runs')
  writeFileSync(join(root, '.git/shallow'), `${base}\n`)
  assert.equal(select('--base', productBase, '--head', head), 0, 'product shallow clone runs')
  rmSync(join(root, '.git/shallow'))
  put('bun.lock', 'dirty lock')
  assert.equal(select('--base', productBase, '--head', head), 0, 'product dirty lock runs')
  put('bun.lock', 'committed lock')
  const beforeLock = head
  head = commit('product lock')
  assert.equal(select('--base', beforeLock, '--head', head), 0, 'product committed lock runs')
  // On a Product pull request the lane follows its live inputs (ADR-0024 D5); pushes stay broad.
  const productBranch = git('symbolic-ref', '--short', 'HEAD')
  const event = join(bin, 'event.json')
  const pullRequest = (
    prBase: string,
    prHead: string,
    dirtyManifest = false,
  ): SpawnSyncReturns<string> => {
    const checkout = git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit-tree',
      `${prHead}^{tree}`,
      '-p',
      prBase,
      '-p',
      prHead,
      '-m',
      'merge',
    )
    writeFileSync(
      event,
      JSON.stringify({ pull_request: { base: { sha: prBase }, head: { sha: prHead } } }),
    )
    git('checkout', '-q', '--detach', checkout)
    const manifestPath = join(root, 'apps/widget-web/package.json')
    const originalManifest = dirtyManifest ? readFileSync(manifestPath) : undefined
    if (dirtyManifest) writeFileSync(manifestPath, '{"private":"dirty"}')
    const child = spawnSync(
      process.execPath,
      [join(root, 'scripts/kit/select-tooling.ts'), '--base', prBase, '--head', checkout],
      {
        cwd: root,
        env: {
          ...env,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_PATH: event,
          GITHUB_SHA: checkout,
        },
        encoding: 'utf8',
      },
    )
    if (originalManifest) writeFileSync(manifestPath, originalManifest)
    assert.equal(child.signal, null, child.stderr)
    return child
  }
  // Fixture-only names: the selector also scans this file for literal paths.
  git('checkout', '-q', '--detach')
  put('apps/widget-web/package.json', '{}')
  put('scripts/kit/test-product-doc.sh', 'cat "$ROOT/docs/product/fixture-read.md"\n')
  put(
    'scripts/kit/test-product-doc.ts',
    "readFileSync(join(kitRoot, './docs', 'product/fixture-review.md'))\nreadFileSync(join(kitRoot, './docs/product/../product/fixture-single.md'))\nreadFileSync(join(kitRoot, './docs', 'product/fixture review notes.md'))\n",
  )
  const prBase = commit('product app')
  const proposal = (path: string, content = 'changed') => {
    git('checkout', '-q', '--detach', prBase)
    put(path, content)
    return commit(path)
  }
  for (const [path, content, expected] of [
    ['apps/widget-web/src/page.ts', 'changed', SKIP],
    ['apps/widget-web/scripts/fixture-build.sh', 'changed', SKIP],
    ['scripts/product/fixture-check.sh', 'changed', SKIP],
    ['config/product/custom.json', '{}', SKIP],
    ['docs/product/fixture-notes.md', 'changed', SKIP],
    ['.github/workflows/product-fixture.yml', 'changed', SKIP],
    ['apps/widget-web/package.json', '{"private":true}', SKIP],
    ['config/product/coverage-order.txt', 'changed', 0],
    ['config/product/coverage-partitions.txt', 'changed', 0],
    ['config/product/coverage-file-weights.json', '{}', 0],
    [OMISSION_FILE, '{"version":1,"apps":["example-web"]}', 0],
    ['config/product/zero-edit-exceptions.json', '{"version":1,"exceptions":[]}', 0],
    ['config/product/inheritance.json', JSON.stringify({ upstreamCommit: base, note: 1 }), 0],
    ['config/product/inheritance.json', JSON.stringify({ upstreamCommit: head }), 0],
    ['docs/product/fixture-read.md', 'changed', 0],
    ['docs/product/fixture-review.md', 'changed', 0],
    ['docs/product/fixture-single.md', 'changed', 0],
    ['docs/product/fixture review notes.md', 'changed', 0],
    ['apps/notes/README.md', 'changed', 0],
    ['.dev/stack.yml', 'changed', 0],
    ['bun.lock', 'changed', 0],
    ['packages/core/src/value.ts', 'changed', 0],
  ] as const) {
    const prHead = proposal(path, content)
    const result = pullRequest(prBase, prHead)
    if (expected === SKIP)
      assertDecision(result, 'skip', 'no matching changed paths; checked 1 path(s)')
    else assert.equal(result.status, expected, `product PR: ${path}`)
  }
  for (const [content, expected] of [
    ['{"scripts":{"test":"bun test"}}', 0],
    ['{"kitBetterAuth":"src/auth.ts"}', 0],
    ['{"kitBetterAuthFuture":true}', 0],
    ['{"dependencies":{"better-auth":"1"}}', 0],
    ['{"devDependencies":{"alias":"npm:better-auth@1"}}', 0],
    ['{"peerDependencies":{"@better-auth/core":"1"}}', 0],
    ['{"optionalDependencies":{"better-auth":"1"}}', 0],
    ['{"dependencies":{"unrelated":"1"},"description":"metadata"}', SKIP],
    ['{"scripts":{},"scripts":{}}', 0],
    ['{"description":"valid JSONC, invalid JSON",}', 0],
    ['{"keywords":["valid JSONC, invalid JSON",]}', 0],
    ['{"dependencies":null}', 0],
    ['[1]', 0],
    ['{', 0],
  ] as const) {
    const result = pullRequest(prBase, proposal('apps/widget-web/package.json', content))
    assert.equal(result.status, expected, `manifest projection: ${content}`)
  }
  const metadataHead = proposal('apps/widget-web/package.json', '{"private":true}')
  assert.equal(pullRequest(prBase, metadataHead, true).status, 0, 'dirty manifest runs')
  git('checkout', '-q', '--detach', prBase)
  put(
    'apps/widget-web/package.json',
    '{"scripts":{"test":"one"},"dependencies":{"better-auth":"1","other":"1"}}',
  )
  const manifestBase = commit('protected manifest base')
  put(
    'apps/widget-web/package.json',
    '{"dependencies":{"other":"2","better-auth":"1"},"scripts":{"test":"one"},"description":"changed"}',
  )
  assert.equal(pullRequest(manifestBase, commit('unrelated manifest fields')).status, SKIP)
  git('checkout', '-q', '--detach', manifestBase)
  put(
    'apps/widget-web/package.json',
    '{"scripts":{"test":"two"},"dependencies":{"better-auth":"1","other":"1"}}',
  )
  assert.equal(pullRequest(manifestBase, commit('changed script')).status, 0)
  git('checkout', '-q', '--detach', prBase)
  put('apps/widget-web/package.json', '{')
  const malformedBase = commit('malformed base manifest')
  put('apps/widget-web/package.json', '{"private":true}')
  assert.equal(pullRequest(malformedBase, commit('repair manifest')).status, 0)
  git('checkout', '-q', '--detach', prBase)
  put('apps/widget-web/package.json', '{"name":"one","name":"two"}')
  const duplicateBase = commit('duplicate manifest keys')
  put('apps/widget-web/package.json', '{"name":"two"}')
  assert.equal(pullRequest(duplicateBase, commit('repair duplicate keys')).status, 0)
  const manifestExcepted = proposal(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'apps/widget-web/package.json' }] }),
  )
  git('checkout', '-q', '--detach', manifestExcepted)
  put('docs/product/fixture-notes.md', 'changed')
  assert.equal(pullRequest(manifestExcepted, commit('beside manifest exception')).status, 0)
  git('checkout', '-q', '--detach', prBase)
  rmSync(join(root, 'apps/widget-web/package.json'))
  assert.equal(pullRequest(prBase, commit('delete manifest')).status, 0)
  git('checkout', '-q', '--detach', prBase)
  put('apps/another-web/package.json', '{}')
  assert.equal(pullRequest(prBase, commit('add manifest')).status, 0)
  git('checkout', '-q', '--detach', prBase)
  git('mv', 'apps/widget-web', 'apps/renamed-web')
  assert.equal(pullRequest(prBase, commit('rename manifest')).status, 0)
  git('checkout', '-q', '--detach', prBase)
  put(
    'scripts/kit/test-real-manifest.ts',
    `readFileSync(join(${checkoutVar}, "apps/widget-web/package.json"))\n`,
  )
  const manifestReference = commit('live manifest reference')
  put('apps/widget-web/package.json', '{"private":true}')
  assert.equal(pullRequest(manifestReference, commit('referenced manifest metadata')).status, 0)
  git('checkout', '-q', '--detach', prBase)
  put('scripts/kit/test-dynamic-input.ts', `readFileSync(join(${checkoutVar}, inputPath))\n`)
  const dynamicBase = commit('computed checkout input')
  put('docs/product/fixture-notes.md', 'changed beside a computed checkout input')
  assert.equal(
    pullRequest(dynamicBase, commit('computed input candidate')).status,
    0,
    'computed input runs',
  )
  // On a Product pull request too, a template literal bounds the read to its path; one with an
  // interpolation or an escape bounds nothing.
  for (const [input, path, expected] of [
    ['`docs/product/fixture-templates`', 'docs/product/fixture-templates/notes.md', 0],
    ['`docs/product/fixture-templates`', 'docs/product/fixture-notes.md', SKIP],
    [`\`docs/\${x}\``, 'docs/product/fixture-notes.md', 0],
    ['`docs/product/fixture-\\u0074emplates`', 'docs/product/fixture-templates/notes.md', 0],
  ] as const) {
    git('checkout', '-q', '--detach', prBase)
    put('scripts/kit/test-template-input.ts', `readdirSync(join(${checkoutVar}, ${input}))\n`)
    const inputBase = commit(`checkout input ${input}`)
    put(path, 'changed beside a template input')
    const result = pullRequest(inputBase, commit(`${path} beside ${input}`))
    if (expected === SKIP)
      assertDecision(result, 'skip', 'no matching changed paths; checked 1 path(s)')
    else assert.equal(result.status, expected, `template input ${input}: ${path}`)
  }
  // A tooling exception that the base already holds keeps the lane for any change.
  const excepted = proposal(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'scripts/kit/helper.sh' }] }),
  )
  git('checkout', '-q', '--detach', excepted)
  put('docs/product/fixture-notes.md', 'changed')
  assert.equal(
    pullRequest(excepted, commit('beside an exception')).status,
    0,
    'product PR exception',
  )
  // Behind a symlink, a change to the target changes what Root reads.
  for (const [input, link] of [
    ['apps/widget-web/package.json', '../../docs/product/fixture-manifest.json'],
    ['config/product/coverage-partitions.txt', '../../docs/product/fixture-partitions.txt'],
    ['config/product/coverage-file-weights.json', '../../docs/product/fixture-weights.json'],
    ['fixture-root-link.json', 'config/product/fixture-root.json'],
  ] as const) {
    const target = join(dirname(input), link)
    git('checkout', '-q', '--detach', prBase)
    rmSync(join(root, input), { force: true })
    put(target, '{}')
    mkdirSync(dirname(join(root, input)), { recursive: true })
    symlinkSync(link, join(root, input))
    const linked = commit(`linked ${input}`)
    git('checkout', '-q', '--detach', linked)
    put(target, 'changed')
    assert.equal(
      pullRequest(linked, commit(`${input} target`)).status,
      0,
      `product PR link: ${input}`,
    )
  }
  // A push outside a pull request keeps the broad Product rule.
  const productConfig = proposal('config/product/custom.json', '{}')
  assertDecision(
    selectResult('--base', prBase, '--head', productConfig),
    'run',
    'outside apps/*/src/ and docs/product/: "config/product/custom.json"',
  )
  git('update-ref', 'refs/remotes/origin/main', prBase)
  git('update-ref', 'refs/remotes/origin/staging', prBase)
  const productMetadata = proposal('apps/widget-web/package.json', '{"description":"changed"}')
  assert.equal(
    push(update(productMetadata, 'refs/heads/topic', prBase)),
    SKIP,
    'PR push metadata skips',
  )
  const productScripts = proposal('apps/widget-web/package.json', '{"scripts":{"test":"changed"}}')
  assert.equal(push(update(productScripts, 'refs/heads/topic', prBase)), 0, 'PR push scripts run')
  const productScript = proposal('scripts/product/fixture-check.sh')
  assert.equal(
    push(update(productScript, 'refs/heads/topic', prBase)),
    SKIP,
    'product pre-push script skips',
  )
  const productLock = proposal('bun.lock')
  assert.equal(
    push(update(productLock, 'refs/heads/topic', prBase)),
    0,
    'product pre-push lock runs',
  )
  git('checkout', '-q', productBranch)
  rmSync(event)
  const productArgs = ['--base', head, '--head', head]
  put(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'packages/core/src/unrelated.ts' }] }),
  )
  assert.equal(select(...productArgs), SKIP, 'unrelated product exception skips')
  put('apps/widget-web/src/page.ts', 'product source')
  assert.equal(select(...productArgs), SKIP, 'product app source skips')
  put('apps/widget-web/package.json', '{}')
  assert.equal(select(...productArgs), 0, 'product manifest runs')
  rmSync(join(root, 'apps/widget-web/package.json'))
  put('config/product/custom.json', '{}')
  assert.equal(select(...productArgs), 0, 'product config runs')
  rmSync(join(root, 'config/product/custom.json'))
  put(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'scripts/kit/helper.sh' }] }),
  )
  assert.equal(select(...productArgs), 0, 'tooling exception runs')
  put(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'scripts/kit/helper.sh' }, { path: '' }] }),
  )
  const laterExceptionFailure = selectResult(...productArgs)
  assert.equal(laterExceptionFailure.status, 0)
  assert.equal(laterExceptionFailure.stdout, '', laterExceptionFailure.stderr)
  assert.equal(
    laterExceptionFailure.stderr,
    'tooling lane: run (selection failed: invalid product exception path)\n',
  )
  put(
    'config/product/zero-edit-exceptions.json',
    JSON.stringify({ version: 1, exceptions: [{ path: 'scripts' }] }),
  )
  assert.equal(select(...productArgs), 0, 'ancestor exception runs')
  put('config/product/zero-edit-exceptions.json', '{')
  assert.equal(select(...productArgs), 0, 'malformed exception runs')
  put('config/product/inheritance.json', '{')
  assert.equal(select(...productArgs), 0, 'unknown identity runs')
  console.log('tooling selector self-tests passed')
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(bin, { recursive: true, force: true })
  rmSync(callerRoot, { recursive: true, force: true })
}
