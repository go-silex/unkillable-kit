import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite, run, tempDir } from './lib/self-test'

const kit = resolve(import.meta.dirname, '../..')
const checker = join(import.meta.dirname, 'check-typescript-major.ts')
const bunFlags = [
  '--no-env-file',
  `--config=${join(kit, 'config/kit/bunfig.gates.toml')}`,
  '--no-install',
]
const cli = [...bunFlags, checker]
const suite = createSuite('CP-TS-MAJOR')
const manifest = (pin: string) => JSON.stringify({ devDependencies: { typescript: pin } })
const noPin = JSON.stringify({ devDependencies: { vitest: '^4.1.10' } })
const lock7 = '    "typescript": ["typescript@7.0.2", "", {}, "sha512-fixture"]\n'
const core = 'packages/core/package.json'
const feedback = 'packages/feedback/package.json'
const tsc = 'node_modules/.bin/tsc'
const success = 'OK (root exclusive'
const exclusive = 'must match exclusive ^7.x'
const residual = 'non-allowlisted typescript@5/6 in bun.lock:'

const scratch = tempDir('cp-ts-major-')
const env = hermeticGitEnv({ PATH: process.env.PATH, HOME: scratch })
const emptyBin = join(scratch, 'empty-bin')
const relativeBin = join(scratch, 'relative-bin')
let count = 0

type Files = Record<string, string | Buffer | null>
interface Invocation {
  command?: string
  path?: string
  relativeRoot?: boolean
  shell?: string
  absent?: string
  prepare?(tree: string): void
}

function check(name: string, files: Files, code: number, tag: string, invocation: Invocation = {}) {
  suite.test(name, () => {
    const tree = join(scratch, `case-${++count}`)
    mkdirSync(tree)
    for (const [path, data] of Object.entries({
      'package.json': manifest('^7.0.2'),
      'bun.lock': lock7,
      ...files,
    })) {
      if (data === null) continue
      const target = join(tree, path)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, data)
    }
    invocation.prepare?.(tree)
    const command = invocation.command ?? process.execPath
    const [entry, args] = invocation.shell
      ? ['/bin/sh', ['-ec', invocation.shell, 'test-typescript-major', command, ...cli]]
      : [command, cli]
    const result = run(entry, args, {
      cwd: scratch,
      env: {
        ...env,
        PATH: invocation.path ?? env.PATH,
        TS_MAJOR_ROOT: invocation.relativeRoot ? relative(scratch, tree) : tree,
      },
    })
    const output = result.stdout + result.stderr
    assert.equal(result.code, code, output)
    assert.ok(output.includes(tag), `expected ${JSON.stringify(tag)} in:\n${output}`)
    if (invocation.absent) assert.ok(!existsSync(join(tree, invocation.absent)), 'local tsc ran')
  })
}

const executableTsc = { prepare: (tree: string) => chmodSync(join(tree, tsc), 0o700) }

const compilerPath = (entry: 'raw' | 'twin') => `
raw="$TS_MAJOR_ROOT/bin-$(printf '\\377')"
twin="$TS_MAJOR_ROOT/bin-�"
mkdir "$raw" "$twin"
for kind in raw twin; do
  case "$kind" in
    raw) bin="$raw"; version=6 ;;
    twin) bin="$twin"; version=7 ;;
  esac
  printf '#!/bin/sh\\nprintf "%s\\\\n" > executed-tsc\\nprintf "Version %s.0.2\\\\n"\\n' "$kind" "$version" > "$bin/tsc-interpreter"
  chmod +x "$bin/tsc-interpreter"
done
export PATH="$${entry}:\${PATH-}"
exec "$@"`

const aliasRootSetup = `
canonical="$TS_MAJOR_ROOT/scripts/kit/check-typescript-major.ts"
alias="$TS_MAJOR_ROOT/alias/scripts/kit/check-typescript-major.ts"
mkdir -p "\${canonical%/*}" "\${alias%/*}"
cp "$5" "$canonical"
ln -s "\${5%/*}/lib" "\${canonical%/*}/lib"
ln -s "$canonical" "$alias"
cp "$TS_MAJOR_ROOT/bun.lock" "$TS_MAJOR_ROOT/alias/bun.lock"
printf '%s\\n' '{"devDependencies":{"typescript":"^6"}}' > "$TS_MAJOR_ROOT/alias/package.json"`

function checkPhysicalRoots() {
  const cwd = join(scratch, 'physical-mode')
  const clean = join(cwd, 'target')
  const dirty = join(cwd, 'physical/target')
  const hop = join(cwd, 'hop')
  mkdirSync(join(cwd, 'physical/child'), { recursive: true })
  symlinkSync('physical/child', hop)
  for (const [root, pin] of [
    [clean, '^7.0.2'],
    [dirty, '^6.0.2'],
  ] as const) {
    mkdirSync(root)
    writeFileSync(join(root, 'package.json'), manifest(pin))
    writeFileSync(join(root, 'bun.lock'), lock7)
  }
  // Unlike TS_MAJOR_ROOT, the tsc interpreter's PATH is resolved physically.
  mkdirSync(join(clean, dirname(tsc)), { recursive: true })
  writeFileSync(join(clean, tsc), '#!/usr/bin/env tsc-physical-path\n', { mode: 0o700 })
  for (const [bin, major] of [
    ['bin', 6],
    ['physical/bin', 7],
  ] as const) {
    mkdirSync(join(cwd, bin))
    writeFileSync(
      join(cwd, bin, 'tsc-physical-path'),
      `#!/bin/sh\nprintf 'Version ${major}.0.2\\n'\n`,
      { mode: 0o700 },
    )
  }
  const physical = 'braceexpand:physical:pipefail'
  const relativeOperand = 'hop/../target'
  const absoluteOperand = `${cwd}/${relativeOperand}`
  const refusal = 'ambiguous under SHELLOPTS=physical; use an absolute path without ..'
  const substring = 'braceexpand:notphysical:physicalish'
  const path = '../hop/../bin'
  for (const [name, operand, shellopts, diagnostic] of [
    ['refuse relative symlink/../target in physical mode', relativeOperand, physical, refusal],
    ['refuse absolute symlink/../target in physical mode', absoluteOperand, physical, refusal],
    ['scan an absolute root and use physical PATH lookup', clean, physical, success],
    ['scan the logical relative root with SHELLOPTS unset', relativeOperand, undefined, success],
    ['scan the logical absolute root with SHELLOPTS unset', absoluteOperand, undefined, success],
    ['ignore shell options containing physical', absoluteOperand, substring, success],
  ] as const) {
    suite.test(name, () => {
      const result = run(process.execPath, cli, {
        cwd,
        env: {
          ...env,
          PWD: cwd,
          PATH: path,
          SHELLOPTS: shellopts,
          TS_MAJOR_ROOT: operand,
        },
      })
      const output = result.stdout + result.stderr
      assert.equal(result.code, diagnostic === refusal ? 1 : 0, output)
      assert.ok(output.includes(diagnostic), output)
      if (diagnostic === refusal) {
        assert.doesNotMatch(output, /OK \(root exclusive|must match exclusive/)
      }
    })
  }
  for (const [root, code, diagnostic] of [
    [clean, 0, success],
    [dirty, 1, exclusive],
  ] as const) {
    const label = code === 0 ? 'clean' : 'dirty'
    suite.test(`scan the canonical default ${label} root in physical mode`, () => {
      const scripts = join(root, 'scripts/kit')
      mkdirSync(scripts, { recursive: true })
      const canonical = join(scripts, 'check-typescript-major.ts')
      copyFileSync(checker, canonical)
      symlinkSync(join(import.meta.dirname, 'lib'), join(scripts, 'lib'))
      const result = run(process.execPath, [...bunFlags, canonical], {
        cwd,
        env: { ...env, PWD: cwd, PATH: path, SHELLOPTS: physical },
      })
      const output = result.stdout + result.stderr
      assert.equal(result.code, code, output)
      assert.ok(output.includes(diagnostic), output)
    })
  }
  if (process.platform === 'linux') {
    suite.test('scan the default root through a symlinked entry directory in physical mode', () => {
      const alias = join(cwd, 'alias/one/kit')
      mkdirSync(dirname(alias), { recursive: true })
      symlinkSync(join(clean, 'scripts/kit'), alias)
      const entry = join(alias, 'check-typescript-major.ts')
      const result = run(process.execPath, [...bunFlags, entry], {
        cwd,
        env: { ...env, PWD: cwd, PATH: path, SHELLOPTS: physical, TS_MAJOR_ROOT: undefined },
      })
      assert.equal(result.code, 0, result.stdout + result.stderr)
      assert.ok(result.stdout.includes(success), result.stdout)
    })
  }
}

try {
  mkdirSync(emptyBin)
  mkdirSync(relativeBin)
  symlinkSync(process.execPath, join(relativeBin, 'bun'))

  check(
    'root ^7, inherited workspace, lock@7',
    { [core]: noPin },
    0,
    '0 leftover workspace pin(s) match',
  )
  check('reject root ^5.9.0', { 'package.json': manifest('^5.9.0') }, 1, exclusive)
  check('reject a root dual range', { 'package.json': manifest('^7.0.2 || ^5.9.0') }, 1, exclusive)
  check(
    'reject a nested lock@5 alongside lock@7',
    { 'bun.lock': `${lock7}    "other/typescript": ["typescript@5.9.3", "", {}, "sha512-5"]\n` },
    1,
    residual,
  )
  check(
    'require a positive lock@7 resolution',
    { 'bun.lock': '{"packages":{}}' },
    1,
    'missing positive typescript@7',
  )
  check('reject root ^6.0.2', { 'package.json': manifest('^6.0.2') }, 1, exclusive)
  check('reject a root pin with no caret', { 'package.json': manifest('7.0.2') }, 1, exclusive)
  check('reject a leftover Package ^5.9.0', { [feedback]: manifest('^5.9.0') }, 1, 'leftover pin')
  check(
    'count one Package with leftover ^7 pins once',
    {
      [feedback]: JSON.stringify({
        dependencies: { typescript: '^7.0.2' },
        devDependencies: { typescript: '^7' },
      }),
    },
    0,
    '1 leftover workspace pin(s) match',
  )
  check(
    'reject a leftover App ^5.9.0',
    { 'apps/example-api/package.json': manifest('^5.9.0') },
    1,
    'leftover pin',
  )
  check('require a root dependency pin', { 'package.json': noPin }, 1, 'has no typescript pin')
  check(
    'reject a leftover dev dual range even with peer ^7',
    {
      [feedback]: JSON.stringify({
        peerDependencies: { typescript: '^7.0.2' },
        devDependencies: { typescript: '^7.0.2 || ^5.9.0' },
      }),
    },
    1,
    'leftover pin',
  )
  check(
    'reject a nested lock@6 alongside lock@7',
    { 'bun.lock': `${lock7}    "other/typescript": ["typescript@6.0.2", "", {}, "sha512-6"]\n` },
    1,
    residual,
  )
  check('require package.json', { 'package.json': null }, 1, 'missing package.json')
  check('require bun.lock', { 'bun.lock': null }, 1, 'bun.lock missing')
  check(
    'reject an unparseable workspace pin',
    { [core]: '{"devDependencies":{"typescript":true}}' },
    1,
    `${core} could not parse`,
  )
  check(
    'reject an isolated surrogate in a workspace pin',
    { 'package.json': manifest('^7'), [core]: '{"devDependencies":{"typescript":"\\ud800"}}' },
    1,
    `${core} could not parse typescript pin`,
  )
  check(
    'accept a large integer outside a valid pin',
    { 'package.json': `{"devDependencies":{"typescript":"^7"},"other":1${'0'.repeat(4300)}}` },
    0,
    success,
  )
  check(
    'absolute Bun still rejects ^6 with no PATH tools',
    { 'package.json': manifest('^6.0.2') },
    1,
    exclusive,
    { path: emptyBin },
  )
  check('approve valid pins with no PATH tools and no local tsc', {}, 0, success, {
    path: emptyBin,
  })
  check(
    'Bun on relative PATH still rejects ^6 with a relative root override',
    { 'package.json': manifest('^6.0.2') },
    1,
    exclusive,
    { command: 'bun', path: 'relative-bin', relativeRoot: true },
  )
  check('resolve a relative root from the logical cwd', {}, 0, success, {
    shell: `
mkdir -p relative-parent/child
ln -s relative-parent/child relative-hop
export TS_MAJOR_ROOT="../\${TS_MAJOR_ROOT##*/}"
cd relative-hop
exec "$@"`,
  })
  check('collapse dot-dot in an absolute root before following symlinks', {}, 0, success, {
    shell: `
mkdir -p absolute-parent/child
ln -s absolute-parent/child absolute-hop
export TS_MAJOR_ROOT="$PWD/absolute-hop/../\${TS_MAJOR_ROOT##*/}"
exec "$@"`,
  })
  checkPhysicalRoots()
  check('reject a missing lexical component even when followed by dot-dot', {}, 1, 'cannot enter', {
    shell: `
export TS_MAJOR_ROOT="$TS_MAJOR_ROOT/missing/.."
exec "$@"`,
  })
  const dashCwd = join(scratch, 'dash-cwd')
  const oldpwd = join(scratch, 'dash-oldpwd')
  const home = join(scratch, 'dash-home')
  const dashOperands = ['-', '--', '-P']
  for (const [dir, pin] of [
    ...dashOperands.map((operand) => [join(dashCwd, operand), '^7.0.2'] as const),
    [oldpwd, '^6.0.2'] as const,
    [home, '^5.9.3'] as const,
  ]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'package.json'), manifest(pin))
    writeFileSync(join(dir, 'bun.lock'), lock7)
  }
  const runDash = (operand: string) =>
    run(process.execPath, cli, {
      cwd: dashCwd,
      env: {
        ...env,
        PWD: dashCwd,
        HOME: home,
        CDPATH: undefined,
        OLDPWD: oldpwd,
        TS_MAJOR_ROOT: operand,
      },
    })
  for (const operand of dashOperands) {
    suite.test(`refuse the bare ${operand} Bash cd operand`, () => {
      const result = runDash(operand)
      assert.equal(result.code, 1, result.stdout + result.stderr)
      assert.ok(
        result.stderr.includes(
          `ambiguous operand ${operand}; use ./${operand} or an absolute path`,
        ),
        result.stderr,
      )
      assert.doesNotMatch(result.stdout + result.stderr, /OK \(root exclusive|must match exclusive/)
    })
    suite.test(`scan the clean local directory using ./${operand}`, () => {
      const result = runDash(`./${operand}`)
      assert.equal(result.code, 0, result.stdout + result.stderr)
      assert.ok(result.stdout.includes(success), result.stdout)
    })
  }

  suite.test('refuse bare CDPATH redirection but accept explicit TypeScript roots', () => {
    const clean = join(dashCwd, 'target')
    const dirty = join(oldpwd, 'target')
    for (const [directory, pin] of [
      [clean, '^7.0.2'],
      [dirty, '^6.0.2'],
    ] as const) {
      mkdirSync(directory)
      writeFileSync(join(directory, 'package.json'), manifest(pin))
      writeFileSync(join(directory, 'bun.lock'), lock7)
    }
    const launch = (operand: string) =>
      run(process.execPath, cli, {
        cwd: dashCwd,
        env: { ...env, PWD: dashCwd, CDPATH: oldpwd, TS_MAJOR_ROOT: operand },
      })
    const result = launch('target')
    assert.equal(result.code, 1, result.stdout + result.stderr)
    assert.match(
      result.stderr,
      /ambiguous under CDPATH: target; use \.\/target or an absolute path/,
    )
    for (const operand of ['./target', clean]) {
      const explicit = launch(operand)
      assert.equal(explicit.code, 0, explicit.stdout + explicit.stderr)
      assert.ok(explicit.stdout.includes(success), explicit.stdout)
    }
  })

  check(
    'reject malformed root JSON instead of approving its lock',
    { 'package.json': '{"devDependencies":{"typescript":"^7"}' },
    1,
    'package.json could not parse typescript pin',
  )
  check(
    'fail closed reading a dangling workspace manifest symlink',
    {},
    1,
    `${feedback} could not parse typescript pin`,
    {
      prepare(tree) {
        const path = join(tree, feedback)
        mkdirSync(dirname(path), { recursive: true })
        symlinkSync('missing.json', path)
      },
    },
  )
  check(
    'fail closed reading a directory at a workspace manifest path',
    {},
    1,
    `${feedback} could not parse typescript pin`,
    { prepare: (tree) => mkdirSync(join(tree, feedback), { recursive: true }) },
  )
  check(
    'invalid UTF-8 cannot hide a workspace ^6 pin',
    {
      'package.json': manifest('^7'),
      [core]: Buffer.from('{"description":"\xff","devDependencies":{"typescript":"^6"}}', 'latin1'),
    },
    1,
    `${core} could not parse typescript pin`,
  )
  if (process.platform === 'linux') {
    check(
      'an undecodable App directory cannot hide a workspace ^6 pin',
      {},
      1,
      'apps/raw-\ufffd/package.json could not parse typescript pin',
      {
        prepare(tree) {
          const apps = join(tree, 'apps')
          mkdirSync(apps)
          const app = Buffer.concat([Buffer.from(`${apps}/raw-`), Buffer.from([0xff])])
          mkdirSync(app)
          writeFileSync(Buffer.concat([app, Buffer.from('/package.json')]), manifest('^6'))
        },
      },
    )
    check('use the canonical default root when TS_MAJOR_ROOT is unset', {}, 0, success, {
      shell: `${aliasRootSetup}
unset TS_MAJOR_ROOT
exec "$1" "$2" "$3" "$4" "$canonical"`,
    })
    check(
      'reject a default root mismatch instead of checking the symlink target tree',
      {},
      1,
      'default root differs from the script entry root',
      {
        shell: `${aliasRootSetup}
unset TS_MAJOR_ROOT
exec "$1" "$2" "$3" "$4" "$alias"`,
      },
    )
    check('honor an explicit root with a decodable script alias', {}, 0, success, {
      shell: `${aliasRootSetup}
exec "$1" "$2" "$3" "$4" "$alias"`,
    })
    check(
      'reject an undecodable TS_MAJOR_ROOT even with a valid U+FFFD twin',
      {},
      1,
      'non-UTF-8 path in TS_MAJOR_ROOT',
      {
        shell: `
ln -s "$TS_MAJOR_ROOT" "root-�"
ln -s "$TS_MAJOR_ROOT" "root-$(printf '\\377')"
export TS_MAJOR_ROOT="$PWD/root-$(printf '\\377')"
exec "$@"`,
      },
    )
    check(
      'reject an undecodable physical cwd even with an absolute root override',
      {},
      1,
      'non-UTF-8 path in .',
      {
        shell: `
raw="cwd-$(printf '\\377')"
mkdir "$raw"
cd "$raw"
exec "$@"`,
      },
    )
    check('accept a literal U+FFFD in the physical cwd and TS_MAJOR_ROOT', {}, 0, success, {
      shell: `
mkdir "cwd-�"
ln -s "$TS_MAJOR_ROOT" "root-�"
export TS_MAJOR_ROOT="$PWD/root-�"
cd "cwd-�"
exec "$@"`,
    })
    check(
      'reject a valid TS_MAJOR_ROOT symlink to an undecodable target',
      {},
      1,
      'non-UTF-8 path in ',
      {
        shell: `
raw="target-$(printf '\\377')"
mv "$TS_MAJOR_ROOT" "$raw"
ln -s "$raw" "$TS_MAJOR_ROOT"
exec "$@"`,
      },
    )
    check(
      'reject undecodable script argv even if Bun loads its literal U+FFFD twin',
      {},
      1,
      'non-UTF-8 path in script path',
      {
        shell: `
entry="$5"
raw="$TS_MAJOR_ROOT/entry-$(printf '\\377').ts"
ln -s "$(dirname "$entry")/lib" "$TS_MAJOR_ROOT/lib"
cp "$entry" "$raw"
cp "$entry" "$TS_MAJOR_ROOT/entry-�.ts"
exec "$1" "$2" "$3" "$4" "$raw"`,
      },
    )
  }

  check(
    'reject a bad optional pin even if other root sections match',
    {
      'package.json': JSON.stringify({
        dependencies: { typescript: '^7' },
        devDependencies: { typescript: '^7.0' },
        optionalDependencies: { typescript: '^6' },
      }),
    },
    1,
    '(got: ^6)',
  )
  check(
    'ignore peer-only, hidden, and nested workspace pins',
    {
      'package.json': '{"dependencies":{"typescript":"^7.0"}}',
      [core]: '{"peerDependencies":{"typescript":"^6"}}',
      'packages/.hidden/package.json': manifest('^6'),
      'packages/core/nested/package.json': manifest('^6'),
    },
    0,
    '0 leftover workspace pin(s) match',
  )
  check(
    'accept non-finite JSON numbers outside valid pins',
    { 'package.json': '{"dependencies":{"typescript":"^7"},"values":[NaN,Infinity,-Infinity]}' },
    0,
    success,
  )
  check(
    'reject a BOM before the root manifest',
    { 'package.json': `\ufeff${manifest('^7')}` },
    1,
    'package.json could not parse typescript pin',
  )
  check(
    'retain legacy newline and NUL handling in pin text',
    { 'package.json': manifest('^7\0\n^7.0') },
    0,
    success,
  )
  check(
    'match the lock resolution marker literally',
    { 'bun.lock': '    "typescript": [ "typescript@7.0.2"]\n' },
    1,
    'missing positive typescript@7',
  )
  check(
    'reject a residual even on a lock line without a package key or final newline',
    { 'bun.lock': `${lock7}typescript@5.9.3` },
    1,
    residual,
  )
  check(
    'a binary lock cannot hide a residual @5',
    { 'bun.lock': `${lock7}typescript@5.9.3\0` },
    1,
    residual,
  )
  check(
    'probe an executable local tsc and reject version 6',
    { [tsc]: '#!/bin/sh\nprintf "Version 6.0.2\\n"\n' },
    1,
    'local tsc is not 7.x (got: Version 6.0.2)',
    executableTsc,
  )
  check(
    'local tsc probe checks version output, not the exit status',
    { [tsc]: '#!/bin/sh\nprintf "Version 7.0.2\\n"\nexit 42\n' },
    0,
    success,
    executableTsc,
  )
  if (process.platform === 'linux') {
    check(
      'reject a raw PATH before an env shebang can run its literal U+FFFD twin',
      { [tsc]: '#!/usr/bin/env tsc-interpreter\n' },
      1,
      'non-UTF-8 path in PATH',
      { ...executableTsc, absent: 'executed-tsc', shell: compilerPath('raw') },
    )
    check('ignore a raw PATH when no local tsc is installed', {}, 0, success, {
      absent: 'executed-tsc',
      shell: compilerPath('raw'),
    })
    check(
      'accept a literal U+FFFD PATH entry for an env shebang',
      { [tsc]: '#!/usr/bin/env tsc-interpreter\n' },
      0,
      success,
      { ...executableTsc, shell: compilerPath('twin') },
    )
    check(
      'reject an executable local tsc with an undecodable physical target before executing it',
      { [tsc]: '#!/bin/sh\n: > executed-tsc\nprintf "Version 7.0.2\\n"\n' },
      1,
      'non-UTF-8 path in ./node_modules/.bin/tsc',
      {
        ...executableTsc,
        absent: 'executed-tsc',
        shell: `
raw="tsc-$(printf '\\377')"
mv "$TS_MAJOR_ROOT/${tsc}" "$TS_MAJOR_ROOT/$raw"
ln -s "../../$raw" "$TS_MAJOR_ROOT/${tsc}"
exec "$@"`,
      },
    )
    check(
      'execute an explicit local tsc with a literal U+FFFD target and no PATH tools at probe time',
      { [tsc]: '#!/bin/sh\nprintf "Version 7.0.2\\n"\n' },
      0,
      success,
      {
        ...executableTsc,
        shell: `
mv "$TS_MAJOR_ROOT/${tsc}" "$TS_MAJOR_ROOT/tsc-�"
ln -s "../../tsc-�" "$TS_MAJOR_ROOT/${tsc}"
export PATH="${emptyBin}"
exec "$@"`,
      },
    )
  }
  check(
    'retain legacy NUL handling in local tsc stdout',
    { [tsc]: '#!/bin/sh\nprintf "Vers\\000ion 7.0.2\\n"\n' },
    0,
    success,
    executableTsc,
  )
  check(
    'skip a nonexecutable local tsc',
    { [tsc]: '#!/bin/sh\nprintf "Version 6.0.2\\n"\n' },
    0,
    success,
  )
  check(
    'do not interpret a local tsc without a valid executable format as shell code',
    { [tsc]: 'printf "Version 7.0.2\\n"\n' },
    1,
    'local tsc is not 7.x (got: missing)',
    executableTsc,
  )
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
await suite.finish()
