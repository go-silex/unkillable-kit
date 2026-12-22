import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveBase } from './base'
import type { Git } from './git-base'
import { lockPolicy } from './policy'
import { registryRows } from './selection'

export function fixtureGit(root: string) {
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(GIT_|GITHUB_)/.test(key)),
  )
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'lock-provenance@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'lock-provenance@example.invalid',
  })
  const invoke = (args: string[]) =>
    spawnSync('git', ['-C', root, ...args], { env, encoding: 'utf8' })
  const git = (...args: string[]) => {
    const result = invoke(args)
    assert.equal(result.status, 0, result.stderr)
    return result.stdout.trim()
  }
  const reader: Git = (requestedRoot, args) => {
    assert.equal(requestedRoot, root)
    assert.ok(['cat-file', 'ls-tree', 'merge-base', 'rev-list', 'rev-parse'].includes(args[0]!))
    const result = invoke(args)
    if (result.status === 0) return result.stdout
  }
  return { git, reader }
}

export function testRegistryBases(scratch: string) {
  const root = join(scratch, 'git-base')
  mkdirSync(root)
  const { git, reader } = fixtureGit(root)
  git('init', '-q')
  const empty = git('commit-tree', git('write-tree'), '-m', 'without lock')
  const packages = { tslib: ['tslib@2.8.1', '', {}, 'hash'] }
  writeFileSync(join(root, 'bun.lock'), JSON.stringify({ lockfileVersion: 2, packages }))
  const npmrc = '@sample:registry=https://base.example.invalid/npm/\n'
  writeFileSync(join(root, '.npmrc'), npmrc)
  mkdirSync(join(root, 'config/kit'), { recursive: true })
  writeFileSync(
    join(root, 'config/kit/lock-policy.json'),
    JSON.stringify({
      sources: [],
      scopes: { '@sample': 'https://base.example.invalid/npm/' },
      trustedDependencies: [],
    }),
  )
  git('add', 'bun.lock', '.npmrc', 'config/kit/lock-policy.json')
  const tree = git('write-tree')
  const baseline = git('commit-tree', tree, '-p', empty, '-m', 'base with lock')
  const branch = git('commit-tree', tree, '-p', empty, '-m', 'other parent')
  const merge = git('commit-tree', tree, '-p', baseline, '-p', branch, '-m', 'merge result')
  writeFileSync(join(root, 'bun.lock'), '{ bad lock')
  git('add', 'bun.lock')
  const malformed = git('commit-tree', git('write-tree'), '-m', 'malformed lock')
  git('update-ref', 'HEAD', merge)
  writeFileSync(join(root, '.npmrc'), '@sample:registry=https://head.example.invalid/npm/\n')

  const pr = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: merge }
  const base = (env: NodeJS.ProcessEnv = {}) => resolveBase(root, false, env, reader)
  const assertBase = ({ policy, ...result }: ReturnType<typeof resolveBase>) => {
    assert.deepEqual(result, {
      label: baseline,
      packages,
      npmrc,
      age: { seconds: 0, excludes: new Set() },
    })
    assert.deepEqual(
      [...(policy?.scopes.get('@sample') ?? [])],
      ['https://base.example.invalid/npm/'],
    )
  }
  assertBase(base(pr))
  assert.match(base({ ...pr, GITHUB_SHA: baseline }).label, /none .*not the two-parent merge/)
  git('update-ref', 'HEAD', baseline)
  assert.match(base({ ...pr, GITHUB_SHA: baseline }).label, /none .*not the two-parent merge/)
  git('update-ref', 'HEAD', merge)

  const event = join(root, 'event.json')
  const push = { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: event }
  for (const before of ['0'.repeat(40), undefined, '1'.repeat(40)]) {
    writeFileSync(event, JSON.stringify({ before }))
    assert.match(base(push).label, /none .*push before/)
  }
  for (const [before, reason] of [
    [empty, /none .*no bun.lock/],
    [malformed, /none .*cannot parse bun.lock/],
  ] as const) {
    writeFileSync(event, JSON.stringify({ before }))
    assert.match(base(push).label, reason)
  }
  writeFileSync(event, JSON.stringify({ before: baseline }))
  assertBase(base(push))
  assert.match(
    base({ ...push, GITHUB_EVENT_NAME: 'workflow_dispatch' }).label,
    /none .*GitHub event/,
  )
  assert.match(base().label, /none .*git remote set-head origin --auto/)
  const advanced = git('commit-tree', tree, '-p', baseline, '-m', 'remote advanced')
  git('update-ref', 'refs/remotes/origin/main', advanced)
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  assertBase(base())
  git('read-tree', tree)
  unlinkSync(join(root, '.npmrc'))
  // The blob is itself valid no-op npmrc text; only checking its mode distinguishes it.
  symlinkSync('# settings', join(root, '.npmrc'))
  git('add', '.npmrc')
  const linked = git('commit-tree', git('write-tree'), '-p', baseline, '-m', 'linked npmrc')
  writeFileSync(event, JSON.stringify({ before: linked }))
  const npm = { registry: () => ({ url: 'https://registry.npmjs.org/' }) }
  assert.deepEqual(
    registryRows(packages, base(push), lockPolicy(root), npm).changed.map((row) => row.key),
    ['tslib'],
  )
  git('read-tree', tree)
  const product = 'config/product/lock-policy.json'
  mkdirSync(join(root, 'config/product'))
  writeFileSync(join(root, product), '{"sources":[],"scopes":{},"trustedDependencies":[]}')
  git('add', product)
  const productBase = git('commit-tree', git('write-tree'), '-p', baseline, '-m', 'product policy')
  writeFileSync(event, JSON.stringify({ before: productBase }))
  const unreadablePolicy: Git = (repo, args) =>
    args[0] === 'cat-file' && args[2] === `${productBase}:${product}`
      ? undefined
      : reader(repo, args)
  const checkBase = (resolved: ReturnType<typeof resolveBase>) =>
    registryRows(packages, resolved, lockPolicy(root), npm)
  assert.deepEqual(checkBase(base(push)).changed, [])
  const unknown = checkBase(resolveBase(root, false, push, unreadablePolicy))
  assert.deepEqual(
    unknown.changed.map((row) => row.key),
    ['tslib'],
  )
  assert.deepEqual([...unknown.knownIds], ['tslib@2.8.1'])
  writeFileSync(
    join(root, product),
    '{"sources":[],"scopes":{},"trustedDependencies":[],"minimumReleaseAgeExcludes":["tslib@2.8.1"]}',
  )
  git('add', product)
  const unenrolled = git('commit-tree', git('write-tree'), '-m', 'unenrolled Kit exemption')
  writeFileSync(event, JSON.stringify({ before: unenrolled }))
  assert.equal(base(push).age, undefined)
  const enrollment = 'config/product/inheritance.json'
  writeFileSync(join(root, enrollment), '{}')
  git('add', enrollment)
  const enrolled = git('commit-tree', git('write-tree'), '-m', 'enrolled Product exemption')
  writeFileSync(event, JSON.stringify({ before: enrolled }))
  assert.deepEqual(base(push).age, { seconds: 0, excludes: new Set(['tslib@2.8.1']) })
  assert.deepEqual(
    resolveBase(root, true, pr, () => assert.fail('git called for --all')),
    {
      label: 'none (--all)',
    },
  )
}
