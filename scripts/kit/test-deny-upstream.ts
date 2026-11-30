#!/usr/bin/env bun
import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

function write(tree: string, path: string, text: string) {
  const file = join(tree, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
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
  if (process.platform === 'linux') {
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
  suite.test('undecodable bytes in the actual Git root → deny', () => {
    // Have the shell enter the byte-valued path without passing it through a JS string.
    const result = run(
      'sh',
      [
        '-ec',
        `dir="$(printf 'product-\\377')"
mkdir "$dir"
cd "$dir"
git init -q
mkdir -p config/product
printf '{}\\n' >config/product/inheritance.json
exec "$@"`,
        'test-deny-upstream',
        process.execPath,
        ...bunFlags,
        script,
        'origin',
        'https://example.com/innocent.git',
      ],
      { cwd: tmp, env },
    )
    assert.equal(result.code, 1, result.stderr)
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, 'deny-upstream-push: blocked push: Git root is not valid UTF-8\n')
  })

  const standalone = join(tmp, 'standalone')
  const noGit = join(tmp, 'no-repository')
  const standaloneScript = join(standalone, 'scripts/kit/deny-upstream-push.ts')
  mkdirSync(dirname(standaloneScript), { recursive: true })
  mkdirSync(noGit)
  copyFileSync(script, standaloneScript)
  const standaloneLib = join(dirname(standaloneScript), 'lib')
  mkdirSync(standaloneLib, { recursive: true })
  copyFileSync(
    join(import.meta.dir, 'lib/physical-path.ts'),
    join(standaloneLib, 'physical-path.ts'),
  )
  write(standalone, marker, '{}\n')
  probe(
    'outside Git, use the checkout containing the script',
    1,
    upstream,
    noGit,
    undefined,
    standaloneScript,
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
