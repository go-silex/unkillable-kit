// Hermetic self-test for check-actions-pin.ts. Fixtures only; no network.
import assert from 'node:assert/strict'
import { cpSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pinRepeats } from './lib/action-pin-cases'
import { createSuite, run, tempDir } from './lib/self-test'

const scanner = resolve(import.meta.dir, 'check-actions-pin.ts')
const config = resolve(import.meta.dir, '../../config/kit/bunfig.gates.toml')
const suite = createSuite('Actions pin self-test')
const checkout = '3d3c42e5aac5ba805825da76410c181273ba90b1' // actions/checkout v7.0.1
const checkoutOld = '9c091bb21b7c1c1d1991bb908d89e4e9dddfe3e0' // actions/checkout v7.0.0
const setupBun = '0c5077e51419868618aeaa5fe8019c62421857d6' // oven-sh/setup-bun v2.2.0
const mintAction = 'f418cff399f7aef4c2f0ad47e25ca7a6abbdd6fc' // actions/create-github-app-token v3.4.0
const ok =
  'check-actions-pin: OK (2 pinned ref(s), 2 action(s), 1 local ref(s), 1 workflow file(s), 0 uncached Bun setup(s) in writer jobs)'
const bunStep = `      - uses: oven-sh/setup-bun@${setupBun} # v2.2.0\n`
const mintStep = `      - uses: actions/create-github-app-token@${mintAction} # v3.4.0\n`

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
  mkdirSync(join(tree, '.github/actions/kit-setup'), { recursive: true })
  writeFileSync(
    join(tree, '.github/actions/kit-setup/action.yml'),
    `name: kit-setup
runs:
  using: composite
  steps:
    - run: echo setup
      shell: bash
`,
  )
}

const tmp = tempDir('actions-pin.')
const base = join(tmp, 'base')

function workflowCase(
  dir: string,
  name: string,
  body: string,
  marker: string,
  { file = 'pin-case.yml', expected = 1 } = {},
) {
  const tree = join(tmp, dir)
  cpSync(base, tree, { recursive: true })
  const path = join(tree, '.github/workflows', file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `name: Pin case\n${body}`)
  assertCase(name, expected, tree, marker)
}

function compositeCase(dir: string, name: string, body: string, marker: string) {
  const tree = join(tmp, dir)
  writeBase(tree)
  writeFileSync(join(tree, '.github/actions/kit-setup/action.yml'), `name: kit-setup\n${body}`)
  assertCase(name, 1, tree, marker)
}

try {
  writeBase(base)
  assertCase('pinned SHAs + exempt local ref', 0, base, ok)

  const triggerJob = `jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`
  const triggerRejection =
    '`pull_request_target` is not allowed as a workflow trigger. A future exception requires an accepted ADR and an explicit checker change.'
  for (const [shape, on] of [
    ['scalar', 'on: pull_request_target'],
    ['quoted-scalar', '"on": "pull_request_target"'],
    ['block-list', "on:\n  - push\n  - 'pull_request_target'"],
    ['flow-list', 'on: [push, "pull_request_target"]'],
    ['block-map', 'on:\n  push:\n  pull_request_target:\n    types: [opened]'],
    ['flow-map', "'on': {push: null, 'pull_request_target': null} # accepted ADR exception"],
  ]) {
    const file = shape === 'flow-map' ? `nested/trigger-${shape}.yaml` : `trigger-${shape}.yml`
    workflowCase(
      `trigger-${shape}`,
      `workflow trigger denied (${shape})`,
      `${on}\n${triggerJob}`,
      `.github/workflows/${file}:1: ${triggerRejection}`,
      { file },
    )
  }

  workflowCase(
    'trigger-decoys',
    'mentions outside the event names are allowed',
    `# on: pull_request_target
on:
  pull_request: # pull_request_target
    branches: [pull_request_target]
env:
  EVENT_LABEL: 'pull_request_target'
jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - run: |
          echo 'on: pull_request_target'
`,
    'check-actions-pin: OK',
    { expected: 0 },
  )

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
  for (const [dir, title, body, marker, expected] of pinRepeats(checkout)) {
    workflowCase(dir, title, body, marker, { expected })
  }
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

  // A job that holds write authority installs a fresh Bun; the base `quality` job is read-only and keeps the cache.
  const fresh = '`oven-sh/setup-bun` needs `no-cache: true`'
  workflowCase(
    'bun-mint',
    'Product workflow job that mints an App token, with read-only permissions',
    `permissions:
  contents: read
jobs:
  prepare:
    permissions:
      contents: read
    steps:
${bunStep}${mintStep}`,
    `.github/workflows/product-release.yml:9: job 'prepare' mints a CI App token: ${fresh}`,
    { file: 'product-release.yml' },
  )

  workflowCase(
    'bun-job-write',
    'job-level write permission; the second setup lacks no-cache',
    `permissions: read-all
jobs:
  publish:
    permissions:
      contents: write
    steps:
${bunStep}        with:
          no-cache: true
${bunStep}`,
    `.github/workflows/pin-case.yml:11: job 'publish' has \`permissions\` that are not read-only: ${fresh}`,
  )

  workflowCase(
    'bun-write-all',
    'workflow-level write-all',
    `permissions: write-all
jobs:
  verify:
    steps:
${bunStep}`,
    `.github/workflows/pin-case.yml:6: job 'verify' has \`permissions\` that are not read-only: ${fresh}`,
  )

  workflowCase(
    'bun-undeclared',
    'no permissions declaration at either level',
    `jobs:
  verify:
    steps:
${bunStep}        with:
          bun-version-file: package.json
`,
    `.github/workflows/pin-case.yml:5: job 'verify' declares no \`permissions\` (the repository default applies): ${fresh}`,
  )

  workflowCase(
    'bun-unreadable',
    'unreadable job-level permissions override workflow-level read-all',
    `permissions: read-all
jobs:
  verify:
    permissions: contents
    steps:
${bunStep}`,
    `.github/workflows/pin-case.yml:7: job 'verify' has \`permissions\` that are not read-only: ${fresh}`,
  )

  // A local action the runner may load from elsewhere is opaque, whatever the job's permissions.
  workflowCase(
    'bun-unresolved',
    'local action this tree does not hold, in a read-only job',
    `permissions:
  contents: read
jobs:
  verify:
    steps:
      - uses: ./.github/actions/missing
`,
    ".github/workflows/pin-case.yml:7: job 'verify' runs local action `./.github/actions/missing` that this tree does not hold",
  )

  for (const [dir, inputs, line] of [
    ['bun-divergent-ref', '        with:\n          Ref: other\n', 10],
    ['bun-divergent-path', '        with:\n          path: sub\n', 10],
    [
      'bun-divergent-server',
      '        with:\n          github-server-url: https://example.test\n',
      10,
    ],
    ['bun-divergent-expression', `        with: \${{ fromJSON(vars.CHECKOUT) }}\n`, 9],
    ['bun-divergent-sparse', '        with:\n          sparse-checkout: .github\n', 10],
    ['bun-divergent-clean', '        with:\n          clean: false\n', 10],
  ] as const) {
    workflowCase(
      dir,
      `local action after a checkout that may load other content (${dir.slice(14)}), in a read-only job`,
      `permissions:
  contents: read
jobs:
  verify:
    steps:
      - uses: actions/checkout@${checkout} # v7.0.1
${inputs}      - uses: ./.github/actions/kit-setup
`,
      `.github/workflows/pin-case.yml:${line}: job 'verify' runs local action \`./.github/actions/kit-setup\` in a job whose \`actions/checkout\` may check out other content than this tree`,
    )
  }

  const symlinked = join(tmp, 'bun-symlink')
  writeBase(symlinked)
  mkdirSync(join(tmp, 'outside'))
  writeFileSync(
    join(tmp, 'outside/action.yml'),
    'name: outside\nruns:\n  using: composite\n  steps:\n    - run: echo outside\n      shell: bash\n',
  )
  symlinkSync(join(tmp, 'outside'), join(symlinked, '.github/actions/outside'))
  writeFileSync(
    join(symlinked, '.github/workflows/pin-case.yml'),
    `name: Pin case
permissions:
  contents: read
jobs:
  verify:
    steps:
      - uses: ./.github/actions/outside
`,
  )
  assertCase(
    'local action symlinked outside the tree',
    1,
    symlinked,
    ".github/workflows/pin-case.yml:7: job 'verify' runs local action `./.github/actions/outside` that this tree does not hold",
  )

  workflowCase(
    'bun-local-spelling',
    'local action spelled with a parent segment',
    `permissions:
  contents: read
jobs:
  verify:
    steps:
      - uses: ./.github/actions/../actions/kit-setup
`,
    ".github/workflows/pin-case.yml:7: job 'verify' runs local action `./.github/actions/../actions/kit-setup` that this tree does not hold",
  )

  workflowCase(
    'bun-local-space',
    'local action spelled with trailing whitespace',
    `permissions:
  contents: read
jobs:
  verify:
    steps:
      - uses: './.github/actions/kit-setup '
`,
    ".github/workflows/pin-case.yml:7: job 'verify' runs local action `./.github/actions/kit-setup` that this tree does not hold",
  )

  const opaque = join(tmp, 'bun-defaults')
  writeBase(opaque)
  mkdirSync(join(opaque, '.github/actions/docker'))
  writeFileSync(join(opaque, '.github/actions/docker/Dockerfile'), 'FROM scratch\n')
  mkdirSync(join(opaque, '.github/actions/docker-lower'))
  writeFileSync(join(opaque, '.github/actions/docker-lower/dockerfile'), 'FROM scratch\n')
  writeFileSync(
    join(opaque, '.github/workflows/pin-case.yml'),
    `name: Pin case
permissions:
  contents: read
jobs:
  verify:
    steps:
      - uses: actions/checkout@${checkout} # v7.0.1
        with:
          path: .
          clean: true
          repository: \${{ github.repository }}
          ref: ''
          fetch-depth: 0
      - uses: ./.github/actions/kit-setup
      - uses: ./.github/actions/docker
      - uses: ./.github/actions/docker-lower
`,
  )
  assertCase(
    'local actions after a checkout with default inputs, and Dockerfile-only local actions',
    0,
    opaque,
    'check-actions-pin: OK',
  )

  for (const [name, path] of [
    ['empty', '//'],
    ['dot', '/.'],
    ['backslash', '/\\'],
    ['backslash-sub', '/.github\\actions'],
  ] as const) {
    workflowCase(
      `bun-path-${name}`,
      `non-canonical action path \`${path}\``,
      `jobs:
  verify:
    steps:
      - uses: oven-sh/setup-bun${path}@${setupBun} # v2.2.0
`,
      `.github/workflows/pin-case.yml:5: non-canonical action path \`${path}\``,
    )
  }

  for (const [dir, value] of [
    ['bun-false', 'false'],
    ['bun-expression', `\${{ github.event_name != 'push' }}`],
  ] as const) {
    workflowCase(
      dir,
      `App token job with no-cache: ${value}`,
      `permissions: {}
jobs:
  verify:
    steps:
${mintStep}${bunStep}        with:
          no-cache: ${value}
`,
      `.github/workflows/pin-case.yml:7: job 'verify' mints a CI App token: ${fresh}`,
    )
  }

  const composite = join(tmp, 'bun-composite')
  writeBase(composite)
  writeFileSync(
    join(composite, '.github/actions/kit-setup/action.yml'),
    `name: kit-setup
runs:
  using: composite
  steps:
  ${bunStep}`,
  )
  writeFileSync(
    join(composite, '.github/workflows/pin-case.yml'),
    `name: Pin case
permissions:
  contents: read
jobs:
  merge:
    steps:
${mintStep}      - uses: ./.github/actions/kit-setup
`,
  )
  assertCase(
    'local composite setup-bun in an App token job',
    1,
    composite,
    `.github/actions/kit-setup/action.yml:5: job 'merge' (in .github/workflows/pin-case.yml) mints a CI App token: ${fresh}`,
  )

  const nested = join(tmp, 'bun-nested-mint')
  writeBase(nested)
  mkdirSync(join(nested, '.github/actions/token'), { recursive: true })
  writeFileSync(
    join(nested, '.github/actions/kit-setup/action.yml'),
    `name: kit-setup
runs:
  using: composite
  steps:
    - uses: ./.github/actions/token
`,
  )
  writeFileSync(
    join(nested, '.github/actions/token/action.yml'),
    `name: token
runs:
  using: composite
  steps:
  ${mintStep}`,
  )
  writeFileSync(
    join(nested, '.github/workflows/pin-case.yml'),
    `name: Pin case
permissions:
  contents: read
jobs:
  merge:
    steps:
${bunStep}      - uses: ./.github/actions/kit-setup
`,
  )
  assertCase(
    'App token minted in a nested local composite of a read-only job',
    1,
    nested,
    `.github/workflows/pin-case.yml:7: job 'merge' mints a CI App token: ${fresh}`,
  )

  workflowCase(
    'bun-accepted',
    'writers with no-cache true in any key case, a setup-bun sub-path action, and a read-only job under write-all',
    `permissions: write-all
jobs:
  release:
    steps:
${mintStep}${bunStep}        with:
          No-Cache: true
  deploy:
    permissions:
      contents: write
    steps:
${bunStep}        with:
          no-cache: 'true'
  compare:
    steps:
      - uses: oven-sh/setup-bun/.github/actions/compare-bun-version@${setupBun} # v2.2.0
  quality:
    permissions:
      contents: read
    steps:
${bunStep}`,
    'check-actions-pin: OK (7 pinned ref(s), 3 action(s), 1 local ref(s), 2 workflow file(s), 2 uncached Bun setup(s) in writer jobs)',
    { expected: 0 },
  )

  await suite.finish()
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
