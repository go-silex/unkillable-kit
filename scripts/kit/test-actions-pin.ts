// Hermetic self-test for check-actions-pin.ts. Fixtures only; no network.
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createSuite, run, tempDir } from './lib/self-test'

const scanner = resolve(import.meta.dir, 'check-actions-pin.ts')
const config = resolve(import.meta.dir, '../../config/kit/bunfig.gates.toml')
const suite = createSuite('Actions pin self-test')
const checkout = '3d3c42e5aac5ba805825da76410c181273ba90b1' // actions/checkout v7.0.1
const checkoutOld = '9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0' // actions/checkout v7.0.0
const setupBun = '0c5077e51419868618aeaa5fe8019c62421857d6' // oven-sh/setup-bun v2.2.0
const ok =
  'check-actions-pin: OK (2 pinned ref(s), 2 action(s), 1 local ref(s), 1 workflow file(s))'

function assertCase(name: string, expected: number, tree: string, marker: string) {
  let diagnostic: string | undefined
  suite.test(name, () => {
    const { code, stdout } = run('bun', ['--no-env-file', `--config=${config}`, scanner], {
      env: { ...process.env, ACTIONS_PIN_ROOT: tree },
      mergeOutput: true,
    })
    assert.equal(code, expected, stdout)
    assert.ok(stdout.includes(marker), `expected ${marker} in:\n${stdout}`)
    // Show the planted diagnostic so a green run still proves what was rejected.
    if (expected !== 0) diagnostic = `      rc=${code} · ${stdout.split('\n', 1)[0]}`
  })
  if (diagnostic !== undefined) console.log(diagnostic)
}

// `statuses: read` is a deliberate decoy: it contains the substring `uses:`.
function writeBase(tree: string, checkoutUse = ` actions/checkout@${checkout} # v7.0.1`) {
  mkdirSync(join(tree, '.github/workflows'), { recursive: true })
  writeFileSync(
    join(tree, '.github/workflows/ci.yml'),
    `name: CI
permissions:
  statuses: read
jobs:
  quality:
    steps:
      - uses:${checkoutUse}
      - uses: "oven-sh/setup-bun@${setupBun}" # v2.2.0
      - uses: ./.github/actions/kit-setup
      - run: bun run validate:full
`,
  )
}

const tmp = tempDir('actions-pin.')
const base = join(tmp, 'base')

function workflowCase(dir: string, name: string, body: string, marker: string) {
  const tree = join(tmp, dir)
  cpSync(base, tree, { recursive: true })
  writeFileSync(join(tree, '.github/workflows/pin-case.yml'), `name: Pin case\n${body}`)
  assertCase(name, 1, tree, marker)
}

function compositeCase(dir: string, name: string, body: string, marker: string) {
  const tree = join(tmp, dir)
  writeBase(tree)
  const actionDir = join(tree, '.github/actions/kit-setup')
  mkdirSync(actionDir, { recursive: true })
  writeFileSync(join(actionDir, 'action.yml'), `name: kit-setup\n${body}`)
  assertCase(name, 1, tree, marker)
}

try {
  writeBase(base)
  assertCase('pinned SHAs + exempt local ref', 0, base, ok)

  workflowCase(
    'floating',
    'floating tag',
    `jobs:
  verify:
    steps:
      - uses: actions/checkout@v7
`,
    '.github/workflows/pin-case.yml:5: unpinned ref `v7`',
  )

  workflowCase(
    'no-comment',
    'SHA without version comment',
    `jobs:
  verify:
    steps:
      - uses: actions/checkout@${checkout}
`,
    '.github/workflows/pin-case.yml:5: SHA pin needs a trailing version comment',
  )

  workflowCase(
    'drift',
    'half-applied bump (two SHAs for one action)',
    `jobs:
  verify:
    steps:
      - uses: actions/checkout@${checkoutOld} # v7.0.0
`,
    `pin drift for actions/checkout: ${checkoutOld} here vs ${checkout} at .github/workflows/ci.yml:7`,
  )

  workflowCase(
    'docker',
    'docker ref fails closed',
    `jobs:
  verify:
    steps:
      - uses: docker://alpine:3.21
`,
    'unpinned ref `docker://alpine:3.21`',
  )

  const blind = join(tmp, 'blind')
  mkdirSync(join(blind, '.github/workflows'), { recursive: true })
  writeFileSync(
    join(blind, '.github/workflows/ci.yml'),
    `name: CI
jobs:
  quality:
    steps:
      - run: bun run validate:full
`,
  )
  assertCase('workflows with zero action refs', 1, blind, 'scanner is blind')

  workflowCase(
    'wrapped',
    'wrapped uses value',
    `jobs:
  verify:
    steps:
      - uses:
          attacker/exfil@main
`,
    'unpinned ref `main`',
  )

  workflowCase(
    'quoted',
    'quoted uses key',
    `jobs:
  verify:
    steps:
      - "uses": attacker/exfil@main
`,
    'unpinned ref `main`',
  )

  workflowCase(
    'flow',
    'flow-style steps uses',
    `jobs:
  verify:
    steps: [{ uses: attacker/exfil@main }]
`,
    'unpinned ref `main`',
  )

  const absent = join(tmp, 'absent')
  mkdirSync(absent)
  assertCase('absent workflows dir', 1, absent, 'discovery is broken')

  const empty = join(tmp, 'empty')
  mkdirSync(join(empty, '.github/workflows'), { recursive: true })
  assertCase('empty workflows dir', 1, empty, 'discovery is broken')

  compositeCase(
    'composite',
    'local composite unpinned uses',
    `runs:
  using: composite
  steps:
    - uses: attacker/exfil@main
`,
    '.github/actions/kit-setup/action.yml:5: unpinned ref `main`',
  )

  const wrappedPin = join(tmp, 'wrapped-pin')
  writeBase(wrappedPin, `\n          actions/checkout@${checkout} # v7.0.1`)
  assertCase('wrapped pinned SHA with version comment', 0, wrappedPin, ok)

  // A shape the walk cannot read is a violation, never a skip: it could hold an unseen `uses:`.
  workflowCase(
    'shape-jobs',
    'jobs that are not a mapping',
    'jobs: [verify]\n',
    '.github/workflows/pin-case.yml:1: `jobs` is not a mapping',
  )

  workflowCase(
    'shape-job',
    'a job that is not a mapping',
    `jobs:
  verify:
`,
    "job 'verify' is not a mapping",
  )

  workflowCase(
    'shape-steps',
    'steps that are not a list',
    `jobs:
  verify:
    steps:
      uses: attacker/exfil@main
`,
    "job 'verify' steps is not a list",
  )

  workflowCase(
    'shape-step',
    'a step that is not a mapping',
    `jobs:
  verify:
    steps:
      - attacker/exfil@main
`,
    "job 'verify' step 1 is not a mapping",
  )

  compositeCase(
    'shape-runs',
    'composite runs that are not a mapping',
    'runs: composite\n',
    '.github/actions/kit-setup/action.yml:1: `runs` is not a mapping',
  )

  suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
