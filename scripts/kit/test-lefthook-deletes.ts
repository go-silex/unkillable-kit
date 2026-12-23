import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  accessSync,
  appendFileSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { constants as osConstants, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { gateFlags } from './lib/hook-runtime.ts'
import { testBlobRace } from './lib/lefthook-blob-test.ts'
import { lengthWitness, waitForSignal } from './lib/lefthook-test-witness.ts'

const root = resolve(import.meta.dirname, '../..')
const biome = join(root, 'node_modules/.bin/biome')
const lefthook = join(root, 'node_modules/.bin/lefthook')
accessSync(biome, constants.X_OK)
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'lefthook-del-')))
const cwd = join(temp, 'repo')
const env: NodeJS.ProcessEnv = { ...process.env }
for (const key of Object.keys(env)) {
  if (key.startsWith('GIT_')) delete env[key]
}
env.GIT_CONFIG_NOSYSTEM = '1'
env.GIT_CONFIG_GLOBAL = join(cwd, 'git-config')
const opts = { cwd, env, encoding: 'utf8' } as const
const git = (...args: string[]) => execFileSync('git', args, opts).replace(/\n+$/, '')
const stage = (...paths: string[]) => git('--literal-pathspecs', 'add', '-u', '--', ...paths)
const bunArgs = (name: string, checkout = root) => [
  ...gateFlags(checkout),
  join(checkout, `scripts/kit/lefthook-${name}.ts`),
]
const hook = (name: string) =>
  execFileSync(process.execPath, [...bunArgs(name), ...(name === 'biome-staged' ? [cwd] : [])], {
    cwd,
    env,
    stdio: 'inherit',
  })
const put = (path: string, contents: string) => writeFileSync(join(cwd, path), `${contents}\n`)
const text = (path: string) => readFileSync(join(cwd, path), 'utf8').replace(/\n+$/, '')

let passes = 0
let failures = 0
function check(name: string, test: () => void): void {
  try {
    test()
    console.log(`  PASS: ${name}`)
    passes++
  } catch (error) {
    console.error(`  FAIL: ${name}`, error)
    failures++
  }
}

function preCommitCheckout(checkout: string) {
  mkdirSync(join(checkout, 'config/kit'), { recursive: true })
  mkdirSync(join(checkout, 'scripts/kit/lib'), { recursive: true })
  for (const file of [
    'config/kit/bunfig.gates.toml',
    'lefthook.yml',
    'scripts/kit/lefthook-pre-commit.ts',
    'scripts/kit/lib/hook-runtime.ts',
    'scripts/kit/lib/lefthook-snapshot.ts',
    'scripts/kit/lib/checkout-ls-files.ts',
    'scripts/kit/lib/checkout-integrity.ts',
    'scripts/kit/lib/git-path-quote.ts',
  ]) {
    copyFileSync(join(root, file), join(checkout, file))
  }
  const atCheckout = (...args: string[]) => git('-C', checkout, ...args)
  atCheckout('init', '-q', '--template=')
  writeFileSync(join(checkout, 'gone.txt'), 'gone\n')
  mkdirSync(join(checkout, 'packages'))
  writeFileSync(join(checkout, 'packages/.gitkeep'), '')
  atCheckout('add', 'gone.txt', 'packages/.gitkeep')
  atCheckout(
    '-c',
    'user.email=kit@example.com',
    '-c',
    'user.name=kit',
    'commit',
    '-q',
    '-m',
    'init',
  )
  atCheckout('rm', '-q', 'gone.txt')
  writeFileSync(join(checkout, 'scripts/kit/lefthook-biome-staged.ts'), '')
  writeFileSync(join(checkout, 'concurrent.txt'), 'concurrent\n')
  return atCheckout
}

function checkLengthScrub(): void {
  const checkout = join(cwd, 'length-scrub')
  const atCheckout = preCommitCheckout(checkout)
  for (const script of [
    'check_file_length.ts',
    'check_lib.ts',
    'product_exempt.ts',
    'resolve-tree-identity.ts',
    'lib/checkout-ls-files.ts',
    'lib/checkout-integrity.ts',
  ]) {
    copyFileSync(join(root, 'scripts/kit', script), join(checkout, 'scripts/kit', script))
  }
  const later = join(checkout, 'later-step')
  writeFileSync(
    join(checkout, 'scripts/kit/trufflehog-check.ts'),
    `await Bun.write(${JSON.stringify(later)}, 'scanner ran')\n`,
  )
  const checkoutBin = join(checkout, 'bin')
  mkdirSync(checkoutBin)
  writeFileSync(
    join(checkoutBin, 'bun'),
    `#!/bin/sh
case "$*" in
  *lefthook-pre-commit.ts) printf '%s\\n' "\${BUN_CONFIG_HOOK_SENTINEL-unset}" > driver-env ;;
  *check_file_length.ts) printf '%s\\n' "\${BUN_CONFIG_HOOK_SENTINEL-unset}" > check-env ;;
esac
exec "$HOOK_REAL_BUN" "$@"
`,
    { mode: 0o755 },
  )
  const preload = join(checkout, 'preload.ts')
  writeFileSync(
    preload,
    'if (/\\/(lefthook-pre-commit|check_file_length)\\.ts$/.test(process.argv[1] ?? "")) process.exit(0)\n',
  )
  mkdirSync(join(checkout, 'apps'))
  writeFileSync(join(checkout, 'apps/over.ts'), '// over the cap\n'.repeat(301))
  atCheckout('add', 'apps/over.ts')
  const index = atCheckout('write-tree')
  const options = {
    ...opts,
    cwd: checkout,
    env: {
      ...env,
      PATH: `${checkoutBin}:${env.PATH}`,
      HOOK_REAL_BUN: process.execPath,
      BUN_OPTIONS: `--preload=${preload}`,
      BUN_CONFIG_HOOK_SENTINEL: 'inherited',
      QG_FILE_MAX: '999',
    },
  }
  const failed = spawnSync(lefthook, ['run', 'pre-commit'], options)
  assert.equal(failed.status, 1, failed.stderr)
  assert.match(failed.stdout + failed.stderr, /apps\/over\.ts - 301 lines \(max 300\)/)
  assert.equal(readFileSync(join(checkout, 'check-env'), 'utf8'), 'unset\n')
  assert.equal(readFileSync(join(checkout, 'driver-env'), 'utf8'), 'unset\n')
  assert.equal(atCheckout('write-tree'), index)
  assert.equal(atCheckout('diff', '--cached', '--name-status'), 'A\tapps/over.ts\nD\tgone.txt')
  assert.equal(existsSync(join(checkout, '.git/lefthook-index-tree')), false)
  assert.equal(existsSync(later), false)

  // A direct driver invocation must still isolate the file-length child.
  writeFileSync(
    preload,
    'if (process.argv[1]?.endsWith("/check_file_length.ts")) process.exit(0)\n',
  )
  rmSync(join(checkout, 'check-env'))
  const direct = spawnSync(process.execPath, bunArgs('pre-commit', checkout), options)
  assert.equal(direct.status, 1, direct.stderr)
  assert.match(direct.stderr, /apps\/over\.ts - 301 lines \(max 300\)/)
  assert.equal(readFileSync(join(checkout, 'check-env'), 'utf8'), 'unset\n')
  assert.equal(atCheckout('write-tree'), index)
  assert.equal(existsSync(join(checkout, '.git/lefthook-index-tree')), false)
  assert.equal(existsSync(later), false)
}

function checkOtherHookLaunches(): void {
  const checkout = join(cwd, 'hook-launchers')
  preCommitCheckout(checkout)
  const script = '.lefthook/pre-push/trufflehog.sh'
  mkdirSync(join(checkout, '.lefthook/pre-push'), { recursive: true })
  copyFileSync(join(root, script), join(checkout, script))
  const preload = join(checkout, 'preload.ts')
  writeFileSync(preload, 'process.exit(0)\n')
  for (const gate of ['lefthook-commit-msg', 'trufflehog-check']) {
    writeFileSync(
      join(checkout, `scripts/kit/${gate}.ts`),
      `if ('BUN_CONFIG_HOOK_SENTINEL' in process.env) process.exit(97)
if (${JSON.stringify(gate)} === 'lefthook-commit-msg' && process.argv[2] !== 'message with spaces')
  process.exit(98)
console.error(${JSON.stringify(`${gate}: refused fixture`)})
process.exit(23)
`,
    )
  }
  const options = {
    ...opts,
    cwd: checkout,
    env: { ...env, BUN_OPTIONS: `--preload=${preload}`, BUN_CONFIG_HOOK_SENTINEL: 'inherited' },
  }
  const message = spawnSync(lefthook, ['run', 'commit-msg', 'message with spaces'], options)
  assert.equal(message.status, 1, message.stdout + message.stderr)
  assert.match(message.stdout + message.stderr, /lefthook-commit-msg: refused fixture/)
  const scanner = spawnSync('bash', [script], options)
  assert.equal(scanner.status, 23, scanner.stderr)
  assert.equal(scanner.stderr, 'trufflehog-check: refused fixture\n')
}

const signals = ['SIGHUP', 'SIGINT', 'SIGTERM', 'SIGQUIT', 'SIGPIPE'] as const
async function interrupt(
  args: string[],
  dir: string,
  childEnv: NodeJS.ProcessEnv,
  signal: (typeof signals)[number],
  target: 'group' | 'driver' = 'group',
): Promise<{ status: number; ready: string }> {
  const marker = join(dir, 'signal-ready')
  rmSync(marker, { force: true })
  const release = `${marker}.release`
  rmSync(release, { force: true })
  const preload: string[] = []
  if (target === 'driver') {
    // The release is written in the same signal emit as the driver's handlers: the gate cannot
    // exit before the driver has taken the signal, whatever the load.
    const probe = join(temp, 'signal-release.ts')
    writeFileSync(join(temp, 'signal-release.json'), JSON.stringify({ signal, release }))
    writeFileSync(
      probe,
      `import { readFileSync, writeFileSync } from 'node:fs'
const { signal, release } = JSON.parse(readFileSync(new URL('./signal-release.json', import.meta.url), 'utf8'))
process.on(signal, () => writeFileSync(release, ''))
`,
    )
    preload.push('--preload', probe)
  }
  const child = Bun.spawn([process.execPath, ...preload, ...args], {
    cwd: dir,
    env: {
      ...childEnv,
      HOOK_SIGNAL_READY: marker,
      HOOK_SIGNAL_RELEASE: target === 'driver' ? release : undefined,
    },
    detached: true,
    stdout: 'inherit',
    stderr: 'inherit',
  })
  let ready = ''
  try {
    const deadline = Date.now() + 3000
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      if (existsSync(marker)) {
        ready = readFileSync(marker, 'utf8').trimEnd()
        process.kill(target === 'driver' ? child.pid : -child.pid, signal)
        break
      }
      await Bun.sleep(10)
    }
    const { promise, resolve: timedOut } = Promise.withResolvers<number>()
    const timer = setTimeout(timedOut, 3000, -1)
    const status = await Promise.race([child.exited, promise])
    clearTimeout(timer)
    return { status, ready }
  } finally {
    killSignalFixture(child.pid)
    await child.exited
  }
}

function killSignalFixture(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

try {
  mkdirSync(cwd, { recursive: true })
  put('git-config', '[maintenance]\n\tauto = false\n[gc]\n\tauto = 0')
  git('init', '-q', '--template=')
  git('config', 'user.email', 'kit@example.com')
  git('config', 'user.name', 'kit')
  mkdirSync(join(cwd, 'artifacts'))
  const magic = ':(glob)magic*.txt'
  const newline = 'line\nbreak.txt'
  const baseline = {
    'keep.txt': 'keep',
    'gone.txt': 'gone',
    'mixed.txt': Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n'),
    'artifacts/tracked.txt': 'tracked baseline',
    'literal[1].txt': 'literal baseline',
    'literal1.txt': 'neighbor baseline',
    'rename-old.txt': 'rename baseline',
    [magic]: 'magic baseline',
    'magic1.txt': 'magic neighbor baseline',
    [newline]: 'newline baseline',
  }
  for (const [path, contents] of Object.entries(baseline)) put(path, contents)
  git('--literal-pathspecs', 'add', ...Object.keys(baseline))
  git('commit', '-q', '-m', 'init')

  check('staged checks preserve mixed hunks and reject format and lint errors', () =>
    testBlobRace(root, join(temp, 'blob-race'), env),
  )

  console.log('== delete-only ==')
  git('rm', '-q', 'gone.txt')
  hook('biome-staged')
  let status = git('diff', '--cached', '--name-status')
  check('D still staged after wrapper', () => assert.ok(status.includes('D\tgone.txt')))

  console.log('== mixed D + M ==')
  appendFileSync(join(cwd, 'keep.txt'), 'keep2\n')
  git('add', 'keep.txt')
  hook('biome-staged')
  status = git('diff', '--cached', '--name-status')
  check('D still staged in mixed', () => assert.ok(status.includes('D\tgone.txt')))
  check('M still staged in mixed', () => assert.ok(status.includes('M\tkeep.txt')))

  console.log('== failure and concurrent staging ==')
  check('failed pre-commit preserves concurrent staging and deletion', () => {
    const checkout = join(cwd, 'pre-commit')
    const atCheckout = preCommitCheckout(checkout)
    writeFileSync(join(checkout, 'scripts/kit/check_file_length.ts'), lengthWitness('exit 23\n'))
    const failed = spawnSync(process.execPath, bunArgs('pre-commit', checkout), {
      ...opts,
      cwd: checkout,
    })
    assert.equal(failed.status, 23, failed.stderr)
    assert.equal(atCheckout('diff', '--cached', '--name-status'), 'A\tconcurrent.txt\nD\tgone.txt')
    assert.equal(existsSync(join(checkout, '.git/lefthook-index-tree')), false)
  })

  check('pre-commit rejects concurrent staging and preserves deletion', () => {
    const checkout = join(cwd, 'pre-commit')
    const atCheckout = (...args: string[]) => git('-C', checkout, ...args)
    atCheckout('rm', '--cached', '-q', 'concurrent.txt')
    writeFileSync(join(checkout, 'scripts/kit/check_file_length.ts'), lengthWitness('exit 0\n'))
    writeFileSync(join(checkout, 'scripts/kit/trufflehog-check.ts'), '')
    writeFileSync(join(checkout, 'scripts/kit/lefthook-biome-staged.ts'), '')
    const result = spawnSync(process.execPath, bunArgs('pre-commit', checkout), {
      ...opts,
      cwd: checkout,
    })
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /index changed during pre-commit/)
    assert.equal(atCheckout('diff', '--cached', '--name-status'), 'A\tconcurrent.txt\nD\tgone.txt')
    assert.equal(readFileSync(join(checkout, 'concurrent.txt'), 'utf8'), 'concurrent\n')
  })

  const signalCheckout = join(cwd, 'pre-commit')
  const atSignalCheckout = (...args: string[]) => git('-C', signalCheckout, ...args)
  writeFileSync(
    join(signalCheckout, 'scripts/kit/check_file_length.ts'),
    lengthWitness('exit 0\n', waitForSignal),
  )
  for (const signal of signals) {
    atSignalCheckout('checkout', 'HEAD', '--', 'gone.txt')
    atSignalCheckout('rm', '-q', 'gone.txt')
    atSignalCheckout('rm', '--cached', '-q', '--ignore-unmatch', 'concurrent.txt')
    const { status, ready } = await interrupt(
      bunArgs('pre-commit', signalCheckout),
      signalCheckout,
      env,
      signal,
    )
    check(`pre-commit preserves concurrent staging and deletion on ${signal}`, () => {
      assert.equal(ready, signalCheckout, 'gate must reach the changed index')
      assert.equal(status, 128 + osConstants.signals[signal])
      assert.equal(
        atSignalCheckout('diff', '--cached', '--name-status'),
        'A\tconcurrent.txt\nD\tgone.txt',
      )
      assert.equal(existsSync(join(signalCheckout, '.git/lefthook-index-tree')), false)
    })
  }

  const later = join(signalCheckout, 'later-step')
  writeFileSync(
    join(signalCheckout, 'scripts/kit/trufflehog-check.ts'),
    `await Bun.write(${JSON.stringify(later)}, 'scanner ran')\n`,
  )
  writeFileSync(join(signalCheckout, 'scripts/kit/lefthook-biome-staged.ts'), '')
  atSignalCheckout('checkout', 'HEAD', '--', 'gone.txt')
  atSignalCheckout('rm', '-q', 'gone.txt')
  atSignalCheckout('rm', '--cached', '-q', '--ignore-unmatch', 'concurrent.txt')
  const parentPipe = await interrupt(
    bunArgs('pre-commit', signalCheckout),
    signalCheckout,
    env,
    'SIGPIPE',
    'driver',
  )
  check('parent-only SIGPIPE preserves staging without running later gates', () => {
    assert.equal(parentPipe.ready, signalCheckout)
    assert.equal(parentPipe.status, 141)
    assert.equal(
      atSignalCheckout('diff', '--cached', '--name-status'),
      'A\tconcurrent.txt\nD\tgone.txt',
    )
    assert.equal(existsSync(join(signalCheckout, '.git/lefthook-index-tree')), false)
    assert.equal(existsSync(later), false)
  })

  check(
    'pre-commit scrubs Bun overrides, rejects staged over-cap file and restores D',
    checkLengthScrub,
  )
  check('commit-msg and pre-push launch Bun without inherited overrides', checkOtherHookLaunches)
  check('commit-msg reads a relative message from cwd even when PWD is stale', () => {
    const actual = join(cwd, 'message-cwd')
    mkdirSync(actual)
    put('message-cwd/COMMIT_EDITMSG', 'fix: read the actual message')
    put('COMMIT_EDITMSG', 'not a conventional commit')
    const linted = spawnSync(process.execPath, [...bunArgs('commit-msg'), 'COMMIT_EDITMSG'], {
      ...opts,
      cwd: actual,
      env: { ...env, PWD: cwd },
    })
    assert.equal(linted.status, 0, linted.stdout + linted.stderr)
  })

  const messageCheckout = join(temp, 'commit-msg')
  const messageScratch = join(temp, 'commit-msg-scratch')
  const messageBin = join(messageCheckout, 'node_modules/.bin')
  mkdirSync(messageBin, { recursive: true })
  mkdirSync(messageScratch)
  mkdirSync(join(messageCheckout, 'config/kit'), { recursive: true })
  mkdirSync(join(messageCheckout, 'scripts/kit/lib'), { recursive: true })
  for (const file of [
    'config/kit/bunfig.gates.toml',
    'scripts/kit/lefthook-commit-msg.ts',
    'scripts/kit/lib/hook-runtime.ts',
  ])
    copyFileSync(join(root, file), join(messageCheckout, file))
  writeFileSync(join(messageBin, 'commitlint'), '#!/bin/sh\nexit 99\n', { mode: 0o755 })
  const signalWitness = join(messageCheckout, 'wait-for-signal.ts')
  writeFileSync(signalWitness, waitForSignal)
  writeFileSync(
    join(messageBin, 'bun'),
    '#!/bin/sh\nexec "$HOOK_REAL_BUN" --no-env-file --no-install "$HOOK_SIGNAL_WITNESS"\n',
    { mode: 0o755 },
  )
  git('-C', messageCheckout, 'init', '-q', '--template=')
  for (const signal of signals) {
    const { status, ready } = await interrupt(
      [...bunArgs('commit-msg', messageCheckout), join(cwd, 'COMMIT_EDITMSG')],
      messageCheckout,
      {
        ...env,
        PATH: `${messageBin}:${env.PATH}`,
        TMPDIR: messageScratch,
        HOOK_REAL_BUN: process.execPath,
        HOOK_SIGNAL_WITNESS: signalWitness,
      },
      signal,
    )
    check(`commit-msg removes its scratch cwd on ${signal}`, () => {
      assert.ok(ready.startsWith(`${messageScratch}/kit-commit-msg.`), ready)
      assert.equal(status, 128 + osConstants.signals[signal])
      assert.equal(existsSync(ready), false)
    })
  }

  console.log('== indexed ignored and literal paths ==')
  put('artifacts/added.txt', 'added staged')
  put('normal-added.txt', 'normal added')
  git('add', 'artifacts/added.txt', 'normal-added.txt')
  put('.gitignore', '/artifacts/')
  put('artifacts/private.txt', 'ignored untracked')
  put('artifacts/tracked.txt', 'tracked staged')
  stage('artifacts/tracked.txt')
  put('artifacts/tracked.txt', 'tracked restaged')
  put('artifacts/added.txt', 'added restaged')
  put('literal[1].txt', 'literal staged')
  stage('literal[1].txt')
  put('literal[1].txt', 'literal restaged')
  put('literal1.txt', 'neighbor unstaged')
  put(magic, 'magic staged')
  put(newline, 'newline staged')
  stage(magic, newline)
  put(magic, 'magic restaged')
  put(newline, 'newline restaged')
  put('magic1.txt', 'magic neighbor unstaged')
  const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`)
  lines[1] = 'staged edit'
  put('mixed.txt', lines.join('\n'))
  stage('mixed.txt')
  lines[18] = 'unstaged edit'
  put('mixed.txt', lines.join('\n'))
  const mixedWorktree = text('mixed.txt')
  const mixedIndex = git('show', ':mixed.txt')
  put('format.json', '{"value":1}')
  git('add', '--', 'format.json')
  const beforeWorktree = text('format.json')
  const beforeIndex = git('show', ':format.json')
  git('mv', 'rename-old.txt', 'rename-new.txt')
  const formatted = spawnSync(process.execPath, [...bunArgs('biome-staged'), cwd], opts)
  check('checker preserves separate mixed hunks and the worktree', () => {
    assert.equal(text('mixed.txt'), mixedWorktree)
    assert.equal(git('show', ':mixed.txt'), mixedIndex)
    assert.notEqual(mixedWorktree, mixedIndex)
    assert.equal(text('literal[1].txt'), 'literal restaged')
  })
  check('unformatted content is refused with a fix command', () => {
    assert.notEqual(formatted.status, 0)
    assert.match(formatted.stderr, /bun run fix:staged/)
  })
  status = git('diff', '--cached', '--name-status', '-M')
  const inIndex = (path: string) => git('show', `:${path}`)
  check('ignored indexed M preserved', () => {
    assert.equal(inIndex('artifacts/tracked.txt'), 'tracked staged')
    assert.ok(status.includes('M\tartifacts/tracked.txt'))
  })
  check('ignored indexed A preserved', () => {
    assert.equal(inIndex('artifacts/added.txt'), 'added staged')
    assert.ok(status.includes('A\tartifacts/added.txt'))
  })
  check('ignored untracked neighbor remains unindexed', () => {
    const result = spawnSync(
      'git',
      ['ls-files', '--error-unmatch', '--', 'artifacts/private.txt'],
      opts,
    )
    assert.notEqual(result.status, 0)
  })
  check('literal glob filename preserved', () =>
    assert.equal(inIndex('literal[1].txt'), 'literal staged'),
  )
  check('glob-matching tracked neighbor stays unstaged', () =>
    assert.equal(inIndex('literal1.txt'), 'neighbor baseline'),
  )
  check('pathspec magic filename preserved literally', () =>
    assert.equal(inIndex(magic), 'magic staged'),
  )
  check('magic-matching tracked neighbor stays unstaged', () =>
    assert.equal(inIndex('magic1.txt'), 'magic neighbor baseline'),
  )
  check('newline filename preserved intact', () => assert.equal(inIndex(newline), 'newline staged'))
  const afterWorktree = text('format.json')
  const afterIndex = inIndex('format.json')
  check('Biome leaves the index and worktree unchanged', () => {
    assert.equal(beforeIndex, beforeWorktree)
    assert.equal(afterWorktree, beforeWorktree)
    assert.equal(afterIndex, beforeIndex)
  })
  check('normal A remains staged', () => assert.ok(status.includes('A\tnormal-added.txt')))
  check('normal M remains staged', () => assert.ok(status.includes('M\tkeep.txt')))
  check('rename remains staged', () =>
    assert.ok(status.includes('R100\trename-old.txt\trename-new.txt')),
  )
  check('D remains staged with indexed ignored paths', () =>
    assert.ok(status.includes('D\tgone.txt')),
  )

  console.log('== git diff failure is a hard error ==')
  const badIndex = join(cwd, 'not-an-index')
  mkdirSync(badIndex)
  const broken = spawnSync(process.execPath, [...bunArgs('biome-staged'), cwd], {
    ...opts,
    env: { ...env, GIT_INDEX_FILE: badIndex },
  })
  check('failing git diff --cached is not an empty list', () => {
    assert.equal(broken.signal, null)
    assert.equal(typeof broken.status, 'number')
    assert.notEqual(broken.status, 0)
  })
  if (process.platform === 'linux') {
    check('non-UTF-8 staged path is named and refused without restaging', () => {
      const path = Buffer.from('raw-\xff.txt', 'latin1')
      const fullPath = Buffer.concat([Buffer.from(`${cwd}/`), path])
      writeFileSync(fullPath, 'staged bytes\n')
      execFileSync(
        'git',
        ['--literal-pathspecs', 'add', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { ...opts, input: Buffer.concat([path, Buffer.from([0])]) },
      )
      const index = git('write-tree')
      writeFileSync(fullPath, 'unstaged bytes\n')
      const refused = spawnSync(process.execPath, [...bunArgs('biome-staged'), cwd], opts)
      assert.equal(refused.status, 1)
      assert.equal(refused.stdout, '')
      assert.equal(
        refused.stderr,
        String.raw`lefthook-biome-staged: cannot check "raw-\377.txt" because its path is not valid UTF-8. Rename the file before committing.` +
          '\n',
      )
      assert.equal(git('write-tree'), index)
      assert.equal(readFileSync(fullPath, 'utf8'), 'unstaged bytes\n')
    })
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
console.log(`== summary: ${passes} pass, ${failures} fail ==`)
process.exitCode = failures ? 1 : 0
if (!failures) console.log('lefthook-deletes: OK')
