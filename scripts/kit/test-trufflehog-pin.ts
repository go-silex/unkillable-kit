// Hermetic self-test: the hook's scans must leave its executable pinned.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { arch, constants, machine, platform, tmpdir, type } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'

const root = realpathSync(join(import.meta.dir, '../..'))
const scanner = 'scripts/kit/trufflehog-check.ts'
const config = join(root, 'config/kit/bunfig.gates.toml')
const fake = join(import.meta.dir, 'fixtures/trufflehog-pin/fake-trufflehog.sh')
const version = '0.0.0-selftest'
const actionSha = '0'.repeat(40)
const passes = [
  ['verified', 'FAKE_THOG_VERIFIED', '--only-verified pass'],
  ['kitkey', 'FAKE_THOG_KIT_KEY', '--config (kit sk_) pass'],
] as const
const unresolved = '0123456789abcdef0123456789abcdef01234567'
const targets = ['linux_amd64', 'linux_arm64', 'darwin_amd64', 'darwin_arm64']
const target = `${platform()}_${arch() === 'x64' ? 'amd64' : arch()}`
if (!statSync(join(root, scanner), { throwIfNoEntry: false })?.isFile()) {
  console.error(`missing ${join(root, scanner)}`)
  process.exit(1)
}
if (!targets.includes(target)) {
  console.log(`SKIP: no trufflehog target for ${type()}/${machine()}`)
  process.exit(0)
}

const temp = mkdtempSync(join(tmpdir(), 'thog-pin.'))
const nonet = join(temp, 'nonet')
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
)

let passed = 0
let failed = 0

type HookResult = { rc: number; out: string; log: string }
type HookOptions = {
  path?: string
  env?: NodeJS.ProcessEnv
  args?: readonly string[]
  append?: boolean
}

function check(name: string, oracle: () => void, hook?: HookResult, log?: string): void {
  try {
    oracle()
    console.log(`PASS: ${name}`)
    passed += 1
  } catch (error) {
    console.error(`FAIL: ${name}`)
    if (hook) console.error(`rc=${hook.rc}\n${hook.out}`)
    if (log !== undefined) console.error(`log:\n${log}`)
    console.error(error instanceof Error ? error.message : String(error))
    failed += 1
  }
}

function git(repo: string, args: string[], env: NodeJS.ProcessEnv = {}): string {
  const result = spawnSync('git', ['-C', repo, ...args], {
    env: { ...gitEnv, ...env },
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
  return result.stdout.replace(/\n+$/, '')
}

function executable(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o755 })
}

function binary(repo: string): string {
  return join(repo, '.cache/trufflehog', version, target, 'trufflehog')
}

function sha256Of(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function stageFinding(repo: string, marker: string, file = 'leak.txt'): void {
  writeFileSync(join(repo, file), `key = ${marker}\n`)
  git(repo, ['add', '--', file])
}

function countCalls(log: string, subcommand: 'git' | 'filesystem'): number {
  return log.split('\n').filter((line) => line.split(' ').includes(subcommand)).length
}

function syncToBase(repo: string): void {
  git(repo, ['push', '-q', 'origin', 'HEAD:main'])
  git(repo, ['fetch', '-q', 'origin'])
}

function runHook(repo: string, name: string, options: HookOptions = {}): HookResult {
  const callsPath = join(temp, `${name}.log`)
  if (!options.append) writeFileSync(callsPath, '')
  const stdout = join(temp, 'hook-output')
  const fd = openSync(stdout, 'w')
  let rc: number
  try {
    const result = spawnSync(
      process.execPath,
      ['--no-env-file', '--no-install', `--config=${config}`, scanner, ...(options.args ?? [])],
      {
        cwd: repo,
        env: {
          ...gitEnv,
          PATH: [options.path ?? nonet, nonet, process.env.PATH ?? ''].join(delimiter),
          THOG_FAKE_LOG: callsPath,
          GIT_INDEX_FILE: gitEnv.HOOK_GIT_INDEX_FILE || undefined,
          ...options.env,
        },
        stdio: ['ignore', fd, fd],
      },
    )
    if (result.error) throw result.error
    assert.ok(result.status !== null, `hook killed by ${result.signal}`)
    rc = result.status
  } finally {
    closeSync(fd)
  }
  return { rc, out: readFileSync(stdout, 'utf8'), log: readFileSync(callsPath, 'utf8') }
}

function prepareRepo(name: string, pinned: string, unborn = false): string {
  const repo = join(temp, name)
  git(temp, ['init', '-q', '-b', 'main', repo])
  git(repo, ['config', 'user.email', 'kit@example.com'])
  git(repo, ['config', 'user.name', 'kit'])
  git(repo, ['config', 'commit.gpgsign', 'false'])
  mkdirSync(join(repo, 'scripts/kit/lib'), { recursive: true })
  mkdirSync(join(repo, 'config/kit'), { recursive: true })
  mkdirSync(join(repo, '.github/workflows'), { recursive: true })
  for (const path of [
    scanner,
    'scripts/kit/lib/git-path-quote.ts',
    'scripts/kit/trufflehog-exclude-paths.txt',
    'scripts/kit/trufflehog-detectors.yaml',
  ]) {
    copyFileSync(join(root, path), join(repo, path))
  }
  writeFileSync(join(repo, '.gitignore'), '.cache/\n')
  writeFileSync(
    join(repo, '.github/workflows/secret-scan.yml'),
    `# pinned binary v${version} via config/kit/trufflehog.version (Roxabi/roxabi-boilerplate-cf#284 — no action uses)
name: Secret scan
jobs:
  trufflehog:
    steps:
      - run: bun --no-env-file --config=config/kit/bunfig.gates.toml --no-install ${scanner} --commits-only
`,
  )
  writeFileSync(
    join(repo, 'config/kit/trufflehog.version'),
    [
      `version=${version}\n`,
      `action_sha=${actionSha}\n`,
      ...targets.map((t) => `sha256_${t}=${'0'.repeat(64)}\nsha256_bin_${t}=${pinned}\n`),
    ].join(''),
  )
  if (!unborn) {
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-q', '-m', 'base'])
    const origin = `${repo}.origin.git`
    git(repo, ['init', '-q', '--bare', origin])
    git(repo, ['remote', 'add', 'origin', origin])
    git(repo, ['push', '-q', 'origin', 'main'])
    git(repo, ['fetch', '-q', 'origin'])
    writeFileSync(join(repo, 'ahead.txt'), 'ahead\n')
    git(repo, ['add', 'ahead.txt'])
    git(repo, ['commit', '-q', '-m', 'ahead'])
  }
  const cached = binary(repo)
  mkdirSync(dirname(cached), { recursive: true })
  copyFileSync(fake, cached)
  chmodSync(cached, 0o755)
  return repo
}

function gitWrapper(name: string, behavior: string): string {
  const path = join(temp, name)
  const git = Bun.which('git')
  assert.ok(git, 'git is required')
  const escaped = git.replaceAll("'", "'\\''")
  mkdirSync(path)
  executable(join(path, 'git'), `#!/bin/sh\n${behavior}\nexec '${escaped}' "$@"\n`)
  return path
}

function stageUnborn(name: string, pinned: string, marker?: string): string {
  const repo = prepareRepo(name, pinned, true)
  if (marker) writeFileSync(join(repo, 'leak.txt'), `key = ${marker}\n`)
  else writeFileSync(join(repo, 'staged.txt'), 'staged\n')
  git(repo, ['add', '-A'])
  return repo
}

function assertRefusedBeforeScan(hook: HookResult): void {
  assert.notEqual(hook.rc, 0)
  assert.equal(countCalls(hook.log, 'filesystem'), 0)
  assert.doesNotMatch(hook.out, /nothing in range|scanning/)
}

function checkRequiredDetectors(pinned: string): void {
  const detectorsPath = 'scripts/kit/trufflehog-detectors.yaml'
  for (const kind of ['missing', 'directory', 'symlink']) {
    const repo = prepareRepo(`detectors-${kind}`, pinned)
    const detectors = join(repo, detectorsPath)
    rmSync(detectors)
    if (kind === 'directory') mkdirSync(detectors)
    if (kind === 'symlink') symlinkSync(join(root, detectorsPath), detectors)
    if (kind === 'missing') {
      const pinOnly = runHook(repo, 'pin-without-detectors', { args: ['--assert-pin'] })
      check('--assert-pin does not require the Kit detector file', () => {
        assert.equal(pinOnly.rc, 0)
        assert.ok(pinOnly.out.startsWith('trufflehog pin ok:'), 'expected the pin confirmation')
        assert.equal(pinOnly.log.length, 0, 'scanner was invoked')
      })
    }
    for (const args of [[], ['--commits-only']]) {
      const mode = args[0] ?? 'default mode'
      const hook = runHook(repo, `detectors-${kind}-${mode}`, { args })
      check(`${kind} Kit detector file blocks ${mode} before scanning`, () => {
        assert.notEqual(hook.rc, 0)
        assert.equal(hook.log.length, 0, 'scanner was invoked')
        assert.ok(
          hook.out === `ERROR: ${detectorsPath} must be a regular file\n`,
          'expected only the repository-relative detector diagnostic',
        )
      })
    }
  }
}

function scannerScratch(name: string) {
  const scratch = join(temp, name)
  const spillLog = join(temp, `${name}.spill`)
  mkdirSync(scratch)
  return { scratch, spillLog, env: { TMPDIR: scratch, THOG_FAKE_SPILL_LOG: spillLog } }
}

function assertScannerScratchClean({ scratch, spillLog }: { scratch: string; spillLog: string }) {
  assert.ok(readFileSync(spillLog, 'utf8').trim(), 'the scanner wrote a scratch file')
  assert.deepEqual(readdirSync(scratch), [])
}

function killInterruptedGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

async function interruptPatchScan(
  repo: string,
  signal: 'SIGHUP' | 'SIGTERM' | 'SIGINT' | 'SIGQUIT' | 'SIGPIPE',
  gracefulQuit = false,
): Promise<void> {
  const name = gracefulQuit ? 'interrupt-graceful-SIGQUIT' : `interrupt-${signal}`
  const scannerTemp = scannerScratch(name)
  const callsPath = join(temp, `${name}.log`)
  const pidLog = join(temp, `${name}.pids`)
  const { scratch, spillLog } = scannerTemp
  writeFileSync(callsPath, '')
  writeFileSync(pidLog, '')
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      '--no-install',
      `--config=${config}`,
      scanner,
      '--commits-only',
    ],
    {
      cwd: repo,
      env: {
        ...gitEnv,
        PATH: [nonet, process.env.PATH ?? ''].join(delimiter),
        ...scannerTemp.env,
        THOG_FAKE_LOG: callsPath,
        THOG_FAKE_PAUSE: '1',
        THOG_FAKE_PID_LOG: pidLog,
        THOG_FAKE_GRACEFUL_QUIT: gracefulQuit ? '1' : undefined,
      },
      detached: true,
      stdin: 'pipe',
      stdout: 'ignore',
      stderr: 'inherit',
    },
  )
  try {
    const deadline = performance.now() + 3000
    while (readFileSync(callsPath, 'utf8') === '' && child.exitCode === null) {
      assert.ok(performance.now() < deadline, 'timed out waiting for the patch scanner')
      await Bun.sleep(10)
    }
    assert.equal(countCalls(readFileSync(callsPath, 'utf8'), 'filesystem'), 1)
    const patches = readdirSync(scratch).find((path) => path.startsWith('thog-patches.'))
    assert.ok(patches, 'patch directory exists during the scan')
    assert.match(
      readFileSync(join(scratch, patches, `${git(repo, ['rev-parse', 'HEAD'])}.patch`), 'utf8'),
      /^\+patch cleanup witness$/m,
    )
    const spill = readFileSync(spillLog, 'utf8').trim()
    assert.equal(readFileSync(spill, 'utf8'), 'scanner scratch witness\n')
    process.kill(-child.pid, signal)
    const { promise: killTimeout, resolve } = Promise.withResolvers<null>()
    const timer = setTimeout(() => resolve(null), 3000)
    try {
      const exit = await Promise.race([child.exited, killTimeout])
      // Non-interactive Bash ignores QUIT itself, but a group QUIT interrupts
      // the scanner subprocess. The failed pass is reported after the other pass.
      const expected = signal === 'SIGQUIT' ? 183 : 128 + constants.signals[signal]
      const event = gracefulQuit ? `${signal} with the scanner exiting zero` : signal
      check(`${event} during a patch scan exits ${expected} and removes scratch files`, () => {
        assert.notEqual(exit, null, 'the interrupted gate did not exit')
        assert.equal(exit, expected)
        assertScannerScratchClean(scannerTemp)
        const log = readFileSync(callsPath, 'utf8')
        assert.equal(countCalls(log, 'filesystem'), signal === 'SIGQUIT' ? 2 : 1)
        if (gracefulQuit) assert.match(log, /^handled QUIT$/m)
      })
    } finally {
      clearTimeout(timer)
    }
  } finally {
    // EOF also ends a paused scanner that has not recorded its PID yet.
    child.stdin.end()
    killInterruptedGroup(child.pid)
    for (const pid of readFileSync(pidLog, 'utf8').trim().split('\n')) {
      if (pid) killInterruptedGroup(Number(pid))
    }
    await child.exited
  }
}

function configureFixtureGit(): void {
  const gitConfig = join(temp, 'hermetic-git.config')
  const global = gitEnv.GIT_CONFIG_GLOBAL
  const include =
    global && statSync(global, { throwIfNoEntry: false })?.isFile()
      ? `\n[include]\n\tpath = ${JSON.stringify(resolve(global))}\n`
      : ''
  writeFileSync(gitConfig, `[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n${include}`, {
    mode: 0o600,
  })
  gitEnv.GIT_CONFIG_GLOBAL = gitConfig
  let gitConfigCount = Number(gitEnv.GIT_CONFIG_COUNT ?? 0)
  const alreadyHermetic = Array.from(
    { length: gitConfigCount },
    (_, i) => gitEnv[`GIT_CONFIG_KEY_${i}`],
  ).includes('maintenance.auto')
  if (!alreadyHermetic) {
    for (const [key, value] of [
      ['maintenance.auto', 'false'],
      ['gc.auto', '0'],
    ] as const) {
      gitEnv[`GIT_CONFIG_KEY_${gitConfigCount}`] = key
      gitEnv[`GIT_CONFIG_VALUE_${gitConfigCount}`] = value
      gitConfigCount += 1
    }
    gitEnv.GIT_CONFIG_COUNT = String(gitConfigCount)
  }
}

function checkUnstatableStagedPaths(pinned: string): void {
  for (const code of ['ELOOP', 'EACCES'] as const) {
    if (code === 'EACCES' && process.getuid?.() === 0) {
      console.log('SKIP: EACCES fixture requires an unprivileged user')
      continue
    }
    const name = `staged-stat-${code}`
    const repo = prepareRepo(name, pinned)
    syncToBase(repo)
    const inaccessible = join(repo, '.cache/inaccessible')
    mkdirSync(inaccessible)
    writeFileSync(join(inaccessible, 'target'), 'clean\n')
    const link = `staged-${code}`
    symlinkSync(code === 'ELOOP' ? link : join(inaccessible, 'target'), join(repo, link))
    git(repo, ['add', '--', link])
    stageFinding(repo, passes[0][1])
    chmodSync(inaccessible, 0)
    try {
      assert.throws(() => statSync(join(repo, link)), { code })
      const hook = runHook(repo, name)
      check(
        `staged path with stat ${code} is skipped without hiding a scannable finding`,
        () => {
          assert.equal(hook.rc, 183)
          assert.match(hook.out, /scanning 1 staged file\(s\)/)
          assert.equal(countCalls(hook.log, 'filesystem'), 2)
          assert.ok(!hook.log.includes(link), 'unstatable path reached the scanner')
        },
        hook,
      )
    } finally {
      chmodSync(inaccessible, 0o700)
    }
  }
}

type ArchiveScenario = 'missing' | 'ELOOP' | 'EACCES' | 'bad-archive' | 'bad-binary'

function assertArchiveInstall(
  scenario: ArchiveScenario,
  cached: string,
  pinned: string,
  hook: HookResult,
): void {
  if (scenario === 'bad-archive' || scenario === 'bad-binary') {
    assertRefusedBeforeScan(hook)
    assert.equal(hook.rc, 1)
    assert.match(
      hook.out,
      scenario === 'bad-archive'
        ? /archive checksum mismatch/
        : /extracted trufflehog hash mismatch/,
    )
    assert.equal(
      lstatSync(cached, { throwIfNoEntry: false }),
      undefined,
      'unverified executable reached the cache',
    )
  } else {
    assert.equal(hook.rc, 0)
    assert.ok(lstatSync(cached).isFile(), 'the cache entry was not replaced by a regular file')
    assert.equal(sha256Of(cached), pinned)
    assert.equal(countCalls(hook.log, 'filesystem'), 2)
  }
}

function breakCacheEntry(scenario: ArchiveScenario, cached: string, inaccessible: string): void {
  rmSync(cached)
  if (scenario === 'ELOOP') {
    symlinkSync(cached, cached)
  } else if (scenario === 'EACCES') {
    mkdirSync(inaccessible)
    copyFileSync(fake, join(inaccessible, 'trufflehog'))
    symlinkSync(join(inaccessible, 'trufflehog'), cached)
    chmodSync(inaccessible, 0)
  }
}

function checkArchiveInstall(pinned: string): void {
  const tools = join(temp, 'archive-tools')
  const contents = join(temp, 'archive-contents')
  const release = `trufflehog_${version}_${target}.tar.gz`
  const archive = join(temp, release)
  mkdirSync(tools)
  mkdirSync(contents)
  copyFileSync(fake, join(contents, 'trufflehog'))
  chmodSync(join(contents, 'trufflehog'), 0o644)
  const tar = spawnSync('tar', ['-czf', archive, '-C', contents, 'trufflehog'], {
    encoding: 'utf8',
  })
  if (tar.error) throw tar.error
  assert.equal(tar.status, 0, tar.stderr)
  const archiveHash = sha256Of(archive)
  executable(
    join(tools, 'curl'),
    `#!/bin/sh
set -eu
[ "$#" -eq 6 ] && [ "$4" = -o ]
[ "$6" = "https://github.com/trufflesecurity/trufflehog/releases/download/v${version}/${release}" ]
printf 'download\\n' >>"\${THOG_DOWNLOAD_LOG:?}"
cp "\${THOG_TEST_ARCHIVE:?}" "$5"
`,
  )

  for (const scenario of ['missing', 'ELOOP', 'EACCES', 'bad-archive', 'bad-binary'] as const) {
    if (scenario === 'EACCES' && process.getuid?.() === 0) {
      console.log('SKIP: cache EACCES fixture requires an unprivileged user')
      continue
    }
    const name = `install-${scenario}`
    const repo = prepareRepo(name, scenario === 'bad-binary' ? '0'.repeat(64) : pinned)
    const cached = binary(repo)
    const scratch = join(temp, `${name}-scratch`)
    const downloads = join(temp, `${name}-downloads`)
    const pin = join(repo, 'config/kit/trufflehog.version')
    mkdirSync(scratch)
    writeFileSync(downloads, '')
    if (scenario !== 'bad-archive') {
      writeFileSync(
        pin,
        readFileSync(pin, 'utf8').replace(
          `sha256_${target}=${'0'.repeat(64)}`,
          `sha256_${target}=${archiveHash}`,
        ),
      )
    }
    // Simulate the same cache miss without reaching the network.
    const inaccessible = join(temp, 'inaccessible-cache-target')
    breakCacheEntry(scenario, cached, inaccessible)
    try {
      if (scenario === 'ELOOP' || scenario === 'EACCES') {
        assert.throws(() => statSync(cached), { code: scenario })
      }
      const hook = runHook(repo, name, {
        args: ['--commits-only'],
        path: tools,
        env: { TMPDIR: scratch, THOG_TEST_ARCHIVE: archive, THOG_DOWNLOAD_LOG: downloads },
      })
      check(
        `offline pinned archive install: ${scenario}`,
        () => {
          assert.equal(readFileSync(downloads, 'utf8'), 'download\n')
          assert.deepEqual(readdirSync(scratch), [])
          assertArchiveInstall(scenario, cached, pinned, hook)
        },
        hook,
      )
    } finally {
      if (scenario === 'EACCES') chmodSync(inaccessible, 0o700)
    }
  }
}

function checkScannerOutput(pinned: string): void {
  const repo = prepareRepo('scanner-errors', pinned)
  for (const [failure, status, diagnostic] of [
    ['scanner', 183, 'generic pass failed (exit 2)'],
    ['json', 183, 'generic pass returned unreadable finding output (exit 0)'],
    ['source', 183, 'generic pass reported an incomplete scan (exit 0)'],
    ['verification', 0, 'warning: generic pass reported diagnostics (exit 0)'],
  ] as const) {
    for (const args of [[], ['--commits-only']]) {
      const mode = args[0] ?? 'default mode'
      const hook = runHook(repo, `scanner-${failure}-${mode}`, {
        args,
        env: { THOG_FAKE_FAILURE: failure },
      })
      check(`${failure} scanner diagnostics preserve the outcome in ${mode}`, () => {
        assert.equal(hook.rc, status)
        assert.equal(countCalls(hook.log, 'filesystem'), 2)
        assert.ok(hook.out.includes(`trufflehog: ${diagnostic}\n`), 'expected pass and exit status')
        assert.ok(!hook.out.includes('fixture-private-diagnostic'), 'raw diagnostic appeared')
      })
    }
  }
  syncToBase(repo)
  const verified = passes[0][1]
  const kit = passes[1][1]
  stageFinding(repo, verified, `${kit}-other-result.txt`)
  stageFinding(repo, kit, `${kit}-own-result.txt`)
  const result = runHook(repo, 'findings-in-filenames')
  check('a filename containing this or another pass’s finding value is withheld', () => {
    assert.equal(result.rc, 183)
    assert.ok(!result.out.includes(kit), 'finding value appeared in output')
    assert.ok(!result.out.includes(verified), 'finding value appeared in output')
    assert.ok(
      result.out.includes('file="[withheld]" line=7 verified=true'),
      'expected safe location for the generic finding',
    )
    assert.ok(
      result.out.includes('file="[withheld]" line=7 verified=false'),
      'expected safe location for the Kit finding',
    )
  })
  if (process.platform === 'linux') {
    git(repo, ['commit', '-qm', 'fixture with findings'])
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/${kit}-`), Buffer.from([0xff])]), 'clean\n')
    git(repo, ['add', '-A'])
    const invalid = runHook(repo, 'findings-in-non-utf8-filename')
    check(
      'a non-UTF-8 pathname diagnostic withholds a finding already collected from history',
      () => {
        assert.equal(invalid.rc, 1)
        assert.ok(!invalid.out.includes(kit), 'finding value appeared in output')
        assert.ok(
          invalid.out.includes('cannot scan staged filename [withheld]: not valid UTF-8'),
          'expected safe rename diagnostic',
        )
      },
    )
  }
}

async function main(): Promise<void> {
  configureFixtureGit()
  // An invalidated cache must reach a stub and fail immediately, never the network.
  mkdirSync(nonet)
  for (const tool of ['curl', 'wget']) {
    executable(
      join(nonet, tool),
      `#!/bin/sh\necho "${tool}: network disabled in self-test" >&2\nexit 1\n`,
    )
  }
  const pinned = sha256Of(fake)
  console.log('== trufflehog pin self-test ==')
  checkArchiveInstall(pinned)

  // Both scopes are filesystem scans: introduced patches and staged files.
  const cleanRepo = prepareRepo('clean', pinned)
  writeFileSync(join(cleanRepo, 'staged.txt'), 'staged\n')
  git(cleanRepo, ['add', 'staged.txt'])
  const cleanTemp = scannerScratch('clean-scratch')
  const clean = runHook(cleanRepo, 'clean', { env: cleanTemp.env })
  check(
    'first hook runs 2 commit-range + 2 staged filesystem scans, all accepted by the parser',
    () => {
      assert.equal(clean.rc, 0)
      assertScannerScratchClean(cleanTemp)
      assert.equal(clean.log.split('\n').length - 1, 4)
      assert.equal(countCalls(clean.log, 'git'), 0)
      assert.equal(countCalls(clean.log, 'filesystem'), 4)
    },
    clean,
    clean.log,
  )
  check(`cached binary still matches sha256_bin_${target} after a scan`, () => {
    assert.equal(sha256Of(binary(cleanRepo)), pinned)
  })
  const reused = runHook(cleanRepo, 'clean', { append: true })
  check(
    'second hook reuses the cached binary',
    () => {
      assert.equal(reused.rc, 0)
      assert.doesNotMatch(reused.out, /re-fetching|fetching pinned/)
    },
    reused,
  )

  checkRequiredDetectors(pinned)
  checkScannerOutput(pinned)

  // With HEAD == origin/main, only the staged collector can find these markers.
  for (const [id, marker, what] of passes) {
    const name = `finding-${id}`
    const repo = prepareRepo(name, pinned)
    syncToBase(repo)
    stageFinding(repo, marker)
    const scannerTemp = scannerScratch(`${name}-scratch`)
    const hook = runHook(repo, name, { env: scannerTemp.env })
    check(`staged finding of the ${what} reports only metadata and blocks with exit 183`, () => {
      assert.equal(hook.rc, 183)
      assert.ok(!hook.out.includes(marker), 'finding value appeared in output')
      assert.ok(
        hook.out.includes(
          `trufflehog: detector="FixtureDetector" file="leak.txt" line=7 verified=${id === 'verified'}\n`,
        ),
        'expected staged finding metadata',
      )
      assertScannerScratchClean(scannerTemp)
      assert.match(hook.out, /secret\(s\) found/)
      assert.equal(countCalls(hook.log, 'git'), 0)
    })
  }
  for (const [id, marker, what] of passes) {
    const name = `flagname-${id}`
    const repo = prepareRepo(name, pinned)
    syncToBase(repo)
    stageFinding(repo, marker, '-lead.txt')
    writeFileSync(join(repo, '--include-detectors=AWS'), 'x\n')
    git(repo, ['add', '--', '--include-detectors=AWS'])
    const hook = runHook(repo, name)
    check(
      `flag-shaped and -lead.txt names do not hide the ${what}`,
      () => {
        assert.equal(hook.rc, 183)
        assert.equal(countCalls(hook.log, 'git'), 0)
      },
      hook,
    )
  }

  const drifted = prepareRepo('drifted', pinned)
  const pinPath = join(drifted, 'config/kit/trufflehog.version')
  writeFileSync(
    pinPath,
    readFileSync(pinPath, 'utf8').replace(
      new RegExp(`^sha256_bin_${target}=.*`, 'm'),
      `sha256_bin_${target}=${'1'.padStart(64, '0')}`,
    ),
  )
  const driftedHook = runHook(drifted, 'drifted')
  check(
    'a drifted cache fails fast on the offline download stub',
    () => {
      assert.notEqual(driftedHook.rc, 0)
      assert.match(driftedHook.out, /re-fetching/)
      assert.match(driftedHook.out, /network disabled in self-test/)
    },
    driftedHook,
  )

  // These findings exist only in ahead commits; no staged collector can block.
  for (const [id, marker, what] of passes) {
    const name = `commit-${id}`
    const repo = prepareRepo(name, pinned)
    stageFinding(repo, marker)
    git(repo, ['commit', '-q', '-m', `leak ${id}`])
    git(repo, ['diff', '--cached', '--quiet'])
    const hook = runHook(repo, name)
    check(
      `commit-range finding of the ${what} blocks the hook with exit 183`,
      () => {
        assert.equal(hook.rc, 183)
      },
      hook,
    )
  }

  const newline = prepareRepo('newline-name', pinned)
  syncToBase(newline)
  writeFileSync(join(newline, 'nl\nleak.txt'), `key = ${passes[1][1]}\n`)
  git(newline, ['add', '-A'])
  const newlineHook = runHook(newline, 'newline-name')
  check(
    'a staged file whose name contains a newline is scanned (exit 183)',
    () => {
      assert.equal(newlineHook.rc, 183)
      assert.equal(countCalls(newlineHook.log, 'git'), 0)
    },
    newlineHook,
  )

  // An index directory fails irrespective of the test UID; Git's error text is localized.
  const badDiffRepo = prepareRepo('diff-fails', pinned)
  const index = join(temp, 'not-an-index')
  mkdirSync(index)
  const badDiff = runHook(badDiffRepo, 'diff-fails', { env: { GIT_INDEX_FILE: index } })
  delete gitEnv.HOOK_GIT_INDEX_FILE
  check(
    'a failing git diff --cached is a hard error, not an empty staged list',
    () => {
      assert.notEqual(badDiff.rc, 0)
      assert.doesNotMatch(badDiff.out, /nothing in range/)
    },
    badDiff,
  )

  const badListPath = gitWrapper(
    'git-wrap',
    `if [ "$1" = rev-list ]; then
  echo 'fatal: git rev-list failed (self-test)' >&2
  exit 128
fi`,
  )
  const badList = runHook(prepareRepo('rev-list-fails', pinned), 'rev-list-fails', {
    path: badListPath,
  })
  check(
    'a failing git rev-list is a hard error, not zero commits',
    () => {
      assert.notEqual(badList.rc, 0)
      assert.match(badList.out, /git rev-list failed/)
      assert.doesNotMatch(badList.out, /nothing in range/)
    },
    badList,
  )

  const badMergePath = gitWrapper(
    'git-wrap-mb',
    `if [ "$1" = merge-base ]; then
  echo 'fatal: git merge-base failed (self-test)' >&2
  exit 128
fi`,
  )
  const badMerge = runHook(prepareRepo('mb-fails', pinned), 'mb-fails', { path: badMergePath })
  check(
    'a failing git merge-base is a hard error, not a substituted since',
    () => {
      assert.notEqual(badMerge.rc, 0)
      assert.match(badMerge.out, /git merge-base failed/)
      assert.doesNotMatch(badMerge.out, /nothing in range/)
    },
    badMerge,
  )

  const noMergePath = gitWrapper(
    'git-wrap-mb1',
    `if [ "$1" = merge-base ]; then
  exit 1
fi`,
  )
  const noMerge = runHook(prepareRepo('mb-absent', pinned), 'mb-absent', { path: noMergePath })
  check(
    'merge-base rc 1 scans introduced patches without --since-commit',
    () => {
      assert.equal(noMerge.rc, 0)
      assert.equal(countCalls(noMerge.log, 'git'), 0)
      assert.ok(countCalls(noMerge.log, 'filesystem') >= 1)
      assert.doesNotMatch(noMerge.out, /nothing in range/)
      assert.doesNotMatch(noMerge.log, /--since-commit/)
    },
    noMerge,
    noMerge.log,
  )

  const badVerifyPath = gitWrapper(
    'git-wrap-verify',
    `if [ "$1" = rev-parse ]; then
  for a in "$@"; do
    if [ "$a" = --verify ]; then
      echo 'fatal: git rev-parse --verify failed (self-test)' >&2
      exit 128
    fi
  done
fi`,
  )
  const badVerify = runHook(prepareRepo('verify-fails', pinned), 'verify-fails', {
    path: badVerifyPath,
  })
  check(
    'a failing git rev-parse --verify is a hard error, not an absent ref',
    () => {
      assert.notEqual(badVerify.rc, 0)
      assert.match(badVerify.out, /git rev-parse --verify failed/)
      assert.doesNotMatch(badVerify.out, /nothing in range/)
    },
    badVerify,
  )

  const typeChange = prepareRepo('type-change', pinned)
  syncToBase(typeChange)
  symlinkSync('ahead.txt', join(typeChange, 'link.txt'))
  git(typeChange, ['add', '--', 'link.txt'])
  git(typeChange, ['commit', '-q', '-m', 'link'])
  syncToBase(typeChange)
  rmSync(join(typeChange, 'link.txt'))
  stageFinding(typeChange, passes[1][1], 'link.txt')
  const typeChangeHook = runHook(typeChange, 'type-change')
  check(
    'a staged symlink-to-file type change is scanned (exit 183)',
    () => {
      assert.equal(typeChangeHook.rc, 183)
      assert.equal(countCalls(typeChangeHook.log, 'git'), 0)
    },
    typeChangeHook,
  )

  const rename = prepareRepo('rename', pinned)
  syncToBase(rename)
  stageFinding(rename, passes[1][1], 'old-name.txt')
  git(rename, ['commit', '-q', '-m', 'named'])
  syncToBase(rename)
  git(rename, ['mv', 'old-name.txt', 'new-name.txt'])
  const renameHook = runHook(rename, 'rename')
  check(
    'a staged rename is scanned (exit 183)',
    () => {
      assert.equal(renameHook.rc, 183)
      assert.equal(countCalls(renameHook.log, 'git'), 0)
    },
    renameHook,
  )

  // Advancing and merging origin/main must not hide an older branch finding.
  for (const [id, marker, what] of passes) {
    const name = `merge-base-${id}`
    const repo = prepareRepo(name, pinned)
    stageFinding(repo, marker)
    const dates = (date: string) => ({ GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date })
    git(repo, ['commit', '-q', '-m', `leak ${id}`], dates('2020-01-01T10:00:00'))
    git(repo, ['fetch', '-q', 'origin'])
    git(repo, ['checkout', '-q', '-B', 'main-advance', 'origin/main'])
    writeFileSync(join(repo, 'main-moved.txt'), 'main-moved\n')
    git(repo, ['add', '--', 'main-moved.txt'])
    git(repo, ['commit', '-q', '-m', 'main-moved'], dates('2020-01-01T11:00:00'))
    git(repo, ['push', '-q', 'origin', 'HEAD:main'])
    git(repo, ['checkout', '-q', '-'])
    git(repo, ['fetch', '-q', 'origin'])
    git(repo, ['merge', '-q', 'origin/main', '-m', 'merge-base'], dates('2020-01-01T12:00:00'))
    git(repo, ['diff', '--cached', '--quiet'])
    const hook = runHook(repo, name)
    check(
      `merge-in-base still catches the ${what} (exit 183)`,
      () => {
        assert.equal(hook.rc, 183)
      },
      hook,
      hook.log,
    )
  }

  for (const [id, marker, what] of passes) {
    const name = `ci-range-${id}`
    const repo = prepareRepo(name, pinned)
    stageFinding(repo, marker, 'ci-leak.txt')
    git(repo, ['commit', '-q', '-m', `ci-leak ${id}`])
    const head = git(repo, ['rev-parse', 'HEAD'])
    const hook = runHook(repo, name, {
      args: ['--commits-only'],
      env: {
        THOG_RANGE_BASE: git(repo, ['rev-parse', 'origin/main']),
        THOG_RANGE_HEAD: head,
      },
    })
    check(`CI range finding of the ${what} reports only metadata and blocks with exit 183`, () => {
      assert.equal(hook.rc, 183)
      assert.ok(!hook.out.includes(marker), 'finding value appeared in output')
      assert.ok(
        hook.out.includes(
          `trufflehog: detector="FixtureDetector" commit="${head}" line=7 verified=${id === 'verified'}\n`,
        ),
        'expected commit finding metadata',
      )
    })
  }

  const unborn = runHook(stageUnborn('unborn-clean', pinned), 'unborn-clean')
  check(
    'ordinary unborn HEAD scans both staged passes and allows a clean index',
    () => {
      assert.equal(unborn.rc, 0)
      assert.equal(countCalls(unborn.log, 'filesystem'), 2)
      assert.match(unborn.out, /scanning/)
      assert.doesNotMatch(unborn.out, /ambiguous argument|nothing in range/)
    },
    unborn,
  )
  for (const [id, marker, what] of passes) {
    const name = `unborn-finding-${id}`
    const finding = runHook(stageUnborn(name, pinned, marker), name)
    check(
      `unborn HEAD staged finding of the ${what} blocks after both passes (exit 183)`,
      () => {
        assert.equal(finding.rc, 183)
        assert.equal(countCalls(finding.log, 'filesystem'), 2)
        assert.match(finding.out, /secret\(s\) found/)
      },
      finding,
    )
  }
  const rawRef = Buffer.from('refs/heads/byte-\xff', 'latin1')
  const rawRefMissing = stageUnborn('unborn-byte-ref', pinned, passes[0][1])
  const rawGitDir = git(rawRefMissing, ['rev-parse', '--absolute-git-dir'])
  writeFileSync(
    join(rawGitDir, 'HEAD'),
    Buffer.concat([Buffer.from('ref: '), rawRef, Buffer.from('\n')]),
  )
  // Looking up a lossy UTF-8 round-trip would find this unrelated branch.
  writeFileSync(join(rawGitDir, rawRef.toString()), `${unresolved}\n`)
  const rawUnborn = runHook(rawRefMissing, 'unborn-byte-ref')
  check(
    'a missing non-UTF-8 symbolic ref still scans staged files',
    () => {
      assert.equal(rawUnborn.rc, 183)
      assert.equal(countCalls(rawUnborn.log, 'filesystem'), 2)
      assert.match(rawUnborn.out, /scanning \d+ staged file\(s\)/)
    },
    rawUnborn,
  )
  rmSync(join(rawGitDir, rawRef.toString()))
  if (process.platform === 'linux') {
    const rawPresentPath = gitWrapper(
      'git-wrap-byte-ref-appears',
      // The ref appears after symbolic-ref succeeds but before show-ref looks it up.
      `if [ "$1 $2" = "show-ref --exists" ]; then
  printf '%s\\n' '${unresolved}' > ".git/refs/heads/byte-$(printf '\\377')"
fi`,
    )
    const rawPresent = runHook(rawRefMissing, 'present-byte-ref', { path: rawPresentPath })
    check(
      'a present non-UTF-8 symbolic ref is not mistaken for an unborn HEAD',
      () => {
        assert.equal(rawPresent.rc, 128)
        assert.match(rawPresent.out, /branch ref exists/)
        assertRefusedBeforeScan(rawPresent)
      },
      rawPresent,
    )
    rmSync(Buffer.concat([Buffer.from(`${rawGitDir}/`), rawRef]))
  }
  const rawErrorPath = gitWrapper(
    'git-wrap-byte-ref-error',
    `if [ "$*" = "show-ref --exists refs/heads/byte-$(printf '\\377')" ]; then
  echo 'fatal: byte ref lookup failed (self-test)' >&2
  exit 128
fi`,
  )
  const rawError = runHook(rawRefMissing, 'error-byte-ref', { path: rawErrorPath })
  check(
    'a non-UTF-8 symbolic ref lookup preserves a true git show-ref error',
    () => {
      assert.equal(rawError.rc, 128)
      assert.match(rawError.out, /git show-ref --exists exited 128; not treating it as unborn/)
      assert.match(rawError.out, /fatal: byte ref lookup failed/)
      assertRefusedBeforeScan(rawError)
    },
    rawError,
  )
  for (const [id, options] of [
    ['explicit-head', { env: { THOG_RANGE_HEAD: unresolved } }],
    ['explicit-base', { env: { THOG_RANGE_BASE: '' } }],
    ['commits-only', { args: ['--commits-only'] }],
  ] as const) {
    const name = `unborn-${id}`
    const repo = stageUnborn(name, pinned)
    const hook = runHook(repo, name, options)
    check(
      `unborn HEAD ${id === 'commits-only' ? '--commits-only' : id} fails closed before the staged scan`,
      () => {
        assertRefusedBeforeScan(hook)
      },
      hook,
    )
  }

  const detached = stageUnborn('unborn-detached', pinned)
  writeFileSync(join(git(detached, ['rev-parse', '--absolute-git-dir']), 'HEAD'), `${unresolved}\n`)
  const detachedHook = runHook(detached, 'unborn-detached')
  check(
    'detached missing HEAD fails closed before the staged scan',
    () => {
      assertRefusedBeforeScan(detachedHook)
    },
    detachedHook,
  )

  const corrupt = stageUnborn('unborn-corrupt-ref', pinned)
  writeFileSync(
    join(git(corrupt, ['rev-parse', '--absolute-git-dir']), 'refs/heads/main'),
    'not-an-oid\n',
  )
  const corruptHook = runHook(corrupt, 'unborn-corrupt-ref')
  check(
    'corrupt symbolic branch ref fails closed before the staged scan',
    () => {
      assertRefusedBeforeScan(corruptHook)
    },
    corruptHook,
  )
  // Bun argv cannot represent arbitrarily encoded POSIX filenames.
  if (process.platform === 'linux') {
    const invalidName = 'invalid-staged-filename'
    const invalid = prepareRepo(invalidName, pinned)
    syncToBase(invalid)
    writeFileSync(
      Buffer.concat([
        Buffer.from(`${invalid}/staged-`),
        Buffer.from([0xff]),
        Buffer.from('-"\\\n.txt'),
      ]),
      'clean\n',
    )
    git(invalid, ['add', '-A'])
    const quotedPath = String.raw`"staged-\377-\"\\\n.txt"`
    const invalidHook = runHook(invalid, invalidName)
    check(
      'a non-UTF-8 staged filename is refused with its Git-quoted bytes and a rename hint',
      () => {
        assert.equal(
          git(invalid, ['-c', 'core.quotePath=true', 'diff', '--cached', '--name-only']),
          quotedPath,
        )
        assert.equal(invalidHook.rc, 1)
        assert.equal(invalidHook.log, '')
        assert.equal(
          invalidHook.out,
          `trufflehog: cannot scan staged filename ${quotedPath}: not valid UTF-8; rename it before committing\n`,
        )
      },
      invalidHook,
    )
  }
  checkUnstatableStagedPaths(pinned)

  const missingBase = prepareRepo('no-base', pinned)
  git(missingBase, ['remote', 'remove', 'origin'])
  git(missingBase, ['branch', '-m', 'topic'])
  const noBase = runHook(missingBase, 'no-base')
  check(
    'missing base refs still scan the full local history',
    () => {
      assert.equal(noBase.rc, 0)
      assert.match(
        noBase.out,
        /scanning 2 introduced commit\(s\) \(no origin base — full local history\)/,
      )
      assert.equal(countCalls(noBase.log, 'filesystem'), 2)
    },
    noBase,
  )

  const failedBasePath = gitWrapper(
    'git-wrap-base-error',
    `if [ "$*" = "rev-parse --verify --quiet origin/staging" ]; then
  echo 'fatal: base ref lookup failed (self-test)' >&2
  exit 2
fi`,
  )
  const failedBase = runHook(missingBase, 'base-error', { path: failedBasePath })
  check(
    'a base ref lookup error is not a missing ref and refuses before scanning',
    () => {
      assert.equal(failedBase.rc, 2)
      assert.equal(failedBase.out, 'fatal: base ref lookup failed (self-test)\n')
      assert.equal(failedBase.log, '')
    },
    failedBase,
  )

  const failedShowRefPath = gitWrapper(
    'git-wrap-show-ref-error',
    `if [ "$*" = "show-ref --exists refs/heads/main" ]; then
  echo 'fatal: branch ref lookup failed (self-test)' >&2
  exit 1
fi`,
  )
  const failedShowRef = runHook(stageUnborn('show-ref-error', pinned), 'show-ref-error', {
    path: failedShowRefPath,
  })
  check(
    'a git show-ref error does not classify HEAD as unborn',
    () => {
      assert.equal(failedShowRef.rc, 1)
      assert.equal(
        failedShowRef.out,
        'trufflehog: refusing unresolved HEAD (refs/heads/main): git show-ref --exists exited 1; not treating it as unborn\nfatal: branch ref lookup failed (self-test)\n',
      )
      assert.equal(failedShowRef.log, '')
    },
    failedShowRef,
  )

  const interrupted = prepareRepo('interrupt-patch-scan', pinned)
  writeFileSync(join(interrupted, 'witness.txt'), 'patch cleanup witness\n')
  git(interrupted, ['add', '--', 'witness.txt'])
  git(interrupted, ['commit', '-qm', 'patch cleanup witness'])
  for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGPIPE'] as const) {
    await interruptPatchScan(interrupted, signal)
  }
  await interruptPatchScan(interrupted, 'SIGQUIT', true)

  console.log(`trufflehog pin self-test: ${passed} passed, ${failed} failed`)
  if (failed) process.exitCode = 1
}

try {
  await main()
} finally {
  rmSync(temp, { recursive: true, force: true })
}
