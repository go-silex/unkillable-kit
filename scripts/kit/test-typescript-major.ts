import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { hermeticGitEnv } from './lib/hermetic-git'
import { createSuite, run, tempDir } from './lib/self-test'

const kit = resolve(import.meta.dirname, '../..')
const cli = [
  '--no-env-file',
  `--config=${join(kit, 'config/kit/bunfig.gates.toml')}`,
  '--no-install',
  join(import.meta.dirname, 'check-typescript-major.ts'),
]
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
    const result = run(invocation.command ?? process.execPath, cli, {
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
  })
}

const executableTsc = { prepare: (tree: string) => chmodSync(join(tree, tsc), 0o700) }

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
  check(
    'Bun on relative PATH still rejects ^6 with a relative root override',
    { 'package.json': manifest('^6.0.2') },
    1,
    exclusive,
    { command: 'bun', path: 'relative-bin', relativeRoot: true },
  )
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
