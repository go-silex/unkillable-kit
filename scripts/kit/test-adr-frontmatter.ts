import assert from 'node:assert/strict'
import { copyFileSync, cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createSuite, run, tempDir } from './lib/self-test'

const kitRoot = resolve(import.meta.dirname, '../..')
const tmp = tempDir('adr-frontmatter.')
const suite = createSuite('ADR frontmatter mutations')
const source = join(kitRoot, 'docs/kit/architecture')
const architecture = join(tmp, 'docs/kit/architecture')
const adrs = join(architecture, 'adr')
const index = join(architecture, 'index.md')
const gate = join(kitRoot, 'scripts/kit/check-adr-frontmatter.ts')
const adr = join(adrs, '0001-primary-axis-packages-compose-apps.md')
const second = join(adrs, '0002-session-hmac-interim-vs-better-auth.md')
const proposed = join(adrs, '9998-proposed-fixture.md')

function check(args: string[] = []) {
  return run(
    'bun',
    [
      '--no-env-file',
      `--config=${join(kitRoot, 'config/kit/bunfig.gates.toml')}`,
      '--no-install',
      gate,
      ...args,
    ],
    { env: { ...process.env, ADR_FRONTMATTER_ROOT: tmp }, mergeOutput: true },
  )
}

function succeeds(args: string[] = []) {
  const result = check(args)
  assert.equal(result.code, 0, result.stdout)
}

function mutation(
  name: string,
  path: string,
  pattern: RegExp,
  replacement: string,
  args: string[] = [],
) {
  suite.test(name, () => {
    const original = readFileSync(path, 'utf8')
    try {
      writeFileSync(path, original.replace(pattern, replacement))
      const result = check(args)
      assert.notEqual(result.code, 0, result.stdout)
    } finally {
      writeFileSync(path, original)
    }
  })
}

try {
  cpSync(join(source, 'adr'), adrs, { recursive: true })
  copyFileSync(join(source, 'index.md'), index)
  suite.test('valid ADR index', () => succeeds())
  mutation('status', adr, /^status: accepted/m, 'status: invalid')
  mutation('normative-nonaccepted', adr, /^status: accepted/m, 'status: proposed', ['--write'])
  mutation('misleading-summary', adr, /^summary:.*$/m, "summary: 'Decision (rejected)'", [
    '--write',
  ])
  mutation('missing-field', adr, /^normative:.*\n/m, '')
  mutation('missing-summary', adr, /^summary:.*\n/m, '')
  mutation('empty-summary', adr, /^summary:.*$/m, "summary: ''")
  mutation('stale-index', index, /Platform packages compose deployable apps/g, 'stale')
  mutation('missing-row', index, /^.*\| \[ADR-0001\].*\n/m, '')
  mutation('unknown-number', index, /ADR-0001/g, 'ADR-9999')
  mutation(
    'ghost-row',
    index,
    /^.*ADR-0001.* \|$/m,
    '$&\n| [ADR-9999](./adr/9999-ghost.md) | Ghost |',
  )
  suite.test('escaped pipe summary renders intact', () => {
    try {
      writeFileSync(
        adr,
        readFileSync(adr, 'utf8').replace(/^summary:.*$/m, "summary: 'two \\| three'"),
      )
      succeeds(['--write'])
      assert.ok(Bun.markdown.html(readFileSync(index, 'utf8')).includes('<td>two \\| three</td>'))
      succeeds()
    } finally {
      copyFileSync(join(source, 'adr', basename(adr)), adr)
      copyFileSync(join(source, 'index.md'), index)
    }
  })
  suite.test('duplicate-number', () => {
    const duplicate = join(adrs, '0001-duplicate.md')
    copyFileSync(adr, duplicate)
    try {
      const result = check()
      assert.notEqual(result.code, 0, result.stdout)
    } finally {
      rmSync(duplicate)
    }
  })
  mutation(
    'broken-supersession',
    adr,
    /^summary:/m,
    'supersedes: [docs/kit/architecture/adr/9999-missing.md]\nsummary:',
  )
  mutation('second-axial', second, /^axial: false/m, 'axial: true')
  writeFileSync(
    proposed,
    `---
title: 'ADR-9998 — Proposed fixture'
status: proposed
normative: false
axial: false
summary: 'Proposed fixture'
---
`,
  )
  suite.test('proposed ADR is labelled in the index', () => {
    succeeds(['--write'])
    assert.ok(readFileSync(index, 'utf8').includes('Proposed fixture (proposed)'))
    succeeds()
  })
  const rejected = readFileSync(proposed, 'utf8').replace(/^status: proposed/m, 'status: rejected')
  mutation('changed-status', proposed, /^status: proposed/m, 'status: rejected')
  writeFileSync(proposed, rejected)
  suite.test('rejected ADR is labelled in the index', () => {
    succeeds(['--write'])
    assert.ok(readFileSync(index, 'utf8').includes('Proposed fixture (rejected)'))
    succeeds()
  })
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
await suite.finish()
