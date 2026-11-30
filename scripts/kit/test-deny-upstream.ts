#!/usr/bin/env bun
import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite, run, tempDir } from './lib/self-test'

const root = resolve(import.meta.dir, '../..')
const script = join(import.meta.dir, 'deny-upstream-push.ts')
const bunFlags = ['--no-env-file', `--config=${root}/config/kit/bunfig.gates.toml`, '--no-install']
const suite = createSuite('CP-DENY')
const tmp = tempDir('cp-deny-')
const kit = join(tmp, 'kit')
const product = join(tmp, 'product')
const chassis = 'private-chassis-fixture'
const marker = 'config/product/inheritance.json'
const kitPolicy = 'config/kit/deny-upstream-remotes.json'
const productPolicy = 'docs/product/deny-upstream.json'
const env = hermeticGitEnv()

function write(tree: string, path: string, contents: string | Buffer) {
  const file = join(tree, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, contents)
}

function probe(
  label: string,
  expected: 0 | 1,
  args: string[],
  cwd = product,
  substrings?: string,
  entry = script,
  extraEnv?: NodeJS.ProcessEnv,
) {
  suite.test(label, () => {
    const result = run(process.execPath, [...bunFlags, entry, ...args], {
      cwd,
      env: { ...env, DENY_UPSTREAM_URL_SUBSTRINGS: substrings, ...extraEnv },
    })
    assert.equal(result.code, expected, result.stderr)
    assert.equal(result.stdout, '')
    const [name, url] = args
    assert.equal(
      result.stderr,
      expected === 0
        ? ''
        : `deny-upstream-push: blocked push to denied parent/kit remote\n` +
            `  remote=${name || '?'} url=${url || '?'}\n` +
            '  Shared kit changes → land on a kit clone (push origin / contribute flow).\n' +
            '  Product repo → only: git push origin …\n' +
            '  Multi-hop: DENY_UPSTREAM_URL_SUBSTRINGS or docs/product/deny-upstream.json\n',
    )
  })
}

function blockedDiscovery(
  label: string,
  reason: string | RegExp,
  args: ReadonlyArray<string>,
  cwd: string,
  options: { entry?: string; shell?: string; extraEnv?: NodeJS.ProcessEnv } = {},
) {
  suite.test(label, () => {
    const cli = [...bunFlags, options.entry ?? script, ...args]
    const config = { cwd, env: { ...env, ...options.extraEnv } }
    const result = options.shell
      ? run(
          '/bin/sh',
          ['-ec', options.shell, 'test-deny-upstream', process.execPath, ...cli],
          config,
        )
      : run(process.execPath, cli, config)
    assert.equal(result.code, 1, result.stderr)
    assert.equal(result.stdout, '')
    if (typeof reason === 'string') {
      assert.equal(result.stderr, `deny-upstream-push: blocked push: ${reason}\n`)
    } else {
      assert.match(result.stderr, reason)
    }
  })
}

try {
  for (const tree of [kit, product]) {
    mkdirSync(tree)
    const result = run('git', ['init', '-q'], { cwd: tree, env })
    assert.equal(result.code, 0, result.stderr)
  }
  const upstream = ['upstream', 'https://example.com/innocent-parent.git']
  const bounce = ['bounce', `https://github.com/acme/${chassis}.git`]
  probe('1 Kit tree + name upstream → allow', 0, upstream, kit)
  write(
    product,
    marker,
    '{"version":1,"upstreamCommit":"deadbeefdeadbeefdeadbeefdeadbeefdeadbeef"}\n',
  )
  probe('2 Product + name upstream → deny', 1, upstream)
  probe('3 Product + env chassis → deny', 1, bounce, product, chassis)
  write(product, productPolicy, JSON.stringify({ urlSubstrings: [chassis] }))
  probe('4 Product + Product JSON chassis → deny', 1, bounce)
  rmSync(join(product, productPolicy))
  probe('5 Product + innocent remote → allow', 0, ['origin', `file://${product}`])

  const shipped = join(root, kitPolicy)
  assert.match(readFileSync(shipped, 'utf8'), /"Roxabi\/roxabi-boilerplate-cf"/)
  for (const tree of [kit, product]) {
    mkdirSync(join(tree, 'config/kit'), { recursive: true })
    copyFileSync(shipped, join(tree, kitPolicy))
  }
  const shippedRemote = 'git@github.com:Roxabi/roxabi-boilerplate-cf.git'
  probe('6 Kit tree + shipped remotes → allow', 0, ['roxabi', shippedRemote], kit)
  const identityRows = [
    ['7 shipped remotes + ssh .git', shippedRemote],
    ['8 shipped remotes + HTTPS .git', 'https://github.com/Roxabi/roxabi-boilerplate-cf.git'],
    ['9 shipped remotes + HTTPS no suffix', 'https://github.com/Roxabi/roxabi-boilerplate-cf'],
    [
      '10 shipped remotes + mixed-case remote identity',
      'https://github.com/Roxabi/Roxabi-Boilerplate-CF',
    ],
    ['11 shipped remotes + scp non-git user', 'mick@github.com:Roxabi/roxabi-boilerplate-cf'],
    ['12 shipped remotes + scp host-only', 'github.com:Roxabi/roxabi-boilerplate-cf'],
    [
      'SSH scheme with credentials, port, whitespace, query and fragment',
      ' \tssh://mick@github.com:22/Roxabi/roxabi-boilerplate-cf.git/?q=1#frag ',
    ],
    [
      'only the first two path components identify the remote',
      'https://github.com/Roxabi/roxabi-boilerplate-cf/more/path',
    ],
    ['scheme-less owner/repo input', 'Roxabi/roxabi-boilerplate-cf'],
  ] as const
  for (const [label, remote] of identityRows) probe(`${label} → deny`, 1, ['roxabi', remote])
  probe('trailing LF on the owner component is stripped', 1, [
    'origin',
    'https://github.com/Roxabi\n\n/roxabi-boilerplate-cf.git',
  ])
  probe('trailing LF on the repo component is stripped', 1, [
    'origin',
    'https://github.com/Roxabi/roxabi-boilerplate-cf\n\n/more',
  ])
  probe('13 shipped remotes + sibling origin → allow', 0, [
    'origin',
    'git@github.com:Roxabi/roxabi-boilerplate-cf-circle.git',
  ])

  write(
    product,
    productPolicy,
    JSON.stringify({ urlSubstrings: [false, 123, `  ${chassis}  `, ''] }),
  )
  probe(
    'kit entries still apply when env and Product entries exist',
    1,
    ['origin', shippedRemote],
    product,
    'other',
  )
  probe('Product entries still apply with env entries', 1, bounce, product, 'other')
  probe(
    'env entries still apply with both JSON sources',
    1,
    ['origin', 'https://example.com/other.git'],
    product,
    ', \tother ,,',
  )
  probe('a raw URL substring is case-sensitive', 0, [
    'origin',
    `https://github.com/acme/${chassis.toUpperCase()}.git`,
  ])
  probe('non-string JSON entries are not coerced', 0, [
    'origin',
    'https://example.com/false123.git',
  ])
  probe(
    'a backslash does not escape an env comma separator',
    1,
    ['origin', 'file:///fixture/needle'],
    product,
    'raw\\,needle',
  )
  probe(
    'an unescaped newline ends the env list',
    0,
    ['origin', 'file:///fixture/second'],
    product,
    'first\nsecond',
  )
  probe(
    'a backslash before newline is literal and does not continue the env list',
    0,
    ['origin', 'file:///fixture/firstsecond'],
    product,
    'first\\\nsecond',
  )
  probe(
    'Unicode whitespace in an env entry can match even under LC_ALL=C',
    1,
    ['origin', 'https://github.com/acme/parent.git'],
    product,
    '\u2003Acme/Parent\u2003',
    script,
    { LC_ALL: 'C' },
  )
  write(product, productPolicy, JSON.stringify({ urlSubstrings: ['Acme/Parent\u2003Repo'] }))
  probe(
    'C owner/repo interpretation can match even under LC_ALL=C.UTF-8',
    1,
    ['origin', 'https://github.com/acme/parent\u2003repo.git'],
    product,
    undefined,
    script,
    { LC_ALL: 'C.UTF-8' },
  )
  probe(
    'Unicode raw substring interpretation can match even under LC_ALL=C',
    1,
    ['origin', 'https://github.com/elsewhere/child/Acme/Parent\u2003Repo'],
    product,
    undefined,
    script,
    { LC_ALL: 'C' },
  )
  write(product, productPolicy, JSON.stringify({ urlSubstrings: ['prefix\nline-needle\nsuffix'] }))
  probe('multiline JSON strings provide separate entries', 1, [
    'origin',
    'file:///fixture/line-needle',
  ])
  write(product, productPolicy, '{broken')
  probe('malformed JSON is ignored without output', 0, bounce)
  probe('a malformed Product policy does not suppress a kit match', 1, ['origin', shippedRemote])
  probe('a malformed Product policy does not suppress the name guard', 1, ['upstream'])
  probe('missing CLI arguments are treated as empty', 0, [])
  const nested = join(product, 'config/product')
  probe('Git root, not working directory, supplies the Product marker', 1, upstream, nested)
  const newlineRoot = join(tmp, 'newline-root\n')
  mkdirSync(newlineRoot)
  mkdirSync(newlineRoot.slice(0, -1))
  const initNewline = run('git', ['init', '-q'], { cwd: newlineRoot, env })
  assert.equal(initNewline.code, 0, initNewline.stderr)
  write(newlineRoot, marker, '{}\n')
  probe(
    'strip only Git’s record terminator, not a trailing LF in the root path',
    1,
    upstream,
    newlineRoot,
  )
  if (process.platform === 'linux') {
    const shared = join(product, 'scripts/kit/deny-upstream-push.ts')
    mkdirSync(dirname(shared), { recursive: true })
    symlinkSync(script, shared)
    const gitPath = run('/bin/sh', ['-ec', 'command -v git'], { env }).stdout.trim()
    assert.match(gitPath, /^\//)
    const rawGitPath = `
raw="git-$(printf '\\377')"
mkdir "$raw"
ln -s "$GIT_FIXTURE_BIN" "$raw/git"
export PATH="$PWD/$raw"
exec "$@"`
    blockedDiscovery(
      'Product reached through a shared Kit gate cannot allow when Git is only on raw-byte PATH',
      /deny-upstream-push: blocked push: .*non-UTF-8 PATH/,
      upstream,
      product,
      { entry: shared, shell: rawGitPath, extraEnv: { GIT_FIXTURE_BIN: gitPath } },
    )
    suite.test('raw PATH misses cannot be inherited by a selected Git shim', () => {
      const shimDir = join(tmp, 'git-shim')
      const spawned = join(tmp, 'git-spawned')
      write(shimDir, 'git', '#!/bin/sh\n: > "$GIT_SPAWN_MARK"\nexec "$REAL_GIT" "$@"\n')
      chmodSync(join(shimDir, 'git'), 0o755)
      const result = run(
        '/bin/sh',
        [
          '-ec',
          `export PATH="$PWD/no-git-$(printf '\\377'):$PATH"; exec "$@"`,
          'fixture',
          process.execPath,
          ...bunFlags,
          shared,
          ...bounce,
        ],
        {
          cwd: product,
          env: { ...env, PATH: shimDir, GIT_SPAWN_MARK: spawned, REAL_GIT: gitPath },
        },
      )
      assert.equal(result.code, 1, result.stdout + result.stderr)
      assert.equal(result.stdout, '')
      assert.equal(result.stderr, 'deny-upstream-push: blocked push: non-UTF-8 path in PATH\n')
      assert.ok(!existsSync(spawned), 'Git ran before the hook rejected inherited PATH')
    })
    const unicodeGitDir = join(product, 'git-�')
    mkdirSync(unicodeGitDir)
    symlinkSync(gitPath, join(unicodeGitDir, 'git'))
    probe(
      'literal U+FFFD in relative PATH and GIT_* preserves discovery',
      1,
      upstream,
      product,
      undefined,
      shared,
      {
        PATH: 'git-�',
        GIT_CONFIG_COUNT: '3',
        GIT_CONFIG_KEY_2: 'fixture.test',
        GIT_CONFIG_VALUE_2: '�',
      },
    )
    blockedDiscovery(
      'reject malformed inherited GIT_* even when the cwd is a valid Kit',
      'non-UTF-8 path in GIT_TRACE',
      upstream,
      kit,
      { shell: `export GIT_TRACE="$(printf '\\377')"\nexec "$@"` },
    )
    blockedDiscovery(
      'reject undecodable Git root bytes discovered from a decodable cwd',
      'Git root is not valid UTF-8',
      upstream,
      product,
      {
        shell: `
raw="worktree-$(printf '\\377')"
mkdir "$raw"
ln -s "$raw" worktree-link
export GIT_DIR=.git GIT_WORK_TREE="$PWD/worktree-link"
exec "$@"`,
      },
    )
    const malformedEnv = `export DENY_UPSTREAM_URL_SUBSTRINGS="$(printf '\\377')"`
    const policyBypass = [
      [
        'Kit ignores an undecodable deny policy for an unrelated remote',
        `${malformedEnv}
exec "$@" origin 'https://example.com/innocent.git'`,
        kit,
        0,
        '',
      ],
      [
        'Kit ignores undecodable remote arguments',
        `exec "$@" "origin$(printf '\\377')" "https://example.com/$(printf '\\377').git"`,
        kit,
        0,
        '',
      ],
      [
        'Product upstream name guard does not read an undecodable deny policy',
        `${malformedEnv}
exec "$@" upstream 'https://example.com/innocent-parent.git'`,
        product,
        1,
        'deny-upstream-push: blocked push to denied parent/kit remote\n' +
          '  remote=upstream url=https://example.com/innocent-parent.git\n' +
          '  Shared kit changes → land on a kit clone (push origin / contribute flow).\n' +
          '  Product repo → only: git push origin …\n' +
          '  Multi-hop: DENY_UPSTREAM_URL_SUBSTRINGS or docs/product/deny-upstream.json\n',
      ],
    ] as const
    for (const [label, shell, cwd, code, stderr] of policyBypass) {
      suite.test(label, () => {
        const result = run(
          'sh',
          ['-ec', shell, 'test-deny-upstream', process.execPath, ...bunFlags, script],
          { cwd, env },
        )
        assert.equal(result.code, code, result.stderr)
        assert.equal(result.stdout, '')
        assert.equal(result.stderr, stderr)
      })
    }
    write(product, productPolicy, JSON.stringify({ urlSubstrings: ['\uFFFD'] }))
    const invalidInputs = [
      [
        'undecodable env prefix for a valid URL character → deny',
        `export DENY_UPSTREAM_URL_SUBSTRINGS="$(printf '\\303')"
exec "$@" origin 'https://example.com/é.git'`,
        'DENY_UPSTREAM_URL_SUBSTRINGS',
      ],
      [
        'undecodable URL does not alias a literal U+FFFD JSON rule',
        `exec "$@" origin "https://example.com/$(printf '\\377').git"`,
        'remote URL',
      ],
      [
        'undecodable remote name → deny',
        `exec "$@" "origin$(printf '\\377')" 'https://example.com/innocent.git' ignored`,
        'remote name',
      ],
    ] as const
    for (const [label, shell, input] of invalidInputs) {
      suite.test(label, () => {
        const result = run(
          'sh',
          ['-ec', shell, 'test-deny-upstream', process.execPath, ...bunFlags, script],
          { cwd: product, env },
        )
        assert.equal(
          result.stderr,
          `deny-upstream-push: blocked push: ${input} is not valid UTF-8\n`,
        )
        assert.equal(result.code, 1)
        assert.equal(result.stdout, '')
      })
    }
    probe(
      'literal U+FFFD in the name, URL and env retains normal JSON matching',
      1,
      ['origin\uFFFD', 'https://example.com/\uFFFD.git'],
      product,
      'unrelated\uFFFD',
    )
    write(product, productPolicy, JSON.stringify({ urlSubstrings: [] }))
    probe(
      'literal U+FFFD in the name, URL and env can be allowed',
      0,
      ['origin\uFFFD', 'https://example.com/\uFFFD.git'],
      product,
      'unrelated\uFFFD',
    )
  }
  if (process.platform === 'linux') {
    blockedDiscovery(
      'undecodable bytes in the actual cwd → deny',
      'non-UTF-8 path in .',
      ['origin', 'https://example.com/innocent.git'],
      product,
      {
        shell: `
raw="nested-$(printf '\\377')"
mkdir "$raw"
cd "$raw"
exec "$@"`,
      },
    )
  }
  for (const field of [kitPolicy, productPolicy]) {
    write(product, field, Buffer.from('{"urlSubstrings":["caf\xc3"]}', 'latin1'))
    blockedDiscovery(
      `undecodable deny policy in ${field} cannot approve an unrelated push`,
      `${field} is not valid UTF-8`,
      ['origin', 'https://example.com/café.git'],
      product,
    )
    rmSync(join(product, field))
  }

  const standalone = join(tmp, 'standalone')
  const noGit = join(tmp, 'no-repository')
  const standaloneScript = join(standalone, 'scripts/kit/deny-upstream-push.ts')
  mkdirSync(dirname(standaloneScript), { recursive: true })
  mkdirSync(noGit)
  const fakeBin = join(tmp, 'invalid-git')
  mkdirSync(fakeBin)
  write(fakeBin, 'git', '#!/bin/sh\nprintf "%s\\n" "$FAKE_GIT_ROOT"\nexit 42\n')
  chmodSync(join(fakeBin, 'git'), 0o700)
  blockedDiscovery(
    'Git discovery failure cannot approve a printed markerless root',
    'could not discover Git root',
    upstream,
    product,
    { extraEnv: { PATH: fakeBin, FAKE_GIT_ROOT: kit } },
  )
  const noTools = join(tmp, 'empty-bin')
  mkdirSync(noTools)
  blockedDiscovery(
    'missing Git cannot establish a markerless Kit',
    'could not find git on PATH',
    upstream,
    kit,
    { extraEnv: { PATH: noTools } },
  )
  copyFileSync(script, standaloneScript)
  const standaloneLib = join(dirname(standaloneScript), 'lib')
  mkdirSync(standaloneLib, { recursive: true })
  copyFileSync(
    join(import.meta.dir, 'lib/physical-path.ts'),
    join(standaloneLib, 'physical-path.ts'),
  )
  write(standalone, marker, '{}\n')
  blockedDiscovery(
    'outside Git, block instead of falling back to the script checkout',
    'could not discover Git root',
    upstream,
    noGit,
    { entry: standaloneScript },
  )
  rmSync(join(standalone, marker))
  blockedDiscovery(
    'outside Git, a markerless script checkout is not proof of a Kit',
    'could not discover Git root',
    upstream,
    noGit,
    { entry: standaloneScript },
  )
  if (process.platform === 'linux') {
    const entryDir = dirname(standaloneScript)
    const rawEntry = Buffer.from('entry-\xff.ts', 'latin1')
    copyFileSync(script, Buffer.concat([Buffer.from(`${entryDir}/`), rawEntry]))
    copyFileSync(script, join(entryDir, 'entry-�.ts'))
    const alias = join(entryDir, 'entry-link.ts')
    symlinkSync(rawEntry, alias)
    probe(
      'literal U+FFFD in a script path still allows a valid markerless Kit',
      0,
      upstream,
      kit,
      undefined,
      join(entryDir, 'entry-�.ts'),
    )
    blockedDiscovery(
      'a decodable script alias cannot hide an undecodable physical entry',
      `non-UTF-8 path in ${alias}`,
      upstream,
      kit,
      { entry: alias },
    )
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
